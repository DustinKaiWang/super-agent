import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  WSL_CONTAINER_CLI_ORDER,
  getWslContainerProjectMountPath,
  type CreateWslContainerRequest,
  type NodeInfo,
  type RecreateWslContainerRequest,
  type WslContainerCliId,
  type WslContainerLoginCommand,
  type WslContainerRuntimeState,
  type WslDistroInfo,
  type WslEnvStatus,
  type WslManagedContainer,
} from '@super-agent/protocol';
import type { SuperAgentDb, WslManagedContainerRecord } from './db.js';
import { probeRemoteEndpoint } from './remote-node-client.js';

export const WSL_CONTAINER_INTERNAL_PORT = 28731;
export const WSL_CONTAINER_PORT_START = 28732;
export const WSL_MANAGED_LABEL_KEY = 'super-agent.managed';
export const WSL_NODE_ID_LABEL_KEY = 'super-agent.node-id';
export const WSL_CLIS_LABEL_KEY = 'super-agent.clis';
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmmirror.com';

const CLI_BIN_MAP: Record<WslContainerCliId, string> = {
  'claude-code': 'claude',
  codex: 'codex',
  'grok-build': 'grok',
};

const DEFAULT_WSL_ENV_CACHE_TTL_MS = 60_000;

// Keep package versions aligned with deploy/super-agent-linux-node/Dockerfile.
const CLI_PACKAGE_MAP: Record<WslContainerCliId, string> = {
  'claude-code': '@anthropic-ai/claude-code@2.1.358',
  codex: '@openai/codex',
  'grok-build': '@xai-official/grok',
};

export interface WslExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface WslDockerRunner {
  exec(
    command: string,
    args: string[],
    options?: { input?: string; timeoutMs?: number },
  ): Promise<WslExecResult>;
}

export interface WslContainerOrchestratorPort {
  addRemoteNode(input: { endpoint: string; token?: string; name?: string }): Promise<NodeInfo>;
  removeRemoteNode(nodeId: string): NodeInfo[];
}

export interface WslContainerManagerDeps {
  db: SuperAgentDb;
  orchestrator: WslContainerOrchestratorPort;
  workspaceRoot: string;
  platform?: NodeJS.Platform;
  runner?: WslDockerRunner;
  probeEndpoint?: (endpoint: string, token: string) => Promise<unknown>;
  bundleLinuxNodeApp?: (workspaceRoot: string) => Promise<void>;
  linuxNodeAppDir?: string;
  healthTimeoutMs?: number;
  healthIntervalMs?: number;
  now?: () => string;
  /** TTL for the cached WSL environment probe result (ms). Defaults to 60_000. */
  envCacheTtlMs?: number;
  /** Monotonic-ish clock injection for cache TTL tests. Defaults to Date.now. */
  envNow?: () => number;
  /** Resolve a project ID to its host repository path for read-only container mounts. */
  resolveProjectPath?: (projectId: string) => string | null;
  /** Host control-plane HTTP port used to construct SUPER_AGENT_CONTROL_URL inside containers. */
  controlPlanePort?: number;
}

export interface WslGetEnvStatusOptions {
  /** Skip the cached env status and re-probe (still joins an in-flight probe). */
  forceRefresh?: boolean;
}

interface WslEnvCacheEntry {
  env: WslEnvStatus;
  expiresAt: number;
}

export class WslContainerError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'WslContainerError';
    this.status = status;
  }
}

/** Decode WSL CLI output which may be UTF-16LE (with null bytes) or UTF-8. */
export function decodeWslOutput(buf: Buffer): string {
  if (buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  const hasNullByte = buf.includes(0);
  if (hasNullByte) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '');
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '');
}

/** Parse `wsl -l -v` output into structured distro entries. */
export function parseWslListOutput(
  raw: string,
): Array<{ name: string; state: string; version: number; isDefault: boolean }> {
  const cleaned = raw.replace(/\0/g, '').replace(/^\uFEFF/, '');
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.replace(/\r/g, '').trimEnd())
    .filter((line) => line.trim().length > 0);
  const out: Array<{ name: string; state: string; version: number; isDefault: boolean }> = [];
  for (const line of lines) {
    const trimmed = line.trim();
    // Skip header line ("NAME STATE VERSION" or localized equivalent ending with VERSION).
    if (/^NAME\s+STATE\s+VERSION$/i.test(trimmed)) continue;
    const isDefault = trimmed.startsWith('*');
    const body = isDefault ? trimmed.slice(1).trim() : trimmed;
    const match = body.match(/^(.+?)\s{2,}(\S+)\s+(\d+)\s*$/);
    if (!match) continue;
    out.push({
      name: match[1].trim(),
      state: match[2].trim(),
      version: Number(match[3]),
      isDefault,
    });
  }
  return out;
}

/** Convert a Windows drive path (`D:\foo\bar`) to a WSL mount path (`/mnt/d/foo/bar`). */
export function toWslPath(hostPath: string): string {
  const normalized = hostPath.trim();
  const winMatch = normalized.match(/^([A-Za-z]):[\\/](.*)$/);
  if (winMatch) {
    const drive = winMatch[1].toLowerCase();
    const rest = winMatch[2].replace(/\\/g, '/').replace(/\/+$/, '');
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
  }
  return normalized.replace(/\\/g, '/');
}

/** Dedupe and sort CLI ids using the canonical protocol ordering. */
export function normalizeCliList(clis?: readonly WslContainerCliId[]): WslContainerCliId[] {
  if (!clis || clis.length === 0) return [];
  const selected = new Set<WslContainerCliId>(clis);
  return WSL_CONTAINER_CLI_ORDER.filter((cli) => selected.has(cli));
}

/** Compute deterministic lightweight image tag for a sorted CLI set. */
export function buildImageTag(clis: readonly WslContainerCliId[]): string {
  const sorted = normalizeCliList(clis);
  if (sorted.length === 0) return 'super-agent-node-lite:base';
  return `super-agent-node-lite:${sorted.join('-')}`;
}

/** Derive the persistent Docker named volume name for a container's `/root` home directory. */
export function buildHomeVolumeName(containerName: string): string {
  const shortId = containerName.startsWith('sa-node-')
    ? containerName.slice('sa-node-'.length)
    : containerName;
  return `sa-home-${shortId}`;
}

/** Parse the default gateway IPv4/IPv6 address from `ip route show default` output. */
export function parseDefaultGatewayIp(raw: string): string | null {
  const match = raw.match(/\bdefault\s+via\s+([^\s]+)/);
  if (!match) return null;
  const ip = match[1].trim();
  return ip.length > 0 ? ip : null;
}

/** Generate interactive login commands for CLI tools installed inside a container. */
export function buildLoginCommands(
  distro: string,
  containerName: string,
  clis: readonly WslContainerCliId[],
): WslContainerLoginCommand[] {
  return normalizeCliList(clis).map((cli) => ({
    cli,
    command: `wsl -d ${distro} -- docker exec -it ${containerName} ${CLI_BIN_MAP[cli]}`,
  }));
}

/**
 * Generate a stateless lightweight Dockerfile:
 * - Base image `node:22-slim` with core runtime utilities
 * - Installs only the user-selected external CLIs (aligned with deploy/super-agent-linux-node/Dockerfile)
 * - Never performs `COPY app /app` (runtime code is bind-mounted read-only at `/app:ro`)
 */
export function generateLightweightDockerfile(clis: readonly WslContainerCliId[]): string {
  const sorted = normalizeCliList(clis);
  const lines: string[] = [
    'FROM node:22-slim',
    '',
    'ARG NPM_REGISTRY=' + DEFAULT_NPM_REGISTRY,
    '',
    'RUN apt-get update && apt-get install -y --no-install-recommends \\',
    '    git ripgrep ca-certificates curl bash procps \\',
    ' && rm -rf /var/lib/apt/lists/*',
  ];

  const requiredPackages: string[] = [];
  let installGrokBestEffort = false;
  for (const cli of sorted) {
    if (cli === 'grok-build') {
      installGrokBestEffort = true;
    } else {
      requiredPackages.push(CLI_PACKAGE_MAP[cli]);
    }
  }

  if (requiredPackages.length > 0 || installGrokBestEffort) {
    lines.push('');
    const commands: string[] = [];
    if (requiredPackages.length > 0) {
      commands.push(
        `npm install -g ${requiredPackages.join(' ')} --registry="\${NPM_REGISTRY:-https://registry.npmjs.org}"`,
      );
    }
    if (installGrokBestEffort) {
      commands.push(
        `(npm install -g ${CLI_PACKAGE_MAP['grok-build']} --registry="\${NPM_REGISTRY:-https://registry.npmjs.org}" || echo "[warn] @xai-official/grok install skipped")`,
      );
    }
    commands.push('npm cache clean --force');
    lines.push(`RUN ${commands.join(' \\\n && ')}`);
  }

  lines.push(
    '',
    'WORKDIR /app',
    'EXPOSE 28731',
    'CMD ["node", "/app/daemon/dist/index.js"]',
    '',
  );

  return lines.join('\n');
}

export function createDefaultWslDockerRunner(): WslDockerRunner {
  return {
    exec(command, args, options) {
      return new Promise<WslExecResult>((resolve) => {
        const child = execFile(
          command,
          args,
          {
            encoding: 'buffer',
            windowsHide: true,
            timeout: options?.timeoutMs ?? 60_000,
            maxBuffer: 25 * 1024 * 1024,
          },
          (error, stdoutBuf, stderrBuf) => {
            const stdout = decodeWslOutput(
              Buffer.isBuffer(stdoutBuf) ? stdoutBuf : Buffer.from(stdoutBuf ?? ''),
            );
            const stderr = decodeWslOutput(
              Buffer.isBuffer(stderrBuf) ? stderrBuf : Buffer.from(stderrBuf ?? ''),
            );
            if (!error) {
              resolve({ stdout, stderr, exitCode: 0 });
              return;
            }
            const code = typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code)
              : 1;
            resolve({
              stdout,
              stderr: stderr || error.message,
              exitCode: code,
            });
          },
        );
        if (options?.input !== undefined && child.stdin) {
          child.stdin.end(options.input, 'utf8');
        }
      });
    },
  };
}

interface InspectedContainer {
  id: string;
  state: WslContainerRuntimeState;
  labels: Record<string, string>;
}

function mapDockerState(rawStatus?: string): WslContainerRuntimeState {
  if (!rawStatus) return 'unknown';
  const status = rawStatus.toLowerCase();
  if (status === 'running' || status === 'restarting') return 'running';
  if (status === 'created' || status === 'exited' || status === 'paused' || status === 'dead') {
    return 'stopped';
  }
  return 'unknown';
}

function parsePortFromEndpoint(endpoint: string): number | null {
  try {
    const parsed = new URL(endpoint);
    if (parsed.port) {
      const port = Number(parsed.port);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
    return parsed.protocol === 'https:' ? 443 : 80;
  } catch {
    return null;
  }
}

export class WslContainerManager {
  private readonly db: SuperAgentDb;
  private readonly orchestrator: WslContainerOrchestratorPort;
  private readonly workspaceRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly runner: WslDockerRunner;
  private readonly probeEndpoint: (endpoint: string, token: string) => Promise<unknown>;
  private readonly bundleLinuxNodeAppFn?: (workspaceRoot: string) => Promise<void>;
  private readonly explicitLinuxNodeAppDir?: string;
  private readonly healthTimeoutMs: number;
  private readonly healthIntervalMs: number;
  private readonly now: () => string;
  private readonly envCacheTtlMs: number;
  private readonly envNow: () => number;
  private readonly resolveProjectPath?: (projectId: string) => string | null;
  private readonly controlPlanePort?: number;
  private envCache: WslEnvCacheEntry | null = null;
  private envInFlight: Promise<WslEnvStatus> | null = null;
  private readonly gatewayIpCache = new Map<string, { ip: string; expiresAt: number }>();

  constructor(deps: WslContainerManagerDeps) {
    this.db = deps.db;
    this.orchestrator = deps.orchestrator;
    this.workspaceRoot = deps.workspaceRoot;
    this.platform = deps.platform ?? process.platform;
    this.runner = deps.runner ?? createDefaultWslDockerRunner();
    this.probeEndpoint = deps.probeEndpoint ?? probeRemoteEndpoint;
    this.bundleLinuxNodeAppFn = deps.bundleLinuxNodeApp;
    this.explicitLinuxNodeAppDir = deps.linuxNodeAppDir;
    this.healthTimeoutMs = deps.healthTimeoutMs ?? 30_000;
    this.healthIntervalMs = deps.healthIntervalMs ?? 500;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.envCacheTtlMs = deps.envCacheTtlMs ?? DEFAULT_WSL_ENV_CACHE_TTL_MS;
    this.envNow = deps.envNow ?? (() => Date.now());
    this.resolveProjectPath = deps.resolveProjectPath;
    this.controlPlanePort = deps.controlPlanePort;
  }

  resolveLinuxNodeAppDir(): string {
    if (this.explicitLinuxNodeAppDir) return this.explicitLinuxNodeAppDir;
    const fromEnv = process.env.SUPER_AGENT_LINUX_NODE_APP_DIR?.trim();
    if (fromEnv) return fromEnv;
    return path.join(this.workspaceRoot, 'deploy', 'super-agent-linux-node', 'app');
  }

  private getBundleScriptPath(): string {
    return path.join(this.workspaceRoot, 'scripts', 'bundle-node-linux.mjs');
  }

  private isLinuxNodeAppReady(appDir: string): boolean {
    return fs.existsSync(path.join(appDir, 'daemon', 'dist', 'index.js'));
  }

  private async ensureLinuxNodeAppReady(): Promise<string> {
    const appDir = this.resolveLinuxNodeAppDir();
    if (this.isLinuxNodeAppReady(appDir)) return appDir;

    const canAutoBuild =
      Boolean(this.bundleLinuxNodeAppFn) || fs.existsSync(this.getBundleScriptPath());
    if (!canAutoBuild) {
      throw new WslContainerError(
        `Linux node 运行时目录未就绪（缺少 ${path.join(appDir, 'daemon', 'dist', 'index.js')}）`,
        400,
      );
    }

    if (this.bundleLinuxNodeAppFn) {
      await this.bundleLinuxNodeAppFn(this.workspaceRoot);
    } else {
      const res = await this.runner.exec(process.execPath, [this.getBundleScriptPath()], {
        timeoutMs: 10 * 60 * 1000,
      });
      if (res.exitCode !== 0) {
        throw new WslContainerError(
          `自动构建 linux-node/app 失败：${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
          500,
        );
      }
    }

    if (!this.isLinuxNodeAppReady(appDir)) {
      throw new WslContainerError(
        `自动构建完成但仍未找到 ${path.join(appDir, 'daemon', 'dist', 'index.js')}`,
        500,
      );
    }
    return appDir;
  }

  async getEnvStatus(options?: WslGetEnvStatusOptions): Promise<WslEnvStatus> {
    const forceRefresh = options?.forceRefresh === true;

    if (forceRefresh) {
      this.envCache = null;
    } else if (this.envCache && this.envNow() < this.envCache.expiresAt) {
      return this.envCache.env;
    }

    // Coalesce concurrent probes (e.g. startup warm-up + React StrictMode double mount).
    if (this.envInFlight) {
      return this.envInFlight;
    }

    const probe = this.probeEnvStatus()
      .then((env) => {
        if (this.shouldCacheEnv(env)) {
          this.envCache = { env, expiresAt: this.envNow() + this.envCacheTtlMs };
        } else {
          this.envCache = null;
        }
        return env;
      })
      .finally(() => {
        if (this.envInFlight === probe) {
          this.envInFlight = null;
        }
      });
    this.envInFlight = probe;
    return probe;
  }

  private shouldCacheEnv(env: WslEnvStatus): boolean {
    return env.supported === true && env.distros.some((d) => d.dockerAvailable);
  }

  private async probeEnvStatus(): Promise<WslEnvStatus> {
    const appDir = this.resolveLinuxNodeAppDir();
    const linuxNodeAppReady = this.isLinuxNodeAppReady(appDir);
    const canAutoBuildLinuxNodeApp =
      Boolean(this.bundleLinuxNodeAppFn) || fs.existsSync(this.getBundleScriptPath());

    if (this.platform !== 'win32') {
      return {
        supported: false,
        platform: this.platform,
        wslAvailable: false,
        distros: [],
        defaultDistro: null,
        linuxNodeAppReady,
        linuxNodeAppDir: appDir,
        canAutoBuildLinuxNodeApp,
        error: null,
      };
    }

    let listRes: WslExecResult;
    try {
      listRes = await this.runner.exec('wsl', ['-l', '-v'], { timeoutMs: 15_000 });
    } catch (err) {
      return {
        supported: true,
        platform: this.platform,
        wslAvailable: false,
        distros: [],
        defaultDistro: null,
        linuxNodeAppReady,
        linuxNodeAppDir: appDir,
        canAutoBuildLinuxNodeApp,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (listRes.exitCode !== 0) {
      return {
        supported: true,
        platform: this.platform,
        wslAvailable: false,
        distros: [],
        defaultDistro: null,
        linuxNodeAppReady,
        linuxNodeAppDir: appDir,
        canAutoBuildLinuxNodeApp,
        error: listRes.stderr.trim() || listRes.stdout.trim() || `wsl -l -v exited ${listRes.exitCode}`,
      };
    }

    const parsed = parseWslListOutput(listRes.stdout);
    // Probe all distros concurrently while preserving the original distro order.
    const distros: WslDistroInfo[] = await Promise.all(
      parsed.map(async (d): Promise<WslDistroInfo> => {
        let dockerAvailable = false;
        let dockerVersion: string | null = null;
        let dockerError: string | null = null;
        if (d.version >= 2) {
          const dockerRes = await this.runner.exec(
            'wsl',
            ['-d', d.name, '--', 'docker', 'version', '--format', '{{.Server.Version}}'],
            { timeoutMs: 15_000 },
          );
          if (dockerRes.exitCode === 0 && dockerRes.stdout.trim()) {
            dockerAvailable = true;
            dockerVersion = dockerRes.stdout.trim().split(/\r?\n/)[0].trim();
          } else {
            dockerError = dockerRes.stderr.trim() || dockerRes.stdout.trim() || 'Docker 不可用';
          }
        } else {
          dockerError = `仅支持 WSL2（当前为 WSL${d.version}）`;
        }
        return {
          name: d.name,
          state: d.state,
          version: d.version,
          isDefault: d.isDefault,
          dockerAvailable,
          dockerVersion,
          dockerError,
        };
      }),
    );

    const defaultDistro =
      distros.find((d) => d.isDefault)?.name ??
      distros.find((d) => d.version >= 2 && d.dockerAvailable)?.name ??
      distros[0]?.name ??
      null;

    return {
      supported: true,
      platform: this.platform,
      wslAvailable: true,
      distros,
      defaultDistro,
      linuxNodeAppReady,
      linuxNodeAppDir: appDir,
      canAutoBuildLinuxNodeApp,
      error: null,
    };
  }

  private async inspectContainer(
    distro: string,
    containerName: string,
  ): Promise<InspectedContainer | null> {
    const res = await this.runner.exec(
      'wsl',
      ['-d', distro, '--', 'docker', 'inspect', '--format', '{{json .}}', containerName],
      { timeoutMs: 15_000 },
    );
    if (res.exitCode !== 0) {
      return null;
    }
    const raw = res.stdout.trim();
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as {
        Id?: string;
        State?: { Status?: string; Running?: boolean };
        Config?: { Labels?: Record<string, string> };
      };
      const id = typeof parsed.Id === 'string' && parsed.Id.trim() ? parsed.Id.trim() : '';
      if (!id) return null;
      const state = parsed.State?.Status
        ? mapDockerState(parsed.State.Status)
        : parsed.State?.Running
          ? 'running'
          : 'stopped';
      const labels =
        parsed.Config?.Labels && typeof parsed.Config.Labels === 'object'
          ? parsed.Config.Labels
          : {};
      return { id, state, labels };
    } catch {
      return null;
    }
  }

  private async assertManagedContainer(
    distro: string,
    containerName: string,
  ): Promise<InspectedContainer | null> {
    const inspected = await this.inspectContainer(distro, containerName);
    if (!inspected) return null;
    if (inspected.labels[WSL_MANAGED_LABEL_KEY] !== 'true') {
      throw new WslContainerError(
        `拒绝操作非受管容器 ${containerName}（缺少 ${WSL_MANAGED_LABEL_KEY}=true 标签）`,
        403,
      );
    }
    return inspected;
  }

  private toManagedContainer(
    record: WslManagedContainerRecord,
    inspected: InspectedContainer | null,
  ): WslManagedContainer {
    const liveContainerId = inspected ? inspected.id : null;
    const runtimeState: WslContainerRuntimeState = inspected ? inspected.state : 'missing';
    const sameInstance =
      liveContainerId !== null &&
      record.containerId !== null &&
      liveContainerId === record.containerId;
    return {
      nodeId: record.nodeId,
      name: record.name,
      wslDistro: record.wslDistro,
      containerName: record.containerName,
      containerId: record.containerId,
      liveContainerId,
      imageTag: record.imageTag,
      clis: record.clis,
      mountedProjectIds: record.mountedProjectIds ?? [],
      port: record.port,
      endpoint: record.endpoint,
      runtimeState,
      sameInstance,
      recreateCount: record.recreateCount,
      loginCommands: buildLoginCommands(record.wslDistro, record.containerName, record.clis),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastRecreatedAt: record.lastRecreatedAt,
    };
  }

  async list(): Promise<WslManagedContainer[]> {
    const records = this.db.listWslManagedContainers();
    const out: WslManagedContainer[] = [];
    for (const record of records) {
      const inspected = await this.inspectContainer(record.wslDistro, record.containerName);
      out.push(this.toManagedContainer(record, inspected));
    }
    return out;
  }

  private allocatePort(requested?: number): number {
    const usedPorts = new Set<number>();
    for (const rec of this.db.listWslManagedContainers()) {
      usedPorts.add(rec.port);
    }
    for (const node of this.db.listNodes()) {
      if (node.endpoint) {
        const port = parsePortFromEndpoint(node.endpoint);
        if (port !== null) usedPorts.add(port);
      }
    }
    if (requested !== undefined) {
      if (usedPorts.has(requested)) {
        throw new WslContainerError(`端口 ${requested} 已被占用`, 409);
      }
      return requested;
    }
    let port = WSL_CONTAINER_PORT_START;
    while (usedPorts.has(port) && port < 65535) {
      port += 1;
    }
    if (port >= 65535) {
      throw new WslContainerError('没有可用的宿主机映射端口', 500);
    }
    return port;
  }

  private async resolveTargetDistro(requested?: string): Promise<string> {
    if (requested && requested.trim()) {
      return requested.trim();
    }
    const env = await this.getEnvStatus();
    if (!env.supported) {
      throw new WslContainerError('当前宿主机不是 Windows，不支持 WSL2 容器托管', 400);
    }
    if (!env.wslAvailable) {
      throw new WslContainerError(env.error || 'WSL2 不可用', 400);
    }
    const preferred =
      env.distros.find((d) => d.isDefault && d.version >= 2 && d.dockerAvailable) ??
      env.distros.find((d) => d.version >= 2 && d.dockerAvailable);
    if (!preferred) {
      throw new WslContainerError('未找到已安装并启动 Docker 的 WSL2 发行版', 400);
    }
    return preferred.name;
  }

  private async ensureImage(
    distro: string,
    clis: readonly WslContainerCliId[],
    rebuildImage?: boolean,
  ): Promise<string> {
    const imageTag = buildImageTag(clis);
    if (!rebuildImage) {
      const inspectRes = await this.runner.exec(
        'wsl',
        ['-d', distro, '--', 'docker', 'image', 'inspect', imageTag],
        { timeoutMs: 15_000 },
      );
      if (inspectRes.exitCode === 0) {
        return imageTag;
      }
    }

    const dockerfile = generateLightweightDockerfile(clis);
    const buildCtx = `/tmp/sa-build-${randomUUID().slice(0, 8)}`;
    const mkdirRes = await this.runner.exec('wsl', ['-d', distro, '--', 'mkdir', '-p', buildCtx], {
      timeoutMs: 15_000,
    });
    if (mkdirRes.exitCode !== 0) {
      throw new WslContainerError(
        `创建 WSL 构建上下文目录失败：${mkdirRes.stderr.trim() || mkdirRes.stdout.trim()}`,
        500,
      );
    }

    try {
      const buildRes = await this.runner.exec(
        'wsl',
        ['-d', distro, '--', 'docker', 'build', '-t', imageTag, '-f', '-', buildCtx],
        { input: dockerfile, timeoutMs: 15 * 60 * 1000 },
      );
      if (buildRes.exitCode !== 0) {
        throw new WslContainerError(
          `构建轻量镜像 ${imageTag} 失败：${buildRes.stderr.trim() || buildRes.stdout.trim()}`,
          500,
        );
      }
    } finally {
      await this.runner.exec('wsl', ['-d', distro, '--', 'rm', '-rf', buildCtx], {
        timeoutMs: 15_000,
      });
    }

    return imageTag;
  }

  async resolveHostGatewayIp(distro: string): Promise<string | null> {
    const key = distro.trim();
    if (!key) return null;
    const cached = this.gatewayIpCache.get(key);
    if (cached && this.envNow() < cached.expiresAt) {
      return cached.ip;
    }
    try {
      const res = await this.runner.exec(
        'wsl',
        ['-d', key, '--', 'ip', 'route', 'show', 'default'],
        { timeoutMs: 10_000 },
      );
      if (res.exitCode !== 0) {
        return null;
      }
      const ip = parseDefaultGatewayIp(res.stdout);
      if (!ip) return null;
      this.gatewayIpCache.set(key, { ip, expiresAt: this.envNow() + this.envCacheTtlMs });
      return ip;
    } catch {
      return null;
    }
  }

  async resolveControlPlaneUrl(nodeId: string, port?: number): Promise<string | null> {
    const record = this.db.getWslManagedContainer(nodeId);
    if (!record) return null;
    const targetPort = port ?? this.controlPlanePort;
    if (!targetPort || !Number.isInteger(targetPort) || targetPort <= 0) return null;
    const gatewayIp = await this.resolveHostGatewayIp(record.wslDistro);
    if (!gatewayIp) return null;
    return `http://${gatewayIp}:${targetPort}`;
  }

  private normalizeAndValidateProjectIds(projectIds?: readonly string[]): string[] {
    if (!projectIds || projectIds.length === 0) return [];
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const rawId of projectIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      deduped.push(id);
    }
    if (deduped.length === 0) return [];
    if (!this.resolveProjectPath) {
      throw new WslContainerError('未配置项目路径解析器，无法挂载项目目录', 400);
    }
    for (const id of deduped) {
      const resolved = this.resolveProjectPath(id);
      if (!resolved || !resolved.trim()) {
        throw new WslContainerError(`未找到项目路径：${id}`, 400);
      }
    }
    return deduped;
  }

  private async runContainer(params: {
    distro: string;
    containerName: string;
    nodeId: string;
    name: string;
    port: number;
    wslAppPath: string;
    imageTag: string;
    clis: readonly WslContainerCliId[];
    mountedProjectIds?: readonly string[];
  }): Promise<string> {
    const homeVolumeName = buildHomeVolumeName(params.containerName);
    const args = [
      '-d',
      params.distro,
      '--',
      'docker',
      'run',
      '-d',
      '--name',
      params.containerName,
      '--label',
      `${WSL_MANAGED_LABEL_KEY}=true`,
      '--label',
      `${WSL_NODE_ID_LABEL_KEY}=${params.nodeId}`,
      '--label',
      `${WSL_CLIS_LABEL_KEY}=${params.clis.join(',')}`,
      '-p',
      `127.0.0.1:${params.port}:${WSL_CONTAINER_INTERNAL_PORT}`,
      '-v',
      `${params.wslAppPath}:/app:ro`,
      '-v',
      `${homeVolumeName}:/root`,
    ];

    const mountedIds = Array.from(
      new Set((params.mountedProjectIds ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    for (const projectId of mountedIds) {
      const hostPath = this.resolveProjectPath?.(projectId)?.trim() ?? '';
      if (!hostPath) {
        console.warn(
          `[wsl-containers] skipping unresolvable mounted project "${projectId}" for ${params.containerName}`,
        );
        continue;
      }
      args.push(
        '-v',
        `${toWslPath(hostPath)}:${getWslContainerProjectMountPath(projectId)}:ro`,
      );
    }

    args.push(
      '-e',
      `NODE_ID=${params.nodeId}`,
      '-e',
      `NODE_NAME=${params.name}`,
      '-e',
      `NODE_PORT=${WSL_CONTAINER_INTERNAL_PORT}`,
      '-e',
      'NODE_CONFIG_DIR=/tmp/sa-config',
      '-e',
      'NODE_WORKDIR=/tmp/sa-workspaces',
      '-e',
      'SUPER_AGENT_HARNESSES=/app/harnesses',
      '-e',
      'IS_SANDBOX=1',
      '-e',
      'GIT_OPTIONAL_LOCKS=0',
      '-e',
      'GIT_CONFIG_COUNT=1',
      '-e',
      'GIT_CONFIG_KEY_0=safe.directory',
      '-e',
      'GIT_CONFIG_VALUE_0=*',
    );

    const gatewayIp = await this.resolveHostGatewayIp(params.distro);
    if (
      gatewayIp &&
      this.controlPlanePort &&
      Number.isInteger(this.controlPlanePort) &&
      this.controlPlanePort > 0
    ) {
      const controlUrl = `http://${gatewayIp}:${this.controlPlanePort}`;
      args.push(
        '-e',
        `SUPER_AGENT_CONTROL_URL=${controlUrl}`,
        '-e',
        `NO_PROXY=localhost,127.0.0.1,${gatewayIp}`,
        '-e',
        `no_proxy=localhost,127.0.0.1,${gatewayIp}`,
      );
    }

    args.push(params.imageTag, 'node', '/app/daemon/dist/index.js');
    const res = await this.runner.exec('wsl', args, { timeoutMs: 60_000 });
    if (res.exitCode !== 0) {
      throw new WslContainerError(
        `启动容器 ${params.containerName} 失败：${res.stderr.trim() || res.stdout.trim()}`,
        500,
      );
    }
    const containerId = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
    if (containerId) return containerId;
    const inspected = await this.inspectContainer(params.distro, params.containerName);
    if (!inspected) {
      throw new WslContainerError(`容器 ${params.containerName} 启动后无法获取 containerId`, 500);
    }
    return inspected.id;
  }

  private async waitForHealthy(endpoint: string): Promise<void> {
    const deadline = Date.now() + this.healthTimeoutMs;
    let lastError: unknown;
    while (true) {
      try {
        await this.probeEndpoint(endpoint, '');
        return;
      } catch (err) {
        lastError = err;
        if (Date.now() >= deadline) {
          throw new WslContainerError(
            `容器节点 ${endpoint} 健康探活超时：${err instanceof Error ? err.message : String(lastError)}`,
            500,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, this.healthIntervalMs));
      }
    }
  }

  async create(
    input: CreateWslContainerRequest,
  ): Promise<{ container: WslManagedContainer; node: NodeInfo }> {
    const distro = await this.resolveTargetDistro(input.wslDistro);
    const appDir = await this.ensureLinuxNodeAppReady();
    const wslAppPath = toWslPath(appDir);
    const clis = normalizeCliList(input.clis);
    const mountedProjectIds = this.normalizeAndValidateProjectIds(input.mountedProjectIds);
    const imageTag = await this.ensureImage(distro, clis, input.rebuildImage);
    const port = this.allocatePort(input.port);
    const shortId = randomUUID().slice(0, 8);
    const nodeId = `wsl-${shortId}`;
    const containerName = `sa-node-${shortId}`;
    const endpoint = `http://127.0.0.1:${port}`;

    const containerId = await this.runContainer({
      distro,
      containerName,
      nodeId,
      name: input.name,
      port,
      wslAppPath,
      imageTag,
      clis,
      mountedProjectIds,
    });

    const timestamp = this.now();
    const record = this.db.upsertWslManagedContainer({
      nodeId,
      name: input.name,
      wslDistro: distro,
      containerName,
      containerId,
      imageTag,
      clis,
      mountedProjectIds,
      port,
      endpoint,
      recreateCount: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastRecreatedAt: null,
    });

    await this.waitForHealthy(endpoint);
    const node = await this.orchestrator.addRemoteNode({
      endpoint,
      name: input.name,
    });

    const inspected = await this.inspectContainer(distro, containerName);
    return {
      container: this.toManagedContainer(record, inspected),
      node,
    };
  }

  private getRequiredRecord(nodeId: string): WslManagedContainerRecord {
    const record = this.db.getWslManagedContainer(nodeId);
    if (!record) {
      throw new WslContainerError(`未找到受管 WSL 容器节点：${nodeId}`, 404);
    }
    return record;
  }

  async start(nodeId: string): Promise<{ container: WslManagedContainer }> {
    const record = this.getRequiredRecord(nodeId);
    const existing = await this.assertManagedContainer(record.wslDistro, record.containerName);
    if (!existing) {
      throw new WslContainerError(`容器 ${record.containerName} 不存在，请执行重建`, 404);
    }

    const res = await this.runner.exec(
      'wsl',
      ['-d', record.wslDistro, '--', 'docker', 'start', record.containerName],
      { timeoutMs: 30_000 },
    );
    if (res.exitCode !== 0) {
      throw new WslContainerError(
        `启动容器 ${record.containerName} 失败：${res.stderr.trim() || res.stdout.trim()}`,
        500,
      );
    }

    await this.waitForHealthy(record.endpoint);
    await this.orchestrator.addRemoteNode({
      endpoint: record.endpoint,
      name: record.name,
    });

    const updated = this.db.upsertWslManagedContainer({
      ...record,
      updatedAt: this.now(),
    });
    const inspected = await this.inspectContainer(record.wslDistro, record.containerName);
    return { container: this.toManagedContainer(updated, inspected) };
  }

  async stop(nodeId: string): Promise<{ container: WslManagedContainer }> {
    const record = this.getRequiredRecord(nodeId);
    const existing = await this.assertManagedContainer(record.wslDistro, record.containerName);
    if (!existing) {
      throw new WslContainerError(`容器 ${record.containerName} 不存在`, 404);
    }

    const res = await this.runner.exec(
      'wsl',
      ['-d', record.wslDistro, '--', 'docker', 'stop', record.containerName],
      { timeoutMs: 30_000 },
    );
    if (res.exitCode !== 0) {
      throw new WslContainerError(
        `停止容器 ${record.containerName} 失败：${res.stderr.trim() || res.stdout.trim()}`,
        500,
      );
    }

    const updated = this.db.upsertWslManagedContainer({
      ...record,
      updatedAt: this.now(),
    });
    const inspected = await this.inspectContainer(record.wslDistro, record.containerName);
    return { container: this.toManagedContainer(updated, inspected) };
  }

  async restart(nodeId: string): Promise<{ container: WslManagedContainer }> {
    const record = this.getRequiredRecord(nodeId);
    const existing = await this.assertManagedContainer(record.wslDistro, record.containerName);
    if (!existing) {
      throw new WslContainerError(`容器 ${record.containerName} 不存在，请执行重建`, 404);
    }

    const res = await this.runner.exec(
      'wsl',
      ['-d', record.wslDistro, '--', 'docker', 'restart', record.containerName],
      { timeoutMs: 30_000 },
    );
    if (res.exitCode !== 0) {
      throw new WslContainerError(
        `重启容器 ${record.containerName} 失败：${res.stderr.trim() || res.stdout.trim()}`,
        500,
      );
    }

    await this.waitForHealthy(record.endpoint);
    await this.orchestrator.addRemoteNode({
      endpoint: record.endpoint,
      name: record.name,
    });

    const updated = this.db.upsertWslManagedContainer({
      ...record,
      updatedAt: this.now(),
    });
    const inspected = await this.inspectContainer(record.wslDistro, record.containerName);
    return { container: this.toManagedContainer(updated, inspected) };
  }

  async recreate(
    nodeId: string,
    input: RecreateWslContainerRequest = {},
  ): Promise<{ container: WslManagedContainer }> {
    const record = this.getRequiredRecord(nodeId);
    const existing = await this.assertManagedContainer(record.wslDistro, record.containerName);
    const appDir = await this.ensureLinuxNodeAppReady();
    const wslAppPath = toWslPath(appDir);
    const nextClis = input.clis !== undefined ? normalizeCliList(input.clis) : record.clis;
    const imageTag = await this.ensureImage(record.wslDistro, nextClis, input.rebuildImage);

    if (existing) {
      const rmRes = await this.runner.exec(
        'wsl',
        ['-d', record.wslDistro, '--', 'docker', 'rm', '-f', record.containerName],
        { timeoutMs: 30_000 },
      );
      if (rmRes.exitCode !== 0) {
        throw new WslContainerError(
          `移除旧容器 ${record.containerName} 失败：${rmRes.stderr.trim() || rmRes.stdout.trim()}`,
          500,
        );
      }
    }

    const newContainerId = await this.runContainer({
      distro: record.wslDistro,
      containerName: record.containerName,
      nodeId: record.nodeId,
      name: record.name,
      port: record.port,
      wslAppPath,
      imageTag,
      clis: nextClis,
      mountedProjectIds: record.mountedProjectIds ?? [],
    });

    const timestamp = this.now();
    const updated = this.db.upsertWslManagedContainer({
      ...record,
      containerId: newContainerId,
      imageTag,
      clis: nextClis,
      recreateCount: record.recreateCount + 1,
      updatedAt: timestamp,
      lastRecreatedAt: timestamp,
    });

    await this.waitForHealthy(record.endpoint);
    await this.orchestrator.addRemoteNode({
      endpoint: record.endpoint,
      name: record.name,
    });

    const inspected = await this.inspectContainer(record.wslDistro, record.containerName);
    return { container: this.toManagedContainer(updated, inspected) };
  }

  async updateMountedProjects(
    nodeId: string,
    projectIds: string[],
  ): Promise<{ container: WslManagedContainer }> {
    const record = this.getRequiredRecord(nodeId);
    const validatedIds = this.normalizeAndValidateProjectIds(projectIds);
    this.db.upsertWslManagedContainer({
      ...record,
      mountedProjectIds: validatedIds,
      updatedAt: this.now(),
    });
    return this.recreate(nodeId);
  }

  async remove(nodeId: string): Promise<{ ok: true }> {
    const record = this.db.getWslManagedContainer(nodeId);
    if (record) {
      const existing = await this.assertManagedContainer(record.wslDistro, record.containerName);
      if (existing) {
        const rmRes = await this.runner.exec(
          'wsl',
          ['-d', record.wslDistro, '--', 'docker', 'rm', '-f', record.containerName],
          { timeoutMs: 30_000 },
        );
        if (rmRes.exitCode !== 0) {
          throw new WslContainerError(
            `删除容器 ${record.containerName} 失败：${rmRes.stderr.trim() || rmRes.stdout.trim()}`,
            500,
          );
        }
      }
      // Best-effort cleanup of the persistent home volume; never fail remove() on volume error.
      const homeVolumeName = buildHomeVolumeName(record.containerName);
      try {
        await this.runner.exec(
          'wsl',
          ['-d', record.wslDistro, '--', 'docker', 'volume', 'rm', '-f', homeVolumeName],
          { timeoutMs: 15_000 },
        );
      } catch {
        // Ignore volume cleanup failure.
      }
    }

    try {
      this.orchestrator.removeRemoteNode(nodeId);
    } catch {
      // Ignore if node was already removed from the nodes table.
    }
    this.db.deleteWslManagedContainer(nodeId);
    return { ok: true };
  }
}
