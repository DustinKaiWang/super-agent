import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CredentialPublic, HarnessConfig, HarnessEngine, NodeInfo } from '@super-agent/protocol';
import { api } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import {
  RoleEngineSelector,
  hydrateRoleSelection,
  type RoleSelectionValue,
} from './RoleEngineSelector.tsx';
import './role-config-cards.css';

/* ============================================================
   CommanderEngineCard (Wave 2B-1)

   Direct-selection card mounted on the SettingsView Commander tab.
   Owns the Commander role draft (engine × mode × node/credential ×
   model), applies it through `POST /api/engines/ensure` and then
   persists the resulting harness/model on the Commander role.

   The card never saves implicitly: editing `cliPath`, pinning a
   credential or flipping modes only mutates local draft state, so a
   half-configured engine can never leak into a request.
   ============================================================ */

export interface CommanderEngineCardProps {
  engines: readonly HarnessEngine[];
  nodes: readonly NodeInfo[];
  credentials: readonly CredentialPublic[];
  harnesses: readonly HarnessConfig[];
  currentHarnessId: string;
  currentModelId: string;
  onSaveCommander: (patch: { harnessId?: string; modelId?: string }) => Promise<void>;
  onAddCustomModel: (harnessId: string, body: { id: string; name?: string; note: string }) => Promise<void>;
  onOpenCredentialCenter: () => void;
  onHarnessesChanged?: () => void;
  onToast: (msg: string) => void;
}

type SaveStatus =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

function trimmed(value: unknown): string {
  return String(value ?? '').trim();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function modeLabel(mode: string): string {
  return mode === 'cli' ? 'CLI' : 'SDK';
}

/** Structural equality for a persisted selection (SDK ignores node/cliPath). */
function sameSelection(a: RoleSelectionValue, b: RoleSelectionValue): boolean {
  if (a.adapterId !== b.adapterId) return false;
  if (a.mode !== b.mode) return false;
  if (a.modelId !== b.modelId) return false;
  if (a.mode === 'sdk') return (a.credentialId ?? null) === (b.credentialId ?? null);
  return a.nodeId === b.nodeId && trimmed(a.cliPath) === trimmed(b.cliPath);
}

export function CommanderEngineCard({
  engines,
  nodes,
  credentials,
  harnesses,
  currentHarnessId,
  currentModelId,
  onSaveCommander,
  onAddCustomModel,
  onOpenCredentialCenter,
  onHarnessesChanged,
  onToast,
}: CommanderEngineCardProps) {
  useLang();

  const currentHarness = useMemo(
    () => harnesses.find((entry) => entry.id === currentHarnessId) ?? null,
    [harnesses, currentHarnessId],
  );

  /** Online local node — preferred host when an SDK engine is ensured. */
  const localOnlineNodeId = useMemo(() => {
    const local = nodes.find(
      (node) => node.kind === 'local' && node.enabled !== false && node.status === 'online',
    );
    return local?.id ?? '';
  }, [nodes]);

  const baseline = useMemo<RoleSelectionValue>(
    () => ({
      adapterId: currentHarness?.adapterId ?? '',
      mode: currentHarness?.mode ?? 'sdk',
      nodeId: currentHarness?.nodeId ?? '',
      credentialId: currentHarness?.preferredCredentialId ?? null,
      modelId: trimmed(currentModelId),
      cliPath: currentHarness?.cliPath ?? '',
    }),
    [currentHarness, currentModelId],
  );

  const [draft, setDraft] = useState<RoleSelectionValue>(() => baseline);
  const [status, setStatus] = useState<SaveStatus>({ kind: 'idle' });

  const draftRef = useRef(draft);
  const baselineRef = useRef(baseline);
  /** Set after a successful save so the next persisted target wins over the draft. */
  const resyncRef = useRef(false);

  // Follow the persisted Commander target, but never clobber unsaved edits.
  useEffect(() => {
    if (baselineRef.current === baseline) return;
    const previous = baselineRef.current;
    baselineRef.current = baseline;
    const clean = sameSelection(draftRef.current, previous);
    if (!clean && !resyncRef.current) return;
    resyncRef.current = false;
    draftRef.current = baseline;
    setDraft(baseline);
  }, [baseline]);

  const dirty = !sameSelection(draft, baseline);
  const saving = status.kind === 'saving';
  const canApply = dirty && !saving && trimmed(draft.adapterId).length > 0;

  const handleDraftChange = useCallback((next: RoleSelectionValue) => {
    draftRef.current = next;
    setDraft(next);
    resyncRef.current = false;
    setStatus((prev) => (prev.kind === 'error' ? { kind: 'idle' } : prev));
  }, []);

  const applyCommander = async () => {
    if (!canApply) return;
    setStatus({ kind: 'saving' });
    try {
      const mode = draft.mode;
      const ensured = await api.ensureEngine({
        adapterId: draft.adapterId,
        mode,
        nodeId:
          mode === 'cli' ? draft.nodeId : localOnlineNodeId || draft.nodeId || undefined,
        credentialId: mode === 'sdk' ? draft.credentialId : undefined,
        cliPath: mode === 'cli' && trimmed(draft.cliPath) ? trimmed(draft.cliPath) : undefined,
      });

      const modelId = trimmed(draft.modelId);
      if (mode === 'cli' && modelId) {
        const existing = Array.isArray(ensured.harness.models) ? ensured.harness.models : [];
        if (!existing.some((entry) => trimmed(entry.id) === modelId)) {
          try {
            await onAddCustomModel(ensured.harnessId, { id: modelId, name: modelId, note: '' });
          } catch {
            /* best-effort: a failed custom-model registration never blocks the role save */
          }
        }
      }

      await onSaveCommander({ harnessId: ensured.harnessId, modelId: draft.modelId });
      resyncRef.current = true;
      onHarnessesChanged?.();
      setStatus({ kind: 'saved' });
      onToast(t('已应用到 Commander'));
    } catch (err) {
      setStatus({ kind: 'error', message: errorText(err) });
    }
  };

  // Read-only hydration of the *persisted* target, for the summary line only.
  const persisted = useMemo(
    () =>
      currentHarness
        ? hydrateRoleSelection({ selection: baseline, engines, nodes, credentials, harnesses })
        : null,
    [currentHarness, baseline, engines, nodes, credentials, harnesses],
  );

  const summary = useMemo(() => {
    if (!persisted) return t('尚未配置 Commander 引擎');
    const engineName = persisted.engine?.name || persisted.adapterId || t('未选择引擎');
    const modelName =
      persisted.models.find((entry) => entry.id === persisted.modelId)?.name ||
      trimmed(persisted.modelId) ||
      t('未选择模型');
    return `${engineName} · ${modeLabel(persisted.mode)} · ${modelName}`;
  }, [persisted]);

  // Switching engines restarts the Commander conversation memory.
  const adapterSwitchPending =
    trimmed(draft.adapterId).length > 0 && draft.adapterId !== (currentHarness?.adapterId ?? '');

  return (
    <section className="rcc-root" data-commander-engine-card="">
      <div className="rcc-head">
        <div className="rcc-head-text">
          <span className="rcc-title">{t('Commander 引擎')}</span>
          <span className="rcc-summary" title={summary}>
            {summary}
          </span>
        </div>
        <button
          type="button"
          className="rcc-apply"
          disabled={!canApply}
          title={dirty ? t('应用到 Commander') : t('当前草稿与已生效配置一致')}
          onClick={() => void applyCommander()}
        >
          {saving ? t('应用中…') : t('应用到 Commander')}
        </button>
      </div>

      <RoleEngineSelector
        value={draft}
        engines={engines}
        nodes={nodes}
        credentials={credentials}
        harnesses={harnesses}
        onChange={handleDraftChange}
        onOpenCredentialCenter={onOpenCredentialCenter}
        disabled={saving}
      />

      {adapterSwitchPending && (
        <div className="rcc-warn" role="status">
          {t('切换 Commander 引擎后对话记忆将重新开始。')}
        </div>
      )}

      {status.kind === 'saved' && (
        <div className="rcc-status ok" role="status">
          {t('已保存')}
        </div>
      )}
      {status.kind === 'error' && (
        <div className="rcc-status error" role="alert">
          {status.message}
        </div>
      )}
    </section>
  );
}

export default CommanderEngineCard;
