import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { Hono } from 'hono';
import {
  WSL_CONTAINER_PROJECTS_ROOT,
  getWslContainerProjectMountPath,
  type NodeInfo,
} from '@super-agent/protocol';
import { SuperAgentDb } from '../src/db.js';
import { createWslContainerRoutes } from '../src/routes/wsl-containers.js';
import {
  WslContainerError,
  WslContainerManager,
  buildHomeVolumeName,
  buildImageTag,
  buildLoginCommands,
  decodeWslOutput,
  generateLightweightDockerfile,
  parseDefaultGatewayIp,
  parseWslListOutput,
  toWslPath,
  type WslContainerOrchestratorPort,
  type WslDockerRunner,
  type WslExecResult,
} from '../src/wsl-containers.js';

interface RecordedCall {
  command: string;
  args: string[];
  input?: string;
}

interface FakeContainer {
  id: string;
  name: string;
  state: 'running' | 'exited';
  labels: Record<string, string>;
  image: string;
}

class FakeWslDockerRunner implements WslDockerRunner {
  calls: RecordedCall[] = [];
  images = new Set<string>();
  containers = new Map<string, FakeContainer>();
  wslListStdout =
    '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Debian    Stopped         1\r\n';
  dockerVersion = '27.3.1';
  dockerError = '';
  gatewayRouteStdout = 'default via 172.24.0.1 dev eth0 proto kernel\n';
  gatewayRouteExitCode = 0;
  volumeRmExitCode = 0;
  private nextId = 1;

  async exec(
    command: string,
    args: string[],
    options?: { input?: string; timeoutMs?: number },
  ): Promise<WslExecResult> {
    this.calls.push({ command, args: [...args], input: options?.input });

    if (command === 'wsl' && args[0] === '-l' && args[1] === '-v') {
      return { stdout: this.wslListStdout, stderr: '', exitCode: 0 };
    }

    if (command === 'wsl' && args[0] === '-d') {
      const sep = args.indexOf('--');
      const cmd = args.slice(sep + 1);

      if (cmd[0] === 'docker' && cmd[1] === 'version') {
        if (this.dockerError) {
          return { stdout: '', stderr: this.dockerError, exitCode: 1 };
        }
        return { stdout: `${this.dockerVersion}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'mkdir' || cmd[0] === 'rm') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'image' && cmd[2] === 'inspect') {
        const tag = cmd[3];
        if (this.images.has(tag)) {
          return { stdout: `[{"Id":"sha256:${tag}"}]`, stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: `No such image: ${tag}`, exitCode: 1 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'build') {
        const tagIdx = cmd.indexOf('-t');
        const tag = tagIdx >= 0 ? cmd[tagIdx + 1] : 'unknown';
        this.images.add(tag);
        return { stdout: `Built ${tag}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'inspect') {
        const name = cmd[cmd.length - 1];
        const c = this.containers.get(name);
        if (!c) {
          return { stdout: '', stderr: `No such object: ${name}`, exitCode: 1 };
        }
        return {
          stdout: JSON.stringify({
            Id: c.id,
            State: { Status: c.state, Running: c.state === 'running' },
            Config: { Labels: c.labels },
          }),
          stderr: '',
          exitCode: 0,
        };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'run') {
        const nameIdx = cmd.indexOf('--name');
        const name = nameIdx >= 0 ? cmd[nameIdx + 1] : `c-${this.nextId}`;
        const labels: Record<string, string> = {};
        for (let i = 0; i < cmd.length; i += 1) {
          if (cmd[i] === '--label' && cmd[i + 1]) {
            const eq = cmd[i + 1].indexOf('=');
            if (eq > 0) {
              labels[cmd[i + 1].slice(0, eq)] = cmd[i + 1].slice(eq + 1);
            }
          }
        }
        const imageIdx = cmd.indexOf('node') - 1;
        const image = imageIdx >= 0 ? cmd[imageIdx] : 'unknown';
        const id = `cid-${String(this.nextId++).padStart(12, '0')}`;
        this.containers.set(name, { id, name, state: 'running', labels, image });
        return { stdout: `${id}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'start') {
        const name = cmd[2];
        const c = this.containers.get(name);
        if (!c) return { stdout: '', stderr: `No such container: ${name}`, exitCode: 1 };
        c.state = 'running';
        return { stdout: `${name}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'stop') {
        const name = cmd[2];
        const c = this.containers.get(name);
        if (!c) return { stdout: '', stderr: `No such container: ${name}`, exitCode: 1 };
        c.state = 'exited';
        return { stdout: `${name}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'restart') {
        const name = cmd[2];
        const c = this.containers.get(name);
        if (!c) return { stdout: '', stderr: `No such container: ${name}`, exitCode: 1 };
        c.state = 'running';
        return { stdout: `${name}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'rm') {
        const name = cmd[cmd.length - 1];
        this.containers.delete(name);
        return { stdout: `${name}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'docker' && cmd[1] === 'volume' && cmd[2] === 'rm') {
        const vol = cmd[cmd.length - 1];
        if (this.volumeRmExitCode !== 0) {
          return { stdout: '', stderr: `volume rm failed: ${vol}`, exitCode: this.volumeRmExitCode };
        }
        return { stdout: `${vol}\n`, stderr: '', exitCode: 0 };
      }

      if (cmd[0] === 'ip' && cmd[1] === 'route' && cmd[2] === 'show' && cmd[3] === 'default') {
        if (this.gatewayRouteExitCode !== 0) {
          return { stdout: '', stderr: 'ip route failed', exitCode: this.gatewayRouteExitCode };
        }
        return { stdout: this.gatewayRouteStdout, stderr: '', exitCode: 0 };
      }
    }

    return { stdout: '', stderr: `Unexpected command: ${command} ${args.join(' ')}`, exitCode: 1 };
  }
}

const tempDirs: string[] = [];

function createTestEnv(opts?: {
  platform?: NodeJS.Platform;
  appReady?: boolean;
  runner?: FakeWslDockerRunner;
  envCacheTtlMs?: number;
  envNow?: () => number;
  resolveProjectPath?: (projectId: string) => string | null;
  controlPlanePort?: number;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-wsl-test-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'test.db');
  const db = new SuperAgentDb(dbPath);
  const appDir = path.join(dir, 'deploy', 'super-agent-linux-node', 'app');
  if (opts?.appReady !== false) {
    const daemonDist = path.join(appDir, 'daemon', 'dist');
    fs.mkdirSync(daemonDist, { recursive: true });
    fs.writeFileSync(path.join(daemonDist, 'index.js'), '// stub\n', 'utf8');
  }

  const registeredNodes = new Map<string, NodeInfo>();
  const orchestrator: WslContainerOrchestratorPort = {
    async addRemoteNode(input) {
      const node: NodeInfo = {
        id: `node-for-${input.endpoint}`,
        name: input.name || 'wsl-node',
        kind: 'remote',
        endpoint: input.endpoint,
        authToken: input.token ?? '',
        enabled: true,
        status: 'online',
        specs: { cpu: 4, memoryGb: 8, os: 'linux', arch: 'x64', hostname: 'wsl' },
        metrics: { cpuPercent: 1, memoryPercent: 10 },
        workDir: '/tmp/sa-workspaces',
        defaultMaxConcurrency: 3,
        defaultNote: '',
        nameCustom: Boolean(input.name),
        lastHeartbeatAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      registeredNodes.set(node.id, node);
      return node;
    },
    removeRemoteNode(nodeId) {
      registeredNodes.delete(nodeId);
      return Array.from(registeredNodes.values());
    },
  };

  const runner = opts?.runner ?? new FakeWslDockerRunner();
  let tick = 1;
  const manager = new WslContainerManager({
    db,
    orchestrator,
    workspaceRoot: dir,
    platform: opts?.platform ?? 'win32',
    runner,
    probeEndpoint: async () => ({ ok: true }),
    healthTimeoutMs: 2_000,
    healthIntervalMs: 10,
    now: () => `2026-12-28T07:00:${String(tick++).padStart(2, '0')}.000Z`,
    envCacheTtlMs: opts?.envCacheTtlMs,
    envNow: opts?.envNow,
    resolveProjectPath: opts?.resolveProjectPath,
    controlPlanePort: opts?.controlPlanePort,
  });

  const app = new Hono();
  app.route('/api/wsl-containers', createWslContainerRoutes({ manager }));

  return { dir, db, runner, manager, app, appDir, registeredNodes };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures on Windows.
    }
  }
});

describe('WSL helpers', () => {
  it('decodes UTF-16LE with null bytes and BOM as well as UTF-8', () => {
    const text = '* Ubuntu    Running    2\r\n';
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    assert.equal(decodeWslOutput(utf16), text);
    assert.equal(decodeWslOutput(Buffer.from(text, 'utf16le')), text);
    assert.equal(decodeWslOutput(Buffer.from(text, 'utf8')), text);
  });

  it('parses wsl -l -v output accurately', () => {
    const parsed = parseWslListOutput(
      '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Debian    Stopped         1\r\n',
    );
    assert.deepEqual(parsed, [
      { name: 'Ubuntu', state: 'Running', version: 2, isDefault: true },
      { name: 'Debian', state: 'Stopped', version: 1, isDefault: false },
    ]);
  });

  it('converts Windows paths to WSL mount paths', () => {
    assert.equal(toWslPath('D:\\foo\\bar'), '/mnt/d/foo/bar');
    assert.equal(toWslPath('C:/Users/demo/app/'), '/mnt/c/Users/demo/app');
    assert.equal(toWslPath('/opt/app'), '/opt/app');
  });

  it('builds deterministic image tags, login commands, and stateless Dockerfiles', () => {
    assert.equal(buildImageTag([]), 'super-agent-node-lite:base');
    assert.equal(buildImageTag(['codex', 'claude-code']), 'super-agent-node-lite:claude-code-codex');

    const baseDf = generateLightweightDockerfile([]);
    assert.ok(baseDf.includes('FROM node:22-slim'));
    assert.ok(!baseDf.includes('COPY app /app'));
    assert.ok(!baseDf.includes('npm install -g'));

    const claudeDf = generateLightweightDockerfile(['claude-code', 'grok-build']);
    assert.ok(claudeDf.includes('@anthropic-ai/claude-code@2.1.358'));
    assert.ok(claudeDf.includes('@xai-official/grok'));
    assert.ok(!claudeDf.includes('@openai/codex'));
    assert.ok(!claudeDf.includes('COPY app /app'));

    assert.deepEqual(buildLoginCommands('Ubuntu', 'sa-node-1', ['grok-build', 'claude-code']), [
      { cli: 'claude-code', command: 'wsl -d Ubuntu -- docker exec -it sa-node-1 claude' },
      { cli: 'grok-build', command: 'wsl -d Ubuntu -- docker exec -it sa-node-1 grok' },
    ]);
  });
});

describe('WslContainerManager & routes', () => {
  it('returns supported: false on non-Windows without throwing', async () => {
    const { app } = createTestEnv({ platform: 'linux' });
    const res = await app.request('/api/wsl-containers/env');
    assert.equal(res.status, 200);
    const data = (await res.json()) as { env: { supported: boolean; wslAvailable: boolean } };
    assert.equal(data.env.supported, false);
    assert.equal(data.env.wslAvailable, false);
  });

  it('parses Windows WSL env and probes Docker only on WSL2 distros', async () => {
    const { app } = createTestEnv({ platform: 'win32' });
    const res = await app.request('/api/wsl-containers/env');
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      env: {
        supported: boolean;
        wslAvailable: boolean;
        defaultDistro: string | null;
        linuxNodeAppReady: boolean;
        distros: Array<{ name: string; version: number; dockerAvailable: boolean; dockerVersion: string | null }>;
      };
    };
    assert.equal(data.env.supported, true);
    assert.equal(data.env.wslAvailable, true);
    assert.equal(data.env.defaultDistro, 'Ubuntu');
    assert.equal(data.env.linuxNodeAppReady, true);
    assert.equal(data.env.distros.length, 2);
    assert.equal(data.env.distros[0].dockerAvailable, true);
    assert.equal(data.env.distros[0].dockerVersion, '27.3.1');
    assert.equal(data.env.distros[1].dockerAvailable, false);
  });

  function countEnvProbeCalls(runner: FakeWslDockerRunner): number {
    return runner.calls.filter((c) => c.command === 'wsl' && c.args[0] === '-l' && c.args[1] === '-v').length;
  }

  it('caches a ready env probe within TTL and re-probes after expiry', async () => {
    let clock = 1_000;
    const { manager, runner } = createTestEnv({
      envCacheTtlMs: 60_000,
      envNow: () => clock,
    });

    const first = await manager.getEnvStatus();
    assert.equal(first.wslAvailable, true);
    assert.equal(countEnvProbeCalls(runner), 1);

    clock += 59_999;
    const cached = await manager.getEnvStatus();
    assert.equal(cached.wslAvailable, true);
    assert.equal(countEnvProbeCalls(runner), 1);

    clock += 2;
    const refreshed = await manager.getEnvStatus();
    assert.equal(refreshed.wslAvailable, true);
    assert.equal(countEnvProbeCalls(runner), 2);
  });

  it('bypasses the cache when forceRefresh is true and supports route ?refresh=1', async () => {
    let clock = 1_000;
    const { manager, runner, app } = createTestEnv({
      envCacheTtlMs: 60_000,
      envNow: () => clock,
    });

    await manager.getEnvStatus();
    assert.equal(countEnvProbeCalls(runner), 1);

    const forced = await manager.getEnvStatus({ forceRefresh: true });
    assert.equal(forced.wslAvailable, true);
    assert.equal(countEnvProbeCalls(runner), 2);

    const res = await app.request('/api/wsl-containers/env?refresh=1');
    assert.equal(res.status, 200);
    const data = (await res.json()) as { env: { wslAvailable: boolean } };
    assert.equal(data.env.wslAvailable, true);
    assert.equal(countEnvProbeCalls(runner), 3);

    const resTrue = await app.request('/api/wsl-containers/env?refresh=true');
    assert.equal(resTrue.status, 200);
    assert.equal(countEnvProbeCalls(runner), 4);
  });

  it('does not cache failed probes or envs without a docker-ready distro', async () => {
    let clock = 1_000;
    const runner = new FakeWslDockerRunner();
    runner.dockerError = 'Docker daemon not running';
    const { manager } = createTestEnv({
      runner,
      envCacheTtlMs: 60_000,
      envNow: () => clock,
    });

    const first = await manager.getEnvStatus();
    assert.equal(first.distros[0].dockerAvailable, false);
    assert.equal(countEnvProbeCalls(runner), 1);

    // Not cached: immediate retry re-probes.
    await manager.getEnvStatus();
    assert.equal(countEnvProbeCalls(runner), 2);

    // wsl unavailable / non-windows are also never cached.
    runner.wslListStdout = '';
    runner.dockerError = '';
    const linuxEnv = createTestEnv({ platform: 'linux', envCacheTtlMs: 60_000, envNow: () => clock });
    await linuxEnv.manager.getEnvStatus();
    await linuxEnv.manager.getEnvStatus();
    assert.equal(countEnvProbeCalls(linuxEnv.runner), 0);
  });

  it('coalesces concurrent getEnvStatus calls into a single in-flight probe', async () => {
    const { manager, runner } = createTestEnv({ envCacheTtlMs: 60_000 });

    const [a, b, c] = await Promise.all([
      manager.getEnvStatus(),
      manager.getEnvStatus(),
      manager.getEnvStatus({ forceRefresh: true }),
    ]);
    assert.equal(countEnvProbeCalls(runner), 1);
    assert.equal(a.wslAvailable, true);
    assert.equal(b.wslAvailable, true);
    assert.equal(c.wslAvailable, true);
  });

  it('probes multiple WSL2 distros in parallel and preserves order', async () => {
    const { manager, runner } = createTestEnv({ envCacheTtlMs: 0 });
    runner.wslListStdout =
      '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Alpine    Stopped         2\r\n  Debian    Stopped         1\r\n';

    const pending: Array<() => void> = [];
    const inFlightDistros: string[] = [];
    let releaseAll!: () => void;
    const allStarted = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const originalExec = runner.exec.bind(runner);
    runner.exec = async (command, args, options) => {
      if (command === 'wsl' && args[0] === '-d' && args.includes('version')) {
        const distro = args[1];
        inFlightDistros.push(distro);
        await new Promise<void>((resolve) => {
          pending.push(resolve);
          if (pending.length === 2) releaseAll();
        });
      }
      return originalExec(command, args, options);
    };

    const envPromise = manager.getEnvStatus();
    await allStarted;
    // Both WSL2 distro probes were started before either resolved.
    assert.deepEqual(inFlightDistros, ['Ubuntu', 'Alpine']);
    for (const resolve of pending.splice(0)) resolve();

    const env = await envPromise;
    assert.deepEqual(env.distros.map((d) => d.name), ['Ubuntu', 'Alpine', 'Debian']);
    assert.equal(env.distros[0].dockerAvailable, true);
    assert.equal(env.distros[1].dockerAvailable, true);
    assert.equal(env.distros[2].dockerAvailable, false);
    assert.equal(env.distros[2].version, 1);
  });

  it('creates stateless container without --rm, only single :ro mount, and tracks lifecycle', async () => {
    const { app, runner, db } = createTestEnv();

    const createRes = await app.request('/api/wsl-containers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Worker One', clis: ['claude-code'] }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      container: {
        nodeId: string;
        containerName: string;
        containerId: string;
        imageTag: string;
        port: number;
        runtimeState: string;
        sameInstance: boolean;
        recreateCount: number;
        lastRecreatedAt: string | null;
        loginCommands: Array<{ cli: string; command: string }>;
      };
    };

    const c = created.container;
    assert.equal(c.imageTag, 'super-agent-node-lite:claude-code');
    assert.equal(c.port, 28732);
    assert.equal(c.runtimeState, 'running');
    assert.equal(c.sameInstance, true);
    assert.equal(c.recreateCount, 0);
    assert.equal(c.lastRecreatedAt, null);
    assert.equal(c.loginCommands.length, 1);

    // Inspect recorded docker run flags.
    const runCall = runner.calls.find((call) => call.args.includes('run'));
    assert.ok(runCall, 'expected docker run call');
    assert.ok(!runCall.args.includes('--rm'), 'docker run must NOT include --rm');
    const volumeFlags = runCall.args.reduce<string[]>((acc, arg, idx) => {
      if (arg === '-v' && runCall.args[idx + 1]) acc.push(runCall.args[idx + 1]);
      return acc;
    }, []);
    assert.equal(volumeFlags.length, 2, 'must mount /app:ro and persistent home volume');
    assert.ok(volumeFlags[0].endsWith(':/app:ro'));
    assert.equal(volumeFlags[1], `${buildHomeVolumeName(c.containerName)}:/root`);
    assert.ok(runCall.args.includes('super-agent.managed=true'));
    assert.ok(runCall.args.includes('NODE_CONFIG_DIR=/tmp/sa-config'));
    assert.ok(runCall.args.includes('NODE_WORKDIR=/tmp/sa-workspaces'));
    assert.ok(runCall.args.includes('SUPER_AGENT_HARNESSES=/app/harnesses'));
    assert.ok(runCall.args.includes('IS_SANDBOX=1'));

    // Stop preserves container and containerId.
    const stopRes = await app.request(`/api/wsl-containers/${c.nodeId}/stop`, { method: 'POST' });
    assert.equal(stopRes.status, 200);
    const stopped = (await stopRes.json()) as { container: { runtimeState: string; containerId: string; recreateCount: number } };
    assert.equal(stopped.container.runtimeState, 'stopped');
    assert.equal(stopped.container.containerId, c.containerId);
    assert.equal(stopped.container.recreateCount, 0);

    // Start preserves containerId & recreateCount.
    const startRes = await app.request(`/api/wsl-containers/${c.nodeId}/start`, { method: 'POST' });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as { container: { runtimeState: string; containerId: string; recreateCount: number } };
    assert.equal(started.container.runtimeState, 'running');
    assert.equal(started.container.containerId, c.containerId);
    assert.equal(started.container.recreateCount, 0);

    // Restart preserves containerId & recreateCount.
    const restartRes = await app.request(`/api/wsl-containers/${c.nodeId}/restart`, { method: 'POST' });
    assert.equal(restartRes.status, 200);
    const restarted = (await restartRes.json()) as { container: { runtimeState: string; containerId: string; sameInstance: boolean; recreateCount: number } };
    assert.equal(restarted.container.runtimeState, 'running');
    assert.equal(restarted.container.sameInstance, true);
    assert.equal(restarted.container.recreateCount, 0);

    // Recreate keeps nodeId & port, swaps containerId, increments recreateCount, sets lastRecreatedAt.
    const recreateRes = await app.request(`/api/wsl-containers/${c.nodeId}/recreate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clis: ['codex'] }),
    });
    assert.equal(recreateRes.status, 200);
    const recreated = (await recreateRes.json()) as {
      container: {
        nodeId: string;
        port: number;
        containerId: string;
        imageTag: string;
        recreateCount: number;
        lastRecreatedAt: string | null;
        sameInstance: boolean;
      };
    };
    assert.equal(recreated.container.nodeId, c.nodeId);
    assert.equal(recreated.container.port, c.port);
    assert.notEqual(recreated.container.containerId, c.containerId);
    assert.equal(recreated.container.imageTag, 'super-agent-node-lite:codex');
    assert.equal(recreated.container.recreateCount, 1);
    assert.ok(recreated.container.lastRecreatedAt !== null);
    assert.equal(recreated.container.sameInstance, true);

    // External deletion is detected as missing.
    runner.containers.delete(c.containerName);
    const listRes = await app.request('/api/wsl-containers');
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      containers: Array<{ runtimeState: string; sameInstance: boolean; liveContainerId: string | null }>;
    };
    assert.equal(listed.containers.length, 1);
    assert.equal(listed.containers[0].runtimeState, 'missing');
    assert.equal(listed.containers[0].sameInstance, false);
    assert.equal(listed.containers[0].liveContainerId, null);

    // Delete removes DB record cleanly.
    const delRes = await app.request(`/api/wsl-containers/${c.nodeId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.deepEqual(await delRes.json(), { ok: true });
    assert.equal(db.getWslManagedContainer(c.nodeId), null);
  });

  it('refuses to operate on containers without super-agent.managed=true label', async () => {
    const { db, runner, manager } = createTestEnv();
    db.upsertWslManagedContainer({
      nodeId: 'wsl-victim',
      name: 'User Container',
      wslDistro: 'Ubuntu',
      containerName: 'my-own-db',
      containerId: 'cid-user',
      imageTag: 'postgres:16',
      clis: [],
      mountedProjectIds: [],
      port: 28735,
      endpoint: 'http://127.0.0.1:28735',
      recreateCount: 0,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
      lastRecreatedAt: null,
    });
    runner.containers.set('my-own-db', {
      id: 'cid-user',
      name: 'my-own-db',
      state: 'running',
      labels: {},
      image: 'postgres:16',
    });

    for (const action of [
      () => manager.start('wsl-victim'),
      () => manager.stop('wsl-victim'),
      () => manager.restart('wsl-victim'),
      () => manager.recreate('wsl-victim'),
      () => manager.remove('wsl-victim'),
    ]) {
      await assert.rejects(
        action,
        (err: unknown) => err instanceof WslContainerError && err.status === 403,
      );
    }
    assert.ok(runner.containers.has('my-own-db'), 'unmanaged container must remain untouched');
  });

  it('mounts persistent home volume, read-only projects, git compat envs, and control URL', async () => {
    const projectMap = new Map<string, string>([
      ['proj-a', 'D:\\Repos\\alpha'],
      ['proj-b', 'C:\\work\\beta'],
    ]);
    const runner = new FakeWslDockerRunner();
    const { app, db } = createTestEnv({
      runner,
      resolveProjectPath: (id) => projectMap.get(id) ?? null,
      controlPlanePort: 4310,
    });

    assert.equal(WSL_CONTAINER_PROJECTS_ROOT, '/projects');
    assert.equal(getWslContainerProjectMountPath('proj:a/1'), '/projects/proj_a_1');
    assert.equal(buildHomeVolumeName('sa-node-abcd1234'), 'sa-home-abcd1234');
    assert.equal(parseDefaultGatewayIp('default via 172.24.0.1 dev eth0'), '172.24.0.1');

    const createRes = await app.request('/api/wsl-containers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Mounted Node',
        clis: ['claude-code'],
        mountedProjectIds: ['proj-a', 'proj-a'],
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      container: { nodeId: string; containerName: string; mountedProjectIds: string[] };
    };
    const c = created.container;
    assert.deepEqual(c.mountedProjectIds, ['proj-a']);

    const runCall = runner.calls.find(
      (call) => call.command === 'wsl' && call.args.includes('run'),
    );
    assert.ok(runCall);
    const expectedVol = `${buildHomeVolumeName(c.containerName)}:/root`;
    assert.ok(runCall.args.includes(expectedVol), `expected named volume ${expectedVol}`);
    assert.ok(runCall.args.includes('/mnt/d/Repos/alpha:/projects/proj-a:ro'));
    assert.ok(runCall.args.includes('GIT_OPTIONAL_LOCKS=0'));
    assert.ok(runCall.args.includes('GIT_CONFIG_COUNT=1'));
    assert.ok(runCall.args.includes('GIT_CONFIG_KEY_0=safe.directory'));
    assert.ok(runCall.args.includes('GIT_CONFIG_VALUE_0=*'));
    assert.ok(runCall.args.includes('SUPER_AGENT_CONTROL_URL=http://172.24.0.1:4310'));
    assert.ok(runCall.args.includes('NO_PROXY=localhost,127.0.0.1,172.24.0.1'));
    assert.ok(runCall.args.includes('no_proxy=localhost,127.0.0.1,172.24.0.1'));

    // PUT /:nodeId/mounts updates mountedProjectIds and recreates container preserving home volume.
    const mountsRes = await app.request(`/api/wsl-containers/${c.nodeId}/mounts`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mountedProjectIds: ['proj-a', 'proj-b', 'proj-b'] }),
    });
    assert.equal(mountsRes.status, 200);
    const updated = (await mountsRes.json()) as {
      container: { mountedProjectIds: string[]; recreateCount: number };
    };
    assert.deepEqual(updated.container.mountedProjectIds, ['proj-a', 'proj-b']);
    assert.equal(updated.container.recreateCount, 1);

    const runCalls = runner.calls.filter(
      (call) => call.command === 'wsl' && call.args.includes('run'),
    );
    const secondRun = runCalls[1];
    assert.ok(secondRun.args.includes(expectedVol));
    assert.ok(secondRun.args.includes('/mnt/d/Repos/alpha:/projects/proj-a:ro'));
    assert.ok(secondRun.args.includes('/mnt/c/work/beta:/projects/proj-b:ro'));

    // Unknown project returns 400.
    const badMountsRes = await app.request(`/api/wsl-containers/${c.nodeId}/mounts`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mountedProjectIds: ['missing-proj'] }),
    });
    assert.equal(badMountsRes.status, 400);

    // Best-effort volume cleanup on remove does not throw even if docker volume rm fails.
    runner.volumeRmExitCode = 1;
    const delRes = await app.request(`/api/wsl-containers/${c.nodeId}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const volRmCall = runner.calls.find(
      (call) => call.args.includes('volume') && call.args.includes('rm'),
    );
    assert.ok(volRmCall);
    assert.ok(volRmCall.args.includes(buildHomeVolumeName(c.containerName)));
    assert.equal(db.getWslManagedContainer(c.nodeId), null);
  });

  it('caches host gateway IP on success, skips caching failures, and enriches NodeInfo', async () => {
    let nowMs = 1_000;
    const runner = new FakeWslDockerRunner();
    const { db, manager } = createTestEnv({
      runner,
      envCacheTtlMs: 60_000,
      envNow: () => nowMs,
      controlPlanePort: 4310,
    });

    // Failure is not cached.
    runner.gatewayRouteExitCode = 1;
    assert.equal(await manager.resolveHostGatewayIp('Ubuntu'), null);
    runner.gatewayRouteExitCode = 0;
    assert.equal(await manager.resolveHostGatewayIp('Ubuntu'), '172.24.0.1');

    const routeCallsAfterFirstOk = runner.calls.filter((call) => call.args.includes('route')).length;
    assert.equal(routeCallsAfterFirstOk, 2);

    // Within TTL, cached value is returned without invoking wsl again.
    nowMs += 30_000;
    assert.equal(await manager.resolveHostGatewayIp('Ubuntu'), '172.24.0.1');
    assert.equal(runner.calls.filter((call) => call.args.includes('route')).length, 2);

    // Past TTL, re-probes.
    nowMs += 31_000;
    runner.gatewayRouteStdout = 'default via 172.25.0.1 dev eth0\n';
    assert.equal(await manager.resolveHostGatewayIp('Ubuntu'), '172.25.0.1');
    assert.equal(runner.calls.filter((call) => call.args.includes('route')).length, 3);

    // DB enrichment for NodeInfo: isLocalWsl + mountedProjectIds.
    db.upsertNode({
      id: 'wsl-meta-1',
      name: 'WSL Meta',
      kind: 'remote',
      endpoint: 'http://127.0.0.1:28740',
      status: 'online',
      specs: { cpu: 4, memoryGb: 8, os: 'linux', arch: 'x64', hostname: 'wsl' },
      metrics: { cpuPercent: 1, memoryPercent: 10 },
    });
    db.upsertWslManagedContainer({
      nodeId: 'wsl-meta-1',
      name: 'WSL Meta',
      wslDistro: 'Ubuntu',
      containerName: 'sa-node-meta1',
      containerId: 'cid-meta-1',
      imageTag: 'super-agent-node-lite:base',
      clis: [],
      mountedProjectIds: ['proj-x'],
      port: 28740,
      endpoint: 'http://127.0.0.1:28740',
      recreateCount: 0,
      createdAt: '2026-12-28T00:00:00.000Z',
      updatedAt: '2026-12-28T00:00:00.000Z',
      lastRecreatedAt: null,
    });

    const node = db.getNode('wsl-meta-1');
    assert.equal(node?.isLocalWsl, true);
    assert.deepEqual(node?.mountedProjectIds, ['proj-x']);
    assert.equal(await manager.resolveControlPlaneUrl('wsl-meta-1'), 'http://172.25.0.1:4310');
  });
});
