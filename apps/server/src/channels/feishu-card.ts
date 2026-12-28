import type {
  UsageBreakdownItem,
  UsageRange,
  UsageSummaryResponse,
} from '@super-agent/protocol';
import type { IMCardButton } from './types.ts';

/* ============================================================
   CARD JSON 2.0 RENDERING
   ============================================================ */

export const FEISHU_CARD_V2_SCHEMA = '2.0';
export const FEISHU_CARD_V2_BODY_PADDING = '12px 14px 12px 14px';
export const FEISHU_CARD_V2_MAX_LEN = 3800;
export const FEISHU_COLLAPSIBLE_CODE_MAX_LINES = 18;
export const FEISHU_COLLAPSIBLE_CODE_MAX_CHARS = 800;
export const FEISHU_SHORT_TEXT_MAX_CHARS = 160;
export const FEISHU_SHORT_TEXT_MAX_LINES = 3;

export type FeishuCardWidthMode = 'compact' | 'default' | 'fill';

export interface FeishuCardWidthModeOptions {
  /** Explicit override; when provided it always wins. */
  widthMode?: FeishuCardWidthMode;
  /** Cards that carry interactive buttons never collapse to `compact`. */
  hasButtons?: boolean;
}

export interface FeishuCardV2BuildOptions {
  title?: string;
  subtitle?: string;
  /** Card header template; plain replies default to the restrained `default`. */
  template?: string;
  /** Compact status tag rendered in the header, e.g. 处理中 / 已完成 / 需确认 / 错误. */
  statusTag?: string;
  /** Optional voice transcript banner rendered before the body. */
  transcript?: string;
  /** Interactive buttons rendered at the bottom of the card. */
  buttons?: IMCardButton[];
  /** Ordered execution steps collapsed into a `collapsible_panel` below the body. */
  traceSteps?: string[];
  /** Alias of `traceSteps`. */
  steps?: string[];
  /** Number of tool calls in the trace (used in the panel title). */
  toolCallCount?: number;
  /** Total execution duration in ms (used in panel title). */
  durationMs?: number;
  /** Optional low-key grey footnote rendered at the bottom of the card. */
  footnote?: string;
  /** Explicit `width_mode` override. */
  widthMode?: FeishuCardWidthMode;
  /** Force header on / off; defaults to rendering whenever any header field is set. */
  header?: boolean;
}

export interface FeishuConfirmDirectiveResult {
  /** Text with the `[[confirm:...]]` directive stripped. */
  text: string;
  buttons: IMCardButton[];
  matched: boolean;
}

const MARKDOWN_TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/;

function hasMarkdownTable(text: string): boolean {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i += 1) {
    const header = lines[i] ?? '';
    const separator = lines[i + 1] ?? '';
    if (header.includes('|') && separator.includes('|') && MARKDOWN_TABLE_SEPARATOR_RE.test(separator)) {
      return true;
    }
  }
  return false;
}

function hasFencedCodeBlock(text: string): boolean {
  return /(^|\n)\s{0,3}(`{3,}|~{3,})/.test(text);
}

/**
 * Decide the Card JSON 2.0 `width_mode`:
 * - short plain text without code / table / buttons -> `compact` (400px)
 * - fenced code block or Markdown table -> `fill`
 * - everything else -> `default` (600px)
 */
export function resolveFeishuCardWidthMode(
  markdown: string,
  options: FeishuCardWidthModeOptions | FeishuCardWidthMode = {},
): FeishuCardWidthMode {
  const opts: FeishuCardWidthModeOptions =
    typeof options === 'string' ? { widthMode: options } : options;
  if (opts.widthMode) return opts.widthMode;

  const text = typeof markdown === 'string' ? markdown : '';
  const trimmed = text.trim();
  if (hasFencedCodeBlock(trimmed) || hasMarkdownTable(trimmed)) return 'fill';

  const lineCount = trimmed ? trimmed.split(/\r?\n/).length : 0;
  if (
    !opts.hasButtons &&
    trimmed.length <= FEISHU_SHORT_TEXT_MAX_CHARS &&
    lineCount <= FEISHU_SHORT_TEXT_MAX_LINES
  ) {
    return 'compact';
  }
  return 'default';
}

/* ============================================================
   MARKDOWN -> CARD 2.0 ELEMENTS (COLLAPSIBLE CODE BLOCKS)
   ============================================================ */

interface FenceOpen {
  markerChar: string;
  markerLen: number;
  info: string;
}

function parseFenceOpen(line: string): FenceOpen | null {
  const match = line.match(FENCE_OPEN_RE);
  if (!match) return null;
  const marker = match[1] ?? '';
  return {
    markerChar: marker[0] ?? '`',
    markerLen: marker.length,
    info: (match[2] ?? '').trim(),
  };
}

function isFenceClose(line: string, open: FenceOpen): boolean {
  const trimmed = line.trim();
  if (trimmed.length < open.markerLen) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== open.markerChar) return false;
  }
  return true;
}

const BLOCKQUOTE_LINE_RE = /^ {0,3}((?:>[ \t]?)+)(.*)$/;

/**
 * Rewrite Markdown blockquote lines (`> ...`, `>> ...`, `> > ...`) into a
 * grey bar-prefixed style that renders consistently on Feishu Card 2.0
 * across PC / iOS / Android, including streaming updates. Inline Markdown in
 * the quoted body is kept intact; lines inside fenced code blocks are not
 * touched.
 */
export function normalizeFeishuMarkdownBlockquotes(markdown: string): string {
  if (typeof markdown !== 'string' || !markdown) return '';
  const lines = markdown.split(/\r?\n/);
  let fence: FenceOpen | null = null;

  const out = lines.map((line) => {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      return line;
    }
    const open = parseFenceOpen(line);
    if (open) {
      fence = open;
      return line;
    }
    const match = line.match(BLOCKQUOTE_LINE_RE);
    if (!match) return line;
    const marker = match[1] ?? '';
    const body = match[2] ?? '';
    const depth = (marker.match(/>/g) ?? []).length;
    if (depth <= 0) return line;
    const bars = '▎ '.repeat(depth).trimEnd();
    const prefix = `<font color='grey'>${bars}</font>`;
    return body.trim() ? `${prefix} ${body}` : prefix;
  });

  return out.join('\n');
}

function findLabelCloseIndex(line: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (line[i + run] === '`') run += 1;
      const ticks = line.slice(i, i + run);
      const close = line.indexOf(ticks, i + run);
      i = close >= 0 ? close + run - 1 : i + run - 1;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface ParsedLinkDestination {
  raw: string;
  end: number;
}

function parseLinkDestination(line: string, openParenIdx: number): ParsedLinkDestination | null {
  let i = openParenIdx + 1;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (line[i] === '<') {
    let j = i + 1;
    while (j < line.length && line[j] !== '>') {
      if (line[j] === '\\') j += 1;
      j += 1;
    }
    if (j >= line.length) return null;
    const raw = line.slice(i + 1, j);
    let k = j + 1;
    while (k < line.length && line[k] !== ')') {
      if (line[k] === '\\') k += 1;
      k += 1;
    }
    if (k >= line.length) return null;
    return { raw, end: k + 1 };
  }
  let depth = 0;
  let j = i;
  while (j < line.length) {
    const ch = line[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      if (depth === 0) return { raw: line.slice(i, j), end: j + 1 };
      depth -= 1;
    }
    j += 1;
  }
  return null;
}

function isLocalFileDestination(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  let dest = trimmed;
  if (dest.startsWith('<')) {
    const close = dest.indexOf('>');
    if (close > 0) dest = dest.slice(1, close);
  }
  return /^file:\/\//i.test(dest.trim());
}

function formatStrippedLocalLinkLabel(rawLabel: string): string {
  const label = rawLabel.trim();
  if (!label) return '';
  const ranges = findInlineCodeRanges(label);
  if (ranges.length === 1 && ranges[0]?.[0] === 0 && ranges[0]?.[1] === label.length) {
    return label;
  }
  let maxRun = 0;
  for (let i = 0; i < label.length; ) {
    if (label[i] === '`') {
      let run = 1;
      while (label[i + run] === '`') run += 1;
      if (run > maxRun) maxRun = run;
      i += run;
    } else {
      i += 1;
    }
  }
  const ticks = '`'.repeat(maxRun + 1);
  let content = label;
  if (maxRun > 0) {
    const first = content[0] ?? '';
    const last = content[content.length - 1] ?? '';
    if (first === '`' || last === '`' || first === ' ' || last === ' ') {
      content = ` ${content} `;
    }
  }
  return `${ticks}${content}${ticks}`;
}

function stripLocalFileLinksInLine(line: string): string {
  if (!line.includes('[')) return line;
  const ranges = findInlineCodeRanges(line);
  let rangeIdx = 0;
  let out = '';
  let i = 0;
  while (i < line.length) {
    while (rangeIdx < ranges.length && (ranges[rangeIdx]?.[1] ?? 0) <= i) rangeIdx += 1;
    const range = ranges[rangeIdx];
    if (range && i >= range[0]) {
      const end = range[1];
      out += line.slice(i, end);
      i = end;
      rangeIdx += 1;
      continue;
    }
    const ch = line[i] ?? '';
    const isImage = ch === '!' && line[i + 1] === '[';
    const isLink = ch === '[';
    if (isImage || isLink) {
      const bracketStart = isImage ? i + 1 : i;
      const labelEnd = findLabelCloseIndex(line, bracketStart);
      if (labelEnd >= 0 && line[labelEnd + 1] === '(') {
        const dest = parseLinkDestination(line, labelEnd + 1);
        if (dest) {
          if (isLocalFileDestination(dest.raw)) {
            const label = line.slice(bracketStart + 1, labelEnd);
            out += formatStrippedLocalLinkLabel(label);
          } else {
            out += line.slice(i, dest.end);
          }
          i = dest.end;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strip local `file://` dead links that Feishu mobile clients cannot open,
 * rewriting `[label](file://...)` into an inline code label. Real `http(s)://`
 * and `mailto:` links are preserved, and fenced blocks / inline code spans are
 * left untouched.
 */
export function stripFeishuLocalFileLinks(markdown: string): string {
  if (typeof markdown !== 'string' || !markdown) return '';
  const lines = markdown.split(/\r?\n/);
  let fence: FenceOpen | null = null;
  const out = lines.map((line) => {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      return line;
    }
    const open = parseFenceOpen(line);
    if (open) {
      fence = open;
      return line;
    }
    return stripLocalFileLinksInLine(line);
  });
  return out.join('\n');
}

function prepareFeishuCardMarkdown(markdown: string): string {
  return normalizeFeishuMarkdownBlockquotes(stripFeishuLocalFileLinks(markdown));
}

/**
 * Convert Markdown into Card JSON 2.0 elements. Long fenced code blocks are
 * turned into collapsed `collapsible_panel` elements; short blocks stay inline.
 */
export function buildFeishuMarkdownElements(markdown: string): Array<Record<string, unknown>> {
  const raw = (typeof markdown === 'string' ? markdown : '').replace(/\r\n?/g, '\n');
  const normalized = prepareFeishuCardMarkdown(raw);
  if (!normalized.trim()) return [];

  const lines = normalized.split('\n');
  const elements: Array<Record<string, unknown>> = [];
  let buffer: string[] = [];

  const flushBuffer = (): void => {
    if (buffer.length === 0) return;
    const content = buffer.join('\n');
    buffer = [];
    if (content.trim()) elements.push({ tag: 'markdown', content });
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const open = parseFenceOpen(line);
    if (!open) {
      buffer.push(line);
      i += 1;
      continue;
    }

    let closeIdx = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (isFenceClose(lines[j] ?? '', open)) {
        closeIdx = j;
        break;
      }
    }

    const closed = closeIdx >= 0;
    const bodyLines = lines.slice(i + 1, closed ? closeIdx : lines.length);
    const bodyText = bodyLines.join('\n');
    const lineCount = bodyLines.length;
    const isLong =
      lineCount > FEISHU_COLLAPSIBLE_CODE_MAX_LINES ||
      bodyText.length > FEISHU_COLLAPSIBLE_CODE_MAX_CHARS;

    if (!isLong) {
      const end = closed ? closeIdx : lines.length - 1;
      for (let k = i; k <= end; k += 1) buffer.push(lines[k] ?? '');
      i = closed ? closeIdx + 1 : lines.length;
      continue;
    }

    flushBuffer();
    const lang = open.info.split(/\s+/)[0] || 'text';
    const fence = open.markerChar.repeat(open.markerLen);
    const closeLine = closed ? (lines[closeIdx] ?? fence) : fence;
    const codeContent = [line, ...bodyLines, closeLine].join('\n');

    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: { tag: 'plain_text', content: `代码片段 · ${lang} (${lineCount} 行)` },
        vertical_align: 'center',
        icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      border: { color: 'grey', corner_radius: '4px' },
      elements: [{ tag: 'markdown', content: codeContent }],
    });
    i = closed ? closeIdx + 1 : lines.length;
  }

  flushBuffer();
  return elements;
}

/* ============================================================
   BUTTONS & [[confirm:...]] DIRECTIVES
   ============================================================ */

const CONFIRM_DIRECTIVE_LINE_RE = /^\s*\[\[\s*confirm(?:\s*:\s*([^\]]*?))?\s*\]\]\s*$/i;
const CONFIRM_BARE_INLINE_RE = /\[\[\s*confirm\s*\]\]/i;

function isConfirmFenceClose(line: string, open: FenceOpen): boolean {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  const marker = match[1] ?? '';
  return (marker[0] ?? '') === open.markerChar && marker.length >= open.markerLen;
}

/** Locate inline code span ranges (supports multi-backtick spans). */
function findInlineCodeRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    let run = 0;
    while (i + run < line.length && line[i + run] === '`') run += 1;
    const ticks = line.slice(i, i + run);
    const close = line.indexOf(ticks, i + run);
    if (close < 0) {
      i += run;
      continue;
    }
    ranges.push([i, close + run]);
    i = close + run;
  }
  return ranges;
}

function isInsideRanges(index: number, ranges: Array<[number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/**
 * Locate the first bare inline `[[confirm]]` marker outside fenced blocks and
 * inline code. Kept only for backwards compatibility with older replies that
 * placed the bare marker inline; labeled `[[confirm:...]]` directives must be
 * on their own line.
 */
function findLegacyBareInlineConfirm(
  lines: string[],
  fenced: boolean[],
): { lineIndex: number; start: number; end: number } | null {
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const line = lines[i] ?? '';
    const ranges = findInlineCodeRanges(line);
    const re = new RegExp(CONFIRM_BARE_INLINE_RE.source, 'gi');
    let match: RegExpExecArray | null;
    while ((match = re.exec(line)) !== null) {
      if (!isInsideRanges(match.index, ranges)) {
        return { lineIndex: i, start: match.index, end: match.index + match[0].length };
      }
    }
  }
  return null;
}

function labelsFromDirectiveRaw(rawLabels: string | undefined): string[] {
  if (typeof rawLabels === 'string' && rawLabels.trim()) {
    const labels = rawLabels
      .split('|')
      .map((label) => label.trim())
      .filter(Boolean);
    if (labels.length === 0) return ['确认', '取消'];
    if (labels.length === 1) labels.push('取消');
    return labels;
  }
  return ['确认', '取消'];
}

function statusTagColor(statusTag: string): string {
  const normalized = statusTag.trim().toLowerCase();
  if (/错误|失败|error|failed/.test(normalized)) return 'red';
  if (/需确认|待确认|警告|confirm|pending|warning/.test(normalized)) return 'orange';
  if (/已完成|完成|成功|done|success|complete/.test(normalized)) return 'green';
  if (/处理中|生成中|进行中|running|processing/.test(normalized)) return 'blue';
  return 'neutral';
}

const DEFAULT_REPLY_TITLE_RE = /^\S(?:.*\S)?\s*·\s*回复$/;
const STREAMING_TITLE_RE = /(?:^|[·\s])(?:生成中|处理中|思考中|正在处理|正在生成|执行中)$/;
const ALERT_TEMPLATES = new Set(['orange', 'yellow', 'red']);

function isAlertStatusTag(statusTag?: string): boolean {
  const trimmed = typeof statusTag === 'string' ? statusTag.trim() : '';
  if (!trimmed) return false;
  const color = statusTagColor(trimmed);
  return color === 'red' || color === 'orange';
}

function isInProgressStatusTag(statusTag?: string): boolean {
  const trimmed = typeof statusTag === 'string' ? statusTag.trim() : '';
  if (!trimmed || isAlertStatusTag(trimmed)) return false;
  return /处理中|生成中|进行中|思考中|正在|running|processing|generating|in_progress/i.test(
    trimmed,
  );
}

/* ============================================================
   LOW-KEY GREY STATUS / PROGRESS HELPERS
   ============================================================ */

export const FEISHU_THINKING_STATUS_MARKDOWN = "<font color='grey'>思考中…</font>";

const GREY_STATUS_FULL_RE = /^<font\s+color=['"]grey['"]>([\s\S]*)<\/font>$/i;

/** Whether the whole markdown snippet is a single grey status line. */
export function isFeishuGreyStatusMarkdown(markdown: string): boolean {
  return typeof markdown === 'string' && GREY_STATUS_FULL_RE.test(markdown.trim());
}

/** Wrap a plain status line in the grey Card 2.0 `<font>` span (idempotent). */
export function wrapFeishuGreyStatus(text: string): string {
  const raw = typeof text === 'string' ? text.trim() : '';
  if (!raw) return '';
  if (GREY_STATUS_FULL_RE.test(raw)) return raw;
  return `<font color='grey'>${raw}</font>`;
}

const FEISHU_TOOL_ACTION_LABELS: Record<string, string> = {
  list_projects_metadata: '查看项目列表',
  list_projects: '查看项目列表',
  inspect_project_commander: '查看项目进展',
  dispatch_operator: '派发任务',
  dispatch_to_project_commander: '派发任务',
  list_nodes_and_capabilities: '检查可用节点',
  read_file: '读取文件',
  read: '读取文件',
  view_file: '查看文件',
  list_files: '查看文件列表',
  list_dir: '查看文件列表',
  glob: '查找文件',
  grep: '搜索文件内容',
  search: '搜索内容',
  write_file: '写入文件',
  edit_file: '修改文件',
  apply_patch: '修改文件',
  run_command: '执行命令',
  bash: '执行命令',
  shell: '执行命令',
  terminal: '执行命令',
  web_search: '搜索资料',
  web_fetch: '查看网页',
  fetch_url: '查看网页',
  todo_write: '更新任务列表',
  update_plan: '更新执行计划',
};

function resolveFeishuToolActionLabel(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (!lower || /[\u4e00-\u9fff]/.test(lower)) return null;
  const stripped = lower.replace(/^mcp__[a-z0-9_]+__/, '');
  const parts = stripped.split(/[.:/\s]+/).filter(Boolean);
  const candidates = [lower, stripped, parts[parts.length - 1] ?? stripped];
  for (const candidate of candidates) {
    const label = FEISHU_TOOL_ACTION_LABELS[candidate];
    if (label) return label;
  }
  for (const [key, label] of Object.entries(FEISHU_TOOL_ACTION_LABELS)) {
    if (stripped === key || stripped.endsWith(`_${key}`) || stripped.endsWith(`.${key}`)) {
      return label;
    }
  }
  return null;
}

function unwrapGreyStatus(text: string): string {
  let current = text.trim();
  for (let i = 0; i < 2; i += 1) {
    const match = current.match(GREY_STATUS_FULL_RE);
    if (!match) break;
    current = (match[1] ?? '').trim();
  }
  return current;
}

/**
 * Turn an orchestrator progress / tool / stage payload into a concise single-line
 * grey status, e.g. `list_projects_metadata` -> `<font color='grey'>正在查看项目列表…</font>`.
 */
export function formatFeishuProgressStatus(raw: string): string {
  if (typeof raw !== 'string') return '';
  let text = unwrapGreyStatus(raw);
  if (!text) return '';
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^[>\-*•]\s*/, '').trim();
  text = text.replace(/^(?:正在调用工具|调用工具中|调用工具|正在执行|执行|阶段)\s*[:：]\s*/i, '');
  text = text.replace(/^(?:思考中|处理中|生成中)\s*[:：]\s*/, '');
  if (!text) return '';

  const toolLabel = resolveFeishuToolActionLabel(text);
  if (toolLabel) {
    text = toolLabel;
  } else if (/^[a-z0-9_.:/-]+$/i.test(text)) {
    text = `处理 ${text}`;
  }

  if (text === '思考中') {
    text = '思考中…';
  } else {
    if (!/^(?:正在|已|完成)/.test(text)) text = `正在${text}`;
    if (/\.{3,}$/.test(text)) text = text.replace(/\.{3,}$/, '…');
    else if (!/[…。！!？?]$/.test(text)) text += '…';
  }
  return `<font color='grey'>${text}</font>`;
}

/** Whether a title is the auto-generated regular reply title (e.g. `鹈鹕助理 · 回复`). */
export function isFeishuDefaultReplyTitle(title?: string): boolean {
  const trimmed = typeof title === 'string' ? title.trim() : '';
  if (!trimmed) return true;
  return trimmed === '回复' || DEFAULT_REPLY_TITLE_RE.test(trimmed);
}

function isCompletionStatusTag(statusTag?: string): boolean {
  const trimmed = typeof statusTag === 'string' ? statusTag.trim() : '';
  if (!trimmed) return false;
  return statusTagColor(trimmed) === 'green';
}

/** Format an execution duration in ms as a compact seconds label (e.g. `6.2s`). */
export function formatFeishuDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '';
  return `${(durationMs / 1000).toFixed(1)}s`;
}

/** Normalize trace steps from either `traceSteps` or the `steps` alias. */
export function normalizeFeishuTraceSteps(
  traceSteps?: string[],
  steps?: string[],
): string[] {
  const source =
    Array.isArray(traceSteps) && traceSteps.length > 0
      ? traceSteps
      : Array.isArray(steps)
        ? steps
        : [];
  const result: string[] = [];
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    result.push(trimmed);
  }
  return result;
}

/** Build the concise collapsed-panel title, e.g. `处理轨迹 · 2 次工具调用 · 6.2s`. */
export function formatFeishuTraceTitle(
  steps: string[],
  toolCallCount?: number,
  durationMs?: number,
): string {
  const toolCalls =
    typeof toolCallCount === 'number' && Number.isFinite(toolCallCount) && toolCallCount > 0
      ? Math.floor(toolCallCount)
      : 0;
  const countPart =
    toolCalls > 0 ? `${toolCalls} 次工具调用` : `${Math.max(0, steps.length)} 步`;
  const parts = ['处理轨迹', countPart];
  const duration = formatFeishuDuration(durationMs);
  if (duration) parts.push(duration);
  return parts.join(' · ');
}

function buildTracePanel(
  steps: string[],
  toolCallCount?: number,
  durationMs?: number,
): Record<string, unknown> {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    header: {
      title: {
        tag: 'plain_text',
        content: formatFeishuTraceTitle(steps, toolCallCount, durationMs),
      },
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    border: { color: 'grey', corner_radius: '4px' },
    elements: [
      {
        tag: 'markdown',
        content: steps.map((step) => `- ${step}`).join('\n'),
      },
    ],
  };
}

function normalizeCardButton(button: IMCardButton): {
  key: string;
  label: string;
  replyText: string;
  primary: boolean;
  value: Record<string, string>;
} {
  const rawValue: Record<string, unknown> =
    button.value && typeof button.value === 'object'
      ? (button.value as Record<string, unknown>)
      : {};
  const replyTextRaw =
    typeof button.replyText === 'string' && button.replyText.trim()
      ? button.replyText.trim()
      : typeof rawValue.replyText === 'string'
        ? rawValue.replyText.trim()
        : '';
  const keyRaw =
    typeof rawValue.key === 'string' && rawValue.key.trim()
      ? rawValue.key.trim()
      : typeof button.key === 'string'
        ? button.key.trim()
        : '';
  const choiceRaw =
    typeof rawValue.choice === 'string' && rawValue.choice.trim()
      ? rawValue.choice.trim()
      : replyTextRaw || keyRaw;

  const key = keyRaw || choiceRaw;
  const choice = choiceRaw || key;
  const replyText = replyTextRaw || choice;

  const value: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawValue)) {
    if (v === undefined || v === null) continue;
    value[k] = typeof v === 'string' ? v : String(v);
  }
  value.key = key;
  value.choice = choice;
  value.replyText = replyText;

  const label =
    typeof button.label === 'string' && button.label.trim()
      ? button.label.trim()
      : choice || key;

  return { key, label, replyText, primary: Boolean(button.primary), value };
}

function buildConfirmButtons(labels: string[]): IMCardButton[] {
  return labels.slice(0, 4).map((label, index) => {
    const key = index === 0 ? 'confirm' : index === 1 ? 'cancel' : `option_${index}`;
    return {
      key,
      label,
      replyText: label,
      primary: index === 0,
      value: { action: 'confirm', key, choice: label, replyText: label },
    };
  });
}

function collapseDirectiveWhitespace(text: string): string {
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extract a `[[confirm:确认|取消]]` / `[[confirm:继续|取消]]` / `[[confirm]]`
 * directive from a reply and turn it into callback buttons.
 *
 * Only standalone directive lines outside fenced code blocks and inline code
 * are eligible, so documentation examples such as `` `[[confirm:...]]` `` or
 * inline mentions keep their original text. When several standalone directives
 * appear, the first one wins and the remaining lines stay untouched (matching
 * the previous first-match behaviour). A bare inline `[[confirm]]` without
 * labels is still accepted for backwards compatibility with older replies.
 */
export function extractConfirmDirective(text: string): FeishuConfirmDirectiveResult {
  if (typeof text !== 'string' || !text) return { text: '', buttons: [], matched: false };

  const lines = text.split(/\r?\n/);
  const fenced: boolean[] = [];
  let fence: FenceOpen | null = null;
  let directiveLineIndex = -1;
  let directiveRawLabels: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (fence) {
      fenced.push(true);
      if (isConfirmFenceClose(line, fence)) fence = null;
      continue;
    }
    const open = parseFenceOpen(line);
    if (open) {
      fenced.push(true);
      fence = open;
      continue;
    }
    fenced.push(false);
    if (directiveLineIndex < 0) {
      const match = line.match(CONFIRM_DIRECTIVE_LINE_RE);
      if (match) {
        directiveLineIndex = i;
        directiveRawLabels = match[1];
      }
    }
  }

  if (directiveLineIndex >= 0) {
    const labels = labelsFromDirectiveRaw(directiveRawLabels);
    const remaining = lines.filter((_, index) => index !== directiveLineIndex);
    const cleaned = collapseDirectiveWhitespace(remaining.join('\n'));
    return { text: cleaned, buttons: buildConfirmButtons(labels), matched: true };
  }

  const legacy = findLegacyBareInlineConfirm(lines, fenced);
  if (!legacy) return { text, buttons: [], matched: false };
  const line = lines[legacy.lineIndex] ?? '';
  const replacedLine = `${line.slice(0, legacy.start)}${line.slice(legacy.end)}`;
  const remaining = lines.map((current, index) =>
    index === legacy.lineIndex ? replacedLine : current,
  );
  const cleaned = collapseDirectiveWhitespace(remaining.join('\n'));
  return {
    text: cleaned,
    buttons: buildConfirmButtons(['确认', '取消']),
    matched: true,
  };
}

/* ============================================================
   QUEUED MESSAGE STATUS CARD
   ============================================================ */

export const FEISHU_QUEUE_ACTION_INTERRUPT = 'queue_interrupt';
export const FEISHU_QUEUE_ACTION_CANCEL = 'queue_cancel';
export const FEISHU_QUEUE_CANCELED_MARKDOWN = "<font color='grey'>已取消排队</font>";

export interface FeishuQueuedCardOptions {
  /** 1-based position in the session queue; omitted falls back to generic copy. */
  position?: number;
  sessionId: string;
  queueItemId: string;
}

/** Lightweight grey status copy for a queued message (position-aware with safe fallback). */
export function formatFeishuQueuedStatusMarkdown(position?: number): string {
  if (typeof position === 'number' && Number.isFinite(position) && position > 0) {
    return wrapFeishuGreyStatus(`已加入队列（第 ${Math.floor(position)} 位），等待当前任务完成`);
  }
  return wrapFeishuGreyStatus('已加入队列，等待当前任务完成');
}

/** Two queue actions: interrupt/steer immediately, or cancel the queued item. */
export function buildFeishuQueueButtons(options: {
  sessionId: string;
  queueItemId: string;
}): IMCardButton[] {
  return [
    {
      key: FEISHU_QUEUE_ACTION_INTERRUPT,
      label: '插队执行',
      replyText: '插队执行',
      primary: true,
      value: {
        action: FEISHU_QUEUE_ACTION_INTERRUPT,
        sessionId: options.sessionId,
        queueItemId: options.queueItemId,
      },
    },
    {
      key: FEISHU_QUEUE_ACTION_CANCEL,
      label: '取消排队',
      replyText: '取消排队',
      value: {
        action: FEISHU_QUEUE_ACTION_CANCEL,
        sessionId: options.sessionId,
        queueItemId: options.queueItemId,
      },
    },
  ];
}

/** Build a restrained Card 2.0 queued-status card (no work-order header). */
export function buildFeishuQueuedCard(
  options: FeishuQueuedCardOptions,
): Record<string, unknown> {
  return buildFeishuMarkdownCardV2(formatFeishuQueuedStatusMarkdown(options.position), {
    header: false,
    buttons: buildFeishuQueueButtons({
      sessionId: options.sessionId,
      queueItemId: options.queueItemId,
    }),
  });
}

/** Build the terminal Card 2.0 canceled card (no buttons). */
export function buildFeishuQueueCanceledCard(
  markdown: string = FEISHU_QUEUE_CANCELED_MARKDOWN,
): Record<string, unknown> {
  const content = wrapFeishuGreyStatus(markdown || FEISHU_QUEUE_CANCELED_MARKDOWN);
  return buildFeishuMarkdownCardV2(content, {
    header: false,
  });
}

/* ============================================================
   TOKEN USAGE SUMMARY CARD & TURN FOOTNOTE
   ============================================================ */

export const FEISHU_USAGE_ACTION_RANGE = 'usage_range';

const USAGE_RANGE_LABELS: Record<UsageRange, string> = {
  today: '今日',
  '7d': '近 7 天',
  '30d': '近 30 天',
  all: '全部',
};

/** Compact token counter, e.g. 950 -> `950`, 12400 -> `12.4K`, 2300000 -> `2.3M`. */
export function formatFeishuTokenCount(tokens: number): string {
  const value =
    typeof tokens === 'number' && Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
  if (value < 1000) return String(value);
  if (value < 1_000_000) {
    const k = value / 1000;
    const rounded = Math.round(k * 10) / 10;
    if (rounded < 1000) {
      return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}K`;
    }
  }
  const m = value / 1_000_000;
  const rounded = Math.round(m * 100) / 100;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}M`;
}

/** Ratio (0..1) -> compact percent label, e.g. 0.78 -> `78%`, 0.785 -> `78.5%`. */
export function formatFeishuUsagePercent(rate: number): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return '0%';
  const pct = rate * 100;
  const rounded = Math.round(pct * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function formatUsageCostAmount(amount: number): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) return '0';
  if (amount >= 1) return amount.toFixed(2);
  if (amount >= 0.01) return amount.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return amount.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
}

export interface FeishuUsageSummaryCardOptions {
  range: UsageRange;
  summary: UsageSummaryResponse;
  roleItems?: UsageBreakdownItem[];
  modelItems?: UsageBreakdownItem[];
}

export interface FeishuUsageSummaryCard {
  markdown: string;
  buttons: IMCardButton[];
}

/** Compact range-switch buttons that re-run the `/usage` command via card callbacks. */
export function buildFeishuUsageButtons(currentRange: UsageRange): IMCardButton[] {
  const items: Array<{ range: UsageRange; label: string; replyText: string }> = [
    { range: 'today', label: '今日', replyText: '/usage today' },
    { range: '7d', label: '近 7 天', replyText: '/usage 7d' },
    { range: '30d', label: '近 30 天', replyText: '/usage 30d' },
  ];
  return items.map((item) => ({
    key: `usage_${item.range}`,
    label: item.label,
    replyText: item.replyText,
    primary: item.range === currentRange,
    value: {
      action: FEISHU_USAGE_ACTION_RANGE,
      key: `usage_${item.range}`,
      choice: item.replyText,
      replyText: item.replyText,
      range: item.range,
    },
  }));
}

/**
 * Build the headless, restrained Card 2.0 payload (markdown + buttons) for
 * `/usage`: totals, cache hit rate, independent USD/CNY cost estimates,
 * role split, Top 3 models and quick range-switch buttons.
 */
export function buildUsageSummaryCard(options: FeishuUsageSummaryCardOptions): FeishuUsageSummaryCard {
  const range = options.range;
  const summary = options.summary;
  const totals = summary.totals;
  const totalTokens = Math.max(0, Number(totals.totalTokens) || 0);
  const turnCount = Math.max(0, Number(totals.turnCount) || 0);
  const roleLabel = USAGE_RANGE_LABELS[range] ?? '今日';
  const lines: string[] = [`**Token 用量 · ${roleLabel}**`, ''];

  const modelItems = (Array.isArray(options.modelItems) ? options.modelItems : []).filter(
    (item): item is UsageBreakdownItem => Boolean(item),
  );
  const usd = Math.max(0, Number(summary.costs?.estimatedByCurrency?.USD ?? 0) || 0);
  const cny = Math.max(0, Number(summary.costs?.estimatedByCurrency?.CNY ?? 0) || 0);

  if (totalTokens <= 0 && turnCount <= 0) {
    lines.push("<font color='grey'>暂无用量记录</font>");
  } else {
    const uncached = Math.max(0, Number(totals.uncachedInputTokens) || 0);
    const cacheRead = Math.max(0, Number(totals.cacheReadTokens) || 0);
    const cacheCreation = Math.max(0, Number(totals.cacheCreationTokens) || 0);
    const output = Math.max(0, Number(totals.outputTokens) || 0);
    lines.push(`总 Tokens：**${formatFeishuTokenCount(totalTokens)}** · ${turnCount} 轮`);
    lines.push(
      `输入 ${formatFeishuTokenCount(uncached)} · 输出 ${formatFeishuTokenCount(output)} · 缓存读 ${formatFeishuTokenCount(cacheRead)} · 缓存写 ${formatFeishuTokenCount(cacheCreation)}`,
    );
    lines.push(`缓存命中率：${formatFeishuUsagePercent(Number(totals.cacheHitRate) || 0)}`);
    const costParts: string[] = [];
    if (usd > 0) costParts.push(`≈ $${formatUsageCostAmount(usd)}`);
    if (cny > 0) costParts.push(`≈ ¥${formatUsageCostAmount(cny)}`);
    lines.push(`估算费用：${costParts.length > 0 ? costParts.join(' · ') : '—'}`);

    const split = summary.roleSplit;
    const roleRows: Array<[string, number]> = [
      ['Operator', Math.max(0, Number(split?.operatorTokens) || 0)],
      ['Commander', Math.max(0, Number(split?.commanderTokens) || 0)],
      ['鹈鹕', Math.max(0, Number(split?.pelicanTokens) || 0)],
    ];
    lines.push('', '**角色分布**');
    for (const [label, tokens] of roleRows) {
      const share = totalTokens > 0 ? tokens / totalTokens : 0;
      lines.push(`- ${label}：${formatFeishuTokenCount(tokens)}（${formatFeishuUsagePercent(share)}）`);
    }

    const topModels = [...modelItems]
      .filter((item) => item.totalTokens > 0)
      .sort(
        (a, b) =>
          b.totalTokens - a.totalTokens ||
          String(a.label ?? '').localeCompare(String(b.label ?? '')),
      )
      .slice(0, 3);
    if (topModels.length > 0) {
      lines.push('', '**Top 3 模型**');
      lines.push('| 模型 | Tokens | 占比 |');
      lines.push('| --- | --- | --- |');
      for (const item of topModels) {
        const label = String(item.label || item.key || '未知模型').replace(/\|/g, '\\|');
        const share = totalTokens > 0 ? item.totalTokens / totalTokens : 0;
        lines.push(
          `| ${label} | ${formatFeishuTokenCount(item.totalTokens)} | ${formatFeishuUsagePercent(share)} |`,
        );
      }
    }

    const hasUnpriced =
      modelItems.length > 0
        ? modelItems.some(
            (item) =>
              item.totalTokens > 0 &&
              (Number(item.estimatedByCurrency?.USD ?? 0) || 0) <= 0 &&
              (Number(item.estimatedByCurrency?.CNY ?? 0) || 0) <= 0 &&
              item.reportedCostUsd === null,
          )
        : totalTokens > 0 && usd <= 0 && cny <= 0 && summary.costs?.reportedCostUsd === null;
    if (hasUnpriced) {
      lines.push('', "<font color='grey'>部分模型未配单价，可在凭据中心设置</font>");
    }
  }

  return { markdown: lines.join('\n'), buttons: buildFeishuUsageButtons(range) };
}

export interface FeishuTurnUsageFootnoteInput {
  totalTokens: number;
  cacheHitRate?: number | null;
  estimatedCostUsd?: number | null;
  estimatedCostCny?: number | null;
}

/**
 * One-line low-key turn usage footnote for the Feishu completion card, e.g.
 * `本轮 12.4K tok · 缓存命中 78%`. Returns `''` for zero / invalid usage.
 */
export function formatFeishuTurnUsageFootnote(input: FeishuTurnUsageFootnoteInput): string {
  const total = Number(input?.totalTokens ?? 0);
  if (!Number.isFinite(total) || total <= 0) return '';
  const parts = [`本轮 ${formatFeishuTokenCount(total)} tok`];
  if (
    typeof input.cacheHitRate === 'number' &&
    Number.isFinite(input.cacheHitRate) &&
    input.cacheHitRate >= 0
  ) {
    parts.push(`缓存命中 ${formatFeishuUsagePercent(input.cacheHitRate)}`);
  }
  const usd = Number(input.estimatedCostUsd ?? 0);
  const cny = Number(input.estimatedCostCny ?? 0);
  if (Number.isFinite(usd) && usd > 0) parts.push(`≈ $${formatUsageCostAmount(usd)}`);
  if (Number.isFinite(cny) && cny > 0) parts.push(`≈ ¥${formatUsageCostAmount(cny)}`);
  return parts.join(' · ');
}

/* ============================================================
   CARD 2.0 BUILDER
   ============================================================ */

function buildHeader(options: FeishuCardV2BuildOptions): Record<string, unknown> | null {
  const title = typeof options.title === 'string' ? options.title.trim() : '';
  const subtitle = typeof options.subtitle === 'string' ? options.subtitle.trim() : '';
  const statusTag = typeof options.statusTag === 'string' ? options.statusTag.trim() : '';
  const template = typeof options.template === 'string' ? options.template.trim() : '';
  const shouldRender =
    typeof options.header === 'boolean'
      ? options.header
      : Boolean(title || subtitle || statusTag || template);
  if (!shouldRender) return null;

  const header: Record<string, unknown> = {
    title: { tag: 'plain_text', content: title || '系统通知' },
    template: template || 'default',
  };
  if (subtitle) header.subtitle = { tag: 'plain_text', content: subtitle };
  if (statusTag) {
    header.text_tag_list = [
      {
        tag: 'text_tag',
        text: { tag: 'plain_text', content: statusTag },
        color: statusTagColor(statusTag),
      },
    ];
  }
  return header;
}

function buildButtonRow(buttons: IMCardButton[]): Record<string, unknown> {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: '8px',
    columns: buttons.map((button) => {
      const normalized = normalizeCardButton(button);
      return {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: normalized.label },
            type: normalized.primary ? 'primary' : 'default',
            size: 'small',
            behaviors: [{ type: 'callback', value: { ...normalized.value } }],
          },
        ],
      };
    }),
  };
}

/**
 * Build a Feishu Card JSON 2.0 payload with restrained header, status tag,
 * transcript banner, collapsible long code blocks and normalized buttons.
 */
export function buildFeishuMarkdownCardV2(
  markdown: string,
  options: FeishuCardV2BuildOptions = {},
): Record<string, unknown> {
  const content =
    typeof markdown === 'string' && markdown.trim() ? markdown : '（无内容）';
  const buttons = Array.isArray(options.buttons) ? options.buttons : [];

  const elements: Array<Record<string, unknown>> = [];
  const transcript = typeof options.transcript === 'string' ? options.transcript.trim() : '';
  if (transcript) {
    const compactTranscript = transcript.replace(/\s+/g, ' ');
    elements.push({
      tag: 'markdown',
      content: `> 🎙️ 语音转写：“${compactTranscript}”`,
    });
  }

  const bodyElements = buildFeishuMarkdownElements(content);
  if (bodyElements.length > 0) elements.push(...bodyElements);
  else elements.push({ tag: 'markdown', content: prepareFeishuCardMarkdown(content) || ' ' });

  const traceSteps = normalizeFeishuTraceSteps(options.traceSteps, options.steps);
  if (traceSteps.length > 0) {
    elements.push(buildTracePanel(traceSteps, options.toolCallCount, options.durationMs));
  }

  const footnote = typeof options.footnote === 'string' ? options.footnote.trim() : '';
  if (footnote) {
    elements.push({
      tag: 'markdown',
      content: `<font color='grey'>${footnote}</font>`,
      text_size: 'notation',
    });
  }

  if (buttons.length > 0) elements.push(buildButtonRow(buttons));

  const widthMode = resolveFeishuCardWidthMode(content, {
    widthMode: options.widthMode,
    hasButtons: buttons.length > 0,
  });

  const card: Record<string, unknown> = {
    schema: FEISHU_CARD_V2_SCHEMA,
    config: { update_multi: true, width_mode: widthMode },
    body: {
      direction: 'vertical',
      padding: FEISHU_CARD_V2_BODY_PADDING,
      elements,
    },
  };

  // Completed replies and in-progress / streaming placeholders are de-ticketed:
  // drop the redundant header and status tag. Error / warning (alert) cards
  // keep their colored header for visual urgency.
  const rawTitle = typeof options.title === 'string' ? options.title.trim() : '';
  const rawStatusTag = typeof options.statusTag === 'string' ? options.statusTag.trim() : '';
  const rawTemplate = typeof options.template === 'string' ? options.template.trim() : '';
  const alertTemplate = ALERT_TEMPLATES.has(rawTemplate.toLowerCase());
  const alertTag = isAlertStatusTag(rawStatusTag);
  const inProgressTag = isInProgressStatusTag(rawStatusTag);
  const streamingTitle = STREAMING_TITLE_RE.test(rawTitle);
  const deTicket =
    options.header !== true &&
    !alertTemplate &&
    !alertTag &&
    (!rawStatusTag || isCompletionStatusTag(rawStatusTag) || inProgressTag) &&
    (isFeishuDefaultReplyTitle(rawTitle) || streamingTitle || inProgressTag);

  const header = buildHeader(
    deTicket
      ? { ...options, title: '', statusTag: '', template: '', subtitle: '' }
      : options,
  );
  if (header) card.header = header;
  return card;
}

/* ============================================================
   LONG MESSAGE SPLITTING
   ============================================================ */

/**
 * Safely split over-long Markdown into Card JSON 2.0 sized chunks without
 * cutting fenced code blocks in half (open fences are closed and re-opened).
 */
export function splitFeishuCardMarkdown(
  markdown: string,
  maxLen = FEISHU_CARD_V2_MAX_LEN,
): string[] {
  const limit = Math.max(48, Math.floor(maxLen));
  if (!markdown) return [''];
  if (markdown.length <= limit) return [markdown];

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const chunks: string[] = [];
  let buf = '';
  let fence: string | null = null;

  const fenceMarker = (openLine: string): string => openLine.trim().slice(0, 3);

  const flush = (): void => {
    if (!buf) return;
    const suffix = fence ? `\n${fenceMarker(fence)}` : '';
    chunks.push(buf + suffix);
    buf = fence ? fence.trim() : '';
  };

  const appendText = (text: string): void => {
    let rest = text;
    while (rest.length > 0) {
      const sep = buf ? '\n' : '';
      const reserve = fence ? fenceMarker(fence).length + 1 : 0;
      const avail = limit - buf.length - sep.length - reserve;
      if (rest.length <= avail) {
        buf += sep + rest;
        return;
      }
      const atFenceHeader = !!fence && buf === fence.trim();
      if (avail <= 0 || (buf && avail < 32 && !atFenceHeader)) {
        flush();
        continue;
      }
      const take = Math.max(1, Math.min(avail, rest.length));
      buf += sep + rest.slice(0, take);
      rest = rest.slice(take);
      if (rest.length > 0) flush();
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const match = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    const isClosing =
      !!fence &&
      !!match &&
      (match[1] ?? '').startsWith(fenceMarker(fence)) &&
      (match[2] ?? '').trim() === '';
    const isOpening = !fence && !!match;

    if (isOpening) {
      fence = trimmed;
      appendText(line);
      continue;
    }
    if (isClosing) {
      appendText(line);
      fence = null;
      continue;
    }
    appendText(line);
  }

  if (buf) chunks.push(buf);
  return chunks;
}

/* ============================================================
   CARDKIT 2.0 STREAMING SESSION
   ============================================================ */

export interface FeishuCardKitResponse {
  code?: number;
  msg?: string;
  data?: unknown;
}

export interface FeishuCardKitCreatePayload {
  data: { type: string; data: string };
}

export interface FeishuCardKitSettingsPayload {
  path: { card_id: string };
  data: { settings: string; sequence: number; uuid?: string };
}

export interface FeishuCardKitUpdatePayload {
  path: { card_id: string };
  data: {
    card: { type: 'card_json'; data: string };
    sequence: number;
    uuid?: string;
  };
}

export interface FeishuCardKitElementContentPayload {
  path: { card_id: string; element_id: string };
  data: { content: string; sequence: number; uuid?: string };
}

export interface FeishuCardKitClientLike {
  cardkit?: {
    v1?: {
      card?: {
        create?: (payload: FeishuCardKitCreatePayload) => Promise<FeishuCardKitResponse | undefined>;
        settings?: (
          payload: FeishuCardKitSettingsPayload,
        ) => Promise<FeishuCardKitResponse | undefined>;
        update?: (payload: FeishuCardKitUpdatePayload) => Promise<FeishuCardKitResponse | undefined>;
      };
      cardElement?: {
        content?: (
          payload: FeishuCardKitElementContentPayload,
        ) => Promise<FeishuCardKitResponse | undefined>;
      };
    };
  };
}

export interface FeishuCardStreamFinalOptions {
  title?: string;
  subtitle?: string;
  template?: string;
  statusTag?: string;
  transcript?: string;
  buttons?: IMCardButton[];
  traceSteps?: string[];
  steps?: string[];
  toolCallCount?: number;
  durationMs?: number;
  footnote?: string;
  widthMode?: FeishuCardWidthMode;
}

export interface FeishuCardStreamSessionOptions extends FeishuCardStreamFinalOptions {
  client: FeishuCardKitClientLike;
  /** Send the message referencing the created `card_id`; returns `message_id`. */
  sendCardById: (cardId: string) => Promise<string | null>;
  /** Degraded path: send a full static card when CardKit is unavailable. */
  sendFallbackCard: (card: Record<string, unknown>) => Promise<string | null>;
  /** Degraded path: patch a previously sent card message. */
  patchFallbackCard: (messageId: string, card: Record<string, unknown>) => Promise<void>;
  elementId?: string;
  throttleMs?: number;
  now?: () => number;
  onLog?: (message: string, ...args: unknown[]) => void;
}

interface ResolvedCardKitApi {
  card: {
    create?: (payload: FeishuCardKitCreatePayload) => Promise<FeishuCardKitResponse | undefined>;
    settings?: (
      payload: FeishuCardKitSettingsPayload,
    ) => Promise<FeishuCardKitResponse | undefined>;
    update?: (payload: FeishuCardKitUpdatePayload) => Promise<FeishuCardKitResponse | undefined>;
  };
  cardElement: {
    content?: (
      payload: FeishuCardKitElementContentPayload,
    ) => Promise<FeishuCardKitResponse | undefined>;
  };
}

function isFeishuResponseOk(res: FeishuCardKitResponse | undefined): boolean {
  if (!res) return false;
  return typeof res.code !== 'number' || res.code === 0;
}

function readCardId(res: FeishuCardKitResponse | undefined): string | null {
  if (!res || !res.data || typeof res.data !== 'object') return null;
  const cardId = (res.data as Record<string, unknown>).card_id;
  return typeof cardId === 'string' && cardId ? cardId : null;
}

const STREAMING_CONFIG = {
  streaming_mode: true,
  streaming_config: {
    print_frequency_ms: { default: 70 },
    print_step: { default: 2 },
    print_strategy: 'fast',
  },
} as const;

/**
 * CardKit 2.0 native streaming controller.
 *
 * - `start()` creates a streaming card entity and sends it via `sendCardById`.
 * - `pushDelta()` throttles + serializes text updates (latest-wins).
 * - `finish()` flushes the tail, closes streaming mode, then writes the final
 *   full Card JSON 2.0.
 * - Any CardKit failure seamlessly degrades to `sendFallbackCard` /
 *   `patchFallbackCard` without throwing fatal errors at callers.
 */
export class FeishuCardStreamSession {
  private readonly options: FeishuCardStreamSessionOptions;
  private readonly elementId: string;
  private readonly throttleMs: number;
  private readonly now: () => number;
  private readonly log: (message: string, ...args: unknown[]) => void;

  private mode: 'idle' | 'cardkit' | 'fallback' = 'idle';
  private started = false;
  private finished = false;
  private degraded = false;

  private cardId: string | null = null;
  private messageId: string | null = null;
  private fallbackMessageId: string | null = null;

  private sequence = 0;
  private latestText = '';
  private latestProgress = '';
  private lastSentText: string | null = null;
  private lastSentAt = Number.NEGATIVE_INFINITY;

  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private startPromise: Promise<void> | null = null;

  constructor(options: FeishuCardStreamSessionOptions) {
    this.options = options;
    this.elementId = options.elementId?.trim() || 'stream_md';
    this.throttleMs = Math.max(0, options.throttleMs ?? 250);
    this.now = options.now ?? (() => Date.now());
    this.log = options.onLog ?? (() => {});
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  getMode(): 'idle' | 'cardkit' | 'fallback' {
    return this.mode;
  }

  getCardId(): string | null {
    return this.cardId;
  }

  getMessageId(): string | null {
    return this.fallbackMessageId ?? this.messageId;
  }

  /** Resolves once all currently queued CardKit / fallback work has settled. */
  whenIdle(): Promise<void> {
    return this.queue;
  }

  start(initialText?: string): Promise<string | null> {
    if (this.started) return Promise.resolve(this.getMessageId());
    this.started = true;
    const text = initialText ?? this.latestText;
    this.latestText = text;
    this.startPromise = this.enqueue(() => this.doStart(text));
    return this.startPromise.then(() => this.getMessageId());
  }

  pushDelta(fullText: string): void {
    if (this.finished) return;
    this.latestText = fullText;
    if (typeof fullText === 'string' && fullText.trim()) this.latestProgress = '';
    this.scheduleFlush();
  }

  /** Push a throttled realtime progress/status line (thinking / tool call / dispatch). */
  pushProgress(progress: string): void {
    if (this.finished) return;
    const raw = typeof progress === 'string' ? progress.trim() : '';
    this.latestProgress = raw ? formatFeishuProgressStatus(raw) : '';
    this.scheduleFlush();
  }

  private composeContent(text: string, progress: string): string {
    const textTrimmed = typeof text === 'string' ? text.trim() : '';
    // Real streaming body always wins in place; never keep a residual status line.
    if (textTrimmed && !isFeishuGreyStatusMarkdown(textTrimmed)) return text;
    const progressText = typeof progress === 'string' ? progress.trim() : '';
    if (progressText) return progressText;
    return text;
  }

  async finish(finalText?: string, finalOptions: FeishuCardStreamFinalOptions = {}): Promise<void> {
    if (this.finished) return;
    const text = finalText ?? this.latestText;
    this.latestText = text;
    this.finished = true;
    this.clearFlushTimer();
    await this.enqueue(async () => {
      try {
        if (this.startPromise) await this.startPromise;
        await this.doFinish(text, finalOptions);
      } catch (err) {
        this.log('feishu cardkit finish failed, falling back', err);
        this.mode = 'fallback';
        this.degraded = true;
        await this.patchOrSendFallback(text, this.mergeFinalOptions(finalOptions));
      }
    });
  }

  async abort(errorText: string): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.clearFlushTimer();
    const errorOptions: FeishuCardStreamFinalOptions = {
      ...this.baseCardOptions(),
      statusTag: '错误',
      template: 'red',
    };
    await this.enqueue(async () => {
      try {
        if (this.startPromise) await this.startPromise;
        if (this.mode === 'cardkit' && this.cardId) {
          const api = this.getApi();
          const settingsFn = api?.card.settings;
          const updateFn = api?.card.update;
          if (!settingsFn || !updateFn) throw new Error('CardKit update methods unavailable');
          const settingsRes = await settingsFn({
            path: { card_id: this.cardId },
            data: {
              settings: JSON.stringify({ config: { streaming_mode: false } }),
              sequence: this.nextSequence(),
            },
          });
          if (!isFeishuResponseOk(settingsRes)) {
            throw new Error(`card.settings failed: ${settingsRes?.msg ?? settingsRes?.code ?? 'unknown'}`);
          }
          const card = buildFeishuMarkdownCardV2(errorText, errorOptions);
          const updateRes = await updateFn({
            path: { card_id: this.cardId },
            data: {
              card: { type: 'card_json', data: JSON.stringify(card) },
              sequence: this.nextSequence(),
            },
          });
          if (!isFeishuResponseOk(updateRes)) {
            throw new Error(`card.update failed: ${updateRes?.msg ?? updateRes?.code ?? 'unknown'}`);
          }
          this.lastSentText = errorText;
          return;
        }
        await this.patchOrSendFallback(errorText, errorOptions);
      } catch (err) {
        this.log('feishu cardkit abort failed, falling back', err);
        this.mode = 'fallback';
        this.degraded = true;
        await this.patchOrSendFallback(errorText, errorOptions);
      }
    });
  }

  /* ---------- internals ---------- */

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private getApi(): ResolvedCardKitApi | null {
    const v1 = this.options.client?.cardkit?.v1;
    if (!v1) return null;
    return {
      card: {
        create: v1.card?.create,
        settings: v1.card?.settings,
        update: v1.card?.update,
      },
      cardElement: {
        content: v1.cardElement?.content,
      },
    };
  }

  private baseCardOptions(): FeishuCardStreamFinalOptions {
    return {
      title: this.options.title,
      subtitle: this.options.subtitle,
      template: this.options.template,
      statusTag: this.options.statusTag,
      transcript: this.options.transcript,
      buttons: this.options.buttons,
      traceSteps: this.options.traceSteps,
      steps: this.options.steps,
      toolCallCount: this.options.toolCallCount,
      durationMs: this.options.durationMs,
      footnote: this.options.footnote,
      widthMode: this.options.widthMode,
    };
  }

  private mergeFinalOptions(finalOptions: FeishuCardStreamFinalOptions): FeishuCardStreamFinalOptions {
    const base = this.baseCardOptions();
    return {
      title: finalOptions.title ?? base.title,
      subtitle: finalOptions.subtitle ?? base.subtitle,
      template: finalOptions.template ?? base.template,
      statusTag: finalOptions.statusTag ?? base.statusTag,
      transcript: finalOptions.transcript ?? base.transcript,
      buttons: finalOptions.buttons ?? base.buttons,
      traceSteps: finalOptions.traceSteps ?? base.traceSteps,
      steps: finalOptions.steps ?? base.steps,
      toolCallCount: finalOptions.toolCallCount ?? base.toolCallCount,
      durationMs: finalOptions.durationMs ?? base.durationMs,
      footnote: finalOptions.footnote ?? base.footnote,
      widthMode: finalOptions.widthMode ?? base.widthMode,
    };
  }

  private buildStreamingCard(initialText: string): Record<string, unknown> {
    const statusTag = this.options.statusTag ?? '处理中';
    const template = typeof this.options.template === 'string' ? this.options.template.trim() : '';
    const alertTemplate = ALERT_TEMPLATES.has(template.toLowerCase());
    const header =
      alertTemplate || isAlertStatusTag(statusTag)
        ? buildHeader({
            title: this.options.title,
            subtitle: this.options.subtitle,
            template: this.options.template,
            statusTag,
            header: true,
          })
        : null;
    const card: Record<string, unknown> = {
      schema: FEISHU_CARD_V2_SCHEMA,
      config: {
        update_multi: true,
        width_mode: resolveFeishuCardWidthMode(initialText, {
          widthMode: this.options.widthMode,
        }),
        ...STREAMING_CONFIG,
      },
      body: {
        direction: 'vertical',
        padding: FEISHU_CARD_V2_BODY_PADDING,
        elements: [
          {
            tag: 'markdown',
            element_id: this.elementId,
            content: prepareFeishuCardMarkdown(initialText) || ' ',
          },
        ],
      },
    };
    if (header) card.header = header;
    return card;
  }

  private async doStart(initialText: string): Promise<void> {
    const api = this.getApi();
    const createFn = api?.card.create;
    if (!createFn) {
      this.log('feishu cardkit unavailable, using fallback card');
      this.mode = 'fallback';
      this.degraded = true;
      await this.patchOrSendFallback(initialText, {
        ...this.baseCardOptions(),
        statusTag: this.options.statusTag ?? '处理中',
      });
      this.lastSentText = initialText;
      return;
    }
    try {
      const card = this.buildStreamingCard(initialText);
      const res = await createFn({
        data: { type: 'card_json', data: JSON.stringify(card) },
      });
      if (!isFeishuResponseOk(res)) {
        throw new Error(`card.create failed: ${res?.msg ?? res?.code ?? 'unknown'}`);
      }
      const cardId = readCardId(res);
      if (!cardId) throw new Error('card.create returned no card_id');

      this.mode = 'cardkit';
      this.cardId = cardId;
      const messageId = await this.options.sendCardById(cardId);
      if (messageId) this.messageId = messageId;
    } catch (err) {
      this.log('feishu cardkit start failed, falling back', err);
      this.mode = 'fallback';
      this.degraded = true;
      await this.patchOrSendFallback(initialText, {
        ...this.baseCardOptions(),
        statusTag: this.options.statusTag ?? '处理中',
      });
      this.lastSentText = initialText;
    }
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleFlush(): void {
    if (this.finished || !this.started || this.flushTimer) return;
    const elapsed = this.now() - this.lastSentAt;
    const delay = Math.max(0, this.throttleMs - elapsed);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.enqueue(() => this.flushLatest());
    }, delay);
    this.flushTimer.unref?.();
  }

  private async flushLatest(): Promise<void> {
    if (this.finished) return;
    if (this.startPromise) await this.startPromise;
    if (this.finished) return;
    const content = this.composeContent(this.latestText, this.latestProgress);
    if (content === this.lastSentText) return;
    await this.sendText(content, {
      ...this.baseCardOptions(),
      statusTag: this.options.statusTag ?? '处理中',
    });
    const nextContent = this.composeContent(this.latestText, this.latestProgress);
    if (!this.finished && nextContent !== this.lastSentText) {
      this.scheduleFlush();
    }
  }

  private async sendText(text: string, cardOptions: FeishuCardStreamFinalOptions): Promise<void> {
    this.lastSentAt = this.now();
    if (this.mode === 'fallback') {
      await this.patchOrSendFallback(text, cardOptions);
      this.lastSentText = text;
      return;
    }
    if (this.mode !== 'cardkit' || !this.cardId) {
      this.mode = 'fallback';
      this.degraded = true;
      await this.patchOrSendFallback(text, cardOptions);
      this.lastSentText = text;
      return;
    }

    const api = this.getApi();
    const contentFn = api?.cardElement.content;
    if (!contentFn) {
      this.log('feishu cardkit cardElement.content unavailable, falling back');
      this.mode = 'fallback';
      this.degraded = true;
      await this.patchOrSendFallback(text, cardOptions);
      this.lastSentText = text;
      return;
    }

    try {
      const res = await contentFn({
        path: { card_id: this.cardId, element_id: this.elementId },
        data: {
          content: prepareFeishuCardMarkdown(text),
          sequence: this.nextSequence(),
        },
      });
      if (!isFeishuResponseOk(res)) {
        throw new Error(`cardElement.content failed: ${res?.msg ?? res?.code ?? 'unknown'}`);
      }
      this.lastSentText = text;
    } catch (err) {
      this.log('feishu cardkit content update failed, falling back', err);
      this.mode = 'fallback';
      this.degraded = true;
      await this.patchOrSendFallback(text, cardOptions);
      this.lastSentText = text;
    }
  }

  private async doFinish(
    text: string,
    finalOptions: FeishuCardStreamFinalOptions,
  ): Promise<void> {
    const merged = this.mergeFinalOptions(finalOptions);
    if (this.mode !== 'cardkit' || !this.cardId) {
      this.mode = 'fallback';
      await this.patchOrSendFallback(text, merged);
      this.lastSentText = text;
      return;
    }

    const api = this.getApi();
    // 1. Flush any tail that was throttled away.
    if (text !== this.lastSentText) {
      const contentFn = api?.cardElement.content;
      if (!contentFn) throw new Error('cardElement.content unavailable');
      const contentRes = await contentFn({
        path: { card_id: this.cardId, element_id: this.elementId },
        data: {
          content: prepareFeishuCardMarkdown(text),
          sequence: this.nextSequence(),
        },
      });
      if (!isFeishuResponseOk(contentRes)) {
        throw new Error(
          `cardElement.content failed: ${contentRes?.msg ?? contentRes?.code ?? 'unknown'}`,
        );
      }
      this.lastSentText = text;
      this.lastSentAt = this.now();
    }

    // 2. Close streaming mode.
    const settingsFn = api?.card.settings;
    if (!settingsFn) throw new Error('card.settings unavailable');
    const settingsRes = await settingsFn({
      path: { card_id: this.cardId },
      data: {
        settings: JSON.stringify({ config: { streaming_mode: false } }),
        sequence: this.nextSequence(),
      },
    });
    if (!isFeishuResponseOk(settingsRes)) {
      throw new Error(`card.settings failed: ${settingsRes?.msg ?? settingsRes?.code ?? 'unknown'}`);
    }

    // 3. Write the final full Card JSON 2.0.
    const updateFn = api?.card.update;
    if (!updateFn) throw new Error('card.update unavailable');
    const finalCard = buildFeishuMarkdownCardV2(text, merged);
    const updateRes = await updateFn({
      path: { card_id: this.cardId },
      data: {
        card: { type: 'card_json', data: JSON.stringify(finalCard) },
        sequence: this.nextSequence(),
      },
    });
    if (!isFeishuResponseOk(updateRes)) {
      throw new Error(`card.update failed: ${updateRes?.msg ?? updateRes?.code ?? 'unknown'}`);
    }
    this.lastSentText = text;
  }

  private async patchOrSendFallback(
    text: string,
    cardOptions: FeishuCardStreamFinalOptions,
  ): Promise<void> {
    const card = buildFeishuMarkdownCardV2(text, {
      title: cardOptions.title,
      subtitle: cardOptions.subtitle,
      template: cardOptions.template,
      statusTag: cardOptions.statusTag,
      transcript: cardOptions.transcript,
      buttons: cardOptions.buttons,
      traceSteps: cardOptions.traceSteps,
      steps: cardOptions.steps,
      toolCallCount: cardOptions.toolCallCount,
      durationMs: cardOptions.durationMs,
      footnote: cardOptions.footnote,
      widthMode: cardOptions.widthMode,
    });
    const targetId = this.fallbackMessageId ?? this.messageId;
    if (targetId && typeof this.options.patchFallbackCard === 'function') {
      try {
        await this.options.patchFallbackCard(targetId, card);
        this.fallbackMessageId = targetId;
        this.messageId = targetId;
        return;
      } catch (err) {
        this.log('feishu fallback card patch failed, sending a new card', err);
      }
    }
    if (typeof this.options.sendFallbackCard !== 'function') return;
    try {
      const messageId = await this.options.sendFallbackCard(card);
      if (messageId) {
        this.fallbackMessageId = messageId;
        this.messageId = messageId;
      }
    } catch (err) {
      this.log('feishu fallback card send failed', err);
    }
  }
}
