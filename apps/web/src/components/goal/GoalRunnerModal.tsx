import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { GoalDetail, GoalEvent, SessionEvent } from '@super-agent/protocol';
import { t, useLang } from '../../i18n/index.ts';
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconRefresh,
} from '../icons.tsx';
import {
  formatGoalDateTime,
  goalEventActorLabel,
  goalEventKindLabel,
  goalEventKindTone,
  goalPrimaryControlAction,
  goalStatusLabel,
  goalStatusTone,
  resolveGoalAlertBanner,
  type GoalActivityOperatorInput,
  type GoalControlAction,
} from './goal-helpers.ts';
import './goal-runner-modal.css';

/** Operators listed inline in the linked-Operator strip before collapsing to `+N`. */
const RUNNER_OPERATOR_LIMIT = 4;
/** Collapsed single-line summaries never exceed this many characters. */
const SUMMARY_MAX = 140;

export interface GoalRunnerModalProps {
  open: boolean;
  goal: GoalDetail | null;
  goalTitle?: string;
  /** Goal status transitions for the focused goal (ascending by seq). */
  goalEvents?: GoalEvent[];
  /** Goal detail (Runner status / bound session) is still being fetched. */
  loadingDetail?: boolean;
  /** Events of the Goal Runner session (`runnerSessionId`), ascending by seq. */
  runnerEvents?: SessionEvent[];
  /** Live streamed assistant text of the Runner session, if any. */
  runnerStreamText?: string;
  /** Operators belonging to this goal (linked chips strip). */
  goalOperators?: GoalActivityOperatorInput[];
  /** Reload the Runner session events (manual refresh in the footer). */
  onRefresh?: () => void;
  onSelectOperator?: (operatorId: string) => void;
  onGoalAction?: (goalId: string, action: GoalControlAction) => Promise<void> | void;
  onClose: () => void;
}

type StreamTab = 'stream' | 'flow';

interface RunnerToolStep {
  callId: string;
  tool: string;
  input: string;
  output: string;
  isError: boolean;
}

type RunnerItem =
  | { kind: 'assistant'; id: string; text: string; interrupted: boolean; createdAt: string | null }
  | { kind: 'tools'; id: string; createdAt: string | null; steps: RunnerToolStep[] }
  | { kind: 'error'; id: string; code: string; message: string; createdAt: string | null }
  | { kind: 'note'; id: string; text: string; createdAt: string | null };

function truncateLine(text: string, max = SUMMARY_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1)}…`;
}

function formatClock(iso?: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function runnerStatusLabel(status?: string | null): string {
  switch (status) {
    case 'idle':
      return t('空闲');
    case 'queued':
      return t('排队中');
    case 'running':
      return t('运行中');
    case 'waiting_approval':
      return t('等待确认');
    case 'done':
      return t('已完成');
    case 'merged':
      return t('已合入');
    case 'failed':
      return t('已失败');
    default:
      return t('未绑定 Runner');
  }
}

function runnerStatusTone(status?: string | null): 'neutral' | 'info' | 'warn' | 'ok' | 'danger' {
  switch (status) {
    case 'running':
      return 'info';
    case 'waiting_approval':
      return 'warn';
    case 'done':
    case 'merged':
      return 'ok';
    case 'failed':
      return 'danger';
    default:
      return 'neutral';
  }
}

/** Fold the raw Runner session events into renderable rows, merging tool calls by callId. */
function buildRunnerItems(events: readonly SessionEvent[]): RunnerItem[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const items: RunnerItem[] = [];

  const pushToolStep = (step: RunnerToolStep, id: string, createdAt: string | null) => {
    const prev = items[items.length - 1];
    if (prev && prev.kind === 'tools') {
      prev.steps.push(step);
    } else {
      items.push({ kind: 'tools', id, createdAt, steps: [step] });
    }
  };

  for (const ev of ordered) {
    if (ev.type === 'tool_call') {
      const callId = String(ev.payload.callId ?? ev.id);
      pushToolStep(
        {
          callId,
          tool: String(ev.payload.tool ?? 'Command'),
          input: String(ev.payload.input ?? ''),
          output: '',
          isError: false,
        },
        ev.id,
        ev.createdAt ?? null,
      );
      continue;
    }

    if (ev.type === 'tool_result') {
      const callId = String(ev.payload.callId ?? '');
      const output = String(ev.payload.output ?? '');
      const isError = Boolean(ev.payload.isError);
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i];
        if (item.kind !== 'tools') continue;
        const match =
          item.steps.find((step) => step.callId === callId) ??
          item.steps[item.steps.length - 1];
        if (match) {
          match.output = output;
          match.isError = isError;
        }
        break;
      }
      continue;
    }

    if (ev.type === 'assistant_msg') {
      const text = String(ev.payload.text ?? '').trim();
      if (!text) continue;
      const interrupted =
        ev.interrupted === true ||
        (ev.payload as { interrupted?: unknown }).interrupted === true;
      items.push({
        kind: 'assistant',
        id: ev.id,
        text,
        interrupted,
        createdAt: ev.createdAt ?? null,
      });
      continue;
    }

    if (ev.type === 'error') {
      items.push({
        kind: 'error',
        id: ev.id,
        code: String(ev.payload.code ?? 'ERROR'),
        message: String(ev.payload.message ?? ''),
        createdAt: ev.createdAt ?? null,
      });
      continue;
    }

    if (ev.type === 'compacted') {
      const pre = typeof ev.payload.preTokens === 'number' ? ev.payload.preTokens : null;
      const post = typeof ev.payload.postTokens === 'number' ? ev.payload.postTokens : null;
      const trigger = ev.payload.trigger === 'auto' ? t('自动触发') : t('手动触发');
      const tokens =
        pre != null && post != null ? ` · ${pre} → ${post} tokens` : '';
      items.push({
        kind: 'note',
        id: ev.id,
        text: `${t('对话已压缩')} · ${trigger}${tokens}`,
        createdAt: ev.createdAt ?? null,
      });
      continue;
    }

    if (ev.type === 'divider') {
      const raw = ev.dividerText?.trim() || String(ev.payload.text ?? '').trim();
      items.push({
        kind: 'note',
        id: ev.id,
        text: raw || t('上下文已重置'),
        createdAt: ev.createdAt ?? null,
      });
    }
  }

  return items;
}

/**
 * Goal Runner execution modal: the live Runner session stream (tool calls,
 * assistant text, errors, streaming tail) plus the Goal status transitions.
 * Reuses the Goal report modal layout contract (portal + 84vh + Esc close).
 */
export function GoalRunnerModal({
  open,
  goal,
  goalTitle,
  loadingDetail = false,
  goalEvents = [],
  runnerEvents = [],
  runnerStreamText = '',
  goalOperators = [],
  onRefresh,
  onSelectOperator,
  onGoalAction,
  onClose,
}: GoalRunnerModalProps) {
  useLang();
  const titleId = useId();
  const [tab, setTab] = useState<StreamTab>('stream');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [atBottom, setAtBottom] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const runnerSessionId = goal?.runnerSessionId ?? null;
  const runnerStatus = goal?.runnerStatus ?? null;
  const runnerRunning = runnerStatus === 'running';

  const items = useMemo(() => buildRunnerItems(runnerEvents), [runnerEvents]);
  const transitions = useMemo(
    () => [...goalEvents].sort((a, b) => b.seq - a.seq),
    [goalEvents],
  );
  const alert = useMemo(() => resolveGoalAlertBanner(goal, goal), [goal]);
  const primaryAction = goal?.status ? goalPrimaryControlAction(goal.status, goal) : null;
  const streamTail = runnerStreamText.trim();

  useEffect(() => {
    if (!open) return;
    setTab('stream');
    setExpanded({});
    setAtBottom(true);
  }, [open, goal?.id]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  // Stick to the bottom while the user has not scrolled up.
  useEffect(() => {
    if (!open || tab !== 'stream' || !atBottom) return;
    const node = bodyRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [open, tab, atBottom, items, streamTail]);

  if (!open || typeof document === 'undefined') return null;

  const displayTitle = (goal?.title ?? goalTitle ?? '').trim() || t('执行过程');
  const closeDateLabel = goal?.updatedAt ? formatGoalDateTime(goal.updatedAt) : '';

  const handleBodyScroll = () => {
    const node = bodyRef.current;
    if (!node) return;
    const gap = node.scrollHeight - node.scrollTop - node.clientHeight;
    setAtBottom(gap <= 24);
  };

  const jumpToBottom = () => {
    const node = bodyRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
    setAtBottom(true);
  };

  const toggleStep = (key: string) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const stopOverlayClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
  };

  const handleSelectOperator = (operatorId: string) => {
    onClose();
    onSelectOperator?.(operatorId);
  };

  const shownOperators = goalOperators.slice(0, RUNNER_OPERATOR_LIMIT);
  const operatorOverflow = Math.max(0, goalOperators.length - shownOperators.length);

  const renderStream = () => {
    if (loadingDetail && !runnerSessionId) {
      return (
        <div className="grt-empty">
          <span className="grt-empty-title">{t('正在读取执行过程…')}</span>
        </div>
      );
    }
    if (!runnerSessionId) {
      return (
        <div className="grt-empty">
          <span className="grt-empty-title">{t('未绑定 Runner 会话')}</span>
          <span className="grt-empty-text">
            {t('Goal 启动后，Runner 的输出会在这里实时滚动显示。')}
          </span>
        </div>
      );
    }
    if (items.length === 0 && !streamTail) {
      return (
        <div className="grt-empty">
          <span className="grt-empty-title">{t('Runner 暂无输出')}</span>
          <span className="grt-empty-text">
            {t('Goal 启动后，Runner 的输出会在这里实时滚动显示。')}
          </span>
        </div>
      );
    }

    return (
      <>
        {items.map((item) => {
          if (item.kind === 'assistant') {
            return (
              <div className="grt-row grt-row-assistant" key={item.id}>
                <div className="grt-row-head">
                  <span className="grt-row-time">{formatClock(item.createdAt)}</span>
                  <span className="grt-row-label">{t('Runner 输出')}</span>
                  {item.interrupted && <span className="grt-tool-flag">{t('已中断')}</span>}
                </div>
                <p className="grt-row-text">{item.text}</p>
              </div>
            );
          }

          if (item.kind === 'error') {
            return (
              <div className="grt-row grt-row-error" key={item.id}>
                <div className="grt-row-head">
                  <span className="grt-row-time">{formatClock(item.createdAt)}</span>
                  <span className="grt-row-label">{t('错误')}</span>
                  <span className="grt-tool-flag is-error">{item.code}</span>
                </div>
                <p className="grt-row-text">{item.message || t('无错误详情')}</p>
              </div>
            );
          }

          if (item.kind === 'note') {
            return (
              <div className="grt-row grt-row-note" key={item.id}>
                <div className="grt-row-head">
                  <span className="grt-row-time">{formatClock(item.createdAt)}</span>
                </div>
                <p className="grt-row-text">{item.text}</p>
              </div>
            );
          }

          return (
            <div className="grt-row" key={item.id}>
              <div className="grt-row-head">
                <span className="grt-row-time">{formatClock(item.createdAt)}</span>
                <span className="grt-row-label">{t('工具调用')}</span>
                <span className="grt-tool-flag">{item.steps.length}</span>
              </div>
              {item.steps.map((step) => {
                const key = `${item.id}:${step.callId}`;
                const isOpen = expanded[key] === true;
                const hasOutput = step.output.trim().length > 0;
                return (
                  <div className="grt-tool" key={key}>
                    <button
                      type="button"
                      className="grt-tool-head"
                      aria-expanded={isOpen}
                      onClick={() => toggleStep(key)}
                    >
                      <span className="grt-tool-chevron" aria-hidden="true">
                        {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                      </span>
                      <span className="grt-tool-name" title={step.tool}>
                        {step.tool}
                      </span>
                      <span className="grt-tool-summary" title={step.input}>
                        {truncateLine(step.input) || t('无入参')}
                      </span>
                      {step.isError && (
                        <span className="grt-tool-flag is-error">{t('已失败')}</span>
                      )}
                    </button>
                    {isOpen && (
                      <div className="grt-tool-detail">
                        <div className="grt-tool-section">
                          <span className="grt-tool-caption">{t('入参')}</span>
                          <pre className="grt-tool-content">
                            {step.input || t('无入参')}
                          </pre>
                        </div>
                        <div className="grt-tool-section">
                          <span className="grt-tool-caption">{t('输出')}</span>
                          <pre
                            className={`grt-tool-content${step.isError ? ' is-error' : ''}`}
                          >
                            {hasOutput ? step.output : t('无输出')}
                          </pre>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          );
        })}

        {streamTail && (
          <div className="grt-row grt-row-assistant">
            <div className="grt-row-head">
              <span className="grt-row-label">{t('Runner 输出')}</span>
            </div>
            <p className="grt-row-text">
              {streamTail}
              <span className="grt-caret" aria-hidden="true" />
            </p>
          </div>
        )}
      </>
    );
  };

  const renderTransitions = () => {
    if (transitions.length === 0) {
      return (
        <div className="grt-empty">
          <span className="grt-empty-title">{t('暂无状态流转记录')}</span>
          <span className="grt-empty-text">
            {t('Goal 每次状态变化都会记录在这里。')}
          </span>
        </div>
      );
    }

    return transitions.map((ev) => (
      <div className="grt-flow-row" key={ev.id}>
        <span className="grt-flow-seq">{ev.seq}</span>
        <span className={`grt-badge grt-badge-tone-${goalEventKindTone(ev.kind)}`}>
          {goalEventKindLabel(ev.kind)}
        </span>
        <span className="grt-flow-summary" title={ev.summary}>
          {ev.summary}
        </span>
        <span className="grt-flow-actor" title={ev.actor}>
          {goalEventActorLabel(ev.actor)}
        </span>
        <span className="grt-flow-time">{formatClock(ev.createdAt)}</span>
      </div>
    ));
  };

  return createPortal(
    <div className="grt-overlay" onClick={onClose}>
      <div
        className="grt-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={stopOverlayClick}
      >
        <header className="grt-header">
          <div className="grt-head-main">
            <h2 className="grt-title" id={titleId} title={displayTitle}>
              {displayTitle}
            </h2>
            <div className="grt-head-meta">
              {goal?.status && (
                <span className={`grt-badge grt-badge-tone-${goalStatusTone(goal.status)}`}>
                  {goalStatusLabel(goal.status)}
                </span>
              )}
              {(!loadingDetail || runnerStatus) && (
                <span className={`grt-badge grt-badge-tone-${runnerStatusTone(runnerStatus)}`}>
                  {runnerRunning && <span className="grt-dot grt-dot-live" aria-hidden="true" />}
                  {runnerStatusLabel(runnerStatus)}
                </span>
              )}
              {goal?.runnerHarnessId && (
                <span className="grt-meta-text" title={goal.runnerHarnessId}>
                  {`${t('引擎')} ${goal.runnerHarnessId}`}
                  {goal.runnerModelId ? ` · ${goal.runnerModelId}` : ''}
                </span>
              )}
              {runnerSessionId && (
                <span className="grt-session" title={runnerSessionId}>
                  {runnerSessionId}
                </span>
              )}
            </div>
          </div>

          <div className="grt-actions">
            {onRefresh && (
              <button
                type="button"
                className="grt-icon-btn"
                title={t('刷新')}
                aria-label={t('刷新')}
                onClick={onRefresh}
              >
                <IconRefresh size={15} />
              </button>
            )}
            <button
              type="button"
              className="grt-icon-btn"
              title={t('关闭 (Esc)')}
              aria-label={t('关闭')}
              onClick={onClose}
            >
              <IconClose size={16} />
            </button>
          </div>
        </header>

        {alert && (
          <div className={`grt-alert ${alert.tone === 'danger' ? 'is-danger' : 'is-warn'}`}>
            <span className="grt-alert-title">{t(alert.titleKey)}</span>
            {alert.body && (
              <span className="grt-alert-text" title={alert.body}>
                {alert.body}
              </span>
            )}
          </div>
        )}

        {goalOperators.length > 0 && (
          <div className="grt-ops">
            <span className="grt-ops-label">{t('关联 Operator')}</span>
            {shownOperators.map((op) => (
              <button
                key={op.id}
                type="button"
                className="grt-op-chip"
                title={op.title ?? op.id}
                disabled={!onSelectOperator}
                onClick={() => handleSelectOperator(op.id)}
              >
                <span
                  className={`grt-dot grt-dot-${op.status === 'running' ? 'live' : 'idle'}`}
                  aria-hidden="true"
                />
                <span className="grt-op-title">{op.title ?? op.id}</span>
              </button>
            ))}
            {operatorOverflow > 0 && (
              <span className="grt-op-more">{`+${operatorOverflow}`}</span>
            )}
          </div>
        )}

        <div className="grt-tabbar" role="group" aria-label={t('执行过程视图')}>
          <button
            type="button"
            className={`grt-tab${tab === 'stream' ? ' is-active' : ''}`}
            aria-pressed={tab === 'stream'}
            onClick={() => setTab('stream')}
          >
            {t('Runner 实时流')}
            <span className="grt-tab-count">{items.length}</span>
          </button>
          <button
            type="button"
            className={`grt-tab${tab === 'flow' ? ' is-active' : ''}`}
            aria-pressed={tab === 'flow'}
            onClick={() => setTab('flow')}
          >
            {t('Goal 状态流转')}
            <span className="grt-tab-count">{transitions.length}</span>
          </button>
        </div>

        <div className="grt-stream-wrap">
          <div className="grt-body" ref={bodyRef} onScroll={handleBodyScroll}>
            {tab === 'stream' ? renderStream() : renderTransitions()}
          </div>
          {tab === 'stream' && !atBottom && (
            <button type="button" className="grt-jump" onClick={jumpToBottom}>
              {t('回到底部')}
            </button>
          )}
        </div>

        <footer className="grt-footer">
          <span className={`grt-sync${runnerRunning ? ' is-live' : ''}`}>
            {runnerRunning && <span className="grt-dot grt-dot-live" aria-hidden="true" />}
            {runnerRunning ? t('实时同步中') : t('历史记录')}
          </span>
          {closeDateLabel && (
            <span className="grt-meta-text" title={closeDateLabel}>
              {t('更新于 {time}', { time: closeDateLabel })}
            </span>
          )}
          <span className="grt-footer-spacer" aria-hidden="true" />
          {primaryAction && goal && onGoalAction && (
            <button
              type="button"
              className="grt-btn grt-btn-primary"
              onClick={() => void onGoalAction(goal.id, primaryAction.action)}
            >
              {primaryAction.label}
            </button>
          )}
          <button type="button" className="grt-btn" onClick={onClose}>
            {t('关闭')}
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
