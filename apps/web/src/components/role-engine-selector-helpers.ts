import type { CredentialProtocol, HarnessMode } from '@super-agent/protocol';
import { adapterCredentialProtocols } from '../lib/adapter-protocols.ts';
import { isCommanderEligibleNode } from '../lib/operator-pool.ts';

/* ============================================================
   RoleEngineSelector pure helpers (Wave 2A)

   Framework-free so `node --import tsx --test` can import them
   directly — no React, no CSS, no DOM. The structural `*Like`
   types are deliberate subsets of the protocol types
   (`HarnessEngine` / `NodeInfo` / `CredentialPublic` /
   `HarnessConfig`) and are satisfied by them as-is, mirroring
   `apps/web/src/lib/operator-pool.ts`.
   ============================================================ */

/** Canonical mode ordering used by every selector surface. */
export const ROLE_ENGINE_MODE_ORDER: readonly HarnessMode[] = ['sdk', 'cli'];

export interface RoleEngineLike {
  id: string;
  name?: string;
  defaultMode?: HarnessMode;
  supportedModes?: readonly HarnessMode[];
  cliBinaryHint?: string;
}

export interface RoleNodeLike {
  id: string;
  name?: string;
  kind?: 'local' | 'remote';
  isLocalWsl?: boolean;
  status?: 'online' | 'offline';
  enabled?: boolean;
}

export interface RoleCredentialEndpointLike {
  protocol: CredentialProtocol;
  baseUrl?: string;
  enabled?: boolean;
}

export interface RoleCredentialModelLike {
  id: string;
  name?: string;
  protocols?: readonly CredentialProtocol[];
  enabled?: boolean;
}

export interface RoleCredentialLike {
  id: string;
  name?: string;
  enabled?: boolean;
  endpoints?: readonly RoleCredentialEndpointLike[];
  models?: readonly RoleCredentialModelLike[];
}

export interface RoleHarnessLike {
  id?: string;
  adapterId?: string;
  mode?: string;
  nodeId?: string;
  cliPath?: string;
  preferredCredentialId?: string | null;
}

/** One SDK model a credential can actually serve for the adapter. */
export interface SdkSelectableModel {
  id: string;
  /** Display name; falls back to `id` when the credential carries no name. */
  name: string;
  protocols: CredentialProtocol[];
  credentialId: string;
  credentialName: string;
}

/** The persisted shape a role selector emits / receives. */
export interface RoleSelectionValue {
  adapterId: string;
  mode: HarnessMode;
  nodeId: string;
  /** `null` = auto (credential center priority). */
  credentialId: string | null;
  modelId: string;
  cliPath: string;
}

export interface HydrateRoleSelectionInput {
  selection?: Partial<RoleSelectionValue> | null;
  engines: readonly RoleEngineLike[];
  nodes: readonly RoleNodeLike[];
  credentials: readonly RoleCredentialLike[];
  harnesses?: readonly RoleHarnessLike[];
  /** When true, restrict selectable/default nodes to `kind === 'local'`. */
  localOnly?: boolean;
}

export interface HydratedRoleSelection extends RoleSelectionValue {
  engine: RoleEngineLike | null;
  modeOptions: HarnessMode[];
  compatibleCredentials: RoleCredentialLike[];
  models: SdkSelectableModel[];
  /** True when at least one field had to be repaired / normalized. */
  repaired: boolean;
}

function trim(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * Modes an engine can run in, in canonical order.
 *
 * Mirrors the server rules: an explicit `supportedModes` list is authoritative
 * (an empty list therefore means "no mode"), otherwise `sdk` is always allowed
 * and `cli` requires a non-empty `cliBinaryHint`.
 */
export function getEngineSupportedModes(
  engine: RoleEngineLike | null | undefined,
): HarnessMode[] {
  if (!engine) return [];
  const allowed = engine.supportedModes;
  if (Array.isArray(allowed)) {
    return ROLE_ENGINE_MODE_ORDER.filter((mode) => allowed.includes(mode));
  }
  const modes: HarnessMode[] = ['sdk'];
  if (trim(engine.cliBinaryHint).length > 0) modes.push('cli');
  return modes;
}

/** Enabled protocols a credential can serve right now (enabled endpoint + Base URL). */
function usableProtocolsForCredential(
  credential: RoleCredentialLike,
  supported: readonly CredentialProtocol[],
): CredentialProtocol[] {
  const endpoints = Array.isArray(credential.endpoints) ? credential.endpoints : [];
  const usable: CredentialProtocol[] = [];
  for (const endpoint of endpoints) {
    if (endpoint.enabled === false) continue;
    if (trim(endpoint.baseUrl).length === 0) continue;
    if (!supported.includes(endpoint.protocol)) continue;
    if (!usable.includes(endpoint.protocol)) usable.push(endpoint.protocol);
  }
  return usable;
}

/**
 * Credentials that can actually serve `adapterId`: enabled, with at least one
 * enabled endpoint carrying a Base URL in one of the adapter's protocols.
 * Order follows the input array (credential-center ordering wins).
 */
export function filterCompatibleCredentials<C extends RoleCredentialLike>(
  adapterId: string,
  credentials: readonly C[] | null | undefined,
): C[] {
  const supported = adapterCredentialProtocols(trim(adapterId));
  if (supported.length === 0) return [];
  const list = Array.isArray(credentials) ? credentials : [];
  return list.filter(
    (credential) =>
      credential.enabled !== false &&
      usableProtocolsForCredential(credential, supported).length > 0,
  );
}

function normalizeCredentials(
  credentials: RoleCredentialLike | readonly RoleCredentialLike[] | null | undefined,
): readonly RoleCredentialLike[] {
  if (!credentials) return [];
  return Array.isArray(credentials)
    ? credentials
    : [credentials as RoleCredentialLike];
}

/**
 * SDK models a credential (or every compatible credential, in input order) can
 * serve for `adapterId`. Disabled credentials / endpoints / models and
 * protocol-mismatched models never appear. Duplicate model ids keep the first
 * credential that offers them and remember which credential backs the row.
 */
export function getSdkSelectableModels(
  adapterId: string,
  credentials: RoleCredentialLike | readonly RoleCredentialLike[] | null | undefined,
  options?: { credentialId?: string | null },
): SdkSelectableModel[] {
  const supported = adapterCredentialProtocols(trim(adapterId));
  if (supported.length === 0) return [];

  const onlyCredentialId = trim(options?.credentialId);
  const list = normalizeCredentials(credentials).filter(
    (credential) =>
      credential.enabled !== false &&
      (onlyCredentialId.length === 0 || credential.id === onlyCredentialId),
  );

  const out: SdkSelectableModel[] = [];
  const seen = new Set<string>();
  for (const credential of list) {
    const usable = usableProtocolsForCredential(credential, supported);
    if (usable.length === 0) continue;
    const models = Array.isArray(credential.models) ? credential.models : [];
    for (const model of models) {
      if (model.enabled === false) continue;
      const modelId = trim(model.id);
      if (modelId.length === 0) continue;
      if (seen.has(modelId)) continue;
      const modelProtocols: readonly CredentialProtocol[] = Array.isArray(model.protocols)
        ? model.protocols
        : [];
      const matched = modelProtocols.filter((protocol) => usable.includes(protocol));
      if (matched.length === 0) continue;
      seen.add(modelId);
      out.push({
        id: modelId,
        name: trim(model.name) || modelId,
        protocols: matched,
        credentialId: credential.id,
        credentialName: trim(credential.name) || credential.id,
      });
    }
  }
  return out;
}

function isUsableNode(node: RoleNodeLike, localOnly = false): boolean {
  if (node.enabled === false) return false;
  if (localOnly && !isCommanderEligibleNode(node)) return false;
  return true;
}

/** Pick a default node: online local → online → any enabled (local first). */
function pickDefaultNode(nodes: readonly RoleNodeLike[], localOnly = false): string {
  const enabled = nodes.filter((node) => isUsableNode(node, localOnly));
  const online = enabled.filter((node) => node.status === 'online');
  const pick =
    online.find((node) => node.kind === 'local') ??
    online[0] ??
    enabled.find((node) => node.kind === 'local') ??
    enabled[0];
  return pick ? pick.id : '';
}

/**
 * Resolve a persisted (possibly stale) role selection against live data.
 *
 * Repairs in one pass: unknown adapter → first engine; unsupported mode →
 * `engine.defaultMode`; missing/disabled node → harness-bound node, else a
 * default online node; incompatible credential pin → auto; unselectable model →
 * first selectable one; SDK selections drop `cliPath`, CLI selections inherit
 * the harness-row `cliPath`. Pure and idempotent: hydrating the output again
 * yields the same values with `repaired === false`.
 */
export function hydrateRoleSelection(input: HydrateRoleSelectionInput): HydratedRoleSelection {
  const raw = input.selection ?? {};
  const engines = input.engines ?? [];
  const nodes = input.nodes ?? [];
  const credentials = input.credentials ?? [];
  const harnesses = input.harnesses ?? [];
  const localOnly = input.localOnly === true;

  const requestedAdapter = trim(raw.adapterId);
  const engine =
    engines.find((entry) => entry.id === requestedAdapter) ?? engines[0] ?? null;
  const adapterId = engine?.id ?? '';

  const modeOptions = getEngineSupportedModes(engine);
  const requestedMode = raw.mode;
  const mode: HarnessMode =
    requestedMode && modeOptions.includes(requestedMode)
      ? requestedMode
      : engine?.defaultMode && modeOptions.includes(engine.defaultMode)
        ? engine.defaultMode
        : (modeOptions[0] ?? 'sdk');

  const requestedNode = trim(raw.nodeId);
  const harnessNode = harnesses.find((harness) => {
    if (harness.adapterId !== adapterId) return false;
    if ((harness.mode ?? 'sdk') !== mode) return false;
    const nodeId = trim(harness.nodeId);
    return nodeId.length > 0 && nodes.some((node) => node.id === nodeId && isUsableNode(node, localOnly));
  });
  const nodeId = (() => {
    if (requestedNode && nodes.some((node) => node.id === requestedNode && isUsableNode(node, localOnly))) {
      return requestedNode;
    }
    if (harnessNode) return trim(harnessNode.nodeId);
    return pickDefaultNode(nodes, localOnly);
  })();

  const harnessForNode = harnesses.find(
    (harness) =>
      harness.adapterId === adapterId &&
      (harness.mode ?? 'sdk') === mode &&
      trim(harness.nodeId) === nodeId,
  );

  const requestedCliPath = trim(raw.cliPath);
  const cliPath =
    mode === 'cli'
      ? requestedCliPath || trim(harnessForNode?.cliPath)
      : '';

  const compatibleCredentials = filterCompatibleCredentials(adapterId, credentials);

  const rawCredential = trim(raw.credentialId);
  const credentialId =
    mode === 'sdk' &&
    rawCredential.length > 0 &&
    compatibleCredentials.some((credential) => credential.id === rawCredential)
      ? rawCredential
      : null;

  const models =
    mode === 'sdk'
      ? getSdkSelectableModels(adapterId, compatibleCredentials, { credentialId })
      : [];

  const requestedModel = trim(raw.modelId);
  const modelId =
    mode === 'sdk'
      ? models.some((model) => model.id === requestedModel)
        ? requestedModel
        : (models[0]?.id ?? '')
      : requestedModel;

  const requestedCredential = rawCredential.length > 0 ? rawCredential : null;
  const repaired =
    adapterId !== requestedAdapter ||
    mode !== requestedMode ||
    nodeId !== requestedNode ||
    credentialId !== requestedCredential ||
    modelId !== requestedModel ||
    cliPath !== requestedCliPath;

  return {
    adapterId,
    mode,
    nodeId,
    credentialId,
    modelId,
    cliPath,
    engine,
    modeOptions,
    compatibleCredentials,
    models,
    repaired,
  };
}
