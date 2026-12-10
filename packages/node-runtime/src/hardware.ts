import os from 'node:os';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { GpuMetrics, NodeMetrics, NodeRuntimeKind, NodeSpecs } from '@super-agent/protocol';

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

export class HardwareSampler {
  private prevCpu: CpuSnapshot = takeCpuSnapshot();
  private gpuSupported: boolean | null = null;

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
