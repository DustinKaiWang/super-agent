import readline from 'node:readline';
import { VERSION as PI_SDK_VERSION } from '@mariozechner/pi-coding-agent';
import {
  HarnessCommandSchema,
  type ApprovalDecision,
  type DetectedModel,
  type HarnessCommand,
  type HarnessEvent,
} from '@super-agent/protocol';
import type { PiProviderInput } from './provider.js';
import {
  ActiveSessionRegistry,
  handleCompactSession,
  handleRunTurn,
  type CompactSessionCommand,
  type RunTurnCommand,
} from './session-runner.js';

const DEFAULT_MODELS: DetectedModel[] = [
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', source: 'detected' },
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', source: 'detected' },
  { id: 'gpt-4o', name: 'GPT-4o', source: 'detected' },
  { id: 'gpt-4.1', name: 'GPT-4.1', source: 'detected' },
];

const registry = new ActiveSessionRegistry();
const pendingApprovals = new Map<string, (decision: ApprovalDecision) => void>();

function emit(event: HarnessEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function extractRawExtensions(raw: unknown): {
  protocol?: string;
  systemPrompt?: string;
} {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const provider =
    obj.provider && typeof obj.provider === 'object'
      ? (obj.provider as Record<string, unknown>)
      : undefined;
  return {
    ...(typeof provider?.protocol === 'string' ? { protocol: provider.protocol } : {}),
    ...(typeof obj.systemPrompt === 'string' ? { systemPrompt: obj.systemPrompt } : {}),
  };
}

function mergeProvider(
  base: HarnessCommand extends { provider?: infer P } ? P : unknown,
  protocol?: string,
): PiProviderInput | undefined {
  if (!base && !protocol) return undefined;
  return {
    ...(base && typeof base === 'object' ? (base as PiProviderInput) : {}),
    ...(protocol ? { protocol } : {}),
  };
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let raw: unknown;
  let cmd: HarnessCommand;
  try {
    raw = JSON.parse(trimmed);
    cmd = HarnessCommandSchema.parse(raw);
  } catch (err) {
    emit({
      type: 'error',
      code: 'INVALID_COMMAND',
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const ext = extractRawExtensions(raw);

  switch (cmd.type) {
    case 'probe': {
      emit({
        type: 'probe_result',
        reqId: cmd.reqId,
        models: DEFAULT_MODELS,
        cliStatus: {
          ok: true,
          binary: 'pi-sdk',
          version: PI_SDK_VERSION,
          message: `内置 Pi SDK 可用 (v${PI_SDK_VERSION})，无需外部 CLI`,
        },
        features: {
          resume: true,
          modelSwitchInSession: true,
          mcp: false,
        },
        version: PI_SDK_VERSION,
      });
      break;
    }
    case 'run_turn': {
      const enriched: RunTurnCommand = {
        ...cmd,
        provider: mergeProvider(cmd.provider, ext.protocol),
        ...(ext.systemPrompt ? { systemPrompt: ext.systemPrompt } : {}),
      };
      void handleRunTurn(enriched, emit, { registry });
      break;
    }
    case 'compact_session': {
      const enriched: CompactSessionCommand = {
        ...cmd,
        provider: mergeProvider(cmd.provider, ext.protocol),
      };
      void handleCompactSession(enriched, emit, { registry });
      break;
    }
    case 'approval_response': {
      const resolve = pendingApprovals.get(cmd.approvalId);
      if (resolve) {
        pendingApprovals.delete(cmd.approvalId);
        resolve(cmd.decision);
      }
      break;
    }
    case 'cancel': {
      void registry.cancel(cmd.sessionId);
      break;
    }
  }
});
