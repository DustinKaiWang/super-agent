import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { GpuMetrics, NodeMetrics, NodeRuntimeKind, NodeSpecs, NodeToolchains } from '@super-agent/protocol';

const execFileAsync = promisify(execFile);

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function bytesToGb(bytes: number): number {
  return round1(bytes / (1024 ** 3));
}

function readTextSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function detectRuntimeKind(): NodeRuntimeKind {
  if (process.platform === 'linux') {
    if (fs.existsSync('/.dockerenv')) return 'docker';
    const cgroup = readTextSafe('/proc/1/cgroup') ?? '';
    if (cgroup.includes('docker') || cgroup.includes('containerd') || cgroup.includes('kubepods')) {
      return 'docker';
    }
    const osRelease = readTextSafe('/proc/version') ?? '';
    if (osRelease.toLowerCase().includes('microsoft')) return 'wsl';
  }
  return 'host';
}

function readDockerCgroupLimits(): { cpuCores: number | null; ramTotalBytes: number | null; ramUsedBytes: number | null } {
  if (process.platform !== 'linux') {
    return { cpuCores: null, ramTotalBytes: null, ramUsedBytes: null };
  }

  // cgroup v2
  const memMaxV2 = readTextSafe('/sys/fs/cgroup/memory.max');
  const memCurV2 = readTextSafe('/sys/fs/cgroup/memory.current');
  const cpuMaxV2 = readTextSafe('/sys/fs/cgroup/cpu.max');

  let ramTotalBytes: number | null = null;
  let ramUsedBytes: number | null = null;
  let cpuCores: number | null = null;

  if (memMaxV2 && memMaxV2 !== 'max') {
    const parsed = Number(memMaxV2);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < os.totalmem() * 1.1) {
      ramTotalBytes = parsed;
    }
  }
  if (memCurV2) {
    const parsed = Number(memCurV2);
    if (Number.isFinite(parsed) && parsed >= 0) ramUsedBytes = parsed;
  }
  if (cpuMaxV2) {
    const [quotaStr, periodStr] = cpuMaxV2.split(/\s+/);
    if (quotaStr && quotaStr !== 'max' && periodStr) {
      const q = Number(quotaStr);
      const p = Number(periodStr);
      if (Number.isFinite(q) && Number.isFinite(p) && q > 0 && p > 0) {
        cpuCores = Math.max(1, Math.round((q / p) * 10) / 10);
      }
    }
  }

  // cgroup v1 fallback
  if (ramTotalBytes === null) {
    const memMaxV1 = readTextSafe('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    if (memMaxV1) {
      const parsed = Number(memMaxV1);
      if (Number.isFinite(parsed) && parsed > 0 && parsed < os.totalmem() * 1.1) {
        ramTotalBytes = parsed;
      }
    }
  }
  if (ramUsedBytes === null) {
    const memCurV1 = readTextSafe('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    if (memCurV1) {
      const parsed = Number(memCurV1);
      if (Number.isFinite(parsed) && parsed >= 0) ramUsedBytes = parsed;
    }
  }

  return { cpuCores, ramTotalBytes, ramUsedBytes };
}

async function sampleDisk(targetPath: string): Promise<{ totalGb: number; freeGb: number }> {
  try {
    const stat = await fs.promises.statfs(targetPath);
    const total = Number(stat.blocks) * Number(stat.bsize);
    const free = Number(stat.bavail) * Number(stat.bsize);
    return { totalGb: bytesToGb(total), freeGb: bytesToGb(free) };
  } catch {
    return { totalGb: 0, freeGb: 0 };
  }
}

async function sampleNvidiaGpu(): Promise<GpuMetrics | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 2000, windowsHide: true },
    );
    const firstLine = stdout.trim().split(/\r?\n/)[0];
    if (!firstLine) return null;
    const [name, utilStr, usedMbStr, totalMbStr] = firstLine.split(',').map((s) => s.trim());
    if (!name) return null;
    return {
      name,
      utilPct: Math.round(Number(utilStr) || 0),
      vramUsedGb: round1((Number(usedMbStr) || 0) / 1024),
      vramTotalGb: round1((Number(totalMbStr) || 0) / 1024),
    };
  } catch {
    return null;
  }
}

interface CpuSnapshot {
  idle: number;
  total: number;
}

function takeCpuSnapshot(): CpuSnapshot {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
  }
  return { idle, total };
}

const DEFAULT_TOOLCHAIN_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_TOOLCHAIN_CACHE_TTL_MS = 5 * 60 * 1000;
const VERSION_PATTERN = /\d+(?:\.\d+)+/;

export interface ToolchainProbeOptions {
  timeoutMs: number;
  windowsHide: boolean;
}

export type ToolchainProbeRunner = (
  command: string,
  args: string[],
  options: ToolchainProbeOptions,
) => string;

export interface DetectNodeToolchainsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (target: string) => boolean;
  runProbe?: ToolchainProbeRunner;
  probeTimeoutMs?: number;
}

export interface HardwareSamplerOptions {
  toolchainCacheTtlMs?: number;
  detectToolchains?: () => NodeToolchains;
  now?: () => number;
}

function defaultRunProbe(command: string, args: string[], options: ToolchainProbeOptions): string {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      timeout: options.timeoutMs,
      windowsHide: options.windowsHide,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    const failure = error as { stdout?: string | Buffer; stderr?: string | Buffer };
    const stdout = failure.stdout ? String(failure.stdout) : '';
    const stderr = failure.stderr ? String(failure.stderr) : '';
    return `${stdout}\n${stderr}`;
  }
}

function isWindowsStorePythonShim(output: string): boolean {
  return /microsoft store|python was not found|app execution alias/i.test(output);
}

function extractDottedVersion(text: string): string | null {
  const match = VERSION_PATTERN.exec(text);
  return match ? match[0] : null;
}

function probeText(
  runProbe: ToolchainProbeRunner,
  timeoutMs: number,
  command: string,
  args: string[],
): string | null {
  try {
    const output = runProbe(command, args, { timeoutMs, windowsHide: true });
    return typeof output === 'string' && output.trim() ? output : null;
  } catch {
    return null;
  }
}

function probeVersion(
  runProbe: ToolchainProbeRunner,
  timeoutMs: number,
  command: string,
  args: string[],
  options: { rejectWindowsStorePython?: boolean } = {},
): string | null {
  const output = probeText(runProbe, timeoutMs, command, args);
  if (!output) return null;
  if (options.rejectWindowsStorePython && isWindowsStorePythonShim(output)) return null;
  return extractDottedVersion(output);
}

function probeFfmpegVersion(runProbe: ToolchainProbeRunner, timeoutMs: number): string | null {
  const output = probeText(runProbe, timeoutMs, 'ffmpeg', ['-version']);
  if (!output) return null;
  const firstLine = output.split(/\r?\n/, 1)[0] ?? '';
  return extractDottedVersion(firstLine);
}

function pythonCandidates(platform: NodeJS.Platform): Array<{ command: string; args: string[] }> {
  if (platform === 'win32') {
    return [
      { command: 'python', args: ['--version'] },
      { command: 'py', args: ['-3', '--version'] },
      { command: 'python3', args: ['--version'] },
    ];
  }
  return [
    { command: 'python3', args: ['--version'] },
    { command: 'python', args: ['--version'] },
  ];
}

function hasOdaConverter(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  existsSync: (target: string) => boolean,
): boolean {
  if (env.ODA_FILE_CONVERTER?.trim()) return true;

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const executableNames =
    platform === 'win32'
      ? ['ODAFileConverter.exe', 'ODAFileConverter']
      : ['ODAFileConverter', 'oda-file-converter'];
  const rawPath = platform === 'win32' ? (env.PATH ?? env.Path ?? env.path ?? '') : (env.PATH ?? '');
  const pathDirs = rawPath
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const conventionalDirs =
    platform === 'win32'
      ? [env.ProgramFiles, env['ProgramFiles(x86)']].filter((entry): entry is string => Boolean(entry))
      : ['/usr/local/bin', '/usr/bin', '/opt/ODAFileConverter'];
  const searchDirs = [...new Set([...pathDirs, ...conventionalDirs])];

  for (const dir of searchDirs) {
    for (const name of executableNames) {
      if (existsSync(pathApi.join(dir, name))) return true;
    }
  }
  return false;
}

export function detectNodeToolchains(options: DetectNodeToolchainsOptions = {}): NodeToolchains {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const existsSync = options.existsSync ?? ((target: string) => fs.existsSync(target));
  const runProbe = options.runProbe ?? defaultRunProbe;
  const timeoutMs = options.probeTimeoutMs ?? DEFAULT_TOOLCHAIN_PROBE_TIMEOUT_MS;

  const toolchains: NodeToolchains = {};

  for (const candidate of pythonCandidates(platform)) {
    const version = probeVersion(runProbe, timeoutMs, candidate.command, candidate.args, {
      rejectWindowsStorePython: platform === 'win32',
    });
    if (version) {
      toolchains.python = version;
      break;
    }
  }

  const uvVersion = probeVersion(runProbe, timeoutMs, 'uv', ['--version']);
  if (uvVersion) toolchains.uv = uvVersion;

  const ffmpegVersion = probeFfmpegVersion(runProbe, timeoutMs);
  if (ffmpegVersion) toolchains.ffmpeg = ffmpegVersion;

  for (const command of ['soffice', 'libreoffice']) {
    const version = probeVersion(runProbe, timeoutMs, command, ['--version']);
    if (version) {
      toolchains.libreoffice = version;
      break;
    }
  }

  if (hasOdaConverter(platform, env, existsSync)) {
    toolchains.oda = 'available';
  }

  return toolchains;
}

export class HardwareSampler {
  private prevCpu: CpuSnapshot = takeCpuSnapshot();
  private gpuSupported: boolean | null = null;
  private toolchainCache: { value: NodeToolchains; sampledAt: number } | null = null;
  private readonly toolchainCacheTtlMs: number;
  private readonly detectToolchains: () => NodeToolchains;
  private readonly toolchainNow: () => number;

  constructor(options: HardwareSamplerOptions = {}) {
    this.toolchainCacheTtlMs = options.toolchainCacheTtlMs ?? DEFAULT_TOOLCHAIN_CACHE_TTL_MS;
    this.detectToolchains = options.detectToolchains ?? (() => detectNodeToolchains());
    this.toolchainNow = options.now ?? Date.now;
  }

  private getToolchains(): NodeToolchains {
    const now = this.toolchainNow();
    if (this.toolchainCache && now - this.toolchainCache.sampledAt < this.toolchainCacheTtlMs) {
      return { ...this.toolchainCache.value };
    }

    let value: NodeToolchains;
    try {
      value = this.detectToolchains();
    } catch {
      value = {};
    }
    this.toolchainCache = { value, sampledAt: now };
    return { ...value };
  }

  async collectSpecs(workPath = process.cwd()): Promise<NodeSpecs> {
    const runtime = detectRuntimeKind();
    const hostCores = os.cpus().length || 1;
    const hostRamBytes = os.totalmem();
    const cgroup = runtime === 'docker' ? readDockerCgroupLimits() : { cpuCores: null, ramTotalBytes: null, ramUsedBytes: null };

    const cpuCores = cgroup.cpuCores ?? hostCores;
    const ramTotalGb = bytesToGb(cgroup.ramTotalBytes ?? hostRamBytes);
    const disk = await sampleDisk(workPath);

    const osPretty =
      process.platform === 'win32'
        ? `Windows ${os.release()}`
        : process.platform === 'darwin'
          ? `macOS ${os.release()}`
          : `Linux ${os.release()}`;

    return {
      os: osPretty,
      arch: os.arch(),
      runtime,
      cpuCores,
      cpuLabel: cgroup.cpuCores !== null ? `${cpuCores}c quota` : `${cpuCores}c`,
      ramTotalGb,
      diskTotalGb: disk.totalGb,
      cgroupLimited: cgroup.cpuCores !== null || cgroup.ramTotalBytes !== null,
      toolchains: this.getToolchains(),
    };
  }

  async collectMetrics(activeOperators: number, workPath = process.cwd()): Promise<NodeMetrics> {
    const nowCpu = takeCpuSnapshot();
    const idleDelta = nowCpu.idle - this.prevCpu.idle;
    const totalDelta = nowCpu.total - this.prevCpu.total;
    this.prevCpu = nowCpu;

    const cpuPct = totalDelta > 0 ? Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100))) : 0;

    const runtime = detectRuntimeKind();
    const cgroup = runtime === 'docker' ? readDockerCgroupLimits() : { cpuCores: null, ramTotalBytes: null, ramUsedBytes: null };

    const ramTotalBytes = cgroup.ramTotalBytes ?? os.totalmem();
    const ramUsedBytes = cgroup.ramUsedBytes ?? (os.totalmem() - os.freemem());
    const ramFreeBytes = Math.max(0, ramTotalBytes - ramUsedBytes);

    const disk = await sampleDisk(workPath);

    let gpu: GpuMetrics | null = null;
    if (this.gpuSupported !== false) {
      gpu = await sampleNvidiaGpu();
      if (this.gpuSupported === null) {
        this.gpuSupported = gpu !== null;
      }
    }

    return {
      cpuPct,
      ramUsedGb: bytesToGb(ramUsedBytes),
      ramFreeGb: bytesToGb(ramFreeBytes),
      diskFreeGb: disk.freeGb,
      gpu,
      activeOperators,
      sampledAt: new Date().toISOString(),
    };
  }
}
