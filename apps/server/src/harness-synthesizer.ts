import { adapterToCredentialProtocols } from '@super-agent/protocol';
import type {
  Credential,
  CredentialProtocol,
  HarnessConfig,
  HarnessEngine,
  HarnessMode,
} from '@super-agent/protocol';
import type { NodeInfoRecord } from './db.js';

/**
 * Harness synthesizer — backend "invisible managed harness" factory.
 *
 * Once engine configuration is removed from the UI, engines are no longer a
 * user-authored resource: an SDK engine must materialize itself the moment a
 * compatible credential exists, and a CLI engine must materialize itself the
 * moment it is dispatched. This module owns both halves:
 *
 * 1. `syncManagedSdkHarnesses` — idempotent bulk top-up of managed SDK harness
 *    rows for every enabled node × SDK-capable engine that has at least one
 *    enabled credential speaking its protocol.
 * 2. `resolveOrEnsureHarness` — single-shot "get me a harness id" used by
 *    dispatch/route callers, which never clobbers an existing user-owned row.
 *
 * Both are strictly additive: an existing row (enabled or disabled, manual or
 * previously managed) is never rewritten, duplicated, or re-pointed.
 */

/** HTTP-mappable error for Wave 1B route wiring (400 validation / 404 missing). */
export class HarnessSynthesizerError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'HarnessSynthesizerError';
    this.status = status;
    this.code = code;
  }
}

/** Minimal db surface the synthesizer needs (satisfied by `SuperAgentDb`). */
export interface HarnessSynthesizerDb {
  listNodes(): NodeInfoRecord[];
  listHarnesses(projectId?: string): HarnessConfig[];
  createHarness(input: {
    adapterId: string;
    nodeId?: string;
    name: string;
    mode?: HarnessMode;
    cliPath?: string;
    baseUrl?: string;
    apiKey?: string;
    customHeaders?: string;
    note?: string;
    preferredCredentialId?: string | null;
  }): HarnessConfig;
  updateHarness(
    id: string,
    patch: {
      name?: string;
      nodeId?: string;
      mode?: HarnessMode;
      cliPath?: string;
      enabled?: boolean;
      note?: string;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      customHeaders?: string;
      preferredCredentialId?: string | null;
    },
  ): void;
  /** Optional hydration hook; falls back to `listHarnesses()` when absent. */
  getHydratedHarness?(harnessId: string): HarnessConfig | null;
}

export interface HarnessSynthesizerDeps {
  db: HarnessSynthesizerDb;
  /** Engine catalog (same shape as `Orchestrator.listEngines()`). */
  engines: HarnessEngine[];
  /**
   * Credential-center list. Either returns full records (`Credential`) or the
   * public projection — only `id` / `enabled` / `endpoints` are inspected, so
   * both shapes work.
   */
  listCredentials(): Array<Pick<Credential, 'id' | 'enabled' | 'endpoints'>>;
  /** Optional hydration hook; falls back to `db.listHarnesses()` when absent. */
  getHydratedHarness?(harnessId: string): HarnessConfig | null;
}

export interface SyncManagedSdkHarnessesResult {
  createdIds: string[];
  skipped: number;
}

export interface ResolveOrEnsureHarnessInput {
  adapterId: string;
  mode: HarnessMode;
  nodeId?: string;
  credentialId?: string | null;
  cliPath?: string;
}

export interface ResolveOrEnsureHarnessResult {
  harnessId: string;
  harness: HarnessConfig;
  created: boolean;
}

// 托管引擎的 note 已停用（SQLite 列保留以兼容旧库）：新建时统一写空，
// 不再往 harnesses.note 塞默认推广文案，也不在 MCP 快照里暴露。
const MANAGED_DEFAULT_NOTE = '';

/** Engines supporting SDK mode: no explicit restriction, or `'sdk'` listed. */
function supportsSdk(engine: HarnessEngine): boolean {
  if (!engine.supportedModes) return true;
  return engine.supportedModes.includes('sdk');
}

function supportsMode(engine: HarnessEngine, mode: HarnessMode): boolean {
  if (!engine.supportedModes) return true;
  return engine.supportedModes.includes(mode);
}

/**
 * True when a credential can serve any of `protocols`: the credential itself
 * must be enabled and expose at least one enabled endpoint with a non-empty
 * Base URL in that protocol set. Mirrors the credential-center derivation rule.
 */
function credentialCoversProtocols(
  credential: Pick<Credential, 'id' | 'enabled' | 'endpoints'>,
  protocols: CredentialProtocol[],
): boolean {
  if (protocols.length === 0) return false;
  if (credential.enabled === false) return false;
  const endpoints = Array.isArray(credential.endpoints) ? credential.endpoints : [];
  return endpoints.some(
    (ep) =>
      ep.enabled !== false &&
      protocols.includes(ep.protocol) &&
      String(ep.baseUrl ?? '').trim() !== '',
  );
}

/** Non-empty endpoint-less credential still counts as "protocol compatible". */
function credentialProtocolsOf(
  credential: Pick<Credential, 'id' | 'enabled' | 'endpoints'>,
): CredentialProtocol[] {
  const endpoints = Array.isArray(credential.endpoints) ? credential.endpoints : [];
  return endpoints.filter((ep) => ep.enabled !== false).map((ep) => ep.protocol);
}

function enabledCredentials(
  deps: HarnessSynthesizerDeps,
): Array<Pick<Credential, 'id' | 'enabled' | 'endpoints'>> {
  return deps.listCredentials().filter((c) => c.enabled !== false);
}

/** Enabled nodes only (`enabled !== false`). */
function enabledNodes(deps: HarnessSynthesizerDeps): NodeInfoRecord[] {
  return deps.db.listNodes().filter((n) => n.enabled !== false);
}

/** All existing harnesses bound to `(adapterId, mode, nodeId)`. */
function findHarnesses(
  deps: HarnessSynthesizerDeps,
  adapterId: string,
  mode: HarnessMode,
  nodeId: string,
): HarnessConfig[] {
  return deps.db
    .listHarnesses()
    .filter(
      (h) =>
        h.adapterId === adapterId &&
        h.mode === mode &&
        String(h.nodeId ?? '').trim() === nodeId,
    );
}

function nullPreferred(harness: HarnessConfig): boolean {
  return !String(harness.preferredCredentialId ?? '').trim();
}

/**
 * Ensure every enabled node × SDK-capable engine has a managed SDK harness,
 * but only where a compatible enabled credential exists. Never duplicates or
 * mutates an existing row (any mode-matching harness counts as "already there",
 * regardless of its `enabled` flag or origin).
 */
export function syncManagedSdkHarnesses(
  deps: HarnessSynthesizerDeps,
): SyncManagedSdkHarnessesResult {
  const createdIds: string[] = [];
  let skipped = 0;

  const nodes = enabledNodes(deps);
  const credentials = enabledCredentials(deps);
  const sdkEngines = deps.engines.filter(supportsSdk);

  for (const engine of sdkEngines) {
    const protocols = adapterToCredentialProtocols(engine.id);
    if (protocols.length === 0) continue;
    const covering = credentials.filter((c) => credentialCoversProtocols(c, protocols));
    if (covering.length === 0) continue;

    for (const node of nodes) {
      // Zero-breakage: any pre-existing row for this (node, engine, sdk) triple
      // — manual, disabled, or previously managed — suppresses creation.
      const existing = findHarnesses(deps, engine.id, 'sdk', node.id);
      if (existing.length > 0) {
        skipped += 1;
        continue;
      }
      const created = deps.db.createHarness({
        adapterId: engine.id,
        nodeId: node.id,
        name: `${engine.name} · SDK`,
        mode: 'sdk',
        note: MANAGED_DEFAULT_NOTE,
        preferredCredentialId: null,
      });
      createdIds.push(created.id);
    }
  }

  return { createdIds, skipped };
}

/** Resolve the node a synthesized harness should bind to. */
function resolveNodeId(deps: HarnessSynthesizerDeps, nodeId?: string): string {
  const explicit = nodeId?.trim();
  if (explicit) {
    const found = deps.db.listNodes().find((n) => n.id === explicit);
    if (!found) {
      throw new HarnessSynthesizerError(`节点不存在: ${explicit}`, 404, 'node_not_found');
    }
    return found.id;
  }
  const nodes = deps.db.listNodes();
  const pick =
    nodes.find((n) => n.kind === 'local' && n.enabled !== false) ??
    nodes.find((n) => n.kind === 'local') ??
    nodes.find((n) => n.enabled !== false) ??
    nodes[0];
  if (pick) return pick.id;
  throw new HarnessSynthesizerError('没有可用的执行节点', 400, 'node_not_found');
}

function loadHarness(deps: HarnessSynthesizerDeps, harnessId: string): HarnessConfig {
  const harness =
    deps.getHydratedHarness?.(harnessId) ??
    deps.db.getHydratedHarness?.(harnessId) ??
    deps.db.listHarnesses().find((h) => h.id === harnessId);
  if (!harness) {
    throw new HarnessSynthesizerError(`引擎配置不存在: ${harnessId}`, 404, 'harness_not_found');
  }
  return harness;
}

/**
 * Resolve (or lazily create) the harness backing an `(adapterId, mode, node)`
 * dispatch request.
 *
 * SDK mode is credential-aware: an explicit `credentialId` pins an independent
 * managed harness once the protocol has more than one enabled credential, so
 * two roles never fight over a single shared row. With exactly one enabled
 * credential for the protocol, an existing default harness (`preferredCredentialId
 * == null`) is reused as-is instead of being re-pointed — which would strand it
 * for every other caller.
 */
export function resolveOrEnsureHarness(
  deps: HarnessSynthesizerDeps,
  input: ResolveOrEnsureHarnessInput,
): ResolveOrEnsureHarnessResult {
  const adapterId = String(input.adapterId ?? '').trim();
  const engine = deps.engines.find((e) => e.id === adapterId);
  if (!engine) {
    throw new HarnessSynthesizerError(`未知的引擎类型: ${adapterId}`, 400, 'unknown_adapter');
  }
  const mode: HarnessMode = input.mode === 'cli' ? 'cli' : 'sdk';
  if (!supportsMode(engine, mode)) {
    throw new HarnessSynthesizerError(
      `引擎 ${engine.id} 不支持 ${mode} 模式`,
      400,
      'unsupported_mode',
    );
  }
  const nodeId = resolveNodeId(deps, input.nodeId);
  const existing = findHarnesses(deps, adapterId, mode, nodeId);

  if (mode === 'cli') {
    return resolveCliHarness(deps, engine, existing, input, nodeId);
  }
  return resolveSdkHarness(deps, engine, existing, input, nodeId);
}

function resolveCliHarness(
  deps: HarnessSynthesizerDeps,
  engine: HarnessEngine,
  existing: HarnessConfig[],
  input: ResolveOrEnsureHarnessInput,
  nodeId: string,
): ResolveOrEnsureHarnessResult {
  const requestedCliPath = input.cliPath?.trim() ?? '';
  if (existing.length > 0) {
    // Prefer an enabled row so a disabled leftover is not silently revived,
    // but fall back to any existing row rather than creating a duplicate.
    const target = existing.find((h) => h.enabled) ?? existing[0];
    if (requestedCliPath && requestedCliPath !== String(target.cliPath ?? '').trim()) {
      deps.db.updateHarness(target.id, { cliPath: requestedCliPath });
    }
    return {
      harnessId: target.id,
      harness: loadHarness(deps, target.id),
      created: false,
    };
  }
  const created = deps.db.createHarness({
    adapterId: engine.id,
    nodeId,
    name: `${engine.name} · CLI`,
    mode: 'cli',
    cliPath: requestedCliPath,
    note: MANAGED_DEFAULT_NOTE,
  });
  return {
    harnessId: created.id,
    harness: loadHarness(deps, created.id),
    created: true,
  };
}

function resolveSdkHarness(
  deps: HarnessSynthesizerDeps,
  engine: HarnessEngine,
  existing: HarnessConfig[],
  input: ResolveOrEnsureHarnessInput,
  nodeId: string,
): ResolveOrEnsureHarnessResult {
  const protocols = adapterToCredentialProtocols(engine.id);
  const requestedCredentialId = String(input.credentialId ?? '').trim();

  const createManaged = (preferredCredentialId: string | null): ResolveOrEnsureHarnessResult => {
    const created = deps.db.createHarness({
      adapterId: engine.id,
      nodeId,
      name: `${engine.name} · SDK`,
      mode: 'sdk',
      note: MANAGED_DEFAULT_NOTE,
      preferredCredentialId,
    });
    return {
      harnessId: created.id,
      harness: loadHarness(deps, created.id),
      created: true,
    };
  };

  const reuse = (harness: HarnessConfig): ResolveOrEnsureHarnessResult => ({
    harnessId: harness.id,
    harness,
    created: false,
  });

  if (!requestedCredentialId) {
    // No explicit credential: prefer an enabled default (unpinned) row, then any
    // enabled row. A row the user disabled is never silently revived — a fresh
    // managed row is minted instead, leaving the disabled row untouched.
    const target =
      existing.find((h) => h.enabled && nullPreferred(h)) ??
      existing.find((h) => h.enabled);
    if (target) return reuse(target);
    return createManaged(null);
  }

  // Explicit credential: validate existence + protocol compatibility first.
  const credential = deps.listCredentials().find((c) => c.id === requestedCredentialId);
  if (!credential) {
    throw new HarnessSynthesizerError(
      `凭据不存在: ${requestedCredentialId}`,
      404,
      'credential_not_found',
    );
  }
  const credentialProtocols = credentialProtocolsOf(credential);
  const compatible = credentialProtocols.some((p) => protocols.includes(p));
  if (protocols.length === 0 || !compatible) {
    throw new HarnessSynthesizerError(
      `凭据 ${requestedCredentialId} 的协议与本引擎不兼容`,
      400,
      'credential_protocol_mismatch',
    );
  }

  // 1) A row already pinned to this exact credential wins outright.
  const pinnedRows = existing.filter(
    (h) => String(h.preferredCredentialId ?? '').trim() === requestedCredentialId,
  );
  const pinned = pinnedRows.find((h) => h.enabled) ?? pinnedRows[0];
  if (pinned) return reuse(pinned);

  // 2) Count enabled credentials covering this adapter's protocols. With exactly
  //    one, an existing default row can be reused without re-pointing it (there
  //    is no second credential that could be stranded by the pin).
  const coveringCount = enabledCredentials(deps).filter((c) =>
    credentialCoversProtocols(c, protocols),
  ).length;
  if (coveringCount <= 1) {
    const unpinned = existing.find((h) => h.enabled && nullPreferred(h));
    if (unpinned) return reuse(unpinned);
  }

  // 3) Multiple credentials: mint an independent pinned row so each credential
  //    keeps its own harness and never overwrites another's.
  return createManaged(requestedCredentialId);
}
