import { adapterToCredentialProtocols } from '@super-agent/protocol';
import type { ReasoningEffort } from '@super-agent/protocol';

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
  enabled?: boolean;
  status?: string;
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
  return adapterToCredentialProtocols(harness.adapterId ?? '');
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
    const supportedProtocols: readonly string[] = adapterToCredentialProtocols(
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
