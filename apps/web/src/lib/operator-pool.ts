import {
  computeOperatorPoolWeightScoreDelta,
  normalizeOperatorPoolWeight,
  type ReasoningEffort,
} from '@super-agent/protocol';
import { adapterCredentialProtocols } from './adapter-protocols.ts';

/** Live credential source attached to a harness by the control plane. */
export interface HarnessCredentialSource {
  credentialId: string;
  credentialName: string;
  protocol: string;
  baseUrl: string;
  maskedKey?: string | null;
}

export interface OperatorNodeLike {
  id: string;
  name?: string;
  kind?: 'local' | 'remote';
  isLocalWsl?: boolean;
  mountedProjectIds?: readonly string[];
  enabled?: boolean;
  status?: string;
}

/**
 * Nodes eligible to host Commander routes: the control-plane host (`local`)
 * and locally managed WSL2 containers (`isLocalWsl: true`). Plain remote LAN
 * nodes remain excluded.
 */
export function isCommanderEligibleNode(
  node: Pick<OperatorNodeLike, 'kind' | 'isLocalWsl'> | null | undefined,
): boolean {
  return Boolean(node && (node.kind === 'local' || node.isLocalWsl === true));
}

export interface OperatorModelLike {
  id: string;
  name?: string;
  requestModel?: string;
  enabled?: boolean;
  defaultReasoningEffort?: ReasoningEffort;
}

export interface OperatorHarnessRef {
  id: string;
  adapterId?: string;
  nodeId?: string;
  name?: string;
  mode?: string;
  enabled?: boolean;
  availability?: string;
  hasApiKey?: boolean;
  baseUrl?: string;
  /** Optional pin to a credential; mirrors `HarnessConfig.preferredCredentialId`. */
  preferredCredentialId?: string | null;
  credentialSources?: readonly HarnessCredentialSource[];
}

export interface OperatorHarnessLike extends OperatorHarnessRef {
  models: readonly OperatorModelLike[];
}

export interface OperatorEngineLike {
  id: string;
  name: string;
}

/** A single model entry backed by an available node, engine and model. */
export interface AvailableOperatorModelEntry<H extends OperatorHarnessLike> {
  harness: H;
  model: H['models'][number];
}

/** Compact source capsule shown on an aggregated Operator pool row. */
export interface OperatorPoolSource {
  /** Dedupe key (`engineId::nodeId`). */
  key: string;
  /** Human-readable `引擎 · 节点` label. */
  label: string;
  engineId: string;
  engineName: string;
  nodeId: string;
  nodeName: string;
}

/** One aggregated Operator pool row (all sources covering a model id). */
export interface AggregatedOperatorModel<H extends OperatorHarnessRef = OperatorHarnessLike> {
  modelId: string;
  /** Display name; equals `modelId` when the model has no distinct name. */
  displayName: string;
  /** Secondary identifier, empty when it would duplicate `displayName`. */
  subtitle: string;
  entries: Array<{ harness: H; model: OperatorModelLike }>;
  sources: OperatorPoolSource[];
}

/** A node can host Operator work only when enabled and online. */
export function isOperatorNodeAvailable(node: OperatorNodeLike | null | undefined): boolean {
  return Boolean(node && node.enabled !== false && node.status === 'online');
}

/**
 * An engine can serve Operator work only when enabled, not marked unavailable
 * by the control plane, bound to an available node, and — for SDK engines —
 * backed by live credential sources (or a legacy inline API key).
 */
export function isOperatorHarnessAvailable(
  harness: OperatorHarnessRef,
  nodes: readonly OperatorNodeLike[],
): boolean {
  if (harness.enabled === false) return false;
  if (harness.availability === 'unavailable') return false;
  const nodeId = harness.nodeId?.trim() ?? '';
  if (!nodeId) return false;
  const node = nodes.find((n) => n.id === nodeId);
  if (!isOperatorNodeAvailable(node)) return false;
  if (
    harness.mode === 'sdk' &&
    Array.isArray(harness.credentialSources) &&
    harness.credentialSources.length === 0 &&
    !harness.hasApiKey
  ) {
    return false;
  }
  return true;
}

/** A model is selectable only while enabled. */
export function isOperatorModelAvailable(model: OperatorModelLike | null | undefined): boolean {
  return Boolean(model && model.enabled !== false);
}

/** Filter harness models down to available node × engine × model entries. */
export function filterAvailableOperatorModels<H extends OperatorHarnessLike>(
  harnesses: readonly H[],
  nodes: readonly OperatorNodeLike[],
  credentials?: readonly PoolCredentialLike[],
): Array<AvailableOperatorModelEntry<H>> {
  const entries: Array<AvailableOperatorModelEntry<H>> = [];
  for (const harness of harnesses) {
    if (!isOperatorHarnessAvailable(harness, nodes)) continue;
    for (const model of harness.models) {
      if (!isOperatorModelAvailable(model)) continue;
      if (hasCredentialData(credentials) && !isOperatorModelBackedByCredentials(harness, model.id, credentials!)) continue;
      entries.push({ harness, model });
    }
  }
  return entries;
}

function adapterProtocolsFor(harness: Pick<OperatorHarnessRef, 'adapterId'>): readonly string[] {
  return adapterCredentialProtocols(harness.adapterId ?? '');
}

/**
 * True when the credential center cannot validate this harness: CLI engines
 * resolve their own models, adapters without credential protocols are unmanaged
 * and harness payloads without live `credentialSources` carry no evidence.
 */
function skipsCredentialValidation(harness: OperatorHarnessRef): boolean {
  if (harness.mode !== 'sdk') return true;
  if (adapterProtocolsFor(harness).length === 0) return true;
  if (!Array.isArray(harness.credentialSources)) return true;
  // Legacy inline-key configs predate the credential center; keep them visible.
  if (harness.credentialSources.length === 0 && harness.hasApiKey) return true;
  return false;
}

/**
 * Credential data counts only when the credential center actually returned
 * rows; an empty list usually means "not loaded yet" and must not blank the UI.
 */
function hasCredentialData(credentials: readonly PoolCredentialLike[] | undefined): boolean {
  return Array.isArray(credentials) && credentials.length > 0;
}

function credentialBacksModel(
  harness: OperatorHarnessRef,
  modelId: string,
  credentials: readonly PoolCredentialLike[],
): boolean {
  const supportedProtocols = adapterProtocolsFor(harness);
  if (supportedProtocols.length === 0) return false;
  const ordered = eligibleCredentials(
    {
      id: harness.id,
      adapterId: harness.adapterId ?? '',
      mode: harness.mode,
      preferredCredentialId: harness.preferredCredentialId,
    },
    credentials,
    supportedProtocols,
  );
  return ordered.some((cred) => {
    const usable = usableProtocols(cred, supportedProtocols);
    if (usable.length === 0) return false;
    return cred.models.some(
      (model) =>
        model.enabled !== false &&
        model.id === modelId &&
        model.protocols.some((protocol) => usable.includes(protocol)),
    );
  });
}

/**
 * True when the credential center can actually serve `modelId` for this
 * harness: an enabled credential with a usable endpoint for an adapter protocol
 * and an enabled model offering that protocol (mirrors the server's
 * `deriveModelsForSdkHarness`).
 */
export function isOperatorModelBackedByCredentials(
  harness: OperatorHarnessRef,
  modelId: string,
  credentials: readonly PoolCredentialLike[],
): boolean {
  if (skipsCredentialValidation(harness)) return true;
  return credentialBacksModel(harness, modelId, credentials);
}

/**
 * Models an engine can run right now, regardless of Operator pool membership.
 * - CLI engines: the full catalog (the CLI resolves its own models).
 * - SDK engines: models backed by a usable credential (legacy inline-key
 *   configs keep their catalog).
 * Without `credentials` the untouched catalog is returned.
 */
export function getEngineAvailableModels<M extends OperatorModelLike>(
  harness: OperatorHarnessRef & { models: readonly M[] },
  credentials?: readonly PoolCredentialLike[],
): M[] {
  const all = [...harness.models];
  if (!hasCredentialData(credentials) || skipsCredentialValidation(harness)) return all;
  return all.filter((model) => credentialBacksModel(harness, model.id, credentials!));
}

/**
 * Catalog models that are not yet in the Operator dispatch pool but can be
 * added right now: available node × engine × credential-backed model.
 */
export function getOperatorPoolAddCandidates<H extends OperatorHarnessLike>(
  harnesses: readonly H[],
  nodes: readonly OperatorNodeLike[],
  credentials?: readonly PoolCredentialLike[],
): Array<AvailableOperatorModelEntry<H>> {
  const entries: Array<AvailableOperatorModelEntry<H>> = [];
  for (const harness of harnesses) {
    if (!isOperatorHarnessAvailable(harness, nodes)) continue;
    for (const model of harness.models) {
      if (isOperatorModelAvailable(model)) continue;
      if (hasCredentialData(credentials) && !isOperatorModelBackedByCredentials(harness, model.id, credentials!)) continue;
      entries.push({ harness, model });
    }
  }
  return entries;
}

/**
 * Project-scoped usable Operator models: available node × engine × model entries
 * constrained to the project's enabled model allowlist (`harnessId::modelId`).
 * Single source of truth for the project topbar count and the
 * 「当前项目可用 Operator 模型」 modal.
 */
export function getUsableProjectOperatorModels<H extends OperatorHarnessLike>(
  projectHarnesses: readonly H[],
  nodes: readonly OperatorNodeLike[],
  operatorPoolModelIds: ReadonlySet<string>,
  options: {
    includeProjectDisabled?: boolean;
    credentials?: readonly PoolCredentialLike[];
  } = {},
): Array<AvailableOperatorModelEntry<H>> {
  const includeProjectDisabled = options.includeProjectDisabled === true;
  const credentials = options.credentials;
  const entries: Array<AvailableOperatorModelEntry<H>> = [];
  for (const harness of projectHarnesses) {
    if (!isOperatorHarnessAvailable(harness, nodes)) continue;
    for (const model of harness.models) {
      if (!operatorPoolModelIds.has(`${harness.id}::${model.id}`)) continue;
      if (!includeProjectDisabled && (!isOperatorModelAvailable(model) || model.enabled !== true)) continue;
      if (hasCredentialData(credentials) && !isOperatorModelBackedByCredentials(harness, model.id, credentials!)) continue;
      entries.push({ harness, model });
    }
  }
  return entries;
}

/**
 * Aggregate available entries by `model.id`.
 *
 * - Rows dedupe `model.id` so a model whose name equals its id is shown once.
 * - Each row carries compact `引擎 · 节点` source capsules, deduped by engine+node.
 */
export function buildAggregatedOperatorPool<H extends OperatorHarnessRef>(
  entries: ReadonlyArray<{ harness: H; model: OperatorModelLike }>,
  nodes: readonly OperatorNodeLike[],
  engines: readonly OperatorEngineLike[] = [],
): Array<AggregatedOperatorModel<H>> {
  const engineNameById = new Map(engines.map((e) => [e.id, e.name]));
  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name?.trim() || n.id]));
  const rows = new Map<string, AggregatedOperatorModel<H>>();

  for (const entry of entries) {
    if (!isOperatorModelAvailable(entry.model)) continue;
    if (!isOperatorHarnessAvailable(entry.harness, nodes)) continue;

    const modelId = entry.model.id;
    const trimmedName = (entry.model.name ?? '').trim();
    const displayName = trimmedName && trimmedName !== modelId ? trimmedName : modelId;
    const requestModel = (entry.model.requestModel ?? '').trim();
    const subtitle = [requestModel, modelId].find((v) => v && v !== displayName) ?? '';

    let row = rows.get(modelId);
    if (!row) {
      row = {
        modelId,
        displayName,
        subtitle,
        entries: [],
        sources: [],
      };
      rows.set(modelId, row);
    }
    row.entries.push({ harness: entry.harness, model: entry.model });

    const engineId = entry.harness.adapterId?.trim() || entry.harness.id;
    const engineName = engineNameById.get(engineId) ?? engineId;
    const nodeId = entry.harness.nodeId?.trim() || '';
    const nodeName = nodeNameById.get(nodeId) ?? nodeId;
    const sourceKey = `${engineId}::${nodeId}`;
    if (!row.sources.some((source) => source.key === sourceKey)) {
      row.sources.push({
        key: sourceKey,
        label: `${engineName} · ${nodeName}`,
        engineId,
        engineName,
        nodeId,
        nodeName,
      });
    }
  }

  return Array.from(rows.values());
}

export interface PoolCredentialModelLike {
  id: string;
  enabled?: boolean;
  protocols: readonly string[];
}

export interface PoolCredentialLike {
  id: string;
  name: string;
  enabled?: boolean;
  priority?: number;
  createdAt?: string;
  endpoints: ReadonlyArray<{ protocol: string; enabled?: boolean; baseUrl?: string }>;
  models: readonly PoolCredentialModelLike[];
}

export interface PoolEntryLike {
  harness: {
    id: string;
    adapterId: string;
    mode?: string;
    preferredCredentialId?: string | null;
  };
  model: {
    id: string;
    requestModel?: string;
  };
}

function modelIdentity(model: { id: string; requestModel?: string }): string {
  return (model.requestModel?.trim() || model.id).trim().toLowerCase();
}

/**
 * Protocols a credential can actually serve for this adapter: adapter protocols
 * ∩ enabled endpoints. Model protocols are matched against this set so a
 * credential whose endpoints and model protocols never overlap is skipped
 * (mirrors `deriveModelsForSdkHarness` on the server).
 */
function usableProtocols(
  cred: PoolCredentialLike,
  supportedProtocols: readonly string[],
): string[] {
  return supportedProtocols.filter((protocol) =>
    cred.endpoints.some(
      (ep) =>
        ep.enabled !== false &&
        ep.protocol === protocol &&
        (ep.baseUrl === undefined || ep.baseUrl.trim() !== ''),
    ),
  );
}

function eligibleCredentials(
  harness: PoolEntryLike['harness'],
  credentials: readonly PoolCredentialLike[],
  supportedProtocols: readonly string[],
): PoolCredentialLike[] {
  const eligible = credentials.filter(
    (cred) =>
      cred.enabled !== false && usableProtocols(cred, supportedProtocols).length > 0,
  );
  eligible.sort(
    (a, b) =>
      (a.priority ?? 0) - (b.priority ?? 0) ||
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
      a.id.localeCompare(b.id),
  );
  const preferred = harness.preferredCredentialId?.trim() || '';
  if (preferred) {
    const index = eligible.findIndex((cred) => cred.id === preferred);
    if (index > 0) {
      const [pinned] = eligible.splice(index, 1);
      eligible.unshift(pinned);
    }
  }
  return eligible;
}

/**
 * Resolve the effective credential label for each Operator pool entry.
 *
 * Mirrors the server's SDK derivation order (preferred credential first, then
 * priority/createdAt/id, deduped by model id). A label is returned only when
 * the pool contains the same model id backed by two or more distinct credential
 * sources; when every entry shares a single source, all labels are omitted.
 */
export function resolvePoolCredentialLabels(
  entries: readonly PoolEntryLike[],
  credentials: readonly PoolCredentialLike[],
): Map<string, string> {
  const entrySource = new Map<
    string,
    { modelKey: string; credentialId: string; credentialLabel: string }
  >();
  const sourcesByModel = new Map<string, Map<string, string>>();

  for (const entry of entries) {
    if (entry.harness.mode !== 'sdk') continue;
    const supportedProtocols: readonly string[] = adapterCredentialProtocols(
      entry.harness.adapterId,
    );
    if (supportedProtocols.length === 0) continue;
    const ordered = eligibleCredentials(entry.harness, credentials, supportedProtocols);
    for (const cred of ordered) {
      const usable = usableProtocols(cred, supportedProtocols);
      const matched = cred.models.some(
        (model) =>
          model.enabled !== false &&
          model.id === entry.model.id &&
          model.protocols.some((protocol) => usable.includes(protocol)),
      );
      if (!matched) continue;
      const modelKey = modelIdentity(entry.model);
      const credentialLabel = cred.name.trim() || cred.id;
      entrySource.set(`${entry.harness.id}::${entry.model.id}`, {
        modelKey,
        credentialId: cred.id,
        credentialLabel,
      });
      const group = sourcesByModel.get(modelKey) ?? new Map<string, string>();
      group.set(cred.id, credentialLabel);
      sourcesByModel.set(modelKey, group);
      break;
    }
  }

  const labels = new Map<string, string>();
  for (const [entryKey, source] of entrySource) {
    const group = sourcesByModel.get(source.modelKey);
    if (group && group.size >= 2) labels.set(entryKey, source.credentialLabel);
  }
  return labels;
}

/* ============================================================
   Route-level Operator pool model (Settings → Operator 配置).

   The aggregated rows above collapse every engine / node / credential into a
   single model row; the route view below keeps one row per dispatch route so
   each route shows its engine, node, credential and availability on its own
   line instead of squeezing them into truncated capsules.
   ============================================================ */

/** One dispatch route (engine × node × credential) serving a pooled model. */
export interface OperatorPoolRoute<H extends OperatorHarnessRef = OperatorHarnessLike> {
  /** Stable key (`harnessId::modelId`). */
  key: string;
  harnessId: string;
  modelId: string;
  engineId: string;
  engineName: string;
  mode: 'SDK' | 'CLI';
  nodeId: string;
  nodeLabel: string;
  credentialName: string;
  /** Default reasoning effort; `auto` when unset. */
  defaultReasoningEffort: ReasoningEffort;
  /** True while the route's node is enabled and online. */
  available: boolean;
  entry: { harness: H; model: OperatorModelLike };
}

/** All routes serving one pooled model id. */
export interface OperatorPoolRouteGroup<H extends OperatorHarnessRef = OperatorHarnessLike> {
  modelId: string;
  /** Display name; equals `modelId` when the model has no distinct name. */
  displayName: string;
  /** Secondary identifier, empty when it would duplicate `displayName`. */
  subtitle: string;
  routes: Array<OperatorPoolRoute<H>>;
  nodeCount: number;
  engineCount: number;
}

/** Route view filter; empty string / null / undefined means "all". */
export interface OperatorPoolRouteFilter {
  nodeId?: string | null;
  engineId?: string | null;
}

function credentialDisplayName(cred: PoolCredentialLike): string {
  return cred.name.trim() || cred.id;
}

/**
 * First credential (preferred pin first, then priority / createdAt / id) that
 * is enabled, has a usable endpoint for this adapter and offers `modelId`.
 */
function credentialBackingModel(
  harness: OperatorHarnessRef,
  modelId: string,
  credentials: readonly PoolCredentialLike[],
): PoolCredentialLike | null {
  const supportedProtocols = adapterProtocolsFor(harness);
  if (supportedProtocols.length === 0 || credentials.length === 0) return null;
  const ordered = eligibleCredentials(
    {
      id: harness.id,
      adapterId: harness.adapterId ?? '',
      mode: harness.mode,
      preferredCredentialId: harness.preferredCredentialId,
    },
    credentials,
    supportedProtocols,
  );
  for (const cred of ordered) {
    const usable = usableProtocols(cred, supportedProtocols);
    if (usable.length === 0) continue;
    const matched = cred.models.some(
      (model) =>
        model.enabled !== false &&
        model.id === modelId &&
        model.protocols.some((protocol) => usable.includes(protocol)),
    );
    if (matched) return cred;
  }
  return null;
}

/**
 * Name of the credential that will actually serve `modelId` on this harness.
 *
 * Order: CLI engines report 「本机 CLI」; SDK engines resolve
 * `preferredCredentialId` first (through the shared eligibility ordering),
 * then the first credential backing the model, then the credential name the
 * control plane reported on `credentialSources`, and finally 「未绑定」.
 * Only names and ids are read — masked keys never reach the renderer.
 */
export function resolveRouteCredentialName(
  harness: OperatorHarnessRef,
  modelId: string,
  credentials: readonly PoolCredentialLike[] = [],
): string {
  if (harness.mode !== 'sdk') return '本机 CLI';
  const backing = credentialBackingModel(harness, modelId, credentials);
  if (backing) return credentialDisplayName(backing);
  const preferredId = harness.preferredCredentialId?.trim() || '';
  if (preferredId) {
    const pinned = credentials.find((cred) => cred.id === preferredId);
    if (pinned) return credentialDisplayName(pinned);
    const pinnedSource = harness.credentialSources?.find((src) => src.credentialId === preferredId);
    if (pinnedSource?.credentialName.trim()) return pinnedSource.credentialName.trim();
  }
  const firstSource = harness.credentialSources?.[0]?.credentialName.trim();
  return firstSource || '未绑定';
}

function modelDisplayParts(model: OperatorModelLike): { displayName: string; subtitle: string } {
  const modelId = model.id;
  const trimmedName = (model.name ?? '').trim();
  const displayName = trimmedName && trimmedName !== modelId ? trimmedName : modelId;
  const requestModel = (model.requestModel ?? '').trim();
  const subtitle = [requestModel, modelId].find((v) => v && v !== displayName) ?? '';
  return { displayName, subtitle };
}

/**
 * Group available entries by `model.id` and keep one route row per entry.
 * Entries that cannot dispatch right now (disabled model, offline or disabled
 * node, disabled / unavailable engine) are dropped, matching
 * `buildAggregatedOperatorPool`.
 */
export function buildOperatorPoolRouteGroups<H extends OperatorHarnessLike>(
  entries: ReadonlyArray<{ harness: H; model: OperatorModelLike }>,
  nodes: readonly OperatorNodeLike[],
  engines: readonly OperatorEngineLike[] = [],
  credentials: readonly PoolCredentialLike[] = [],
): Array<OperatorPoolRouteGroup<H>> {
  const engineNameById = new Map(engines.map((e) => [e.id, e.name]));
  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name?.trim() || n.id]));
  const groups = new Map<string, OperatorPoolRouteGroup<H>>();

  for (const entry of entries) {
    if (!isOperatorModelAvailable(entry.model)) continue;
    if (!isOperatorHarnessAvailable(entry.harness, nodes)) continue;

    const modelId = entry.model.id;
    let group = groups.get(modelId);
    if (!group) {
      const { displayName, subtitle } = modelDisplayParts(entry.model);
      group = { modelId, displayName, subtitle, routes: [], nodeCount: 0, engineCount: 0 };
      groups.set(modelId, group);
    }

    const engineId = entry.harness.adapterId?.trim() || entry.harness.id;
    const nodeId = entry.harness.nodeId?.trim() || '';
    const node = nodes.find((n) => n.id === nodeId);
    group.routes.push({
      key: `${entry.harness.id}::${modelId}`,
      harnessId: entry.harness.id,
      modelId,
      engineId,
      engineName: engineNameById.get(engineId) ?? engineId,
      mode: entry.harness.mode === 'cli' ? 'CLI' : 'SDK',
      nodeId,
      nodeLabel: nodeNameById.get(nodeId) ?? (nodeId || '—'),
      credentialName: resolveRouteCredentialName(entry.harness, modelId, credentials),
      defaultReasoningEffort: entry.model.defaultReasoningEffort ?? 'auto',
      available: isOperatorNodeAvailable(node),
      entry: { harness: entry.harness, model: entry.model },
    });
  }

  for (const group of groups.values()) {
    group.nodeCount = new Set(group.routes.map((route) => route.nodeId)).size;
    group.engineCount = new Set(group.routes.map((route) => route.engineId)).size;
  }
  return Array.from(groups.values());
}

/** Filter routes by node / engine; groups left with no route are dropped. */
export function filterOperatorPoolRouteGroups<H extends OperatorHarnessRef>(
  groups: readonly OperatorPoolRouteGroup<H>[],
  filter: OperatorPoolRouteFilter = {},
): Array<OperatorPoolRouteGroup<H>> {
  const nodeId = (filter.nodeId ?? '').trim();
  const engineId = (filter.engineId ?? '').trim();
  const out: Array<OperatorPoolRouteGroup<H>> = [];
  for (const group of groups) {
    const routes = group.routes.filter(
      (route) =>
        (!nodeId || route.nodeId === nodeId) && (!engineId || route.engineId === engineId),
    );
    if (routes.length === 0) continue;
    out.push({
      ...group,
      routes,
      nodeCount: new Set(routes.map((route) => route.nodeId)).size,
      engineCount: new Set(routes.map((route) => route.engineId)).size,
    });
  }
  return out;
}

/* ============================================================
   Credential-scoped routes (Phase 4 Wave 4B)

   Every route is identified by `credentialId + harnessId + modelId`. Two
   same-named models backed by different credentials stay two distinct rows —
   nothing is ever folded by `modelId`, so a toggle on one credential can never
   silently overwrite the other.
   ============================================================ */

export type RouteCredentialKind = 'api' | 'subscription' | 'legacy';

/** Minimal shape shared by server pool routes and locally derived options. */
export interface CredentialRouteLike {
  credentialId: string;
  credentialName: string;
  credentialKind: RouteCredentialKind;
  harnessId: string;
  modelId: string;
}

/** Identity of one route: never collapse across credentials. */
export function credentialRouteKey(route: {
  credentialId: string;
  harnessId: string;
  modelId: string;
}): string {
  return `${route.credentialId}::${route.harnessId}::${route.modelId}`;
}

/** All routes served by one credential. */
export interface CredentialRouteGroup<T extends CredentialRouteLike> {
  credentialId: string;
  credentialName: string;
  credentialKind: RouteCredentialKind;
  routes: T[];
}

/**
 * Group routes by credential, preserving every route (no modelId folding).
 * Credentials are ordered by display name then id; routes keep input order.
 */
export function groupRoutesByCredential<T extends CredentialRouteLike>(
  routes: readonly T[],
): Array<CredentialRouteGroup<T>> {
  const groups = new Map<string, CredentialRouteGroup<T>>();
  for (const route of routes) {
    const id = route.credentialId.trim() || `legacy:${route.harnessId}`;
    let group = groups.get(id);
    if (!group) {
      group = {
        credentialId: id,
        credentialName: route.credentialName.trim() || id,
        credentialKind: route.credentialKind,
        routes: [],
      };
      groups.set(id, group);
    }
    group.routes.push(route);
  }
  return Array.from(groups.values()).sort(
    (a, b) =>
      a.credentialName.localeCompare(b.credentialName) ||
      a.credentialId.localeCompare(b.credentialId),
  );
}

/** True when `entries` already contains this exact credential-scoped route. */
export function hasPoolEntry(
  entries: ReadonlyArray<{ credentialId: string; harnessId: string; modelId: string }>,
  route: CredentialRouteLike,
): boolean {
  const key = credentialRouteKey(route);
  return entries.some((entry) => credentialRouteKey(entry) === key);
}

/* ---------------- locally derived route options (Commander / Pelican) ---------------- */

export interface RouteOptionModelLike extends OperatorModelLike {
  credentialId?: string | null;
  credentialName?: string | null;
  credentialKind?: RouteCredentialKind | null;
}

export interface RouteOptionHarnessLike extends OperatorHarnessRef {
  models: readonly RouteOptionModelLike[];
  unavailableReason?: string;
  credentialId?: string | null;
  credentialName?: string | null;
  credentialKind?: RouteCredentialKind | null;
}

/** One selectable route (`credential + harness + model`) for a role picker. */
export interface CredentialRouteOption extends CredentialRouteLike {
  key: string;
  harnessName: string;
  engineId: string;
  engineName: string;
  nodeId: string;
  nodeName: string;
  /** True when this route is hosted inside a locally managed WSL2 container. */
  isLocalWsl?: boolean;
  /** Project IDs mounted into the WSL2 container (when `isLocalWsl` is true). */
  mountedProjectIds?: readonly string[];
  modelName: string;
  available: boolean;
  unavailableReason: string;
}

/** Options for `buildCredentialRouteOptions`. */
export interface BuildCredentialRouteOptionsParams {
  /**
   * When true, strictly exclude routes bound to plain remote LAN nodes
   * (`kind === 'remote' && !isLocalWsl`). Local host and locally managed WSL2
   * containers are allowed. Defaults to false so Operator surfaces keep all
   * remote nodes selectable.
   */
  localOnly?: boolean;
  /**
   * Optional active project ID. When set alongside `localOnly`, routes on WSL2
   * containers that have not mounted this project are marked unavailable with a
   * clear hint.
   */
  projectId?: string;
  /**
   * When true, exclude routes whose harness is explicitly disabled
   * (`harness.enabled === false`). Defaults to false to keep Operator pool
   * compatibility.
   */
  excludeDisabledHarnesses?: boolean;
}

/**
 * Enumerate every credential-backed route from the harness catalog.
 *
 * Credential resolution mirrors the server (`resolveOperatorPoolRoutes`):
 * model-level credential first, then the harness credential / preferred pin,
 * then a per-harness legacy bucket. Availability mirrors the same checks
 * (harness enabled + available, model enabled).
 *
 * Defensively deduplicates by `(credentialId, adapterId, nodeId, modelId)`,
 * preferring available/enabled entries when duplicates exist.
 */
export function buildCredentialRouteOptions(
  harnesses: readonly RouteOptionHarnessLike[],
  nodes: readonly OperatorNodeLike[] = [],
  engines: readonly OperatorEngineLike[] = [],
  params: BuildCredentialRouteOptionsParams = {},
): CredentialRouteOption[] {
  const localOnly = params.localOnly === true;
  const excludeDisabledHarnesses = params.excludeDisabledHarnesses === true;
  const activeProjectId = params.projectId?.trim() || '';
  const engineNameById = new Map(engines.map((e) => [e.id, e.name]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name?.trim() || n.id]));
  const out: CredentialRouteOption[] = [];
  const seenKeys = new Set<string>();
  const indexByDedupe = new Map<string, number>();

  for (const harness of harnesses) {
    const harnessId = harness.id?.trim();
    if (!harnessId) continue;
    if (excludeDisabledHarnesses && harness.enabled === false) continue;
    const harnessCredId = harness.credentialId || harness.preferredCredentialId || null;
    const nodeId = harness.nodeId?.trim() || '';
    const node = nodeId ? nodeById.get(nodeId) : undefined;
    if (localOnly && nodeId && !isCommanderEligibleNode(node)) continue;
    const isLocalWsl = Boolean(node?.isLocalWsl === true);
    const mountedProjectIds = isLocalWsl ? (node?.mountedProjectIds ?? []) : undefined;
    const engineId = harness.adapterId?.trim() || harnessId;

    for (const model of harness.models ?? []) {
      const modelId = model.id?.trim();
      if (!modelId) continue;
      // Only include models enabled in their credential or subscription.
      if (model.enabled === false) continue;
      const credentialId = model.credentialId || harnessCredId || `legacy:${harnessId}`;
      const option: CredentialRouteOption = {
        key: '',
        credentialId,
        credentialName:
          model.credentialName?.trim() ||
          harness.credentialName?.trim() ||
          harness.name?.trim() ||
          credentialId,
        credentialKind: model.credentialKind ?? harness.credentialKind ?? 'legacy',
        harnessId,
        harnessName: harness.name?.trim() || harnessId,
        engineId,
        engineName: engineNameById.get(engineId) ?? engineId,
        nodeId,
        nodeName: nodeNameById.get(nodeId) ?? nodeId,
        ...(isLocalWsl ? { isLocalWsl: true, mountedProjectIds } : {}),
        modelId,
        modelName: model.name?.trim() || modelId,
        available: true,
        unavailableReason: '',
      };
      option.key = credentialRouteKey(option);
      if (harness.enabled === false) {
        option.available = false;
        option.unavailableReason = harness.unavailableReason || '引擎已停用';
      } else if (harness.availability === 'unavailable') {
        option.available = false;
        option.unavailableReason = harness.unavailableReason || '引擎或节点当前不可用';
      } else if (
        isLocalWsl &&
        activeProjectId &&
        !(mountedProjectIds ?? []).includes(activeProjectId)
      ) {
        option.available = false;
        option.unavailableReason = '需先在执行节点中挂载当前项目';
      }

      const dedupeKey = `${option.credentialId || ''}::${option.engineId}::${option.nodeId || ''}::${option.modelId}`;
      const existingIdx = indexByDedupe.get(dedupeKey);
      if (existingIdx !== undefined) {
        const existing = out[existingIdx]!;
        if (!existing.available && option.available) {
          seenKeys.delete(existing.key);
          seenKeys.add(option.key);
          out[existingIdx] = option;
        }
        continue;
      }
      if (seenKeys.has(option.key)) continue;
      seenKeys.add(option.key);
      indexByDedupe.set(dedupeKey, out.length);
      out.push(option);
    }
  }
  return out;
}

/** True when two routes point at the same credential-scoped route. */
export function isSameRoute(
  a: CredentialRouteLike | null | undefined,
  b: CredentialRouteLike | null | undefined,
): boolean {
  if (!a || !b) return false;
  return credentialRouteKey(a) === credentialRouteKey(b);
}

/**
 * Match a persisted role route against a selectable option.
 *
 * A persisted route whose `credentialId` is `null` (legacy rows written before
 * routes were credential-scoped) still matches an option that serves the same
 * `harnessId + modelId`, so the current selection is never shown as missing.
 */
export function matchesRouteOption(
  route: { credentialId?: string | null; harnessId: string; modelId: string } | null | undefined,
  option: CredentialRouteLike,
): boolean {
  if (!route) return false;
  if (route.harnessId !== option.harnessId || route.modelId !== option.modelId) return false;
  const credentialId = (route.credentialId ?? '').trim();
  return !credentialId || credentialId === option.credentialId;
}

/* ---------------- real-time dispatch quota weight ---------------- */

export type OperatorPoolWeightTierKey = 'low' | 'medium' | 'high';

/** Compact preset tiers offered in `OperatorPoolCard` (value = 0–100 weight). */
export const OPERATOR_POOL_WEIGHT_TIERS = [
  { key: 'low', value: 20 },
  { key: 'medium', value: 50 },
  { key: 'high', value: 80 },
] as const satisfies ReadonlyArray<{ key: OperatorPoolWeightTierKey; value: number }>;

export interface OperatorPoolWeightView {
  /** Exact normalized weight (0–100, legacy/missing falls back to 50). */
  weight: number;
  /** Tier highlighted in the segmented control (nearest bucket for custom values). */
  tier: OperatorPoolWeightTierKey;
  /** True when the persisted weight is not one of the 20/50/80 presets. */
  isCustom: boolean;
  /** Recommended dispatch score delta derived from the weight (e.g. 80 -> +18). */
  scoreDelta: number;
}

/** Bucket any raw weight into a tier: `<35` low, `35–65` medium, `>65` high. */
export function operatorPoolWeightTier(weight?: number | null): OperatorPoolWeightTierKey {
  const normalized = normalizeOperatorPoolWeight(weight);
  if (normalized < 35) return 'low';
  if (normalized <= 65) return 'medium';
  return 'high';
}

/** Derive the display view for a route's persisted weight. */
export function resolveOperatorPoolWeightView(weight?: number | null): OperatorPoolWeightView {
  const normalized = normalizeOperatorPoolWeight(weight);
  const tier = operatorPoolWeightTier(normalized);
  const isCustom = !OPERATOR_POOL_WEIGHT_TIERS.some((preset) => preset.value === normalized);
  return {
    weight: normalized,
    tier,
    isCustom,
    scoreDelta: computeOperatorPoolWeightScoreDelta(normalized),
  };
}

/** Chinese i18n source key for a tier label (`t(...)` resolves it to en). */
export function operatorPoolWeightTierLabel(tier: OperatorPoolWeightTierKey): string {
  switch (tier) {
    case 'low':
      return '低';
    case 'high':
      return '高';
    default:
      return '中';
  }
}

/** Signed score delta label: `+18`, `0`, `-18`. */
export function formatOperatorPoolWeightDelta(delta: number): string {
  const rounded = Math.round(delta * 10) / 10;
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

/* ============================================================
   Credential -> Model compact aggregation (OperatorPoolCard & ProjectModelsModal)
   ============================================================ */

export interface PoolRouteItemLike {
  credentialId: string;
  credentialName: string;
  credentialKind: RouteCredentialKind;
  harnessId: string;
  adapterId: string;
  nodeId: string;
  nodeName: string;
  modelId: string;
  modelName: string;
  enabled: boolean;
  weight?: number;
  available: boolean;
  unavailableReason: string | null;
  updatedBy: 'user' | 'commander' | 'system' | null;
}

export interface AggregatedCredentialModelRow<R extends PoolRouteItemLike = PoolRouteItemLike> {
  key: string;
  credentialId: string;
  credentialName: string;
  credentialKind: RouteCredentialKind;
  modelId: string;
  modelName: string;
  adapterIds: string[];
  nodeIds: string[];
  nodeNames: string[];
  onlineNodeCount: number;
  available: boolean;
  /** True when at least one underlying route is enabled. */
  enabled: boolean;
  /** True when every underlying route is enabled. */
  allEnabled: boolean;
  /** Rounded average normalized weight across underlying routes. */
  weight: number;
  /** True when underlying routes do not all share the same normalized weight. */
  weightsMixed: boolean;
  updatedBy: 'user' | 'commander' | 'system' | null;
  routes: R[];
}

export interface AggregatedCredentialPoolGroup<R extends PoolRouteItemLike = PoolRouteItemLike> {
  credentialId: string;
  credentialName: string;
  credentialKind: RouteCredentialKind;
  enabledCount: number;
  totalCount: number;
  models: Array<AggregatedCredentialModelRow<R>>;
}

/**
 * Fold `model × harness × node` pool routes into compact `credential → model`
 * rows so each credential card lists every unique model once while preserving
 * all underlying routes for batch enable/disable and weight updates.
 */
export function aggregatePoolRoutesByCredentialModel<R extends PoolRouteItemLike>(
  routes: readonly R[],
): Array<AggregatedCredentialPoolGroup<R>> {
  const byCred = new Map<
    string,
    {
      credentialId: string;
      credentialName: string;
      credentialKind: RouteCredentialKind;
      byModel: Map<string, R[]>;
    }
  >();

  for (const route of routes) {
    const credentialId = route.credentialId.trim() || `legacy:${route.harnessId}`;
    let cred = byCred.get(credentialId);
    if (!cred) {
      cred = {
        credentialId,
        credentialName: route.credentialName.trim() || credentialId,
        credentialKind: route.credentialKind,
        byModel: new Map(),
      };
      byCred.set(credentialId, cred);
    }
    const bucket = cred.byModel.get(route.modelId) ?? [];
    bucket.push(route);
    cred.byModel.set(route.modelId, bucket);
  }

  const groups: Array<AggregatedCredentialPoolGroup<R>> = [];
  for (const cred of byCred.values()) {
    const models: Array<AggregatedCredentialModelRow<R>> = [];
    for (const [modelId, bucket] of cred.byModel.entries()) {
      const adapterIds: string[] = [];
      const nodeIds: string[] = [];
      const nodeNames: string[] = [];
      const onlineNodeIds = new Set<string>();
      const weightValues: number[] = [];
      let updatedBy: 'user' | 'commander' | 'system' | null = null;
      let modelName = modelId;

      for (const route of bucket) {
        if (route.modelName?.trim() && modelName === modelId) {
          modelName = route.modelName.trim();
        }
        if (route.adapterId && !adapterIds.includes(route.adapterId)) {
          adapterIds.push(route.adapterId);
        }
        const nId = route.nodeId?.trim() || '';
        const nName = route.nodeName?.trim() || nId;
        if (nId && !nodeIds.includes(nId)) nodeIds.push(nId);
        if (nName && !nodeNames.includes(nName)) nodeNames.push(nName);
        if (route.available && nId) onlineNodeIds.add(nId);
        weightValues.push(normalizeOperatorPoolWeight(route.weight));
        if (route.updatedBy) {
          // Prefer explicit human / commander attribution over system/null.
          if (!updatedBy || updatedBy === 'system') updatedBy = route.updatedBy;
        }
      }

      const uniqueWeights = new Set(weightValues);
      const avgWeight =
        weightValues.length > 0
          ? Math.round(weightValues.reduce((sum, w) => sum + w, 0) / weightValues.length)
          : 50;
      const enabledCount = bucket.filter((r) => r.enabled).length;

      models.push({
        key: `${cred.credentialId}::${modelId}`,
        credentialId: cred.credentialId,
        credentialName: cred.credentialName,
        credentialKind: cred.credentialKind,
        modelId,
        modelName,
        adapterIds,
        nodeIds,
        nodeNames,
        onlineNodeCount: onlineNodeIds.size,
        available: bucket.some((r) => r.available),
        enabled: enabledCount > 0,
        allEnabled: enabledCount === bucket.length,
        weight: normalizeOperatorPoolWeight(avgWeight),
        weightsMixed: uniqueWeights.size > 1,
        updatedBy,
        routes: bucket,
      });
    }

    models.sort((a, b) => a.modelName.localeCompare(b.modelName) || a.modelId.localeCompare(b.modelId));
    groups.push({
      credentialId: cred.credentialId,
      credentialName: cred.credentialName,
      credentialKind: cred.credentialKind,
      enabledCount: models.filter((m) => m.enabled).length,
      totalCount: models.length,
      models,
    });
  }

  return groups.sort(
    (a, b) =>
      a.credentialName.localeCompare(b.credentialName) ||
      a.credentialId.localeCompare(b.credentialId),
  );
}

/**
 * Number of deduplicated `credential → model` rows, i.e. exactly the rows the
 * Operator pool card lists. Badges must use this instead of the raw
 * harness-route count so the sidebar never contradicts the card.
 */
export function countAggregatedPoolModels<R extends PoolRouteItemLike>(
  routes: readonly R[],
): number {
  return aggregatePoolRoutesByCredentialModel(routes).reduce(
    (sum, group) => sum + group.totalCount,
    0,
  );
}

export interface ProjectModelTargetRef {
  harnessId: string;
  modelId: string;
  enabled: boolean;
  blocked: boolean;
}

export interface ProjectCredentialModelItem {
  key: string;
  credentialId: string;
  modelId: string;
  modelName: string;
  checked: boolean;
  partial: boolean;
  blocked: boolean;
  adapterIds: string[];
  nodeNames: string[];
  targets: ProjectModelTargetRef[];
}

export interface ProjectCredentialModelGroup {
  credentialId: string;
  credentialName: string;
  credentialKind: RouteCredentialKind;
  enabledCount: number;
  totalCount: number;
  models: ProjectCredentialModelItem[];
}

/**
 * Group project-selectable Operator models strictly by `credential → model`,
 * removing duplicate `cred · adapter · cred` headings and collapsing multiple
 * harnesses/nodes for the same `(credentialId, modelId)` into one checkbox.
 */
export function groupProjectModelsByCredential(
  harnesses: readonly RouteOptionHarnessLike[],
  nodes: readonly OperatorNodeLike[],
  operatorPoolModelIds: ReadonlySet<string>,
): ProjectCredentialModelGroup[] {
  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name?.trim() || n.id]));
  const byCred = new Map<
    string,
    {
      credentialId: string;
      credentialName: string;
      credentialKind: RouteCredentialKind;
      byModel: Map<
        string,
        {
          modelId: string;
          modelName: string;
          adapterIds: string[];
          nodeNames: string[];
          targets: ProjectModelTargetRef[];
        }
      >;
    }
  >();

  for (const h of harnesses) {
    const harnessCredId = h.credentialId || h.preferredCredentialId || null;
    const blocked = h.enabled === false || h.availability === 'unavailable';
    const nodeId = h.nodeId?.trim() || '';
    const nodeName = nodeNameById.get(nodeId) ?? nodeId;
    const adapterId = h.adapterId?.trim() || h.id;

    for (const m of h.models ?? []) {
      if (!operatorPoolModelIds.has(`${h.id}::${m.id}`)) continue;
      const credentialId = m.credentialId || harnessCredId || `legacy:${h.id}`;
      const rawCredName =
        m.credentialName?.trim() ||
        h.credentialName?.trim() ||
        h.name?.trim() ||
        credentialId;
      const credentialKind: RouteCredentialKind =
        m.credentialKind ?? h.credentialKind ?? 'legacy';

      let cred = byCred.get(credentialId);
      if (!cred) {
        cred = {
          credentialId,
          credentialName: rawCredName,
          credentialKind,
          byModel: new Map(),
        };
        byCred.set(credentialId, cred);
      }

      let modelBucket = cred.byModel.get(m.id);
      if (!modelBucket) {
        modelBucket = {
          modelId: m.id,
          modelName: m.name?.trim() || m.id,
          adapterIds: [],
          nodeNames: [],
          targets: [],
        };
        cred.byModel.set(m.id, modelBucket);
      }

      if (adapterId && !modelBucket.adapterIds.includes(adapterId)) {
        modelBucket.adapterIds.push(adapterId);
      }
      if (nodeName && !modelBucket.nodeNames.includes(nodeName)) {
        modelBucket.nodeNames.push(nodeName);
      }
      if (!modelBucket.targets.some((tgt) => tgt.harnessId === h.id && tgt.modelId === m.id)) {
        modelBucket.targets.push({
          harnessId: h.id,
          modelId: m.id,
          enabled: m.enabled !== false,
          blocked,
        });
      }
    }
  }

  const groups: ProjectCredentialModelGroup[] = [];
  for (const cred of byCred.values()) {
    const models: ProjectCredentialModelItem[] = [];
    for (const bucket of cred.byModel.values()) {
      const selectable = bucket.targets.filter((t) => !t.blocked);
      const effectiveList = selectable.length > 0 ? selectable : bucket.targets;
      const onCount = effectiveList.filter((t) => t.enabled).length;
      models.push({
        key: `${cred.credentialId}::${bucket.modelId}`,
        credentialId: cred.credentialId,
        modelId: bucket.modelId,
        modelName: bucket.modelName,
        checked: onCount > 0 && onCount === effectiveList.length,
        partial: onCount > 0 && onCount < effectiveList.length,
        blocked: selectable.length === 0,
        adapterIds: bucket.adapterIds,
        nodeNames: bucket.nodeNames,
        targets: bucket.targets,
      });
    }
    models.sort((a, b) => a.modelName.localeCompare(b.modelName) || a.modelId.localeCompare(b.modelId));
    groups.push({
      credentialId: cred.credentialId,
      credentialName: cred.credentialName,
      credentialKind: cred.credentialKind,
      enabledCount: models.filter((m) => m.checked || m.partial).length,
      totalCount: models.length,
      models,
    });
  }

  return groups.sort(
    (a, b) =>
      a.credentialName.localeCompare(b.credentialName) ||
      a.credentialId.localeCompare(b.credentialId),
  );
}

export interface ProjectOperatorModelCounts {
  /** Deduplicated `(credentialId, modelId)` entries with at least one enabled target. */
  enabledModelCount: number;
  /** Total deduplicated `(credentialId, modelId)` entries in the project pool. */
  totalModelCount: number;
  /** Executable (non-blocked and enabled) `harness × model` dispatch routes. */
  routeCount: number;
}

/**
 * Count deduplicated project Operator models using the exact same grouping and
 * enablement rules as `groupProjectModelsByCredential`, ensuring the topbar
 * badge always matches the sum of `enabledCount` inside `ProjectModelsModal`.
 */
export function countProjectOperatorModels(
  harnesses: readonly RouteOptionHarnessLike[],
  nodes: readonly OperatorNodeLike[],
  operatorPoolModelIds: ReadonlySet<string>,
): ProjectOperatorModelCounts {
  const groups = groupProjectModelsByCredential(harnesses, nodes, operatorPoolModelIds);
  let enabledModelCount = 0;
  let totalModelCount = 0;
  let routeCount = 0;
  for (const group of groups) {
    enabledModelCount += group.enabledCount;
    totalModelCount += group.totalCount;
    for (const item of group.models) {
      routeCount += item.targets.filter((tgt) => !tgt.blocked && tgt.enabled).length;
    }
  }
  return { enabledModelCount, totalModelCount, routeCount };
}

/**
 * Join unique non-empty route metadata segments (e.g. engine, credential, node)
 * without repeating values that already appear (case-insensitive).
 */
export function formatUniqueRouteHint(parts: ReadonlyArray<string | null | undefined>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.join(' · ');
}
