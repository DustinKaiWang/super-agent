import type {
  GoalBaselineCheck,
  GoalCriterion,
  GoalDetail,
  GoalEvent,
  GoalPhase,
  GoalTodo,
} from '@super-agent/protocol';

export interface GoalReportSessionItem {
  id: string;
  role: 'runner' | 'operator' | string;
  title: string;
  status: string;
  nodeId?: string | null;
  modelId?: string | null;
  branch?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  costUsd?: number | null;
  changedFiles?: string[];
  summary?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface GoalReportContext {
  detail: GoalDetail;
  events: GoalEvent[];
  sessions?: GoalReportSessionItem[];
  assets?: string[];
  generatedAt?: string;
}

const GOAL_STATUS_LABELS: Record<string, string> = {
  draft: '草稿',
  running: '执行中',
  paused: '已停止',
  waiting_human: '等待人工',
  ready_to_merge: '待合并',
  merged: '已合入',
  aborted: '已终止',
  failed: '失败',
};

const PHASE_STATUS_LABELS: Record<string, string> = {
  pending: '待开始',
  running: '执行中',
  waiting_gate: '等待门禁',
  done: '已完成',
  skipped: '已跳过',
};

const CRITERION_STATUS_LABELS: Record<string, string> = {
  pending: '待验收',
  passed: '通过',
  failed: '失败',
};

const EVENT_KIND_LABELS: Record<string, string> = {
  created: '创建',
  started: '启动',
  phase_changed: '阶段切换',
  todo_updated: 'Todo 更新',
  criterion_verified: '验收',
  handover: '交接',
  paused: '停止',
  resumed: '继续',
  escalated: '升级',
  merged: '合并',
  aborted: '终止',
};

const IMAGE_ASSET_RE = /\.(png|jpe?g|webp|gif|svg)$/i;
const MAX_OUTPUT_EXCERPT_CHARS = 600;
const EVENT_LEADING_COUNT = 5;
const EVENT_TRAILING_COUNT = 40;

function singleLine(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatTableCell(value: string | null | undefined): string {
  const normalized = singleLine(value);
  if (!normalized) return '—';
  return normalized.replace(/\|/g, '\\|');
}

function inlineCode(value: string | null | undefined): string {
  const normalized = singleLine(value);
  if (!normalized) return '—';
  const runs = normalized.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(longest + 1);
  const padded =
    normalized.startsWith('`') || normalized.endsWith('`') ? ` ${normalized} ` : normalized;
  return `${fence}${padded}${fence}`;
}

function codeValue(value: string | null | undefined): string {
  const normalized = singleLine(value);
  return normalized ? inlineCode(normalized) : '—';
}

function tableRow(cells: string[]): string {
  return `| ${cells.map((cell) => formatTableCell(cell)).join(' | ')} |`;
}

function fencedCodeBlock(content: string, language = 'text'): string[] {
  const runs = content.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [`${fence}${language}`, content, fence];
}

function truncateExcerpt(raw: string, maxChars = MAX_OUTPUT_EXCERPT_CHARS): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  const suffix = `\n…（已截断，共 ${normalized.length} 字符）`;
  if (suffix.length >= maxChars) return normalized.slice(0, maxChars);
  const keep = maxChars - suffix.length;
  return `${normalized.slice(0, keep)}${suffix}`;
}

function formatDurationMs(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds > 0 ? `${totalMinutes} 分 ${seconds} 秒` : `${totalMinutes} 分`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours} 小时 ${minutes} 分` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}
function formatGoalStatus(status: string): string {
  const label = GOAL_STATUS_LABELS[status];
  return label ? `${label}（${status}）` : status || '未知';
}

function phaseStatusLabel(status: string): string {
  return PHASE_STATUS_LABELS[status] ?? (status || '未知');
}

function formatCriterionStatus(status: string): string {
  const label = CRITERION_STATUS_LABELS[status];
  return label ? `${label}（${status}）` : status || '—';
}

function formatEventKind(kind: string): string {
  const label = EVENT_KIND_LABELS[kind];
  return label ? `${inlineCode(kind)} ${label}` : inlineCode(kind);
}

function sortBySeq<T extends { seq: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const aSeq = Number.isFinite(a.seq) ? a.seq : Number.MAX_SAFE_INTEGER;
    const bSeq = Number.isFinite(b.seq) ? b.seq : Number.MAX_SAFE_INTEGER;
    return aSeq - bSeq;
  });
}

function calculateGoalDuration(detail: GoalDetail): string | null {
  const start = Date.parse(detail.createdAt);
  const endRaw = detail.completedAt?.trim() || detail.updatedAt;
  const end = Date.parse(endRaw);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return formatDurationMs(end - start);
}

function getBaselineCheckDurationMs(check: GoalBaselineCheck): number | null {
  const raw = check as GoalBaselineCheck & { durationMs?: unknown; elapsedMs?: unknown };
  for (const candidate of [raw.durationMs, raw.elapsedMs]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
      return candidate;
    }
  }
  return null;
}

function sanitizeMermaidLabel(value: string): string {
  const cleaned = singleLine(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\\/g, '/')
    .replace(/["`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || '未命名';
}

function findMatchingCriterion(
  check: GoalBaselineCheck,
  criteria: GoalCriterion[],
): GoalCriterion | undefined {
  if (check.criterionId) {
    const byId = criteria.find((criterion) => criterion.id === check.criterionId);
    if (byId) return byId;
  }
  const command = singleLine(check.command);
  if (command) {
    const byCommand = criteria.find((criterion) => singleLine(criterion.command) === command);
    if (byCommand) return byCommand;
  }
  const title = singleLine(check.title);
  if (title) {
    return criteria.find((criterion) => singleLine(criterion.title) === title);
  }
  return undefined;
}

function appendSection(lines: string[], section: string[]): void {
  const trimmed = [...section];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === '') trimmed.pop();
  if (trimmed.length === 0) return;
  if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
  lines.push(...trimmed, '');
}

function renderOverview(ctx: GoalReportContext): string[] {
  const { detail } = ctx;
  const lines = ['## 执行概览', '', '| 字段 | 内容 |', '| --- | --- |'];
  lines.push(tableRow(['Goal ID', codeValue(detail.id)]));
  lines.push(tableRow(['状态', formatGoalStatus(detail.status)]));
  lines.push(tableRow(['基线分支', codeValue(detail.baseBranch)]));
  lines.push(tableRow(['集成分支', codeValue(detail.integrationBranch)]));
  lines.push(tableRow(['创建时间', singleLine(detail.createdAt) || '—']));
  lines.push(tableRow(['更新时间', singleLine(detail.updatedAt) || '—']));
  const duration = calculateGoalDuration(detail);
  if (duration) lines.push(tableRow(['总耗时', duration]));
  if (detail.pauseReason && singleLine(detail.pauseReason)) {
    lines.push(tableRow(['暂停/阻塞原因', detail.pauseReason]));
  }
  const usage = detail.usageSummary;
  const tokenParts = [
    `输入 ${usage?.totalInputTokens ?? 0} tokens`,
    `输出 ${usage?.totalOutputTokens ?? 0} tokens`,
    `缓存命中 ${usage?.totalCacheReadTokens ?? 0} tokens`,
    `总分发 ${usage?.dispatchCount ?? 0} 次`,
  ];
  if (typeof usage?.totalCostUsd === 'number' && Number.isFinite(usage.totalCostUsd)) {
    tokenParts.push(`总成本 $${usage.totalCostUsd}`);
  }
  lines.push(tableRow(['Token 与分发汇总', tokenParts.join(' · ')]));
  const generatedAt = singleLine(ctx.generatedAt) || singleLine(detail.updatedAt);
  if (generatedAt) lines.push(tableRow(['报告生成时间', generatedAt]));
  return lines;
}

function renderObjective(detail: GoalDetail): string[] {
  const lines = ['## 任务目标与红线', '', '### 任务目标', ''];
  lines.push(detail.objective?.trim() || '（未填写）', '');
  lines.push('### 非目标 / 红线', '');
  if (!detail.nonGoals || detail.nonGoals.length === 0) {
    lines.push('（无）');
  } else {
    for (const item of detail.nonGoals) {
      lines.push(`- ${singleLine(item) || '（空）'}`);
    }
  }
  lines.push('', '### 假设', '');
  if (!detail.assumptions || detail.assumptions.length === 0) {
    lines.push('（无）');
  } else {
    for (const item of detail.assumptions) {
      lines.push(`- ${singleLine(item) || '（空）'}`);
    }
  }
  if (detail.planMd && detail.planMd.trim()) {
    lines.push('', '### 执行计划', '', detail.planMd.trim());
  }
  return lines;
}

function renderPhaseFlowchart(phases: GoalPhase[]): string[] {
  const lines = ['## 阶段执行流程图', ''];
  const ordered = sortBySeq(phases ?? []);
  if (ordered.length === 0) {
    lines.push('> 暂无阶段规划。');
    return lines;
  }
  const usedIds = new Map<string, number>();
  const nodeIds = ordered.map((phase, index) => {
    const prefix = `P${Number.isFinite(phase.seq) ? phase.seq + 1 : index + 1}`;
    const count = (usedIds.get(prefix) ?? 0) + 1;
    usedIds.set(prefix, count);
    return count === 1 ? prefix : `${prefix}_${count}`;
  });
  lines.push('```mermaid', 'flowchart LR');
  ordered.forEach((phase, index) => {
    const prefix = `P${Number.isFinite(phase.seq) ? phase.seq + 1 : index + 1}`;
    const title = singleLine(phase.title) || '未命名阶段';
    const label = sanitizeMermaidLabel(
      `${prefix}. ${title} · ${phaseStatusLabel(phase.status)}`,
    );
    lines.push(`  ${nodeIds[index]}["${label}"]`);
  });
  if (nodeIds.length > 1) {
    lines.push(`  ${nodeIds.join(' --> ')}`);
  }
  lines.push('```');
  return lines;
}

function renderBaselineComparison(detail: GoalDetail): string[] {
  const lines = ['## 基线 vs 当前验收对比', ''];
  const baseline = detail.baseline;
  const checks = baseline?.checks ?? [];
  if (!baseline || checks.length === 0) {
    lines.push(baseline ? '无启动基线记录（基线检查项为空）。' : '无启动基线记录。');
    return lines;
  }
  lines.push(
    `基线捕获：分支 ${codeValue(baseline.baseBranch)} · 提交 ${codeValue(baseline.commitSha)} · 时间 ${singleLine(baseline.capturedAt) || '—'}`,
    '',
  );
  lines.push('| 检查项 | 命令 | 基线结果/退出码 | 耗时 | 当前状态 | 当前验收时间 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const check of checks) {
    const criterion = findMatchingCriterion(check, detail.criteria ?? []);
    const baselineResult = `${check.passed ? '通过' : '失败'}（exit ${check.exitCode}）`;
    const durationMs = getBaselineCheckDurationMs(check);
    const durationText = durationMs === null ? '—' : (formatDurationMs(durationMs) ?? '—');
    lines.push(
      tableRow([
        singleLine(check.title) || '—',
        codeValue(check.command),
        baselineResult,
        durationText,
        criterion ? formatCriterionStatus(criterion.status) : '—',
        criterion?.verifiedAt ? singleLine(criterion.verifiedAt) : '—',
      ]),
    );
  }
  return lines;
}
function renderCriteriaSection(criteria: GoalCriterion[]): string[] {
  if (criteria.length === 0) return ['（无）'];
  const ordered = sortBySeq(criteria);
  const lines: string[] = [
    '| 编号 | 标题 | 类型 | 必选 | 状态 | 验证命令 | 证据文件 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const criterion of ordered) {
    const seqLabel = Number.isFinite(criterion.seq) ? `C${criterion.seq + 1}` : 'C?';
    lines.push(
      tableRow([
        seqLabel,
        singleLine(criterion.title) || '—',
        codeValue(criterion.kind),
        criterion.required ? '必选' : '可选',
        codeValue(criterion.status),
        codeValue(criterion.command),
        codeValue(criterion.evidencePath),
      ]),
    );
  }
  const excerptSections: string[] = [];
  for (const criterion of ordered) {
    const raw = criterion.lastOutputExcerpt;
    if (!raw || !raw.trim()) continue;
    const seqLabel = Number.isFinite(criterion.seq) ? `C${criterion.seq + 1}` : 'C?';
    excerptSections.push(
      '',
      `**${seqLabel}. ${singleLine(criterion.title) || '未命名验收项'} — 最近输出**`,
      '',
      ...fencedCodeBlock(truncateExcerpt(raw)),
    );
  }
  return [...lines, ...excerptSections];
}

function renderTodos(todos: GoalTodo[]): string[] {
  if (todos.length === 0) return ['（无）'];
  return sortBySeq(todos).map((todo) => {
    const summary = singleLine(todo.resultSummary);
    const seqLabel = Number.isFinite(todo.seq) ? `T${todo.seq + 1}` : 'T?';
    const title = singleLine(todo.title) || '未命名 Todo';
    const status = codeValue(todo.status);
    return `- **${seqLabel}. ${title}** · 状态：${status}${summary ? ` · 执行摘要：${summary}` : ''}`;
  });
}

function renderPhaseDetails(detail: GoalDetail): string[] {
  const lines = ['## 分阶段执行与验收证据', ''];
  const phases = sortBySeq(detail.phases ?? []);
  const phaseIds = new Set(phases.map((phase) => phase.id));
  const todosByPhase = new Map<string, GoalTodo[]>();
  const unboundTodos: GoalTodo[] = [];
  for (const todo of sortBySeq(detail.todos ?? [])) {
    if (todo.phaseId && phaseIds.has(todo.phaseId)) {
      const bucket = todosByPhase.get(todo.phaseId);
      if (bucket) bucket.push(todo);
      else todosByPhase.set(todo.phaseId, [todo]);
    } else {
      unboundTodos.push(todo);
    }
  }
  const criteriaByPhase = new Map<string, GoalCriterion[]>();
  const overallCriteria: GoalCriterion[] = [];
  for (const criterion of sortBySeq(detail.criteria ?? [])) {
    const phaseId = criterion.phaseId ?? null;
    if (phaseId && phaseIds.has(phaseId)) {
      const bucket = criteriaByPhase.get(phaseId);
      if (bucket) bucket.push(criterion);
      else criteriaByPhase.set(phaseId, [criterion]);
    } else {
      overallCriteria.push(criterion);
    }
  }
  if (phases.length === 0) {
    lines.push('（暂无阶段）', '');
  }
  for (const phase of phases) {
    const phaseNo = Number.isFinite(phase.seq) ? phase.seq + 1 : 1;
    lines.push(
      `### P${phaseNo}. ${singleLine(phase.title) || '未命名阶段'}（${phase.status} · 门禁: ${phase.gateType}）`,
      '',
    );
    lines.push('**阶段目标**', '', phase.objective?.trim() || '（未填写）', '');
    lines.push('**阶段摘要**', '', phase.summary?.trim() || '（未填写）', '');
    lines.push(`- 开始时间：${singleLine(phase.startedAt) || '未记录'}`);
    lines.push(`- 完成时间：${singleLine(phase.completedAt) || '未记录'}`, '');
    lines.push('**Todos**', '', ...renderTodos(todosByPhase.get(phase.id) ?? []), '');
    lines.push(
      '**验收标准（Criteria）**',
      '',
      ...renderCriteriaSection(criteriaByPhase.get(phase.id) ?? []),
      '',
    );
  }
  if (unboundTodos.length > 0) {
    lines.push('### 未归属阶段 Todos', '', ...renderTodos(unboundTodos), '');
  }
  if (overallCriteria.length > 0) {
    lines.push('### 总体验收标准', '', ...renderCriteriaSection(overallCriteria));
  }
  return lines;
}

function renderAssetsSection(assets: string[]): string[] {
  const normalized = assets
    .map((asset) => singleLine(asset.replace(/\\/g, '/')))
    .filter(Boolean);
  const lines = ['## 截图与附件', ''];
  const images = normalized.filter((asset) => IMAGE_ASSET_RE.test(asset));
  const files = normalized.filter((asset) => !IMAGE_ASSET_RE.test(asset));
  for (const asset of images) {
    const fileName = asset.split('/').pop() || asset;
    const alt = fileName.replace(/\]/g, '\\]');
    const url = asset.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s/g, '%20');
    lines.push(`![${alt}](${url})`, '');
  }
  if (files.length > 0) {
    if (images.length > 0) lines.push('**其他附件**', '');
    for (const file of files) {
      lines.push(`- ${codeValue(file)}`);
    }
    lines.push('');
  }
  return lines;
}

function renderSessionsSection(sessions: GoalReportSessionItem[]): string[] {
  const lines = [
    '## 会话与执行审计',
    '',
    '| 角色 | ID | 标题 | 状态 | 节点/模型 | 分支 | 改动文件 | 摘要 | Token 消耗 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const session of sessions) {
    const role =
      session.role === 'runner'
        ? 'Runner'
        : session.role === 'operator'
          ? 'Operator'
          : singleLine(session.role) || '—';
    const nodeModel =
      [singleLine(session.nodeId), singleLine(session.modelId)].filter(Boolean).join(' / ') || '—';
    let changedFiles = '—';
    if (Array.isArray(session.changedFiles)) {
      const files = session.changedFiles.map((file) => singleLine(file)).filter(Boolean);
      if (files.length === 0) {
        changedFiles = '0 个文件';
      } else {
        const preview = files.slice(0, 5).join(', ');
        changedFiles =
          files.length > 5
            ? `${files.length} 个文件（${preview} 等）`
            : `${files.length} 个文件（${preview}）`;
      }
    }
    const tokenParts: string[] = [];
    if (typeof session.inputTokens === 'number' && Number.isFinite(session.inputTokens)) {
      tokenParts.push(`输入 ${session.inputTokens}`);
    }
    if (typeof session.outputTokens === 'number' && Number.isFinite(session.outputTokens)) {
      tokenParts.push(`输出 ${session.outputTokens}`);
    }
    if (typeof session.cacheReadTokens === 'number' && Number.isFinite(session.cacheReadTokens)) {
      tokenParts.push(`缓存命中 ${session.cacheReadTokens}`);
    }
    if (typeof session.costUsd === 'number' && Number.isFinite(session.costUsd)) {
      tokenParts.push(`$${session.costUsd}`);
    }
    lines.push(
      tableRow([
        role,
        codeValue(session.id),
        singleLine(session.title) || '—',
        codeValue(session.status),
        nodeModel,
        codeValue(session.branch),
        changedFiles,
        singleLine(session.summary) || '—',
        tokenParts.join(' / ') || '—',
      ]),
    );
  }
  return lines;
}

function renderTimelineSection(events: GoalEvent[]): string[] {
  const lines = ['## 过程事件时间线', ''];
  const ordered = sortBySeq(events ?? []);
  if (ordered.length === 0) {
    lines.push('（暂无过程事件）');
    return lines;
  }
  lines.push('| Seq | 时间 | 事件 | 执行者 | 摘要 |');
  lines.push('| --- | --- | --- | --- | --- |');
  const eventRow = (event: GoalEvent): string =>
    tableRow([
      String(event.seq),
      singleLine(event.createdAt) || '—',
      event.kind ? formatEventKind(event.kind) : '—',
      singleLine(event.actor) || '—',
      singleLine(event.summary) || '—',
    ]);
  const maxWithoutOmission = EVENT_LEADING_COUNT + EVENT_TRAILING_COUNT;
  if (ordered.length <= maxWithoutOmission) {
    for (const event of ordered) lines.push(eventRow(event));
    return lines;
  }
  const omitted = ordered.length - maxWithoutOmission;
  for (const event of ordered.slice(0, EVENT_LEADING_COUNT)) lines.push(eventRow(event));
  lines.push(
    tableRow([
      '…',
      '…',
      '…',
      '…',
      `省略 ${omitted} 条事件（共 ${ordered.length} 条，保留前 ${EVENT_LEADING_COUNT} 条与最近 ${EVENT_TRAILING_COUNT} 条）`,
    ]),
  );
  for (const event of ordered.slice(-EVENT_TRAILING_COUNT)) lines.push(eventRow(event));
  return lines;
}

/**
 * Minimal, low-noise status summary: the fallback body used only when the Agent
 * has not authored `reports/report.md` itself. Keeps goal status, per-phase
 * status, per-criterion result/summary and report assets — nothing else.
 */
export function renderMinimalGoalReport(ctx: {
  detail: GoalDetail;
  assets?: string[];
  generatedAt?: string;
}): string {
  const { detail } = ctx;
  const lines: string[] = [
    `# ${singleLine(detail.title) || '长程任务'} — 状态摘要`,
    '',
    `- 状态：${formatGoalStatus(detail.status)}`,
    `- 更新时间：${singleLine(detail.updatedAt) || '—'}`,
    `- 摘要生成时间：${singleLine(ctx.generatedAt) || new Date().toISOString()}`,
    '',
    '> 尚未由 Agent 撰写正式报告，本文件为自动生成的最小状态摘要。',
    '',
    '## 阶段状态',
    '',
  ];
  const phases = sortBySeq(detail.phases ?? []);
  if (phases.length === 0) {
    lines.push('（无）');
  } else {
    for (const phase of phases) {
      const phaseNo = Number.isFinite(phase.seq) ? phase.seq + 1 : 1;
      const summary = singleLine(phase.summary);
      lines.push(
        `- **P${phaseNo}. ${singleLine(phase.title) || '未命名阶段'}** · ${phaseStatusLabel(phase.status)}（${phase.status}）${summary ? ` · ${summary}` : ''}`,
      );
    }
  }
  lines.push('', '## 验收标准', '');
  const criteria = sortBySeq(detail.criteria ?? []);
  if (criteria.length === 0) {
    lines.push('（无）');
  } else {
    for (const criterion of criteria) {
      const seqLabel = Number.isFinite(criterion.seq) ? `C${criterion.seq + 1}` : 'C?';
      const bits = [formatCriterionStatus(criterion.status)];
      const summary = singleLine(criterion.summary ?? criterion.lastOutputExcerpt);
      if (summary) bits.push(summary);
      if (criterion.evidencePath) bits.push(`证据：${codeValue(criterion.evidencePath)}`);
      lines.push(
        `- **${seqLabel}. ${singleLine(criterion.title) || '未命名验收项'}** · ${bits.join(' · ')}`,
      );
    }
  }
  const assets = (ctx.assets ?? []).map((asset) => singleLine(asset)).filter(Boolean);
  if (assets.length > 0) {
    appendSection(lines, renderAssetsSection(assets));
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return `${lines.join('\n')}\n`;
}

export function renderGoalReportMarkdown(ctx: GoalReportContext): string {
  const { detail } = ctx;
  const lines: string[] = [`# ${singleLine(detail.title) || '长程任务'} — 长程执行报告`];
  appendSection(lines, renderOverview(ctx));
  appendSection(lines, renderObjective(detail));
  appendSection(lines, renderPhaseFlowchart(detail.phases ?? []));
  appendSection(lines, renderBaselineComparison(detail));
  appendSection(lines, renderPhaseDetails(detail));
  const assets = (ctx.assets ?? []).map((asset) => singleLine(asset)).filter(Boolean);
  if (assets.length > 0) appendSection(lines, renderAssetsSection(assets));
  const sessions = ctx.sessions ?? [];
  if (sessions.length > 0) appendSection(lines, renderSessionsSection(sessions));
  appendSection(lines, renderTimelineSection(ctx.events ?? []));
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return `${lines.join('\n')}\n`;
}