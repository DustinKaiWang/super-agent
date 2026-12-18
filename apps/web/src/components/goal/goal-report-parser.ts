import {
  isHorizontalRule,
  parseTableBlock,
  type ParsedTable,
} from '../../lib/markdown-links.ts';

export type MermaidFlowDirection = 'LR' | 'TD';

export type MermaidNodeStatus =
  | 'done'
  | 'running'
  | 'waiting_gate'
  | 'pending'
  | 'skipped'
  | 'end'
  | 'neutral';

export interface ParsedMermaidNode {
  id: string;
  label: string;
  status: MermaidNodeStatus;
}

export interface ParsedMermaidEdge {
  from: string;
  to: string;
  label?: string;
}

export interface ParsedMermaidFlow {
  direction: MermaidFlowDirection;
  nodes: ParsedMermaidNode[];
  edges: ParsedMermaidEdge[];
}

export interface ReportHeadingBlock {
  type: 'heading';
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
}

export interface ReportParagraphBlock {
  type: 'paragraph';
  text: string;
}

export interface ReportListBlock {
  type: 'list';
  ordered: boolean;
  items: string[];
}

export interface ReportBlockquoteBlock {
  type: 'blockquote';
  lines: string[];
}

export interface ReportTableBlock {
  type: 'table';
  table: ParsedTable;
}

export interface ReportCodeBlock {
  type: 'code';
  lang: string;
  code: string;
}

export interface ReportMermaidBlock {
  type: 'mermaid';
  code: string;
  diagram: ParsedMermaidFlow | null;
}

export interface ReportImageBlock {
  type: 'image';
  alt: string;
  src: string;
}

export interface ReportHrBlock {
  type: 'hr';
}

export type ReportBlock =
  | ReportHeadingBlock
  | ReportParagraphBlock
  | ReportListBlock
  | ReportBlockquoteBlock
  | ReportTableBlock
  | ReportCodeBlock
  | ReportMermaidBlock
  | ReportImageBlock
  | ReportHrBlock;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
const STANDALONE_IMAGE_RE =
  /^!\[([^\]]*)\]\(\s*(?:<([^>\s]+)>|([^)\s]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

interface ListItemMatch {
  indent: number;
  ordered: boolean;
  text: string;
}

function matchListItem(line: string): ListItemMatch | null {
  const match = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/.exec(line);
  if (!match) return null;
  return {
    indent: match[1].replace(/\t/g, '    ').length,
    ordered: /^\d/.test(match[2]),
    text: match[3].trim(),
  };
}

function parseHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  const text = (match[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
  return { level: match[1].length as 1 | 2 | 3 | 4 | 5 | 6, text };
}

function parseStandaloneImage(line: string): { alt: string; src: string } | null {
  const match = STANDALONE_IMAGE_RE.exec(line.trim());
  if (!match) return null;
  return { alt: match[1], src: match[2] ?? match[3] };
}

function isClosingFence(line: string, marker: string, minimumLength: number): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return Boolean(
    match && match[1][0] === marker && match[1].length >= minimumLength,
  );
}

function startsBlockAt(lines: string[], index: number): boolean {
  const line = lines[index] ?? '';
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (parseHeading(line)) return true;
  if (parseStandaloneImage(trimmed)) return true;
  if (isHorizontalRule(trimmed)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (matchListItem(line)) return true;
  if (line.includes('|') && parseTableBlock(lines, index)) return true;
  return false;
}

const MERMAID_STATUS_ALIASES: Record<string, MermaidNodeStatus> = {
  done: 'done',
  complete: 'done',
  completed: 'done',
  success: 'done',
  running: 'running',
  active: 'running',
  in_progress: 'running',
  executing: 'running',
  waiting_gate: 'waiting_gate',
  waiting: 'waiting_gate',
  gate: 'waiting_gate',
  approval: 'waiting_gate',
  waiting_approval: 'waiting_gate',
  pending: 'pending',
  queued: 'pending',
  todo: 'pending',
  skipped: 'skipped',
  skip: 'skipped',
  end: 'end',
  final: 'end',
  finished: 'end',
  terminal: 'end',
  neutral: 'neutral',
  default: 'neutral',
};

function normalizeStatusClassName(raw: string): MermaidNodeStatus | null {
  let key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (key.startsWith('status_')) key = key.slice('status_'.length);
  else if (key.startsWith('state_')) key = key.slice('state_'.length);
  return MERMAID_STATUS_ALIASES[key] ?? null;
}

function statusFromClassNames(raw: string | undefined): MermaidNodeStatus | null {
  if (!raw) return null;
  for (const token of raw.split(/[\s,]+/)) {
    const status = normalizeStatusClassName(token);
    if (status) return status;
  }
  return null;
}

interface ParsedNodeRef {
  id: string;
  label: string;
  hasShape: boolean;
  className?: string;
  next: number;
  malformed: boolean;
}

function parseNodeId(s: string, start: number): { id: string; next: number } | null {
  if (!/[A-Za-z0-9_]/.test(s[start] ?? '')) return null;
  let i = start + 1;
  while (i < s.length) {
    const ch = s[i];
    if (/[A-Za-z0-9_.]/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '-' && /[A-Za-z0-9_]/.test(s[i + 1] ?? '')) {
      i++;
      continue;
    }
    break;
  }
  return { id: s.slice(start, i), next: i };
}

function parseQuotedNodeLabel(
  s: string,
  quoteStart: number,
  closer: string,
): { label: string; next: number } | null {
  let i = quoteStart + 1;
  let label = '';
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      const escaped = s[i + 1];
      if (escaped === 'n') label += '\n';
      else if (escaped === 't') label += '\t';
      else label += escaped;
      i += 2;
      continue;
    }
    if (ch === '"') {
      if (s[i + 1] === closer) return { label, next: i + 2 };
      return null;
    }
    label += ch;
    i++;
  }
  return null;
}

function parseNodeRef(s: string, start: number): ParsedNodeRef | null {
  const idPart = parseNodeId(s, start);
  if (!idPart) return null;
  const { id } = idPart;
  let i = idPart.next;
  let label = id;
  let hasShape = false;

  if (s.startsWith('["', i)) {
    const parsed = parseQuotedNodeLabel(s, i + 1, ']');
    if (!parsed) return { id, label: id, hasShape: false, next: s.length, malformed: true };
    label = parsed.label;
    hasShape = true;
    i = parsed.next;
  } else if (s.startsWith('("', i)) {
    const parsed = parseQuotedNodeLabel(s, i + 1, ')');
    if (!parsed) return { id, label: id, hasShape: false, next: s.length, malformed: true };
    label = parsed.label;
    hasShape = true;
    i = parsed.next;
  } else if (s[i] === '[') {
    const close = s.indexOf(']', i + 1);
    if (close === -1) return { id, label: id, hasShape: false, next: s.length, malformed: true };
    label = s.slice(i + 1, close).trim();
    hasShape = true;
    i = close + 1;
  }

  let className: string | undefined;
  if (s.startsWith(':::', i)) {
    let j = i + 3;
    while (j < s.length && /[A-Za-z0-9_-]/.test(s[j])) j++;
    if (j > i + 3) {
      className = s.slice(i + 3, j);
      i = j;
    }
  }

  return { id, label, hasShape, className, next: i, malformed: false };
}

interface ParsedConnector {
  label?: string;
  next: number;
}

function parseConnector(s: string, start: number): ParsedConnector | null {
  let matched = '';
  for (const candidate of ['-.->', '==>', '-->', '---']) {
    if (s.startsWith(candidate, start)) {
      matched = candidate;
      break;
    }
  }
  if (!matched) return null;

  let i = start + matched.length;
  while (i < s.length && /\s/.test(s[i])) i++;

  let label: string | undefined;
  if (s[i] === '|') {
    const close = s.indexOf('|', i + 1);
    if (close !== -1) {
      let raw = s.slice(i + 1, close).trim();
      if (
        (raw.startsWith('"') && raw.endsWith('"')) ||
        (raw.startsWith("'") && raw.endsWith("'"))
      ) {
        raw = raw.slice(1, -1);
      }
      if (raw) label = raw;
      i = close + 1;
    }
  }

  return { label, next: i };
}

function splitMermaidStatements(line: string): string[] {
  const statements: string[] = [];
  let current = '';
  let quote: string | null = null;
  let bracketDepth = 0;
  let inPipe = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < line.length) {
        current += line[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' && bracketDepth === 0) {
      inPipe = !inPipe;
      current += ch;
      continue;
    }
    if (!inPipe) {
      if (ch === '[' || ch === '(') bracketDepth++;
      else if ((ch === ']' || ch === ')') && bracketDepth > 0) bracketDepth--;
      else if (ch === ';' && bracketDepth === 0) {
        statements.push(current);
        current = '';
        continue;
      }
    }
    current += ch;
  }
  statements.push(current);
  return statements.map((statement) => statement.trim()).filter(Boolean);
}

interface ParsedMermaidStatement {
  definitions: Array<{ id: string; label: string; className?: string }>;
  implicitIds: string[];
  edges: ParsedMermaidEdge[];
}

function parseMermaidStatement(statement: string): ParsedMermaidStatement {
  const definitions: ParsedMermaidStatement['definitions'] = [];
  const implicitIds: string[] = [];
  const edges: ParsedMermaidEdge[] = [];

  let pos = 0;
  let chainHead: string | null = null;
  let activeSource: string | null = null;
  let hasConnector = false;
  let pendingEdgeLabel: string | undefined;

  while (pos < statement.length) {
    while (pos < statement.length && /\s/.test(statement[pos])) pos++;
    if (pos >= statement.length) break;

    const connector = parseConnector(statement, pos);
    if (connector) {
      if (activeSource === null && chainHead !== null) activeSource = chainHead;
      hasConnector = activeSource !== null;
      pendingEdgeLabel = connector.label;
      pos = connector.next;
      continue;
    }

    const ref = parseNodeRef(statement, pos);
    if (ref) {
      if (ref.malformed) break;
      if (ref.hasShape || ref.className) {
        definitions.push({ id: ref.id, label: ref.label, className: ref.className });
      }
      if (hasConnector && activeSource !== null) {
        implicitIds.push(activeSource, ref.id);
        const edge: ParsedMermaidEdge = { from: activeSource, to: ref.id };
        if (pendingEdgeLabel) edge.label = pendingEdgeLabel;
        edges.push(edge);
        activeSource = ref.id;
        hasConnector = false;
        pendingEdgeLabel = undefined;
      } else {
        chainHead = ref.id;
        activeSource = null;
        hasConnector = false;
        pendingEdgeLabel = undefined;
      }
      pos = ref.next;
      continue;
    }

    pos++;
  }

  return { definitions, implicitIds, edges };
}

export function parseMermaidFlowchart(code: string): ParsedMermaidFlow | null {
  const lines = code.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (trimmed && !trimmed.startsWith('%%')) break;
    index++;
  }
  if (index >= lines.length) return null;

  const header = /^(?:flowchart|graph)\s+(LR|TD)\b/i.exec(lines[index].trim());
  if (!header) return null;
  const direction = header[1].toUpperCase() as MermaidFlowDirection;
  index++;

  const nodes = new Map<string, ParsedMermaidNode>();
  const edges: ParsedMermaidEdge[] = [];
  const classAssignments = new Map<string, MermaidNodeStatus>();

  for (; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line || line.startsWith('%%')) continue;
    if (/^(?:classDef|style|linkStyle|click|accTitle|accDescr|direction)\b/.test(line)) continue;
    if (line === 'end' || /^subgraph\b/.test(line)) continue;

    if (/^class\s+/.test(line)) {
      const rest = line.replace(/^class\s+/, '').trim();
      const parts = rest.split(/\s+/);
      if (parts.length >= 2) {
        const classNames = parts[parts.length - 1];
        const status = statusFromClassNames(classNames);
        if (status) {
          const ids = parts.slice(0, -1).join(' ').split(/[\s,]+/).filter(Boolean);
          for (const id of ids) classAssignments.set(id, status);
        }
      }
      continue;
    }

    for (const statement of splitMermaidStatements(line)) {
      const parsed = parseMermaidStatement(statement);
      for (const definition of parsed.definitions) {
        const existing = nodes.get(definition.id);
        const status =
          classAssignments.get(definition.id) ??
          statusFromClassNames(definition.className) ??
          existing?.status ??
          'neutral';
        nodes.set(definition.id, {
          id: definition.id,
          label: definition.label,
          status,
        });
      }
      for (const id of parsed.implicitIds) {
        if (nodes.has(id)) continue;
        nodes.set(id, {
          id,
          label: id,
          status: classAssignments.get(id) ?? 'neutral',
        });
      }
      edges.push(...parsed.edges);
    }
  }

  for (const [id, status] of classAssignments) {
    const node = nodes.get(id);
    if (node) node.status = status;
  }

  if (nodes.size === 0) return null;
  return { direction, nodes: [...nodes.values()], edges };
}

export function parseReportMarkdownBlocks(markdown: string): ReportBlock[] {
  if (!markdown || !markdown.trim()) return [];
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReportBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) {
      index++;
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const fenceLength = fenceMatch[1].length;
      const lang = (fenceMatch[2].trim().split(/\s+/)[0] ?? '').toLowerCase();
      const codeLines: string[] = [];
      index++;
      while (index < lines.length) {
        if (isClosingFence(lines[index], marker, fenceLength)) {
          index++;
          break;
        }
        codeLines.push(lines[index]);
        index++;
      }
      const code = codeLines.join('\n');
      if (lang === 'mermaid') {
        blocks.push({ type: 'mermaid', code, diagram: parseMermaidFlowchart(code) });
      } else {
        blocks.push({ type: 'code', lang, code });
      }
      continue;
    }

    const heading = parseHeading(line);
    if (heading) {
      blocks.push({ type: 'heading', level: heading.level, text: heading.text });
      index++;
      continue;
    }

    const image = parseStandaloneImage(trimmed);
    if (image) {
      blocks.push({ type: 'image', alt: image.alt, src: image.src });
      index++;
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      blocks.push({ type: 'hr' });
      index++;
      continue;
    }

    if (line.includes('|')) {
      const parsedTable = parseTableBlock(lines, index);
      if (parsedTable) {
        blocks.push({ type: 'table', table: parsedTable.table });
        index = parsedTable.next;
        continue;
      }
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const quoteMatch = BLOCKQUOTE_RE.exec(lines[index]);
        if (!quoteMatch) break;
        quoteLines.push(quoteMatch[1]);
        index++;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    const firstItem = matchListItem(line);
    if (firstItem) {
      const ordered = firstItem.ordered;
      const baseIndent = firstItem.indent;
      const items: string[] = [];

      while (index < lines.length) {
        const current = lines[index];
        const currentTrimmed = current.trim();
        if (!currentTrimmed) {
          let lookahead = index + 1;
          while (lookahead < lines.length && !lines[lookahead].trim()) lookahead++;
          const nextItem = lookahead < lines.length ? matchListItem(lines[lookahead]) : null;
          if (
            nextItem &&
            nextItem.indent === baseIndent &&
            nextItem.ordered === ordered
          ) {
            index = lookahead;
            continue;
          }
          break;
        }

        const item = matchListItem(current);
        if (item) {
          if (item.indent > baseIndent) {
            if (items.length > 0) items[items.length - 1] += `\n${currentTrimmed}`;
            index++;
            continue;
          }
          if (item.indent < baseIndent || item.ordered !== ordered) break;
          items.push(item.text);
          index++;
          continue;
        }

        if (
          /^\s+/.test(current) &&
          items.length > 0 &&
          !startsBlockAt(lines, index)
        ) {
          items[items.length - 1] += `\n${currentTrimmed}`;
          index++;
          continue;
        }
        break;
      }

      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    const paragraphLines: string[] = [trimmed];
    index++;
    while (index < lines.length) {
      if (startsBlockAt(lines, index)) break;
      paragraphLines.push(lines[index].trim());
      index++;
    }
    blocks.push({ type: 'paragraph', text: paragraphLines.join('\n') });
  }

  return blocks;
}

function isStandardHttpUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function resolveReportAssetUrl(goalId: string, rawSrc: string): string | null {
  if (!goalId) return null;
  const src = rawSrc.trim();
  if (!src || CONTROL_CHAR_RE.test(src)) return null;

  if (/^https?:\/\//i.test(src)) {
    return isStandardHttpUrl(src) ? src : null;
  }

  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(src)) return null;
  if (src.startsWith('//')) return null;

  let probe = src;
  for (let pass = 0; pass < 3; pass++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(probe);
    } catch {
      return null;
    }
    if (decoded.includes('..') || decoded.includes('\\') || CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    if (decoded === probe) break;
    probe = decoded;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(src);
  } catch {
    return null;
  }
  if (
    decoded.includes('\\') ||
    decoded.includes('?') ||
    decoded.includes('#') ||
    CONTROL_CHAR_RE.test(decoded)
  ) {
    return null;
  }

  let relativePath = decoded;
  while (relativePath.startsWith('./')) relativePath = relativePath.slice(2);
  if (!relativePath || relativePath.startsWith('/')) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(relativePath)) return null;

  const segments: string[] = [];
  for (const segment of relativePath.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..' || segment.includes(':') || CONTROL_CHAR_RE.test(segment)) {
      return null;
    }
    segments.push(segment);
  }

  if (segments.length < 2 || segments[0] !== 'assets') return null;
  const normalizedRelPath = segments.join('/');
  return `/api/goals/${encodeURIComponent(goalId)}/report/asset?path=${encodeURIComponent(normalizedRelPath)}`;
}
