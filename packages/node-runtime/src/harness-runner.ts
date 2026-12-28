import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { mergeChildEnv } from './bundled-skills-env.js';
import {
  HarnessEventSchema,
  HarnessManifestSchema,
  type ApprovalDecision,
  type HarnessCommand,
  type HarnessEvent,
  type HarnessManifest,
  type ImageAttachment,
  type McpServerConfig,
  type PermissionLevel,
  type ProviderConfig,
  type ReasoningEffort,
} from '@super-agent/protocol';

export interface DiscoveredHarness {
  manifest: HarnessManifest;
  dir: string;
}

/**
 * Build a friendly, bilingual message for a harness spawn failure so operators
 * immediately understand the root cause (e.g. missing system Python runtime).
 */
export function describeSpawnFailure(
  err: NodeJS.ErrnoException,
  resolvedBin: string,
  harnessId: string,
): string {
  if (err.code === 'ENOENT') {
    const base = path.basename(resolvedBin).toLowerCase();
    if (base === 'python' || base === 'python3') {
      return `Harness "${harnessId}" failed to start: no system Python runtime found ("${resolvedBin}"). ` +
        `未检测到系统 Python 运行环境（python/python3），无法启动该引擎，请先安装 Python 3 后重试。`;
    }
    return `Harness "${harnessId}" failed to start: executable not found ("${resolvedBin}"). ` +
      `未找到引擎可执行文件 "${resolvedBin}"，请检查该 harness manifest.json 的 command 配置。`;
  }
  const code = err.code ? ` (code=${err.code})` : '';
  return `Harness "${harnessId}" failed to start (bin=${resolvedBin}): ${err.message}${code}`;
}

export function discoverHarnesses(harnessesRoot: string): DiscoveredHarness[] {
  if (!fs.existsSync(harnessesRoot)) return [];
  const entries = fs.readdirSync(harnessesRoot, { withFileTypes: true });
  const results: DiscoveredHarness[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(harnessesRoot, entry.name);
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const manifest = HarnessManifestSchema.parse(raw);
      results.push({ manifest, dir });
    } catch (err) {
      console.error(`[node-runtime] Invalid harness manifest at ${manifestPath}:`, err);
    }
  }

  return results;
}

class HarnessProcess extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stderrBuf: string[] = [];

  constructor(
    private readonly entry: DiscoveredHarness,
    /**
     * Extra env for the harness child process, e.g. the bundled-skills paths
     * resolved against THIS node's filesystem. Ambient `process.env` is the
     * base, and any non-empty entry here overrides it — a stale or empty
     * ambient value must never blank out a freshly discovered path.
     */
    private readonly extraEnv: Record<string, string> = {},
  ) {
    super();
  }

  ensureStarted(): void {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return;
    }

    const [bin, ...args] = this.entry.manifest.command;
    // Resolve a bare "node" to the exact runtime executing this process so
    // Node-based adapters (e.g. deepseek adapter.mjs) never depend on a PATH
    // node install — critical for the packaged desktop/node bundles.
    const resolvedBin = bin === 'node' ? process.execPath : bin;
    const child = spawn(resolvedBin, args, {
      cwd: this.entry.dir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: mergeChildEnv(process.env, this.extraEnv),
    });

    this.child = child;
    this.stderrBuf = [];

    // Guards against double emission when both 'error' and 'exit' fire for the
    // same spawn attempt (e.g. ENOENT), so state is mutated exactly once.
    let settled = false;

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const parsed = JSON.parse(trimmed);
        const event = HarnessEventSchema.parse(parsed);
        this.emit('event', event);
      } catch (err) {
        console.error(`[harness:${this.entry.manifest.id}] Unparseable stdout line:`, trimmed, err);
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      this.stderrBuf.push(text);
      if (this.stderrBuf.length > 50) this.stderrBuf.shift();
      console.error(`[harness:${this.entry.manifest.id}:stderr]`, text.trimEnd());
      this.emit('stderr', text);
    });

    // Without this listener, a failed spawn (e.g. missing Python -> ENOENT)
    // surfaces as an uncaught 'error' event and takes down the whole backend.
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      this.child = null;
      const message = describeSpawnFailure(err, resolvedBin, this.entry.manifest.id);
      console.error(`[harness:${this.entry.manifest.id}] ${message}`);
      this.emit('spawn_error', { code: err.code ?? 'SPAWN_ERROR', message });
    });

    // Writing to the stdin of a child that already exited can raise EPIPE; the
    // listener keeps that from becoming an uncaught exception. This is *not*
    // reported as a spawn failure — a normal dispose() can also trigger it.
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      console.error(`[harness:${this.entry.manifest.id}] stdin error:`, err.message);
    });

    child.on('exit', (code, signal) => {
      if (settled) return; // spawn_error already handled this attempt
      settled = true;
      this.child = null;
      this.emit('exit', { code, signal, stderr: this.stderrBuf.join('') });
    });
  }

  send(cmd: HarnessCommand): void {
    this.ensureStarted();
    if (!this.child?.stdin.writable) {
      throw new Error(`Harness ${this.entry.manifest.id} stdin is not writable`);
    }
    try {
      this.child.stdin.write(`${JSON.stringify(cmd)}\n`);
    } catch (err) {
      // Bottom-out synchronous write failures (e.g. EPIPE to a dead child)
      // so they surface as a descriptive error instead of a process crash.
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Harness ${this.entry.manifest.id} stdin write failed: ${message}`);
    }
  }

  dispose(): void {
    if (this.child && this.child.exitCode === null) {
      this.child.kill();
    }
    this.child = null;
  }
}

export interface HarnessManagerOptions {
  /**
   * Env merged into every harness child process (Operator sessions included).
   * Callers pass `resolveBundledSkillsEnv({ entryDir })` so each node injects
   * paths that exist on its own filesystem — never a path from another node.
   */
  env?: Record<string, string>;
}

export class HarnessManager extends EventEmitter {
  private readonly extraEnv: Record<string, string>;
  private discovered = new Map<string, DiscoveredHarness>();
  private procs = new Map<string, HarnessProcess>();
  private pendingProbes = new Map<
    string,
    {
      harnessId: string;
      resolve: (ev: Extract<HarnessEvent, { type: 'probe_result' }>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  private pendingCompactions = new Map<
    string,
    {
      harnessId: string;
      resolve: (ev: Extract<HarnessEvent, { type: 'compacted' }>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    private readonly harnessesRoot: string,
    options: HarnessManagerOptions = {},
  ) {
    super();
    this.extraEnv = options.env ?? {};
    this.reload();
  }

  reload(): DiscoveredHarness[] {
    const list = discoverHarnesses(this.harnessesRoot);
    this.discovered.clear();
    for (const item of list) {
      this.discovered.set(item.manifest.id, item);
    }
    return list;
  }

  listDiscovered(): DiscoveredHarness[] {
    return Array.from(this.discovered.values());
  }

  private getOrCreateProcess(harnessId: string): HarnessProcess {
    let proc = this.procs.get(harnessId);
    if (proc) return proc;

    const entry = this.discovered.get(harnessId);
    if (!entry) {
      throw new Error(`Harness "${harnessId}" not found under ${this.harnessesRoot}`);
    }

    proc = new HarnessProcess(entry, this.extraEnv);
    proc.on('event', (event: HarnessEvent) => {
      if (event.type === 'compacted' && event.reqId) {
        const pending = this.pendingCompactions.get(event.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCompactions.delete(event.reqId);
          pending.resolve(event);
          return;
        }
      }
      if (event.type === 'error' && event.reqId) {
        const pending = this.pendingCompactions.get(event.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCompactions.delete(event.reqId);
          pending.reject(new Error(`[${event.code}] ${event.message}`));
          return;
        }
      }
      if (event.type === 'probe_result') {
        const pending = this.pendingProbes.get(event.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingProbes.delete(event.reqId);
          pending.resolve(event);
          return;
        }
      }
      if (event.type === 'error' && event.reqId) {
        const pending = this.pendingProbes.get(event.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingProbes.delete(event.reqId);
          pending.reject(new Error(event.message));
          return;
        }
      }
      this.emit('event', { harnessId, event });
    });

    proc.on('stderr', (text: string) => {
      this.emit('stderr', { harnessId, text });
    });

    proc.on('exit', (info: { code: number | null; signal: string | null; stderr: string }) => {
      this.emit('exit', { harnessId, ...info });
    });

    // A failed spawn (missing runtime, bad manifest command, ...) must fail
    // fast instead of leaving probes/sessions hanging until their timeouts.
    proc.on('spawn_error', (info: { code: string; message: string }) => {
      for (const [reqId, pending] of this.pendingProbes) {
        if (pending.harnessId !== harnessId) continue;
        clearTimeout(pending.timer);
        this.pendingProbes.delete(reqId);
        pending.reject(new Error(info.message));
      }
      for (const [reqId, pending] of this.pendingCompactions) {
        if (pending.harnessId !== harnessId) continue;
        clearTimeout(pending.timer);
        this.pendingCompactions.delete(reqId);
        pending.reject(new Error(info.message));
      }
      // Surface to in-flight sessions through the standard error event path.
      this.emit('event', {
        harnessId,
        event: { type: 'error', code: 'spawn_error', message: info.message } satisfies HarnessEvent,
      });
    });

    this.procs.set(harnessId, proc);
    return proc;
  }

  async probe(
    harnessId: string,
    provider?: ProviderConfig,
    timeoutMs = 15_000,
  ): Promise<Extract<HarnessEvent, { type: 'probe_result' }>> {
    const proc = this.getOrCreateProcess(harnessId);
    const reqId = `probe_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingProbes.delete(reqId);
        reject(new Error(`Probe timeout for harness "${harnessId}" after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingProbes.set(reqId, { harnessId, resolve, reject, timer });
      try {
        proc.send({ type: 'probe', reqId, provider });
      } catch (err) {
        clearTimeout(timer);
        this.pendingProbes.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  runTurn(params: {
    harnessId: string;
    sessionId: string;
    providerSessionId?: string | null;
    model: string;
    cwd: string;
    permissionLevel: PermissionLevel;
    reasoningEffort?: ReasoningEffort;
    provider?: ProviderConfig;
    systemAppend?: string;
    mcpServers?: Record<string, McpServerConfig>;
    prompt: string;
    attachments?: ImageAttachment[];
  }): string {
    const proc = this.getOrCreateProcess(params.harnessId);
    const reqId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    proc.send({
      type: 'run_turn',
      reqId,
      sessionId: params.sessionId,
      providerSessionId: params.providerSessionId ?? null,
      model: params.model,
      cwd: params.cwd,
      permissionLevel: params.permissionLevel,
      reasoningEffort: params.reasoningEffort,
      provider: params.provider,
      systemAppend: params.systemAppend,
      mcpServers: params.mcpServers,
      prompt: params.prompt,
      attachments: params.attachments,
    });
    return reqId;
  }

  async compactSession(
    params: {
      harnessId: string;
      sessionId: string;
      providerSessionId: string;
      model: string;
      cwd: string;
      permissionLevel: PermissionLevel;
      provider?: ProviderConfig;
      customInstructions?: string;
    },
    timeoutMs = 300_000,
  ): Promise<Extract<HarnessEvent, { type: 'compacted' }>> {
    const proc = this.getOrCreateProcess(params.harnessId);
    const reqId = `compact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCompactions.delete(reqId);
        reject(new Error(`Compact timeout for harness "${params.harnessId}" after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCompactions.set(reqId, { harnessId: params.harnessId, resolve, reject, timer });
      try {
        proc.send({
          type: 'compact_session',
          reqId,
          sessionId: params.sessionId,
          providerSessionId: params.providerSessionId,
          model: params.model,
          cwd: params.cwd,
          permissionLevel: params.permissionLevel,
          provider: params.provider,
          customInstructions: params.customInstructions,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCompactions.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  respondApproval(harnessId: string, sessionId: string, approvalId: string, decision: ApprovalDecision): void {
    const proc = this.getOrCreateProcess(harnessId);
    proc.send({ type: 'approval_response', sessionId, approvalId, decision });
  }

  cancelSession(harnessId: string, sessionId: string): void {
    const proc = this.procs.get(harnessId);
    if (!proc) return;
    proc.send({ type: 'cancel', sessionId });
  }

  disposeAll(): void {
    for (const proc of this.procs.values()) {
      proc.dispose();
    }
    this.procs.clear();
  }
}
