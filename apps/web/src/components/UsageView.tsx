import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  GLOBAL_PROJECT_ID,
  type SessionSubtreeUsage,
  type UsageBreakdownItem,
  type UsageBreakdownResponse,
  type UsageDailyPoint,
  type UsageGroupBy,
  type UsageRange,
  type UsageSessionItem,
  type UsageSummaryResponse,
  type UsageTopSessionsResponse,
} from '@super-agent/protocol';
import { t, useLang } from '../i18n/index.ts';
import {
  fetchUsageAlertSettings,
  fetchUsageBreakdown,
  fetchUsageSessionSubtree,
  fetchUsageSessions,
  fetchUsageSummary,
  formatCny,
  formatCostMap,
  formatPercent,
  formatTokens,
  formatUsd,
  getUsageExportCsvUrl,
  updateUsageAlertSettings,
  type UsageAlertSettingsPatch,
} from '../lib/usage-api.ts';
import { IconRefresh } from './icons.tsx';
import './usage-view.css';

export interface UsageProjectOption {
  id: string;
  name: string;
}

interface UsageViewProps {
  /** Project filter options; includes the global Pelican workspace. */
  projects: UsageProjectOption[];
  /** One-click jump to Settings → Credentials for model pricing. */
  onOpenCredentials?: () => void;
  onToast?: (msg: string) => void;
}

const RANGE_OPTIONS: ReadonlyArray<{ value: UsageRange; label: string }> = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'all', label: '全部' },
];

const GROUP_OPTIONS: ReadonlyArray<{ value: UsageGroupBy; label: string }> = [
  { value: 'project', label: '按项目' },
  { value: 'model', label: '按模型' },
  { value: 'role', label: '按角色' },
  { value: 'harness', label: '按引擎' },
  { value: 'node', label: '按节点' },
  { value: 'credential', label: '按凭据' },
];

const TOP_SESSION_LIMIT = 10;

function roleLabel(role: string): string {
  if (role === 'pelican') return t('鹈鹕');
  if (role === 'commander') return 'Commander';
  if (role === 'operator') return 'Operator';
  return role;
}

function breakdownDisplay(
  item: UsageBreakdownItem,
  groupBy: UsageGroupBy,
): { label: string; sublabel?: string } {
  if (groupBy === 'role') {
    return {
      label: roleLabel(item.key),
      ...(item.sublabel ? { sublabel: item.sublabel } : {}),
    };
  }
  if (groupBy === 'project' && item.key === GLOBAL_PROJECT_ID) {
    return {
      label: t('鹈鹕助理'),
      ...(item.sublabel ? { sublabel: item.sublabel } : {}),
    };
  }
  if (groupBy === 'credential' && !item.key) {
    return {
      label: t('未绑定凭据'),
      ...(item.sublabel ? { sublabel: item.sublabel } : {}),
    };
  }
  return {
    label: item.label,
    ...(item.sublabel ? { sublabel: item.sublabel } : {}),
  };
}

function quadTotal(point: UsageDailyPoint): number {
  return (
    point.uncachedInputTokens +
    point.cacheReadTokens +
    point.cacheCreationTokens +
    point.outputTokens
  );
}

/**
 * The locked summary contract does not expose `unpricedTurns` directly yet;
 * honour it when present and otherwise infer from zero estimates with turns.
 */
function resolveUnpricedTurns(summary: UsageSummaryResponse): number {
  const raw = (summary.costs as unknown as { unpricedTurns?: unknown }).unpricedTurns;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(0, Math.floor(raw));
  }
  const usd = summary.costs.estimatedByCurrency?.USD ?? 0;
  const cny = summary.costs.estimatedByCurrency?.CNY ?? 0;
  if (
    summary.totals.turnCount > 0 &&
    summary.costs.reportedCostUsd === null &&
    usd + cny <= 0
  ) {
    return summary.totals.turnCount;
  }
  return 0;
}

/* ============================================================
   Hand-written stacked bar chart (inline SVG, no chart library)
   ============================================================ */

function DailyTrendChart({ points }: { points: UsageDailyPoint[] }) {
  useLang();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.floor(el.clientWidth);
      if (next > 0) setWidth((cur) => (cur === next ? cur : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setHovered(null);
  }, [points]);

  const chartWidth = width > 0 ? width : 760;
  const chartHeight = 240;
  const pad = { top: 14, right: 14, bottom: 26, left: 52 };
  const innerW = Math.max(120, chartWidth - pad.left - pad.right);
  const innerH = chartHeight - pad.top - pad.bottom;
  const count = points.length;
  const hasData =
    count > 0 &&
    points.some((point) => point.totalTokens > 0 || quadTotal(point) > 0);

  const slot = innerW / Math.max(1, count);
  const barW = Math.max(2, Math.min(34, slot * 0.56));
  const maxValue = points.reduce(
    (max, point) => Math.max(max, point.totalTokens, quadTotal(point)),
    0,
  );
  const scaleMax = Math.max(1, maxValue);

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    ratio,
    y: pad.top + innerH * (1 - ratio),
    label: formatTokens(scaleMax * ratio),
  }));

  const computed = points.map((point, index) => {
    const x = pad.left + slot * index + (slot - barW) / 2;
    const rawSegments: Array<{ cls: string; value: number }> = [
      { cls: 'usage-series-input', value: point.uncachedInputTokens },
      { cls: 'usage-series-cache-read', value: point.cacheReadTokens },
      { cls: 'usage-series-cache-write', value: point.cacheCreationTokens },
      { cls: 'usage-series-output', value: point.outputTokens },
    ];
    if (rawSegments.every((segment) => segment.value <= 0) && point.totalTokens > 0) {
      rawSegments.length = 0;
      rawSegments.push({ cls: 'usage-series-fallback', value: point.totalTokens });
    }
    let cumulative = 0;
    const segments: Array<{ cls: string; y: number; h: number }> = [];
    for (const segment of rawSegments) {
      if (segment.value <= 0) continue;
      const h = (segment.value / scaleMax) * innerH;
      const y = pad.top + innerH - cumulative - h;
      segments.push({ cls: segment.cls, y, h });
      cumulative += h;
    }
    return { point, index, x, segments };
  });

  const maxLabels = Math.max(1, Math.floor(innerW / 64));
  const labelStep = Math.max(1, Math.ceil(count / maxLabels));

  const hoveredComputed =
    hovered !== null ? computed[hovered] ?? null : null;
  const tooltipStyle: CSSProperties | undefined = hoveredComputed
    ? {
        left: `${
          chartWidth <= 240
            ? chartWidth / 2
            : Math.min(
                Math.max(hoveredComputed.x + barW / 2, 118),
                chartWidth - 118,
              )
        }px`,
        top: '10px',
      }
    : undefined;

  return (
    <div className="usage-chart-wrap" ref={wrapRef}>
      {!hasData ? (
        <div className="usage-empty usage-empty-chart">{t('暂无用量数据')}</div>
      ) : (
        <>
          <svg
            className="usage-chart-svg"
            width={chartWidth}
            height={chartHeight}
            viewBox={`0 0 ${chartWidth} ${chartHeight}`}
            role="img"
            aria-label={t('每日用量趋势图')}
            onMouseLeave={() => setHovered(null)}
          >
            {gridLines.map((line) => (
              <g key={line.ratio}>
                <line
                  className="usage-chart-grid-line"
                  x1={pad.left}
                  x2={chartWidth - pad.right}
                  y1={line.y}
                  y2={line.y}
                />
                <text
                  className="usage-chart-axis-text"
                  x={pad.left - 8}
                  y={line.y + 3}
                  textAnchor="end"
                >
                  {line.label}
                </text>
              </g>
            ))}

            {computed.map(({ point, index, x, segments }) => {
              const bandX = pad.left + slot * index;
              return (
                <g key={point.date}>
                  {hovered === index && (
                    <rect
                      className="usage-chart-hover-band"
                      x={bandX}
                      y={pad.top}
                      width={slot}
                      height={innerH}
                      rx={4}
                    />
                  )}
                  {segments.map((segment) => (
                    <rect
                      key={segment.cls}
                      className={`usage-chart-bar ${segment.cls}`}
                      x={x}
                      y={segment.y}
                      width={barW}
                      height={segment.h}
                    />
                  ))}
                </g>
              );
            })}

            {computed.map(({ point, index }) => (
              <text
                key={`x-${point.date}`}
                className="usage-chart-axis-text"
                x={pad.left + slot * index + slot / 2}
                y={chartHeight - 8}
                textAnchor="middle"
              >
                {index % labelStep === 0 ? point.date.slice(5) : ''}
              </text>
            ))}

            {computed.map(({ point, index }) => (
              <rect
                key={`hit-${point.date}`}
                className="usage-chart-hit"
                x={pad.left + slot * index}
                y={pad.top}
                width={slot}
                height={innerH}
                fill="transparent"
                onMouseEnter={() => setHovered(index)}
              />
            ))}
          </svg>

          {hoveredComputed && (
            <div
              className="usage-chart-tooltip"
              role="tooltip"
              style={tooltipStyle}
            >
              <div className="usage-tooltip-date">
                {hoveredComputed.point.date}
              </div>
              <div className="usage-tooltip-total">
                <span>{t('总量')}</span>
                <span className="usage-tooltip-num">
                  {hoveredComputed.point.totalTokens.toLocaleString()}
                </span>
              </div>
              <div className="usage-tooltip-rows">
                <span>{t('输入')}</span>
                <span>
                  {hoveredComputed.point.uncachedInputTokens.toLocaleString()}
                </span>
                <span>{t('输出')}</span>
                <span>
                  {hoveredComputed.point.outputTokens.toLocaleString()}
                </span>
                <span>{t('缓存读')}</span>
                <span>
                  {hoveredComputed.point.cacheReadTokens.toLocaleString()}
                </span>
                <span>{t('缓存写')}</span>
                <span>
                  {hoveredComputed.point.cacheCreationTokens.toLocaleString()}
                </span>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/* ============================================================
   UsageView
   ============================================================ */

export function UsageView({
  projects,
  onOpenCredentials,
  onToast,
}: UsageViewProps) {
  useLang();

  const [range, setRange] = useState<UsageRange>('7d');
  const [projectId, setProjectId] = useState('');
  const [groupBy, setGroupBy] = useState<UsageGroupBy>('project');
  const [refreshTick, setRefreshTick] = useState(0);

  const [summary, setSummary] = useState<UsageSummaryResponse | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(true);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [breakdown, setBreakdown] = useState<UsageBreakdownResponse | null>(null);
  const [breakdownLoading, setBreakdownLoading] = useState(true);
  const [breakdownError, setBreakdownError] = useState<string | null>(null);

  const [sessions, setSessions] = useState<UsageTopSessionsResponse | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);
  const [subtreeBySession, setSubtreeBySession] = useState<
    Record<string, SessionSubtreeUsage>
  >({});
  const [subtreeLoadingId, setSubtreeLoadingId] = useState<string | null>(null);
  const [subtreeErrorById, setSubtreeErrorById] = useState<Record<string, string>>({});

  const [budgetInput, setBudgetInput] = useState('');
  const [footerEnabled, setFooterEnabled] = useState(false);
  const [savingAlerts, setSavingAlerts] = useState(false);
  const [alertsError, setAlertsError] = useState('');

  const projectParam = projectId || undefined;

  useEffect(() => {
    let cancelled = false;
    setSummaryLoading(true);
    setSummaryError(null);
    void fetchUsageSummary(range, projectParam)
      .then((res) => {
        if (cancelled) return;
        setSummary(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setSummaryError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setSummaryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, projectParam, refreshTick]);

  useEffect(() => {
    let cancelled = false;
    setBreakdownLoading(true);
    setBreakdownError(null);
    void fetchUsageBreakdown(range, groupBy, projectParam)
      .then((res) => {
        if (cancelled) return;
        setBreakdown(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setBreakdownError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setBreakdownLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, groupBy, projectParam, refreshTick]);

  useEffect(() => {
    let cancelled = false;
    setSessionsLoading(true);
    setSessionsError(null);
    void fetchUsageSessions(range, projectParam, TOP_SESSION_LIMIT)
      .then((res) => {
        if (cancelled) return;
        setSessions(res);
      })
      .catch((err) => {
        if (cancelled) return;
        setSessionsError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setSessionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [range, projectParam, refreshTick]);

  useEffect(() => {
    let cancelled = false;
    void fetchUsageAlertSettings()
      .then((res) => {
        if (cancelled) return;
        const limit =
          typeof res.dailyTokenLimit === 'number' ? res.dailyTokenLimit : null;
        setBudgetInput(limit !== null ? String(limit) : '');
        setFooterEnabled(res.feishuCompletionFooter === true);
        setAlertsError('');
      })
      .catch((err) => {
        if (cancelled) return;
        setAlertsError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [refreshTick]);

  useEffect(() => {
    setExpandedSessionId(null);
  }, [range, projectId]);

  const refreshAll = () => setRefreshTick((tick) => tick + 1);

  const busy = summaryLoading || breakdownLoading || sessionsLoading;

  const handleExportCsv = () => {
    const url = getUsageExportCsvUrl(range, projectParam);
    const link = document.createElement('a');
    link.href = url;
    link.download = `super-agent-usage-${range}.csv`;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const toggleSubtree = (session: UsageSessionItem) => {
    if (session.role !== 'commander' && session.role !== 'pelican') return;
    const sid = session.sessionId;
    if (expandedSessionId === sid) {
      setExpandedSessionId(null);
      return;
    }
    setExpandedSessionId(sid);
    setSubtreeErrorById((prev) => {
      if (!(sid in prev)) return prev;
      const next = { ...prev };
      delete next[sid];
      return next;
    });
    if (subtreeBySession[sid]) return;
    setSubtreeLoadingId(sid);
    void fetchUsageSessionSubtree(sid)
      .then((res) => {
        setSubtreeBySession((prev) => ({ ...prev, [sid]: res }));
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setSubtreeErrorById((prev) => ({ ...prev, [sid]: msg }));
      })
      .finally(() => {
        setSubtreeLoadingId((cur) => (cur === sid ? null : cur));
      });
  };

  const persistAlerts = async (
    patch: UsageAlertSettingsPatch,
    successMessage: string,
  ) => {
    if (savingAlerts) return;
    setSavingAlerts(true);
    setAlertsError('');
    try {
      const saved = await updateUsageAlertSettings(patch);
      const limit =
        typeof saved.dailyTokenLimit === 'number' ? saved.dailyTokenLimit : null;
      setBudgetInput(limit !== null ? String(limit) : '');
      setFooterEnabled(saved.feishuCompletionFooter === true);
      onToast?.(successMessage);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAlertsError(msg);
      onToast?.(msg);
    } finally {
      setSavingAlerts(false);
    }
  };

  const handleSaveAlerts = () => {
    const trimmed = budgetInput.trim();
    let dailyTokenLimit: number | null = null;
    if (trimmed) {
      const num = Number(trimmed);
      if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(num) || num <= 0) {
        const msg = t('每日 Token 上限必须为正整数');
        setAlertsError(msg);
        onToast?.(msg);
        return;
      }
      dailyTokenLimit = num;
    }
    void persistAlerts(
      { dailyTokenLimit, feishuCompletionFooter: footerEnabled },
      t('已保存用量提醒设置'),
    );
  };

  const handleClearBudget = () => {
    setBudgetInput('');
    setAlertsError('');
    if (savingAlerts) return;
    void persistAlerts(
      { dailyTokenLimit: null, feishuCompletionFooter: footerEnabled },
      t('已清除每日预算上限'),
    );
  };

  const usdCost = summary?.costs.estimatedByCurrency?.USD ?? 0;
  const cnyCost = summary?.costs.estimatedByCurrency?.CNY ?? 0;
  const unpricedTurns = summary ? resolveUnpricedTurns(summary) : 0;
  const roleTotal = summary
    ? summary.roleSplit.weakTokens + summary.roleSplit.strongTokens
    : 0;
  const weakRate =
    summary && roleTotal > 0 ? summary.roleSplit.weakTokens / roleTotal : 0;
  const strongRate =
    summary && roleTotal > 0 ? summary.roleSplit.strongTokens / roleTotal : 0;
  const costTitle = summary
    ? [
        t('基于凭据中心模型单价估算'),
        ...(summary.costs.reportedCostUsd !== null
          ? [`${t('上报费用')} ${formatUsd(summary.costs.reportedCostUsd)}`]
          : []),
      ].join('\n')
    : undefined;

  const errors = [summaryError, breakdownError, sessionsError].filter(
    (msg): msg is string => Boolean(msg),
  );

  return (
    <div className="usage-view">
      <header className="usage-toolbar">
        <div className="usage-toolbar-title-wrap">
          <h1 className="usage-title">{t('用量统计')}</h1>
          <span className="usage-subtitle">
            {t('Token 消耗、费用估算与会话排行')}
          </span>
        </div>
        <div className="usage-toolbar-controls">
          <div className="usage-seg" role="group" aria-label={t('时间范围')}>
            {RANGE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className={`usage-seg-btn ${range === option.value ? 'active' : ''}`}
                aria-pressed={range === option.value}
                onClick={() => setRange(option.value)}
              >
                {t(option.label)}
              </button>
            ))}
          </div>
          <select
            className="usage-select"
            aria-label={t('项目筛选')}
            title={t('项目筛选')}
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">{t('全部项目')}</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id} title={project.name}>
                {project.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`usage-btn ${busy ? 'is-busy' : ''}`}
            title={t('刷新')}
            disabled={busy}
            onClick={refreshAll}
          >
            <IconRefresh size={13} className={busy ? 'spinning' : undefined} />
            <span>{busy ? t('刷新中...') : t('刷新')}</span>
          </button>
          <button
            type="button"
            className="usage-btn usage-btn-primary"
            title={t('导出 CSV')}
            onClick={handleExportCsv}
          >
            {t('导出 CSV')}
          </button>
        </div>
      </header>

      <div className="usage-scroll">
        {errors.length > 0 && (
          <div className="usage-error-banner" role="alert">
            {errors[0]}
          </div>
        )}

        {summary ? (
          <section className="usage-kpi-grid" aria-label={t('用量概览')}>
            <article className="usage-card usage-kpi">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t('总 Tokens')}</span>
                <span
                  className="usage-kpi-turns"
                  title={t('{n} 轮', { n: summary.totals.turnCount.toLocaleString() })}
                >
                  {t('{n} 轮', { n: summary.totals.turnCount.toLocaleString() })}
                </span>
              </div>
              <div
                className="usage-kpi-value"
                title={summary.totals.totalTokens.toLocaleString()}
              >
                {formatTokens(summary.totals.totalTokens)}
              </div>
              <div className="usage-quad">
                <span className="usage-quad-item">
                  <span className="usage-quad-label">{t('输入')}</span>
                  <span
                    className="usage-quad-value"
                    title={summary.totals.uncachedInputTokens.toLocaleString()}
                  >
                    {formatTokens(summary.totals.uncachedInputTokens)}
                  </span>
                </span>
                <span className="usage-quad-item">
                  <span className="usage-quad-label">{t('输出')}</span>
                  <span
                    className="usage-quad-value"
                    title={summary.totals.outputTokens.toLocaleString()}
                  >
                    {formatTokens(summary.totals.outputTokens)}
                  </span>
                </span>
                <span className="usage-quad-item">
                  <span className="usage-quad-label">{t('缓存读')}</span>
                  <span
                    className="usage-quad-value"
                    title={summary.totals.cacheReadTokens.toLocaleString()}
                  >
                    {formatTokens(summary.totals.cacheReadTokens)}
                  </span>
                </span>
                <span className="usage-quad-item">
                  <span className="usage-quad-label">{t('缓存写')}</span>
                  <span
                    className="usage-quad-value"
                    title={summary.totals.cacheCreationTokens.toLocaleString()}
                  >
                    {formatTokens(summary.totals.cacheCreationTokens)}
                  </span>
                </span>
              </div>
            </article>

            <article className="usage-card usage-kpi">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t('缓存命中率')}</span>
              </div>
              <div
                className="usage-kpi-value"
                title={formatPercent(summary.totals.cacheHitRate)}
              >
                {formatPercent(summary.totals.cacheHitRate)}
              </div>
              <div className="usage-kpi-sub">
                <span>{t('缓存读')}</span>
                <b title={summary.totals.cacheReadTokens.toLocaleString()}>
                  {formatTokens(summary.totals.cacheReadTokens)}
                </b>
              </div>
            </article>

            <article className="usage-card usage-kpi" title={costTitle}>
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t('估算费用')}</span>
              </div>
              <div className="usage-cost-pair">
                <span className="usage-cost-item">
                  <span className="usage-cost-cur">USD</span>
                  <span className="usage-cost-value" title={formatUsd(usdCost)}>
                    {formatUsd(usdCost)}
                  </span>
                </span>
                <span className="usage-cost-item">
                  <span className="usage-cost-cur">CNY</span>
                  <span className="usage-cost-value" title={formatCny(cnyCost)}>
                    {formatCny(cnyCost)}
                  </span>
                </span>
              </div>
              {unpricedTurns > 0 ? (
                <div className="usage-unpriced">
                  <span
                    className="usage-unpriced-text"
                    title={t('有 {n} 轮未配置模型单价', { n: unpricedTurns })}
                  >
                    {t('有 {n} 轮未配置模型单价', { n: unpricedTurns })}
                  </span>
                  {onOpenCredentials && (
                    <button
                      type="button"
                      className="usage-link-btn"
                      onClick={onOpenCredentials}
                    >
                      {t('去凭据中心配置单价 →')}
                    </button>
                  )}
                </div>
              ) : (
                <div className="usage-kpi-sub usage-kpi-cost-note">
                  {t('基于凭据中心模型单价估算')}
                </div>
              )}
            </article>

            <article className="usage-card usage-kpi">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t('算力分层占比')}</span>
              </div>
              <div
                className="usage-tier-bar"
                role="img"
                aria-label={t('算力分层占比')}
              >
                {roleTotal > 0 && (
                  <>
                    <span
                      className="usage-tier-weak"
                      style={{ width: `${weakRate * 100}%` }}
                    />
                    <span
                      className="usage-tier-strong"
                      style={{ width: `${strongRate * 100}%` }}
                    />
                  </>
                )}
              </div>
              <div className="usage-tier-legend">
                <div className="usage-tier-row">
                  <span className="usage-tier-name">
                    <i className="usage-legend-dot is-weak" aria-hidden="true" />
                    {t('Operator（便宜模型）')}
                  </span>
                  <span
                    className="usage-tier-val"
                    title={
                      summary.roleSplit.weakTokens.toLocaleString()
                    }
                  >
                    {roleTotal > 0 ? formatPercent(weakRate) : '—'}
                  </span>
                </div>
                <div className="usage-tier-row">
                  <span
                    className="usage-tier-name"
                    title={t('高阶模型（Commander + 鹈鹕助理）')}
                  >
                    <i className="usage-legend-dot is-strong" aria-hidden="true" />
                    {t('高阶模型（Commander + 鹈鹕助理）')}
                  </span>
                  <span
                    className="usage-tier-val"
                    title={
                      summary.roleSplit.strongTokens.toLocaleString()
                    }
                  >
                    {roleTotal > 0 ? formatPercent(strongRate) : '—'}
                  </span>
                </div>
              </div>
            </article>
          </section>
        ) : (
          <section className="usage-card usage-card-empty">
            {summaryLoading ? t('加载中...') : t('暂无用量数据')}
          </section>
        )}

        <section className="usage-section">
          <div className="usage-section-head">
            <div className="usage-section-heading">
              <h2 className="usage-section-title">{t('每日趋势')}</h2>
              <span className="usage-section-desc">
                {t('每日输入 / 输出 / 缓存读 / 缓存写 Tokens')}
              </span>
            </div>
            <div className="usage-chart-legend" aria-hidden="true">
              <span>
                <i className="usage-legend-dot is-input" />
                {t('输入')}
              </span>
              <span>
                <i className="usage-legend-dot is-output" />
                {t('输出')}
              </span>
              <span>
                <i className="usage-legend-dot is-cache-read" />
                {t('缓存读')}
              </span>
              <span>
                <i className="usage-legend-dot is-cache-write" />
                {t('缓存写')}
              </span>
            </div>
          </div>
          {summary ? (
            <DailyTrendChart points={summary.trend} />
          ) : (
            <div className="usage-empty usage-empty-chart">
              {summaryLoading ? t('加载中...') : t('暂无用量数据')}
            </div>
          )}
        </section>

        <section className="usage-section">
          <div className="usage-section-head">
            <div className="usage-section-heading">
              <h2 className="usage-section-title">{t('多维拆解')}</h2>
              {breakdown?.precision === 'partial' && (
                <span
                  className="usage-precision-hint"
                  title={t('部分数据为历史回填')}
                >
                  {t('部分数据为历史回填')}
                </span>
              )}
            </div>
            <div
              className="usage-tabs"
              role="tablist"
              aria-label={t('多维拆解')}
            >
              {GROUP_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="tab"
                  aria-selected={groupBy === option.value}
                  className={`usage-tab ${groupBy === option.value ? 'active' : ''}`}
                  onClick={() => setGroupBy(option.value)}
                >
                  {t(option.label)}
                </button>
              ))}
            </div>
          </div>
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t('名称')}</th>
                  <th>{t('占比')}</th>
                  <th className="usage-num">{t('总 Tokens')}</th>
                  <th className="usage-num">{t('输入')}</th>
                  <th className="usage-num">{t('输出')}</th>
                  <th className="usage-num">{t('缓存命中率')}</th>
                  <th className="usage-num">{t('估算费用')}</th>
                  <th className="usage-num">{t('轮次')}</th>
                </tr>
              </thead>
              <tbody>
                {breakdownLoading && !breakdown ? (
                  <tr>
                    <td colSpan={8} className="usage-table-empty">
                      {t('加载中...')}
                    </td>
                  </tr>
                ) : !breakdown || breakdown.items.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="usage-table-empty">
                      {t('暂无拆解数据')}
                    </td>
                  </tr>
                ) : (
                  (() => {
                    const totalShare = breakdown.items.reduce(
                      (sum, item) => sum + item.totalTokens,
                      0,
                    );
                    return breakdown.items.map((item) => {
                      const { label, sublabel } = breakdownDisplay(item, groupBy);
                      const fullTitle = sublabel ? `${label} · ${sublabel}` : label;
                      const share = totalShare > 0 ? item.totalTokens / totalShare : 0;
                      const sharePct = Math.max(0, Math.min(100, share * 100));
                      return (
                        <tr key={item.key || '__empty__'}>
                          <td className="usage-td-name" title={fullTitle}>
                            <div className="usage-name-cell">
                              <span className="usage-name-main">{label}</span>
                              {sublabel && (
                                <span className="usage-name-sub" title={sublabel}>
                                  {sublabel}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="usage-td-share">
                            <div className="usage-share">
                              <span className="usage-share-track">
                                <span
                                  className="usage-share-fill"
                                  style={{
                                    width: `${
                                      sharePct > 0 ? Math.max(2, sharePct) : 0
                                    }%`,
                                  }}
                                />
                              </span>
                              <span className="usage-share-pct">
                                {formatPercent(share)}
                              </span>
                            </div>
                          </td>
                          <td
                            className="usage-num"
                            title={item.totalTokens.toLocaleString()}
                          >
                            {formatTokens(item.totalTokens)}
                          </td>
                          <td
                            className="usage-num"
                            title={item.uncachedInputTokens.toLocaleString()}
                          >
                            {formatTokens(item.uncachedInputTokens)}
                          </td>
                          <td
                            className="usage-num"
                            title={item.outputTokens.toLocaleString()}
                          >
                            {formatTokens(item.outputTokens)}
                          </td>
                          <td
                            className="usage-num"
                            title={formatPercent(item.cacheHitRate)}
                          >
                            {formatPercent(item.cacheHitRate)}
                          </td>
                          <td
                            className="usage-num usage-cost-cell"
                            title={formatCostMap(item.estimatedByCurrency)}
                          >
                            {formatCostMap(item.estimatedByCurrency)}
                          </td>
                          <td
                            className="usage-num"
                            title={item.turnCount.toLocaleString()}
                          >
                            {item.turnCount.toLocaleString()}
                          </td>
                        </tr>
                      );
                    });
                  })()
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="usage-section">
          <div className="usage-section-head">
            <div className="usage-section-heading">
              <h2 className="usage-section-title">{t('Top 会话榜')}</h2>
              <span className="usage-section-desc">
                {t('点击 Commander / 鹈鹕会话可展开其派出的 Operator 子树')}
              </span>
            </div>
          </div>
          <div className="usage-session-list">
            <div className="usage-session-header" aria-hidden="true">
              <span>{t('角色')}</span>
              <span>{t('会话')}</span>
              <span className="usage-num">{t('轮次')}</span>
              <span className="usage-num">{t('总 Tokens')}</span>
              <span className="usage-num">{t('估算费用')}</span>
              <span />
            </div>
            {sessionsLoading && !sessions ? (
              <div className="usage-table-empty">{t('加载中...')}</div>
            ) : !sessions || sessions.items.length === 0 ? (
              <div className="usage-table-empty">{t('暂无会话数据')}</div>
            ) : (
              sessions.items.map((session) => {
                const expandable =
                  session.role === 'commander' || session.role === 'pelican';
                const expanded = expandedSessionId === session.sessionId;
                const loadingSubtree = subtreeLoadingId === session.sessionId;
                const subtree = subtreeBySession[session.sessionId];
                const subtreeError = subtreeErrorById[session.sessionId];
                const rowContent = (
                  <>
                    <span className={`usage-role-badge is-${session.role}`}>
                      {roleLabel(session.role)}
                    </span>
                    <span
                      className="usage-session-main"
                      title={`${session.title} · ${session.projectName} · ${session.modelId}`}
                    >
                      <span className="usage-session-title">{session.title}</span>
                      <span className="usage-session-meta">
                        {session.modelId}
                        {session.projectName ? ` · ${session.projectName}` : ''}
                      </span>
                    </span>
                    <span
                      className="usage-num"
                      title={session.turnCount.toLocaleString()}
                    >
                      {session.turnCount.toLocaleString()}
                    </span>
                    <span
                      className="usage-num"
                      title={session.totalTokens.toLocaleString()}
                    >
                      {formatTokens(session.totalTokens)}
                    </span>
                    <span
                      className="usage-num usage-cost-cell"
                      title={formatCostMap(session.estimatedByCurrency)}
                    >
                      {formatCostMap(session.estimatedByCurrency)}
                    </span>
                    <span
                      className={`usage-session-chevron ${expanded ? 'expanded' : ''} ${
                        loadingSubtree ? 'is-busy' : ''
                      }`}
                      aria-hidden="true"
                    >
                      {expandable ? (loadingSubtree ? '⟳' : '▸') : ''}
                    </span>
                  </>
                );
                return (
                  <div
                    key={session.sessionId}
                    className={`usage-session-item ${expanded ? 'is-expanded' : ''}`}
                  >
                    {expandable ? (
                      <button
                        type="button"
                        className="usage-session-row usage-session-row-btn"
                        aria-expanded={expanded}
                        onClick={() => toggleSubtree(session)}
                      >
                        {rowContent}
                      </button>
                    ) : (
                      <div className="usage-session-row">{rowContent}</div>
                    )}
                    {expanded && (
                      <div className="usage-subtree">
                        {loadingSubtree ? (
                          <div className="usage-subtree-note">
                            {t('加载中...')}
                          </div>
                        ) : subtreeError ? (
                          <div
                            className="usage-subtree-note usage-subtree-error"
                            role="alert"
                          >
                            {subtreeError}
                          </div>
                        ) : subtree ? (
                          <div className="usage-subtree-grid">
                            <div className="usage-subtree-cell">
                              <span className="usage-subtree-label">
                                {t('本会话')}
                              </span>
                              <span
                                className="usage-subtree-value"
                                title={subtree.ownTotalTokens.toLocaleString()}
                              >
                                {formatTokens(subtree.ownTotalTokens)}
                              </span>
                              <span className="usage-subtree-meta">
                                {t('{n} 轮', {
                                  n: subtree.ownTurnCount.toLocaleString(),
                                })}
                              </span>
                            </div>
                            <div className="usage-subtree-cell">
                              <span className="usage-subtree-label">
                                {t('派出的 Operator 子树')}
                              </span>
                              <span
                                className="usage-subtree-value"
                                title={subtree.childrenTotalTokens.toLocaleString()}
                              >
                                {formatTokens(subtree.childrenTotalTokens)}
                              </span>
                              <span className="usage-subtree-meta">
                                {t('{n} 个子会话', {
                                  n: subtree.childrenCount.toLocaleString(),
                                })}
                              </span>
                            </div>
                            <div className="usage-subtree-cell is-total">
                              <span className="usage-subtree-label">
                                {t('合计')}
                              </span>
                              <span
                                className="usage-subtree-value"
                                title={subtree.combinedTotalTokens.toLocaleString()}
                              >
                                {formatTokens(subtree.combinedTotalTokens)}
                              </span>
                              <span className="usage-subtree-meta">
                                {t('缓存命中率')} {formatPercent(subtree.cacheHitRate)}
                              </span>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>

        <section className="usage-section usage-alerts">
          <div className="usage-section-head">
            <div className="usage-section-heading">
              <h2 className="usage-section-title">{t('预算与飞书提醒')}</h2>
              <span className="usage-section-desc">
                {t('每日 Token 预算上限与飞书完工卡片用量注脚')}
              </span>
            </div>
            {summary && (
              <span
                className={`usage-alert-chip ${
                  summary.alert.exceeded ? 'is-exceeded' : ''
                }`}
                title={
                  summary.alert.dailyTokenLimit !== null
                    ? `${t('每日 Token 预算上限')} ${summary.alert.dailyTokenLimit.toLocaleString()}`
                    : undefined
                }
              >
                {t('今日已用 {tokens}', {
                  tokens: formatTokens(summary.alert.todayTokens),
                })}
                {summary.alert.exceeded && ` · ${t('已超出今日预算')}`}
              </span>
            )}
          </div>
          <div className="usage-alert-body">
            <div className="usage-alert-field">
              <label
                className="usage-field-label"
                htmlFor="usage-daily-budget-input"
              >
                {t('每日 Token 预算上限')}
              </label>
              <div className="usage-budget-row">
                <input
                  id="usage-daily-budget-input"
                  className="usage-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder={t('例如 500000')}
                  value={budgetInput}
                  onChange={(event) => {
                    setBudgetInput(event.target.value);
                    setAlertsError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      handleSaveAlerts();
                    }
                  }}
                />
                <button
                  type="button"
                  className="usage-btn usage-btn-ghost"
                  disabled={savingAlerts}
                  onClick={handleClearBudget}
                >
                  {t('清除')}
                </button>
              </div>
              <span className="usage-field-desc">
                {t('留空或清除即关闭提醒')}
              </span>
            </div>
            <div className="usage-alert-field usage-switch-field">
              <div className="usage-switch-text">
                <span className="usage-field-label">
                  {t('飞书完工卡片轻量用量注脚')}
                </span>
                <span className="usage-field-desc">
                  {t('开启后在飞书任务完工卡片底部附一行 Token 用量摘要')}
                </span>
              </div>
              <label
                className="switch"
                title={t('飞书完工卡片轻量用量注脚')}
              >
                <input
                  type="checkbox"
                  role="switch"
                  checked={footerEnabled}
                  disabled={savingAlerts}
                  aria-label={t('飞书完工卡片轻量用量注脚')}
                  onChange={(event) => setFooterEnabled(event.target.checked)}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="usage-alert-actions">
              {alertsError && (
                <span
                  className="usage-field-error"
                  role="alert"
                  title={alertsError}
                >
                  {alertsError}
                </span>
              )}
              <button
                type="button"
                className="usage-btn usage-btn-primary"
                disabled={savingAlerts}
                onClick={handleSaveAlerts}
              >
                {savingAlerts ? t('保存中…') : t('保存')}
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
