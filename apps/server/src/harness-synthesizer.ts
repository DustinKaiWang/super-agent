import {
  adapterToCredentialProtocols,
  resolveEffectiveAdaptersForCredential,
} from '@super-agent/protocol';
import type {
  Credential,
  CredentialAdapterId,
  CredentialProtocol,
  HarnessConfig,
  HarnessEngine,
  HarnessMode,
} from '@super-agent/protocol';
import type { NodeInfoRecord } from './db.js';

/**
 * Harness synthesizer — 1-credential-per-harness factory.
 *
 * Every active route is deterministically keyed by `(credentialId, adapterId, nodeId)`:
 * - `kind === 'api'` credentials synthesize one `mode: 'sdk'` harness per
 *   `(cred.id, adapterId, nodeId)` across `resolveEffectiveAdaptersForCredential(cred)`
 *   and target nodes (`nodeIds` when non-empty, else all enabled online nodes).
 * - `kind === 'subscription'` credentials synthesize/maintain one `mode: 'cli'`
 *   harness per `(cred.id, sub.adapterId, sub.nodeId)`.
 *
 * Two credentials exposing the same model name (or a subscription and an API
 * credential on the same node) always receive independent harness rows so
 * routes never overwrite each other. Offline nodes keep credentials intact and
 * mark their synthesized harnesses `enabled: false`, automatically recovering
 * when the node comes back online.
 */

/** HTTP-mappable error for route wiring (400 validation / 404 missing). */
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
    enabled?: boolean;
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
  /** Optional idempotent deduplication of legacy duplicate credential-bound harnesses. */
  deduplicateHarnesses?(): unknown;
}

/** Credential shape consumed by the synthesizer (accepts full or public records). */
export type SynthesizerCredential = Pick<Credential, 'id' | 'enabled' | 'endpoints'> &
  Partial<Pick<Credential, 'name' | 'kind' | 'enabledAdapters' | 'nodeIds' | 'subscription'>>;

export interface HarnessSynthesizerDeps {
  db: HarnessSynthesizerDb;
  /** Engine catalog (same shape as `Orchestrator.listEngines()`). */
  engines: HarnessEngine[];
  /** Credential-center list (full or public records). */
  listCredentials(): Array<SynthesizerCredential>;
  /** Optional hydration hook; falls back to `db.listHarnesses()` when absent. */
  getHydratedHarness?(harnessId: string): HarnessConfig | null;
}

export interface SyncManagedSdkHarnessesResult {
  createdIds: string[];
  updatedIds: string[];
  disabledIds: string[];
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

const MANAGED_DEFAULT_NOTE = '';

/** CLI-only adapters that can also be synthesized from API credentials. */
const CLI_API_SYNTHESIS_ADAPTERS: ReadonlySet<string> = new Set(['grok-build']);

/** Engines supporting SDK mode: no explicit restriction, or `'sdk'` listed. */
function supportsSdk(engine: HarnessEngine): boolean {
  if (!engine.supportedModes) return true;
  return engine.supportedModes.includes('sdk');
}

function supportsMode(engine: HarnessEngine, mode: HarnessMode): boolean {
  if (!engine.supportedModes) return true;
  return engine.supportedModes.includes(mode);
}

/** True when a credential has an enabled endpoint with a non-empty Base URL in `protocols`. */
function credentialCoversProtocols(
  credential: SynthesizerCredential,
  protocols: CredentialProtocol[],
): boolean {
  if (protocols.length === 0) return false;
  if (credential.enabled === false) return false;
  if ((credential.kind ?? 'api') === 'subscription') return false;
  const endpoints = Array.isArray(credential.endpoints) ? credential.endpoints : [];
  return endpoints.some(
    (ep) =>
      ep.enabled !== false &&
      protocols.includes(ep.protocol) &&
      String(ep.baseUrl ?? '').trim() !== '',
  );
}

function credentialProtocolsOf(credential: SynthesizerCredential): CredentialProtocol[] {
  const endpoints = Array.isArray(credential.endpoints) ? credential.endpoints : [];
  return endpoints.filter((ep) => ep.enabled !== false).map((ep) => ep.protocol);
}

function isNodeOnline(node: NodeInfoRecord | undefined): boolean {
  if (!node) return false;
  return node.enabled !== false && node.status !== 'offline';
}

function formatSynthesizedName(credentialName: string | undefined, engineName: string): string {
  const label = String(credentialName ?? '').trim();
  if (!label) return engineName;
  return `${label} · ${engineName}`;
}

function routeKey(credentialId: string, adapterId: string, nodeId: string): string {
  return `${credentialId}\u0000${adapterId}\u0000${nodeId}`;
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
 * Synchronize all credential-backed harnesses using 1-credential-per-harness
 * isolation keyed by `(credentialId, adapterId, nodeId)`.
 *
 * - Never merges multiple credentials into a single harness row.
 * - Keeps credentials intact when a bound node goes offline; disables the
 *   affected synthesized harness and re-enables it automatically on reconnect.
 * - Disables (never hard-deletes) stale credential-bound harnesses when a
 *   credential is deleted, disabled, an adapter is unchecked, or a node is
 *   removed from `nodeIds`.
 */
export function synthesizeHarnesses(
  deps: HarnessSynthesizerDeps,
): SyncManagedSdkHarnessesResult {
  const createdIds: string[] = [];
  const updatedIds: string[] = [];
  const disabledIds: string[] = [];
  let skipped = 0;

  const allNodes = deps.db.listNodes();
  const nodeById = new Map(allNodes.map((n) => [n.id, n]));
  const onlineNodes = allNodes.filter((n) => isNodeOnline(n));
  const engineById = new Map(deps.engines.map((e) => [e.id, e]));

  deps.db.deduplicateHarnesses?.();
  const existingHarnesses = deps.db.listHarnesses();
  const existingByKey = new Map<string, HarnessConfig>();
  const duplicateHarnesses: HarnessConfig[] = [];
  for (const h of existingHarnesses) {
    const credId = String(h.preferredCredentialId ?? '').trim();
    const nodeId = String(h.nodeId ?? '').trim();
    if (!credId) continue;
    const key = routeKey(credId, h.adapterId, nodeId);
    const prev = existingByKey.get(key);
    if (!prev) {
      existingByKey.set(key, h);
    } else if (!prev.enabled && h.enabled) {
      duplicateHarnesses.push(prev);
      existingByKey.set(key, h);
    } else {
      duplicateHarnesses.push(h);
    }
  }
  for (const dup of duplicateHarnesses) {
    if (dup.enabled) {
      deps.db.updateHarness(dup.id, { enabled: false });
      disabledIds.push(dup.id);
    }
  }

  interface DesiredRoute {
    credentialId: string;
    adapterId: string;
    nodeId: string;
    mode: HarnessMode;
    name: string;
    shouldEnable: boolean;
  }
  const desiredByKey = new Map<string, DesiredRoute>();

  for (const cred of deps.listCredentials()) {
    const kind = cred.kind ?? 'api';
    if (kind === 'subscription') {
      const sub = cred.subscription;
      if (!sub || !sub.adapterId || !sub.nodeId) continue;
      const engine = engineById.get(sub.adapterId);
      if (!engine) continue;
      const node = nodeById.get(sub.nodeId);
      const shouldEnable = cred.enabled !== false && isNodeOnline(node);
      const key = routeKey(cred.id, sub.adapterId, sub.nodeId);
      desiredByKey.set(key, {
        credentialId: cred.id,
        adapterId: sub.adapterId,
        nodeId: sub.nodeId,
        mode: 'cli',
        name: formatSynthesizedName(cred.name, engine.name),
        shouldEnable,
      });
      continue;
    }

    // kind === 'api'
    if (cred.enabled === false) continue;
    const effectiveAdapters = resolveEffectiveAdaptersForCredential({
      kind: 'api',
      endpoints: Array.isArray(cred.endpoints) ? cred.endpoints : [],
      enabledAdapters: cred.enabledAdapters ?? null,
      subscription: null,
    });
    if (effectiveAdapters.length === 0) continue;

    const explicitNodeIds = Array.isArray(cred.nodeIds)
      ? cred.nodeIds.map((id) => id.trim()).filter(Boolean)
      : [];
    const targetNodes: Array<{ nodeId: string; online: boolean }> =
      explicitNodeIds.length > 0
        ? [...new Set(explicitNodeIds)].map((nodeId) => ({
            nodeId,
            online: isNodeOnline(nodeById.get(nodeId)),
          }))
        : onlineNodes.map((n) => ({ nodeId: n.id, online: true }));

    for (const adapterId of effectiveAdapters) {
      const engine = engineById.get(adapterId);
      if (!engine) continue;
      const synthMode: HarnessMode | null = supportsSdk(engine)
        ? 'sdk'
        : CLI_API_SYNTHESIS_ADAPTERS.has(adapterId) && supportsMode(engine, 'cli')
          ? 'cli'
          : null;
      if (!synthMode) continue;
      const protocols = adapterToCredentialProtocols(adapterId);
      if (!credentialCoversProtocols(cred, protocols)) continue;

      for (const target of targetNodes) {
        const key = routeKey(cred.id, adapterId, target.nodeId);
        desiredByKey.set(key, {
          credentialId: cred.id,
          adapterId,
          nodeId: target.nodeId,
          mode: synthMode,
          name: formatSynthesizedName(cred.name, engine.name),
          shouldEnable: target.online,
        });
      }
    }
  }

  // Reconcile desired routes: create missing, update changed enable/name.
  for (const [key, desired] of desiredByKey) {
    const existing = existingByKey.get(key);
    if (!existing) {
      const created = deps.db.createHarness({
        adapterId: desired.adapterId,
        nodeId: desired.nodeId,
        name: desired.name,
        mode: desired.mode,
        note: MANAGED_DEFAULT_NOTE,
        enabled: desired.shouldEnable,
        preferredCredentialId: desired.credentialId,
      });
      createdIds.push(created.id);
      continue;
    }

    const patch: { enabled?: boolean; name?: string } = {};
    if (Boolean(existing.enabled) !== desired.shouldEnable) {
      patch.enabled = desired.shouldEnable;
    }
    if (existing.name !== desired.name) {
      patch.name = desired.name;
    }
    if (Object.keys(patch).length > 0) {
      deps.db.updateHarness(existing.id, patch);
      if (patch.enabled === false) disabledIds.push(existing.id);
      else updatedIds.push(existing.id);
    } else {
      skipped += 1;
    }
  }

  // Disable stale credential-bound harnesses (credential deleted/disabled,
  // adapter unchecked, or node removed from `nodeIds`). Keep rows intact to
  // preserve historical `sessions` and `usage_ledger` references, and clear
  // dangling `preferred_credential_id` when the backing credential no longer
  // exists.
  const existingCredIds = new Set(deps.listCredentials().map((c) => c.id));
  for (const h of existingHarnesses) {
    const credId = String(h.preferredCredentialId ?? '').trim();
    if (!credId) continue;
    const nodeId = String(h.nodeId ?? '').trim();
    const key = routeKey(credId, h.adapterId, nodeId);
    if (desiredByKey.has(key)) continue;
    const isDeletedCred = !existingCredIds.has(credId);
    if (h.enabled || isDeletedCred) {
      const patch: { enabled?: boolean; preferredCredentialId?: string | null } = {};
      if (h.enabled) patch.enabled = false;
      if (isDeletedCred) patch.preferredCredentialId = null;
      deps.db.updateHarness(h.id, patch);
      if (patch.enabled === false) disabledIds.push(h.id);
    }
  }

  return { createdIds, updatedIds, disabledIds, skipped };
}

/** Backwards-compatible alias for existing callers. */
export const syncManagedSdkHarnesses = synthesizeHarnesses;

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
 * dispatch request, preserving 1-credential-per-harness isolation when
 * `credentialId` is specified.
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
  const requestedCredentialId = String(input.credentialId ?? '').trim();

  if (requestedCredentialId) {
    const pinnedRows = existing.filter(
      (h) => String(h.preferredCredentialId ?? '').trim() === requestedCredentialId,
    );
    const pinned = pinnedRows.find((h) => h.enabled) ?? pinnedRows[0];
    if (pinned) {
      if (requestedCliPath && requestedCliPath !== String(pinned.cliPath ?? '').trim()) {
        deps.db.updateHarness(pinned.id, { cliPath: requestedCliPath });
      }
      return {
        harnessId: pinned.id,
        harness: loadHarness(deps, pinned.id),
        created: false,
      };
    }
    const cred = deps.listCredentials().find((c) => c.id === requestedCredentialId);
    const created = deps.db.createHarness({
      adapterId: engine.id,
      nodeId,
      name: formatSynthesizedName(cred?.name, engine.name),
      mode: 'cli',
      cliPath: requestedCliPath,
      note: MANAGED_DEFAULT_NOTE,
      preferredCredentialId: requestedCredentialId,
    });
    return {
      harnessId: created.id,
      harness: loadHarness(deps, created.id),
      created: true,
    };
  }

  if (existing.length > 0) {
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
    name: engine.name,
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

  const createManaged = (
    preferredCredentialId: string | null,
    credentialName?: string,
  ): ResolveOrEnsureHarnessResult => {
    const created = deps.db.createHarness({
      adapterId: engine.id,
      nodeId,
      name: preferredCredentialId
        ? formatSynthesizedName(credentialName, engine.name)
        : engine.name,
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
    const target =
      existing.find((h) => h.enabled && nullPreferred(h)) ??
      existing.find((h) => h.enabled);
    if (target) return reuse(target);
    return createManaged(null);
  }

  // Explicit credential: validate existence, kind === 'api', and compatibility.
  const credential = deps.listCredentials().find((c) => c.id === requestedCredentialId);
  if (!credential) {
    throw new HarnessSynthesizerError(
      `凭据不存在: ${requestedCredentialId}`,
      404,
      'credential_not_found',
    );
  }
  if ((credential.kind ?? 'api') === 'subscription') {
    throw new HarnessSynthesizerError(
      `订阅凭据 ${requestedCredentialId} 不能用于 SDK 模式`,
      400,
      'credential_kind_mismatch',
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
  if (credential.enabledAdapters != null) {
    const effective = resolveEffectiveAdaptersForCredential({
      kind: 'api',
      endpoints: Array.isArray(credential.endpoints) ? credential.endpoints : [],
      enabledAdapters: credential.enabledAdapters,
      subscription: null,
    });
    if (!effective.includes(engine.id as CredentialAdapterId)) {
      throw new HarnessSynthesizerError(
        `凭据 ${requestedCredentialId} 未勾选启用引擎 ${engine.id}`,
        400,
        'credential_adapter_disabled',
      );
    }
  }

  // Always prefer an existing row strictly pinned to this exact credential.
  const pinnedRows = existing.filter(
    (h) => String(h.preferredCredentialId ?? '').trim() === requestedCredentialId,
  );
  const pinned = pinnedRows.find((h) => h.enabled) ?? pinnedRows[0];
  if (pinned) return reuse(pinned);

  // Never hijack another credential's row or an unpinned row when a concrete
  // credentialId was requested — keep strict 1-credential-per-harness isolation.
  return createManaged(requestedCredentialId, credential.name);
}
