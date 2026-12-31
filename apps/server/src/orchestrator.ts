import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HardwareSampler,
  HarnessManager,
  collectWorkspaceUncommittedDiff,
  computeWorktreeDiff,
  detectWorkspaceTopology,
  ensureGoalIntegrationWorktree,
  ensureWorktree,
  getCurrentBranch,
  isGitRepo,
  mergeBranchIntoTarget,
  removeWorktreeAndOptionalBranch,
  resolveBundledSkillsEnv,
  revertMergeCommit,
  validateManagedWorktreePath,
} from '@super-agent/node-runtime';
import {
  DEFAULT_COMMANDER_COMPACT_LEVEL,
  GLOBAL_PROJECT_ID,
  PatrolSettingsSchema,
  adapterToCredentialProtocols,
  computeContextTokens,
  computeGoalActiveElapsedMs,
  engineCompactCapability,
  emptyContextStats,
  getWslContainerProjectMountPath,
  nodeDispatchError,
  normalizeOperatorPoolWeight,
  ContextStats,
  type CommanderCompactLevel,
  type CommanderContextCompactSettings,
  type Credential,
  type CredentialProtocol,
  type RoutingPolicySource,
} from '@super-agent/protocol';
import { stripAutoCredentialNote } from './credentials/credential-store.js';
import {
  COMMANDER_COMPACT_SETTING_KEY,
  COMMANDER_COMPACT_THRESHOLDS,
  parseCommanderCompactLevel,
  resolveCommanderCompactThreshold,
  resolveEffectiveCommanderCompactLevel,
} from './context-compact.js';
import type {
  ApprovalDecision,
  ApprovalRecord,
  CommanderFailoverConfig as ProtocolCommanderFailoverConfig,
  CommanderFailoverStatusEvent as ProtocolCommanderFailoverStatusEvent,
  CommanderHandoverTimelineMeta,
  DiffFile,
  DividerKind,
  FileAttachment,
  GoalDetail,
  HarnessConfig,
  HarnessEngine,
  HarnessEvent,
  ImageAttachment,
  McpServerConfig,
  MergeRecord,
  ModelTier,
  NodeInfo,
  OperatorWarning,
  OperatorWarningKind,
  PatrolRefereeAction,
  PatrolSettings,
  PermissionLevel,
  Project,
  ProjectMetadataItem,
  ProviderConfig,
  QueuedMessageItem,
  ReasoningEffort,
  ReplyChannel,
  Session,
  SessionEvent,
  WsServerMessage,
} from '@super-agent/protocol';
import {
  CommanderFailoverController,
  SIDE_EFFECT_TOOL_NAMES,
  type FailoverDecision,
} from './commander-failover.js';
import type {
  HandoverMessageLike,
  HandoverSummarize,
} from './commander-handover.js';
import {
  CommanderHandoverAbortedError,
  CommanderResilienceManager,
  createFastModelSummarizer,
  normalizeCommanderFailoverConfig,
  type CommanderFailoverConfig as RuntimeCommanderFailoverConfig,
  type CommanderFailoverStatusEvent as ManagerCommanderFailoverStatusEvent,
  type CommanderHandoverStatusEvent as ManagerCommanderHandoverStatusEvent,
  type FastModelProtocol,
  type PreparedHandover,
} from './commander-resilience.js';
import { CLI_ONLY_ADAPTERS, KNOWN_ADAPTER_IDS, type SuperAgentDb } from './db.js';
import { resolveCredentialCandidates } from './credentials/credential-probe.js';
import {
  enabledCredentialEndpointProtocols,
  resolveEffectiveModelProtocols,
} from './credentials/model-protocols.js';
import {
  executeOperatorCleanup,
  type OperatorCleanupMode,
  type OperatorCleanupStats,
  type PrunableOperatorCandidate,
} from './operator-cleanup.js';
import { boundErrorDetail, formatOperatorErrorNotificationBody, summarizeOperatorError } from './error-format.js';
import { createCredentialProxy, type CredentialProxy } from './security/credential-proxy.js';
import {
  isProxyPathEquivalent,
  localProxyBaseUrl,
  parseCustomHeadersRecord,
  toProxyProtocol,
} from './security/proxy-provider.js';
import {
  OperatorPatrolTracker,
  formatPatrolAlertMessage,
  parsePatrolSettings,
  runPatrolReferee,
  type PatrolDigest,
  type PatrolRefereeProvider,
} from './operator-patrol.js';
import { OperatorWatchdog, type WatchdogTimeoutInfo } from './operator-watchdog.js';
import {
  OperatorCompletionBatcher,
  buildOperatorCompletionReceipt,
  formatOperatorCompletionReceipts,
  hasOtherRunningOperator,
  type OperatorCompletionReceipt,
} from './operator-completion-batch.js';
import { extractProjectSummary } from './project-meta.js';
import { UsageLedger } from './usage/usage-ledger.js';
import { ProjectWriteLockManager } from './project-write-lock.js';
import {
  assertNodeMountedForProject,
  isNodeMountedForProject,
} from './role-node-guard.js';
import {
  NoGitShadowManager,
  resolveEffectiveWriteAccess,
  resolveOperatorWorkspaceTarget,
  resolveSessionGitRoot,
  type EffectiveWriteAccess,
} from './workspace-dispatch.js';
import {
  buildGoalDynamicStateHeader,
  composeCommanderSystemAppend,
  composeGlobalChatSystemAppend,
  composeGoalRunnerSystemAppend,
  composeOperatorSystemAppend,
  formatProjectWorkspaceContextLines,
} from './prompts.js';
import { GoalFileStore } from './goals/goal-files.js';
import type { GoalStore } from './goals/goal-store.js';
import type { PromptComposer } from './prompt-composer.js';
import { formatPlatformSkillsPrompt } from './skills-service.js';
import { formatBytes } from './uploads-store.js';
import { applyRoutingPolicyUpdate } from './routing-policy.js';
import {
  RouteHealthTracker,
  makeRouteKey,
  pickBestRoute,
  scoreRoutes,
  type ActiveLoadSnapshot,
  type RouteCandidateHarness,
  type RouteCandidateNode,
  type RouteRequest,
} from './router.js';
import {
  RemoteNodePool,
  exportAndMergeRemoteChanges,
  fetchRemoteSessionDiff,
  normalizeEndpoint,
  probeRemoteEndpoint,
  probeRemoteHarness,
  syncWorkspaceToRemote,
} from './remote-node-client.js';
import type { BrowserService } from './browser-service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type NodeRuntimeBridgeFilename = 'browser-mcp-bridge.js' | 'skill-mcp-bridge.js';

function parseAutoCompactThreshold(...envNames: string[]): number | null {
  const raw = envNames
    .map((envName) => process.env[envName])
    .find((value) => value !== undefined && value !== '');
  if (raw === undefined) return 120_000;
  const value = Number(raw);
  if (value === 0) return null;
  return Number.isInteger(value) && value > 0 ? value : 120_000;
}

function autoCompactThresholdFromEnv(adapterId: string): number | null {
  if (adapterId === 'antigravity') return parseAutoCompactThreshold('SUPER_AGENT_AUTO_COMPACT_TOKENS');
  if (adapterId === 'codex') {
    return parseAutoCompactThreshold('CODEX_AUTO_COMPACT_TOKENS', 'SUPER_AGENT_AUTO_COMPACT_TOKENS');
  }
  if (adapterId === 'pi') {
    return parseAutoCompactThreshold('PI_AUTO_COMPACT_TOKENS', 'SUPER_AGENT_AUTO_COMPACT_TOKENS');
  }
  return null;
}

const ONE_MILLION_CONTEXT_LIMIT = 1_000_000;

function positiveLimit(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Locate a compiled MCP bridge script shipped in `@super-agent/node-runtime`.
 *
 * The package is ESM-only (its `exports` map has no `require` condition), so
 * `require.resolve('@super-agent/node-runtime')` throws
 * `ERR_PACKAGE_PATH_NOT_EXPORTED` in packaged deployments. Use standard Node 22
 * ESM resolution first, then fall back to an upward `node_modules` scan and the
 * monorepo-relative path for dev checkouts.
 */
export function resolveNodeRuntimeBridge(filename: NodeRuntimeBridgeFilename): string | null {
  try {
    const entry = fileURLToPath(import.meta.resolve('@super-agent/node-runtime'));
    const candidate = path.join(path.dirname(entry), filename);
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // Fall through to filesystem scans if package resolution is unavailable.
  }

  let dir = __dirname;
  for (;;) {
    const candidate = path.join(
      dir,
      'node_modules',
      '@super-agent',
      'node-runtime',
      'dist',
      filename,
    );
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const fallback = path.resolve(__dirname, '../../../packages/node-runtime/dist', filename);
  return fs.existsSync(fallback) ? fallback : null;
}

/** Thrown when a session is already running and the action would implicitly interrupt it. */
export class SessionBusyError extends Error {
  constructor(message = '当前会话正在运行中，请等待本轮完成或先停止后再操作。') {
    super(message);
    this.name = 'SessionBusyError';
  }
}

/** Origin labels accepted for queued messages (kept in sync with protocol). */
export type QueuedMessageSource = NonNullable<QueuedMessageItem['source']>;

/** Result of sending a user message: either queued or executed (possibly interrupting a turn). */
export type SendUserMessageResult =
  | {
      queued: true;
      item: QueuedMessageItem;
      queue: QueuedMessageItem[];
      /** Id of the enqueued item (same as `item.id`; explicit for callers/tests). */
      queueItemId: string;
      /** 1-based position of the enqueued item in the session queue. */
      position: number;
    }
  | { queued: false; interrupted?: boolean; session: Session; queue: QueuedMessageItem[] };

/** Notification fired when a queued message is dequeued and about to execute. */
export interface OrchestratorQueuedMessageStartedInfo {
  sessionId: string;
  item: QueuedMessageItem;
  queueItemId: string;
  /** `dequeue` = FIFO auto-consume; `interrupt` = explicit steer/interrupt execution. */
  reason: 'dequeue' | 'interrupt';
}

/** One queued Commander wakeup (Operator completion receipt / patrol alert). */
export interface CommanderPendingWakeup {
  prompt: string;
  /**
   * When set, the item only stays valid while that Operator session is still
   * `running`: if the Operator has already finished by the time the Commander
   * drains its queue, the (now stale) alert is silently dropped. Regular
   * completion receipts never set this and are therefore always delivered.
   */
  dropIfNotRunningSessionId?: string;
  /**
   * Completion receipts carried by this wakeup (same set rendered in `prompt`).
   * A wakeup is queued while the Commander is busy; if the Commander reads one
   * of these Operators through `inspect_operator` before the queue is drained,
   * that receipt was already consumed. At drain time consumed receipts are
   * trimmed: a wakeup whose receipts were ALL consumed is dropped, a partially
   * consumed batch is re-rendered with only the still-pending receipts.
   */
  completionReceipts?: OperatorCompletionReceipt[];
}

/**
 * Pure queue-drain step: pop the first still-valid item off the head, skipping
 * (and returning) every expired item —
 *   - `dropIfNotRunningSessionId` points at a session that is no longer
 *     `running` (or no longer exists); or
 *   - every completion receipt it carries was already consumed
 *     (`isConsumed` returns true), e.g. the Commander inspected those
 *     Operators while this wakeup sat in the pending queue.
 * A wakeup with only SOME receipts consumed is re-rendered with the remaining
 * ones instead of being delivered verbatim.
 * Mutates `queue` by shifting the popped items off its front.
 */
export function popNextCommanderWakeup(
  queue: CommanderPendingWakeup[],
  getSession: (id: string) => { status: Session['status'] } | null | undefined,
  isConsumed?: (operatorId: string) => boolean,
): { next: CommanderPendingWakeup | null; dropped: CommanderPendingWakeup[] } {
  const dropped: CommanderPendingWakeup[] = [];
  while (queue.length > 0) {
    const head = queue[0]!;
    const sessionId = head.dropIfNotRunningSessionId;
    if (sessionId && getSession(sessionId)?.status !== 'running') {
      dropped.push(queue.shift()!);
      continue;
    }
    const receipts = head.completionReceipts;
    if (receipts && receipts.length > 0 && isConsumed) {
      const remaining = receipts.filter((receipt) => !isConsumed(receipt.operatorId));
      if (remaining.length === 0) {
        dropped.push(queue.shift()!);
        continue;
      }
      if (remaining.length !== receipts.length) {
        queue.shift();
        return {
          next: {
            ...head,
            prompt: formatOperatorCompletionReceipts(remaining),
            completionReceipts: remaining,
          },
          dropped,
        };
      }
    }
    return { next: queue.shift()!, dropped };
  }
  return { next: null, dropped };
}

/**
 * Metadata binding a project Commander turn to an upstream Pelican Assistant
 * callback. `replyChannel` carries the originating channel of the Pelican ask
 * so the later completion receipt is routed back to the same channel.
 */
export interface PelicanCallbackMeta {
  projectId: string;
  projectName: string;
  taskPreview: string;
  /** Source-routed channel of the upstream Pelican ask (omitted = local console). */
  replyChannel?: ReplyChannel;
}

/**
 * Persistent cross-turn tracking state for a delegated project Commander task.
 * Kept until the project's in-flight Operators drop to zero (final receipt),
 * the idle TTL expires, or the push cap is hit.
 */
export interface PelicanCallbackTracking extends PelicanCallbackMeta {
  /** Whether the initial acknowledgement/acceptance receipt was already pushed. */
  initialPushed: boolean;
  pushCount: number;
  createdAt: number;
  lastActivityAt: number;
  /** Hash of the last pushed summary, used to de-duplicate intermediate pushes. */
  lastPushedHash?: string;
}

/** Read-only incremental assistant text of an in-flight turn (external channels etc.). */
export interface OrchestratorTurnDelta {
  sessionId: string;
  projectId: string;
  role: Session['role'];
  /** 本轮截至目前已累积的 assistant 文本 */
  text: string;
  /** Source-routed reply channel bound to this exact turn (omitted = local). */
  replyChannel?: ReplyChannel;
}

/** Shape of the per-turn finished notification consumed by external channel bridges. */
export interface OrchestratorTurnFinishedInfo {
  session: Session;
  text: string;
  isError: boolean;
  /** Source-routed reply channel bound to this exact turn (omitted = local). */
  replyChannel?: ReplyChannel;
}

const PELICAN_CALLBACK_PREVIEW_MAX_LEN = 80;
const PELICAN_CALLBACK_SUMMARY_MAX_LEN = 400;
/** Max idle time (since last Commander activity) a callback tracker is kept. */
export const PELICAN_CALLBACK_TTL_MS = 2 * 60 * 60 * 1000;
/** Hard cap on receipts pushed for one delegated task (loop guard). */
export const PELICAN_CALLBACK_MAX_PUSHES = 10;

/** Collapse whitespace and hard-truncate a Pelican callback field to ≤maxLen chars. */
function compactPelicanText(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function hashPelicanText(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

function pelicanSummaryHash(text: string): string {
  return hashPelicanText(text.replace(/\s+/g, ' ').trim().slice(0, 4000));
}

/**
 * Extract a substantive `待决策` payload, or `null` when absent / placeholder.
 * `**待决策**` / `待决策：` blocks whose content is only 暂无/无/None/空 are
 * treated as empty; any explicit `[[confirm:...]]` directive always counts.
 */
export function extractPendingDecisionContent(text: string): string | null {
  if (!text) return null;
  const confirm = /\[\[confirm:[^\]]*\]\]/i.exec(text);
  if (confirm) return confirm[0];
  const marker = /\*\*待决策\*\*|待决策\s*[：:]/;
  const m = marker.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const stop = rest.search(/\n\s*(?:\*\*[^*\n]+\*\*|---)/);
  const block = (stop >= 0 ? rest.slice(0, stop) : rest)
    .trim()
    .replace(/^[：:\-\s]+/, '')
    .trim();
  if (!block) return null;
  const normalized = block.replace(/[\s。.;；,，!！]/g, '').toLowerCase();
  if (/^(暂无|无|none|null|n\/a|na|空)(待决策)?$/.test(normalized)) return null;
  return block;
}

const BLOCKED_OR_FAILED_PATTERN =
  /(?:阻塞|无法继续|无法推进|无法完成|执行失败|任务失败|失败(?:了|无法|中断|退出)|已中断|被阻塞|需要人工介入|人工介入)/;

/**
 * Decide whether a Commander round that still has in-flight Operators should
 * push an intermediate receipt (error / explicit blocker / substantive pending
 * decision), de-duplicated against the last pushed summary.
 */
export function shouldPushIntermediatePelicanCallback(input: {
  isError: boolean;
  text: string;
  lastPushedHash?: string;
}): boolean {
  const hash = pelicanSummaryHash(input.text);
  if (input.isError) return hash !== input.lastPushedHash;
  const pending = extractPendingDecisionContent(input.text);
  const blocked = BLOCKED_OR_FAILED_PATTERN.test(input.text);
  if (!pending && !blocked) return false;
  return hash !== input.lastPushedHash;
}

/** Derive a concise conversation title from the first non-empty line of a prompt. */
export function deriveConversationTitle(prompt: string, maxLen = 40): string {
  const firstLine =
    prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen ? collapsed.slice(0, maxLen) : collapsed;
}

/** Default title for manually created (blank) Operators before the first user message. */
export const MANUAL_OPERATOR_DEFAULT_TITLE = '手动任务';

/**
 * Derive a concise manual Operator title from the prompt's first sentence,
 * capped at ~24 chars as agreed in the manual-creation API contract.
 */
export function deriveManualOperatorTitle(prompt: string, maxLen = 24): string {
  return deriveConversationTitle(prompt, maxLen);
}

/** Strip redundant trailing path separators from a user/import supplied project name. */
export function sanitizeProjectName(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[\\/]+$/, '').trim();
  return cleaned || fallback;
}

/**
 * Validate that a newly created engine config is bound to a concrete, existing node.
 * Returns a user-facing Chinese error string, or `null` when valid.
 *
 * Only enforced on creation: legacy rows persisted with an empty `boundNodeId`
 * remain readable/updatable so existing configs are never broken.
 */
export function harnessBindingNodeError(
  nodeId: string | undefined | null,
  nodeExists: (id: string) => boolean,
): string | null {
  const id = (nodeId ?? '').trim();
  if (!id) return '创建引擎配置必须绑定具体节点，请先选择目标节点';
  if (!nodeExists(id)) return `绑定的节点不存在：${id}`;
  return null;
}

/** Compact, token-cheap progress metrics for the currently active Operator turn. */
export interface OperatorLiveProgress {
  /** Number of `tool_call` events in the current round. */
  toolCalls: number;
  /** Number of failed `tool_result` events (`isError === true` or `ok === false`). */
  failedToolCalls: number;
  /** Wall time of the current round in ms (to now while running, else start→last activity). */
  elapsedMs: number;
  /** Silence since last activity in ms (running only, otherwise 0). */
  idleMs: number;
  /** ISO timestamp of the round's first event, or null when there are no events. */
  startedAt: string | null;
  /** ISO timestamp of the round's last event, or null when there are no events. */
  lastActivityAt: string | null;
  /** Up to 3 short action summaries (≤80 chars each, never verbose tool output). */
  recentActions: string[];
}

/** Event types that mark the beginning of a fresh Operator turn. */
const ROUND_START_EVENT_TYPES = new Set<SessionEvent['type']>(['user_msg', 'commander_dispatch']);
const LIVE_RECENT_ACTION_LIMIT = 3;
const LIVE_ACTION_MAX_LEN = 80;

/** Collapse whitespace and hard-truncate an action summary so it stays token-cheap. */
function truncateLiveAction(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > LIVE_ACTION_MAX_LEN ? oneLine.slice(0, LIVE_ACTION_MAX_LEN) : oneLine;
}

/**
 * Summarize an Operator's live progress from its session events.
 *
 * The "current round" starts at the most recent `user_msg` / `commander_dispatch`
 * event (or the first event when none exists). Pure function: no DB, no clock
 * access beyond the injected `nowMs`, so it is trivially unit-testable.
 */
export function summarizeOperatorLiveProgress(
  status: Session['status'],
  events: SessionEvent[],
  nowMs: number = Date.now(),
): OperatorLiveProgress {
  if (events.length === 0) {
    return {
      toolCalls: 0,
      failedToolCalls: 0,
      elapsedMs: 0,
      idleMs: 0,
      startedAt: null,
      lastActivityAt: null,
      recentActions: [],
    };
  }

  let roundStart = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    if (ROUND_START_EVENT_TYPES.has(events[i].type)) {
      roundStart = i;
      break;
    }
  }
  const round = events.slice(roundStart);
  const startedAt = round[0].createdAt;
  const lastActivityAt = round[round.length - 1].createdAt;
  const startedMs = Date.parse(startedAt);
  const lastMs = Date.parse(lastActivityAt);
  const isRunning = status === 'running';

  let toolCalls = 0;
  let failedToolCalls = 0;
  const toolNameByCallId = new Map<string, string>();
  const resolvedCallIds = new Set<string>();
  for (const ev of round) {
    if (ev.type === 'tool_call') {
      const callId = typeof ev.payload.callId === 'string' ? ev.payload.callId : '';
      const tool = typeof ev.payload.tool === 'string' ? ev.payload.tool : 'tool';
      if (callId) toolNameByCallId.set(callId, tool);
      toolCalls++;
    } else if (ev.type === 'tool_result') {
      const callId = typeof ev.payload.callId === 'string' ? ev.payload.callId : '';
      if (callId) resolvedCallIds.add(callId);
      if (ev.payload.isError === true || ev.payload.ok === false) failedToolCalls++;
    }
  }

  const actions: string[] = [];
  for (const ev of round) {
    if (ev.type === 'tool_call') {
      const callId = typeof ev.payload.callId === 'string' ? ev.payload.callId : '';
      const tool = toolNameByCallId.get(callId) ?? (typeof ev.payload.tool === 'string' ? ev.payload.tool : 'tool');
      // A resolved call is rendered by its tool_result; only pending ones show (running).
      if (!callId || !resolvedCallIds.has(callId)) actions.push(`${tool} (running)`);
    } else if (ev.type === 'tool_result') {
      const callId = typeof ev.payload.callId === 'string' ? ev.payload.callId : '';
      const tool = toolNameByCallId.get(callId) ?? 'tool';
      const failed = ev.payload.isError === true || ev.payload.ok === false;
      actions.push(`${tool} (${failed ? 'failed' : 'ok'})`);
    } else if (ev.type === 'error') {
      const detail =
        typeof ev.payload.message === 'string'
          ? ev.payload.message
          : typeof ev.payload.code === 'string'
            ? ev.payload.code
            : 'unknown';
      actions.push(`error: ${detail}`);
    }
  }

  const recentActions = actions.slice(-LIVE_RECENT_ACTION_LIMIT).map(truncateLiveAction);

  return {
    toolCalls,
    failedToolCalls,
    startedAt,
    lastActivityAt,
    elapsedMs: isRunning ? Math.max(0, nowMs - startedMs) : Math.max(0, lastMs - startedMs),
    idleMs: isRunning ? Math.max(0, nowMs - lastMs) : 0,
    recentActions,
  };
}

/** One compact conversation/error message surfaced by `inspect_operator`. */
export interface OperatorRecentMessage {
  role: 'user' | 'assistant' | 'error';
  text: string;
  createdAt: string;
}

/**
 * Operator statuses that mean the run is over. Reading such an Operator through
 * `inspect_operator` consumes its completion receipt.
 */
const OPERATOR_TERMINAL_STATUSES = new Set<Session['status']>(['done', 'merged', 'failed']);

const RECENT_MESSAGE_DEFAULT_LIMIT = 3;
const RECENT_MESSAGE_MAX_LIMIT = 10;
const RECENT_MESSAGE_MAX_LEN = 300;
/**
 * The final `assistant` message of a turn is the Operator's actual delivery to
 * the Commander, so it gets a much larger budget than the intermediate chatter
 * (which stays at {@link RECENT_MESSAGE_MAX_LEN}).
 */
const RECENT_MESSAGE_DELIVERY_MAX_LEN = 2800;

/**
 * Summarize the last few conversation/error messages of an Operator turn so the
 * Commander can peek at intent without pulling the full (verbose) event log.
 *
 * Only `user_msg` / `commander_dispatch` (user), `assistant_msg` (assistant) and
 * `error` events are considered — tool stdout is deliberately excluded. Each
 * `text` is whitespace-collapsed and hard-truncated to ≤300 chars, except the
 * last `assistant` message inside the returned window (the delivery message),
 * which keeps up to 2800 chars. `limit` is clamped to `0..10` (default `3`);
 * `0` returns an empty list. Pure function.
 */
export function summarizeOperatorRecentMessages(
  events: SessionEvent[],
  limit: number = RECENT_MESSAGE_DEFAULT_LIMIT,
): OperatorRecentMessage[] {
  const clamped = Math.max(0, Math.min(RECENT_MESSAGE_MAX_LIMIT, Math.trunc(limit)));
  if (clamped === 0) return [];

  const picked: Array<{ role: OperatorRecentMessage['role']; collapsed: string; createdAt: string }> = [];
  for (const ev of events) {
    let role: OperatorRecentMessage['role'];
    if (ev.type === 'user_msg' || ev.type === 'commander_dispatch') {
      role = 'user';
    } else if (ev.type === 'assistant_msg') {
      role = 'assistant';
    } else if (ev.type === 'error') {
      role = 'error';
    } else {
      continue;
    }
    const raw =
      typeof ev.payload.text === 'string'
        ? ev.payload.text
        : typeof ev.payload.message === 'string'
          ? ev.payload.message
          : '';
    picked.push({ role, collapsed: raw.replace(/\s+/g, ' ').trim(), createdAt: ev.createdAt });
  }

  const window = picked.slice(-clamped);
  let deliveryIndex = -1;
  for (let i = window.length - 1; i >= 0; i -= 1) {
    if (window[i]!.role === 'assistant') {
      deliveryIndex = i;
      break;
    }
  }

  return window.map((entry, index) => ({
    role: entry.role,
    text: entry.collapsed.slice(
      0,
      index === deliveryIndex ? RECENT_MESSAGE_DELIVERY_MAX_LEN : RECENT_MESSAGE_MAX_LEN,
    ),
    createdAt: entry.createdAt,
  }));
}

/** One replayed message inside the interrupted-session recovery prompt. */
export interface SessionRecoveryHistoryMessage {
  role: 'user' | 'assistant';
  text: string;
}

/** Budget of the original (first) user task kept in the recovery prompt. */
export const RECOVERY_FIRST_USER_MAX_LEN = 3500;
/** How many messages after the original task are appended as recent context. */
export const RECOVERY_RECENT_MAX_MESSAGES = 4;
/** Per-message budget of the recent context entries. */
export const RECOVERY_RECENT_MESSAGE_MAX_LEN = 500;
/** Hard cap of the whole recovery prompt (history + closing note + current prompt). */
export const RECOVERY_TOTAL_MAX_LEN = 6000;

export interface InterruptedSessionRecoveryOptions {
  firstUserMaxLen?: number;
  recentMaxMessages?: number;
  recentMessageMaxLen?: number;
  totalMaxLen?: number;
}

function clipRecoveryText(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen)}…（已截断）`;
}

/**
 * Build the prompt that re-hydrates the model when a session lost its native
 * provider session handle (crash before `providerSessionId` was persisted, node
 * switch, etc.). The provider engine then starts a brand new conversation with
 * no memory of what it was doing, so we replay the DB timeline: the original
 * task (first `user` message, truncated to 3500 chars), up to 4 recent
 * `user`/`assistant` messages (500 chars each), then the current prompt.
 *
 * Returns `currentPrompt` verbatim when the history is empty (nothing to
 * recover) or when it holds no `user` message (no original task to resume).
 * Pure function, total output is capped at `totalMaxLen` (6000 by default) by
 * first dropping the oldest recent messages and then shrinking the original
 * task text.
 */
export function buildInterruptedSessionRecoveryPrompt(
  currentPrompt: string,
  historyMessages: SessionRecoveryHistoryMessage[],
  options: InterruptedSessionRecoveryOptions = {},
): string {
  const firstUserMaxLen = options.firstUserMaxLen ?? RECOVERY_FIRST_USER_MAX_LEN;
  const recentMaxMessages = options.recentMaxMessages ?? RECOVERY_RECENT_MAX_MESSAGES;
  const recentMessageMaxLen = options.recentMessageMaxLen ?? RECOVERY_RECENT_MESSAGE_MAX_LEN;
  const totalMaxLen = options.totalMaxLen ?? RECOVERY_TOTAL_MAX_LEN;

  const usable = historyMessages.filter((m) => typeof m.text === 'string' && m.text.trim().length > 0);
  const firstUserIndex = usable.findIndex((m) => m.role === 'user');
  if (firstUserIndex === -1) return currentPrompt;

  const firstUserText = usable[firstUserIndex]!.text;
  let recent: SessionRecoveryHistoryMessage[] = [];
  if (recentMaxMessages > 0) {
    recent = usable
      .slice(firstUserIndex + 1)
      .filter((m) => recentMaxMessages > 0)
      .slice(-recentMaxMessages)
      .map((m) => ({ role: m.role, text: clipRecoveryText(m.text, recentMessageMaxLen) }));
  }
  let anchor = clipRecoveryText(firstUserText, firstUserMaxLen);

  const compose = (anchorText: string, recentMessages: SessionRecoveryHistoryMessage[]): string => {
    const lines: string[] = [
      '## 上一轮中断上下文恢复',
      '（系统说明：上一轮对话在保存原生会话句柄前中断，引擎侧原生上下文已丢失。以下是从本地时间线恢复的历史摘要，请据此继续推进原始任务，不要把本轮消息当作一个全新空会话重新开始，也不要停在“请描述你的需求”这类澄清上。）',
      '',
      '### 原始任务（首条用户消息）',
      anchorText,
    ];
    if (recentMessages.length > 0) {
      lines.push('', '### 最近对话');
      for (const m of recentMessages) {
        lines.push(`- ${m.role === 'user' ? '用户' : '助手'}：${m.text}`);
      }
    }
    lines.push('', '### 本轮最新消息', currentPrompt);
    return lines.join('\n');
  };

  let result = compose(anchor, recent);
  while (result.length > totalMaxLen && recent.length > 0) {
    recent = recent.slice(1);
    result = compose(anchor, recent);
  }
  if (result.length > totalMaxLen) {
    const overflow = result.length - totalMaxLen;
    const shrinkBudget = anchor.length - overflow;
    if (shrinkBudget <= 0) return currentPrompt;
    anchor = `${anchor.slice(0, shrinkBudget)}…（已截断）`;
    result = compose(anchor, recent);
  }
  if (result.length > totalMaxLen) return currentPrompt;
  return result;
}

/** Compact Commander status exposed to the Pelican Assistant. */
export type CommanderSummaryStatus = 'idle' | 'running' | 'awaiting_approval' | 'error';

/** Map a raw session status onto the compact Commander status label. */
export function mapCommanderStatus(status: Session['status'] | null | undefined): CommanderSummaryStatus {
  switch (status) {
    case 'running':
    case 'queued':
      return 'running';
    case 'waiting_approval':
      return 'awaiting_approval';
    case 'failed':
      return 'error';
    default:
      return 'idle';
  }
}

/** One compact conversation message surfaced by `inspect_project_commander`. */
export interface CommanderRecentMessage {
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
}

const COMMANDER_RECENT_DEFAULT_LIMIT = 5;
const COMMANDER_RECENT_MAX_LIMIT = 10;
const COMMANDER_RECENT_MAX_LEN = 400;

/**
 * Summarize the last few user/assistant text messages of a project Commander
 * session so the Pelican Assistant can follow up without pulling verbose tool
 * logs. Tool calls/results and other non-chat events are skipped; each text is
 * whitespace-collapsed and truncated to ≤400 chars. `limit` is clamped to
 * `0..10` (default 5); `0` returns an empty list. Pure function.
 */
export function summarizeCommanderRecentMessages(
  events: SessionEvent[],
  limit: number = COMMANDER_RECENT_DEFAULT_LIMIT,
): CommanderRecentMessage[] {
  const clamped = Math.max(0, Math.min(COMMANDER_RECENT_MAX_LIMIT, Math.trunc(limit)));
  if (clamped === 0) return [];

  const picked: CommanderRecentMessage[] = [];
  for (const ev of events) {
    let role: CommanderRecentMessage['role'];
    if (ev.type === 'user_msg' || ev.type === 'commander_dispatch') {
      role = 'user';
    } else if (ev.type === 'assistant_msg') {
      role = 'assistant';
    } else {
      continue;
    }
    const raw =
      typeof ev.payload.text === 'string'
        ? ev.payload.text
        : typeof ev.payload.message === 'string'
          ? ev.payload.message
          : '';
    const collapsed = raw.replace(/\s+/g, ' ').trim();
    const text =
      collapsed.length > COMMANDER_RECENT_MAX_LEN
        ? `${collapsed.slice(0, COMMANDER_RECENT_MAX_LEN - 1)}…`
        : collapsed;
    picked.push({ role, text, createdAt: ev.createdAt });
  }

  return picked.slice(-clamped);
}

/** Project metadata item extended with Commander status + memory summary. */
export type ProjectMetadataWithCommander = ProjectMetadataItem & {
  commanderStatus: CommanderSummaryStatus;
  memorySummary: string;
};

/** Compact in-flight Operator row (shared by capabilities + Commander inspect). */
export interface ActiveOperatorSummaryItem {
  id: string;
  title: string;
  status: Session['status'];
  nodeId: string;
  modelId: string;
  warning: string | null;
}

/** Trim a project memory snapshot to a compact prefix (≤240 chars + ellipsis). */
function summarizeMemorySnapshot(snapshot: string | null | undefined): string {
  const trimmed = (snapshot ?? '').trim();
  if (!trimmed) return '';
  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}…` : trimmed;
}

const TASK_DIR_SCAN_SKIP_DIRS = new Set(['.git', 'node_modules']);
const TASK_DIR_SCAN_MAX_FILES = 50;
const TASK_DIR_PREVIEW_MAX_BYTES = 128 * 1024;
const TASK_DIR_PREVIEW_MAX_LINES = 120;

/**
 * Safely scan a non-Git task directory (e.g. a Pelican Assistant Operator's
 * isolated task folder) into DiffFile entries. Ignores `.git`/`node_modules`,
 * caps at 50 files, and never throws on binary/unreadable/large files.
 */
export function collectDirectoryFileEntries(
  rootDir: string,
  maxFiles: number = TASK_DIR_SCAN_MAX_FILES,
): DiffFile[] {
  if (!fs.existsSync(rootDir)) return [];
  const out: DiffFile[] = [];

  const walk = (dir: string): void => {
    if (out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxFiles) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (TASK_DIR_SCAN_SKIP_DIRS.has(entry.name)) continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;

      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      try {
        const stat = fs.statSync(full);
        if (stat.size > TASK_DIR_PREVIEW_MAX_BYTES) {
          out.push({
            file: rel,
            kind: 'A',
            add: 0,
            del: 0,
            lines: [{ type: 'ctx', content: '(binary or large file omitted)' }],
          });
          continue;
        }
        const buf = fs.readFileSync(full);
        if (buf.includes(0)) {
          out.push({
            file: rel,
            kind: 'A',
            add: 0,
            del: 0,
            lines: [{ type: 'ctx', content: '(binary file omitted)' }],
          });
          continue;
        }
        const contentLines = buf.toString('utf8').split(/\r?\n/);
        out.push({
          file: rel,
          kind: 'A',
          add: contentLines.length,
          del: 0,
          lines: contentLines
            .slice(0, TASK_DIR_PREVIEW_MAX_LINES)
            .map((l) => ({ type: 'add' as const, content: `+ ${l}` })),
        });
      } catch {
        // Skip unreadable files without failing the whole inspection.
      }
    }
  };

  walk(rootDir);
  return out;
}

/** Result of an Operator tool-call scope check (project-level isolation). */
export type OperatorScopeCheck =
  | { ok: true }
  | { ok: false; status: 403 | 404; error: string };

/**
 * Enforce that an internal MCP Operator action only touches an Operator that
 * belongs to the caller's project. Pure function shared by the HTTP routes and
 * unit tests.
 *
 * - Missing session → 404
 * - Non-Operator session → 403 (never let Operator tools drive a Commander)
 * - Cross-project access when a caller project is known → 403
 */
export function assertOperatorScope(
  session: Session | null | undefined,
  callerProjectId: string | null | undefined,
): OperatorScopeCheck {
  if (!session) {
    return { ok: false, status: 404, error: '未找到指定 Operator' };
  }
  if (session.role !== 'operator') {
    return { ok: false, status: 403, error: '目标会话不是 Operator，禁止通过 Operator 工具操作' };
  }
  const caller = (callerProjectId ?? '').trim();
  if (caller && session.projectId !== caller) {
    return { ok: false, status: 403, error: '无权跨项目访问或操作其他项目的 Operator' };
  }
  return { ok: true };
}

export interface OrchestratorOptions {
  db: SuperAgentDb;
  harnessesRoot: string;
  uploadsDir: string;
  worktreesRoot: string;
  apiBaseUrl: string;
  /** Optional path to the instance-scoped runtime server discovery file (`runtime-server.json`). */
  runtimeServerFile?: string;
  broadcast: (msg: WsServerMessage) => void;
  /** Centralized browser service; sessions attach the `browser` MCP server while it is active. */
  browserService?: BrowserService;
  /** Shared usage ledger instance (created from `db` when omitted). */
  usageLedger?: UsageLedger;
  /** Optional prompt composer used to build system prompts (Goal Mode seams). */
  promptComposer?: PromptComposer;
  /** Optional Goal ledger store; enables Goal Runner / guardrail seams. */
  goalStore?: GoalStore;
  /** Root directory for shadow Git repositories backing no-git workspaces. */
  shadowGitRoot?: string;
  /** Optional dynamic resolver returning a reachable control-plane URL for a remote/WSL node. */
  resolveRemoteControlUrl?: (nodeId: string) => Promise<string | null>;
}

/** Context budget watermarks for Goal Runner (follows the Commander compact budget). */
export const GOAL_CONTEXT_LIMIT_TOKENS = 256_000;
/** Hard rotation fallback watermark (ratio of effectiveLimit); last resort after native /compact. */
export const GOAL_CONTEXT_HARD_WATERMARK_PCT = 0.92;
/** Soft watermark (ratio of effectiveLimit); hints / native /compact only, never rotates the session. */
export const GOAL_CONTEXT_SOFT_WATERMARK_PCT = 0.75;
/** Native auto-compact trigger ratio for Goal Runner sessions (strictly below hard rotation watermark). */
export const GOAL_CONTEXT_NATIVE_COMPACT_PCT = 0.75;

export interface OrchestratorGoalRotationInfo {
  goalId: string;
  sessionId: string;
  projectId: string;
  contextTokens: number;
  utilization: number;
  reason: string;
  tacticalNotes?: string;
}

export interface OrchestratorGoalCircuitBreakerInfo {
  goalId: string;
  projectId: string;
  reason: string;
  summary: string;
}

export interface OrchestratorGoalRunnerErrorInfo {
  goalId: string;
  sessionId: string;
  errorCode: string;
  message: string;
}

export interface GoalGuardrailCheckResult {
  ok: boolean;
  code?:
    | 'goal_not_found'
    | 'not_running'
    | 'concurrency_limit'
    | 'dispatch_limit'
    | 'duration_limit'
    | 'context_watermark'
    | 'budget_limit'
    | 'consecutive_failures';
  error?: string;
  goal?: GoalDetail;
  activeOperators?: number;
  dispatchCount?: number;
  contextTokens?: number;
  utilization?: number;
}

/** Payload emitted once per day when the configured daily token limit is crossed. */
export interface OrchestratorDailyBudgetExceededInfo {
  dayLocal: string;
  todayTokens: number;
  dailyTokenLimit: number;
  sessionId: string;
  projectId: string;
}

/** SDK adapters that can be served by unified credential protocols. */
const UNIFIED_CREDENTIAL_SDK_ADAPTERS: ReadonlySet<string> = new Set([
  'claude-code',
  'codex',
  'pi',
]);

/** CLI-only adapters that can also consume unified API credential protocols. */
const UNIFIED_CREDENTIAL_CLI_API_ADAPTERS: ReadonlySet<string> = new Set([
  'grok-build',
]);

/** Provider config enriched with the unified-credential origin when applicable. */
export interface ResolvedProviderCandidate extends ProviderConfig {
  credentialId?: string;
  protocol?: CredentialProtocol;
}

/**
 * Serialize unified-credential headers into the `Key: Value` newline format
 * that harness adapters consume. When the credential declares headers they win
 * (case-insensitively) over any legacy harness headers; when it declares none
 * the legacy value is returned untouched so old configs never regress.
 */
function mergeCredentialCustomHeaders(
  legacy: string | undefined,
  credentialHeaders: Record<string, string> | undefined,
): string | undefined {
  const entries = Object.entries(credentialHeaders ?? {})
    .map(([rawKey, rawValue]) => [rawKey.trim(), String(rawValue ?? '').trim()] as const)
    .filter(([key]) => key.length > 0);
  if (entries.length === 0) return legacy;
  const merged = new Map<string, string>();
  for (const line of (legacy ?? '').split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (!key) continue;
    merged.set(key.toLowerCase(), `${key}: ${line.slice(index + 1).trim()}`);
  }
  for (const [key, value] of entries) {
    merged.set(key.toLowerCase(), `${key}: ${value}`);
  }
  return [...merged.values()].join('\n');
}

interface ActiveCommanderTurnContext {
  prompt: string;
  attachments?: ImageAttachment[];
  harnessId: string;
  modelId: string;
  credentialId: string | null;
}

/** Strip adapter MCP prefixes / casing so side-effect tool names match the shared tracker set. */
function normalizeCommanderSideEffectTool(raw: string): string | null {
  const tool = (raw ?? '').trim();
  if (!tool) return null;
  const lower = tool.toLowerCase();
  if (SIDE_EFFECT_TOOL_NAMES.has(lower)) return lower;
  const tail = (tool.includes('__') ? tool.slice(tool.lastIndexOf('__') + 2) : tool).toLowerCase();
  return SIDE_EFFECT_TOOL_NAMES.has(tail) ? tail : null;
}

/**
 * Resolve the effective reasoning effort for an Operator dispatch.
 *
 * Precedence (first non-`'auto'` wins):
 *   explicit session/dispatch value > harness model default > backing
 *   credential-center model default > `'auto'`.
 */
export function resolveEffectiveReasoningEffort(
  explicit: ReasoningEffort | null | undefined,
  harnessModel?: { defaultReasoningEffort?: ReasoningEffort } | null,
  backingCredentialModel?: { defaultReasoningEffort?: ReasoningEffort } | null,
): ReasoningEffort {
  if (explicit && explicit !== 'auto') return explicit;
  const fromHarness = harnessModel?.defaultReasoningEffort;
  if (fromHarness && fromHarness !== 'auto') return fromHarness;
  const fromCredential = backingCredentialModel?.defaultReasoningEffort;
  if (fromCredential && fromCredential !== 'auto') return fromCredential;
  return 'auto';
}

export function resolveOperatorPermissionLevel(input: {
  permissionLevel?: PermissionLevel;
  writeAccess?: EffectiveWriteAccess;
  fallback?: PermissionLevel;
}): PermissionLevel {
  if (input.permissionLevel != null) return input.permissionLevel;
  if (input.writeAccess === 'readonly') return 'read-only';
  return input.fallback ?? 'workspace-auto';
}

const NON_ROUTE_FAILURE_CODES = new Set(['CANCELLED', 'CODEX_SANDBOX_UNSUPPORTED']);

export function shouldRecordRouteFailure(errorCode?: string | null): boolean {
  if (!errorCode) return true;
  return !NON_ROUTE_FAILURE_CODES.has(errorCode);
}

type FrozenPromptRoleKind = 'commander' | 'pelican' | 'goal_runner' | 'operator';

interface FrozenPromptHashes {
  routingPolicyHash?: string;
  customPromptHash?: string;
  skillsHash?: string;
  goalPlanHash?: string;
  memorySnapshotHash?: string;
  projectContextHash?: string;
}

interface FrozenPromptMeta {
  v: 1;
  roleKind: FrozenPromptRoleKind;
  mcpKeys: string[];
  mcpServers: Record<string, McpServerConfig>;
  hashes: FrozenPromptHashes;
}

interface FrozenPromptCacheEntry {
  systemAppend: string;
  meta: FrozenPromptMeta;
}

interface DynamicPromptFragments {
  roleKind: FrozenPromptRoleKind;
  routingPolicy: string;
  customPrompt: string;
  skillsPrompt: string;
  goalPlanMd: string;
  memorySnapshot: string;
  projectContext: string;
  hashes: FrozenPromptHashes;
}

function hashPromptFragment(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function canonicalizeMcpServers(
  servers: Record<string, McpServerConfig>,
): Record<string, McpServerConfig> {
  const sorted: Record<string, McpServerConfig> = {};
  for (const key of Object.keys(servers).sort()) {
    const cfg = servers[key];
    if (!cfg) continue;
    const sortedEnv = cfg.env
      ? Object.fromEntries(
          Object.keys(cfg.env)
            .sort()
            .map((envKey) => [envKey, cfg.env![envKey]]),
        )
      : undefined;
    sorted[key] = {
      ...cfg,
      ...(Array.isArray(cfg.args) ? { args: [...cfg.args] } : {}),
      ...(sortedEnv ? { env: sortedEnv } : {}),
    };
  }
  return sorted;
}

function parseFrozenPromptMeta(raw: string | null): FrozenPromptMeta | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FrozenPromptMeta>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.v !== 1) return null;
    if (!parsed.hashes || typeof parsed.hashes !== 'object') return null;
    const mcpServers =
      parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? canonicalizeMcpServers(parsed.mcpServers)
        : {};
    return {
      v: 1,
      roleKind: parsed.roleKind ?? 'commander',
      mcpKeys: Object.keys(mcpServers),
      mcpServers,
      hashes: { ...parsed.hashes },
    };
  } catch {
    return null;
  }
}

export interface OperatorFailureRecoveryAdviceInput {
  operatorId: string;
  nodeId: string;
  harnessId: string;
  modelId: string;
  permissionLevel?: PermissionLevel;
  nodes: readonly RouteCandidateNode[];
  harnesses: readonly RouteCandidateHarness[];
  activeLoad: ActiveLoadSnapshot;
  healthTracker?: RouteHealthTracker | null;
}

export interface OperatorFailureRecoveryAdvice {
  mode: 'same_harness_switch' | 'cross_route' | 'none';
  guidance: string;
  hints: string[];
  sameHarnessModels: string[];
  recommendedModelId: string | null;
  crossRoute: {
    nodeId: string;
    harnessId: string;
    modelId: string;
    score: number;
  } | null;
}

export function buildOperatorFailureRecoveryAdvice(
  input: OperatorFailureRecoveryAdviceInput,
): OperatorFailureRecoveryAdvice {
  const excludedRouteKey = makeRouteKey(input.nodeId, input.harnessId, input.modelId);
  const sameHarnessCandidates = scoreRoutes(
    input.nodes,
    input.harnesses,
    input.activeLoad,
    input.healthTracker,
    {
      requireNodeId: input.nodeId,
      requireHarnessId: input.harnessId,
      excludeRoutes: [excludedRouteKey],
      permissionLevel: input.permissionLevel,
    },
  ).filter((r) => r.status !== 'cooldown');

  const alt = pickBestRoute(
    input.nodes,
    input.harnesses,
    input.activeLoad,
    input.healthTracker,
    {
      excludeRoutes: [excludedRouteKey],
      permissionLevel: input.permissionLevel,
    },
  );
  const cross = [alt.best, ...alt.alternatives].find((r) => r && r.status !== 'cooldown') ?? null;

  if (sameHarnessCandidates.length > 0) {
    const bestSameHarness = sameHarnessCandidates[0];
    const modelsList = sameHarnessCandidates.map((r) => r.modelId).join('、');
    const hints = [
      `- 优先原地换模型续跑（保留当前 worktree 与会话进度）：当前引擎 ${input.harnessId} 同节点还有可用模型 ${modelsList}，推荐直接调用 send_to_operator(operatorId: "${input.operatorId}", modelId: "${bestSameHarness.modelId}", prompt: "继续完成未尽任务...") 原地续跑，勿轻易重派丢失已有改动。`,
    ];
    if (cross && cross.routeKey !== bestSameHarness.routeKey) {
      hints.push(
        `- 若需跨引擎/节点改派（仅当本引擎整体受限时）：${cross.nodeId} / ${cross.harnessId} · ${cross.modelId}（评分 ${cross.score.toFixed(1)}）`,
      );
    }
    return {
      mode: 'same_harness_switch',
      guidance:
        '请根据错误原因决定下一步：若当前引擎同节点有可用备选模型，优先用 send_to_operator 传 modelId 原地换模型续跑（保留 worktree 与上下文）；否则向用户完整转达报错/验证信息，或改派其他可用引擎/节点重试。',
      hints,
      sameHarnessModels: sameHarnessCandidates.map((r) => r.modelId),
      recommendedModelId: bestSameHarness.modelId,
      crossRoute: cross
        ? { nodeId: cross.nodeId, harnessId: cross.harnessId, modelId: cross.modelId, score: cross.score }
        : null,
    };
  }

  const hints: string[] = [];
  if (cross) {
    hints.push(
      `- 推荐改派：${cross.nodeId} / ${cross.harnessId} · ${cross.modelId}（评分 ${cross.score.toFixed(1)}，${cross.reasons.slice(0, 2).join('；') || '健康'}）`,
    );
  }
  return {
    mode: cross ? 'cross_route' : 'none',
    guidance:
      '请根据错误原因决定下一步（例如向用户完整转达验证链接/报错信息，或改派其他可用引擎/节点重试）。',
    hints,
    sameHarnessModels: [],
    recommendedModelId: null,
    crossRoute: cross
      ? { nodeId: cross.nodeId, harnessId: cross.harnessId, modelId: cross.modelId, score: cross.score }
      : null,
  };
}

function appendNoProxyHost(existing: string | undefined, hostname: string): string {
  const parts = (existing ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const lower = new Set(parts.map((p) => p.toLowerCase()));
  if (!lower.has(hostname.toLowerCase())) {
    parts.push(hostname);
  }
  return parts.join(',');
}

function rewriteMcpServersForControlUrl(
  mcpServers: Record<string, McpServerConfig> | undefined,
  controlUrl: string,
): Record<string, McpServerConfig> | undefined {
  if (!mcpServers) return undefined;
  const trimmed = controlUrl.trim();
  if (!trimmed) return mcpServers;
  let hostname = '';
  try {
    hostname = new URL(trimmed).hostname.trim();
  } catch {
    hostname = '';
  }
  const isLoopback =
    hostname === '127.0.0.1' ||
    hostname === 'localhost' ||
    hostname === '::1' ||
    hostname === '[::1]';
  const out: Record<string, McpServerConfig> = { ...mcpServers };
  for (const [key, server] of Object.entries(out)) {
    if (!server || typeof server !== 'object') continue;
    const hasApiUrl = Boolean(server.env && 'SUPER_AGENT_API_URL' in server.env);
    if (!hasApiUrl && key !== 'super_agent' && key !== 'browser' && key !== 'skills') continue;
    const env: Record<string, string> = { ...(server.env ?? {}) };
    env.SUPER_AGENT_API_URL = trimmed;
    if (hostname && !isLoopback) {
      env.NO_PROXY = appendNoProxyHost(env.NO_PROXY ?? env.no_proxy, hostname);
      env.no_proxy = appendNoProxyHost(env.no_proxy ?? env.NO_PROXY, hostname);
    }
    out[key] = { ...server, env };
  }
  return out;
}

export class Orchestrator {
  private readonly db: SuperAgentDb;
  private readonly broadcast: (msg: WsServerMessage) => void;
  private apiBaseUrl: string;
  private readonly runtimeServerFile: string | undefined;
  private readonly resolveRemoteControlUrl:
    | ((nodeId: string) => Promise<string | null>)
    | undefined;
  private readonly uploadsDir: string;
  private readonly worktreesRoot: string;
  private readonly sampler = new HardwareSampler();
  private readonly harnessManager: HarnessManager;
  private readonly remoteNodes = new RemoteNodePool();
  private readonly browserService: BrowserService | undefined;
  private readonly usageLedger: UsageLedger;
  private readonly dailyBudgetExceededListeners = new Set<
    (info: OrchestratorDailyBudgetExceededInfo) => void
  >();
  private readonly localNodeId: string;
  private readonly promptComposer: PromptComposer | undefined;
  private readonly goalStore: GoalStore | undefined;
  private readonly writeLockManager: ProjectWriteLockManager;
  private readonly shadowManager: NoGitShadowManager;
  private readonly activeWriteLockReleases = new Map<string, () => void>();
  private readonly goalRotationListeners = new Set<
    (info: OrchestratorGoalRotationInfo) => void | Promise<void>
  >();
  private readonly goalCircuitBreakerListeners = new Set<
    (info: OrchestratorGoalCircuitBreakerInfo) => void | Promise<void>
  >();
  private readonly goalRunnerErrorListeners = new Set<
    (info: OrchestratorGoalRunnerErrorInfo) => void | Promise<void>
  >();
  /** Consecutive failure counter per Goal (Operator errors, reset on success). */
  private readonly goalFailureCounts = new Map<string, number>();
  /** Goals whose Runner context has crossed the soft watermark (next wakeup gets wrap-up header). */
  private readonly goalSoftWatermark = new Map<string, { pct: number }>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastAvailabilitySignature = '';
  /** In-memory multi-dimensional route health (success/failure + 5-min cooldown). */
  private readonly routeHealth = new RouteHealthTracker();
  /** Two-tier idle watchdog that aborts silently-hung Operator turns. */
  private readonly watchdog: OperatorWatchdog;
  /**
   * Sessions whose Operator turn was force-failed by the idle watchdog. A late
   * `CANCELLED` / `turn_completed` from the just-aborted run must not clobber the
   * `failed` status, duplicate events, or re-wake the Commander; the first
   * matching terminal event is swallowed and the marker cleared.
   */
  private readonly watchdogTimedOutSessions = new Set<string>();

  /**
   * Two-tier patrol engine. Phase 1 (deterministic doom-loop / hard-budget
   * tracking) lives in the tracker; Phase 2 (cheap-model referee) is invoked on
   * demand from `handleOperatorPatrolSignal`. Re-created on settings changes so
   * new windows/limits apply without a process restart.
   */
  private patrolTracker: OperatorPatrolTracker;
  /** Warnings currently surfaced for running Operators, keyed by session id. */
  private readonly activeWarnings = new Map<string, OperatorWarning>();
  /** Lightweight read-only listeners notified when a turn finishes (ChannelManager etc.). */
  private readonly turnFinishedListeners = new Set<(info: OrchestratorTurnFinishedInfo) => void>();
  /** Lightweight read-only listeners notified of streamed assistant text deltas. */
  private readonly turnDeltaListeners = new Set<(info: OrchestratorTurnDelta) => void>();
  /** Lightweight read-only listeners notified when an Operator patrol warning is surfaced. */
  private readonly operatorWarningListeners = new Set<
    (info: { session: Session; warning: OperatorWarning }) => void
  >();
  /** Listeners notified when a queued user message is dequeued and starts executing. */
  private readonly queuedMessageStartedListeners = new Set<
    (info: OrchestratorQueuedMessageStartedInfo) => void | Promise<void>
  >();

  // Streaming delta buffers (per session) & micro-batch timers
  private readonly activeTextBuffer = new Map<string, string>();
  private readonly sessionPromptCache = new Map<string, FrozenPromptCacheEntry>();
  private readonly pendingDeltaBatch = new Map<string, string>();
  private readonly deltaTimers = new Map<string, NodeJS.Timeout>();

  // Commander cross-harness handover / two-tier failover runtime
  private resilienceConfig!: RuntimeCommanderFailoverConfig;
  private resilience!: CommanderResilienceManager;
  /** One-shot handoff briefs injected into the next first turn after a switch. */
  private readonly pendingHandoverBriefs = new Map<string, string>();
  /** Last dispatched Commander turn context (used to retry after L1/L2 failover). */
  private readonly activeCommanderTurns = new Map<string, ActiveCommanderTurnContext>();

  // Pending Commander wakeups queued while Commander is busy
  private readonly commanderPendingQueue = new Map<string, CommanderPendingWakeup[]>();
  // Single-shot guard so an immediately failing wakeup turn cannot drain recursively.
  private readonly commanderPendingDrainInFlight = new Set<string>();
  /** Coalesces normal Operator completion receipts into one Commander wakeup. */
  private readonly completionBatcher: OperatorCompletionBatcher;
  /**
   * Operator session ids whose terminal completion the Commander has already
   * read through `inspect_operator`. Receipts for them are skipped until the
   * Operator leaves the terminal states again, so a delayed, batched or
   * duplicated receipt can never re-wake the Commander for a result it has
   * already seen.
   */
  private readonly consumedOperatorCompletions = new Set<string>();

  // Server-side FIFO message queues per session (ChatGPT-style message queue)
  private readonly sessionQueues = new Map<string, QueuedMessageItem[]>();
  // Upstream Pelican callback metadata carried by queued project Commander dispatches
  // (keyed by queue item id so the public QueuedMessageItem shape stays unchanged).
  private readonly queuedPelicanCallbacks = new Map<string, PelicanCallbackMeta>();
  // Callback tracking bound to each Commander session. Persists across follow-up
  // Commander rounds (e.g. Operator completion wakeups) until the project's
  // in-flight Operators reach zero, the TTL expires, or the push cap is hit.
  private readonly activePelicanCallbackBySession = new Map<string, PelicanCallbackTracking>();
  /** Injectable clock for callback TTL tests. */
  private nowMs: () => number = () => Date.now();
  // Source-routed reply channel bound to the currently executing turn per session
  // ('local' when absent): decides where the turn's reply may be delivered.
  private readonly activeReplyChannelBySession = new Map<string, ReplyChannel>();
  // In-flight turn count per session; gates auto-consume when another turn starts.
  private readonly activeTurnCount = new Map<string, number>();
  // Number of stale CANCELLED errors expected from aborted turns during interrupt/steer.
  private readonly pendingInterruptCancels = new Map<string, number>();
  // Sessions stopped manually by the user: keep queue and suppress auto-consume for the stopped turn.
  private readonly manualCancelPending = new Set<string>();
  // Sessions with an in-flight native compaction (reject new messages with 409).
  private readonly compactingSessions = new Set<string>();

  // Remote native compaction requests awaiting a matching compact_session response
  private readonly pendingRemoteCompactions = new Map<
    string,
    {
      resolve: (event: Extract<HarnessEvent, { type: 'compacted' }>) => void;
      reject: (err: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  /** 本机短命票据代理（真实上游 Key 只驻留在主控进程内存）。 */
  private readonly credentialProxy: CredentialProxy = createCredentialProxy();
  /** 本机真实 HTTP 监听端口；0 = 未绑定（纯内存单测），此时不启用代理接线。 */
  private listeningPort = 0;
  /** sessionId → 当前轮次签发的短命票据，轮次结束 / 停止时立即吊销。 */
  private readonly sessionProxyTokens = new Map<string, string>();

  // Ephemeral one-shot model connectivity tests (not persisted to DB)
  private readonly pendingModelTests = new Map<
    string,
    {
      startedAt: number;
      model: string;
      text: string;
      resolve: (res: { ok: boolean; model: string; reply?: string; error?: string; durationMs: number }) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(opts: OrchestratorOptions) {
    this.db = opts.db;
    this.broadcast = opts.broadcast;
    this.apiBaseUrl = opts.apiBaseUrl;
    this.runtimeServerFile = opts.runtimeServerFile;
    this.resolveRemoteControlUrl = opts.resolveRemoteControlUrl;
    this.uploadsDir = opts.uploadsDir;
    this.worktreesRoot = opts.worktreesRoot;
    this.writeLockManager = new ProjectWriteLockManager({
      onHolderChange: (projectId, holderId) => {
        const project = this.db.getProject(projectId);
        if (project) {
          this.db.updateProject(projectId, { writeLockHolder: holderId });
          this.broadcastProjectsUpdated();
        }
      },
    });
    this.shadowManager = new NoGitShadowManager({
      shadowGitRoot: opts.shadowGitRoot ?? path.join(path.dirname(opts.worktreesRoot), 'shadow-git'),
    });
    this.browserService = opts.browserService;
    this.usageLedger = opts.usageLedger ?? new UsageLedger(opts.db);
    this.promptComposer = opts.promptComposer;
    this.goalStore = opts.goalStore;
    // Resolve bundled-skill paths against THIS host's filesystem; a path from
    // the control plane is never forwarded to a remote node (that node's daemon
    // resolves and injects its own on startup).
    this.harnessManager = new HarnessManager(opts.harnessesRoot, {
      env: resolveBundledSkillsEnv({ entryDir: __dirname }),
    });
    this.localNodeId = `local-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
    this.resilienceConfig = this.loadRuntimeCommanderFailoverConfig();
    this.resilience = this.buildCommanderResilienceManager();
    this.completionBatcher = new OperatorCompletionBatcher({
      isConsumed: (receipt) => this.isOperatorCompletionConsumed(receipt.operatorId),
      onFlush: (commanderId, projectId, receipts) => {
        this.enqueueCommanderWakeup(
          commanderId,
          projectId,
          formatOperatorCompletionReceipts(receipts),
          undefined,
          receipts,
        );
      },
    });
    this.watchdog = new OperatorWatchdog({
      onTimeout: (info) => {
        void this.handleOperatorIdleTimeout(info);
      },
      onAnomaly: (info) => {
        void this.handleOperatorPatrolSignal(info.sessionId, {
          kind: info.kind,
          detail: info.detail,
          elapsedMs: info.elapsedMs,
          toolCalls: info.toolCalls,
          failedToolCalls: info.failedToolCalls,
        });
      },
    });
    this.patrolTracker = new OperatorPatrolTracker({ settings: this.getPatrolSettings() });

    this.harnessManager.on('event', ({ harnessId, event }: { harnessId: string; event: HarnessEvent }) => {
      void this.handleHarnessEvent(harnessId, event);
    });

    this.harnessManager.on('exit', ({ harnessId, code }: { harnessId: string; code: number | null }) => {
      console.warn(`[orchestrator] Harness "${harnessId}" exited with code ${code}`);
    });

    this.remoteNodes.on('status', ({ nodeId, status }: { nodeId: string; status: 'online' | 'offline' }) => {
      this.db.setNodeStatus(nodeId, status);
      if (status === 'online') {
        // 断线重连上线：清掉该节点历史断联/超时残留的路由错误与冷却
        this.clearNodeRouteErrors(nodeId);
      }
      this.broadcastNodeState();
    });

    this.remoteNodes.on(
      'heartbeat',
      ({
        nodeId,
        name,
        specs,
        metrics,
        harnesses,
        workDir,
      }: {
        nodeId: string;
        name: string;
        specs: NodeInfo['specs'];
        metrics: NodeInfo['metrics'];
        harnesses: string[];
        workDir?: string | null;
      }) => {
        this.db.upsertNode({
          id: nodeId,
          name,
          kind: 'remote',
          status: 'online',
          specs,
          metrics,
          workDir,
        });
        for (const h of harnesses) {
          this.db.recordNodeHarnessProbe({ nodeId, harnessId: h, version: '0.1.0', models: [] });
        }
        this.broadcastNodeState();
      },
    );

    this.remoteNodes.on(
      'harness.event',
      ({ harnessId, event }: { nodeId: string; harnessId: string; event: HarnessEvent }) => {
        void this.handleHarnessEvent(harnessId, event);
      },
    );

    this.remoteNodes.on(
      'session.diff',
      ({ sessionId, branch, diff }: { nodeId: string; sessionId: string; branch: string; diff: DiffFile[] }) => {
        this.db.updateSession(sessionId, { diff });
        this.broadcast({ type: 'session.diff', sessionId, branch, diff });
      },
    );
  }

  /** 节点上线/重连时清空其路由健康残留（仅供内部与 index.ts 上线回调调用）。 */
  clearNodeRouteErrors(nodeId: string): void {
    try {
      this.routeHealth.clearNodeErrors(nodeId);
    } catch (err) {
      console.warn('[orchestrator] clearNodeRouteErrors failed:', err);
    }
  }

  async init(): Promise<void> {
    // 1. Register local node immediately with real hardware specs
    const specs = await this.sampler.collectSpecs(process.cwd());
    const metrics = await this.sampler.collectMetrics(0, process.cwd());
    this.db.upsertNode({
      id: this.localNodeId,
      name: this.localNodeId,
      status: 'online',
      specs,
      metrics,
      defaultMaxConcurrency: 3,
      defaultNote: '',
    });

    // 2. Discover installed Harness adapters on this node (do NOT auto-create unconfigured UI cards)
    const discovered = this.harnessManager.listDiscovered();
    for (const entry of discovered) {
      this.db.recordNodeHarnessProbe({
        nodeId: this.localNodeId,
        harnessId: entry.manifest.id,
        version: entry.manifest.version,
        models: [],
      });
    }

    // 3. Reconnect any previously registered remote nodes
    for (const rn of this.db.listRemoteNodeConnections()) {
      this.db.setNodeStatus(rn.id, 'offline');
      this.remoteNodes.connect(rn.id, rn.endpoint, rn.authToken);
    }

    // 4. Start 5s hardware heartbeat
    this.heartbeatTimer = setInterval(() => {
      void this.sampleAndBroadcastNode();
    }, 5000);
  }

  /** Subscribe to completed turns (both success and non-CANCELLED errors). Returns an unsubscribe fn. */
  onTurnFinished(listener: (info: OrchestratorTurnFinishedInfo) => void): () => void {
    this.turnFinishedListeners.add(listener);
    return () => {
      this.turnFinishedListeners.delete(listener);
    };
  }

  /** Subscribe to incremental assistant text of in-flight turns. Returns an unsubscribe fn. */
  onTurnDelta(listener: (info: OrchestratorTurnDelta) => void): () => void {
    this.turnDeltaListeners.add(listener);
    return () => {
      this.turnDeltaListeners.delete(listener);
    };
  }

  /** Subscribe to Operator patrol warnings. Returns an unsubscribe fn. */
  onOperatorWarning(
    listener: (info: { session: Session; warning: OperatorWarning }) => void,
  ): () => void {
    this.operatorWarningListeners.add(listener);
    return () => {
      this.operatorWarningListeners.delete(listener);
    };
  }

  /** Subscribe to queued-message execution start (dequeue or interrupt). Returns an unsubscribe fn. */
  onQueuedMessageStarted(
    listener: (info: OrchestratorQueuedMessageStartedInfo) => void | Promise<void>,
  ): () => void {
    this.queuedMessageStartedListeners.add(listener);
    return () => {
      this.queuedMessageStartedListeners.delete(listener);
    };
  }

  /** Subscribe to Goal Runner context hard-watermark notifications (lossless rotation). */
  onGoalRotationNeeded(
    listener: (info: OrchestratorGoalRotationInfo) => void | Promise<void>,
  ): () => void {
    this.goalRotationListeners.add(listener);
    return () => {
      this.goalRotationListeners.delete(listener);
    };
  }

  /** Subscribe to Goal guardrail circuit-breaker notifications. */
  onGoalCircuitBreaker(
    listener: (info: OrchestratorGoalCircuitBreakerInfo) => void | Promise<void>,
  ): () => void {
    this.goalCircuitBreakerListeners.add(listener);
    return () => {
      this.goalCircuitBreakerListeners.delete(listener);
    };
  }

  /** Subscribe to terminal Goal Runner turn errors (Goal must leave the fake-alive running state). */
  onGoalRunnerError(
    listener: (info: OrchestratorGoalRunnerErrorInfo) => void | Promise<void>,
  ): () => void {
    this.goalRunnerErrorListeners.add(listener);
    return () => {
      this.goalRunnerErrorListeners.delete(listener);
    };
  }

  private emitGoalRotationNeeded(info: OrchestratorGoalRotationInfo): void {
    for (const listener of [...this.goalRotationListeners]) {
      try {
        const result = listener(info);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch((err) => {
            console.warn('[orchestrator] goalRotationNeeded listener failed:', err);
          });
        }
      } catch (err) {
        console.warn('[orchestrator] goalRotationNeeded listener failed:', err);
      }
    }
  }

  private emitGoalCircuitBreaker(info: OrchestratorGoalCircuitBreakerInfo): void {
    for (const listener of [...this.goalCircuitBreakerListeners]) {
      try {
        const result = listener(info);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch((err) => {
            console.warn('[orchestrator] goalCircuitBreaker listener failed:', err);
          });
        }
      } catch (err) {
        console.warn('[orchestrator] goalCircuitBreaker listener failed:', err);
      }
    }
  }

  private emitGoalRunnerError(info: OrchestratorGoalRunnerErrorInfo): void {
    for (const listener of [...this.goalRunnerErrorListeners]) {
      try {
        const result = listener(info);
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch((err) => {
            console.warn('[orchestrator] goalRunnerError listener failed:', err);
          });
        }
      } catch (err) {
        console.warn('[orchestrator] goalRunnerError listener failed:', err);
      }
    }
  }

  /** Shared usage ledger backing the `/api/usage/*` endpoints and daily budget alerts. */
  getUsageLedger(): UsageLedger {
    return this.usageLedger;
  }

  /** Subscribe to the once-per-day daily token budget crossing. Returns an unsubscribe fn. */
  onDailyBudgetExceeded(
    listener: (info: OrchestratorDailyBudgetExceededInfo) => void,
  ): () => void {
    this.dailyBudgetExceededListeners.add(listener);
    return () => {
      this.dailyBudgetExceededListeners.delete(listener);
    };
  }

  private emitDailyBudgetExceeded(info: OrchestratorDailyBudgetExceededInfo): void {
    for (const listener of [...this.dailyBudgetExceededListeners]) {
      try {
        listener(info);
      } catch (err) {
        console.warn('[orchestrator] dailyBudgetExceeded listener failed:', err);
      }
    }
  }

  /** Best-effort credential attribution for the usage ledger. */
  private resolveLedgerCredentialId(harnessId: string, modelId: string): string | null {
    const preferred = this.db.getHarnessPreferredCredentialId(harnessId) ?? null;
    try {
      const invocation = this.db.resolveModelInvocation(harnessId, modelId);
      const candidate = this.resolveProviderCandidatesForHarness(
        invocation.adapterId,
        modelId,
        invocation.provider,
        this.db.getHarnessPreferredCredentialId(harnessId),
      )[0];
      return candidate?.credentialId ?? preferred;
    } catch {
      return preferred;
    }
  }

  /** Record one completed turn into the full-dimension usage ledger (+ daily budget alert). */
  private recordUsageLedgerTurn(
    session: Session,
    event: Extract<HarnessEvent, { type: 'turn_completed' }>,
  ): void {
    const sessionId = session.id;
    try {
      const project = this.db.getProject(session.projectId);
      const isGlobal =
        session.projectId === GLOBAL_PROJECT_ID || project?.isGlobal === true;
      // Operator takes precedence: pelican-dispatched general operators also live
      // under GLOBAL_PROJECT_ID but must stay attributed to `operator`.
      const role =
        session.role === 'operator' ? 'operator' : isGlobal ? 'pelican' : 'commander';
      const replyChannel = this.activeReplyChannelBySession.get(sessionId);
      const channel = replyChannel?.channel === 'feishu' ? 'feishu' : 'web';
      const adapterId = this.db.getHarnessAdapterId(session.harnessId);
      const credentialId = this.resolveLedgerCredentialId(session.harnessId, session.modelId);
      const suppliedContextTokens = event.contextTokens;
      const hasSuppliedContextTokens =
        typeof suppliedContextTokens === 'number' &&
        Number.isFinite(suppliedContextTokens) &&
        suppliedContextTokens >= 0;
      // `turn-total` usage aggregates every step of a turn, so it is never a
      // single-request context size: leave the ledger column NULL rather than
      // writing an inflated figure (which also double counted cache tokens on
      // OpenAI-compatible engines). The fallback honours `inputIncludesCache`.
      const contextTokens = hasSuppliedContextTokens
        ? suppliedContextTokens
        : event.contextTokensScope === 'turn-total'
          ? null
          : event.usage.inputTokens > 0 || event.usage.cacheReadTokens > 0
            ? computeContextTokens(event.usage)
            : null;

      this.usageLedger.recordTurn({
        sessionId,
        parentSessionId: session.parentSessionId ?? null,
        projectId: session.projectId,
        role,
        channel,
        nodeId: session.nodeId,
        harnessId: session.harnessId,
        adapterId,
        credentialId,
        modelId: session.modelId,
        usage: event.usage,
        reportedCostUsd: event.usage.costUsd ?? null,
        contextTokens,
      });

      const alert = this.usageLedger.dailyAlertCheck();
      if (alert.shouldNotify && alert.dailyTokenLimit !== null) {
        this.emitDailyBudgetExceeded({
          dayLocal: alert.dayLocal,
          todayTokens: alert.todayTokens,
          dailyTokenLimit: alert.dailyTokenLimit,
          sessionId,
          projectId: session.projectId,
        });
      }
    } catch (err) {
      console.warn('[orchestrator] Failed to record usage ledger turn:', err);
    }
  }

  private emitTurnDelta(info: OrchestratorTurnDelta): void {
    for (const listener of [...this.turnDeltaListeners]) {
      try {
        listener(info);
      } catch (err) {
        console.warn('[orchestrator] turnDelta listener failed:', err);
      }
    }
  }

  private emitTurnFinished(info: OrchestratorTurnFinishedInfo): void {
    for (const listener of [...this.turnFinishedListeners]) {
      try {
        listener(info);
      } catch (err) {
        console.warn('[orchestrator] turnFinished listener failed:', err);
      }
    }
  }

  private emitOperatorWarning(info: { session: Session; warning: OperatorWarning }): void {
    for (const listener of [...this.operatorWarningListeners]) {
      try {
        listener(info);
      } catch (err) {
        console.warn('[orchestrator] operatorWarning listener failed:', err);
      }
    }
  }

  /**
   * Notify listeners that a queued message started executing. Listener setup
   * runs synchronously; returned promises are collected so callers may await
   * them when ordering matters (e.g. steering a card-backed queue item).
   */
  private emitQueuedMessageStarted(info: OrchestratorQueuedMessageStartedInfo): Promise<void> {
    const pending: Array<Promise<unknown>> = [];
    for (const listener of [...this.queuedMessageStartedListeners]) {
      try {
        const result = listener(info);
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          pending.push(Promise.resolve(result).catch(() => {}));
        }
      } catch (err) {
        console.warn('[orchestrator] queuedMessageStarted listener failed:', err);
      }
    }
    return pending.length > 0 ? Promise.all(pending).then(() => undefined) : Promise.resolve();
  }

  dispose(): void {
    for (const release of [...this.activeWriteLockReleases.values()]) {
      try {
        release();
      } catch (err) {
        console.warn('[orchestrator] Failed to release write lock during dispose:', err);
      }
    }
    this.activeWriteLockReleases.clear();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.watchdog.dispose();
    this.completionBatcher.dispose();
    this.patrolTracker.clear();
    this.remoteNodes.disposeAll();
    this.harnessManager.disposeAll();
    void this.browserService?.disposeAll();
  }

  private releaseSessionWriteLock(sessionId: string): void {
    const release = this.activeWriteLockReleases.get(sessionId);
    if (!release) return;
    try {
      release();
    } catch (err) {
      console.warn('[orchestrator] Failed to release session write lock:', err);
    } finally {
      this.activeWriteLockReleases.delete(sessionId);
    }
  }

  /**
   * Resolve the live diff of a session living in a `no-git` workspace.
   *
   * Shadow-Git is only meaningful for *write* Operators: a readonly Operator
   * never mutates the workspace, so it always reports an empty diff (otherwise
   * a shadow repo without a baseline for that session floods `changedFiles`
   * with every file in the workspace). For a write session whose baseline is
   * not known yet (e.g. after a control-plane restart dropped the in-memory
   * baseline map) the baseline snapshot is taken on first use so only
   * incremental changes are ever reported afterwards.
   */
  private async resolveNoGitSessionDiff(project: Project, session: Session): Promise<DiffFile[]> {
    const writeAccess = resolveEffectiveWriteAccess({ permissionLevel: session.permissionLevel });
    if (writeAccess !== 'write') return [];

    if (!this.shadowManager.getBaseline(session.id)) {
      try {
        const prepared = await this.shadowManager.prepareBaseline(project, session.id);
        if (prepared.changedShadowDir) {
          this.db.updateProject(project.id, { shadowGitDir: prepared.shadowGitDir });
          this.broadcastProjectsUpdated();
        }
      } catch (err) {
        console.warn(
          `[orchestrator] Failed to establish shadow baseline for ${session.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return [];
      }
      // The snapshot was just taken from the current workspace state, so there
      // is no incremental change to report yet.
      return [];
    }

    const updated = this.db.getProject(project.id) ?? project;
    if (!updated.shadowGitDir) return [];
    return await this.shadowManager.computeSessionDiff(updated, session.id);
  }

  private async computeSessionLiveDiff(session: Session): Promise<DiffFile[] | null> {
    if (
      session.projectId === GLOBAL_PROJECT_ID ||
      !session.worktreePath ||
      !fs.existsSync(session.worktreePath)
    ) {
      return null;
    }

    const project = this.db.getProject(session.projectId);
    if (!project || project.isGlobal) return null;

    if (project.workspaceType === 'no-git') {
      return await this.resolveNoGitSessionDiff(project, session);
    }

    if (project.workspaceType === 'multi-git') {
      const gitRoot = resolveSessionGitRoot(project, session);
      if (!gitRoot) return [];
      return await computeWorktreeDiff(session.worktreePath, session.baseBranch);
    }

    if (!(await isGitRepo(session.worktreePath))) return [];
    return await computeWorktreeDiff(session.worktreePath, session.baseBranch);
  }

  async testRemoteNode(endpoint: string, token?: string) {
    return probeRemoteEndpoint(endpoint, token ?? '');
  }

  async addRemoteNode(input: {
    endpoint: string;
    token?: string;
    name?: string;
    note?: string;
    maxConcurrency?: number;
  }): Promise<NodeInfo> {
    const token = input.token?.trim() ?? '';
    const normalized = normalizeEndpoint(input.endpoint);
    const info = await probeRemoteEndpoint(normalized, token);
    const customName = input.name?.trim() ?? '';
    const node = this.db.upsertNode({
      id: info.nodeId,
      name: customName || info.name,
      // A user-supplied name must be pinned so later heartbeats reporting the
      // remote NODE_NAME cannot overwrite it.
      nameCustom: customName.length > 0,
      kind: 'remote',
      endpoint: normalized,
      authToken: token,
      status: 'online',
      specs: info.specs,
      metrics: info.metrics,
      workDir: info.workDir ?? null,
      defaultMaxConcurrency: input.maxConcurrency ?? 3,
      // 节点 note 已从 UI 与 MCP 快照中停用：仅保留显式 API 传参，不再塞默认文案。
      defaultNote: input.note?.trim() ?? '',
    });
    for (const h of info.harnesses) {
      this.db.recordNodeHarnessProbe({ nodeId: node.id, harnessId: h, version: '0.1.0', models: [] });
    }
    this.remoteNodes.connect(node.id, normalized, token);
    const nodes = this.db.listNodes();
    this.broadcast({ type: 'nodes.updated', nodes });
    this.broadcast({ type: 'harnesses.updated', harnesses: this.db.listHarnesses() });
    return this.db.getNode(node.id)!;
  }

  removeRemoteNode(nodeId: string): NodeInfo[] {
    if (nodeId === this.localNodeId) {
      throw new Error('不能移除主控本机节点');
    }
    this.remoteNodes.disconnect(nodeId);
    this.db.deleteNode(nodeId);
    const nodes = this.db.listNodes();
    this.broadcast({ type: 'nodes.updated', nodes });
    this.broadcast({ type: 'harnesses.updated', harnesses: this.db.listHarnesses() });
    return nodes;
  }

  updateNode(
    nodeId: string,
    patch: {
      name?: string;
      endpoint?: string;
      token?: string;
      note?: string;
      maxConcurrency?: number;
      enabled?: boolean;
    },
  ): NodeInfo | null {
    const normalizedEndpoint = patch.endpoint !== undefined ? normalizeEndpoint(patch.endpoint) : undefined;
    const updated = this.db.updateNodeConfig(nodeId, {
      name: patch.name,
      endpoint: normalizedEndpoint,
      authToken: patch.token,
      note: patch.note,
      maxConcurrency: patch.maxConcurrency,
      enabled: patch.enabled,
    });
    if (!updated) return null;

    // If endpoint or token was changed on a remote node, reconnect immediately.
    // Tokenless nodes reconnect with an empty token (no Authorization header).
    if (updated.kind === 'remote' && (normalizedEndpoint !== undefined || patch.token !== undefined)) {
      const conn = this.db.getNodeConnection(nodeId);
      if (conn?.endpoint) {
        this.db.setNodeStatus(nodeId, 'offline');
        this.remoteNodes.connect(nodeId, conn.endpoint, conn.authToken);
      }
    }

    this.broadcastNodeState();
    return this.db.getNode(nodeId);
  }

  /**
   * Broadcast node state, and only push harness updates when engine availability
   * actually changed, so the frequent hardware heartbeat does not spam the UI.
   */
  private broadcastNodeState(): void {
    this.broadcast({ type: 'nodes.updated', nodes: this.db.listNodes() });
    const harnesses = this.db.listHarnesses();
    const signature = harnesses.map((h) => `${h.id}:${h.availability}`).join('|');
    if (signature !== this.lastAvailabilitySignature) {
      this.lastAvailabilitySignature = signature;
      this.broadcast({ type: 'harnesses.updated', harnesses });
    }
  }

  private async sampleAndBroadcastNode(): Promise<void> {
    try {
      const specs = await this.sampler.collectSpecs(process.cwd());
      const active = this.db.countActiveOperators(this.localNodeId);
      const metrics = await this.sampler.collectMetrics(active, process.cwd());
      this.db.upsertNode({
        id: this.localNodeId,
        name: this.localNodeId,
        status: 'online',
        specs,
        metrics,
      });
      this.broadcastNodeState();
    } catch (err) {
      console.error('[orchestrator] Heartbeat sample failed:', err);
    }
  }

  /* ==================== PROJECTS ==================== */

  /**
   * In-flight createProject promises keyed by canonical repo path, so two
   * concurrent POSTs for the same directory share a single creation instead
   * of inserting duplicate project rows.
   */
  private readonly inFlightCreateProjects = new Map<string, Promise<Project>>();

  /**
   * Canonical comparison key for a repo path: resolve, strip trailing
   * separators, and case-fold on Windows where paths are case-insensitive.
   */
  private repoPathKey(resolvedPath: string): string {
    const resolved = path.resolve(resolvedPath).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private broadcastProjectsUpdated(): void {
    this.broadcast({ type: 'projects.updated', projects: this.db.listProjects() });
  }

  /**
   * Normalize a repository path: trim whitespace, resolve to an absolute path,
   * strip trailing separators (except a drive/root like `C:\` or `/`), and
   * verify the target exists and is a directory.
   */
  private normalizeRepoPath(input: string): string {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('项目目录不能为空');
    let resolved = path.resolve(trimmed);
    const root = path.parse(resolved).root;
    if (resolved.length > root.length) {
      resolved = resolved.replace(/[\\/]+$/, '');
      if (resolved.length < root.length) resolved = root;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`项目目录不存在: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`路径不是目录: ${resolved}`);
    }
    return resolved;
  }

  async createProject(input: { name: string; repoPath: string }): Promise<Project> {
    const resolvedPath = this.normalizeRepoPath(input.repoPath);
    const pathKey = this.repoPathKey(resolvedPath);

    // Idempotent: a project with the same canonical path is reused as-is
    // (covers Windows case-only path differences and trailing separators).
    const existing = this.db.listProjects().find((p) => this.repoPathKey(p.repoPath) === pathKey);
    if (existing) return existing;

    // Collapse concurrent creations of the same directory into one creation.
    const inFlight = this.inFlightCreateProjects.get(pathKey);
    if (inFlight) return inFlight;

    const creation = this.doCreateProject(input.name, resolvedPath).finally(() => {
      this.inFlightCreateProjects.delete(pathKey);
    });
    this.inFlightCreateProjects.set(pathKey, creation);
    return creation;
  }

  private async doCreateProject(name: string, resolvedPath: string): Promise<Project> {
    const topology = await detectWorkspaceTopology(resolvedPath);
    const defaultBranch = topology.defaultBranch || 'main';
    const defaults = this.db.getCommanderDefaults();

    const fallbackName = sanitizeProjectName(path.basename(resolvedPath), 'project');
    const project = this.db.createProject({
      name: sanitizeProjectName(name, fallbackName),
      repoPath: resolvedPath,
      defaultBranch,
      workspaceType: topology.workspaceType,
      repos: topology.repos,
      commanderHarnessId: defaults.harnessId,
      commanderModelId: defaults.modelId,
    });
    if (!defaults.autoMerge) {
      this.db.updateProject(project.id, { autoMerge: false });
    }

    // Auto-extract a lightweight summary/aliases cache so the global chat can match
    // this project without paying a per-query scan later.
    const extracted = extractProjectSummary(resolvedPath);
    if (extracted.summary || extracted.aliases.length > 0) {
      this.db.updateProjectMetadata(project.id, extracted);
    }

    // Automatically create the project's pinned Commander session inheriting global permission
    const cmdBoundNodeId = this.db.getHarnessNodeId(defaults.harnessId);
    this.db.createSession({
      projectId: project.id,
      role: 'commander',
      title: 'Commander',
      nodeId: cmdBoundNodeId || this.localNodeId,
      harnessId: defaults.harnessId,
      modelId: defaults.modelId,
      branch: defaultBranch,
      baseBranch: defaultBranch,
      worktreePath: resolvedPath,
      permissionLevel: defaults.permissionLevel,
      status: 'idle',
    });

    this.broadcastProjectsUpdated();
    return this.db.getProject(project.id)!;
  }

  async updateProject(
    id: string,
    patch: {
      name?: string;
      repoPath?: string;
      defaultBranch?: string;
      commanderModelId?: string;
      autoMerge?: boolean;
      pinned?: boolean;
      hidden?: boolean;
      memorySnapshot?: string;
      protectMainBranch?: boolean;
    },
  ): Promise<Project | null> {
    const existing = this.db.getProject(id);
    if (!existing) return null;

    type ProjectPatch = Partial<
      Pick<
        Project,
        | 'name'
        | 'repoPath'
        | 'defaultBranch'
        | 'commanderModelId'
        | 'autoMerge'
        | 'pinned'
        | 'hidden'
        | 'memorySnapshot'
        | 'protectMainBranch'
        | 'workspaceType'
        | 'repos'
        | 'shadowGitDir'
      >
    >;
    const dbPatch: ProjectPatch = {};
    if (patch.name !== undefined) dbPatch.name = sanitizeProjectName(patch.name, existing.name);
    if (patch.commanderModelId !== undefined) dbPatch.commanderModelId = patch.commanderModelId;
    if (patch.autoMerge !== undefined) dbPatch.autoMerge = patch.autoMerge;
    if (patch.pinned !== undefined) dbPatch.pinned = patch.pinned;
    if (patch.hidden !== undefined && id !== GLOBAL_PROJECT_ID) dbPatch.hidden = patch.hidden;
    if (patch.memorySnapshot !== undefined) dbPatch.memorySnapshot = patch.memorySnapshot;
    if (patch.protectMainBranch !== undefined) dbPatch.protectMainBranch = patch.protectMainBranch;
    if (patch.defaultBranch !== undefined) dbPatch.defaultBranch = patch.defaultBranch;

    if (patch.repoPath !== undefined && patch.repoPath.trim()) {
      const resolvedPath = this.normalizeRepoPath(patch.repoPath);
      if (resolvedPath !== existing.repoPath) {
        const topology = await detectWorkspaceTopology(resolvedPath);
        dbPatch.repoPath = resolvedPath;
        dbPatch.workspaceType = topology.workspaceType;
        dbPatch.repos = topology.repos;
        dbPatch.defaultBranch = topology.defaultBranch || existing.defaultBranch;
        dbPatch.shadowGitDir = null;
        // Keep the project's Commander session pointed at the new working directory
        const commander = this.db.getCommanderSession(id);
        if (commander && commander.worktreePath !== resolvedPath) {
          this.db.updateSession(commander.id, { worktreePath: resolvedPath });
        }
      }
    }

    const updated = this.db.updateProject(id, dbPatch);
    this.broadcastProjectsUpdated();
    return updated;
  }

  /**
   * Self-heal stale / retired engine bindings before a turn.
   *
   * A binding is broken when the engine card does not exist (legacy phantom
   * literal `'claude-code'`), has been disabled, or belongs to a retired
   * adapter (e.g. the removed `deepseek` adapter). Commander / Pelican sessions
   * must never dispatch to such an engine: they are rebound to the first valid
   * route in project → Pelican (global project only) → global-default order, and
   * a cross-engine rebind clears `providerSessionId` so the new engine never
   * resumes the old engine's conversation. Operators keep their legacy
   * "any existing card" fallback. When no valid engine exists at all,
   * `routeUnavailable` is reported so the caller surfaces an explicit error
   * instead of letting the chat hang.
   */
  private healCommanderHarnessBinding(
    project: Project,
    session?: Session | null,
  ): {
    project: Project;
    session?: Session | null;
    projectChanged: boolean;
    sessionChanged: boolean;
    routeUnavailable: boolean;
  } {
    const harnesses = this.db.listHarnesses();
    if (harnesses.length === 0) {
      return {
        project,
        session,
        projectChanged: false,
        sessionChanged: false,
        routeUnavailable: false,
      };
    }
    const byId = new Map(harnesses.map((h) => [h.id, h] as const));
    const isDispatchable = (h: HarnessConfig | undefined): h is HarnessConfig =>
      Boolean(h && h.enabled && KNOWN_ADAPTER_IDS.includes(h.adapterId));
    const dispatchable = harnesses.filter((h) => isDispatchable(h));
    const defaults = this.db.getCommanderDefaults();
    const globalFallback =
      dispatchable.find((h) => h.id === defaults.harnessId) ?? dispatchable[0] ?? null;
    const pickModel = (target: HarnessConfig, current?: string | null): string => {
      const cur = (current ?? '').trim();
      if (cur && target.models.some((m) => m.id === cur && m.enabled)) return cur;
      return target.models.find((m) => m.enabled)?.id ?? target.models[0]?.id ?? cur;
    };
    const resolveRoute = (p: Project): HarnessConfig | null => {
      const pelican = p.id === GLOBAL_PROJECT_ID ? this.db.getPelicanModelConfig() : null;
      for (const id of [pelican?.harnessId, p.commanderHarnessId, defaults.harnessId]) {
        const candidate = id ? byId.get(id) : undefined;
        if (isDispatchable(candidate)) return candidate;
      }
      return globalFallback;
    };

    let projectChanged = false;
    let nextProject = project;
    const projectRoute = resolveRoute(project);
    if (!isDispatchable(byId.get(project.commanderHarnessId)) && projectRoute) {
      nextProject =
        this.db.updateProject(project.id, {
          commanderHarnessId: projectRoute.id,
          commanderModelId: pickModel(projectRoute, project.commanderModelId),
        }) ?? project;
      projectChanged = true;
    }

    let sessionChanged = false;
    let routeUnavailable = false;
    let nextSession = session;
    if (session) {
      const commanderLike = session.role !== 'operator';
      const current = byId.get(session.harnessId);
      const broken = commanderLike ? !isDispatchable(current) : !current;
      if (broken) {
        const target = commanderLike ? projectRoute : (byId.get(defaults.harnessId) ?? harnesses[0]);
        if (target) {
          const boundNodeId = this.db.getHarnessNodeId(target.id);
          const updated = this.db.updateSession(session.id, {
            harnessId: target.id,
            modelId: pickModel(target, session.modelId),
            ...(commanderLike
              ? { providerSessionId: null, ...(boundNodeId ? { nodeId: boundNodeId } : {}) }
              : {}),
          });
          if (updated) {
            if (commanderLike) this.clearSessionPromptCache(session.id);
            nextSession = updated;
            sessionChanged = true;
          }
        } else if (commanderLike) {
          routeUnavailable = true;
        }
      }
    }

    return {
      project: nextProject,
      session: nextSession,
      projectChanged,
      sessionChanged,
      routeUnavailable,
    };
  }

  async getProjectState(projectId: string) {
    let project = this.db.getProject(projectId);
    if (!project) return null;

    // Heal phantom engine bindings before exposing / creating the Commander.
    const existingCommander = this.db.getCommanderSession(projectId);
    const healed = this.healCommanderHarnessBinding(project, existingCommander);
    project = healed.project;
    let commander = healed.session ?? existingCommander;
    if (!commander) {
      const cmdBoundNodeId = this.db.getHarnessNodeId(project.commanderHarnessId);
      commander = this.db.createSession({
        projectId,
        role: 'commander',
        title: 'Commander',
        nodeId: cmdBoundNodeId || this.localNodeId,
        harnessId: project.commanderHarnessId,
        modelId: project.commanderModelId,
        branch: project.defaultBranch,
        baseBranch: project.defaultBranch,
        worktreePath: project.repoPath,
        permissionLevel: 'workspace-auto',
        status: 'idle',
      });
    }

    if (healed.projectChanged) this.broadcastProjectsUpdated();
    if (healed.sessionChanged && commander) {
      this.broadcast({ type: 'session.updated', session: commander });
    }

    const allSessions = this.db.listProjectSessions(projectId);
    const commanderSessions = this.db.listCommanderSessions(projectId);
    const operators = allSessions.filter((s) => s.role === 'operator');
    const harnesses = this.db.listHarnesses(projectId);
    const merges = this.db.listMerges(projectId);
    const approvals = this.db.listPendingApprovals(projectId);

    // Commander / project-level diff shows the main repo's real uncommitted
    // changes only (reset to empty once committed). Operator worktree diffs are
    // never folded in here; individual Operators keep their isolated worktree diff.
    // The global-chat workspace is not a git repo: never attempt a git diff.
    const mainDiff =
      project.id === GLOBAL_PROJECT_ID ? [] : await collectWorkspaceUncommittedDiff(project.repoPath);

    return {
      project,
      commander,
      commanderSessions,
      operators,
      harnesses,
      merges,
      approvals,
      mainDiff,
    };
  }

  /**
   * Start a brand-new blank Commander conversation. Previous conversations are kept
   * intact; the new session simply has no provider session id until its first turn.
   */
  createCommanderSession(projectId: string): Session {
    let project = this.db.getProject(projectId);
    if (!project) throw new Error('项目不存在');
    // New conversations must never inherit a phantom engine id.
    const healed = this.healCommanderHarnessBinding(project);
    project = healed.project;
    if (healed.projectChanged) this.broadcastProjectsUpdated();
    const defaults = this.db.getCommanderDefaults();
    const harnessId = project.commanderHarnessId || defaults.harnessId;
    const modelId = project.commanderModelId || defaults.modelId;
    const boundNodeId = this.db.getHarnessNodeId(harnessId);
    const targetNodeId = boundNodeId || this.localNodeId;
    assertNodeMountedForProject(this.db.getNode(targetNodeId), projectId);
    const session = this.db.createSession({
      projectId,
      role: 'commander',
      title: '新对话',
      nodeId: boundNodeId || this.localNodeId,
      harnessId,
      modelId,
      branch: project.defaultBranch,
      baseBranch: project.defaultBranch,
      worktreePath: project.repoPath,
      permissionLevel: defaults.permissionLevel,
      status: 'idle',
    });
    this.broadcast({ type: 'session.updated', session });
    this.broadcastProjectsUpdated();
    return session;
  }

  /**
   * Manually create an Operator (flexible mode).
   *
   * - With a non-empty `prompt`: create and immediately start the first turn.
   * - Without a `prompt`: create an idle blank Operator with a prepared isolated
   *   worktree/branch, waiting for the user's first message.
   *
   * Manual Operators always have `parentSessionId: null`, so completion / failure
   * never wakes up a Commander (no high-cost callback turns).
   */
  async createManualOperator(input: {
    projectId: string;
    title?: string;
    nodeId: string;
    harnessId: string;
    modelId?: string;
    permissionLevel?: PermissionLevel;
    prompt?: string;
    repoId?: string;
    writeAccess?: EffectiveWriteAccess;
  }): Promise<Session> {
    const project = this.db.getProject(input.projectId);
    if (!project) throw new Error('项目不存在');

    const harnesses = this.db.listHarnesses(project.id);
    const harness = harnesses.find((h) => h.id === input.harnessId);
    if (!harness) throw new Error(`目标引擎不存在：${input.harnessId}`);
    if (!harness.enabled) throw new Error('目标引擎已停用，请先启用后再创建');
    if (harness.availability === 'unavailable') {
      throw new Error(`目标引擎当前不可用：${harness.unavailableReason ?? '无可用在线节点'}`);
    }

    // An engine bound to a concrete node always runs there (auto-adopt); otherwise
    // use the requested node and reject disabled / offline targets.
    const boundNodeId = this.db.getHarnessNodeId(harness.id);
    const requestedNodeId = (input.nodeId ?? '').trim();
    const nodeId = boundNodeId || requestedNodeId;
    const targetNode = this.db.getNode(nodeId);
    const dispatchError = nodeDispatchError(targetNode);
    if (dispatchError) throw new Error(dispatchError);
    assertNodeMountedForProject(targetNode, project.id);

    // Hard gate: the requested model must already be joined to the Operator
    // dispatch pool (configured on this engine AND enabled === true).
    const poolModels = harness.models.filter((m) => m.enabled);
    let modelId = input.modelId?.trim() || '';
    if (modelId && !poolModels.some((m) => m.id === modelId)) {
      throw new Error(`模型 ${modelId} 尚未加入 Operator 可派发模型池，请先在「设置 → Operator 配置」中添加。`);
    }
    if (!modelId) modelId = poolModels[0]?.id ?? '';
    // SDK mode requires a concrete model; CLI mode tolerates an empty one per existing convention.
    if (harness.mode === 'sdk' && !modelId) {
      throw new Error('SDK 模式引擎必须指定模型 ID');
    }

    const prompt = (input.prompt ?? '').trim();
    const customTitle = (input.title ?? '').trim();
    const title = customTitle || (prompt ? deriveManualOperatorTitle(prompt) : MANUAL_OPERATOR_DEFAULT_TITLE);
    const permissionLevel = resolveOperatorPermissionLevel({
      permissionLevel: input.permissionLevel,
      writeAccess: input.writeAccess,
      fallback: 'workspace-auto',
    });

    const existingOps = this.db.listProjectSessions(project.id).filter((s) => s.role === 'operator');
    const opNum = String(existingOps.length + 1).padStart(2, '0');
    const opId = `op-${opNum}-${Date.now().toString(36).slice(-3)}`;

    const target = resolveOperatorWorkspaceTarget(project, {
      repoId: input.repoId,
      writeAccess: input.writeAccess,
      permissionLevel,
    });

    // Same isolated worktree/branch mechanism as Commander-dispatched Operators;
    // without a git repo this falls back to the project directory itself.
    let worktreePath = target.cwd;
    let branch = target.baseBranch;
    const baseBranch = target.baseBranch;
    const nodeConn = this.db.getNodeConnection(nodeId);

    if (nodeConn?.kind === 'remote' && !target.useWorktree) {
      throw new Error(
        target.needsShadowGit
          ? '无 Git 工作区写任务暂仅支持在本地节点执行（需本地影子快照与写锁保护）。'
          : '远端节点暂仅支持 Git 仓库派单；只读跨仓或无 Git 工作区请在本地节点执行。',
      );
    }

    if (target.useWorktree) {
      if (nodeConn?.kind === 'remote') {
        const synced = await syncWorkspaceToRemote(
          nodeConn.endpoint,
          nodeConn.authToken,
          project.id,
          target.gitRootPath!,
          target.baseBranch,
          opId,
          target.repoKey,
        );
        worktreePath = synced.cwd;
        branch = synced.branch;
      } else if (target.gitRootPath && (await isGitRepo(target.gitRootPath))) {
        try {
          const wt = await ensureWorktree({
            repoPath: target.gitRootPath,
            sessionId: opId,
            slug: title,
            baseBranch: target.baseBranch,
            worktreesRoot: path.join(this.worktreesRoot, project.id),
          });
          worktreePath = wt.worktreePath;
          branch = wt.branch;
        } catch (err) {
          console.warn('[orchestrator] Worktree creation skipped, using repoPath directly:', err);
        }
      }
    } else {
      branch = target.workspaceType === 'no-git' ? `no-git/${opId}` : `readonly/${opId}`;
    }

    const op = this.db.createSession({
      id: opId,
      projectId: project.id,
      role: 'operator',
      // Manual operators are never owned by a Commander: no completion/failure callbacks.
      parentSessionId: null,
      title,
      nodeId,
      harnessId: harness.id,
      modelId,
      branch,
      baseBranch,
      worktreePath,
      permissionLevel,
      status: prompt ? 'queued' : 'idle',
      ...(target.targetRepoId ? { repoId: target.targetRepoId } : {}),
      ...(target.gitRootPath ? { repoRoot: target.gitRootPath } : {}),
    });

    this.broadcast({ type: 'session.updated', session: op });

    if (prompt) {
      await this.sendUserMessage(op.id, prompt, undefined, { source: 'user' });
    }
    return this.db.getSession(op.id) ?? op;
  }

  /* ==================== HARNESS ENGINES & PROBE ==================== */

  listEngines(): HarnessEngine[] {
    const compactCap = (id: string, mode: 'sdk' | 'cli') => {
      const cap = engineCompactCapability(id, mode);
      return { supportsCompact: cap.supportsCompact, compactUnsupportedReason: cap.compactUnsupportedReason };
    };
    const meta: Record<string, Omit<HarnessEngine, 'id' | 'name'>> = {
      'claude-code': {
        description: 'Anthropic 官方工程引擎，支持独立隔离 SDK 端点（含自定义中转）或本机 claude CLI',
        defaultMode: 'sdk',
        defaultBaseUrl: 'https://api.anthropic.com',
        supports1m: true,
        cliBinaryHint: 'claude',
        ...compactCap('claude-code', 'sdk'),
      },
      antigravity: {
        description: 'Google Antigravity 引擎，复用本机已登录 agy CLI（Pro/Ultra 账号）',
        defaultMode: 'cli',
        supportedModes: ['cli'],
        defaultBaseUrl: 'https://generativelanguage.googleapis.com',
        supports1m: false,
        cliBinaryHint: 'agy',
        ...compactCap('antigravity', 'cli'),
      },
      codex: {
        description: 'OpenAI Codex 引擎，支持本机 codex CLI（原生贴图/MCP/续聊）或独立 CODEX_HOME SDK',
        defaultMode: 'cli',
        defaultBaseUrl: 'https://api.openai.com/v1',
        supports1m: false,
        cliBinaryHint: 'codex',
        ...compactCap('codex', 'cli'),
      },
      pi: {
        description: 'Pi 引擎，内置纯 Node 多协议 SDK（支持 Anthropic / OpenAI Chat / Responses 凭据，原生压缩）',
        defaultMode: 'sdk',
        supportedModes: ['sdk'],
        defaultBaseUrl: '',
        supports1m: false,
        cliBinaryHint: '',
        ...compactCap('pi', 'sdk'),
      },
      'grok-build': {
        description: 'Grok Build 引擎，通过本机 grok CLI 执行（支持 OpenAI 兼容 API 凭据或本机订阅凭据）',
        defaultMode: 'cli',
        supportedModes: ['cli'],
        defaultBaseUrl: 'https://api.x.ai/v1',
        supports1m: false,
        cliBinaryHint: 'grok',
        ...compactCap('grok-build', 'cli'),
      },
    };
    const order = ['claude-code', 'antigravity', 'codex', 'pi', 'grok-build'];
    return this.harnessManager
      .listDiscovered()
      .sort((a, b) => {
        const ia = order.indexOf(a.manifest.id);
        const ib = order.indexOf(b.manifest.id);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      })
      .map((entry) => {
        const m = meta[entry.manifest.id] ?? {
          description: `${entry.manifest.name} 执行引擎`,
          defaultMode: 'sdk' as const,
          defaultBaseUrl: '',
          supports1m: false,
          cliBinaryHint: entry.manifest.id,
          ...compactCap(entry.manifest.id, 'sdk'),
        };
        return {
          id: entry.manifest.id,
          name: entry.manifest.name,
          ...m,
        };
      });
  }

  /* ==================== EPHEMERAL CREDENTIAL PROXY ==================== */

  /** Bind the real local HTTP port; 0 disables the ephemeral proxy wiring. */
  setListeningPort(port: number): void {
    const normalized = Number.isFinite(port) && port > 0 ? Math.trunc(port) : 0;
    this.listeningPort = normalized;
    if (normalized > 0) {
      try {
        const parsed = new URL(this.apiBaseUrl);
        parsed.port = String(normalized);
        this.apiBaseUrl = parsed.origin;
      } catch {
        this.apiBaseUrl = `http://127.0.0.1:${normalized}`;
      }
    }
  }

  getListeningPort(): number {
    return this.listeningPort;
  }

  getCredentialProxy(): CredentialProxy {
    return this.credentialProxy;
  }

  /** Revoke the ticket issued for this session's current turn (idempotent). */
  private revokeSessionProxyToken(sessionId: string): void {
    const token = this.sessionProxyTokens.get(sessionId);
    if (!token) return;
    this.sessionProxyTokens.delete(sessionId);
    this.credentialProxy.revokeToken(token);
  }

  /**
   * 本机 API 凭据轮次：签发短命票据并把 provider 改写为指向本机代理，子进程
   * 环境变量与临时 `auth.json` 因此不含任何真实 Key（真实 Key 与真实
   * `customHeaders` 由代理在服务端侧注入）。
   *
   * 返回 `null` 表示保持既有直连路径：未绑定真实监听端口、CLI 模式、没有可用
   * Key/BaseUrl、协议未知，或代理会改变实际请求路径。
   */
  private issueLocalProxyProvider(
    sessionId: string,
    provider: ResolvedProviderCandidate,
    operatorId?: string | null,
  ): ResolvedProviderCandidate | null {
    if (this.listeningPort <= 0) return null;
    if (provider.mode === 'cli') return null;
    const apiKey = provider.apiKey?.trim() ?? '';
    const upstreamBaseUrl = provider.baseUrl?.trim() ?? '';
    if (!apiKey || !upstreamBaseUrl) return null;
    const protocol = toProxyProtocol(provider.protocol);
    if (!protocol) return null;
    if (!isProxyPathEquivalent(upstreamBaseUrl, protocol)) return null;

    this.revokeSessionProxyToken(sessionId);
    const customHeaders = parseCustomHeadersRecord(provider.customHeaders);
    let issued;
    try {
      issued = this.credentialProxy.issueToken({
        credentialId: provider.credentialId?.trim() || 'legacy-static',
        protocol,
        upstreamBaseUrl,
        upstreamApiKey: apiKey,
        ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
        sessionId,
        ...(operatorId ? { operatorId } : {}),
      });
    } catch (err) {
      console.warn(
        '[super-agent] Failed to issue ephemeral proxy ticket; falling back to direct dispatch:',
        err,
      );
      return null;
    }
    this.sessionProxyTokens.set(sessionId, issued.token);
    return {
      ...provider,
      baseUrl: localProxyBaseUrl(this.listeningPort),
      apiKey: issued.token,
      customHeaders: undefined,
    };
  }

  /**
   * Resolve ordered provider candidates for an SDK engine from unified
   * credentials, falling back to the legacy per-harness/per-model config.
   *
   * - CLI-mode engines (e.g. antigravity CLI) and non-SDK adapters are never
   *   touched and always return the legacy provider as-is.
   * - Enabled credentials are matched by protocol (adapter preference order),
   *   optional modelId, endpoint enabled/baseUrl and non-empty key, then sorted
   *   by ascending credential priority.
   * - A harness `preferredCredentialId` that matches a compatible candidate is
   *   promoted to the first slot; the remaining candidates keep priority order
   *   for L1 failover. Missing/disabled/incompatible preferences are ignored.
   * - No matching credential => `[fallbackProvider]` (zero-breakage fallback).
   */
  resolveProviderCandidatesForHarness(
    adapterId: string,
    modelId: string | undefined,
    fallbackProvider: ProviderConfig,
    preferredCredentialId?: string | null,
  ): ResolvedProviderCandidate[] {
    const normalizedAdapterId = adapterId.trim();
    const protocols = adapterToCredentialProtocols(normalizedAdapterId);
    const isCliApiUnified = UNIFIED_CREDENTIAL_CLI_API_ADAPTERS.has(normalizedAdapterId);
    const unifiedEligible =
      (UNIFIED_CREDENTIAL_SDK_ADAPTERS.has(normalizedAdapterId) || isCliApiUnified) &&
      protocols.length > 0;
    if (!unifiedEligible || (fallbackProvider.mode === 'cli' && !isCliApiUnified)) {
      return [{ ...fallbackProvider }];
    }

    const credentials = this.db.getCredentialStore().listCredentialsInternal();
    const preferred = preferredCredentialId?.trim() || '';
    // Keep subscription-bound CLI harnesses isolated from API credentials.
    if (isCliApiUnified && preferred) {
      const preferredCred = credentials.find((c) => c.id === preferred);
      if (preferredCred && (preferredCred.kind ?? 'api') === 'subscription') {
        return [{ ...fallbackProvider }];
      }
    }
    const matched = new Map<
      string,
      { candidate: ResolvedProviderCandidate; priority: number; protocolRank: number }
    >();
    protocols.forEach((protocol, protocolRank) => {
      const found = resolveCredentialCandidates(credentials, { protocol, modelId });
      const byId = new Map(credentials.map((c) => [c.id, c]));
      for (const item of found) {
        if (!item.apiKey.trim()) continue;
        if (matched.has(item.credentialId)) continue;
        const cred = byId.get(item.credentialId);
        const fixAnthropicUsage =
          item.protocol === 'anthropic' && cred?.fixAnthropicUsage === true;
        matched.set(item.credentialId, {
          candidate: {
            ...fallbackProvider,
            baseUrl: item.baseUrl,
            apiKey: item.apiKey,
            customHeaders: mergeCredentialCustomHeaders(
              fallbackProvider.customHeaders,
              item.customHeaders,
            ),
            ...(fixAnthropicUsage ? { fixAnthropicUsage: true } : {}),
            credentialId: item.credentialId,
            protocol: item.protocol,
          },
          priority: item.priority,
          protocolRank,
        });
      }
    });

    const ordered = [...matched.values()].sort(
      (a, b) =>
        a.priority - b.priority ||
        a.protocolRank - b.protocolRank ||
        (a.candidate.credentialId ?? '').localeCompare(b.candidate.credentialId ?? ''),
    );
    if (ordered.length === 0) {
      // Never silently fall back to stale static harness baseUrl/apiKey while the
      // credential center holds any enabled credential. Static direct fallback is
      // only allowed when no enabled credential exists AND a static key is present.
      const hasEnabledCredential = credentials.some((c) => c.enabled);
      if (hasEnabledCredential || !(fallbackProvider.apiKey ?? '').trim()) {
        return [{ ...fallbackProvider, baseUrl: '', apiKey: '', customHeaders: '' }];
      }
      return [{ ...fallbackProvider }];
    }
    if (preferred) {
      const index = ordered.findIndex((entry) => entry.candidate.credentialId === preferred);
      if (index > 0) {
        const [pinned] = ordered.splice(index, 1);
        ordered.unshift(pinned);
      }
    }
    return ordered.map((entry) => entry.candidate);
  }

  /** Resolve the effective runtime provider (local + remote dispatch share this). */
  private resolveRuntimeProvider(
    harnessId: string,
    modelId: string,
  ): {
    adapterId: string;
    effectiveModel: string;
    provider: ResolvedProviderCandidate;
  } {
    const invocation = this.db.resolveModelInvocation(harnessId, modelId);
    const resolved = this.resolveProviderCandidatesForHarness(
      invocation.adapterId,
      modelId,
      invocation.provider,
      this.db.getHarnessPreferredCredentialId(harnessId),
    )[0];
    return {
      adapterId: invocation.adapterId,
      effectiveModel: invocation.effectiveModel,
      provider: resolved ?? invocation.provider,
    };
  }

  /* ==================== COMMANDER RESILIENCE ==================== */

  private loadRuntimeCommanderFailoverConfig(): RuntimeCommanderFailoverConfig {
    return normalizeCommanderFailoverConfig(this.db.getCommanderFailoverConfig());
  }

  private buildCommanderResilienceManager(): CommanderResilienceManager {
    return new CommanderResilienceManager({
      config: this.resilienceConfig,
      handoverCache: this.db.getHandoverCacheStore(),
      onEvent: (event) => this.broadcastCommanderHandoverStatus(event),
      onFailoverStatus: (event) => this.broadcastCommanderFailoverStatus(event),
      createFailoverController: (sessionId) => this.createCommanderFailoverController(sessionId),
    });
  }

  /** Reload persisted failover settings into the live runtime coordinator. */
  reloadCommanderFailoverConfig(): ProtocolCommanderFailoverConfig {
    const config = this.db.getCommanderFailoverConfig();
    this.resilienceConfig = normalizeCommanderFailoverConfig(config);
    this.resilience.updateConfig(this.resilienceConfig);
    this.resilience.resetControllers((sessionId) =>
      this.createCommanderFailoverController(sessionId),
    );
    return config;
  }

  /** Current persisted Commander failover / handover configuration. */
  getCommanderFailoverConfig(): ProtocolCommanderFailoverConfig {
    return this.db.getCommanderFailoverConfig();
  }

  getCommanderCompactSettings(): CommanderContextCompactSettings {
    return {
      defaultLevel:
        parseCommanderCompactLevel(this.db.getSetting(COMMANDER_COMPACT_SETTING_KEY)) ??
        DEFAULT_COMMANDER_COMPACT_LEVEL,
    };
  }

  updateCommanderCompactSettings(
    defaultLevel: CommanderCompactLevel,
  ): CommanderContextCompactSettings {
    const nextLevel = parseCommanderCompactLevel(defaultLevel) ?? DEFAULT_COMMANDER_COMPACT_LEVEL;
    this.db.setSetting(COMMANDER_COMPACT_SETTING_KEY, nextLevel);

    const rows = this.db
      .getRawDb()
      .prepare(
        `SELECT id FROM sessions WHERE role = 'commander' AND (context_compact_level IS NULL OR context_compact_level = '')`,
      )
      .all() as { id: string }[];
    for (const row of rows) {
      const session = this.db.getSession(row.id);
      if (!session) continue;
      const adapterId = this.db.getHarnessAdapterId(session.harnessId);
      const nextContextStats: ContextStats = {
        ...(session.contextStats ?? emptyContextStats()),
        autoCompactThreshold: this.resolveSessionAutoCompactThreshold(session, adapterId),
      };
      this.db.updateSessionContextStats(session.id, nextContextStats);
      const refreshed = this.db.getSession(session.id) ?? session;
      this.broadcast({ type: 'session.updated', session: refreshed });
    }

    return { defaultLevel: nextLevel };
  }

  private resolveKnownModelContextLimit(session: Session): number | null {
    if (session.modelId.endsWith('[1m]')) return ONE_MILLION_CONTEXT_LIMIT;
    try {
      const invocation = this.db.resolveModelInvocation(session.harnessId, session.modelId);
      if (invocation.effectiveModel.endsWith('[1m]')) return ONE_MILLION_CONTEXT_LIMIT;
    } catch {
      // Deleted engines / unresolved models simply fall back to tier thresholds.
    }
    return null;
  }

  private resolveSessionCompactLevel(session: Session): CommanderCompactLevel {
    const projectCommanderLevel = session.goalId
      ? this.db.getCommanderSession(session.projectId)?.contextCompactLevel
      : null;
    return resolveEffectiveCommanderCompactLevel(
      session.contextCompactLevel ?? projectCommanderLevel,
      this.getCommanderCompactSettings().defaultLevel,
    );
  }

  /**
   * Resolve the effective context window limit (tokens) for a Goal Runner session.
   * Follows the same Commander compact level hierarchy (session override ->
   * project foreground Commander override -> global default -> 256K `'large'`;
   * `'standard'`/`'large'`/`'xlarge'` map to 120K/256K/512K), capped by the
   * model's reported context limit when smaller.
   */
  resolveGoalRunnerContextLimit(
    session: Session,
    contextLimit?: number | null,
  ): number {
    const level = this.resolveSessionCompactLevel(session);
    const modelLimit =
      positiveLimit(contextLimit) ??
      positiveLimit(session.contextStats?.contextLimit) ??
      this.resolveKnownModelContextLimit(session);
    if (level === 'max') {
      return modelLimit ?? GOAL_CONTEXT_LIMIT_TOKENS;
    }
    const levelBudget = COMMANDER_COMPACT_THRESHOLDS[level];
    return modelLimit !== null ? Math.min(levelBudget, modelLimit) : levelBudget;
  }

  private resolveSessionAutoCompactThreshold(
    session: Session,
    adapterId: string,
    contextLimit?: number | null,
  ): number | null {
    if (session.role !== 'commander') {
      return autoCompactThresholdFromEnv(adapterId);
    }
    if (session.goalId) {
      const effectiveLimit = this.resolveGoalRunnerContextLimit(session, contextLimit);
      const nativeTarget = Math.max(1, Math.floor(effectiveLimit * GOAL_CONTEXT_NATIVE_COMPACT_PCT));
      const hardCap = Math.max(1, Math.floor(effectiveLimit * GOAL_CONTEXT_HARD_WATERMARK_PCT) - 1);
      return Math.min(nativeTarget, hardCap);
    }
    const level = this.resolveSessionCompactLevel(session);
    return resolveCommanderCompactThreshold({
      level,
      contextLimit:
        positiveLimit(contextLimit) ??
        positiveLimit(session.contextStats?.contextLimit) ??
        this.resolveKnownModelContextLimit(session),
    });
  }

  private recordCommanderToolSideEffect(
    sessionId: string,
    projectId: string,
    rawTool: string,
    rawInput: string,
  ): void {
    const tool = normalizeCommanderSideEffectTool(rawTool);
    if (!tool) return;
    let operatorId: string | null = null;
    let summary: string | null = null;
    try {
      const input = JSON.parse(rawInput) as Record<string, unknown>;
      const pick = (keys: string[]): string | null => {
        for (const key of keys) {
          const value = input?.[key];
          if (typeof value === 'string' && value.trim()) return value.trim();
        }
        return null;
      };
      operatorId = pick(['operatorId', 'operator_id', 'operator', 'id']);
      const summaryText = pick(['title', 'commitMessage', 'summary', 'note', 'prompt']);
      summary = summaryText ? summaryText.slice(0, 160) : null;
    } catch {
      // Non-JSON tool input: still record the side effect by tool name.
    }
    this.resilience.registerSession({ sessionId, projectId });
    this.resilience.recordSideEffect(sessionId, { tool, operatorId, summary });
  }

  private broadcastCommanderHandoverStatus(event: ManagerCommanderHandoverStatusEvent): void {
    const state =
      event.state === 'completed' ? (event.usedFallback ? 'degraded' : 'ready') : event.state;
    const degraded = event.usedFallback === true || state === 'degraded';
    const payload = {
      ...event,
      projectId: event.projectId || '',
      state,
      usedFallback: event.usedFallback ?? false,
      degraded,
    };
    const emit = () => {
      this.broadcast({
        type: 'commander_handover_status',
        ...payload,
        event: payload,
        status: payload,
      } as unknown as WsServerMessage);
    };
    // Defer the terminal success event so the orchestrator can persist the
    // divider and arm the one-shot brief before clients observe `ready`.
    if (event.state === 'completed') {
      setTimeout(emit, 0);
      return;
    }
    emit();
  }

  private broadcastCommanderFailoverStatus(event: ManagerCommanderFailoverStatusEvent): void {
    const payload = { ...event, projectId: event.projectId || '' };
    this.broadcast({
      type: 'commander_failover_status',
      ...payload,
      event: payload,
      status: payload,
    } as unknown as WsServerMessage);
  }

  /** Build an L1/L2 failover controller for a Commander session from live credentials + chain. */
  private createCommanderFailoverController(sessionId: string): CommanderFailoverController | null {
    const session = this.db.getSession(sessionId);
    if (!session || session.role !== 'commander') return null;
    const harnessConfigs = this.db.listHarnesses();
    const byId = new Map(harnessConfigs.map((h) => [h.id, h] as const));

    const buildCandidate = (harnessId: string, preferredModelId?: string | null) => {
      const cfg = byId.get(harnessId);
      const modelId =
        preferredModelId?.trim() ||
        cfg?.models.find((m) => m.enabled)?.id ||
        cfg?.models[0]?.id ||
        session.modelId;
      let credentials: string[] = [];
      try {
        const invocation = this.db.resolveModelInvocation(harnessId, modelId);
        credentials = this.resolveProviderCandidatesForHarness(
          invocation.adapterId,
          modelId,
          invocation.provider,
          cfg?.preferredCredentialId,
        )
          .map((candidate) => candidate.credentialId)
          .filter((id): id is string => Boolean(id));
      } catch {
        credentials = [];
      }
      return {
        harnessId,
        credentials,
        modelId: modelId || null,
        available: cfg ? cfg.enabled : harnessId === session.harnessId,
      };
    };

    const primary = session.harnessId;
    const chain = [buildCandidate(primary, session.modelId)];
    for (const entry of this.resilienceConfig.chain) {
      if (entry.harnessId === primary) continue;
      const cfg = byId.get(entry.harnessId);
      if (!cfg || !cfg.enabled) continue;
      chain.push(buildCandidate(entry.harnessId, entry.modelId));
    }

    return new CommanderFailoverController({
      primaryHarnessId: primary,
      currentCredentialId: chain[0]?.credentials?.[0] ?? null,
      currentModelId: session.modelId,
      harnessChain: chain,
      // L1 credential switch is disabled by default: fail over straight to L2.
      maxL1Attempts: 0,
      maxL2Attempts: 1,
    });
  }

  private resetCommanderController(sessionId: string): void {
    const session = this.db.getSession(sessionId);
    if (!session) return;
    const controller = this.createCommanderFailoverController(sessionId);
    this.resilience.registerSession({
      sessionId,
      projectId: session.projectId,
      controller,
    });
  }

  /**
   * Resolve the fast-model summarizer used to compress a Commander handover
   * brief. Three tiers, first hit wins:
   *
   *   ① Patrol referee model — reuse the cheap referee model already configured
   *      for the Operator patrol (`refereeHarnessId` + `refereeModelId`), so a
   *      single setting drives both patrol refereeing and handover summaries;
   *   ② Explicit `summarizerCredentialId` (+ optional `summarizerModelId`) from
   *      the Commander failover settings (legacy path, kept for compatibility);
   *   ③ Any enabled credential exposing an enabled `tier === 'fast'` model
   *      (falling back to its first enabled model).
   *
   * Returns `undefined` when nothing usable is configured — the handover then
   * degrades to the deterministic objective-fact skeleton.
   */
  private createCommanderSummarizer(): HandoverSummarize | undefined {
    return (
      this.buildRefereeSummarizer() ??
      this.buildConfiguredSummarizer() ??
      this.buildAutoSummarizer()
    );
  }

  /**
   * Tier ①: reuse the patrol referee model as the handover summarizer.
   * Requires `refereeHarnessId` + `refereeModelId`; `refereeEnabled` is not
   * required (the referee model doubles as the cheap tier for summaries).
   */
  private buildRefereeSummarizer(): HandoverSummarize | undefined {
    const settings = this.getPatrolSettings();
    const refereeHarnessId = (settings.refereeHarnessId ?? '').trim();
    const refereeModelId = (settings.refereeModelId ?? '').trim();
    if (!refereeHarnessId || !refereeModelId) return undefined;

    const harness = this.db.listHarnesses().find((h) => h.id === refereeHarnessId);
    if (!harness || !harness.enabled || harness.mode !== 'sdk') return undefined;
    const model = harness.models.find((m) => m.id === refereeModelId && m.enabled);
    if (!model) return undefined;

    const { adapterId, effectiveModel, provider } = this.resolveRuntimeProvider(harness.id, model.id);
    const baseUrl = provider.baseUrl?.trim() ?? '';
    const apiKey = provider.apiKey?.trim() ?? '';
    if (!baseUrl || !apiKey) return undefined;

    // The referee call path only distinguishes Anthropic from OpenAI-compatible.
    const protocol: FastModelProtocol = adapterId === 'claude-code' ? 'anthropic' : 'openai-chat';
    return createFastModelSummarizer({
      protocol,
      baseUrl,
      apiKey,
      model: effectiveModel,
      customHeaders: provider.customHeaders,
    });
  }

  /** Tier ②: the explicitly configured summarizer credential (legacy path). */
  private buildConfiguredSummarizer(): HandoverSummarize | undefined {
    const config = this.db.getCommanderFailoverConfig();
    const credentialId = config.summarizerCredentialId;
    if (!credentialId) return undefined;
    const credential = this.db.getCredentialStore().getCredentialInternal(credentialId);
    if (!credential || !credential.enabled || !credential.apiKey.trim()) return undefined;
    return this.buildSummarizerFromCredential(credential, config.summarizerModelId);
  }

  /** Tier ③: auto-pick the first enabled credential that can serve a fast model. */
  private buildAutoSummarizer(): HandoverSummarize | undefined {
    const credentials = this.db.getCredentialStore().listCredentialsInternal();
    for (const credential of credentials) {
      if (!credential.enabled || !credential.apiKey.trim()) continue;
      const summarizer = this.buildSummarizerFromCredential(credential, undefined);
      if (summarizer) return summarizer;
    }
    return undefined;
  }

  /**
   * Build a summarizer from one unified-credential record: prefer `tier === 'fast'`
   * models (or the explicitly requested model) and require the model and an
   * enabled endpoint to speak the same protocol.
   */
  private buildSummarizerFromCredential(
    credential: Credential,
    preferredModelId: string | null | undefined,
  ): HandoverSummarize | undefined {
    const supported: readonly FastModelProtocol[] = ['anthropic', 'openai-chat', 'openai-responses'];
    const modelId =
      (preferredModelId ?? '').trim() ||
      credential.models.find((m) => m.enabled && m.tier === 'fast')?.id ||
      credential.models.find((m) => m.enabled)?.id ||
      '';
    if (!modelId) return undefined;

    const model = credential.models.find((m) => m.id === modelId && m.enabled !== false);
    const endpointFor = (protocol: FastModelProtocol) =>
      credential.endpoints.find(
        (endpoint) =>
          endpoint.protocol === protocol &&
          endpoint.enabled !== false &&
          endpoint.baseUrl.trim().length > 0,
      );

    let protocol: FastModelProtocol | undefined;
    if (model) {
      for (const candidate of resolveEffectiveModelProtocols(
        model.protocols,
        enabledCredentialEndpointProtocols(credential.endpoints),
      )) {
        if (
          (supported as readonly string[]).includes(candidate) &&
          endpointFor(candidate as FastModelProtocol)
        ) {
          protocol = candidate as FastModelProtocol;
          break;
        }
      }
    }
    // Strict same-protocol: the summarizer must speak a protocol that both the
    // chosen model declares and the credential exposes via an enabled endpoint.
    // Falling back to any enabled endpoint would send a request format the
    // model cannot serve.
    if (!protocol) return undefined;
    const endpoint = endpointFor(protocol);
    if (!endpoint) return undefined;

    return createFastModelSummarizer({
      protocol,
      baseUrl: endpoint.baseUrl.trim(),
      apiKey: credential.apiKey.trim(),
      model: modelId,
      customHeaders: credential.customHeaders,
    });
  }

  /**
   * Generate a handover brief, broadcast status, persist the collapsible divider
   * and (for manual switches) cache the brief for the next Commander turn.
   */
  private async performCommanderHandover(params: {
    sessionId: string;
    projectId?: string;
    reason: 'manual_switch' | 'failover';
    fromHarnessId: string;
    toHarnessId: string;
    injectOnNextTurn: boolean;
  }): Promise<PreparedHandover | null> {
    const session = this.db.getSession(params.sessionId);
    if (!session) return null;
    const project = this.db.getProject(session.projectId);
    if (!project) return null;
    const harnesses = this.db.listHarnesses();
    const fromName = harnesses.find((h) => h.id === params.fromHarnessId)?.name ?? params.fromHarnessId;
    const toName = harnesses.find((h) => h.id === params.toHarnessId)?.name ?? params.toHarnessId;

    const events = this.db.listSessionEvents(session.id);
    const recentMessages: HandoverMessageLike[] = [];
    for (const event of events) {
      if (event.type === 'user_msg' || event.type === 'commander_dispatch') {
        const text = typeof event.payload.text === 'string' ? event.payload.text : '';
        if (text.trim()) recentMessages.push({ role: 'user', text });
      } else if (event.type === 'assistant_msg') {
        const text = typeof event.payload.text === 'string' ? event.payload.text : '';
        if (text.trim()) recentMessages.push({ role: 'assistant', text });
      }
    }
    const latestMessageId = events.length > 0 ? events[events.length - 1].id : null;
    const operators = this.db
      .listProjectSessions(project.id)
      .filter((s) => s.role === 'operator')
      .slice(0, 20)
      .map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        nodeId: s.nodeId,
        modelId: s.modelId,
        branch: s.branch,
        summary: s.summary,
      }));

    try {
      const prepared = await this.resilience.prepareHandover({
        sessionId: session.id,
        projectId: project.id,
        reason: params.reason,
        fromHarnessId: params.fromHarnessId,
        toHarnessId: params.toHarnessId,
        fromHarnessName: fromName,
        toHarnessName: toName,
        facts: {
          projectName: project.name,
          workBranch: session.branch || project.defaultBranch,
          defaultBranch: project.defaultBranch,
          protectedBranch: project.protectMainBranch,
          routingPolicySummary: this.db.getRoutingPolicy().content,
          operators,
          now: new Date().toISOString(),
        },
        recentMessages: recentMessages.slice(-8),
        latestMessageId,
        summarize: this.createCommanderSummarizer(),
      });

      const createdAt = new Date().toISOString();
      const meta: CommanderHandoverTimelineMeta = {
        kind: 'commander_handover',
        fromHarnessId: params.fromHarnessId,
        toHarnessId: params.toHarnessId,
        fromHarnessName: fromName,
        toHarnessName: toName,
        reason: params.reason,
        briefMarkdown: prepared.briefMarkdown,
        degraded: prepared.usedFallback,
        usedFallback: prepared.usedFallback,
        elapsedMs: prepared.durationMs,
        createdAt,
      };
      const dividerText = `已切换 Commander 引擎（${fromName} → ${toName}）· 自动交接${prepared.usedFallback ? '完成（降级）' : '完成'}`;
      const divider = this.db.appendSessionEvent({
        sessionId: session.id,
        type: 'divider',
        payload: {
          kind: 'commander_handover',
          dividerKind: 'commander_handover',
          dividerText,
          fromHarnessName: fromName,
          toHarnessName: toName,
          usedFallback: prepared.usedFallback,
          durationMs: prepared.durationMs,
          createdAt,
        },
        dividerKind: 'commander_handover',
        dividerText,
        commanderHandover: meta,
      });
      this.broadcast({ type: 'session.event', sessionId: session.id, event: divider });

      if (params.injectOnNextTurn) {
        this.pendingHandoverBriefs.set(session.id, prepared.briefMarkdown);
      }
      return prepared;
    } catch (error) {
      if (!(error instanceof CommanderHandoverAbortedError)) {
        console.warn(
          '[orchestrator] Commander handover failed:',
          error instanceof Error ? error.message : String(error),
        );
      }
      return null;
    }
  }

  /** Trigger a non-blocking background handover for a manual engine switch / switch-back. */
  private triggerCommanderHandover(params: {
    sessionId: string;
    projectId?: string;
    reason: 'manual_switch' | 'failover';
    fromHarnessId: string;
    toHarnessId: string;
  }): void {
    if (!this.resilienceConfig.autoHandoverOnSwitch) return;
    void this.performCommanderHandover({
      ...params,
      injectOnNextTurn: true,
    }).catch(() => {});
  }

  private buildCommanderFailoverError(input: {
    code?: string;
    message?: string;
    error?: unknown;
    status?: number;
  }): Error {
    const parts = [input.code, input.message].filter(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    );
    const error = new Error(parts.join(': ') || 'unknown commander turn error');
    const record = error as unknown as Record<string, unknown>;
    record.code = input.code ?? 'UNKNOWN';
    const combined = `${input.code ?? ''} ${input.message ?? ''}`;
    const statusMatch = /(?:^|\D)([45]\d{2})(?:\D|$)/.exec(combined);
    if (typeof input.status === 'number') record.status = input.status;
    else if (statusMatch) record.status = Number(statusMatch[1]);
    if (input.error && typeof input.error === 'object') {
      const source = input.error as Record<string, unknown>;
      if (typeof source.status === 'number') record.status = source.status;
      if (typeof source.statusCode === 'number') record.statusCode = source.statusCode;
      if (typeof source.code === 'string' && !input.code) record.code = source.code;
    }
    return error;
  }

  /** Keep the already-streamed partial text as an interrupted bubble, never overwrite it. */
  private persistInterruptedCommanderPartial(sessionId: string, partial: string): void {
    if (!partial) {
      this.activeTextBuffer.delete(sessionId);
      this.pendingDeltaBatch.delete(sessionId);
      const timer = this.deltaTimers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        this.deltaTimers.delete(sessionId);
      }
      return;
    }
    this.flushDeltaBatch(sessionId);
    this.activeTextBuffer.delete(sessionId);
    const ev = this.db.appendSessionEvent({
      sessionId,
      type: 'assistant_msg',
      payload: { text: partial, interrupted: true },
      interrupted: true,
    });
    this.broadcast({ type: 'session.event', sessionId, event: ev });
  }

  private appendCommanderModelSwitched(sessionId: string, decision: FailoverDecision): void {
    const ev = this.db.appendSessionEvent({
      sessionId,
      type: 'model_switched',
      payload: {
        reason: decision.reason,
        level: decision.level,
        errorKind: decision.errorKind,
        fromHarnessId: decision.fromHarnessId,
        toHarnessId: decision.targetHarnessId,
        fromCredentialId: decision.fromCredentialId,
        toCredentialId: decision.targetCredentialId,
        interrupted: decision.markPreviousAsInterrupted,
      },
    });
    this.broadcast({ type: 'session.event', sessionId, event: ev });
  }

  /**
   * Handle a retryable Commander turn failure: L1 credential switch → L2 harness
   * switch (with auto handover) → circuit-break. Returns true when a retry was
   * dispatched (the caller must not run the normal error path).
   */
  private async tryHandleCommanderFailover(
    sessionId: string,
    input: { code?: string; message?: string; error?: unknown; status?: number },
  ): Promise<boolean> {
    const session = this.db.getSession(sessionId);
    if (!session || session.role !== 'commander') return false;
    if (!this.resilienceConfig.enabled) return false;
    this.resilience.registerSession({ sessionId, projectId: session.projectId });

    // Guardrail: irreversible side effects already landed → never retry blindly.
    if (this.resilience.listSideEffects(sessionId).length > 0) return false;

    const partial = (this.activeTextBuffer.get(sessionId) ?? '').trim();
    const failoverError = this.buildCommanderFailoverError(input);
    const decision: FailoverDecision | null = this.resilience.handleTurnError(sessionId, {
      error: failoverError,
      hasEmittedPartialOutput: partial.length > 0,
      // 运行态硬门控：绝不自动切到备用引擎（L2），老库残留的 `fallbackChain` 不得静默切流。
      allowHarnessSwitch: false,
    });
    if (!decision || decision.action === 'abort') return false;
    // 双保险：即便编排层未来放开上面的开关，跨引擎自动接管也不生效。
    if (decision.action === 'switch_harness') return false;

    this.persistInterruptedCommanderPartial(sessionId, partial);

    if (decision.action === 'switch_credential') {
      this.appendCommanderModelSwitched(sessionId, decision);
      await this.retryCommanderTurn(session, {
        harnessId: decision.targetHarnessId ?? session.harnessId,
        modelId: decision.targetModelId ?? session.modelId,
        credentialId: decision.targetCredentialId,
      });
      return true;
    }

    if (decision.action === 'switch_harness') {
      const targetHarnessId = decision.targetHarnessId;
      if (!targetHarnessId) return false;
      const harnessConfig = this.db.listHarnesses().find((h) => h.id === targetHarnessId);
      const targetModelId =
        decision.targetModelId ||
        harnessConfig?.models.find((m) => m.enabled)?.id ||
        harnessConfig?.models[0]?.id ||
        session.modelId;
      const boundNodeId = this.db.getHarnessNodeId(targetHarnessId);
      const updated =
        this.db.updateSession(sessionId, {
          harnessId: targetHarnessId,
          modelId: targetModelId,
          providerSessionId: null,
          ...(boundNodeId ? { nodeId: boundNodeId } : {}),
        }) ?? session;
      this.clearSessionPromptCache(sessionId);
      this.broadcast({ type: 'session.updated', session: updated });
      this.appendCommanderModelSwitched(sessionId, decision);

      let briefPrefix: string | null = null;
      if (this.resilienceConfig.autoHandoverOnSwitch) {
        const prepared = await this.performCommanderHandover({
          sessionId,
          projectId: session.projectId,
          reason: 'failover',
          fromHarnessId: decision.fromHarnessId || session.harnessId,
          toHarnessId: targetHarnessId,
          injectOnNextTurn: false,
        });
        briefPrefix = prepared?.briefMarkdown ?? null;
      }
      await this.retryCommanderTurn(updated, {
        harnessId: targetHarnessId,
        modelId: targetModelId,
        credentialId: decision.targetCredentialId,
        briefPrefix,
      });
      return true;
    }

    return false;
  }

  private async retryCommanderTurn(
    session: Session,
    opts: {
      harnessId: string;
      modelId: string;
      credentialId?: string | null;
      briefPrefix?: string | null;
    },
  ): Promise<void> {
    const sessionId = session.id;
    const ctx = this.activeCommanderTurns.get(sessionId);
    if (!ctx) return;
    const project = this.db.getProject(session.projectId);
    if (!project) return;

    const modelId = opts.modelId || session.modelId;
    const invocation = this.db.resolveModelInvocation(opts.harnessId, modelId);
    const candidates = this.resolveProviderCandidatesForHarness(
      invocation.adapterId,
      modelId,
      invocation.provider,
      this.db.getHarnessPreferredCredentialId(opts.harnessId),
    );
    let provider = candidates[0] ?? invocation.provider;
    if (opts.credentialId) {
      const matched = candidates.find((candidate) => candidate.credentialId === opts.credentialId);
      if (matched) provider = matched;
    }

    const boundNodeId = this.db.getHarnessNodeId(opts.harnessId);
    const effectiveNodeId = boundNodeId || this.localNodeId;
    const updated =
      this.db.updateSession(sessionId, {
        status: 'running',
        harnessId: opts.harnessId,
        modelId,
        providerSessionId: null,
        nodeId: effectiveNodeId,
      }) ?? session;
    const resolvedThreshold =
      updated.role === 'commander'
        ? this.resolveSessionAutoCompactThreshold(updated, invocation.adapterId)
        : null;
    const turnProvider: ResolvedProviderCandidate =
      updated.role === 'commander' && resolvedThreshold !== null
        ? { ...provider, autoCompactTokens: resolvedThreshold }
        : provider;
    this.broadcast({ type: 'session.updated', session: updated });

    const oldTimer = this.deltaTimers.get(sessionId);
    if (oldTimer) {
      clearTimeout(oldTimer);
      this.deltaTimers.delete(sessionId);
    }
    this.pendingDeltaBatch.delete(sessionId);
    this.activeTextBuffer.set(sessionId, '');
    this.activeTurnCount.set(sessionId, 1);
    this.manualCancelPending.delete(sessionId);

    const nodeConn = this.db.getNodeConnection(effectiveNodeId);
    let cwd =
      updated.worktreePath && fs.existsSync(updated.worktreePath)
        ? updated.worktreePath
        : project.repoPath;
    if (nodeConn?.kind !== 'remote') {
      if (updated.worktreePath && !fs.existsSync(updated.worktreePath)) {
        cwd = project.repoPath;
        this.db.updateSession(sessionId, { worktreePath: cwd });
      }
    }
    const { systemAppend, deltaText, mcpServers } = this.resolveSessionPromptAndDelta(project, updated);
    const basePrompt = opts.briefPrefix ? `${opts.briefPrefix}\n\n${ctx.prompt}` : ctx.prompt;
    const prompt = deltaText ? `${basePrompt}\n\n${deltaText}` : basePrompt;
    this.activeCommanderTurns.set(sessionId, {
      ...ctx,
      harnessId: opts.harnessId,
      modelId,
      credentialId: provider.credentialId ?? null,
      prompt,
    });

    try {
      if (nodeConn?.kind === 'remote') {
        const targetNode = this.db.getNode(effectiveNodeId);
        let remoteCwd = updated.worktreePath || '';
        if (targetNode?.isLocalWsl === true) {
          assertNodeMountedForProject(targetNode, project.id);
          remoteCwd = getWslContainerProjectMountPath(project.id);
        }
        const remoteControl = await this.resolveCommanderRemoteControl(effectiveNodeId, mcpServers);
        this.remoteNodes.sendRunTurn(effectiveNodeId, {
          harnessId: invocation.adapterId,
          sessionId,
          providerSessionId: null,
          model: invocation.effectiveModel,
          cwd: remoteCwd,
          permissionLevel: updated.permissionLevel,
          reasoningEffort: updated.reasoningEffort,
          provider: turnProvider,
          systemAppend,
          mcpServers: remoteControl.mcpServers,
          controlUrl: remoteControl.controlUrl,
          prompt,
          attachments: ctx.attachments,
        });
      } else {
        const dispatchProvider = this.issueLocalProxyProvider(sessionId, turnProvider) ?? turnProvider;
        this.harnessManager.runTurn({
          harnessId: invocation.adapterId,
          sessionId,
          providerSessionId: null,
          model: invocation.effectiveModel,
          cwd,
          permissionLevel: updated.permissionLevel,
          reasoningEffort: updated.reasoningEffort,
          provider: dispatchProvider,
          systemAppend,
          mcpServers,
          prompt,
          attachments: ctx.attachments,
        });
      }
    } catch (err) {
      this.revokeSessionProxyToken(sessionId);
      const message = err instanceof Error ? err.message : String(err);
      const handled = await this.tryHandleCommanderFailover(sessionId, {
        code: 'TURN_START_ERROR',
        message,
        error: err,
      });
      if (!handled) {
        await this.handleHarnessEvent(invocation.adapterId, {
          type: 'error',
          sessionId,
          code: 'TURN_START_ERROR',
          message,
        });
      }
    }
  }

  /** Current failover / sticky status for a Commander session (never throws). */
  getCommanderFailoverStatus(sessionId: string): ProtocolCommanderFailoverStatusEvent {
    const base = this.resilience.getStickyStatus(sessionId);
    const session = this.db.getSession(sessionId);
    if (!session) return { ...base, projectId: base.projectId || '' };
    const controller = this.resilience.getController(sessionId);
    return {
      ...base,
      projectId: base.projectId || session.projectId,
      primaryHarnessId: base.primaryHarnessId ?? controller?.primary ?? session.harnessId,
      activeHarnessId: base.activeHarnessId ?? controller?.activeHarness ?? session.harnessId,
    };
  }

  /** Explicitly switch a sticky Commander session back to its primary engine. */
  async switchBackCommanderPrimary(sessionId: string): Promise<{
    ok: boolean;
    status?: number;
    error?: string;
    session?: Session;
    failoverStatus?: ProtocolCommanderFailoverStatusEvent;
  }> {
    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: '会话不存在' };
    if (session.role !== 'commander') {
      return { ok: false, status: 400, error: '仅 Commander 会话支持故障转移回切' };
    }
    const controller = this.resilience.getController(sessionId);
    const stickyStatus = this.resilience.getStickyStatus(sessionId);
    if (!controller || !stickyStatus.stickyActive) {
      return { ok: false, status: 409, error: '当前会话未处于黏性故障转移状态，无需回切' };
    }
    const fromHarnessId = controller.activeHarness || session.harnessId;
    const primaryHarnessId = controller.primary || session.harnessId;
    this.resilience.clearSticky(sessionId);

    const harnessConfig = this.db.listHarnesses().find((h) => h.id === primaryHarnessId);
    const project = this.db.getProject(session.projectId);
    const targetModelId =
      harnessConfig?.models.find((m) => m.enabled)?.id ||
      harnessConfig?.models[0]?.id ||
      project?.commanderModelId ||
      session.modelId;
    const boundNodeId = this.db.getHarnessNodeId(primaryHarnessId);
    const updated =
      this.db.updateSession(sessionId, {
        harnessId: primaryHarnessId,
        modelId: targetModelId,
        providerSessionId: null,
        ...(boundNodeId ? { nodeId: boundNodeId } : {}),
      }) ?? session;
    this.clearSessionPromptCache(sessionId);
    this.broadcast({ type: 'session.updated', session: updated });
    this.resetCommanderController(sessionId);

    if (fromHarnessId !== primaryHarnessId) {
      this.pendingHandoverBriefs.delete(sessionId);
      this.triggerCommanderHandover({
        sessionId,
        projectId: session.projectId,
        reason: 'manual_switch',
        fromHarnessId,
        toHarnessId: primaryHarnessId,
      });
    }
    return {
      ok: true,
      session: updated,
      failoverStatus: this.getCommanderFailoverStatus(sessionId),
    };
  }

  async probeHarness(
    harnessId: string,
    override?: { mode?: 'sdk' | 'cli'; cliPath?: string; baseUrl?: string; apiKey?: string; customHeaders?: string },
  ) {
    const adapterId = this.db.getHarnessAdapterId(harnessId);
    const savedRaw = this.db.resolveProviderConfig(harnessId);
    const saved =
      this.resolveProviderCandidatesForHarness(
        adapterId,
        undefined,
        savedRaw,
        this.db.getHarnessPreferredCredentialId(harnessId),
      )[0] ?? savedRaw;
    const merged = {
      // Single-mode engines never run the retired path, even if a stale
      // override/db row still says otherwise: pi is always `sdk`,
      // antigravity is always `cli`.
      mode:
        adapterId === 'pi'
          ? 'sdk'
          : CLI_ONLY_ADAPTERS.has(adapterId)
            ? 'cli'
            : (override?.mode ?? savedRaw.mode),
      cliPath: override?.cliPath !== undefined ? override.cliPath : saved.cliPath,
      baseUrl: override?.baseUrl !== undefined ? override.baseUrl : saved.baseUrl,
      apiKey: override?.apiKey?.trim() || saved.apiKey,
      customHeaders: override?.customHeaders !== undefined ? override.customHeaders : saved.customHeaders,
      ...(saved.fixAnthropicUsage ? { fixAnthropicUsage: true } : {}),
    };
    const boundNodeId = this.db.getHarnessNodeId(harnessId);
    const nodeConn = boundNodeId ? this.db.getNodeConnection(boundNodeId) : null;
    if (nodeConn?.kind === 'remote' && nodeConn.endpoint) {
      return probeRemoteHarness(nodeConn.endpoint, nodeConn.authToken, adapterId, merged);
    }
    return this.harnessManager.probe(adapterId, merged);
  }

  async refreshHarnessModels(harnessId: string): Promise<HarnessConfig[]> {
    const adapterId = this.db.getHarnessAdapterId(harnessId);
    const savedRaw = this.db.resolveProviderConfig(harnessId);
    const provider =
      this.resolveProviderCandidatesForHarness(
        adapterId,
        undefined,
        savedRaw,
        this.db.getHarnessPreferredCredentialId(harnessId),
      )[0] ?? savedRaw;
    const result = await this.harnessManager.probe(adapterId, provider);
    this.db.recordNodeHarnessProbe({
      nodeId: this.localNodeId,
      harnessId: adapterId,
      version: result.version ?? '0.1.0',
      models: [],
    });
    const harnesses = this.db.listHarnesses();
    this.broadcast({ type: 'harnesses.updated', harnesses });
    this.broadcast({ type: 'nodes.updated', nodes: this.db.listNodes() });
    return harnesses;
  }

  async testModel(
    harnessId: string,
    modelId: string,
    override?: { requestModel?: string; context1m?: boolean },
  ): Promise<{ ok: boolean; model: string; reply?: string; error?: string; durationMs: number }> {
    const { adapterId, effectiveModel: resolvedModel, provider } = this.resolveRuntimeProvider(harnessId, modelId);

    let effectiveModel = override?.requestModel?.trim() || resolvedModel;
    if (override?.context1m !== undefined) {
      if (adapterId === 'claude-code' && override.context1m && !effectiveModel.endsWith('[1m]')) {
        effectiveModel = `${effectiveModel}[1m]`;
      } else if (!override.context1m && effectiveModel.endsWith('[1m]')) {
        effectiveModel = effectiveModel.slice(0, -4);
      }
    }

    const boundNodeId = this.db.getHarnessNodeId(harnessId);
    const nodeConn = boundNodeId ? this.db.getNodeConnection(boundNodeId) : null;
    const isRemote = nodeConn?.kind === 'remote';

    const testSessionId = `test_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const startedAt = Date.now();

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pendingModelTests.get(testSessionId);
        if (!entry) return;
        this.pendingModelTests.delete(testSessionId);
        this.revokeSessionProxyToken(testSessionId);
        if (isRemote && boundNodeId) {
          this.remoteNodes.sendCancel(boundNodeId, adapterId, testSessionId);
        } else {
          this.harnessManager.cancelSession(adapterId, testSessionId);
        }
        resolve({
          ok: false,
          model: effectiveModel,
          error: '测试超时（150秒无响应）',
          durationMs: Date.now() - startedAt,
        });
      }, 150_000);

      this.pendingModelTests.set(testSessionId, {
        startedAt,
        model: effectiveModel,
        text: '',
        resolve,
        timer,
      });

      try {
        if (isRemote && boundNodeId) {
          this.remoteNodes.sendRunTurn(boundNodeId, {
            harnessId: adapterId,
            sessionId: testSessionId,
            providerSessionId: null,
            model: effectiveModel,
            cwd: '',
            permissionLevel: 'read-only',
            provider,
            prompt: '你好 你是谁 请你以最短的方式回复',
          });
        } else {
          const dispatchProvider = this.issueLocalProxyProvider(testSessionId, provider) ?? provider;
          this.harnessManager.runTurn({
            harnessId: adapterId,
            sessionId: testSessionId,
            providerSessionId: null,
            model: effectiveModel,
            cwd: process.cwd(),
            permissionLevel: 'read-only',
            provider: dispatchProvider,
            prompt: '你好 你是谁 请你以最短的方式回复',
          });
        }
      } catch (err) {
        this.revokeSessionProxyToken(testSessionId);
        clearTimeout(timer);
        this.pendingModelTests.delete(testSessionId);
        resolve({
          ok: false,
          model: effectiveModel,
          error: err instanceof Error ? err.message : String(err),
          durationMs: Date.now() - startedAt,
        });
      }
    });
  }

  /* ==================== MESSAGING & STREAMING ==================== */

  getActiveStreamBuffer(sessionId: string): string {
    return this.activeTextBuffer.get(sessionId) ?? '';
  }

  getSessionStreamingText(sessionId: string): string {
    return this.activeTextBuffer.get(sessionId) ?? '';
  }

  private resolveCommanderBridgeLaunch(): { command: string; args: string[] } {
    const builtSameDir = path.join(__dirname, 'mcp-bridge.js');
    const builtDistDir = path.resolve(__dirname, '../dist/mcp-bridge.js');
    const srcBridge = path.join(__dirname, 'mcp-bridge.ts');
    const builtPath = fs.existsSync(builtSameDir)
      ? builtSameDir
      : fs.existsSync(builtDistDir)
        ? builtDistDir
        : null;
    if (builtPath) {
      return {
        command: process.execPath,
        args: [builtPath],
      };
    }
    return {
      command: process.execPath,
      args: ['--import', 'tsx', srcBridge],
    };
  }

  private async resolveCommanderRemoteControl(
    nodeId: string,
    mcpServers: Record<string, McpServerConfig> | undefined,
  ): Promise<{ controlUrl?: string; mcpServers: Record<string, McpServerConfig> | undefined }> {
    if (!this.resolveRemoteControlUrl) return { mcpServers };
    try {
      const resolved = (await this.resolveRemoteControlUrl(nodeId))?.trim() || '';
      if (!resolved) return { mcpServers };
      return {
        controlUrl: resolved,
        mcpServers: rewriteMcpServersForControlUrl(mcpServers, resolved),
      };
    } catch {
      return { mcpServers };
    }
  }

  private buildCommanderMcpServers(
    projectId: string,
    commanderId: string,
    goalId?: string | null,
  ): Record<string, McpServerConfig> {
    const env: Record<string, string> = {
      SUPER_AGENT_API_URL: this.apiBaseUrl,
      SUPER_AGENT_PROJECT_ID: projectId,
      SUPER_AGENT_COMMANDER_ID: commanderId,
    };
    if (this.runtimeServerFile) {
      env.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
    }
    // The global-chat Commander gets a token-cheap, exclusive tool set instead of
    // the project-level git orchestration tools.
    if (goalId) {
      env.SUPER_AGENT_MCP_ROLE = 'goal_runner';
      env.SUPER_AGENT_GOAL_ID = goalId;
    } else if (projectId === GLOBAL_PROJECT_ID) {
      env.SUPER_AGENT_MCP_ROLE = 'global';
    } else {
      env.SUPER_AGENT_MCP_ROLE = 'commander';
    }

    const launch = this.resolveCommanderBridgeLaunch();
    return {
      super_agent: {
        command: launch.command,
        args: launch.args,
        env,
      },
    };
  }

  /**
   * Build the raw MCP server map for a session's first turn (sorted deterministically).
   * - Commander keeps the `super_agent` control-plane server.
   * - `browser` is attached based on initial availability/active state and frozen for the session.
   * - `skills` is always attached when the bridge script exists so skills going 0 <-> N
   *   never alters the tool schema prefix mid-session.
   */
  private buildFreshSessionMcpServers(session: Session): Record<string, McpServerConfig> {
    const servers: Record<string, McpServerConfig> = {};

    if (session.role === 'commander') {
      Object.assign(
        servers,
        this.buildCommanderMcpServers(session.projectId, session.id, session.goalId ?? null),
      );
    }

    if (
      this.browserService &&
      (this.browserService.isActive(session.projectId) || this.browserService.isAvailable())
    ) {
      const bridgePath = this.resolveBrowserBridgePath();
      if (bridgePath) {
        const env: Record<string, string> = {
          SUPER_AGENT_API_URL: this.apiBaseUrl,
          SUPER_AGENT_PROJECT_ID: session.projectId,
        };
        if (this.runtimeServerFile) {
          env.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
        }
        servers.browser = {
          command: process.execPath,
          args: [bridgePath],
          env,
        };
      }
    }

    const skillBridgePath = this.resolveSkillBridgePath();
    if (skillBridgePath) {
      const env: Record<string, string> = {
        SUPER_AGENT_API_URL: this.apiBaseUrl,
        SUPER_AGENT_PROJECT_ID: session.projectId,
        SUPER_AGENT_SKILL_ROLE: session.role,
      };
      if (this.runtimeServerFile) {
        env.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
      }
      servers.skills = {
        command: process.execPath,
        args: [skillBridgePath],
        env,
      };
    }

    return canonicalizeMcpServers(servers);
  }

  /**
   * Refresh live transport endpoints (`SUPER_AGENT_API_URL`, `SUPER_AGENT_RUNTIME_FILE`,
   * node binary and bridge script paths) for built-in MCP servers while preserving
   * the frozen server set, deterministic key order, and session-context env vars so
   * LLM KV Cache is never invalidated across restarts or port drifts.
   */
  private refreshRuntimeMcpServers(
    frozen: Record<string, McpServerConfig>,
  ): Record<string, McpServerConfig> {
    const refreshed: Record<string, McpServerConfig> = {};
    for (const [key, server] of Object.entries(frozen)) {
      if (!server || typeof server !== 'object') continue;
      const baseEnv: Record<string, string> = { ...(server.env ?? {}) };
      if (key === 'super_agent') {
        const launch = this.resolveCommanderBridgeLaunch();
        baseEnv.SUPER_AGENT_API_URL = this.apiBaseUrl;
        if (this.runtimeServerFile) {
          baseEnv.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
        }
        refreshed[key] = {
          ...server,
          command: launch.command,
          args: launch.args,
          env: baseEnv,
        };
        continue;
      }
      if (key === 'browser') {
        const bridgePath = this.resolveBrowserBridgePath();
        baseEnv.SUPER_AGENT_API_URL = this.apiBaseUrl;
        if (this.runtimeServerFile) {
          baseEnv.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
        }
        refreshed[key] = {
          ...server,
          command: process.execPath,
          args: bridgePath ? [bridgePath] : server.args,
          env: baseEnv,
        };
        continue;
      }
      if (key === 'skills') {
        const skillBridgePath = this.resolveSkillBridgePath();
        baseEnv.SUPER_AGENT_API_URL = this.apiBaseUrl;
        if (this.runtimeServerFile) {
          baseEnv.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
        }
        refreshed[key] = {
          ...server,
          command: process.execPath,
          args: skillBridgePath ? [skillBridgePath] : server.args,
          env: baseEnv,
        };
        continue;
      }
      if (server.env && 'SUPER_AGENT_API_URL' in server.env) {
        baseEnv.SUPER_AGENT_API_URL = this.apiBaseUrl;
        if (this.runtimeServerFile) {
          baseEnv.SUPER_AGENT_RUNTIME_FILE = this.runtimeServerFile;
        }
        refreshed[key] = {
          ...server,
          env: baseEnv,
        };
        continue;
      }
      refreshed[key] = server;
    }
    return canonicalizeMcpServers(refreshed);
  }

  /**
   * Return the frozen, deterministically ordered MCP servers for a session so
   * tool schemas stay byte-stable across turns 1..N (surviving server restarts),
   * while refreshing live runtime transport endpoints (port / node / bridge path).
   */
  private buildSessionMcpServers(session: Session): Record<string, McpServerConfig> | undefined {
    const cached = this.loadFrozenPromptCache(session.id);
    if (cached) {
      return cached.meta.mcpKeys.length > 0
        ? this.refreshRuntimeMcpServers(cached.meta.mcpServers)
        : undefined;
    }
    const project = this.db.getProject(session.projectId);
    if (project) {
      const { entry } = this.ensureFrozenSessionPrompt(project, session);
      return entry.meta.mcpKeys.length > 0
        ? this.refreshRuntimeMcpServers(entry.meta.mcpServers)
        : undefined;
    }
    const fresh = this.buildFreshSessionMcpServers(session);
    return Object.keys(fresh).length > 0 ? fresh : undefined;
  }

  /** Locate the compiled `browser-mcp-bridge.js` shipped in `@super-agent/node-runtime`. */
  private resolveBrowserBridgePath(): string | null {
    return resolveNodeRuntimeBridge('browser-mcp-bridge.js');
  }

  /**
   * Locate the compiled `skill-mcp-bridge.js` in `@super-agent/node-runtime`.
   * Returns null when missing so the caller skips mounting `servers.skills`
   * instead of spawning a non-existent script.
   */
  private resolveSkillBridgePath(): string | null {
    return resolveNodeRuntimeBridge('skill-mcp-bridge.js');
  }

  getRoutingPolicy() {
    return this.db.getRoutingPolicy();
  }

  updateRoutingPolicy(input: { content: string; updatedBy?: RoutingPolicySource; reason?: string }) {
    const result = applyRoutingPolicyUpdate(this.db.getRoutingPolicy(), input);
    if (result.changed) {
      this.db.saveRoutingPolicy(result.policy);
      this.broadcast({ type: 'settings.routingPolicy.updated', policy: result.policy });
    }
    return result;
  }

  private buildCommanderSystemPrompt(project: Project, skillsPrompt?: string): string {
    const customAppend = this.db.getSetting('commander_custom_prompt');
    return composeCommanderSystemAppend({
      project,
      skillsPrompt,
      customAppend,
      routingPolicy: this.db.getRoutingPolicy().content,
      composer: this.promptComposer,
    });
  }

  private collectDynamicPromptFragments(
    project: Project,
    session: Session,
  ): DynamicPromptFragments {
    let roleKind: FrozenPromptRoleKind;
    let goalPlanMd = '';
    if (session.role === 'commander' && session.goalId) {
      const goal = this.goalStore?.getGoalDetail(session.goalId) ?? null;
      if (goal) {
        roleKind = 'goal_runner';
        const goalsDir = path.join(path.dirname(this.uploadsDir), 'goals');
        const planFile = new GoalFileStore(goalsDir).readPlanFile(goal.projectId, goal.id);
        goalPlanMd = planFile?.markdown?.trim() ?? '';
      } else {
        roleKind = 'commander';
      }
    } else if (project.id === GLOBAL_PROJECT_ID && session.role === 'commander') {
      roleKind = 'pelican';
    } else if (session.role === 'commander') {
      roleKind = 'commander';
    } else {
      roleKind = 'operator';
    }

    const routingPolicy =
      roleKind === 'operator' ? '' : this.db.getRoutingPolicy().content.trim();
    const customPrompt = (
      roleKind === 'pelican'
        ? (this.db.getSetting('pelican_custom_prompt') ?? '')
        : roleKind === 'operator'
          ? (this.db.getSetting('operator_custom_prompt') ?? '')
          : (this.db.getSetting('commander_custom_prompt') ?? '')
    ).trim();
    const activeSkills = this.db.listActiveSkillsForSession(project.id, session.role);
    const skillsPrompt = formatPlatformSkillsPrompt(activeSkills, {
      skillsDir: this.db.getSkillsDir() ?? undefined,
    });
    const memorySnapshot =
      roleKind === 'commander' || roleKind === 'goal_runner'
        ? project.memorySnapshot.trim()
        : '';
    const projectContext =
      roleKind === 'commander' || roleKind === 'goal_runner'
        ? formatProjectWorkspaceContextLines(project).join('\n')
        : '';

    const hashes: FrozenPromptHashes = {
      customPromptHash: hashPromptFragment(customPrompt),
      skillsHash: hashPromptFragment(skillsPrompt),
      ...(roleKind !== 'operator'
        ? { routingPolicyHash: hashPromptFragment(routingPolicy) }
        : {}),
      ...(roleKind === 'goal_runner'
        ? { goalPlanHash: hashPromptFragment(goalPlanMd) }
        : {}),
      ...(roleKind === 'commander' || roleKind === 'goal_runner'
        ? {
            memorySnapshotHash: hashPromptFragment(memorySnapshot),
            projectContextHash: hashPromptFragment(projectContext),
          }
        : {}),
    };

    return {
      roleKind,
      routingPolicy,
      customPrompt,
      skillsPrompt,
      goalPlanMd,
      memorySnapshot,
      projectContext,
      hashes,
    };
  }

  private buildFreshSessionSystemAppend(
    project: Project,
    session: Session,
    fragments: DynamicPromptFragments,
  ): string {
    if (fragments.roleKind === 'goal_runner' && session.goalId) {
      const goal = this.goalStore?.getGoalDetail(session.goalId) ?? null;
      if (goal) {
        return composeGoalRunnerSystemAppend({
          goal,
          project,
          skillsPrompt: fragments.skillsPrompt,
          routingPolicy: fragments.routingPolicy,
          customAppend: fragments.customPrompt,
          planMd: fragments.goalPlanMd || undefined,
          composer: this.promptComposer,
        });
      }
      return this.buildCommanderSystemPrompt(project, fragments.skillsPrompt);
    }
    if (fragments.roleKind === 'pelican') {
      return composeGlobalChatSystemAppend({
        workspaceDir: project.repoPath,
        skillsPrompt: fragments.skillsPrompt,
        customAppend: fragments.customPrompt,
        routingPolicy: fragments.routingPolicy,
      });
    }
    if (fragments.roleKind === 'commander') {
      return composeCommanderSystemAppend({
        project,
        skillsPrompt: fragments.skillsPrompt,
        customAppend: fragments.customPrompt,
        routingPolicy: fragments.routingPolicy,
        composer: this.promptComposer,
      });
    }
    return this.buildOperatorSystemPrompt(project, session, fragments.skillsPrompt);
  }

  private loadFrozenPromptCache(sessionId: string): FrozenPromptCacheEntry | null {
    const inMemory = this.sessionPromptCache.get(sessionId);
    if (inMemory) return inMemory;
    const persisted = this.db.getSessionPromptSnapshot(sessionId);
    if (!persisted || persisted.frozenSystemAppend === null) return null;
    const meta = parseFrozenPromptMeta(persisted.frozenPromptMetaJson) ?? {
      v: 1,
      roleKind: 'commander',
      mcpKeys: [],
      mcpServers: {},
      hashes: {},
    };
    const entry: FrozenPromptCacheEntry = {
      systemAppend: persisted.frozenSystemAppend,
      meta,
    };
    this.sessionPromptCache.set(sessionId, entry);
    return entry;
  }

  private ensureFrozenSessionPrompt(
    project: Project,
    session: Session,
  ): {
    entry: FrozenPromptCacheEntry;
    isFresh: boolean;
    fragments: DynamicPromptFragments;
  } {
    const fragments = this.collectDynamicPromptFragments(project, session);
    const existing = this.loadFrozenPromptCache(session.id);
    if (existing) {
      return { entry: existing, isFresh: false, fragments };
    }
    const systemAppend = this.buildFreshSessionSystemAppend(project, session, fragments);
    const mcpServers = this.buildFreshSessionMcpServers(session);
    const meta: FrozenPromptMeta = {
      v: 1,
      roleKind: fragments.roleKind,
      mcpKeys: Object.keys(mcpServers),
      mcpServers,
      hashes: { ...fragments.hashes },
    };
    const entry: FrozenPromptCacheEntry = { systemAppend, meta };
    this.sessionPromptCache.set(session.id, entry);
    this.db.setSessionPromptSnapshot(session.id, {
      frozenSystemAppend: systemAppend,
      frozenPromptMetaJson: JSON.stringify(meta),
    });
    return { entry, isFresh: true, fragments };
  }

  private clearSessionPromptCache(sessionId: string): void {
    this.sessionPromptCache.delete(sessionId);
    this.db.clearSessionPromptSnapshot(sessionId);
  }

  /**
   * Resolve the session's byte-stable frozen `systemAppend`, frozen deterministic
   * `mcpServers`, and an optional lightweight `<session_context_delta>` block to
   * append once to the user message tail when dynamic fragments change mid-session.
   */
  private resolveSessionPromptAndDelta(
    project: Project,
    session: Session,
  ): {
    systemAppend: string;
    deltaText: string;
    mcpServers: Record<string, McpServerConfig> | undefined;
  } {
    const { entry, isFresh, fragments } = this.ensureFrozenSessionPrompt(project, session);
    const mcpServers =
      entry.meta.mcpKeys.length > 0
        ? this.refreshRuntimeMcpServers(entry.meta.mcpServers)
        : undefined;
    if (isFresh) {
      return { systemAppend: entry.systemAppend, deltaText: '', mcpServers };
    }

    const prev = entry.meta.hashes;
    const next = fragments.hashes;
    const sections: string[] = [];
    let backfilled = false;

    const checkHash = (key: keyof FrozenPromptHashes, buildSection: () => string): void => {
      const nextVal = next[key];
      if (nextVal === undefined) return;
      const prevVal = prev[key];
      if (prevVal === undefined) {
        backfilled = true;
        return;
      }
      if (nextVal !== prevVal) {
        sections.push(buildSection());
      }
    };

    checkHash(
      'projectContextHash',
      () => `### 当前项目上下文已更新\n${fragments.projectContext}`,
    );
    checkHash(
      'routingPolicyHash',
      () => `### 模型与 Harness 调度策略已更新\n${fragments.routingPolicy || '（已清空）'}`,
    );
    checkHash(
      'customPromptHash',
      () => `### 自定义指令已更新\n${fragments.customPrompt || '（已清空）'}`,
    );
    checkHash(
      'skillsHash',
      () => `### 平台 Skills 清单已更新\n${fragments.skillsPrompt || '（当前无可用平台技能）'}`,
    );
    checkHash(
      'goalPlanHash',
      () =>
        `### Goal plan.md 已更新\n方案已发生外部或工具变更（当前长度 ${fragments.goalPlanMd.length} 字符，指纹 ${next.goalPlanHash}）。请按需调用 \`goal_get_state({ includePlan: true })\` 查看最新完整方案；如涉及阶段/验收标准变更请以最新方案为准。`,
    );
    checkHash(
      'memorySnapshotHash',
      () => `### 项目近期记忆快照已更新\n${fragments.memorySnapshot || '（已清空）'}`,
    );

    if (sections.length === 0) {
      if (backfilled) {
        entry.meta.hashes = { ...prev, ...next };
        this.sessionPromptCache.set(session.id, entry);
        this.db.setSessionPromptSnapshot(session.id, {
          frozenSystemAppend: entry.systemAppend,
          frozenPromptMetaJson: JSON.stringify(entry.meta),
        });
      }
      return { systemAppend: entry.systemAppend, deltaText: '', mcpServers };
    }

    entry.meta.hashes = { ...prev, ...next };
    this.sessionPromptCache.set(session.id, entry);
    // Only update the meta JSON; never rewrite `frozen_system_append`.
    this.db.setSessionPromptSnapshot(session.id, {
      frozenSystemAppend: entry.systemAppend,
      frozenPromptMetaJson: JSON.stringify(entry.meta),
    });

    const deltaText = [
      '<session_context_delta>',
      '以下上下文配置在会话中途发生变化（系统前缀已冻结以保持 KV Cache 稳定，仅在此增量同步一次）：',
      ...sections,
      '</session_context_delta>',
    ].join('\n\n');

    return { systemAppend: entry.systemAppend, deltaText, mcpServers };
  }

  /** Select and freeze the system-append for a session (KV cache safe across turns 1..N). */
  private buildSessionSystemAppend(project: Project, session: Session): string {
    return this.ensureFrozenSessionPrompt(project, session).entry.systemAppend;
  }

  private buildOperatorSystemPrompt(
    project: Project,
    session: Session,
    skillsPrompt?: string,
  ): string {
    const customAppend = this.db.getSetting('operator_custom_prompt');
    const goal = session.goalId ? (this.goalStore?.getGoalDetail(session.goalId) ?? undefined) : undefined;
    const nodeOs = session.nodeId ? this.db.getNode(session.nodeId)?.specs.os : undefined;
    const writeAccess = resolveEffectiveWriteAccess({ permissionLevel: session.permissionLevel });
    const repoRelPath = session.repoId
      ? project.repos?.find((repo) => repo.repoId === session.repoId)?.relPath
      : undefined;
    const isGlobal = project.id === GLOBAL_PROJECT_ID || project.isGlobal;
    return composeOperatorSystemAppend({
      branch: session.branch,
      skillsPrompt,
      customAppend,
      composer: this.promptComposer,
      ...(goal ? { goal } : {}),
      ...(nodeOs ? { nodeOs } : {}),
      ...(isGlobal ? {} : { workspaceType: project.workspaceType }),
      ...(repoRelPath ? { repoRelPath } : {}),
      writeAccess,
    });
  }

  /* ==================== GOAL MODE SEAMS ==================== */

  /**
   * Dynamic-state header for a non-running Goal (draft / paused / waiting_human /
   * ready_to_merge / failed / merged / aborted). Direct chat keeps the Goal status
   * untouched and tells the Runner not to cross any human / merge gate on its own.
   */
  private buildDirectChatGoalHeader(goal: GoalDetail): string {
    return [
      buildGoalDynamicStateHeader(goal),
      `- 当前状态：${goal.status} · 用户直接对话模式（保持当前状态，请直接回应用户或按指令协助，切勿擅自越过暂停/人工门禁/合并门禁）`,
    ].join('\n');
  }

  /** True when a Goal Runner session can still accept a direct-chat turn. */
  private isUsableRunnerSession(
    runner: Session | null,
    goalId: string,
  ): runner is Session {
    if (!runner) return false;
    if (runner.role !== 'commander' || runner.goalId !== goalId) return false;
    return runner.status !== 'failed' && runner.status !== 'merged' && runner.status !== 'done';
  }

  /** Create a fresh background Goal Runner session on the local control-plane node and wake it. */
  async createAndRunGoalRunnerSession(
    goalId: string,
    prompt?: string,
    options?: {
      attachments?: ImageAttachment[];
      files?: FileAttachment[];
      mode?: 'queue' | 'interrupt';
      source?: QueuedMessageSource;
      skipDynamicHeader?: boolean;
      /** Non-running Goals (draft / paused / waiting_human / terminal) allow direct chat. */
      allowNonRunning?: boolean;
    },
  ): Promise<Session> {
    if (!this.goalStore) throw new Error('GoalStore 未注入，无法创建 Goal Runner');
    const goal = this.goalStore.getGoalDetail(goalId);
    if (!goal) throw new Error(`Goal not found: ${goalId}`);
    const project = this.db.getProject(goal.projectId);
    if (!project) throw new Error(`Project not found: ${goal.projectId}`);

    const defaults = this.db.getCommanderDefaults();
    const harnesses = this.db.listHarnesses(project.id);
    let harnessId = goal.runnerHarnessId || project.commanderHarnessId || defaults.harnessId;
    let modelId = goal.runnerModelId || project.commanderModelId || defaults.modelId;
    if (!harnessId || !harnesses.some((h) => h.id === harnessId)) {
      const fallback = harnesses.find((h) => h.enabled) ?? harnesses[0];
      if (fallback) {
        harnessId = fallback.id;
        if (!modelId) {
          modelId = fallback.models.find((m) => m.enabled)?.id ?? fallback.models[0]?.id ?? '';
        }
      }
    }
    const foreground = this.db.getCommanderSession(project.id);
    const permissionLevel = defaults.permissionLevel ?? foreground?.permissionLevel ?? 'workspace-auto';

    // A draft Goal or a terminal Goal whose worktree was already cleaned up has
    // no usable integration worktree: fall back to the project repo root so
    // direct chat still has a valid cwd instead of failing.
    const integrationPath = goal.integrationWorktreePath?.trim();
    const workspacePath =
      integrationPath && fs.existsSync(integrationPath) ? integrationPath : project.repoPath;
    const session = this.db.createSession({
      projectId: project.id,
      goalId,
      role: 'commander',
      parentSessionId: null,
      title: `Goal Runner · ${goal.title}`.slice(0, 120),
      nodeId: this.localNodeId,
      harnessId: harnessId || 'claude-code',
      modelId: modelId || '',
      branch: goal.integrationBranch || project.defaultBranch,
      baseBranch: goal.baseBranch,
      worktreePath: workspacePath,
      permissionLevel,
      status: 'idle',
    });

    this.goalStore.updateGoal(goalId, {
      runnerSessionId: session.id,
      runnerHarnessId: session.harnessId,
      runnerModelId: session.modelId,
    });
    this.broadcast({ type: 'session.updated', session });
    const refreshedGoal = this.goalStore.getGoalDetail(goalId) ?? goal;
    this.broadcast({ type: 'goal.updated', projectId: project.id, goal: refreshedGoal });

    const header =
      refreshedGoal.status !== 'running'
        ? this.buildDirectChatGoalHeader(refreshedGoal)
        : buildGoalDynamicStateHeader(refreshedGoal);
    const body = prompt?.trim() ? prompt.trim() : 'Goal 已启动，请按契约开始推进。';
    const text = options?.skipDynamicHeader ? body : header + '\n\n' + body;
    await this.sendUserMessage(session.id, text, options?.attachments, {
      source: options?.source ?? 'commander',
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.files ? { files: options.files } : {}),
    });
    return this.db.getSession(session.id) ?? session;
  }

  /** Wake the current Goal Runner (creating one when missing) with the dynamic state header. */
  async sendGoalRunnerWakeup(
    goalId: string,
    message?: string,
    options?: {
      attachments?: ImageAttachment[];
      files?: FileAttachment[];
      mode?: 'queue' | 'interrupt';
      source?: QueuedMessageSource;
      skipDynamicHeader?: boolean;
      /**
       * Direct-chat mode for non-running Goals: keep the Goal status untouched
       * (no resume, no patrol push) and only deliver the user's turn to the Runner.
       */
      allowNonRunning?: boolean;
    },
  ): Promise<Session> {
    if (!this.goalStore) throw new Error('GoalStore 未注入，无法唤醒 Goal Runner');
    const goal = this.goalStore.getGoalDetail(goalId);
    if (!goal) throw new Error(`Goal not found: ${goalId}`);
    const runner = goal.runnerSessionId ? this.db.getSession(goal.runnerSessionId) : null;
    const directChat = goal.status !== 'running';
    if (!this.isUsableRunnerSession(runner, goalId)) {
      return this.createAndRunGoalRunnerSession(goalId, message, options);
    }
    if (directChat && options?.allowNonRunning !== true) {
      throw new Error(`Goal 当前状态为 ${goal.status}，无法唤醒 Goal Runner`);
    }

    let header: string;
    if (directChat) {
      header = this.buildDirectChatGoalHeader(goal);
    } else {
      const stats = runner.contextStats;
      const contextTokens = stats?.contextTokens ?? 0;
      const contextLimit = this.resolveGoalRunnerContextLimit(runner, stats?.contextLimit);
      const utilization = contextLimit > 0 ? contextTokens / contextLimit : 0;
      const softEntry = this.goalSoftWatermark.get(goalId);
      const overSoft = utilization >= GOAL_CONTEXT_SOFT_WATERMARK_PCT;
      const softWatermark = overSoft || Boolean(softEntry);
      const contextUsagePct = overSoft ? Math.round(utilization * 100) : softEntry?.pct;
      header =
        contextUsagePct !== undefined
          ? buildGoalDynamicStateHeader(goal, { contextUsagePct, softWatermark })
          : buildGoalDynamicStateHeader(goal, { softWatermark });
    }
    const body = message?.trim() ? message.trim() : '继续推进当前 Goal。';
    const text = options?.skipDynamicHeader ? body : header + '\n\n' + body;
    await this.sendUserMessage(runner.id, text, options?.attachments, {
      source: options?.source ?? 'commander',
      ...(options?.mode ? { mode: options.mode } : {}),
      ...(options?.files ? { files: options.files } : {}),
    });
    return this.db.getSession(runner.id) ?? runner;
  }

  /** Guardrail / budget / hard-watermark check for dispatching an Operator under a Goal. */
  checkGoalDispatchGuardrails(goalId: string): GoalGuardrailCheckResult {
    if (!this.goalStore) return { ok: true };
    const goal = this.goalStore.getGoalDetail(goalId);
    if (!goal) {
      return { ok: false, code: 'goal_not_found', error: `Goal not found: ${goalId}` };
    }
    if (goal.status !== 'running') {
      return {
        ok: false,
        code: 'not_running',
        error: `Goal 当前状态为 ${goal.status}，仅 running 状态允许派单`,
        goal,
      };
    }

    const activeOperators = this.db
      .listProjectSessions(goal.projectId)
      .filter(
        (s) =>
          s.goalId === goalId &&
          s.role === 'operator' &&
          (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval'),
      ).length;
    if (activeOperators >= goal.guardrails.maxConcurrentOperators) {
      return {
        ok: false,
        code: 'concurrency_limit',
        error: `已达到 Goal 最大并发 Operator 上限（${activeOperators}/${goal.guardrails.maxConcurrentOperators}）`,
        goal,
        activeOperators,
      };
    }

    const dispatchCount = goal.usageSummary.dispatchCount;
    if (dispatchCount >= goal.guardrails.maxDispatches) {
      return {
        ok: false,
        code: 'dispatch_limit',
        error: `已达到 Goal 最大派单数上限（${dispatchCount}/${goal.guardrails.maxDispatches}）`,
        goal,
        dispatchCount,
      };
    }

    // Duration guardrail counts ACTIVE time only: paused / waiting_human /
    // hibernating periods (overnight, human approval, control-plane restart)
    // never burn the budget. `extend_duration` raises the ceiling instead.
    const elapsedMinutes = computeGoalActiveElapsedMs(goal, Date.now()) / 60_000;
    if (elapsedMinutes > goal.guardrails.maxDurationMinutes) {
      return {
        ok: false,
        code: 'duration_limit',
        error: `已超过 Goal 最大执行时长（${goal.guardrails.maxDurationMinutes} 分钟）`,
        goal,
      };
    }

    const maxCost = goal.guardrails.maxCostUsd;
    if (
      maxCost !== null &&
      maxCost !== undefined &&
      goal.usageSummary.totalCostUsd !== null &&
      goal.usageSummary.totalCostUsd >= maxCost
    ) {
      return {
        ok: false,
        code: 'budget_limit',
        error: `已达到 Goal 成本预算上限（$${goal.usageSummary.totalCostUsd} / $${maxCost}）`,
        goal,
      };
    }

    const failures = this.goalFailureCounts.get(goalId) ?? 0;
    if (failures >= goal.guardrails.consecutiveFailureLimit) {
      return {
        ok: false,
        code: 'consecutive_failures',
        error: `Goal Operator 连续失败达到上限（${failures}/${goal.guardrails.consecutiveFailureLimit}）`,
        goal,
      };
    }

    const runner = goal.runnerSessionId ? this.db.getSession(goal.runnerSessionId) : null;
    const contextTokens = runner?.contextStats?.contextTokens ?? 0;
    const contextLimit = runner
      ? this.resolveGoalRunnerContextLimit(runner, runner.contextStats?.contextLimit)
      : GOAL_CONTEXT_LIMIT_TOKENS;
    const utilization = contextLimit > 0 ? contextTokens / contextLimit : 0;
    if (utilization >= GOAL_CONTEXT_HARD_WATERMARK_PCT) {
      return {
        ok: false,
        code: 'context_watermark',
        error: `Goal Runner 上下文已达硬兜底水位（${contextTokens} / ${contextLimit} tokens · ${Math.round(utilization * 100)}%）`,
        goal,
        contextTokens,
        utilization,
      };
    }

    return {
      ok: true,
      goal,
      activeOperators,
      dispatchCount,
      contextTokens,
      utilization,
    };
  }

  /** Called from `turn_completed` for Goal Runner sessions to evaluate context watermarks. */
  private handleGoalRunnerContext(
    goalId: string,
    sessionId: string,
    projectId: string,
    stats: ContextStats,
    tacticalNotes: string,
  ): void {
    // Context rotation only applies to an actively running Goal. A direct-chat
    // turn on a paused / waiting_human / ready_to_merge / draft Goal must never
    // drive the patrol / rotation machinery.
    const goal = this.goalStore?.getGoalDetail(goalId);
    if (goal) {
      if (goal.status !== 'running') return;
      if (goal.runnerSessionId !== sessionId) return;
    }
    const contextTokens = stats.contextTokens ?? 0;
    const runner = this.db.getSession(sessionId);
    const contextLimit = runner
      ? this.resolveGoalRunnerContextLimit(runner, stats.contextLimit)
      : positiveLimit(stats.contextLimit) ?? GOAL_CONTEXT_LIMIT_TOKENS;
    const utilization = contextLimit > 0 ? contextTokens / contextLimit : 0;
    if (utilization >= GOAL_CONTEXT_HARD_WATERMARK_PCT) {
      this.goalSoftWatermark.delete(goalId);
      this.emitGoalRotationNeeded({
        goalId,
        sessionId,
        projectId,
        contextTokens,
        utilization,
        reason: 'context_92pct',
        tacticalNotes,
      });
      return;
    }
    if (utilization >= GOAL_CONTEXT_SOFT_WATERMARK_PCT) {
      this.goalSoftWatermark.set(goalId, { pct: Math.round(utilization * 100) });
    } else {
      this.goalSoftWatermark.delete(goalId);
    }
  }

  /** Track consecutive Goal Operator failures and fire the circuit breaker at the limit. */
  private recordGoalOperatorFailure(goalId: string, projectId: string, summary: string): void {
    if (!this.goalStore) return;
    const goal = this.goalStore.getGoalDetail(goalId);
    if (!goal) return;
    const next = (this.goalFailureCounts.get(goalId) ?? 0) + 1;
    this.goalFailureCounts.set(goalId, next);
    const limit = goal.guardrails.consecutiveFailureLimit;
    if (next >= limit) {
      this.goalFailureCounts.delete(goalId);
      this.emitGoalCircuitBreaker({
        goalId,
        projectId: projectId || goal.projectId,
        reason: 'consecutive_failures',
        summary: `连续 ${next} 次 Operator 失败（上限 ${limit}）：${summary.slice(0, 160)}`,
      });
    }
  }

  /**
   * Clear the consecutive-failure counter of a Goal (used when the Commander
   * extends the duration guardrail and wakes the Goal back up).
   */
  resetGoalFailureCount(goalId: string): void {
    this.goalFailureCounts.delete(goalId);
  }

  private resolveAttachmentFiles(attachments?: ImageAttachment[]): ImageAttachment[] | undefined {
    if (!attachments || attachments.length === 0) return undefined;
    const uploadsRoot = path.resolve(this.uploadsDir);
    const resolved: ImageAttachment[] = [];
    for (const att of attachments) {
      let filePath = att.filePath;
      if (!filePath) {
        // Support both the new date-bucketed URL (YYYY-MM/YYYY-MM-DD/xxx.png)
        // and the legacy flat filename (xxx.png).
        let relative: string | undefined;
        if (att.url.startsWith('/api/uploads/')) {
          relative = att.url.slice('/api/uploads/'.length);
        } else if (att.name) {
          relative = att.name;
        }
        if (relative) {
          relative = relative.replace(/\\/g, '/').replace(/^\/+/, '');
          try {
            relative = decodeURIComponent(relative);
          } catch {
            // keep raw relative path when it is not valid percent-encoding
          }
          const candidate = path.resolve(uploadsRoot, relative);
          if (
            (candidate === uploadsRoot || candidate.startsWith(uploadsRoot + path.sep)) &&
            fs.existsSync(candidate) &&
            fs.statSync(candidate).isFile()
          ) {
            filePath = candidate;
          }
        }
      }
      resolved.push({
        id: att.id,
        name: att.name,
        mimeType: att.mimeType,
        url: att.url,
        filePath,
      });
    }
    return resolved;
  }

  /**
   * Normalize incoming generic file attachments. Only the on-disk absolute path
   * is trusted (validated against the uploads root when it is inferable), and
   * nothing is ever inlined into the prompt besides name/size/path.
   */
  private resolveFileAttachments(files?: FileAttachment[]): FileAttachment[] | undefined {
    if (!files || files.length === 0) return undefined;
    const filesRoot = path.resolve(this.uploadsDir, 'files');
    const resolved: FileAttachment[] = [];
    for (const file of files) {
      let absPath = (file.path ?? '').trim();
      if (!absPath && file.projectScope && file.storedName) {
        const candidate = path.resolve(filesRoot, file.projectScope, file.storedName);
        if (candidate.startsWith(filesRoot + path.sep)) absPath = candidate;
      }
      if (!absPath) continue;
      absPath = path.resolve(absPath);
      let size = Number.isFinite(file.size) ? file.size : 0;
      try {
        const stat = fs.statSync(absPath);
        if (stat.isFile()) size = stat.size;
      } catch {
        // missing on disk: keep the declared metadata so the model still sees it
      }
      resolved.push({
        id: file.id || `file_${resolved.length}`,
        name: file.name || path.basename(absPath),
        mimeType: file.mimeType || 'application/octet-stream',
        size,
        path: absPath,
        ...(file.storedName ? { storedName: file.storedName } : {}),
        ...(file.projectScope ? { projectScope: file.projectScope } : {}),
        ...(file.url ? { url: file.url } : {}),
      });
    }
    return resolved.length > 0 ? resolved : undefined;
  }

  /**
   * Prompt prefix that hands every engine (SDK + CLI alike) the local absolute
   * paths so files can simply be read/analyzed without any protocol change.
   */
  private buildFileAttachmentNote(files?: FileAttachment[]): string {
    if (!files || files.length === 0) return '';
    const lines = files.map((f) => `- ${f.name} (${formatBytes(f.size)}) -> ${f.path}`);
    return `[用户附带了 ${files.length} 个本地文件，请按需读取分析：\n${lines.join('\n')}\n]`;
  }

  /* ==================== SESSION MESSAGE QUEUE ==================== */

  /** Snapshot of a session's pending message queue (FIFO). */
  getSessionQueue(sessionId: string): QueuedMessageItem[] {
    return [...(this.sessionQueues.get(sessionId) ?? [])];
  }

  private broadcastQueue(sessionId: string): QueuedMessageItem[] {
    const queue = this.getSessionQueue(sessionId);
    this.broadcast({ type: 'session.queue', sessionId, queue });
    return queue;
  }

  private enqueueQueuedMessage(
    sessionId: string,
    text: string,
    attachments?: ImageAttachment[],
    pelicanCallback?: PelicanCallbackMeta,
    files?: FileAttachment[],
    replyChannel?: ReplyChannel,
    source: QueuedMessageSource = 'user',
  ): QueuedMessageItem {
    const item: QueuedMessageItem = {
      id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      sessionId,
      text,
      ...(attachments && attachments.length > 0
        ? {
            attachments: attachments.map((a) => ({
              id: a.id,
              name: a.name,
              mimeType: a.mimeType,
              url: a.url,
              path: a.filePath,
            })),
          }
        : {}),
      ...(files && files.length > 0 ? { files } : {}),
      // Source-routed: each queue item carries its own inbound channel context so
      // interleaved local/Feishu asks are answered on their own channel.
      ...(replyChannel ? { replyChannel } : {}),
      source: source ?? 'user',
      createdAt: new Date().toISOString(),
    };
    const list = this.sessionQueues.get(sessionId) ?? [];
    list.push(item);
    this.sessionQueues.set(sessionId, list);
    if (pelicanCallback) this.queuedPelicanCallbacks.set(item.id, pelicanCallback);
    return item;
  }

  private queuedItemAttachments(item: QueuedMessageItem): ImageAttachment[] | undefined {
    if (!item.attachments || item.attachments.length === 0) return undefined;
    return item.attachments.map((a, i) => ({
      id: a.id ?? `att_${i}`,
      name: a.name ?? '',
      mimeType: a.mimeType ?? 'application/octet-stream',
      url: a.url ?? '',
      filePath: a.path,
    }));
  }

  private queuedItemFiles(item: QueuedMessageItem): FileAttachment[] | undefined {
    if (!item.files || item.files.length === 0) return undefined;
    return item.files.map((f) => ({ ...f }));
  }

  /** Abort a session's in-flight turn without changing its status or queue. */
  private abortRunningTurn(session: Session): void {
    const adapterId = this.db.getHarnessAdapterId(session.harnessId);
    const effectiveNodeId = this.db.getHarnessNodeId(session.harnessId) || session.nodeId;
    const nodeConn = this.db.getNodeConnection(effectiveNodeId);
    if (nodeConn?.kind === 'remote') {
      this.remoteNodes.sendCancel(effectiveNodeId, adapterId, session.id);
    } else {
      this.harnessManager.cancelSession(adapterId, session.id);
    }
  }

  private decrementActiveTurn(sessionId: string): number {
    const next = Math.max(0, (this.activeTurnCount.get(sessionId) ?? 0) - 1);
    if (next === 0) this.activeTurnCount.delete(sessionId);
    else this.activeTurnCount.set(sessionId, next);
    return next;
  }

  /**
   * Auto-consume the head of a session's queue after a turn naturally ends.
   * Skipped while another turn is already in flight.
   */
  private maybeAutoConsumeQueue(sessionId: string): void {
    if ((this.activeTurnCount.get(sessionId) ?? 0) > 0) return;
    const queue = this.sessionQueues.get(sessionId);
    if (!queue || queue.length === 0) return;
    const item = queue.shift()!;
    if (queue.length === 0) this.sessionQueues.delete(sessionId);
    const pelicanCallback = this.queuedPelicanCallbacks.get(item.id);
    this.queuedPelicanCallbacks.delete(item.id);
    this.broadcastQueue(sessionId);
    void this.emitQueuedMessageStarted({
      sessionId,
      item,
      queueItemId: item.id,
      reason: 'dequeue',
    });
    void this.runQueuedMessage(sessionId, item, pelicanCallback);
  }

  private async runQueuedMessage(
    sessionId: string,
    item: QueuedMessageItem,
    pelicanCallback?: PelicanCallbackMeta,
  ): Promise<void> {
    const session = this.db.getSession(sessionId);
    if (!session) return;
    try {
      await this.executeUserTurn(
        session,
        item.text,
        item.source ?? 'user',
        this.queuedItemAttachments(item),
        pelicanCallback,
        this.queuedItemFiles(item),
        item.replyChannel,
      );
    } catch (err) {
      console.error('[orchestrator] Failed to run queued message:', err);
    }
  }

  /** Remove a queued message (does not execute it). */
  removeQueuedMessage(sessionId: string, itemId: string): QueuedMessageItem[] {
    const queue = this.sessionQueues.get(sessionId);
    if (queue) {
      const idx = queue.findIndex((q) => q.id === itemId);
      if (idx >= 0) {
        const [removed] = queue.splice(idx, 1);
        this.queuedPelicanCallbacks.delete(removed.id);
        if (queue.length === 0) this.sessionQueues.delete(sessionId);
        this.broadcastQueue(sessionId);
      }
    }
    return this.getSessionQueue(sessionId);
  }

  /**
   * Remove queued messages that did not originate from the user (e.g. a
   * Commander send_to_operator follow-up or a system/patrol injection) after a
   * failure or circuit-break, while keeping user-typed items for explicit
   * steer/cancel. Broadcasts the updated queue when anything changed.
   */
  private purgeNonUserQueuedMessages(sessionId: string): QueuedMessageItem[] {
    const queue = this.sessionQueues.get(sessionId);
    if (!queue || queue.length === 0) return this.getSessionQueue(sessionId);
    const kept = queue.filter((item) => !item.source || item.source === 'user');
    if (kept.length === queue.length) return this.getSessionQueue(sessionId);
    for (const item of queue) {
      if (item.source && item.source !== 'user') this.queuedPelicanCallbacks.delete(item.id);
    }
    if (kept.length === 0) this.sessionQueues.delete(sessionId);
    else this.sessionQueues.set(sessionId, kept);
    return this.broadcastQueue(sessionId);
  }

  /**
   * Pull a specific queued message and execute it immediately, aborting the
   * current turn if needed while keeping the remaining queue intact.
   */
  async steerQueuedMessage(
    sessionId: string,
    itemId: string,
  ): Promise<{ ok: boolean; session?: Session; queue: QueuedMessageItem[] }> {
    const queue = this.sessionQueues.get(sessionId);
    const idx = queue ? queue.findIndex((q) => q.id === itemId) : -1;
    if (!queue || idx < 0) {
      return { ok: false, queue: this.getSessionQueue(sessionId) };
    }
    const [item] = queue.splice(idx, 1);
    if (queue.length === 0) this.sessionQueues.delete(sessionId);
    else this.sessionQueues.set(sessionId, queue);
    const pelicanCallback = this.queuedPelicanCallbacks.get(item.id);
    this.queuedPelicanCallbacks.delete(item.id);
    this.broadcastQueue(sessionId);

    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, queue: this.getSessionQueue(sessionId) };
    void this.emitQueuedMessageStarted({
      sessionId,
      item,
      queueItemId: item.id,
      reason: 'interrupt',
    });
    if (session.status === 'running') {
      this.pendingInterruptCancels.set(sessionId, (this.pendingInterruptCancels.get(sessionId) ?? 0) + 1);
      this.abortRunningTurn(session);
    }
    const updated = await this.executeUserTurn(
      session,
      item.text,
      item.source ?? 'user',
      this.queuedItemAttachments(item),
      pelicanCallback,
      this.queuedItemFiles(item),
      item.replyChannel,
    );
    return { ok: true, session: updated, queue: this.getSessionQueue(sessionId) };
  }

  /**
   * Send a user (or commander) message to a session.
   *
   * - Idle session: run immediately.
   * - Running session + mode 'queue' (default): enqueue and return `{ queued: true }`.
   * - Running session + mode 'interrupt': abort the current turn, keep the rest of
   *   the queue, and run this message right away.
   * - Compacting session: reject with a 409-mapped `SessionBusyError`.
   */
  async sendUserMessage(
    sessionId: string,
    text: string,
    attachments?: ImageAttachment[],
    options: {
      mode?: 'queue' | 'interrupt';
      source?: QueuedMessageSource;
      pelicanCallback?: PelicanCallbackMeta;
      /**
       * Source-routed reply channel bound to this exact message (interleaving
       * safe): the turn's reply is delivered only to this channel. Omit for
       * local (desktop/web) asks — they must never reach IM channels.
       */
      replyChannel?: ReplyChannel;
      /** Locally stored generic files (see uploads-store) to hand over to the engine. */
      files?: FileAttachment[];
    } = {},
  ): Promise<SendUserMessageResult> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (this.compactingSessions.has(sessionId)) {
      throw new SessionBusyError('会话正在压缩中，请稍候');
    }
    const source = options.source ?? 'user';
    const mode = options.mode ?? 'queue';

    const files = this.resolveFileAttachments(options.files);

    // 常驻专家（pinned Operator）唤醒前的 best-effort 分支同步（非破坏性）。
    if (session.role === 'operator' && session.pinned) {
      const wakeNote = this.maybeSyncPinnedOperatorWorktree(session);
      if (wakeNote) text = `${wakeNote}\n\n${text}`;
    }

    if (session.status !== 'running') {
      const updated = await this.executeUserTurn(
        session,
        text,
        source,
        attachments,
        options.pelicanCallback,
        files,
        options.replyChannel,
      );
      return { queued: false, session: updated, queue: this.getSessionQueue(sessionId) };
    }

    if (mode !== 'interrupt') {
      const item = this.enqueueQueuedMessage(
        sessionId,
        text,
        attachments,
        options.pelicanCallback,
        files,
        options.replyChannel,
        source,
      );
      const queue = this.broadcastQueue(sessionId);
      const position = queue.findIndex((q) => q.id === item.id) + 1;
      return {
        queued: true,
        item,
        queue,
        queueItemId: item.id,
        position: position > 0 ? position : queue.length,
      };
    }

    // Interrupt: preserve the queue, abort the active turn, run this message now.
    this.pendingInterruptCancels.set(sessionId, (this.pendingInterruptCancels.get(sessionId) ?? 0) + 1);
    this.abortRunningTurn(session);
    const updated = await this.executeUserTurn(
      session,
      text,
      source,
      attachments,
      options.pelicanCallback,
      files,
      options.replyChannel,
    );
    return {
      queued: false,
      interrupted: true,
      session: updated,
      queue: this.getSessionQueue(sessionId),
    };
  }

  private async executeUserTurn(
    session: Session,
    rawPrompt: string,
    source: QueuedMessageSource,
    attachments?: ImageAttachment[],
    pelicanCallback?: PelicanCallbackMeta,
    files?: FileAttachment[],
    replyChannel?: ReplyChannel,
  ): Promise<Session> {
    // Generic files are surfaced to every engine as an absolute-path note, so no
    // per-engine multimodal plumbing is needed (and large binaries stay on disk).
    const fileNote = this.buildFileAttachmentNote(files);
    const prompt = fileNote
      ? rawPrompt.trim()
        ? `${fileNote}\n\n${rawPrompt}`
        : fileNote
      : rawPrompt;
    const sessionId = session.id;
    let project = this.db.getProject(session.projectId);
    if (!project) throw new Error(`Project not found: ${session.projectId}`);
    // Bind tracking metadata when a delegated dispatch starts; re-dispatching on
    // the same Commander resets it (new delegation). Follow-up Commander rounds
    // without callback metadata (e.g. Operator completion wakeups) keep the
    // existing tracker so the final completion receipt still reaches Pelican.
    if (pelicanCallback) {
      const now = this.nowMs();
      this.activePelicanCallbackBySession.set(sessionId, {
        ...pelicanCallback,
        initialPushed: false,
        pushCount: 0,
        createdAt: now,
        lastActivityAt: now,
      });
    }
    // Bind the source-routed reply channel for this exact turn the same way, so
    // interleaved local/Feishu asks can never inherit each other's channel.
    if (replyChannel) this.activeReplyChannelBySession.set(sessionId, replyChannel);
    else this.activeReplyChannelBySession.delete(sessionId);
    this.manualCancelPending.delete(sessionId);
    this.activeTurnCount.set(sessionId, 1);

    // No engine cards at all: fail fast with an actionable message instead of
    // falling through to a keyless SDK call (which surfaced a misleading
    // `[CONFIG_REQUIRED]` on brand-new machines).
    const engineCards = this.db.listHarnesses();
    if (engineCards.length === 0) {
      const errEv = this.db.appendSessionEvent({
        sessionId,
        type: 'error',
        payload: {
          code: 'CONFIG_REQUIRED',
          message: '尚未配置任何引擎。请前往「设置 → 引擎配置」新增并绑定引擎后再发送。',
        },
      });
      this.broadcast({ type: 'session.event', sessionId, event: errEv });
      const failed = this.db.updateSession(sessionId, {
        status: 'failed',
        summary: '未配置引擎，请前往「设置 → 引擎配置」添加',
      })!;
      this.broadcast({ type: 'session.updated', session: failed });
      this.broadcastProjectsUpdated();
      this.decrementActiveTurn(sessionId);
      return failed;
    }

    // Self-heal stale/phantom engine bindings so old DBs / existing projects
    // recover instantly when the user hits 「发送」 or 「新对话」.
    const healed = this.healCommanderHarnessBinding(project, session);
    project = healed.project;
    session = healed.session ?? session;
    if (healed.projectChanged) this.broadcastProjectsUpdated();
    if (healed.sessionChanged) this.broadcast({ type: 'session.updated', session });

    // The session is bound to an engine that no longer exists / was disabled /
    // was retired and there is no valid route to rebind to: fail loudly with a
    // timeline error event instead of letting the chat stream hang silently.
    if (healed.routeUnavailable) {
      const message = `当前会话绑定的引擎（${session.harnessId}）不存在、已停用或已退役，且没有可用的引擎可自动重绑。请前往「设置 → 引擎配置」启用或新增引擎后重试。`;
      const errEv = this.db.appendSessionEvent({
        sessionId,
        type: 'error',
        payload: { code: 'ENGINE_UNAVAILABLE', message },
      });
      this.broadcast({ type: 'session.event', sessionId, event: errEv });
      const failed = this.db.updateSession(sessionId, {
        status: 'failed',
        summary: '引擎不可用，请前往「设置 → 引擎配置」启用或新增引擎',
      })!;
      this.broadcast({ type: 'session.updated', session: failed });
      this.broadcastProjectsUpdated();
      this.decrementActiveTurn(sessionId);
      return failed;
    }

    const isCommander = session.role === 'commander';
    const isGoalRunner = session.role === 'commander' && Boolean(session.goalId);
    if (isCommander && !isGoalRunner) {
      const preCheckNodeId = this.db.getHarnessNodeId(session.harnessId) || this.localNodeId;
      try {
        assertNodeMountedForProject(this.db.getNode(preCheckNodeId), session.projectId);
      } catch (err) {
        this.decrementActiveTurn(sessionId);
        throw err;
      }
    }
    let effectivePrompt = prompt;
    if (isCommander) {
      const pendingBrief = this.pendingHandoverBriefs.get(sessionId);
      if (pendingBrief) {
        this.pendingHandoverBriefs.delete(sessionId);
        effectivePrompt = `${pendingBrief}\n\n${prompt}`;
      }
      this.resilience.registerSession({ sessionId, projectId: session.projectId });
      this.resilience.beginTurn(sessionId);
      this.activeCommanderTurns.delete(sessionId);
    }

    const resolvedAttachments = this.resolveAttachmentFiles(attachments);
    const publicAttachments = resolvedAttachments?.map(({ id, name, mimeType, url }) => ({
      id,
      name,
      mimeType,
      url,
    }));

    // Persist incoming message event
    const ev = this.db.appendSessionEvent({
      sessionId,
      type: source === 'commander' ? 'commander_dispatch' : 'user_msg',
      payload: {
        // rawPrompt keeps the timeline clean; `files` is injected into the engine prompt only.
        text: rawPrompt,
        source,
        ...(publicAttachments && publicAttachments.length > 0 ? { attachments: publicAttachments } : {}),
        ...(files && files.length > 0 ? { files } : {}),
      },
    });
    this.broadcast({ type: 'session.event', sessionId, event: ev });

    const titlePatch =
      session.title === '新对话' || session.title === MANUAL_OPERATOR_DEFAULT_TITLE
        ? (() => {
            const derived = deriveConversationTitle(rawPrompt);
            return derived ? { title: derived } : {};
          })()
        : {};
    const updated = this.db.updateSession(sessionId, { status: 'running', ...titlePatch })!;
    // A fresh Operator turn means the previous completion is no longer "read":
    // its next completion receipt must be delivered again.
    if (session.role === 'operator') this.consumedOperatorCompletions.delete(sessionId);
    this.broadcast({ type: 'session.updated', session: updated });
    this.broadcastProjectsUpdated();
    const oldTimer = this.deltaTimers.get(sessionId);
    if (oldTimer) {
      clearTimeout(oldTimer);
      this.deltaTimers.delete(sessionId);
    }
    this.pendingDeltaBatch.delete(sessionId);
    this.activeTextBuffer.set(sessionId, '');

    const isOperatorTurn = session.role === 'operator';
    let activeProject = project;
    // A fresh turn clears any stale watchdog-timeout marker for this session.
    this.watchdogTimedOutSessions.delete(sessionId);
    // Arm the idle watchdog + patrol tracker for every Operator turn (dispatch,
    // follow-up, rework). Both are disarmed on terminal events, errors, manual
    // stop and deletion. A fresh turn also drops any stale warning/red light.
    if (isOperatorTurn) {
      this.watchdog.arm(sessionId);
      this.patrolTracker.start(sessionId, { readOnly: session.permissionLevel === 'read-only' });
      this.clearOperatorWarning(sessionId);
    }
    const { adapterId, effectiveModel, provider } = this.resolveRuntimeProvider(session.harnessId, session.modelId);
    const resolvedThreshold = isCommander
      ? this.resolveSessionAutoCompactThreshold(session, adapterId)
      : null;
    const turnProvider: ResolvedProviderCandidate =
      isCommander && resolvedThreshold !== null
        ? { ...provider, autoCompactTokens: resolvedThreshold }
        : provider;

    // Respect engine card's bound node (e.g. when Commander or Operator uses a remote-bound engine card).
    // The background Goal Runner always runs on the local control-plane node.
    const boundNodeId = this.db.getHarnessNodeId(session.harnessId);
    const effectiveNodeId = isGoalRunner
      ? this.localNodeId
      : boundNodeId || (isCommander ? this.localNodeId : session.nodeId);
    let activeProviderSessionId = session.providerSessionId;
    let effectiveWorktreePath = session.worktreePath;

    if (effectiveNodeId !== session.nodeId) {
      activeProviderSessionId = null;
      const switchedConn = this.db.getNodeConnection(effectiveNodeId);
      effectiveWorktreePath = isGoalRunner
        ? (session.worktreePath ?? project.repoPath)
        : switchedConn?.kind === 'remote'
          ? ''
          : project.repoPath;
      const syncedSession = this.db.updateSession(sessionId, {
        nodeId: effectiveNodeId,
        providerSessionId: null,
        worktreePath: effectiveWorktreePath,
      })!;
      this.broadcast({ type: 'session.updated', session: syncedSession });
    }

    // Native memory lost (`providerSessionId` missing after a crash before the
    // handle was persisted, a node switch, or an adapter that never reports
    // one): replay the DB timeline so the engine does not restart from scratch.
    if (!activeProviderSessionId) {
      const history = this.collectRecoverableSessionHistory(sessionId, ev.seq);
      if (history.length > 0) {
        effectivePrompt = buildInterruptedSessionRecoveryPrompt(effectivePrompt, history);
      }
    }

    const nodeConn = this.db.getNodeConnection(effectiveNodeId);
    const {
      systemAppend: frozenSystemAppend,
      deltaText: promptDelta,
      mcpServers,
    } = this.resolveSessionPromptAndDelta(project, session);
    if (promptDelta) {
      effectivePrompt = `${effectivePrompt}\n\n${promptDelta}`;
    }
    if (isCommander) {
      this.activeCommanderTurns.set(sessionId, {
        prompt: effectivePrompt,
        attachments: resolvedAttachments,
        harnessId: session.harnessId,
        modelId: session.modelId,
        credentialId: provider.credentialId ?? null,
      });
    }

    let cwd = effectiveWorktreePath ?? project.repoPath;
    if (
      isCommander &&
      nodeConn?.kind !== 'remote' &&
      fs.existsSync(project.repoPath) &&
      (!effectiveWorktreePath || !fs.existsSync(effectiveWorktreePath))
    ) {
      cwd = project.repoPath;
      effectiveWorktreePath = project.repoPath;
      const healed = this.db.updateSession(sessionId, { worktreePath: cwd });
      if (healed) this.broadcast({ type: 'session.updated', session: healed });
    }
    if (nodeConn?.kind !== 'remote') {
      cwd = effectiveWorktreePath && fs.existsSync(effectiveWorktreePath) ? effectiveWorktreePath : project.repoPath;
    }

    if (
      isOperatorTurn &&
      !activeProject.isGlobal &&
      activeProject.id !== GLOBAL_PROJECT_ID &&
      activeProject.workspaceType === 'no-git' &&
      resolveEffectiveWriteAccess({ permissionLevel: session.permissionLevel }) === 'write'
    ) {
      try {
        this.releaseSessionWriteLock(sessionId);
        const release = await this.writeLockManager.acquire(activeProject.id, sessionId, {
          reason: session.title,
        });
        this.activeWriteLockReleases.set(sessionId, release);
        const fresh = this.db.getSession(sessionId);
        if (!fresh || fresh.status !== 'running') {
          this.releaseSessionWriteLock(sessionId);
          return fresh ?? updated;
        }
        const prepared = await this.shadowManager.prepareBaseline(activeProject, sessionId);
        if (prepared.changedShadowDir) {
          this.db.updateProject(activeProject.id, { shadowGitDir: prepared.shadowGitDir });
          activeProject =
            this.db.getProject(activeProject.id) ?? { ...activeProject, shadowGitDir: prepared.shadowGitDir };
          this.broadcastProjectsUpdated();
        }
      } catch (err) {
        this.releaseSessionWriteLock(sessionId);
        this.watchdog.disarm(sessionId);
        this.stopOperatorPatrol(sessionId);
        this.decrementActiveTurn(sessionId);
        const errMsg = err instanceof Error ? err.message : String(err);
        const errEv = this.db.appendSessionEvent({
          sessionId,
          type: 'error',
          payload: { code: 'WORKSPACE_PREPARE_FAILED', message: boundErrorDetail(errMsg, 4096) },
        });
        this.broadcast({ type: 'session.event', sessionId, event: errEv });
        const failed = this.db.updateSession(sessionId, {
          status: 'failed',
          summary: summarizeOperatorError(errMsg, 800),
        })!;
        this.broadcast({ type: 'session.updated', session: failed });
        this.broadcastProjectsUpdated();
        throw err;
      }
    }

    if (nodeConn?.kind === 'remote') {
      const targetNode = this.db.getNode(effectiveNodeId);
      let remoteCwd = effectiveWorktreePath || '';
      let remoteMcpServers = mcpServers;
      let remoteControlUrl: string | undefined;

      if (isCommander && targetNode?.isLocalWsl === true) {
        assertNodeMountedForProject(targetNode, session.projectId);
        remoteCwd = getWslContainerProjectMountPath(session.projectId);
        if (session.worktreePath !== remoteCwd) {
          this.db.updateSession(sessionId, { worktreePath: remoteCwd });
        }
      } else {
        // If Commander is running on a remote node and hasn't synced the repo yet (or still holds a local Machine A path),
        // sync workspace to the remote node so the model can inspect the project cleanly.
        const looksLikeLocalPath = !remoteCwd || remoteCwd === project.repoPath;
        if (looksLikeLocalPath && nodeConn.endpoint) {
          try {
            const synced = await syncWorkspaceToRemote(
              nodeConn.endpoint,
              nodeConn.authToken,
              project.id,
              project.repoPath,
              project.defaultBranch,
              session.id,
            );
            remoteCwd = synced.cwd;
            this.db.updateSession(sessionId, { worktreePath: remoteCwd });
          } catch {
            // Fall back to remote node's default workDir if workspace sync fails (e.g. offline caught below)
            remoteCwd = '';
          }
        }
      }

      if (isCommander) {
        const remoteControl = await this.resolveCommanderRemoteControl(
          effectiveNodeId,
          mcpServers,
        );
        remoteMcpServers = remoteControl.mcpServers;
        remoteControlUrl = remoteControl.controlUrl;
      }

      try {
        this.remoteNodes.sendRunTurn(effectiveNodeId, {
          harnessId: adapterId,
          sessionId: session.id,
          providerSessionId: activeProviderSessionId,
          model: effectiveModel,
          cwd: remoteCwd,
          permissionLevel: session.permissionLevel,
          reasoningEffort: session.reasoningEffort,
          provider: turnProvider,
          systemAppend: frozenSystemAppend,
          mcpServers: remoteMcpServers,
          controlUrl: remoteControlUrl,
          prompt: effectivePrompt,
          attachments: resolvedAttachments,
        });
      } catch (err) {
        this.releaseSessionWriteLock(sessionId);
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isCommander) {
          const handled = await this.tryHandleCommanderFailover(sessionId, {
            code: 'REMOTE_NODE_OFFLINE',
            message: errMsg,
            error: err,
          });
          if (handled) return this.db.getSession(sessionId) ?? updated;
        }
        const errEv = this.db.appendSessionEvent({
          sessionId,
          type: 'error',
          payload: { code: 'REMOTE_NODE_OFFLINE', message: boundErrorDetail(errMsg, 4096) },
        });
        this.broadcast({ type: 'session.event', sessionId, event: errEv });
        const failed = this.db.updateSession(sessionId, {
          status: 'failed',
          summary: summarizeOperatorError(errMsg, 800),
        })!;
        this.broadcast({ type: 'session.updated', session: failed });
        this.broadcastProjectsUpdated();
        this.decrementActiveTurn(sessionId);
        if (isOperatorTurn) this.watchdog.disarm(sessionId);
        return failed;
      }
    } else {
      try {
        // 本机轮次走短命票据代理：子进程只看到 127.0.0.1 代理地址与 sa_ephem_* 票据。
        const dispatchProvider =
          this.issueLocalProxyProvider(session.id, turnProvider, isOperatorTurn ? session.id : null) ??
          turnProvider;
        this.harnessManager.runTurn({
          harnessId: adapterId,
          sessionId: session.id,
          providerSessionId: activeProviderSessionId,
          model: effectiveModel,
          cwd,
          permissionLevel: session.permissionLevel,
          reasoningEffort: session.reasoningEffort,
          provider: dispatchProvider,
          systemAppend: frozenSystemAppend,
          mcpServers,
          prompt: effectivePrompt,
          attachments: resolvedAttachments,
        });
      } catch (err) {
        this.revokeSessionProxyToken(session.id);
        this.releaseSessionWriteLock(sessionId);
        if (isCommander) {
          const message = err instanceof Error ? err.message : String(err);
          const handled = await this.tryHandleCommanderFailover(sessionId, {
            code: 'TURN_START_ERROR',
            message,
            error: err,
          });
          if (handled) return this.db.getSession(sessionId) ?? updated;
        }
        this.decrementActiveTurn(sessionId);
        if (isOperatorTurn) this.watchdog.disarm(sessionId);
        throw err;
      }
    }

    void this.sampleAndBroadcastNode();
    return this.db.getSession(sessionId) ?? updated;
  }

  cancelSession(sessionId: string): Session | null {
    const session = this.db.getSession(sessionId);
    if (!session) return null;
    this.revokeSessionProxyToken(sessionId);
    const adapterId = this.db.getHarnessAdapterId(session.harnessId);
    const effectiveNodeId = this.db.getHarnessNodeId(session.harnessId) || session.nodeId;
    const nodeConn = this.db.getNodeConnection(effectiveNodeId);
    if (nodeConn?.kind === 'remote') {
      this.remoteNodes.sendCancel(effectiveNodeId, adapterId, sessionId);
    } else {
      this.harnessManager.cancelSession(adapterId, sessionId);
    }
    // A user-initiated stop keeps the queue and must not auto-consume the next item.
    this.pendingInterruptCancels.delete(sessionId);
    this.activeTurnCount.delete(sessionId);
    this.activePelicanCallbackBySession.delete(sessionId);
    this.activeReplyChannelBySession.delete(sessionId);
    this.activeCommanderTurns.delete(sessionId);
    this.resilience.clearTurnSideEffects(sessionId);
    this.manualCancelPending.add(sessionId);
    this.watchdog.disarm(sessionId);
    this.stopOperatorPatrol(sessionId);
    this.releaseSessionWriteLock(sessionId);
    const updated = this.db.updateSession(sessionId, { status: 'idle' });
    if (updated) {
      this.broadcast({ type: 'session.updated', session: updated });
      this.broadcastProjectsUpdated();
    }
    return updated;
  }

  /**
   * Manually rename a session (user-facing inline rename): trims and clamps the
   * title, persists it, and broadcasts the update to all WS clients.
   */
  renameSession(sessionId: string, rawTitle: string): Session {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const title = rawTitle.trim().slice(0, 120);
    if (!title) throw new Error('标题不能为空');
    const updated = this.db.renameSession(sessionId, title);
    if (!updated) throw new Error(`Session not found: ${sessionId}`);
    this.broadcast({ type: 'session.updated', session: updated });
    return updated;
  }

  /**
   * Toggle the pinned (resident-expert) flag of a session. Unpinning an
   * Operator gracefully ends its resident state: an in-flight/queued turn is
   * stopped via the existing cancel path, a short system note is appended to
   * its timeline, and the session row (history & code) is always kept.
   */
  async setSessionPinned(sessionId: string, pinned: boolean): Promise<Session> {
    const session = this.db.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const wasPinned = session.pinned;
    const updated = this.db.updateSessionPinned(sessionId, pinned);
    if (!updated) throw new Error(`Session not found: ${sessionId}`);
    if (wasPinned && !pinned && session.role === 'operator') {
      if (
        session.status === 'running' ||
        session.status === 'queued' ||
        session.status === 'waiting_approval'
      ) {
        this.cancelSession(sessionId);
      }
      const ev = this.db.appendSessionEvent({
        sessionId,
        type: 'divider',
        payload: {},
        dividerText: '已取消置顶，结束常驻状态',
      });
      this.broadcast({ type: 'session.event', sessionId, event: ev });
    }
    const final = this.db.getSession(sessionId) ?? updated;
    this.broadcast({ type: 'session.updated', session: final });
    this.broadcastProjectsUpdated();
    return final;
  }

  /**
   * Best-effort pre-wake sync for a pinned resident Operator (never destructive):
   * only fast-forwards to the project default branch when the worktree is clean;
   * dirty or diverged worktrees are never reset — the note just asks the
   * Operator to be careful. Returns the note line ('' when nothing to say).
   */
  private maybeSyncPinnedOperatorWorktree(session: Session): string {
    if (session.role !== 'operator' || !session.pinned) return '';
    if (session.status === 'running') return '';
    const worktreePath = session.worktreePath?.trim();
    if (!worktreePath || !fs.existsSync(worktreePath)) return '';
    const defaultBranch = this.db.getProject(session.projectId)?.defaultBranch?.trim();
    if (!defaultBranch) return '';
    try {
      const status = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], {
        encoding: 'utf8',
      });
      if (status.trim() !== '') {
        return '[常驻专家提醒：工作区存在未提交改动，本轮未自动同步分支，请勿覆盖未提交文件]';
      }
      try {
        execFileSync('git', ['-C', worktreePath, 'merge', '--ff-only', defaultBranch], {
          stdio: 'ignore',
        });
        return `[常驻专家已唤醒，工作区已自动快进同步至最新 ${defaultBranch}]`;
      } catch {
        return `[常驻专家提醒：分支与 ${defaultBranch} 存在分叉，未能快进同步，请自行注意分支差异]`;
      }
    } catch {
      // git 不可用或 worktree 异常：静默跳过，绝不执行任何破坏性操作。
      return '';
    }
  }

  /** Pinned resident-expert Operators of a project (Commander-visible summaries). */
  summarizePinnedOperators(projectId: string): Array<{
    id: string;
    title: string;
    status: Session['status'];
    nodeId: string;
    harnessId: string;
    modelId: string;
    branch: string;
    summary: string;
    updatedAt: string;
  }> {
    return this.db
      .listProjectSessions(projectId)
      .filter((s) => s.role === 'operator' && s.pinned)
      .map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        nodeId: s.nodeId,
        harnessId: s.harnessId,
        modelId: s.modelId,
        branch: s.branch,
        summary: s.summary,
        updatedAt: s.updatedAt,
      }));
  }

  /**
   * Clean finished Operators of one project via the shared cleanup engine.
   * Protected (running/queued/waiting_approval/pinned, Commander) sessions are
   * never deleted; each removal re-broadcasts the project list (the existing
   * deletion broadcast; the protocol has no `session.deleted` message type).
   */
  async cleanupProjectOperators(
    projectId: string,
    mode: OperatorCleanupMode = 'auto',
  ): Promise<OperatorCleanupStats> {
    const project = this.db.getProject(projectId);
    const candidates: PrunableOperatorCandidate[] = this.db
      .listProjectSessions(projectId)
      .map((s) => ({
        id: s.id,
        projectId: s.projectId,
        role: s.role,
        status: s.status,
        pinned: s.pinned,
        branch: s.branch || null,
        worktreePath: s.worktreePath,
        updatedAt: s.updatedAt,
        createdAt: s.createdAt,
      }));
    return executeOperatorCleanup({
      candidates,
      mode,
      repoPathByProject: project ? { [projectId]: project.repoPath } : undefined,
      canReclaimSession: (id) => {
        const current = this.db.getSession(id);
        return (
          !!current &&
          current.role === 'operator' &&
          current.pinned !== true &&
          current.status !== 'running' &&
          current.status !== 'queued' &&
          current.status !== 'waiting_approval'
        );
      },
      deleteSession: (id) => {
        // 竞态兜底：选中与删除之间会话可能重新变为进行中/置顶，绝不能误删。
        const cur = this.db.getSession(id);
        if (!cur) throw new Error('session already gone');
        if (
          cur.role === 'commander' ||
          cur.pinned === true ||
          cur.status === 'running' ||
          cur.status === 'queued' ||
          cur.status === 'waiting_approval'
        ) {
          throw new Error('protected session skipped');
        }
        this.sessionPromptCache.delete(id);
      this.db.deleteSession(id);
        this.broadcastProjectsUpdated();
      },
    });
  }

  /** Silent auto cleanup (50-item / 14-day retention) across all projects. */
  async cleanupAllProjectsAuto(): Promise<void> {
    for (const project of this.db.listProjects()) {
      try {
        await this.cleanupProjectOperators(project.id, 'auto');
      } catch {
        // 单项目清理失败不影响其他项目。
      }
    }
  }

  /**
   * Compress a conversation using the engine's native compaction. Never invents a
   * summary: if the engine does not support it (or fails), no event is persisted.
   */
  async compactSession(
    sessionId: string,
  ): Promise<
    | { ok: true; session: Session; event: SessionEvent }
    | { ok: false; status: number; error: string }
  > {
    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: '会话不存在' };
    if (session.status === 'running') {
      return { ok: false, status: 409, error: '当前会话正在运行中，请等待本轮完成或先停止后再压缩。' };
    }
    const providerSessionId = session.providerSessionId;
    if (!providerSessionId) {
      return { ok: false, status: 400, error: '尚无对话内容，无需压缩' };
    }
    const project = this.db.getProject(session.projectId);
    if (!project) return { ok: false, status: 400, error: '项目不存在' };

    const { adapterId, effectiveModel, provider } = this.resolveRuntimeProvider(
      session.harnessId,
      session.modelId,
    );
    const capability = engineCompactCapability(adapterId, provider.mode);
    if (!capability.supportsCompact) {
      return { ok: false, status: 400, error: capability.compactUnsupportedReason ?? '当前引擎不支持原生压缩' };
    }

    const boundNodeId = this.db.getHarnessNodeId(session.harnessId);
    const effectiveNodeId = boundNodeId || session.nodeId;
    const nodeConn = this.db.getNodeConnection(effectiveNodeId);
    const cwd =
      session.worktreePath && fs.existsSync(session.worktreePath) ? session.worktreePath : project.repoPath;

    let compacted: Extract<HarnessEvent, { type: 'compacted' }>;
    this.compactingSessions.add(sessionId);
    try {
      if (nodeConn?.kind === 'remote') {
        compacted = await this.compactRemoteSession(effectiveNodeId, adapterId, {
          sessionId,
          providerSessionId,
          model: effectiveModel,
          cwd,
          permissionLevel: session.permissionLevel,
          provider,
        });
      } else {
        const dispatchProvider = this.issueLocalProxyProvider(sessionId, provider) ?? provider;
        try {
          compacted = await this.harnessManager.compactSession({
            harnessId: adapterId,
            sessionId,
            providerSessionId,
            model: effectiveModel,
            cwd,
            permissionLevel: session.permissionLevel,
            provider: dispatchProvider,
          });
        } finally {
          this.revokeSessionProxyToken(sessionId);
        }
      }
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: `压缩失败：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      this.compactingSessions.delete(sessionId);
    }

    const nextProviderSessionId = compacted.providerSessionId ?? providerSessionId;
    const updated =
      this.db.updateSession(sessionId, { providerSessionId: nextProviderSessionId }) ?? session;
    const currentSession = this.db.getSession(sessionId) ?? updated;
    const nextContextStats: ContextStats = {
      ...(currentSession.contextStats ?? emptyContextStats()),
      compactCount: (currentSession.contextStats?.compactCount ?? 0) + 1,
      lastCompactAt: new Date().toISOString(),
      compactEvidence: 'event',
    };
    if (
      compacted.postTokens !== null &&
      compacted.postTokens !== undefined &&
      compacted.postTokens >= 0
    ) {
      nextContextStats.contextTokens = Math.max(0, Math.round(compacted.postTokens));
      nextContextStats.contextTokensScope = 'last-request';
    }
    this.db.updateSessionContextStats(sessionId, nextContextStats);
    const final = this.db.getSession(sessionId) ?? updated;
    const ev = this.db.appendSessionEvent({
      sessionId,
      type: 'compacted',
      payload: {
        trigger: compacted.trigger,
        preTokens: compacted.preTokens ?? null,
        postTokens: compacted.postTokens ?? null,
        summary: compacted.summary ?? '',
        providerSessionId: nextProviderSessionId,
      },
    });
    // Compaction rewrites engine memory; rebuild the frozen prompt prefix on the
    // next turn so all dynamic sections (routing policy, project context, memory
    // snapshot, custom prompt, skills) reflect current state instead of staying
    // pinned to the pre-compaction snapshot.
    this.clearSessionPromptCache(sessionId);
    this.broadcast({ type: 'session.event', sessionId, event: ev });
    this.broadcast({ type: 'session.updated', session: final });
    this.broadcastProjectsUpdated();
    return { ok: true, session: final, event: ev };
  }

  private compactRemoteSession(
    nodeId: string,
    harnessId: string,
    payload: {
      sessionId: string;
      providerSessionId: string;
      model: string;
      cwd: string;
      permissionLevel: PermissionLevel;
      provider: ProviderConfig;
    },
    timeoutMs = 300_000,
  ): Promise<Extract<HarnessEvent, { type: 'compacted' }>> {
    const reqId = `compact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRemoteCompactions.delete(reqId);
        try {
          this.remoteNodes.sendCancel(nodeId, harnessId, payload.sessionId);
        } catch {
          // Best-effort cancellation; never mask the timeout rejection.
        }
        reject(new Error('压缩超时（300 秒无响应）'));
      }, timeoutMs);
      this.pendingRemoteCompactions.set(reqId, {
        resolve: (event) => {
          clearTimeout(timer);
          resolve(event);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
        timer,
      });
      try {
        this.remoteNodes.sendCompactSession(nodeId, {
          reqId,
          harnessId,
          sessionId: payload.sessionId,
          providerSessionId: payload.providerSessionId,
          model: payload.model,
          cwd: payload.cwd,
          permissionLevel: payload.permissionLevel,
          provider: payload.provider,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRemoteCompactions.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Persist & broadcast a timeline divider event (new conversation / engine switch).
   * Returns the persisted event.
   */
  /**
   * Collect the replayable `user`/`assistant` history of a session for the
   * interrupted-session recovery prompt. Events at or after `currentEventSeq`
   * (the user message written for the turn being dispatched right now) are
   * excluded so the current message is never duplicated, and everything at or
   * before the last `new_conversation` / `engine_switched` divider is dropped:
   * those dividers reset the conversation on purpose, so replaying across them
   * would resurrect a memory the user explicitly cleared.
   */
  private collectRecoverableSessionHistory(
    sessionId: string,
    currentEventSeq: number,
  ): SessionRecoveryHistoryMessage[] {
    const events = this.db.listSessionEvents(sessionId);
    let floor = 0;
    for (const event of events) {
      if (event.seq >= currentEventSeq) break;
      if (
        event.type === 'divider' &&
        (event.dividerKind === 'new_conversation' || event.dividerKind === 'engine_switched')
      ) {
        floor = event.seq;
      }
    }
    const messages: SessionRecoveryHistoryMessage[] = [];
    for (const event of events) {
      if (event.seq <= floor || event.seq >= currentEventSeq) continue;
      let role: SessionRecoveryHistoryMessage['role'];
      if (event.type === 'user_msg' || event.type === 'commander_dispatch') {
        role = 'user';
      } else if (event.type === 'assistant_msg') {
        role = 'assistant';
      } else {
        continue;
      }
      const raw =
        typeof event.payload.text === 'string'
          ? event.payload.text
          : typeof event.payload.message === 'string'
            ? event.payload.message
            : '';
      if (!raw.trim()) continue;
      messages.push({ role, text: raw });
    }
    return messages;
  }

  private appendDividerEvent(sessionId: string, dividerKind: DividerKind, text: string): SessionEvent {
    const ev = this.db.appendSessionEvent({
      sessionId,
      type: 'divider',
      payload: { dividerKind, dividerText: text },
      dividerKind,
      dividerText: text,
    });
    this.broadcast({ type: 'session.event', sessionId, event: ev });
    return ev;
  }

  /**
   * Count all in-flight sessions (Commander + every Operator) of a project:
   * running / queued / waiting_approval.
   */
  countProjectActiveSessions(projectId: string): number {
    return this.db.countProjectActiveSessions(projectId);
  }

  updateCommanderSessionCompactLevel(
    sessionId: string,
    level: CommanderCompactLevel | null,
  ):
    | { ok: true; session: Session }
    | { ok: false; status: 400 | 404; error: string } {
    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: '会话不存在' };
    if (session.role !== 'commander') {
      return { ok: false, status: 400, error: '仅 Commander 会话支持设置上下文压缩档位' };
    }
    const updated = this.db.updateSession(sessionId, { contextCompactLevel: level }) ?? session;
    const adapterId = this.db.getHarnessAdapterId(updated.harnessId);
    const nextContextStats: ContextStats = {
      ...(updated.contextStats ?? emptyContextStats()),
      autoCompactThreshold: this.resolveSessionAutoCompactThreshold(updated, adapterId),
    };
    this.db.updateSessionContextStats(sessionId, nextContextStats);
    const refreshed = this.db.getSession(sessionId) ?? updated;
    this.broadcast({ type: 'session.updated', session: refreshed });
    return { ok: true, session: refreshed };
  }

  /**
   * Start a "new conversation" on the SAME Commander session: keep the session
   * and its full event history, but clear the underlying provider session id so
   * the next turn starts with a fresh memory. Hard-blocked with 409 while any
   * session of the project is still running / queued / waiting approval.
   */
  resetCommanderContext(
    sessionId: string,
  ):
    | { ok: true; session: Session; event: SessionEvent }
    | { ok: false; status: number; error: string; activeCount?: number } {
    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: '会话不存在' };
    if (session.role !== 'commander') {
      return { ok: false, status: 400, error: '仅 Commander 会话支持在当前时间线开启新对话' };
    }

    const activeCount = this.db.countProjectActiveSessions(session.projectId);
    if (activeCount > 0) {
      return {
        ok: false,
        status: 409,
        error: `当前项目仍有 ${activeCount} 个执行中的任务，请等待完成或停止后再开启新对话`,
        activeCount,
      };
    }

    this.watchdogTimedOutSessions.delete(sessionId);
    const previousContextStats = session.contextStats ?? emptyContextStats();
    const contextStats: ContextStats = {
      ...previousContextStats,
      contextTokens: 0,
      compactCount: 0,
      lastCompactAt: null,
      compactEvidence: 'none',
      autoCompactThreshold: this.resolveSessionAutoCompactThreshold(
        session,
        this.db.getHarnessAdapterId(session.harnessId),
      ),
    };
    this.clearSessionPromptCache(sessionId);
    const updated = this.db.updateSession(sessionId, { providerSessionId: null }) ?? session;
    this.db.updateSessionContextStats(sessionId, contextStats);
    const refreshed = this.db.getSession(sessionId) ?? updated;
    const event = this.appendDividerEvent(sessionId, 'new_conversation', '新对话 · 上下文已重置，重新开始');
    this.broadcast({ type: 'session.updated', session: refreshed });
    return { ok: true, session: refreshed, event };
  }

  /**
   * When a project's Commander session actually switched engines
   * (oldHarnessId !== newHarnessId), clear its provider session id (reset the
   * underlying memory) and persist & broadcast an `engine_switched` divider.
   */
  switchCommanderEngineReset(projectId: string, oldHarnessId: string, newHarnessId: string): void {
    if (oldHarnessId === newHarnessId) return;
    const commander = this.db.getCommanderSession(projectId);
    if (!commander || commander.harnessId !== newHarnessId) return;
    const harnesses = this.db.listHarnesses();
    const oldName = harnesses.find((h) => h.id === oldHarnessId)?.name ?? oldHarnessId;
    const newName = harnesses.find((h) => h.id === newHarnessId)?.name ?? newHarnessId;
    const previousContextStats = commander.contextStats ?? emptyContextStats();
    const contextStats: ContextStats = {
      ...previousContextStats,
      contextTokens: 0,
      compactCount: 0,
      lastCompactAt: null,
      compactEvidence: 'none',
      autoCompactThreshold: this.resolveSessionAutoCompactThreshold(
        commander,
        this.db.getHarnessAdapterId(newHarnessId),
      ),
    };
    this.clearSessionPromptCache(commander.id);
    const updated = this.db.updateSession(commander.id, { providerSessionId: null }) ?? commander;
    this.db.updateSessionContextStats(commander.id, contextStats);
    const refreshed = this.db.getSession(commander.id) ?? updated;
    this.appendDividerEvent(
      commander.id,
      'engine_switched',
      `已切换 Commander 引擎（${oldName} → ${newName}）· 对话记忆重新开始`,
    );
    this.broadcast({ type: 'session.updated', session: refreshed });
    this.resetCommanderController(commander.id);
    this.pendingHandoverBriefs.delete(commander.id);
    this.triggerCommanderHandover({
      sessionId: commander.id,
      projectId,
      reason: 'manual_switch',
      fromHarnessId: oldHarnessId,
      toHarnessId: newHarnessId,
    });
  }

  /* ==================== MCP ORCHESTRATION HANDLERS ==================== */

  /**
   * Build the pure-data routing context (candidate nodes/harnesses + live load)
   * shared by capabilities, dispatch auto-selection and reroute suggestions.
   */
  /**
   * Model ids backed by the unified credential center for an adapter's protocols.
   * Returns `null` when the credential center has no enabled credential at all
   * (pure legacy direct mode), so callers can keep legacy models untouched.
   */
  private credentialBackedModelIdsForAdapter(adapterId: string): Set<string> | null {
    const credentials = this.db.getCredentialStore().listCredentialsInternal();
    if (!credentials.some((c) => c.enabled)) return null;
    const backed = new Set<string>();
    const supportedProtocols = adapterToCredentialProtocols(adapterId.trim());
    if (supportedProtocols.length === 0) return backed;
    for (const cred of credentials) {
      if (!cred.enabled) continue;
      // A credential without an effective key can never serve a request, so it
      // must never back a dispatchable model.
      if (!String(cred.apiKey ?? '').trim()) continue;
      const usableProtocols = supportedProtocols.filter((protocol) =>
        cred.endpoints.some(
          (ep) =>
            ep.protocol === protocol && ep.enabled !== false && ep.baseUrl.trim() !== '',
        ),
      );
      if (usableProtocols.length === 0) continue;
      const enabledProtocols = enabledCredentialEndpointProtocols(cred.endpoints);
      for (const model of cred.models) {
        if (model.enabled === false) continue;
        if (
          resolveEffectiveModelProtocols(model.protocols, enabledProtocols).some((protocol) =>
            usableProtocols.includes(protocol),
          )
        ) {
          backed.add(model.id);
        }
      }
    }
    return backed;
  }

  /**
   * Resolve the credential-center label (id + display name only, never secrets
   * or endpoints) that backs an SDK harness — and optionally a specific model.
   * Returns `null` for CLI engines, adapters without unified credential
   * protocols, and whenever no enabled credential matches the model.
   */
  private resolveCredentialLabelFor(
    adapterId: string,
    mode: HarnessConfig['mode'],
    modelId?: string,
    preferredCredentialId?: string | null,
  ): { credentialId: string; credentialName: string; credentialKind: 'api' | 'subscription' } | null {
    const credentials = this.db.getCredentialStore().listCredentialsInternal();
    const preferred = preferredCredentialId?.trim() || '';
    if (preferred) {
      const pinned = credentials.find((c) => c.id === preferred);
      if (pinned && pinned.kind === 'subscription') {
        return {
          credentialId: pinned.id,
          credentialName: pinned.name || pinned.id,
          credentialKind: 'subscription',
        };
      }
      if (pinned && mode === 'sdk' && pinned.kind === 'api') {
        const matchesModel = !modelId || pinned.models.some((m) => m.id === modelId);
        if (matchesModel) {
          return {
            credentialId: pinned.id,
            credentialName: pinned.name || pinned.id,
            credentialKind: 'api',
          };
        }
      }
    }
    if (mode === 'cli') return null;
    const protocols = adapterToCredentialProtocols(adapterId.trim());
    if (protocols.length === 0) return null;
    if (!credentials.some((c) => c.enabled)) return null;
    const nameById = new Map(credentials.map((c) => [c.id, c.name]));
    const kindById = new Map(credentials.map((c) => [c.id, c.kind]));
    const matched = new Map<
      string,
      { credentialId: string; credentialName: string; priority: number; protocolRank: number }
    >();
    protocols.forEach((protocol, protocolRank) => {
      const found = resolveCredentialCandidates(credentials, { protocol, modelId });
      for (const item of found) {
        if (!item.apiKey.trim()) continue;
        if (matched.has(item.credentialId)) continue;
        matched.set(item.credentialId, {
          credentialId: item.credentialId,
          credentialName: nameById.get(item.credentialId) ?? item.credentialName,
          priority: item.priority,
          protocolRank,
        });
      }
    });
    const ordered = [...matched.values()].sort(
      (a, b) =>
        a.priority - b.priority ||
        a.protocolRank - b.protocolRank ||
        a.credentialId.localeCompare(b.credentialId),
    );
    if (ordered.length === 0) return null;
    const chosen =
      (preferred ? ordered.find((entry) => entry.credentialId === preferred) : undefined) ??
      ordered[0];
    return {
      credentialId: chosen.credentialId,
      credentialName: chosen.credentialName,
      credentialKind: kindById.get(chosen.credentialId) ?? 'api',
    };
  }

  /**
   * Models actually usable for dispatch on a harness: engine must be enabled and
   * available, model must be enabled, and SDK engines must additionally be backed
   * by an enabled unified credential when the credential center is non-empty.
   */
  /**
   * Find the credential-center model record that backs `modelId` for an SDK
   * harness (used for per-model default hints such as reasoning effort).
   * Returns null for CLI harnesses, unknown adapters, or unmatched models.
   */
  private resolveBackingCredentialModel(
    adapterId: string,
    mode: HarnessConfig['mode'],
    modelId: string | undefined,
  ): { defaultReasoningEffort?: ReasoningEffort } | null {
    if (mode === 'cli' || !modelId) return null;
    const protocols = adapterToCredentialProtocols(adapterId.trim());
    if (protocols.length === 0) return null;
    const credentials = this.db.getCredentialStore().listCredentialsInternal();
    if (!credentials.some((c) => c.enabled)) return null;
    for (const protocol of protocols) {
      const found = resolveCredentialCandidates(credentials, { protocol, modelId });
      for (const item of found) {
        if (!item.apiKey.trim()) continue;
        const cred = credentials.find((c) => c.id === item.credentialId);
        const model = cred?.models.find((m) => m.id === modelId);
        if (model) return model;
      }
    }
    return null;
  }

  private usableHarnessModels(h: HarnessConfig): HarnessConfig['models'] {
    if (!h.enabled || h.availability !== 'available') return [];
    let candidates = h.models.filter((m) => m.enabled);
    if (h.mode === 'sdk') {
      const backed = this.credentialBackedModelIdsForAdapter(h.adapterId);
      if (backed !== null) {
        candidates = candidates.filter((m) => backed.has(m.id));
      }
    }
    const poolConfig = this.db.getOperatorPoolConfig();
    if (poolConfig.configured) {
      candidates = candidates.filter((m) => {
        const modelCredId = m.credentialId ?? h.credentialId ?? h.preferredCredentialId ?? null;
        return this.db.isRouteEnabledInOperatorPool(h.id, m.id, modelCredId);
      });
    }
    return candidates;
  }

  private buildRoutingContext(
    projectId: string,
    options: { includeOffline?: boolean } = {},
  ): {
    visibleNodes: NodeInfo[];
    nodes: RouteCandidateNode[];
    harnesses: RouteCandidateHarness[];
    harnessConfigs: HarnessConfig[];
    activeLoad: ActiveLoadSnapshot;
  } {
    const allNodes = this.db.listNodes();
    const projectNodes = allNodes.filter((n) => isNodeMountedForProject(n, projectId));
    const visibleNodes =
      options.includeOffline === true
        ? projectNodes
        : projectNodes.filter((n) => n.status === 'online');
    const harnessConfigs = this.db.listHarnesses(projectId);

    const nodes: RouteCandidateNode[] = visibleNodes
      .filter((n) => n.enabled && n.status === 'online')
      .map((n) => ({
      id: n.id,
      enabled: n.enabled,
      status: n.status,
      os: n.specs.os,
      diskFreeGb: n.metrics.diskFreeGb,
      ramFreeGb: n.metrics.ramFreeGb,
      cpuPct: n.metrics.cpuPct,
      availableHarnesses: n.harnesses,
      isLocalWsl: n.isLocalWsl,
      mountedProjectIds: n.mountedProjectIds,
    }));

    const poolConfig = this.db.getOperatorPoolConfig();
    const poolWeightByKey = new Map<string, number>();
    for (const entry of poolConfig.entries) {
      poolWeightByKey.set(
        `${entry.credentialId}::${entry.harnessId}::${entry.modelId}`,
        normalizeOperatorPoolWeight(entry.weight),
      );
    }

    const harnesses: RouteCandidateHarness[] = harnessConfigs
      .filter((h) => h.enabled && h.availability === 'available')
      .map((h) => ({
        id: h.id,
        adapterId: h.adapterId,
        enabled: h.enabled,
        boundNodeId: h.nodeId || null,
        // Only models already joined to the Operator dispatch pool (enabled)
        // and backed by an enabled unified credential (SDK mode) are exposed
        // to capability snapshots / auto route selection.
        models: this.usableHarnessModels(h).map((m) => {
          const modelCredId =
            m.credentialId || h.credentialId || h.preferredCredentialId || `legacy:${h.id}`;
          return {
            id: m.id,
            enabled: m.enabled,
            tier: m.tier ?? null,
            note: stripAutoCredentialNote(m.note),
            credentialId: modelCredId,
            weight: normalizeOperatorPoolWeight(
              poolWeightByKey.get(`${modelCredId}::${h.id}::${m.id}`),
            ),
          };
        }),
      }))
      .filter((h) => h.models.length > 0);

    const activeOnNode: Record<string, number> = {};
    const activeOnHarness: Record<string, number> = {};
    const activeOnModel: Record<string, number> = {};
    for (const s of this.db.listProjectSessions(projectId)) {
      if (s.role !== 'operator') continue;
      if (s.status !== 'queued' && s.status !== 'running' && s.status !== 'waiting_approval') continue;
      activeOnNode[s.nodeId] = (activeOnNode[s.nodeId] ?? 0) + 1;
      activeOnHarness[s.harnessId] = (activeOnHarness[s.harnessId] ?? 0) + 1;
      activeOnModel[s.modelId] = (activeOnModel[s.modelId] ?? 0) + 1;
    }

    return {
      visibleNodes,
      nodes,
      harnesses,
      harnessConfigs,
      activeLoad: { activeOnNode, activeOnHarness, activeOnModel },
    };
  }

  /* ==================== PATROL SETTINGS ==================== */

  /** Read the persisted patrol settings (missing/invalid rows fall back to defaults). */
  getPatrolSettings(): PatrolSettings {
    return parsePatrolSettings(this.db.getSetting('patrol_settings'));
  }

  /**
   * Merge + validate a partial settings patch, persist it, and hot-update the
   * running tracker so a new referee selection applies immediately without a
   * restart.
   *
   * Normalized through `parsePatrolSettings` before persisting: the doom-loop
   * and budget thresholds are built-in backstops (no longer user-tunable) and
   * the referee is always-on, so a stale UI payload carrying the old tight
   * numbers can never reintroduce them.
   */
  savePatrolSettings(patch: Partial<PatrolSettings>): PatrolSettings {
    PatrolSettingsSchema.parse({ ...this.getPatrolSettings(), ...patch });
    const merged = parsePatrolSettings(
      JSON.stringify({ ...this.getPatrolSettings(), ...patch }),
    );
    this.db.setSetting('patrol_settings', JSON.stringify(merged));
    this.patrolTracker = new OperatorPatrolTracker({ settings: merged });
    return merged;
  }

  /* ==================== GOAL PATROL BRIDGE ==================== */

  /** Whether the Goal patrol is allowed to intervene (always-on unless disabled in settings). */
  isPatrolEnabled(): boolean {
    const settings = this.getPatrolSettings() as PatrolSettings & { enabled?: boolean };
    return settings.enabled !== false;
  }

  /** Referee provider for Goal patrol, reusing the persisted patrol settings. */
  resolveGoalPatrolRefereeProvider(): PatrolRefereeProvider | null {
    return this.resolveRefereeProvider(this.getPatrolSettings());
  }

  /** Whether the Goal's current Runner session is running or has an in-flight turn. */
  isGoalRunnerBusy(goalId: string): boolean {
    const runnerId = this.goalStore?.getGoalDetail(goalId)?.runnerSessionId;
    if (!runnerId) return false;
    const runner = this.db.getSession(runnerId);
    if (!runner) return false;
    if ((this.activeTurnCount.get(runnerId) ?? 0) > 0) return true;
    return runner.status === 'running' || runner.status === 'waiting_approval';
  }

  /** Number of currently running Operators belonging to a Goal. */
  getGoalActiveOperatorCount(goalId: string): number {
    const goal = this.goalStore?.getGoalDetail(goalId);
    if (!goal) return 0;
    return this.db
      .listProjectSessions(goal.projectId)
      .filter((s) => s.goalId === goalId && s.role === 'operator' && s.status === 'running').length;
  }

  /** Last activity timestamp (ms) of the Goal's current Runner: live stream, latest event, or updatedAt. */
  getGoalRunnerLastActivityAt(goalId: string): number | null {
    const runnerId = this.goalStore?.getGoalDetail(goalId)?.runnerSessionId;
    if (!runnerId) return null;
    const runner = this.db.getSession(runnerId);
    if (!runner) return null;

    // Live streaming deltas kept in memory are fresher than anything persisted.
    if ((this.activeTextBuffer.get(runnerId) ?? '').length > 0 || this.pendingDeltaBatch.has(runnerId)) {
      return this.nowMs();
    }

    const events = this.db.listSessionEvents(runnerId);
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const eventMs = Date.parse(events[i]!.createdAt);
      if (Number.isFinite(eventMs) && eventMs > 0) return eventMs;
    }

    const updatedMs = Date.parse(runner.updatedAt ?? '');
    return Number.isFinite(updatedMs) && updatedMs > 0 ? updatedMs : null;
  }

  /** Latest compact messages of the Goal's current Runner session. */
  getGoalRunnerRecentMessages(goalId: string, limit: number): Array<{ role: string; text: string }> {
    const runnerId = this.goalStore?.getGoalDetail(goalId)?.runnerSessionId;
    if (!runnerId) return [];
    const events = this.db.listSessionEvents(runnerId);
    return summarizeOperatorRecentMessages(events, limit).map(({ role, text }) => ({ role, text }));
  }

  /** Whether the Goal Runner's current route is cooling down / unhealthy. */
  isGoalRunnerRouteUnhealthy(goalId: string): boolean {
    const runnerId = this.goalStore?.getGoalDetail(goalId)?.runnerSessionId;
    if (!runnerId) return false;
    const runner = this.db.getSession(runnerId);
    if (!runner) return false;
    const health = this.routeHealth.getHealth(runner.nodeId, runner.harnessId, runner.modelId);
    return health.coolingDown || health.status === 'cooldown' || health.consecutiveFailures > 0;
  }

  /** Wake the project's most recently active main Commander (goalId == null). */
  async wakeProjectMainCommander(projectId: string, message: string): Promise<boolean> {
    try {
      const commanders = this.db
        .listCommanderSessions(projectId)
        .filter((session) => session.role === 'commander' && (session.goalId ?? null) === null);
      if (commanders.length === 0) return false;
      const latestTs = (session: Session): number => {
        const ts = Date.parse(session.updatedAt ?? '');
        return Number.isFinite(ts) ? ts : 0;
      };
      const main = commanders.reduce((latest, session) =>
        latestTs(session) > latestTs(latest) ? session : latest,
      );
      this.enqueueCommanderWakeup(main.id, projectId, message);
      return true;
    } catch (err) {
      console.warn('[orchestrator] wakeProjectMainCommander failed:', err);
      return false;
    }
  }

  getCapabilitiesSnapshot(projectId: string, options: { includeOffline?: boolean } = {}) {
    const ctx = this.buildRoutingContext(projectId, options);
    const nodes = ctx.visibleNodes;
    const unmountedWslNodeIds = new Set(
      this.db
        .listNodes()
        .filter((n) => n.isLocalWsl === true && !isNodeMountedForProject(n, projectId))
        .map((n) => n.id),
    );
    const harnesses = ctx.harnessConfigs.filter(
      (h) => h.enabled && !(h.nodeId && unmountedWslNodeIds.has(h.nodeId)),
    );
    const clipText = (value: string, max: number): string =>
      value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
    const clipNullable = (value: string | null | undefined, max: number): string | null =>
      value == null ? null : clipText(value, max);

    const harnessById = new Map(harnesses.map((h) => [h.id, h]));
    const recommendedRoutes = scoreRoutes(ctx.nodes, ctx.harnesses, ctx.activeLoad, this.routeHealth, {
      projectId,
    })
      .slice(0, 10)
      .map((r) => {
        const routeHarness = harnessById.get(r.harnessId);
        const routeModel = routeHarness?.models.find((m) => m.id === r.modelId);
        const fallbackLabel = routeHarness
          ? this.resolveCredentialLabelFor(
              routeHarness.adapterId,
              routeHarness.mode,
              r.modelId,
              routeHarness.preferredCredentialId,
            )
          : null;
        const credentialId =
          routeModel?.credentialId ??
          routeHarness?.credentialId ??
          fallbackLabel?.credentialId ??
          null;
        const credentialName =
          routeModel?.credentialName ??
          routeHarness?.credentialName ??
          fallbackLabel?.credentialName ??
          null;
        const credentialKind =
          routeModel?.credentialKind ??
          routeHarness?.credentialKind ??
          fallbackLabel?.credentialKind ??
          null;
        return {
          nodeId: r.nodeId,
          harnessId: r.harnessId,
          modelId: r.modelId,
          score: Math.round(r.score * 10) / 10,
          weight: r.weight,
          status: r.status,
          tier: r.tier,
          reasons: r.reasons.slice(0, 3).map((reason) => clipText(reason, 80)),
          lastError: clipNullable(r.health?.lastError, 120),
          credentialId,
          credentialName,
          credentialKind,
        };
      });

    // In-flight Operators of the current project only (never the full history),
    // capped at 10 rows and token-cheap so the Commander can see what is busy.
    const activeOperatorsSummary = this.summarizeActiveOperators(projectId);
    const poolConfig = this.db.getOperatorPoolConfig();
    const operatorPoolSummary = {
      configured: poolConfig.configured,
      enabledCount: poolConfig.entries.filter((e) => e.enabled).length,
      totalConfiguredCount: poolConfig.entries.length,
      updatedAt: poolConfig.updatedAt,
      updatedBy: poolConfig.updatedBy,
    };

    return {
      nodes: nodes.map((n) => ({
        id: n.id,
        name: n.name,
        enabled: n.enabled,
        status: n.status,
        os: n.specs.os,
        runtime: n.specs.runtime,
        cgroupLimited: n.specs.cgroupLimited,
        toolchains: n.specs.toolchains ?? null,
        cpu: `${n.metrics.cpuPct}% (${n.specs.cpuLabel})`,
        ram: `${n.metrics.ramFreeGb}/${n.specs.ramTotalGb} GB free`,
        diskFreeGb: n.metrics.diskFreeGb,
        gpu: n.metrics.gpu
          ? `${n.metrics.gpu.name} (${n.metrics.gpu.utilPct}%, VRAM ${(n.metrics.gpu.vramTotalGb - n.metrics.gpu.vramUsedGb).toFixed(1)}/${n.metrics.gpu.vramTotalGb} GB free)`
          : null,
        activeOperators: n.metrics.activeOperators,
      })),
      harnesses: harnesses.map((h) => {
        const harnessCredential = this.resolveCredentialLabelFor(
          h.adapterId,
          h.mode,
          undefined,
          h.preferredCredentialId,
        );
        const hCredId = h.credentialId ?? harnessCredential?.credentialId ?? null;
        const hCredName = h.credentialName ?? harnessCredential?.credentialName ?? null;
        const hCredKind = h.credentialKind ?? harnessCredential?.credentialKind ?? null;
        return {
          id: h.id,
          adapterId: h.adapterId,
          boundNodeId: h.nodeId || null,
          name: h.name,
          mode: h.mode,
          // harness note 已停用（与 node note 同样处理）：SQLite 列保留兼容旧库，
          // 但不再进入 MCP capabilities 快照。
          availability: h.availability,
          unavailableReason: clipNullable(h.unavailableReason, 120),
          availableOnNodes: h.availableNodes.filter((id) => !unmountedWslNodeIds.has(id)),
          // 生效凭证中心条目（仅 id + 名称 + 类型，绝不含密钥/baseUrl/headers）。
          credentialId: hCredId,
          credentialName: hCredName,
          credentialKind: hCredKind,
          models: this.usableHarnessModels(h).map((m) => {
            const note = clipText(stripAutoCredentialNote(m.note), 60);
            // 按模型精准匹配：优先采用模型自带凭据标注，确保与 harness 一致不串位。
            const modelCredential = this.resolveCredentialLabelFor(
              h.adapterId,
              h.mode,
              m.id,
              m.credentialId ?? h.preferredCredentialId,
            );
            return {
              id: m.id,
              name: m.name,
              source: m.source,
              defaultPerm: m.defaultPerm,
              ...(note ? { note } : {}),
              tier: m.tier ?? null,
              defaultReasoningEffort: m.defaultReasoningEffort ?? 'auto',
              credentialId: m.credentialId ?? modelCredential?.credentialId ?? hCredId,
              credentialName: m.credentialName ?? modelCredential?.credentialName ?? hCredName,
              credentialKind: m.credentialKind ?? modelCredential?.credentialKind ?? hCredKind,
            };
          }),
        };
      }),
      recommendedRoutes,
      activeOperatorsSummary,
      pinnedOperators: this.summarizePinnedOperators(projectId),
      operatorPoolSummary,
    };
  }

  /**
   * In-flight Operators of a project (running/queued/waiting_approval), capped
   * at 10 rows with any patrol warning attached. Shared by the capabilities
   * snapshot and `inspect_project_commander`.
   */
  private summarizeActiveOperators(projectId: string): ActiveOperatorSummaryItem[] {
    return this.db
      .listProjectSessions(projectId)
      .filter(
        (s) =>
          s.role === 'operator' &&
          (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval'),
      )
      .slice(0, 10)
      .map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        nodeId: s.nodeId,
        modelId: s.modelId,
        warning: this.activeWarnings.get(s.id)?.detail ?? null,
      }));
  }

  async dispatchOperatorFromCommander(input: {
    projectId: string;
    commanderSessionId: string;
    title: string;
    nodeId?: string;
    harnessId?: string;
    credentialId?: string;
    modelId?: string;
    permissionLevel?: PermissionLevel;
    reasoningEffort?: ReasoningEffort;
    tier?: ModelTier;
    preferOs?: 'windows' | 'linux' | 'darwin';
    prompt: string;
    repoId?: string;
    writeAccess?: EffectiveWriteAccess;
    /**
     * Targeted dispatch: a front Commander (no Goal Runner context) explicitly
     * binds this Operator to a Goal's integration branch. Omitted => unchanged
     * legacy behaviour.
     */
    goalId?: string;
  }): Promise<Session> {
    const project = this.db.getProject(input.projectId);
    if (!project) throw new Error(`Project not found: ${input.projectId}`);

    // Resolve the calling Commander early so Goal Mode can inherit `goalId`
    // and enforce Goal guardrails before any Operator/worktree is created.
    const commanderSession =
      (input.commanderSessionId ? this.db.getSession(input.commanderSessionId) : null) ??
      this.db.getCommanderSession(project.id);
    const callerGoalId = commanderSession?.goalId?.trim() || '';
    const requestedGoalId = input.goalId?.trim() || '';
    let goal: GoalDetail | null = null;
    if (callerGoalId) {
      goal = this.goalStore?.getGoalDetail(callerGoalId) ?? null;
      if (!goal) throw new Error(`Goal not found: ${callerGoalId}`);
      const guard = this.checkGoalDispatchGuardrails(callerGoalId);
      if (!guard.ok) {
        if (guard.code === 'context_watermark') {
          this.emitGoalRotationNeeded({
            goalId: callerGoalId,
            sessionId: goal.runnerSessionId ?? '',
            projectId: goal.projectId,
            contextTokens: guard.contextTokens ?? 0,
            utilization: guard.utilization ?? 0,
            reason: 'dispatch_blocked_hard_watermark',
          });
          throw new Error(
            `Goal Runner 上下文已达 85% 硬水位（≥102k），已触发无损轮转；请等待新 Runner 会话就绪后再派单。`,
          );
        }
        if (guard.code === 'budget_limit' || guard.code === 'consecutive_failures') {
          this.emitGoalCircuitBreaker({
            goalId: callerGoalId,
            projectId: goal.projectId,
            reason: guard.code,
            summary: guard.error ?? '触发 Goal 护栏熔断',
          });
        }
        throw new Error(guard.error || 'Goal 护栏检查未通过，禁止派单');
      }
    } else if (requestedGoalId) {
      // Commander-driven targeted dispatch (e.g. after `takeover`): the Goal is
      // usually `paused`, so the Runner guardrails do not apply — only terminal
      // Goals are refused. The Operator is bound to the Goal integration branch
      // and merges back into it (`mergeOperatorBranch` follows `op.goalId`).
      goal = this.goalStore?.getGoalDetail(requestedGoalId) ?? null;
      if (!goal) throw new Error(`Goal not found: ${requestedGoalId}`);
      if (goal.projectId !== project.id) {
        throw new Error(`Goal ${requestedGoalId} 不属于项目 ${project.id}，无法定向派单`);
      }
      if (goal.status === 'merged' || goal.status === 'aborted') {
        throw new Error(`Goal 当前状态为 ${goal.status}，无法定向派单`);
      }
    }

    // Explicit fields become hard `require*` constraints; anything omitted is
    // auto-selected by the multi-dimensional route scorer.
    const explicitCredentialId = input.credentialId?.trim() || '';
    const explicitHarnessId = input.harnessId?.trim() || '';
    const explicitModelId = input.modelId?.trim() || '';
    let explicitNodeId = input.nodeId?.trim() || '';
    if (!explicitNodeId && explicitHarnessId) {
      explicitNodeId = this.db.getHarnessNodeId(explicitHarnessId);
    }

    // Never dispatch to a node that is disabled by the user or currently offline.
    if (explicitNodeId) {
      const explicitNode = this.db.getNode(explicitNodeId);
      const dispatchError = nodeDispatchError(explicitNode);
      if (dispatchError) throw new Error(dispatchError);
      assertNodeMountedForProject(explicitNode, project.id);
    }

    const ctx = this.buildRoutingContext(project.id);
    let candidateHarnesses = ctx.harnesses;
    if (explicitCredentialId) {
      const matchingHarnessIds = new Set(
        ctx.harnessConfigs
          .filter(
            (h) =>
              h.preferredCredentialId === explicitCredentialId ||
              h.credentialId === explicitCredentialId ||
              (explicitModelId
                ? h.models.some((m) => m.id === explicitModelId && m.credentialId === explicitCredentialId)
                : h.models.some((m) => m.credentialId === explicitCredentialId)),
          )
          .map((h) => h.id),
      );
      candidateHarnesses = ctx.harnesses.filter((h) => matchingHarnessIds.has(h.id));
      if (candidateHarnesses.length === 0) {
        const poolCfg = this.db.getOperatorPoolConfig();
        if (poolCfg.configured && explicitModelId) {
          const anyCredHarness = ctx.harnessConfigs.find(
            (h) =>
              (h.preferredCredentialId === explicitCredentialId || h.credentialId === explicitCredentialId) &&
              h.models.some((m) => m.id === explicitModelId),
          );
          if (anyCredHarness && !this.db.isRouteEnabledInOperatorPool(anyCredHarness.id, explicitModelId, explicitCredentialId)) {
            throw new Error(
              `凭据 ${explicitCredentialId} 下的模型 ${explicitModelId} 已被 Operator 派发池禁用或未加入池中，禁止派单。`,
            );
          }
        }
        throw new Error(
          `未找到绑定凭据「${explicitCredentialId}」且当前可用的引擎路由${explicitModelId ? `（modelId=${explicitModelId}）` : ''}，请检查凭据状态、节点在线状态与 Operator 派发池配置。`,
        );
      }
    }
    const routeRequest: RouteRequest = {
      tier: input.tier ?? null,
      preferOs: input.preferOs ?? null,
      requireNodeId: explicitNodeId || null,
      requireHarnessId: explicitHarnessId || null,
      requireModelId: explicitModelId || null,
      permissionLevel: input.permissionLevel ?? (input.writeAccess === 'readonly' ? 'read-only' : undefined),
      projectId: project.id,
    };
    const picked = pickBestRoute(ctx.nodes, candidateHarnesses, ctx.activeLoad, this.routeHealth, routeRequest);

    let harnessId = explicitHarnessId;
    let nodeId = explicitNodeId;
    let modelId = explicitModelId;
    if (picked.best) {
      harnessId = harnessId || picked.best.harnessId;
      nodeId = nodeId || picked.best.nodeId;
      modelId = modelId || picked.best.modelId;
    } else if (!harnessId || !nodeId) {
      if (explicitCredentialId && explicitModelId) {
        const poolCfg = this.db.getOperatorPoolConfig();
        const credHarness = ctx.harnessConfigs.find(
          (h) =>
            h.preferredCredentialId === explicitCredentialId ||
            h.credentialId === explicitCredentialId,
        );
        if (
          poolCfg.configured &&
          credHarness &&
          !this.db.isRouteEnabledInOperatorPool(credHarness.id, explicitModelId, explicitCredentialId)
        ) {
          throw new Error(
            `凭据 ${explicitCredentialId} 下的模型 ${explicitModelId} 已被 Operator 派发池禁用或未加入池中，禁止派单。`,
          );
        }
      }
      throw new Error(
        '无可用路由：当前没有满足条件的在线节点/引擎/模型，请检查节点状态，或显式指定 nodeId/harnessId/modelId。',
      );
    }

    if (!harnessId) harnessId = 'claude-code';
    if (!nodeId) nodeId = this.db.getHarnessNodeId(harnessId) || this.localNodeId;
    assertNodeMountedForProject(this.db.getNode(nodeId), project.id);

    const harnesses = this.db.listHarnesses(project.id);
    const harness = harnesses.find((h) => h.id === harnessId);
    if (!harness) {
      throw new Error(`引擎不存在或已被删除：${harnessId}`);
    }
    if (
      explicitCredentialId &&
      harness.preferredCredentialId !== explicitCredentialId &&
      harness.credentialId !== explicitCredentialId &&
      !harness.models.some((m) => m.credentialId === explicitCredentialId && (!modelId || m.id === modelId))
    ) {
      throw new Error(
        `引擎「${harness.name}」（${harness.id}）未绑定凭据「${explicitCredentialId}」，禁止跨凭据派单。`,
      );
    }
    // Hard gate (1): the target engine itself must be dispatchable right now —
    // enabled and bound to an enabled online node (same 口径 as
    // getCapabilitiesSnapshot / list_nodes_and_capabilities).
    if (!harness.enabled) {
      throw new Error(`引擎「${harness.name}」已停用，禁止派单，请先在「设置 → 引擎」中启用。`);
    }
    if (harness.availability !== 'available') {
      const reason = harness.unavailableReason ? `（${harness.unavailableReason}）` : '';
      throw new Error(`引擎「${harness.name}」当前不可用${reason}，禁止派单。`);
    }
    // Hard gate (2): the locked (harnessId, modelId) must belong to the Operator
    // dispatch pool — model enabled, and for SDK engines additionally backed by
    // an enabled credential holding an effective key on a matching-protocol
    // endpoint (a legacy direct key only counts while the credential center is
    // empty, which usableHarnessModels already encodes).
    const poolModels = this.usableHarnessModels(harness);
    const poolMatch = modelId ? poolModels.find((m) => m.id === modelId) : undefined;
    const resolvedModelId = poolMatch?.id ?? (modelId ? undefined : poolModels[0]?.id);
    if (!resolvedModelId) {
      const poolCfg = this.db.getOperatorPoolConfig();
      const modelRecord = modelId ? harness.models.find((m) => m.id === modelId) : undefined;
      const modelCredId =
        explicitCredentialId ||
        modelRecord?.credentialId ||
        harness.credentialId ||
        harness.preferredCredentialId ||
        null;
      if (
        poolCfg.configured &&
        modelId &&
        modelRecord?.enabled &&
        !this.db.isRouteEnabledInOperatorPool(harness.id, modelId, modelCredId)
      ) {
        throw new Error(
          `模型 ${modelId}（harness=${harness.id}${modelCredId ? `, credentialId=${modelCredId}` : ''}）已被 Operator 派发池禁用或未加入池中，禁止派单。`,
        );
      }
      const enabledModels = harness.models.filter((m) => m.enabled);
      const credentialBacked =
        harness.mode === 'sdk' &&
        enabledModels.length > 0 &&
        this.credentialBackedModelIdsForAdapter(harness.adapterId) !== null;
      if (credentialBacked) {
        throw new Error(
          `模型 ${modelId || '（未指定）'} 缺少可用凭据支撑，禁止派单：请在「设置 → 凭据中心」中配置已启用、含有效 API Key 且开放匹配协议端点的凭据。`,
        );
      }
      throw new Error(
        `模型 ${modelId || '（未指定）'} 尚未加入 Operator 可派发模型池，请先在「设置 → Operator 配置」中添加。`,
      );
    }
    modelId = resolvedModelId;
    // Inherit Commander's permission level (global permission) by default
    const globalDefaults = this.db.getCommanderDefaults();
    const permissionLevel = resolveOperatorPermissionLevel({
      permissionLevel: input.permissionLevel,
      writeAccess: input.writeAccess,
      fallback: commanderSession?.permissionLevel ?? globalDefaults.permissionLevel,
    });
    const reasoningEffort: ReasoningEffort = resolveEffectiveReasoningEffort(
      input.reasoningEffort,
      poolMatch,
      this.resolveBackingCredentialModel(harness.adapterId, harness.mode, resolvedModelId),
    );

    const existingOps = this.db.listProjectSessions(project.id).filter((s) => s.role === 'operator');
    const opNum = String(existingOps.length + 1).padStart(2, '0');
    const opId = `op-${opNum}-${Date.now().toString(36).slice(-3)}`;

    let worktreePath = project.repoPath;
    let branch = project.defaultBranch;
    let baseBranch = goal ? goal.integrationBranch : project.defaultBranch;
    const nodeConn = this.db.getNodeConnection(nodeId);
    const isGlobalProject = project.id === GLOBAL_PROJECT_ID || project.isGlobal === true;
    let target: ReturnType<typeof resolveOperatorWorkspaceTarget> | undefined;
    // True only for a Commander-driven dispatch that explicitly names a Goal.
    const targetedGoal = Boolean(goal) && !callerGoalId && Boolean(requestedGoalId);

    if (isGlobalProject) {
      if (targetedGoal) {
        throw new Error('通用任务没有 Git 仓库，无法定向派单到 Goal 集成分支。');
      }
      // Pelican Assistant's general tasks have no git repo: give each Operator
      // its own isolated task directory and non-empty virtual branch labels so
      // parallel Operators never step on each other's files.
      const taskDir = path.join(project.repoPath, 'tasks', opId);
      fs.mkdirSync(taskDir, { recursive: true });
      worktreePath = taskDir;
      branch = `global/${opId}`;
      baseBranch = 'global';
      if (nodeConn?.kind === 'remote') {
        // Sync only the isolated task directory (never the whole global dir).
        const synced = await syncWorkspaceToRemote(
          nodeConn.endpoint,
          nodeConn.authToken,
          project.id,
          taskDir,
          'global',
          opId,
        );
        worktreePath = synced.cwd;
      }
    } else {
      const requestedRepoId =
        input.repoId?.trim() ||
        (goal && project.workspaceType === 'multi-git' ? goal.baseRepoId ?? undefined : undefined);
      target = resolveOperatorWorkspaceTarget(project, {
        repoId: requestedRepoId,
        writeAccess: input.writeAccess,
        permissionLevel,
      });
      if (nodeConn?.kind === 'remote' && !target.useWorktree) {
        throw new Error(
          target.needsShadowGit
            ? '无 Git 工作区写任务暂仅支持在本地节点执行（需本地影子快照与写锁保护）。'
            : '远端节点暂仅支持 Git 仓库派单；只读跨仓或无 Git 工作区请在本地节点执行。',
        );
      }

      if (targetedGoal && goal) {
        // Make sure the Goal integration branch / worktree exists before the
        // Operator worktree is branched off it (a Goal taken over before its
        // first start may not have one yet).
        const goalRepoPath = target.gitRootPath ?? target.cwd;
        if (!target.useWorktree || !(await isGitRepo(goalRepoPath))) {
          throw new Error(
            `Goal ${goal.id} 定向派单需要 Git 仓库与集成分支，当前工作区不支持。`,
          );
        }
        try {
          const wt = await ensureGoalIntegrationWorktree({
            repoPath: goalRepoPath,
            worktreesDir: path.join(this.worktreesRoot, project.id),
            goalId: goal.id,
            slug: goal.title,
            baseBranch: goal.baseBranch?.trim() || target.baseBranch,
            ...(goal.integrationBranch ? { integrationBranch: goal.integrationBranch } : {}),
          });
          if (
            wt.branch !== goal.integrationBranch ||
            wt.worktreePath !== (goal.integrationWorktreePath ?? null)
          ) {
            this.goalStore?.updateGoal(goal.id, {
              integrationBranch: wt.branch,
              integrationWorktreePath: wt.worktreePath,
            });
            goal = { ...goal, integrationBranch: wt.branch, integrationWorktreePath: wt.worktreePath };
          }
        } catch (err) {
          throw new Error(
            `无法确保 Goal 集成分支/worktree：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      worktreePath = target.cwd;
      baseBranch = goal ? goal.integrationBranch : target.baseBranch;
      branch = baseBranch;

      if (target.useWorktree) {
        if (nodeConn?.kind === 'remote') {
          const synced = await syncWorkspaceToRemote(
            nodeConn.endpoint,
            nodeConn.authToken,
            project.id,
            target.gitRootPath!,
            baseBranch,
            opId,
            target.repoKey,
          );
          worktreePath = synced.cwd;
          branch = synced.branch;
        } else if (target.gitRootPath && (await isGitRepo(target.gitRootPath))) {
          try {
            const wt = await ensureWorktree({
              repoPath: target.gitRootPath,
              sessionId: opId,
              slug: input.title,
              baseBranch,
              worktreesRoot: path.join(this.worktreesRoot, project.id),
              ...(goal ? { strictBaseBranch: true } : {}),
            });
            worktreePath = wt.worktreePath;
            branch = wt.branch;
          } catch (err) {
            if (goal) {
              throw new Error(
                `无法基于 Goal 集成分支 "${goal.integrationBranch}" 创建 Operator worktree: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
            console.warn('[orchestrator] Worktree creation skipped, using repoPath directly:', err);
          }
        }
      } else {
        branch = target.workspaceType === 'no-git' ? `no-git/${opId}` : `readonly/${opId}`;
      }
    }

    const op = this.db.createSession({
      id: opId,
      projectId: project.id,
      goalId: goal ? goal.id : null,
      role: 'operator',
      parentSessionId: input.commanderSessionId || null,
      title: input.title,
      nodeId,
      harnessId,
      modelId,
      branch,
      baseBranch,
      worktreePath,
      permissionLevel,
      reasoningEffort,
      status: 'queued',
      ...(target?.targetRepoId ? { repoId: target.targetRepoId } : {}),
      ...(target?.gitRootPath ? { repoRoot: target.gitRootPath } : {}),
    });

    this.broadcast({ type: 'session.updated', session: op });
    const commanderId = input.commanderSessionId?.trim();
    if (commanderId) {
      this.resilience.registerSession({ sessionId: commanderId, projectId: project.id });
      this.resilience.recordSideEffect(commanderId, {
        tool: 'dispatch_operator',
        operatorId: op.id,
        summary: input.title,
      });
    }
    await this.sendUserMessage(op.id, input.prompt, undefined, { source: 'commander' });
    return this.db.getSession(op.id)!;
  }

  /**
   * Lightweight metadata for every normal project, with the summary auto-extracted
   * (and cached back to the DB) on first use. Exposed to the global-chat bridge so
   * it can judge whether a scattered task precisely belongs to a project.
   */
  listProjectsMetadata(): ProjectMetadataWithCommander[] {
    return this.db.listProjects().map((p) => {
      let summary = p.summary ?? null;
      let aliases = p.aliases ?? [];
      if (!summary) {
        const extracted = extractProjectSummary(p.repoPath);
        if (extracted.summary || extracted.aliases.length > 0) {
          const updated = this.db.updateProjectMetadata(p.id, {
            summary: extracted.summary,
            aliases: extracted.aliases.length > 0 ? extracted.aliases : aliases,
          });
          if (updated) {
            summary = updated.summary ?? null;
            aliases = updated.aliases ?? [];
          }
        }
      }
      const commander = this.db.getCommanderSession(p.id);
      return {
        id: p.id,
        name: p.name,
        repoPath: p.repoPath,
        defaultBranch: p.defaultBranch,
        summary: summary ?? null,
        aliases,
        activeOperators: this.db.countProjectActiveOperators(p.id),
        commanderStatus: mapCommanderStatus(commander?.status),
        memorySummary: summarizeMemorySnapshot(p.memorySnapshot),
      };
    });
  }

  /**
   * Read-only snapshot of a project's Commander state for the Pelican Assistant:
   * status, in-flight Operators, and the last few compact user/assistant messages.
   * Refuses the global project itself and unknown projects.
   */
  async inspectProjectCommander(
    projectId: string,
    options: { recentMessages?: number } = {},
  ): Promise<{
    projectId: string;
    projectName: string;
    defaultBranch: string;
    commanderSessionId: string | null;
    commanderStatus: CommanderSummaryStatus;
    activeOperatorsSummary: ActiveOperatorSummaryItem[];
    recentMessages: CommanderRecentMessage[];
  }> {
    if (projectId === GLOBAL_PROJECT_ID) {
      throw new Error('不能查看全局对话自身的 Commander');
    }
    const project = this.db.getProject(projectId);
    if (!project) throw new Error(`项目不存在：${projectId}`);
    if (project.isGlobal) {
      throw new Error('不能查看全局对话自身的 Commander');
    }
    const commander = this.db.getCommanderSession(projectId);
    const events = commander ? this.db.listSessionEvents(commander.id) : [];
    return {
      projectId: project.id,
      projectName: project.name,
      defaultBranch: project.defaultBranch,
      commanderSessionId: commander?.id ?? null,
      commanderStatus: mapCommanderStatus(commander?.status),
      activeOperatorsSummary: this.summarizeActiveOperators(project.id),
      recentMessages: summarizeCommanderRecentMessages(events, options.recentMessages),
    };
  }

  /**
   * Hand a task from the global chat to a specific project Commander.
   *
   * Server-side hard gate: `userConfirmed` must be exactly `true`, otherwise the
   * dispatch is rejected (never auto-forward without explicit user consent).
   * Reuses the project Commander's current session; when it is already running the
   * message is queued (FIFO) and `queued: true` is reported.
   */
  async dispatchToProjectCommander(
    projectId: string,
    prompt: string,
    options: { userConfirmed?: boolean } = {},
  ): Promise<{ projectId: string; projectName: string; commanderSessionId: string; queued: boolean }> {
    if (options.userConfirmed !== true) {
      throw new Error('分发前必须先经用户明确确认（userConfirmed 必须为 true）');
    }
    if (projectId === GLOBAL_PROJECT_ID) {
      throw new Error('不能将任务分发给全局对话自身');
    }
    const project = this.db.getProject(projectId);
    if (!project) throw new Error(`目标项目不存在：${projectId}`);

    const commander = this.db.ensureCommanderSession(project);
    const taskPreview = compactPelicanText(prompt, PELICAN_CALLBACK_PREVIEW_MAX_LEN);
    // Transitive source routing: a cross-project delegation always happens inside
    // the global Pelican Assistant's running turn, so the receipt must go back to
    // the channel that ask originally came from (local asks stay local).
    const pelican = this.db.getCommanderSession(GLOBAL_PROJECT_ID);
    const originReplyChannel = pelican
      ? this.activeReplyChannelBySession.get(pelican.id)
      : undefined;
    const result = await this.sendUserMessage(commander.id, prompt, undefined, {
      mode: 'queue',
      source: 'user',
      pelicanCallback: {
        projectId: project.id,
        projectName: project.name,
        taskPreview,
        ...(originReplyChannel ? { replyChannel: originReplyChannel } : {}),
      },
    });
    return {
      projectId: project.id,
      projectName: project.name,
      commanderSessionId: commander.id,
      queued: result.queued === true,
    };
  }

  /**
   * Push a compact progress receipt to the global Pelican Assistant for a
   * delegated project Commander task. Tracking persists across follow-up
   * Commander rounds until the project's in-flight Operators reach zero, the
   * idle TTL expires, or the push cap is hit (prevents loops and leaks).
   */
  private async maybePushPelicanCallback(
    session: Session,
    outcome: { isError: boolean; fallbackText?: string },
  ): Promise<void> {
    const sessionId = session.id;
    const ctx = this.activePelicanCallbackBySession.get(sessionId);
    if (!ctx) return;

    // Explicit loop guard: only project Commanders may push upstream.
    if (session.projectId === GLOBAL_PROJECT_ID || session.role !== 'commander') {
      this.activePelicanCallbackBySession.delete(sessionId);
      return;
    }

    const now = this.nowMs();
    // Idle TTL / hard push cap: drop stale tracking so loops & leaks are impossible.
    if (
      now - ctx.lastActivityAt > PELICAN_CALLBACK_TTL_MS ||
      ctx.pushCount >= PELICAN_CALLBACK_MAX_PUSHES
    ) {
      this.activePelicanCallbackBySession.delete(sessionId);
      return;
    }

    // Project disappeared while tracked: drop the orphan context.
    if (!this.db.getProject(ctx.projectId)) {
      this.activePelicanCallbackBySession.delete(sessionId);
      return;
    }

    const pelican = this.db.getCommanderSession(GLOBAL_PROJECT_ID);
    if (!pelican) {
      this.activePelicanCallbackBySession.delete(sessionId);
      return;
    }

    let summarySource = outcome.fallbackText ?? '';
    if (!outcome.isError) {
      const events = this.db.listSessionEvents(sessionId);
      for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if (ev.type === 'assistant_msg') {
          summarySource = typeof ev.payload.text === 'string' ? ev.payload.text : summarySource;
          break;
        }
      }
    }
    const compactSummary = compactPelicanText(summarySource, PELICAN_CALLBACK_SUMMARY_MAX_LEN);
    const activeCount = this.db.countProjectActiveOperators(ctx.projectId);

    let statusLabel: string;
    let finalize = false;

    if (!ctx.initialPushed) {
      // First round: immediate acceptance/completion receipt.
      ctx.initialPushed = true;
      ctx.pushCount += 1;
      ctx.lastActivityAt = now;
      ctx.lastPushedHash = pelicanSummaryHash(summarySource);
      if (activeCount === 0) {
        // Single-round completion: this is already the final receipt.
        statusLabel = `本轮回复完成（项目在途 Operator: ${activeCount}）`;
        finalize = true;
      } else {
        statusLabel = `已接单并派发，执行中（项目在途 Operator: ${activeCount}）`;
      }
    } else if (activeCount === 0) {
      // All in-flight Operators finished: always push the final closure receipt.
      ctx.pushCount += 1;
      ctx.lastActivityAt = now;
      ctx.lastPushedHash = pelicanSummaryHash(summarySource);
      statusLabel = `已全部完成（项目在途 Operator: ${activeCount}）`;
      finalize = true;
    } else {
      const shouldPush = shouldPushIntermediatePelicanCallback({
        isError: outcome.isError,
        text: summarySource,
        lastPushedHash: ctx.lastPushedHash,
      });
      if (!shouldPush) {
        // Normal intermediate progress: stay silent, just refresh activity.
        ctx.lastActivityAt = now;
        return;
      }
      ctx.pushCount += 1;
      ctx.lastActivityAt = now;
      ctx.lastPushedHash = pelicanSummaryHash(summarySource);
      statusLabel = outcome.isError
        ? `阶段回执：执行异常（项目在途 Operator: ${activeCount}）`
        : `阶段回执：待决策/需关注（项目在途 Operator: ${activeCount}）`;
    }

    // Finalize/close before any await so a concurrent completion cannot double-push.
    if (finalize) this.activePelicanCallbackBySession.delete(sessionId);

    const callbackText = [
      `[系统事件 · 来自项目「${ctx.projectName}」Commander 的进展回执]`,
      `- 项目 ID: ${ctx.projectId}`,
      `- 委派摘要: ${ctx.taskPreview}`,
      `- 状态: ${statusLabel}`,
      `- 最新结论摘要:`,
      compactSummary,
      `请结合以上精简回执向用户简要汇报该项目的进展或待决策项；如需进一步查看上下文可调用 inspect_project_commander。`,
    ].join('\n');

    try {
      await this.sendUserMessage(pelican.id, callbackText, undefined, {
        mode: 'queue',
        source: 'system',
        // Keep the receipt's wake turn source-routed: a Feishu-originated
        // delegation reports back to Feishu, a local one never touches Feishu.
        ...(ctx.replyChannel ? { replyChannel: ctx.replyChannel } : {}),
      });
    } catch (err) {
      console.warn('[orchestrator] Failed to push Pelican callback:', err);
    }
  }

  /**
   * Whether a completion receipt was already consumed by the Commander. Once a
   * terminal Operator result has been read, further receipts for it are dropped
   * — a buffered or duplicated `turn_completed` may bump `updatedAt`, so the
   * timestamp cannot be used to tell a duplicate from a new completion. The
   * record is cleared as soon as the Operator leaves the terminal states (i.e.
   * it is re-run), so a genuine new completion is delivered normally.
   */
  private isOperatorCompletionConsumed(operatorId: string): boolean {
    if (!this.consumedOperatorCompletions.has(operatorId)) return false;
    const live = this.db.getSession(operatorId);
    if (!live || !OPERATOR_TERMINAL_STATUSES.has(live.status)) {
      this.consumedOperatorCompletions.delete(operatorId);
      return false;
    }
    return true;
  }

  /**
   * Record that the Commander has already read a terminal Operator result, so
   * any pending/delayed completion receipt for it is skipped. Non-terminal
   * Operators have no completion to consume and clear any stale record.
   */
  private markOperatorCompletionConsumed(session: Session): void {
    if (session.role !== 'operator') return;
    if (!OPERATOR_TERMINAL_STATUSES.has(session.status)) {
      this.consumedOperatorCompletions.delete(session.id);
      return;
    }
    this.consumedOperatorCompletions.add(session.id);
  }

  async inspectOperator(
    operatorId: string,
    options: { recentMessages?: number; includeDiff?: boolean; file?: string } = {},
  ) {
    const op = this.db.getSession(operatorId);
    if (!op) throw new Error(`Operator not found: ${operatorId}`);

    // Reading a finished Operator through inspect_operator consumes its
    // completion: any still-buffered/delayed receipt for it must not wake the
    // Commander a second time. That includes receipts already sitting in the
    // Commander's pending-wakeup queue (queued while the Commander was busy),
    // which are trimmed/dropped right here.
    this.markOperatorCompletionConsumed(op);
    this.pruneConsumedCommanderWakeups();

    let diff = op.diff;
    const nodeConn = this.db.getNodeConnection(op.nodeId);
    if (nodeConn?.kind === 'remote') {
      const remoteRes = await fetchRemoteSessionDiff(nodeConn.endpoint, nodeConn.authToken, op.id);
      diff = remoteRes.diff;
      this.db.updateSession(op.id, { diff });
      this.broadcast({ type: 'session.diff', sessionId: op.id, branch: op.branch, diff });
    } else if (op.worktreePath && fs.existsSync(op.worktreePath)) {
      const opProject = this.db.getProject(op.projectId);
      const isGlobalProject = opProject?.id === GLOBAL_PROJECT_ID || opProject?.isGlobal === true;
      if (opProject && !isGlobalProject && opProject.workspaceType === 'no-git') {
        diff = await this.resolveNoGitSessionDiff(opProject, op);
      } else if (opProject?.workspaceType === 'multi-git') {
        const gitRoot = resolveSessionGitRoot(opProject, op);
        diff = gitRoot ? await computeWorktreeDiff(op.worktreePath, op.baseBranch) : [];
      } else {
        const isNonGitProject = isGlobalProject || !(await isGitRepo(op.worktreePath));
        if (isNonGitProject && !isGlobalProject && resolveEffectiveWriteAccess({ permissionLevel: op.permissionLevel }) !== 'write') {
          // Readonly Operator on a plain directory: nothing was modified.
          diff = [];
        } else {
          diff = isNonGitProject
            ? collectDirectoryFileEntries(op.worktreePath)
            : await computeWorktreeDiff(op.worktreePath, op.baseBranch);
        }
      }
      this.db.updateSession(op.id, { diff });
      this.broadcast({ type: 'session.diff', sessionId: op.id, branch: op.branch, diff });
    }

    // Compact live progress so the Commander can watch a running Operator without
    // pulling the full (verbose) event log.
    const events = this.db.listSessionEvents(op.id);
    const liveProgress = summarizeOperatorLiveProgress(op.status, events);
    const recentMessages = summarizeOperatorRecentMessages(events, options.recentMessages);

    const base = {
      id: op.id,
      title: op.title,
      status: op.status,
      projectId: op.projectId,
      parentSessionId: op.parentSessionId ?? null,
      nodeId: op.nodeId,
      harnessId: op.harnessId,
      modelId: op.modelId,
      branch: op.branch,
      repoId: op.repoId ?? null,
      summary: summarizeOperatorError(op.summary ?? '', 800),
      usage: op.usage,
      liveProgress,
      recentMessages,
      changedFiles: diff.map((d) => ({ file: d.file, kind: d.kind, add: d.add, del: d.del })),
    };

    if (options.includeDiff !== true) {
      return {
        ...base,
        diffOmitted: true,
        diffHint: '默认已省略 diff；如需查看请传 includeDiff: true（可配合 file 仅看单文件）。',
      };
    }

    const normalizeDiffPath = (value: string): string =>
      value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const fileFilter = options.file?.trim();
    const selectedDiff = fileFilter
      ? diff.filter((entry) => normalizeDiffPath(entry.file) === normalizeDiffPath(fileFilter))
      : diff;

    const maxDiffLines = 250;
    const totalLines = selectedDiff.reduce((sum, entry) => sum + entry.lines.length, 0);
    let returnedDiff = selectedDiff;
    let diffTruncated = false;
    if (totalLines > maxDiffLines) {
      let remaining = maxDiffLines;
      returnedDiff = [];
      for (const entry of selectedDiff) {
        if (remaining <= 0) break;
        if (entry.lines.length <= remaining) {
          returnedDiff.push(entry);
          remaining -= entry.lines.length;
        } else {
          returnedDiff.push({ ...entry, lines: entry.lines.slice(0, remaining) });
          remaining = 0;
        }
      }
      diffTruncated = true;
    }

    return {
      ...base,
      diff: returnedDiff,
      ...(diffTruncated
        ? {
            diffTruncated: true,
            diffHint: 'diff 已按总行数 250 行上限截断；请传 file 参数按单文件查看完整 diff。',
          }
        : {}),
    };
  }

  async mergeOperatorBranch(params: {
    operatorId: string;
    commitMessage?: string;
  }): Promise<{ ok: boolean; merge?: MergeRecord; error?: string }> {
    const op = this.db.getSession(params.operatorId);
    if (!op) return { ok: false, error: `Operator not found: ${params.operatorId}` };
    const project = this.db.getProject(op.projectId);
    if (!project) return { ok: false, error: 'Project not found' };

    // Pelican Assistant's general tasks are not Git branches — never fake-merge
    // them via the legacy `branch === defaultBranch` no-op path.
    if (project.id === GLOBAL_PROJECT_ID || project.isGlobal === true) {
      throw new Error('鹈鹕助理通用任务不使用 Git 分支，不支持分支合并');
    }
    if (project.workspaceType === 'no-git') {
      return {
        ok: false,
        error: '无 Git 工作区直接原地修改并通过影子快照管理，不支持 Git 分支合并；如需撤销请使用回滚操作。',
      };
    }

    const gitRoot = project.workspaceType === 'multi-git' ? resolveSessionGitRoot(project, op) : null;
    if (project.workspaceType === 'multi-git' && !gitRoot) {
      return { ok: false, error: '只读或未绑定子仓库的 Operator 不支持分支合并。' };
    }
    const mergeRepoPath = gitRoot?.repoPath ?? project.repoPath;

    // Goal Operators merge into the Goal integration branch inside its dedicated worktree.
    const goal = op.goalId && this.goalStore ? this.goalStore.getGoal(op.goalId) : null;
    if (op.goalId && !goal) {
      return { ok: false, error: `Goal not found: ${op.goalId}` };
    }
    const targetBranch = goal
      ? goal.integrationBranch
      : gitRoot
        ? gitRoot.defaultBranch.trim()
        : project.defaultBranch.trim();
    const isGoalIntegrationTarget = Boolean(goal) && /^sa\/goal-/.test(targetBranch);

    // Main-branch protection: hard-block merging into any branch whose name
    // contains main/master (e.g. main, master, release/main, prod-master, MAIN)
    // unless explicitly disabled. `sa/goal-*` integration branches are exempt.
    if (
      !isGoalIntegrationTarget &&
      project.protectMainBranch !== false &&
      /(?:main|master)/i.test(targetBranch)
    ) {
      throw new Error(
        `当前已开启主分支保护，禁止任何 Agent 向包含 main / master 字样的分支（${targetBranch}）合入；请先在右侧切换工作目标分支或关闭主分支保护。`,
      );
    }

    if (op.branch === targetBranch) {
      const updated = this.db.updateSession(op.id, { status: 'merged' })!;
      this.broadcast({ type: 'session.updated', session: updated });
      return { ok: true };
    }

    const nodeConn = this.db.getNodeConnection(op.nodeId);
    const commitMessage = params.commitMessage || `merge(${op.id}): ${op.title}`;
    const targetWorktreePath = goal?.integrationWorktreePath ?? null;
    if (goal && !targetWorktreePath) {
      return { ok: false, error: 'Goal 集成 worktree 不存在，无法合入集成分支' };
    }

    const res =
      nodeConn?.kind === 'remote'
        ? await exportAndMergeRemoteChanges({
            endpoint: nodeConn.endpoint,
            token: nodeConn.authToken,
            sessionId: op.id,
            localRepoPath: mergeRepoPath,
            targetBranch,
            commitMessage,
            ...(targetWorktreePath ? { targetWorktreePath } : {}),
          })
        : await mergeBranchIntoTarget({
            repoPath: mergeRepoPath,
            sourceBranch: op.branch,
            targetBranch,
            worktreePath: op.worktreePath,
            ...(targetWorktreePath ? { targetWorktreePath } : {}),
            commitMessage,
          });

    if (!res.merged) {
      return { ok: false, error: res.error || 'Merge failed' };
    }

    const merge = this.db.createMerge({
      projectId: project.id,
      operatorSessionId: op.id,
      sourceBranch: op.branch,
      targetBranch,
      commitSha: res.commitSha,
      ...(op.repoId ? { repoId: op.repoId } : {}),
    });

    const updated = this.db.updateSession(op.id, { status: 'merged' })!;
    this.broadcast({ type: 'session.updated', session: updated });
    const parentCommanderId = op.parentSessionId?.trim();
    if (parentCommanderId) {
      this.resilience.registerSession({ sessionId: parentCommanderId, projectId: project.id });
      this.resilience.recordSideEffect(parentCommanderId, {
        tool: 'merge_operator_branch',
        operatorId: op.id,
        summary: `${op.branch} → ${targetBranch}`,
        branch: op.branch,
      });
    }

    const ev = this.db.appendSessionEvent({
      sessionId: op.id,
      type: 'merged',
      payload: {
        commitSha: res.commitSha,
        sourceBranch: op.branch,
        targetBranch,
      },
    });
    this.broadcast({ type: 'session.event', sessionId: op.id, event: ev });

    this.broadcast({
      type: 'notification',
      title: `Commander 已自动合并 ${op.id}`,
      body: `${op.title} (${op.branch} → ${targetBranch}, ${res.commitSha})`,
      tag: `merge-${op.id}`,
      sessionId: op.parentSessionId ?? op.id,
    });

    return { ok: true, merge };
  }

  /**
   * Delete an Operator session: only Operator roles are removable. If it is
   * running, stop it safely first; then drain in-memory queues, release the
   * isolated worktree (keeping un-merged branches to avoid losing code), and
   * finally delete the DB record (events/approvals cascade).
   */
  async deleteOperatorSession(
    sessionId: string,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: '会话不存在' };
    if (session.role !== 'operator') {
      return { ok: false, status: 400, error: '仅允许删除 Operator 会话，Commander 会话不可删除' };
    }
    this.releaseSessionWriteLock(sessionId);
    const project = this.db.getProject(session.projectId);

    if (session.status === 'running' || session.status === 'queued' || session.status === 'waiting_approval') {
      this.cancelSession(sessionId);
    }

    for (const item of this.sessionQueues.get(sessionId) ?? []) {
      this.queuedPelicanCallbacks.delete(item.id);
    }
    // Clear in-memory queue and transient streaming state.
    this.sessionQueues.delete(sessionId);
    this.activeTurnCount.delete(sessionId);
    this.activePelicanCallbackBySession.delete(sessionId);
    this.activeReplyChannelBySession.delete(sessionId);
    this.activeTextBuffer.delete(sessionId);
    this.pendingDeltaBatch.delete(sessionId);
    const deltaTimer = this.deltaTimers.get(sessionId);
    if (deltaTimer) {
      clearTimeout(deltaTimer);
      this.deltaTimers.delete(sessionId);
    }
    this.pendingInterruptCancels.delete(sessionId);
    this.manualCancelPending.delete(sessionId);
    this.compactingSessions.delete(sessionId);
    this.watchdog.disarm(sessionId);
    this.watchdogTimedOutSessions.delete(sessionId);
    this.stopOperatorPatrol(sessionId);

    // Release the isolated worktree/branch, but never touch the main repo dir.
    if (project && session.worktreePath) {
      const nodeConn = this.db.getNodeConnection(session.nodeId);
      if (nodeConn?.kind === 'remote') {
        console.warn(
          `[orchestrator] Skipping remote worktree cleanup on local host: sessionId=${sessionId}, nodeId=${session.nodeId}`,
        );
      } else {
        const gitRoot = resolveSessionGitRoot(project, session)?.repoPath ?? project.repoPath;
        if (
          session.worktreePath !== project.repoPath &&
          session.worktreePath !== gitRoot &&
          validateManagedWorktreePath(gitRoot, session.worktreePath)
        ) {
          try {
            await removeWorktreeAndOptionalBranch(gitRoot, session.worktreePath, session.branch);
          } catch (err) {
            console.warn('[orchestrator] Failed to release operator worktree:', err);
          }
        } else {
          console.warn(
            `[orchestrator] Refusing to delete unmanaged operator path: sessionId=${sessionId}, worktreePath=${session.worktreePath}`,
          );
        }
      }
    }

    this.sessionPromptCache.delete(sessionId);
    this.db.deleteSession(sessionId);
    this.broadcastProjectsUpdated();
    return { ok: true };
  }

  async revertMerge(mergeId: string): Promise<{ ok: boolean; revertSha?: string; error?: string }> {
    const rec = this.db.getMerge(mergeId);
    if (!rec) return { ok: false, error: 'Merge record not found' };
    const project = this.db.getProject(rec.projectId);
    if (!project) return { ok: false, error: 'Project not found' };
    try {
      const revertRepoPath =
        project.workspaceType === 'multi-git' && rec.repoId
          ? (resolveSessionGitRoot(project, { repoId: rec.repoId })?.repoPath ?? project.repoPath)
          : project.repoPath;
      const revertSha = await revertMergeCommit(revertRepoPath, rec.commitSha);
      this.db.markMergeReverted(mergeId);
      return { ok: true, revertSha };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async rollbackNoGitSession(
    sessionId: string,
  ): Promise<{
    ok: boolean;
    status?: number;
    baselineRef?: string;
    restoredFiles?: string[];
    error?: string;
  }> {
    const session = this.db.getSession(sessionId);
    if (!session) return { ok: false, status: 404, error: '会话不存在' };
    const project = this.db.getProject(session.projectId);
    if (!project) return { ok: false, status: 404, error: '项目不存在' };
    if (project.workspaceType !== 'no-git') {
      return { ok: false, status: 400, error: '仅无 Git 工作区支持影子快照回滚。' };
    }
    if (session.status === 'running' || session.status === 'waiting_approval') {
      return { ok: false, status: 409, error: 'Operator 正在运行或等待审批，无法回滚工作区。' };
    }

    const releaseLock = this.writeLockManager.tryAcquire(
      project.id,
      `rollback:${sessionId}`,
      'shadow-rollback',
    );
    if (!releaseLock) {
      return {
        ok: false,
        status: 409,
        error: '当前有其他写任务正在操作该工作区，请稍后再回滚。',
      };
    }

    try {
      const beforeDiff = await this.shadowManager.computeSessionDiff(project, sessionId);
      const restoredFiles = beforeDiff.map((entry) => entry.file);
      const { baselineRef } = await this.shadowManager.rollbackSession(project, sessionId);
      const updatedSession = this.db.updateSession(sessionId, { diff: [] }) ?? {
        ...session,
        diff: [],
      };
      this.broadcast({ type: 'session.diff', sessionId, branch: session.branch, diff: [] });
      this.broadcast({ type: 'session.updated', session: updatedSession });
      return { ok: true, baselineRef, restoredFiles };
    } catch (err) {
      return { ok: false, status: 400, error: err instanceof Error ? err.message : String(err) };
    } finally {
      try {
        releaseLock();
      } catch (err) {
        console.warn('[orchestrator] Failed to release rollback write lock:', err);
      }
    }
  }

  /* ==================== APPROVALS ==================== */

  resolveApproval(approvalId: string, decision: ApprovalDecision): ApprovalRecord | null {
    const existing = this.db.getApproval(approvalId);
    if (!existing) return null;

    const status =
      decision === 'allow' ? 'allowed' : decision === 'allow_session' ? 'allowed_session' : 'denied';
    const resolved = this.db.resolveApproval(approvalId, status)!;

    const session = this.db.getSession(existing.sessionId);
    if (session) {
      const nextPerm = decision === 'allow_session' ? 'full-auto' : session.permissionLevel;
      const updated = this.db.updateSession(session.id, {
        status: 'running',
        permissionLevel: nextPerm,
      })!;
      // Approval resumes the same turn: re-arm its idle watchdog so a silent
      // hang after the tool continues to be caught.
      if (session.role === 'operator') this.watchdog.arm(session.id);
      this.broadcast({ type: 'session.updated', session: updated });

      const ev = this.db.appendSessionEvent({
        sessionId: session.id,
        type: 'approval_resolved',
        payload: { approvalId, decision, command: existing.command },
      });
      this.broadcast({ type: 'session.event', sessionId: session.id, event: ev });

      const adapterId = this.db.getHarnessAdapterId(session.harnessId);
      const nodeConn = this.db.getNodeConnection(session.nodeId);
      if (nodeConn?.kind === 'remote') {
        this.remoteNodes.sendApprovalResponse(session.nodeId, adapterId, session.id, approvalId, decision);
      } else {
        this.harnessManager.respondApproval(adapterId, session.id, approvalId, decision);
      }
    }

    this.broadcast({ type: 'approval.resolved', approval: resolved });
    this.broadcastProjectsUpdated();
    return resolved;
  }

  /* ==================== HARNESS EVENT HANDLER ==================== */

  private flushDeltaBatch(sessionId: string): void {
    const timer = this.deltaTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.deltaTimers.delete(sessionId);
    }
    const chunk = this.pendingDeltaBatch.get(sessionId);
    if (chunk) {
      this.pendingDeltaBatch.delete(sessionId);
      this.broadcast({ type: 'session.delta', sessionId, text: chunk });
    }
  }

  private async handleHarnessEvent(_harnessId: string, event: HarnessEvent): Promise<void> {
    if (event.type === 'probe_result') return;

    const sessionId = event.sessionId;
    if (!sessionId) return;

    // Terminal turn events end the ephemeral ticket's lifetime: the child
    // process may keep running, but it must not be able to reach the upstream
    // with this ticket any more.
    if (event.type === 'turn_completed' || event.type === 'error') {
      this.revokeSessionProxyToken(sessionId);
    }

    // Intercept ephemeral model connectivity tests before DB session lookup
    const pendingTest = this.pendingModelTests.get(sessionId);
    if (pendingTest) {
      if (event.type === 'assistant_delta') {
        pendingTest.text += event.text;
      } else if (event.type === 'turn_completed') {
        clearTimeout(pendingTest.timer);
        this.pendingModelTests.delete(sessionId);
        const reply = (pendingTest.text || event.text || event.summary || '').trim();
        pendingTest.resolve({
          ok: true,
          model: pendingTest.model,
          reply: reply || '（空回复）',
          durationMs: Date.now() - pendingTest.startedAt,
        });
      } else if (event.type === 'error') {
        clearTimeout(pendingTest.timer);
        this.pendingModelTests.delete(sessionId);
        pendingTest.resolve({
          ok: false,
          model: pendingTest.model,
          error: `[${event.code}] ${event.message}`,
          durationMs: Date.now() - pendingTest.startedAt,
        });
      }
      return;
    }

    if (event.type === 'compacted' && event.reqId) {
      const pending = this.pendingRemoteCompactions.get(event.reqId);
      if (pending) {
        this.pendingRemoteCompactions.delete(event.reqId);
        pending.resolve(event);
        return;
      }
    }
    if (event.type === 'error' && event.reqId) {
      const pending = this.pendingRemoteCompactions.get(event.reqId);
      if (pending) {
        this.pendingRemoteCompactions.delete(event.reqId);
        pending.reject(new Error(`[${event.code}] ${event.message}`));
        return;
      }
    }

    const session = this.db.getSession(sessionId);
    if (!session) return;

    // Swallow late non-terminal events emitted after an IDLE_TIMEOUT force-abort
    // (terminal `turn_completed`/`error` clear `watchdogTimedOutSessions`).
    if (
      this.watchdogTimedOutSessions.has(sessionId) &&
      event.type !== 'turn_completed' &&
      event.type !== 'error'
    ) {
      return;
    }

    // Any streamed event for an armed Operator session refreshes its idle timer.
    // Tool events are handled inside their own cases (they also toggle the
    // model/tool timeout tier and feed the patrol tracker).
    if (
      session.role === 'operator' &&
      event.type !== 'tool_call' &&
      event.type !== 'tool_result'
    ) {
      this.watchdog.touch(sessionId, event.type);
    }

    switch (event.type) {
      case 'activity': {
        // Lightweight keepalive from thinking_delta / input_json_delta / stream lifecycle.
        // Watchdog timer has already been refreshed above; do not pollute timeline or prose.
        break;
      }

      case 'assistant_delta': {
        this.activeTextBuffer.set(sessionId, (this.activeTextBuffer.get(sessionId) ?? '') + event.text);
        this.pendingDeltaBatch.set(sessionId, (this.pendingDeltaBatch.get(sessionId) ?? '') + event.text);
        if (!this.deltaTimers.has(sessionId)) {
          this.deltaTimers.set(
            sessionId,
            setTimeout(() => this.flushDeltaBatch(sessionId), 35),
          );
        }
        // Read-only hook for external channels: notify with the assistant text
        // accumulated so far in this turn. Never mutates buffers, WS broadcast
        // or the original delta pipeline; listener errors are fully isolated.
        if (this.turnDeltaListeners.size > 0) {
          const accumulated = this.activeTextBuffer.get(sessionId) ?? '';
          if (accumulated.length > 0) {
            this.emitTurnDelta({
              sessionId,
              projectId: session.projectId,
              role: session.role,
              text: accumulated,
              replyChannel: this.activeReplyChannelBySession.get(sessionId),
            });
          }
        }
        break;
      }

      case 'tool_call': {
        this.flushDeltaBatch(sessionId);
        // Commit any preceding intermediate assistant prose before the tool group
        const buffered = (this.activeTextBuffer.get(sessionId) ?? '').trim();
        if (buffered) {
          this.activeTextBuffer.set(sessionId, '');
          const proseEv = this.db.appendSessionEvent({
            sessionId,
            type: 'assistant_msg',
            payload: { text: buffered },
          });
          this.broadcast({ type: 'session.event', sessionId, event: proseEv });
        }
        const ev = this.db.appendSessionEvent({
          sessionId,
          type: 'tool_call',
          payload: { callId: event.callId, tool: event.tool, input: event.input },
        });
        this.broadcast({ type: 'session.event', sessionId, event: ev });
        if (session.role === 'operator') {
          this.watchdog.touch(sessionId, 'tool_call');
          // Phase 1 patrol: repeated-action fingerprinting + hard call budget.
          const signals = this.patrolTracker.recordToolCall(sessionId, event.tool, event.input);
          for (const signal of signals) {
            void this.handleOperatorPatrolSignal(sessionId, signal);
          }
        }
        if (session.role === 'commander') {
          this.recordCommanderToolSideEffect(sessionId, session.projectId, event.tool, event.input);
        }
        break;
      }

      case 'tool_result': {
        const ev = this.db.appendSessionEvent({
          sessionId,
          type: 'tool_result',
          payload: { callId: event.callId, output: event.output, isError: event.isError },
        });
        this.broadcast({ type: 'session.event', sessionId, event: ev });
        if (session.role === 'operator') {
          this.watchdog.touch(sessionId, 'tool_result', { isError: Boolean(event.isError) });
          // Phase 1 patrol: feed the outcome so the doom-loop rule can require
          // evidence of failing tools before it calls a same-head streak a loop.
          this.patrolTracker.recordToolResult(sessionId, Boolean(event.isError));
          // Phase 1 patrol: wall-clock hard budget check on each tool result.
          const budgetSignal = this.patrolTracker.checkDurationBudget(sessionId);
          if (budgetSignal) void this.handleOperatorPatrolSignal(sessionId, budgetSignal);
        }
        // Refresh diff live after tool executions that may have modified files.
        const liveDiff = await this.computeSessionLiveDiff(session);
        if (liveDiff !== null) {
          this.db.updateSession(sessionId, { diff: liveDiff });
          this.broadcast({ type: 'session.diff', sessionId, branch: session.branch, diff: liveDiff });
        }
        break;
      }

      case 'permission_request': {
        // The session is now waiting on a human; pause the idle watchdog so it
        // is not mistaken for a hang. It is re-armed when the approval resolves.
        if (session.role === 'operator') this.watchdog.disarm(sessionId);
        this.flushDeltaBatch(sessionId);
        const approval = this.db.createApproval({
          id: event.approvalId,
          sessionId,
          projectId: session.projectId,
          nodeId: session.nodeId,
          tool: event.tool,
          command: event.command,
          reason: event.reason,
        });
        const updated = this.db.updateSession(sessionId, { status: 'waiting_approval' })!;
        const ev = this.db.appendSessionEvent({
          sessionId,
          type: 'approval_requested',
          payload: {
            approvalId: approval.id,
            tool: approval.tool,
            command: approval.command,
            reason: approval.reason,
          },
        });
        this.broadcast({ type: 'session.event', sessionId, event: ev });
        this.broadcast({ type: 'session.updated', session: updated });
        this.broadcastProjectsUpdated();
        this.broadcast({ type: 'approval.created', approval });
        this.broadcast({
          type: 'notification',
          title: `等待审批 · ${session.title}`,
          body: `${session.nodeId} 请求执行: ${approval.command}`,
          tag: `approval-${approval.id}`,
          sessionId,
        });
        break;
      }

      case 'turn_completed': {
        if (this.watchdogTimedOutSessions.delete(sessionId)) {
          // Late completion from the run the watchdog already aborted: keep the
          // forced `failed` status, write no events, do not wake the Commander.
          this.releaseSessionWriteLock(sessionId);
          if (session.role === 'operator') {
            this.watchdog.disarm(sessionId);
            this.stopOperatorPatrol(sessionId);
          }
          break;
        }
        if (session.role === 'commander') {
          this.activeCommanderTurns.delete(sessionId);
          this.resilience.clearTurnSideEffects(sessionId);
        }
        if (session.role === 'operator') {
          this.watchdog.disarm(sessionId);
          this.stopOperatorPatrol(sessionId);
        }
        this.pendingInterruptCancels.delete(sessionId);
        this.decrementActiveTurn(sessionId);
        const wasManuallyCancelled = this.manualCancelPending.delete(sessionId);
        this.flushDeltaBatch(sessionId);
        const remainingBuf = (this.activeTextBuffer.get(sessionId) ?? '').trim();
        this.activeTextBuffer.delete(sessionId);

        let diff: DiffFile[] = session.diff;
        const liveDiff = await this.computeSessionLiveDiff(session);
        if (liveDiff !== null) {
          diff = liveDiff;
          this.broadcast({ type: 'session.diff', sessionId, branch: session.branch, diff });
        }
        this.releaseSessionWriteLock(sessionId);

        const finalText = remainingBuf || event.text || event.summary;
        if (finalText) {
          const ev = this.db.appendSessionEvent({
            sessionId,
            type: 'assistant_msg',
            payload: { text: finalText },
            usage: event.usage,
          });
          this.broadcast({ type: 'session.event', sessionId, event: ev });
        }

        const nextStatus = session.role === 'commander' ? 'idle' : session.status === 'merged' ? 'merged' : 'done';
        const updated = this.db.updateSession(sessionId, {
          status: nextStatus,
          providerSessionId: event.providerSessionId ?? session.providerSessionId,
          summary:
            session.role === 'operator' ? summarizeOperatorError(event.summary ?? '', 800) : event.summary,
          diff,
          addUsage: event.usage,
        })!;
        this.recordUsageLedgerTurn(session, event);
        const nextContextStats: ContextStats = {
          ...(updated.contextStats ?? emptyContextStats()),
        };
        const suppliedContextTokens = event.contextTokens;
        if (
          typeof suppliedContextTokens === 'number' &&
          Number.isFinite(suppliedContextTokens) &&
          suppliedContextTokens >= 0
        ) {
          nextContextStats.contextTokens = Math.round(suppliedContextTokens);
          nextContextStats.contextTokensScope =
            event.contextTokensScope === 'turn-total' ? 'turn-total' : 'last-request';
        } else if (event.contextTokensScope === 'turn-total') {
          // Turn-wide aggregates (e.g. codex `turn.completed`) are never a
          // single-request context size. Keep a previously measured
          // `last-request` value, otherwise record 0: both stay below the
          // auto-compact threshold and the goal-runner rotation watermark, so an
          // aggregate can never trigger compaction/rotation by itself.
          const previousContextStats = updated.contextStats;
          const keepPreviousContext =
            previousContextStats !== undefined &&
            previousContextStats.contextTokensScope !== 'turn-total' &&
            previousContextStats.contextTokens > 0;
          nextContextStats.contextTokens = keepPreviousContext
            ? previousContextStats!.contextTokens
            : 0;
          nextContextStats.contextTokensScope = 'turn-total';
        } else if (event.usage.inputTokens > 0 || event.usage.cacheReadTokens > 0) {
          nextContextStats.contextTokens = computeContextTokens(event.usage);
          nextContextStats.contextTokensScope =
            event.contextTokensScope === 'last-request' ? 'last-request' : 'turn-total';
        }
        nextContextStats.autoCompactThreshold = this.resolveSessionAutoCompactThreshold(
          updated,
          this.db.getHarnessAdapterId(session.harnessId),
        );
        this.db.updateSessionContextStats(sessionId, nextContextStats);
        const withContextStats = this.db.getSession(sessionId) ?? updated;
        if (session.role === 'operator') {
          this.routeHealth.recordSuccess(session.nodeId, session.harnessId, session.modelId);
          if (session.goalId) this.goalFailureCounts.delete(session.goalId);
        }
        if (session.role === 'commander' && session.goalId) {
          this.handleGoalRunnerContext(
            session.goalId,
            sessionId,
            session.projectId,
            nextContextStats,
            finalText || event.summary || '',
          );
        }
        this.broadcast({ type: 'session.updated', session: withContextStats });
        this.broadcastProjectsUpdated();
        void this.sampleAndBroadcastNode();

        // Push the compact receipt after the assistant_msg above has been persisted.
        void this.maybePushPelicanCallback(session, {
          isError: false,
          fallbackText: event.summary ?? event.text,
        });

        this.emitTurnFinished({
          session: withContextStats,
          text: finalText || updated.summary || '',
          isError: false,
          replyChannel: this.activeReplyChannelBySession.get(sessionId),
        });
        // Turn ended: drop the per-turn reply channel binding so a later turn
        // can never inherit the previous one.
        this.activeReplyChannelBySession.delete(sessionId);

        // Operator 正常收尾后非阻塞触发一次项目级自动清理（50 条 / 14 天）。
        if (session.role === 'operator') {
          void this.cleanupProjectOperators(session.projectId, 'auto').catch(() => {});
        }

        // If this was an Operator completing, wake up its Commander. Normal
        // completions are coalesced while sibling Operators are still running,
        // and flushed immediately once the last one finishes.
        if (session.role === 'operator' && session.parentSessionId) {
          const targetCommanderId = this.resolveActiveCommanderTarget(
            session.parentSessionId,
            'operator_completion',
          );
          if (targetCommanderId) {
            const receipt = buildOperatorCompletionReceipt(withContextStats, diff);
            const otherRunning = hasOtherRunningOperator(
              this.db.listProjectSessions(session.projectId),
              {
                projectId: session.projectId,
                parentSessionId: targetCommanderId,
                excludeSessionId: session.id,
              },
            );
            this.completionBatcher.submit(
              targetCommanderId,
              session.projectId,
              receipt,
              otherRunning,
            );
          }
        }

        // If Commander just became idle, drain any queued operator callbacks,
        // silently dropping patrol alerts whose Operator already finished.
        if (session.role === 'commander') {
          this.drainCommanderPendingQueue(sessionId);
        }

        // Auto-consume the next queued message after a natural turn end (not a manual stop).
        if (!wasManuallyCancelled) {
          this.maybeAutoConsumeQueue(sessionId);
        }
        break;
      }

      case 'compacted': {
        const payload = {
          trigger: event.trigger,
          preTokens: event.preTokens ?? null,
          postTokens: event.postTokens ?? null,
          summary: event.summary ?? '',
          providerSessionId: event.providerSessionId ?? session.providerSessionId,
        };
        const ev = this.db.appendSessionEvent({ sessionId, type: 'compacted', payload });
        this.broadcast({ type: 'session.event', sessionId, event: ev });
        const nextContextStats: ContextStats = {
          ...(session.contextStats ?? emptyContextStats()),
          compactCount: (session.contextStats?.compactCount ?? 0) + 1,
          lastCompactAt: new Date().toISOString(),
          compactEvidence: 'event',
        };
        if (event.postTokens !== null && event.postTokens !== undefined && event.postTokens >= 0) {
          nextContextStats.contextTokens = Math.max(0, Math.round(event.postTokens));
          nextContextStats.contextTokensScope = 'last-request';
        }
        this.db.updateSessionContextStats(sessionId, nextContextStats);
        const refreshed = this.db.getSession(sessionId);
        if (event.providerSessionId && event.providerSessionId !== session.providerSessionId) {
          const updatedAfterContext = this.db.updateSession(sessionId, {
            providerSessionId: event.providerSessionId,
          })!;
          this.broadcast({ type: 'session.updated', session: updatedAfterContext });
        } else if (refreshed) {
          this.broadcast({ type: 'session.updated', session: refreshed });
        }
        this.clearSessionPromptCache(sessionId);
        break;
      }

      case 'error': {
        if (session.role === 'commander' && event.code !== 'CANCELLED') {
          const handled = await this.tryHandleCommanderFailover(sessionId, {
            code: event.code,
            message: event.message,
          });
          if (handled) break;
        }
        if (this.watchdogTimedOutSessions.delete(sessionId)) {
          // Late CANCELLED (or any error) from the run the watchdog force-failed:
          // swallow it so the session stays `failed` with no duplicate report.
          this.releaseSessionWriteLock(sessionId);
          if (session.role === 'operator') {
            this.watchdog.disarm(sessionId);
            this.stopOperatorPatrol(sessionId);
          }
          break;
        }
        if (session.role === 'operator') this.watchdog.disarm(sessionId);
        let wasManuallyCancelled = false;
        if (event.code === 'CANCELLED') {
          const pendingInterrupts = this.pendingInterruptCancels.get(sessionId) ?? 0;
          if (pendingInterrupts > 0) {
            // Stale CANCELLED from an aborted turn during interrupt/steer: ignore.
            if (pendingInterrupts === 1) this.pendingInterruptCancels.delete(sessionId);
            else this.pendingInterruptCancels.set(sessionId, pendingInterrupts - 1);
            break;
          }
          wasManuallyCancelled = this.manualCancelPending.delete(sessionId);
        } else {
          this.pendingInterruptCancels.delete(sessionId);
          wasManuallyCancelled = this.manualCancelPending.delete(sessionId);
        }
        this.releaseSessionWriteLock(sessionId);
        if (session.role === 'operator') this.stopOperatorPatrol(sessionId);
        this.decrementActiveTurn(sessionId);
        this.flushDeltaBatch(sessionId);
        this.activeTextBuffer.delete(sessionId);

        const errorDetail = boundErrorDetail(event.message, 4096);
        const ev = this.db.appendSessionEvent({
          sessionId,
          type: 'error',
          payload: { code: event.code, message: errorDetail },
        });
        this.broadcast({ type: 'session.event', sessionId, event: ev });

        const errorSummary = summarizeOperatorError(`执行异常 (${event.code}): ${event.message}`, 800);
        const updated = this.db.updateSession(sessionId, {
          status: event.code === 'CANCELLED' ? 'idle' : 'failed',
          summary: errorSummary,
        })!;
        this.broadcast({ type: 'session.updated', session: updated });
        this.broadcastProjectsUpdated();
        if (event.code !== 'CANCELLED') {
          this.purgeNonUserQueuedMessages(sessionId);
        }

        void this.maybePushPelicanCallback(session, {
          isError: true,
          fallbackText: errorSummary,
        });

        // Terminal turn (failed or cancelled): drop the per-turn reply channel
        // binding so a later turn can never inherit the previous one.
        const turnReplyChannel = this.activeReplyChannelBySession.get(sessionId);
        this.activeReplyChannelBySession.delete(sessionId);

        if (event.code !== 'CANCELLED') {
          this.emitTurnFinished({
            session: updated,
            text: errorSummary,
            isError: true,
            replyChannel: turnReplyChannel,
          });
          if (session.role === 'operator') {
            if (shouldRecordRouteFailure(event.code)) {
              this.routeHealth.recordFailure(session.nodeId, session.harnessId, session.modelId, event.message);
            }
            if (session.goalId) {
              this.recordGoalOperatorFailure(session.goalId, session.projectId, errorSummary);
            }
          }
          if (session.role === 'commander' && session.goalId) {
            // Terminal Goal Runner error that failover could not recover: the Goal
            // must not stay fake-alive in `running` — GoalService parks it for a human.
            this.emitGoalRunnerError({
              goalId: session.goalId,
              sessionId,
              errorCode: event.code ?? 'ERROR',
              message: event.message ?? 'Unknown error',
            });
          }

          let recoveryAdvice: OperatorFailureRecoveryAdvice = {
            mode: 'none',
            guidance:
              '请根据错误原因决定下一步（例如向用户完整转达验证链接/报错信息，或改派其他可用引擎/节点重试）。',
            hints: [],
            sameHarnessModels: [],
            recommendedModelId: null,
            crossRoute: null,
          };
          if (session.role === 'operator') {
            try {
              const ctx = this.buildRoutingContext(session.projectId);
              recoveryAdvice = buildOperatorFailureRecoveryAdvice({
                operatorId: updated.id,
                nodeId: session.nodeId,
                harnessId: session.harnessId,
                modelId: session.modelId,
                permissionLevel: session.permissionLevel,
                nodes: ctx.nodes,
                harnesses: ctx.harnesses,
                activeLoad: ctx.activeLoad,
                healthTracker: this.routeHealth,
              });
            } catch {
              // best-effort suggestion only
            }
          }

          this.broadcast({
            type: 'notification',
            title: `执行异常 · ${session.title}`,
            body: formatOperatorErrorNotificationBody(event.code),
            tag: `err-${sessionId}`,
            sessionId,
          });

          if (session.role === 'operator' && session.parentSessionId) {
            const targetCommanderId = this.resolveActiveCommanderTarget(
              session.parentSessionId,
              'operator_error',
            );
            if (targetCommanderId) {
              const callbackPrompt = [
                `[系统事件 · Operator 执行异常回执]`,
                `- Operator ID: ${updated.id}`,
                `- 任务标题: ${updated.title}`,
                `- 运行节点/模型: ${updated.nodeId} / ${updated.harnessId} · ${updated.modelId}`,
                `- 错误码: ${event.code}`,
                `- 错误详情:\n${errorSummary}`,
                recoveryAdvice.guidance,
                ...recoveryAdvice.hints,
              ].join('\n');
              this.enqueueCommanderWakeup(targetCommanderId, session.projectId, callbackPrompt);
            }
          }
        }
        if (session.role === 'commander') {
          this.activeCommanderTurns.delete(sessionId);
          this.resilience.clearTurnSideEffects(sessionId);
          if (updated.status === 'idle' && !wasManuallyCancelled) {
            this.drainCommanderPendingQueue(sessionId);
          }
        }
        break;
      }
    }
  }

  /**
   * Operator idle-flow timeout: the upstream stream has been silent long enough
   * (model wait or tool execution) that we treat the turn as hung. We abort the
   * underlying run (local or remote), then reuse the standard Operator error
   * path: fail the session, release load, write an `IDLE_TIMEOUT` timeline
   * error, notify the UI and wake the parent Commander.
   */
  private async handleOperatorIdleTimeout(info: WatchdogTimeoutInfo): Promise<void> {
    const session = this.db.getSession(info.sessionId);
    // Guard against a race with a turn_completed/error that just landed, and
    // never touch sessions that are not actually running (e.g. waiting approval
    // or already stopped).
    if (!session || session.role !== 'operator' || session.status !== 'running') {
      return;
    }

    // Mark this session BEFORE aborting: adapters typically emit a late
    // CANCELLED error / turn_completed tens of ms after cancel, which must be
    // swallowed rather than overwrite the forced `failed` status.
    this.watchdogTimedOutSessions.add(info.sessionId);
    // Abort the underlying execution; a cancel failure must not rethrow.
    try {
      this.abortRunningTurn(session);
    } catch (err) {
      console.warn('[orchestrator] Watchdog failed to abort hung Operator turn:', err);
    }

    this.pendingInterruptCancels.delete(info.sessionId);
    this.manualCancelPending.delete(info.sessionId);
    this.activeTurnCount.delete(info.sessionId);
    this.revokeSessionProxyToken(info.sessionId);
    this.flushDeltaBatch(info.sessionId);
    this.activeTextBuffer.delete(info.sessionId);
    this.stopOperatorPatrol(info.sessionId);
    this.releaseSessionWriteLock(info.sessionId);

    const minutes = Math.max(1, Math.round(info.idleMs / 60_000));
    const message =
      info.phase === 'tool'
        ? `Operator 空闲超时：等待工具执行超过 ${minutes} 分钟仍无任何输出（仍有 ${info.openTools} 个工具调用进行中），已中止本轮执行。`
        : `Operator 空闲超时：等待模型输出超过 ${minutes} 分钟仍无任何流式响应，已中止本轮执行。`;

    const errorDetail = boundErrorDetail(message, 4096);
    const ev = this.db.appendSessionEvent({
      sessionId: info.sessionId,
      type: 'error',
      payload: { code: 'IDLE_TIMEOUT', message: errorDetail },
    });
    this.broadcast({ type: 'session.event', sessionId: info.sessionId, event: ev });

    const errorSummary = summarizeOperatorError(`执行异常 (IDLE_TIMEOUT): ${message}`, 800);
    const updated = this.db.updateSession(info.sessionId, {
      status: 'failed',
      summary: errorSummary,
    })!;
    this.broadcast({ type: 'session.updated', session: updated });
    this.broadcastProjectsUpdated();
    this.purgeNonUserQueuedMessages(info.sessionId);

    this.routeHealth.recordFailure(session.nodeId, session.harnessId, session.modelId, message);
    if (session.goalId) {
      this.recordGoalOperatorFailure(session.goalId, session.projectId, errorSummary);
    }

    this.broadcast({
      type: 'notification',
      title: `执行异常 · ${session.title}`,
      body: formatOperatorErrorNotificationBody('IDLE_TIMEOUT'),
      tag: `err-${info.sessionId}`,
      sessionId: info.sessionId,
    });

    if (session.parentSessionId) {
      const targetCommanderId = this.resolveActiveCommanderTarget(
        session.parentSessionId,
        'operator_idle_timeout',
      );
      if (targetCommanderId) {
        let recoveryAdvice: OperatorFailureRecoveryAdvice = {
          mode: 'none',
          guidance:
            '请根据错误原因决定下一步（例如向用户完整转达验证链接/报错信息，或改派其他可用引擎/节点重试）。',
          hints: [],
          sameHarnessModels: [],
          recommendedModelId: null,
          crossRoute: null,
        };
        try {
          const ctx = this.buildRoutingContext(session.projectId);
          recoveryAdvice = buildOperatorFailureRecoveryAdvice({
            operatorId: updated.id,
            nodeId: session.nodeId,
            harnessId: session.harnessId,
            modelId: session.modelId,
            permissionLevel: session.permissionLevel,
            nodes: ctx.nodes,
            harnesses: ctx.harnesses,
            activeLoad: ctx.activeLoad,
            healthTracker: this.routeHealth,
          });
        } catch {
          // best-effort suggestion only
        }
        const callbackPrompt = [
          `[系统事件 · Operator 执行异常回执]`,
          `- Operator ID: ${updated.id}`,
          `- 任务标题: ${updated.title}`,
          `- 运行节点/模型: ${updated.nodeId} / ${updated.harnessId} · ${updated.modelId}`,
          `- 错误码: IDLE_TIMEOUT`,
          `- 错误详情:\n${errorSummary}`,
          recoveryAdvice.guidance,
          ...recoveryAdvice.hints,
        ].join('\n');
        this.enqueueCommanderWakeup(targetCommanderId, session.projectId, callbackPrompt);
      }
    }

    void this.sampleAndBroadcastNode();
  }

  /* ==================== OPERATOR PATROL (two-tier) ==================== */

  /** Disarm the patrol tracker and clear any surfaced warning for a session. */
  private stopOperatorPatrol(sessionId: string): void {
    this.patrolTracker.stop(sessionId);
    this.clearOperatorWarning(sessionId);
  }

  /** Drop a session's surfaced warning and tell the UI to clear its red light. */
  private clearOperatorWarning(sessionId: string): void {
    if (this.activeWarnings.delete(sessionId)) {
      this.broadcast({ type: 'operator.warning.cleared', sessionId });
    }
  }

  /**
   * Resolve a cheap provider for the Phase 2 referee.
   *
   * Requires BOTH an explicit `refereeHarnessId` and `refereeModelId` that
   * resolve to an enabled, available SDK engine and an enabled Operator-pool
   * model under that engine. Never auto-picks a fallback; missing or invalid
   * configuration returns `null` (patrol then stays silent / CONTINUE).
   */
  private resolveRefereeProvider(settings: PatrolSettings): PatrolRefereeProvider | null {
    const explicitHarnessId = (settings.refereeHarnessId ?? '').trim();
    const explicitModelId = (settings.refereeModelId ?? '').trim();
    if (!explicitHarnessId || !explicitModelId) return null;

    const harness = this.db.listHarnesses().find((h) => h.id === explicitHarnessId);
    if (
      !harness ||
      !harness.enabled ||
      harness.mode !== 'sdk' ||
      harness.availability !== 'available'
    ) {
      return null;
    }

    const model = harness.models.find((m) => m.id === explicitModelId && m.enabled);
    if (!model) return null;

    const { adapterId, effectiveModel, provider } = this.resolveRuntimeProvider(harness.id, model.id);
    const baseUrl = provider.baseUrl?.trim() ?? '';
    const apiKey = provider.apiKey?.trim() ?? '';
    if (!baseUrl || !apiKey) return null;
    return {
      adapterId,
      baseUrl,
      apiKey,
      model: effectiveModel,
      customHeaders: provider.customHeaders,
    };
  }

  /**
   * Unified patrol-signal handler shared by the deterministic tracker Phase 1,
   * the watchdog anomalies, and the Phase 2 referee decision.
   *
   * `budget_exceeded` is a hard fuse (ABORT_AND_REPORT). Every other signal
   * requires an explicitly configured referee; without one (or when the
   * referee returns CONTINUE / fails) the signal is silently ignored.
   * WARN_COMMANDER only surfaces a warning in the UI; only ABORT_AND_REPORT
   * wakes the Commander and aborts the Operator.
   */
  private async handleOperatorPatrolSignal(
    sessionId: string,
    signal: {
      kind: OperatorWarningKind;
      detail: string;
      elapsedMs: number;
      toolCalls: number;
      failedToolCalls?: number;
    },
  ): Promise<void> {
    const session = this.db.getSession(sessionId);
    if (!session || session.role !== 'operator' || session.status !== 'running') return;

    const settings = this.getPatrolSettings();
    const events = this.db.listSessionEvents(sessionId);
    const live = summarizeOperatorLiveProgress(session.status, events);
    const toolCalls = signal.toolCalls > 0 ? signal.toolCalls : live.toolCalls;
    const failedToolCalls = signal.failedToolCalls ?? live.failedToolCalls;

    const isHardBudgetBreach = signal.kind === 'budget_exceeded';
    let action: PatrolRefereeAction = isHardBudgetBreach ? 'ABORT_AND_REPORT' : 'CONTINUE';
    let reason = signal.detail;

    if (!isHardBudgetBreach) {
      const provider = this.resolveRefereeProvider(settings);
      if (!provider) return;
      try {
        const digest: PatrolDigest = {
          operatorId: session.id,
          title: session.title,
          anomalyKind: signal.kind,
          anomalyDetail: signal.detail,
          elapsedMs: signal.elapsedMs,
          toolCalls,
          failedToolCalls,
          recentActions: live.recentActions,
          recentMessages: summarizeOperatorRecentMessages(events, 3).map((m) => `${m.role}: ${m.text}`),
        };
        const verdict = await runPatrolReferee({ digest, provider });
        action = verdict.action;
        reason = verdict.reason;
      } catch (err) {
        console.warn(
          `[orchestrator] Patrol referee failed; treating signal as CONTINUE: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return;
      }
    }

    // A CONTINUE verdict is silent — never bother the Commander or light a red light.
    if (action === 'CONTINUE') return;

    // The referee call is async; the session may have finished/changed meanwhile.
    const current = this.db.getSession(sessionId);
    if (!current || current.role !== 'operator' || current.status !== 'running') return;

    const aborted = action === 'ABORT_AND_REPORT';
    const warning: OperatorWarning = {
      sessionId,
      projectId: current.projectId,
      kind: signal.kind,
      detail: signal.detail,
      action,
      elapsedMs: signal.elapsedMs,
      toolCalls,
      failedToolCalls,
      updatedAt: new Date().toISOString(),
    };
    this.activeWarnings.set(sessionId, warning);
    this.broadcast({ type: 'operator.warning', warning });
    this.emitOperatorWarning({ session: current, warning });

    if (aborted) {
      this.abortOperatorForPatrol(current, reason, signal, toolCalls, failedToolCalls);
      if (current.parentSessionId) {
        // A patrol abort can trip the Goal consecutive-failure breaker and park
        // the Goal in waiting_human; never wake a frozen Goal Runner.
        const goalStillRunning =
          !current.goalId || this.goalStore?.getGoalDetail(current.goalId)?.status === 'running';
        if (goalStillRunning) {
          const targetCommanderId = this.resolveActiveCommanderTarget(
            current.parentSessionId,
            'operator_patrol_abort',
          );
          if (targetCommanderId) {
            const alert = formatPatrolAlertMessage({
              operatorId: current.id,
              title: current.title,
              kind: signal.kind,
              detail: reason,
              action,
              elapsedMs: signal.elapsedMs,
              toolCalls,
              failedToolCalls,
              recentActions: live.recentActions,
              aborted: true,
            });
            this.enqueueCommanderWakeup(targetCommanderId, current.projectId, alert);
          }
        }
      }
    }
  }

  /**
   * Hard-stop an Operator on an ABORT verdict: abort the underlying run, force
   * the session to `failed` with a PATROL_ABORT error event, release load, and
   * disarm the watchdog/patrol tracker. The late CANCELLED/turn_completed from
   * the aborted run is swallowed via the watchdog-timeout marker.
   */
  private abortOperatorForPatrol(
    session: Session,
    reason: string,
    signal: { kind: OperatorWarningKind; detail: string; elapsedMs: number },
    toolCalls: number,
    failedToolCalls: number,
  ): void {
    const sessionId = session.id;
    this.watchdogTimedOutSessions.add(sessionId);
    try {
      this.abortRunningTurn(session);
    } catch (err) {
      console.warn('[orchestrator] Patrol failed to abort Operator turn:', err);
    }

    this.pendingInterruptCancels.delete(sessionId);
    this.manualCancelPending.delete(sessionId);
    this.activeTurnCount.delete(sessionId);
    this.flushDeltaBatch(sessionId);
    this.activeTextBuffer.delete(sessionId);
    this.watchdog.disarm(sessionId);
    // Keep the warning visible (terminal abort); only drop the tracker state.
    this.patrolTracker.stop(sessionId);
    this.releaseSessionWriteLock(sessionId);

    const reasonText = reason && reason !== signal.detail ? `（巡检结论：${reason}）` : '';
    const message = `Operator 巡检熔断：${signal.detail}${reasonText}，已自动中止本轮执行。`;
    const errorDetail = boundErrorDetail(message, 4096);
    const ev = this.db.appendSessionEvent({
      sessionId,
      type: 'error',
      payload: { code: 'PATROL_ABORT', message: errorDetail },
    });
    this.broadcast({ type: 'session.event', sessionId, event: ev });

    const errorSummary = summarizeOperatorError(`执行异常 (PATROL_ABORT): ${message}`, 800);
    const updated = this.db.updateSession(sessionId, { status: 'failed', summary: errorSummary });
    if (updated) this.broadcast({ type: 'session.updated', session: updated });
    this.broadcastProjectsUpdated();
    this.purgeNonUserQueuedMessages(sessionId);

    this.routeHealth.recordFailure(session.nodeId, session.harnessId, session.modelId, message);
    if (session.goalId) {
      this.recordGoalOperatorFailure(session.goalId, session.projectId, errorSummary);
    }
    this.broadcast({
      type: 'notification',
      title: `巡检熔断 · ${session.title}`,
      body: formatOperatorErrorNotificationBody('PATROL_ABORT'),
      tag: `patrol-${sessionId}`,
      sessionId,
    });

    void this.sampleAndBroadcastNode();
  }

  /**
   * Defense-in-depth redirect for Goal Runner wakeups: if `commanderId` points
   * to a session belonging to a Goal and it is no longer that Goal's active
   * `runnerSessionId`, redirect to the current active Runner — or drop the
   * wakeup (returning `null`) if the Goal is terminal or has no active Runner.
   * Non-Goal Commanders pass through unchanged.
   */
  private resolveActiveCommanderTarget(commanderId: string, sourceLabel: string): string | null {
    const commander = this.db.getSession(commanderId);
    if (!commander || !commander.goalId || !this.goalStore) return commanderId;
    const goal = this.goalStore.getGoal(commander.goalId);
    if (!goal) {
      console.warn(
        `[orchestrator] Dropping ${sourceLabel} wakeup for orphaned Goal session ${commanderId} (goal=${commander.goalId})`,
      );
      return null;
    }
    const isTerminal =
      goal.status === 'merged' || goal.status === 'aborted' || goal.status === 'failed';
    if (isTerminal) {
      console.warn(
        `[orchestrator] Dropping ${sourceLabel} wakeup for terminal Goal ${goal.id} (${goal.status}), target=${commanderId}`,
      );
      return null;
    }
    const activeRunnerId = goal.runnerSessionId ?? null;
    if (!activeRunnerId) {
      console.warn(
        `[orchestrator] Dropping ${sourceLabel} wakeup for Goal ${goal.id}: no active runnerSessionId (stale target=${commanderId})`,
      );
      return null;
    }
    if (activeRunnerId !== commanderId) {
      console.info(
        `[orchestrator] Redirecting ${sourceLabel} wakeup for Goal ${goal.id} from stale Runner ${commanderId} to active Runner ${activeRunnerId}`,
      );
      return activeRunnerId;
    }
    return commanderId;
  }

  /**
   * Drain the next valid pending Commander wakeup and start a Commander turn.
   * Guarded per session so an immediately failing wakeup turn cannot re-enter
   * the drain recursively; rejected starts are put back at the head.
   */
  private drainCommanderPendingQueue(sessionId: string): void {
    if (this.commanderPendingDrainInFlight.has(sessionId)) return;
    const queued = this.commanderPendingQueue.get(sessionId);
    if (!queued || queued.length === 0) return;
    const targetSessionId = this.resolveActiveCommanderTarget(sessionId, 'commander_pending_drain');
    if (!targetSessionId) {
      this.commanderPendingQueue.delete(sessionId);
      return;
    }
    if (targetSessionId !== sessionId) {
      this.commanderPendingQueue.delete(sessionId);
      const targetQueue = this.commanderPendingQueue.get(targetSessionId) ?? [];
      targetQueue.push(...queued);
      this.commanderPendingQueue.set(targetSessionId, targetQueue);
      this.drainCommanderPendingQueue(targetSessionId);
      return;
    }
    const { next, dropped } = popNextCommanderWakeup(
      queued,
      (id) => this.db.getSession(id),
      (operatorId) => this.isOperatorCompletionConsumed(operatorId),
    );
    for (const item of dropped) {
      const reason = item.dropIfNotRunningSessionId
        ? `finished session ${item.dropIfNotRunningSessionId}`
        : `already-consumed receipts [${(item.completionReceipts ?? []).map((r) => r.operatorId).join(', ')}]`;
      console.warn(
        `[orchestrator] Dropped stale Commander wakeup for ${reason}: ${item.prompt.slice(0, 120)}`,
      );
    }
    if (queued.length === 0) this.commanderPendingQueue.delete(sessionId);
    if (!next) return;
    const requeue = (): void => {
      const remaining = this.commanderPendingQueue.get(sessionId) ?? [];
      remaining.unshift(next);
      this.commanderPendingQueue.set(sessionId, remaining);
    };
    this.commanderPendingDrainInFlight.add(sessionId);
    try {
      void this.sendUserMessage(sessionId, next.prompt, undefined, { source: 'commander' })
        .catch((err) => {
          console.error('[orchestrator] Failed to start queued Commander wakeup:', err);
          requeue();
        })
        .finally(() => {
          this.commanderPendingDrainInFlight.delete(sessionId);
        });
    } catch (err) {
      this.commanderPendingDrainInFlight.delete(sessionId);
      console.error('[orchestrator] Failed to start queued Commander wakeup:', err);
      requeue();
    }
  }

  private enqueueCommanderWakeup(
    commanderId: string,
    projectId: string,
    prompt: string,
    dropIfNotRunningSessionId?: string,
    completionReceipts?: OperatorCompletionReceipt[],
  ): void {
    // A receipt the Commander already consumed (it inspected the Operator while
    // the wakeup was being assembled) must never be enqueued at all.
    const liveReceipts = completionReceipts
      ? completionReceipts.filter((receipt) => !this.isOperatorCompletionConsumed(receipt.operatorId))
      : undefined;
    if (completionReceipts && liveReceipts && liveReceipts.length === 0) return;
    const effectivePrompt =
      liveReceipts && completionReceipts && liveReceipts.length !== completionReceipts.length
        ? formatOperatorCompletionReceipts(liveReceipts)
        : prompt;

    const targetCommanderId = this.resolveActiveCommanderTarget(commanderId, 'commander_wakeup');
    if (!targetCommanderId) return;

    const qId = this.db.enqueueEvent({
      projectId,
      source: 'operator_callback',
      eventType: 'operator_completed',
      payload: { commanderId: targetCommanderId, prompt: effectivePrompt },
    });

    const commander = this.db.getSession(targetCommanderId);
    if (!commander) return;

    if (commander.status === 'running' || commander.status === 'waiting_approval') {
      const list = this.commanderPendingQueue.get(targetCommanderId) ?? [];
      list.push({
        prompt: effectivePrompt,
        ...(dropIfNotRunningSessionId ? { dropIfNotRunningSessionId } : {}),
        ...(liveReceipts && liveReceipts.length > 0 ? { completionReceipts: liveReceipts } : {}),
      });
      this.commanderPendingQueue.set(targetCommanderId, list);
      return;
    }

    this.db.markQueueEventDone(qId);
    void this.sendUserMessage(targetCommanderId, effectivePrompt, undefined, { source: 'commander' });
  }

  /**
   * Drop (or trim) Commander pending wakeups whose completion receipts were just
   * consumed by an `inspect_operator` call. Without this a receipt buffered
   * while the Commander was busy would still be delivered on the next drain.
   */
  private pruneConsumedCommanderWakeups(): void {
    for (const [commanderId, list] of this.commanderPendingQueue) {
      const kept: CommanderPendingWakeup[] = [];
      let changed = false;
      for (const item of list) {
        const receipts = item.completionReceipts;
        if (!receipts || receipts.length === 0) {
          kept.push(item);
          continue;
        }
        const remaining = receipts.filter(
          (receipt) => !this.isOperatorCompletionConsumed(receipt.operatorId),
        );
        if (remaining.length === receipts.length) {
          kept.push(item);
          continue;
        }
        changed = true;
        if (remaining.length === 0) continue; // fully consumed → dropped
        kept.push({
          ...item,
          prompt: formatOperatorCompletionReceipts(remaining),
          completionReceipts: remaining,
        });
      }
      if (!changed) continue;
      if (kept.length === 0) this.commanderPendingQueue.delete(commanderId);
      else this.commanderPendingQueue.set(commanderId, kept);
    }
  }
}
