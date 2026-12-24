/**
 * Centered "Operator 详情与管理" modal (plan A) — replaces the old sidebar
 * hover card and the inline rename / delete row actions.
 *
 * - Strictly follows docs/ui-guidelines.md: L3 overlay (surface-3 + --elev-3),
 *   width min(520px, 100vw-32px), max-height 84vh, fixed header / scrollable
 *   body / fixed footer, neutral focus, everything left-aligned.
 * - Closes on backdrop click, × button, Escape (owner: App-level keydown chain)
 *   and automatically when the target Operator disappears from the list.
 * - Name edit commits via the existing rename API on Enter or blur; Escape
 *   restores the original title. 删除 switches to an inline second confirmation
 *   inside the footer.
 */
import { useEffect, useRef, useState } from 'react';
import type { HarnessConfig, HarnessEngine, NodeInfo, Session, WorkspaceType } from '@super-agent/protocol';
import { api } from '../api.ts';
import type { SessionWithPinned } from '../api.ts';
import { t, useLang } from '../i18n/index.ts';
import { composeEngineValue } from '../lib/engine-label.ts';
import { IconCheck, IconClose, IconCopy } from './icons.tsx';

interface OperatorDetailModalProps {
  op: SessionWithPinned;
  engines: HarnessEngine[];
  harness?: HarnessConfig;
  node?: NodeInfo;
  workspaceType?: WorkspaceType;
  /** Refresh the parent's diff after a no-git shadow rollback succeeds. */
  onRolledBack?: () => void;
  /** Copy arbitrary text; resolves to false when the clipboard is unavailable. */
  onCopy: (text: string) => Promise<boolean>;
  /** Optimistic pin flip owned by the app (toast on failure). */
  onTogglePin: (op: SessionWithPinned) => void;
  /** Merge the renamed session back into the app's operator list. */
  onRenamed: (session: Session) => void;
  /** Called after the delete API succeeds; the app removes the row and closes. */
  onDeleted: (id: string) => void;
  onClose: () => void;
}

/** How long the "已复制" feedback stays on a copy button (ms). */
const COPIED_FEEDBACK_MS = 1400;

type SaveStatus = { kind: 'saving' | 'ok' | 'error'; message: string } | null;

const STATUS_LABEL: Record<string, string> = {
  running: '运行中',
  queued: '待命',
  waiting_approval: '待审批',
  done: '已完成',
  merged: '已合并',
  failed: '执行异常',
  idle: '待命',
};

const STATUS_CLS: Record<string, string> = {
  running: 'running',
  queued: 'muted',
  waiting_approval: 'approval',
  done: 'done',
  merged: 'done',
  failed: 'danger',
  idle: 'muted',
};

/** Non-default thinking effort tiers (`auto` renders the default label). */
const EFFORT_LABEL: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  max: 'Max',
};

/** Compact token count: 42130 → "42.1k", 1250000 → "1.3m". */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function OperatorDetailModal({
  op,
  engines,
  harness,
  node,
  workspaceType,
  onRolledBack,
  onCopy,
  onTogglePin,
  onRenamed,
  onDeleted,
  onClose,
}: OperatorDetailModalProps) {
  useLang(); // re-render when the language toggles
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const [draft, setDraft] = useState(op.title);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [confirmingRollback, setConfirmingRollback] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackStatus, setRollbackStatus] = useState<SaveStatus>(null);
  const [error, setError] = useState<string | null>(null);
  const [renameStatus, setRenameStatus] = useState<SaveStatus>(null);
  const [copiedTarget, setCopiedTarget] = useState<'id' | 'branch' | null>(null);

  // A fresh modal instance per target: reset the draft and any pending state.
  useEffect(() => {
    setDraft(op.title);
    setConfirmingDelete(false);
    setDeleting(false);
    setConfirmingRollback(false);
    setRollingBack(false);
    setRollbackStatus(null);
    setSaving(false);
    setError(null);
    setRenameStatus(null);
    const el = nameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [op.id]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const savingNow = saving || deleting || rollingBack;

  const markCopied = (target: 'id' | 'branch') => {
    setCopiedTarget(target);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedTarget(null);
    }, COPIED_FEEDBACK_MS);
  };

  const handleCopy = async (text: string, target: 'id' | 'branch') => {
    if (await onCopy(text)) markCopied(target);
  };

  const handleRename = async () => {
    if (deleting || rollingBack) return;
    const nextTitle = draft.trim();
    if (!nextTitle) {
      setDraft(op.title);
      setRenameStatus({ kind: 'error', message: t('名称不能为空') });
      return;
    }
    if (nextTitle === op.title) {
      setRenameStatus(null);
      return;
    }
    if (saving) return;
    setSaving(true);
    setRenameStatus({ kind: 'saving', message: t('保存中…') });
    try {
      const res = await api.renameSession(op.id, nextTitle);
      onRenamed(res.session);
      setDraft(res.session.title || nextTitle);
      setRenameStatus({ kind: 'ok', message: t('已保存') });
    } catch (err) {
      setRenameStatus({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (deleting || rollingBack) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteOperatorSession(op.id);
      onDeleted(op.id); // the app drops the row → the modal auto-closes
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setDeleting(false);
      setConfirmingDelete(false);
    }
  };

  const canRollback =
    workspaceType === 'no-git' && op.permissionLevel !== 'read-only' && op.status !== 'running';

  const handleRollback = async () => {
    if (rollingBack || !canRollback) return;
    setRollingBack(true);
    setRollbackStatus(null);
    setError(null);
    try {
      await api.rollbackNoGitSession(op.id);
      setConfirmingRollback(false);
      setRollbackStatus({ kind: 'ok', message: t('已回滚此任务改动') });
      onRolledBack?.();
    } catch (err) {
      setConfirmingRollback(false);
      setRollbackStatus({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRollingBack(false);
    }
  };

  const usage = op.usage;
  const showUsage = (usage?.inputTokens ?? 0) > 0 || (usage?.outputTokens ?? 0) > 0;
  const cacheTotal = (usage?.inputTokens ?? 0) + (usage?.cacheReadTokens ?? 0);
  const cachePct = cacheTotal > 0 ? Math.round(((usage?.cacheReadTokens ?? 0) / cacheTotal) * 100) : 0;
  const nodeValue = node
    ? `${node.name} (${t(node.kind === 'remote' ? '远程' : '本机')})`
    : op.nodeId;
  const engineBase = composeEngineValue(engines, harness, harness?.name || op.harnessId);
  const credentialLabel = harness?.credentialName?.trim() || '';
  const engineValue = credentialLabel ? `${engineBase} · ${credentialLabel}` : engineBase;
  const effortValue = op.reasoningEffort
    ? EFFORT_LABEL[op.reasoningEffort] ?? t('默认')
    : t('默认');
  const usageValue = showUsage
    ? [
        `${t('输入')} ${fmtTokens(usage?.inputTokens ?? 0)}`,
        `${t('输出')} ${fmtTokens(usage?.outputTokens ?? 0)}`,
        (usage?.cacheReadTokens ?? 0) > 0 ? `${t('缓存')} ${cachePct}%` : '',
        usage?.costUsd != null && usage.costUsd > 0 ? usage.costUsd.toFixed(2) : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : t('暂无用量');
  const hasBranch = Boolean(op.branch) && !op.branch.startsWith('global/');
  const summary = op.summary.trim();
  const statusLabel = t(STATUS_LABEL[op.status] ?? '待命');
  const statusCls = STATUS_CLS[op.status] ?? 'muted';
  // Long-running Goal ownership shown in the header (only for Goal-bound Operators).
  const goalId = op.goalId ?? '';
  const goalName = op.goalTitle || goalId;
  const goalBadgeTitle = t('长程任务：{title} ({id})', {
    title: op.goalTitle || '',
    id: goalId,
  });

  return (
    <div className="backdrop" onClick={onClose}>
      <div className="modal operator-detail-modal" onClick={(e) => e.stopPropagation()}>
        <div className="odm-head">
          <div className="odm-head-row">
            <span className="odm-title">{t('Operator 详情')}</span>
            <span className={`odm-status ${statusCls}`}>{statusLabel}</span>
            <button
              type="button"
              className="icon-btn odm-close-btn"
              aria-label={t('关闭')}
              title={t('关闭')}
              onClick={onClose}
            >
              <IconClose />
            </button>
          </div>
          <div className="odm-id-row">
            <span className="odm-id mono" title={op.id}>
              {op.id}
            </span>
            <button
              type="button"
              className={`odm-copy-btn ${copiedTarget === 'id' ? 'is-copied' : ''}`}
              title={copiedTarget === 'id' ? t('已复制') : t('复制 ID')}
              aria-label={copiedTarget === 'id' ? t('已复制') : t('复制 ID')}
              onClick={() => void handleCopy(op.id, 'id')}
            >
              {copiedTarget === 'id' ? <IconCheck size={14} /> : <IconCopy size={14} />}
            </button>
          </div>
          {goalId && (
            <div className="odm-goal-row">
              <span className="odm-goal-badge" title={goalBadgeTitle}>
                {t('长程')} · {goalName}
              </span>
            </div>
          )}
        </div>

        <div className="modal-body odm-body">
          <div className="field odm-name-field">
            <label htmlFor="odm-name-input">{t('任务名称')}</label>
            <input
              id="odm-name-input"
              ref={nameInputRef}
              className="odm-name-input"
              value={draft}
              maxLength={120}
              readOnly={savingNow}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
                if (e.key === 'Escape' && !savingNow && draft !== op.title) {
                  e.preventDefault();
                  e.stopPropagation();
                  setDraft(op.title);
                  setRenameStatus(null);
                }
              }}
              onBlur={() => void handleRename()}
            />
            {renameStatus && (
              <span
                className={renameStatus.kind === 'error' ? 'odm-error' : 'empty-note'}
                title={renameStatus.message}
              >
                {renameStatus.message}
              </span>
            )}
          </div>

          <div className="odm-grid">
            <div className="odm-cell">
              <span className="odm-label">{t('节点')}</span>
              <span className="odm-value" title={nodeValue}>
                {nodeValue}
              </span>
            </div>
            <div className="odm-cell">
              <span className="odm-label">{t('引擎')}</span>
              <span className="odm-value" title={engineValue}>
                {engineValue}
              </span>
            </div>
            <div className="odm-cell">
              <span className="odm-label">{t('模型')}</span>
              <span className="odm-value" title={op.modelId}>
                {op.modelId}
              </span>
            </div>
            <div className="odm-cell">
              <span className="odm-label">Effort</span>
              <span className="odm-value" title={effortValue}>
                {effortValue}
              </span>
            </div>
            {hasBranch ? (
              <div className="odm-cell odm-span2">
                <span className="odm-label">{t('分支')}</span>
                <span className="odm-branch-row">
                  <span className="odm-value mono" title={op.branch}>
                    {op.branch}
                  </span>
                  <button
                    type="button"
                    className={`odm-copy-btn ${copiedTarget === 'branch' ? 'is-copied' : ''}`}
                    title={copiedTarget === 'branch' ? t('已复制') : t('复制')}
                    aria-label={copiedTarget === 'branch' ? t('已复制') : t('复制')}
                    onClick={() => void handleCopy(op.branch, 'branch')}
                  >
                    {copiedTarget === 'branch' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                  </button>
                </span>
              </div>
            ) : (
              <div className="odm-cell odm-span2">
                <span className="odm-label">{t('任务区')}</span>
                <span className="odm-value">{t('独立任务区')}</span>
              </div>
            )}
            {op.repoId && (
              <div className="odm-cell odm-span2">
                <span className="odm-label">{t('子仓库')}</span>
                <span className="odm-value mono" title={op.repoId}>
                  {op.repoId}
                </span>
              </div>
            )}
            <div className="odm-cell odm-span2">
              <span className="odm-label">{t('用量')}</span>
              <span className="odm-value odm-usage" title={usageValue}>
                {usageValue}
              </span>
            </div>
          </div>

          {summary && (
            <div className="odm-summary">
              <span className="odm-summary-label">{t('摘要')}</span>
              <div className="odm-summary-text">{summary}</div>
            </div>
          )}
        </div>

        <div className="modal-foot odm-foot">
          <div className="odm-foot-left">
            {confirmingRollback ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={rollingBack}
                  onClick={() => void handleRollback()}
                >
                  {rollingBack ? t('回滚中…') : t('确认回滚')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={rollingBack}
                  onClick={() => setConfirmingRollback(false)}
                >
                  {t('取消')}
                </button>
              </>
            ) : confirmingDelete ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm odm-danger"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                >
                  {deleting ? t('删除中…') : t('确认删除')}
                </button>
                <button type="button" className="btn btn-sm" disabled={deleting} onClick={() => setConfirmingDelete(false)}>
                  {t('取消')}
                </button>
              </>
            ) : (
              <>
                {canRollback && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={savingNow}
                    onClick={() => {
                      setConfirmingDelete(false);
                      setRollbackStatus(null);
                      setError(null);
                      setConfirmingRollback(true);
                    }}
                  >
                    {t('回滚此任务改动')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm odm-danger-ghost"
                  disabled={savingNow}
                  onClick={() => {
                    setConfirmingRollback(false);
                    setConfirmingDelete(true);
                  }}
                >
                  {t('删除')}
                </button>
              </>
            )}
            {rollbackStatus && (
              <span
                className={rollbackStatus.kind === 'error' ? 'odm-error' : 'empty-note'}
                title={rollbackStatus.message}
              >
                {rollbackStatus.message}
              </span>
            )}
            {error && <span className="odm-error" title={error}>{error}</span>}
          </div>
          <div className="odm-foot-right">
            <button type="button" className="btn btn-sm" disabled={savingNow} onClick={() => onTogglePin(op)}>
              {op.pinned ? t('取消置顶') : t('置顶')}
            </button>
            <button type="button" className="btn btn-sm" disabled={savingNow} onClick={onClose}>
              {t('关闭')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
