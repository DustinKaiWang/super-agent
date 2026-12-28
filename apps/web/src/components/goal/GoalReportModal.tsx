import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { GoalDetail } from '@super-agent/protocol';
import { t, useLang } from '../../i18n/index.ts';
import {
  tokenizeInlineCode,
  tokenizeInlineMarkdown,
  type InlineToken,
  type ParsedTable,
} from '../../lib/markdown-links.ts';
import { InlineFileChip } from '../InlineFileChip.tsx';
import { platform } from '../../platform.ts';
import { IconCheck, IconClose, IconCopy, IconRefresh } from '../icons.tsx';
import {
  parseReportMarkdownBlocks,
  resolveReportAssetUrl,
  type ParsedMermaidFlow,
  type ParsedMermaidNode,
  type ReportBlock,
  type ReportHeadingBlock,
  type ReportImageBlock as ReportImageBlockData,
  type ReportListBlock,
} from './goal-report-parser.ts';
import {
  goalCriterionKindLabel,
  goalCriterionStatusLabel,
  goalCriterionStatusTone,
} from './goal-helpers.ts';
import {
  GoalCriterionCompareStrip,
  GoalImageLightbox,
  hasOpenGoalArtifactOverlay,
  isSafeGoalArtifactUrl,
  rewriteGoalMarkdownImages,
} from './GoalArtifactPreview.tsx';
import './goal-report-modal.css';

export interface GoalReportModalProps {
  open: boolean;
  goalId: string;
  goalTitle: string;
  markdown: string | null;
  loading?: boolean;
  error?: string | null;
  reportPath?: string | null;
  onRefresh?: () => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

function isSafeHttpHref(href: string): boolean {
  try {
    const parsed = new URL(href);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function ReportLink({ href, children }: { href: string; children: ReactNode }) {
  if (!isSafeHttpHref(href)) return <Fragment>{children}</Fragment>;

  const onClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!platform.isDesktop) return;
    event.preventDefault();
    void platform.openExternal(href);
  };

  return (
    <a
      className="grm-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onClick}
    >
      {children}
    </a>
  );
}

function renderInlineTokens(tokens: InlineToken[]): ReactNode[] {
  return tokens.map((token, index) => {
    switch (token.kind) {
      case 'text':
        return <Fragment key={index}>{token.text}</Fragment>;
      case 'code': {
        const codeTokens = tokenizeInlineCode(token.text);
        if (codeTokens.length === 1 && codeTokens[0].kind === 'file-link') {
          const file = codeTokens[0];
          return (
            <InlineFileChip
              key={index}
              className="grm-file-ref"
              text={file.text}
              path={file.path}
              lineRange={file.lineRange}
              inCode
            />
          );
        }
        return (
          <code className="grm-inline-code" key={index}>
            {codeTokens.map((ct, ci) =>
              ct.kind === 'link' ? (
                <ReportLink key={ci} href={ct.href}>
                  {ct.text}
                </ReportLink>
              ) : ct.kind === 'file-link' ? (
                <InlineFileChip
                  key={ci}
                  className="grm-file-ref"
                  text={ct.text}
                  path={ct.path}
                  lineRange={ct.lineRange}
                  inCode
                />
              ) : ct.kind === 'image' ? (
                <Fragment key={ci}>{ct.alt.trim() || ct.src}</Fragment>
              ) : (
                <Fragment key={ci}>{ct.text}</Fragment>
              ),
            )}
          </code>
        );
      }
      case 'bold':
        return (
          <strong key={index}>
            {token.children ? renderInlineTokens(token.children) : token.text}
          </strong>
        );
      case 'file-link':
        return (
          <InlineFileChip
            key={index}
            className="grm-file-ref"
            text={token.text}
            path={token.path}
            lineRange={token.lineRange}
          />
        );
      case 'link':
        return (
          <ReportLink key={index} href={token.href}>
            {token.text}
          </ReportLink>
        );
      case 'image':
        // Report bodies pre-split markdown images into `ReportInlineImage`
        // before tokenizing, so an image token can only appear inside an
        // already-quoted inline-code span. Degrade to the alt/label text rather
        // than dropping content or rendering an unvetted `<img>`.
        return (
          <Fragment key={index}>
            {token.alt.trim() || token.src}
          </Fragment>
        );
      default:
        return null;
    }
  });
}

function resolveGoalImageSrc(goalId: string, rawSrc: string): string | null {
  const src = rawSrc.trim();
  if (!src) return null;
  if (isSafeGoalArtifactUrl(src, goalId)) return src;
  return resolveReportAssetUrl(goalId, src);
}

function artifactPathFromUrl(src: string): string | undefined {
  if (!src.startsWith('/api/')) return src || undefined;
  try {
    const parsed = new URL(src, 'http://goal-artifact.local');
    return parsed.searchParams.get('path') || undefined;
  } catch {
    return undefined;
  }
}

function ReportInlineImage({
  goalId,
  alt,
  src,
}: {
  goalId: string;
  alt: string;
  src: string;
}) {
  useLang();
  const resolved = resolveGoalImageSrc(goalId, src);
  const [failed, setFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const label = alt.trim() || t('未命名图片');

  useEffect(() => {
    setFailed(false);
    setLightboxOpen(false);
  }, [resolved]);

  if (!resolved) {
    return (
      <span className="ga-inline-image-fallback" title={src}>
        {label}
      </span>
    );
  }

  if (failed) {
    return (
      <span className="ga-inline-image-fallback" title={src}>
        {label} · {t('图片加载失败')}
      </span>
    );
  }

  return (
    <>
      <button
        type="button"
        className="ga-inline-image-btn"
        title={t('点击放大')}
        aria-label={`${t('放大图片')}：${label}`}
        onClick={() => setLightboxOpen(true)}
      >
        <img
          className="ga-inline-image"
          src={resolved}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      </button>
      <GoalImageLightbox
        open={lightboxOpen}
        src={resolved}
        alt={alt}
        title={label}
        path={artifactPathFromUrl(src)}
        onClose={() => setLightboxOpen(false)}
      />
    </>
  );
}

interface InlineTextSegment {
  kind: 'text';
  text: string;
}

interface InlineImageSegment {
  kind: 'image';
  alt: string;
  src: string;
}

type InlineSegment = InlineTextSegment | InlineImageSegment;

const INLINE_CODE_SPAN_SPLIT_RE = /(`+[^`]*`+)/g;
const INLINE_IMAGE_RE =
  /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\s*\)/g;

function splitInlineImageSegments(line: string): InlineSegment[] {
  if (!line.includes('![')) return [{ kind: 'text', text: line }];
  const segments: InlineSegment[] = [];
  const codeParts = line.split(INLINE_CODE_SPAN_SPLIT_RE);
  codeParts.forEach((part, partIndex) => {
    if (!part) return;
    if (partIndex % 2 === 1 || !part.includes('![')) {
      segments.push({ kind: 'text', text: part });
      return;
    }
    const pattern = new RegExp(INLINE_IMAGE_RE.source, 'g');
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(part)) !== null) {
      const src = (match[2] ?? match[3] ?? '').trim();
      if (!src) continue;
      if (match.index > cursor) {
        segments.push({ kind: 'text', text: part.slice(cursor, match.index) });
      }
      segments.push({ kind: 'image', alt: match[1] ?? '', src });
      cursor = match.index + match[0].length;
    }
    if (cursor < part.length) {
      segments.push({ kind: 'text', text: part.slice(cursor) });
    }
  });
  return segments;
}

function renderInlineLine(
  line: string,
  goalId: string,
  keyPrefix: string,
): ReactNode[] {
  return splitInlineImageSegments(line).map((segment, index) => {
    if (segment.kind === 'image') {
      return (
        <ReportInlineImage
          key={`${keyPrefix}-img-${index}`}
          goalId={goalId}
          alt={segment.alt}
          src={segment.src}
        />
      );
    }
    return (
      <Fragment key={`${keyPrefix}-txt-${index}`}>
        {renderInlineTokens(tokenizeInlineMarkdown(segment.text))}
      </Fragment>
    );
  });
}

function renderInlineMarkdown(text: string, goalId: string): ReactNode[] {
  const lines = text.split('\n');
  const nodes: ReactNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) nodes.push(<br key={`br-${index}`} />);
    nodes.push(
      <Fragment key={`line-${index}`}>
        {renderInlineLine(line, goalId, `l${index}`)}
      </Fragment>,
    );
  });
  return nodes;
}

function renderTableCell(text: string, goalId: string): ReactNode[] {
  const parts = text.split(/<br\s*\/?>/i);
  const nodes: ReactNode[] = [];
  parts.forEach((part, index) => {
    if (index > 0) nodes.push(<br key={`br-${index}`} />);
    nodes.push(
      <Fragment key={`seg-${index}`}>
        {renderInlineMarkdown(part, goalId)}
      </Fragment>,
    );
  });
  return nodes;
}

function ReportHeading({
  block,
  goalId,
}: {
  block: ReportHeadingBlock;
  goalId: string;
}) {
  const content = renderInlineMarkdown(block.text, goalId);
  switch (block.level) {
    case 1:
      return <h1 className="grm-heading grm-h1">{content}</h1>;
    case 2:
      return <h2 className="grm-heading grm-h2">{content}</h2>;
    case 3:
      return <h3 className="grm-heading grm-h3">{content}</h3>;
    case 4:
      return <h4 className="grm-heading grm-h4">{content}</h4>;
    case 5:
      return <h5 className="grm-heading grm-h5">{content}</h5>;
    case 6:
      return <h6 className="grm-heading grm-h6">{content}</h6>;
  }
}

function ReportTable({
  table,
  goalId,
}: {
  table: ParsedTable;
  goalId: string;
}) {
  return (
    <div className="grm-table-wrap">
      <table className="grm-table">
        <thead>
          <tr>
            {table.header.map((cell, columnIndex) => (
              <th
                key={columnIndex}
                scope="col"
                style={{ textAlign: table.aligns[columnIndex] }}
              >
                {renderTableCell(cell, goalId)}
              </th>
            ))}
          </tr>
        </thead>
        {table.rows.length > 0 && (
          <tbody>
            {table.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, columnIndex) => (
                  <td
                    key={columnIndex}
                    style={{ textAlign: table.aligns[columnIndex] }}
                  >
                    {renderTableCell(cell, goalId)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

function ReportList({
  block,
  goalId,
}: {
  block: ReportListBlock;
  goalId: string;
}) {
  const items = block.items.map((item, index) => (
    <li className="grm-list-item" key={index}>
      {renderInlineMarkdown(item, goalId)}
    </li>
  ));
  return block.ordered ? (
    <ol className="grm-list grm-list-ordered">{items}</ol>
  ) : (
    <ul className="grm-list grm-list-unordered">{items}</ul>
  );
}

function ReportCodeBlock({ lang, code }: { lang: string; code: string }) {
  return (
    <div className="grm-code-wrap">
      <div className="grm-code-head">
        <span className="grm-code-lang">{lang || 'code'}</span>
      </div>
      <pre className="grm-code-block">
        <code>{code}</code>
      </pre>
    </div>
  );
}

const FLOW_NODE_W = 176;
const FLOW_NODE_H = 56;
const FLOW_H_GAP = 36;
const FLOW_V_GAP = 28;
const FLOW_PAD = 28;

interface FlowRect {
  x: number;
  y: number;
  node: ParsedMermaidNode;
}

interface FlowLayout {
  width: number;
  height: number;
  rects: Map<string, FlowRect>;
}

interface CurveGeometry {
  sx: number;
  sy: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  ex: number;
  ey: number;
}

interface FlowEdgePath {
  key: string;
  d: string;
  labelX: number;
  labelY: number;
  label?: string;
}

function computeFlowRanks(flow: ParsedMermaidFlow): Map<string, number> {
  const ids = new Set(flow.nodes.map((node) => node.id));
  const incoming = new Map<string, string[]>();
  for (const node of flow.nodes) incoming.set(node.id, []);
  for (const edge of flow.edges) {
    if (edge.from === edge.to || !ids.has(edge.from) || !ids.has(edge.to)) {
      continue;
    }
    incoming.get(edge.to)?.push(edge.from);
  }

  const ranks = new Map<string, number>();
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): number => {
    const known = ranks.get(id);
    if (known !== undefined) return known;
    if (state.get(id) === 1) return 0;
    state.set(id, 1);
    let rank = 0;
    for (const previous of incoming.get(id) ?? []) {
      if (state.get(previous) === 1) continue;
      rank = Math.max(rank, visit(previous) + 1);
    }
    state.set(id, 2);
    ranks.set(id, rank);
    return rank;
  };

  for (const node of flow.nodes) visit(node.id);
  return ranks;
}

function buildFlowLayout(flow: ParsedMermaidFlow): FlowLayout {
  const ranks = computeFlowRanks(flow);
  const columns = new Map<number, ParsedMermaidNode[]>();
  for (const node of flow.nodes) {
    const rank = ranks.get(node.id) ?? 0;
    const column = columns.get(rank);
    if (column) column.push(node);
    else columns.set(rank, [node]);
  }

  const orderedColumns = [...columns.entries()].sort((a, b) => a[0] - b[0]);
  const maxRank = orderedColumns.length
    ? orderedColumns[orderedColumns.length - 1][0]
    : 0;
  const maxRows = orderedColumns.reduce(
    (max, [, nodes]) => Math.max(max, nodes.length),
    1,
  );
  const isLR = flow.direction === 'LR';
  const contentWidth = isLR
    ? (maxRank + 1) * FLOW_NODE_W + maxRank * FLOW_H_GAP
    : maxRows * FLOW_NODE_W + (maxRows - 1) * FLOW_H_GAP;
  const contentHeight = isLR
    ? maxRows * FLOW_NODE_H + (maxRows - 1) * FLOW_V_GAP
    : (maxRank + 1) * FLOW_NODE_H + maxRank * FLOW_V_GAP;
  const width = FLOW_PAD * 2 + Math.max(FLOW_NODE_W, contentWidth);
  const height = FLOW_PAD * 2 + Math.max(FLOW_NODE_H, contentHeight);
  const rects = new Map<string, FlowRect>();

  for (const [rank, nodes] of orderedColumns) {
    if (isLR) {
      const columnHeight =
        nodes.length * FLOW_NODE_H + (nodes.length - 1) * FLOW_V_GAP;
      const startY = FLOW_PAD + (contentHeight - columnHeight) / 2;
      nodes.forEach((node, index) => {
        const x = FLOW_PAD + rank * (FLOW_NODE_W + FLOW_H_GAP);
        const y = startY + index * (FLOW_NODE_H + FLOW_V_GAP);
        rects.set(node.id, { x, y, node });
      });
    } else {
      const rowWidth =
        nodes.length * FLOW_NODE_W + (nodes.length - 1) * FLOW_H_GAP;
      const startX = FLOW_PAD + (contentWidth - rowWidth) / 2;
      nodes.forEach((node, index) => {
        const x = startX + index * (FLOW_NODE_W + FLOW_H_GAP);
        const y = FLOW_PAD + rank * (FLOW_NODE_H + FLOW_V_GAP);
        rects.set(node.id, { x, y, node });
      });
    }
  }

  return { width, height, rects };
}

function horizontalCurve(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
): CurveGeometry {
  const dx = ex - sx;
  return {
    sx,
    sy,
    c1x: sx + dx * 0.45,
    c1y: sy,
    c2x: ex - dx * 0.45,
    c2y: ey,
    ex,
    ey,
  };
}

function verticalCurve(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
): CurveGeometry {
  const dy = ey - sy;
  return {
    sx,
    sy,
    c1x: sx,
    c1y: sy + dy * 0.45,
    c2x: ex,
    c2y: ey - dy * 0.45,
    ex,
    ey,
  };
}

function selfLoopCurve(rect: FlowRect): CurveGeometry {
  const sx = rect.x + FLOW_NODE_W;
  const sy = rect.y + FLOW_NODE_H / 2;
  const bulge = 18;
  return {
    sx,
    sy,
    c1x: sx + bulge,
    c1y: sy - bulge,
    c2x: sx + bulge,
    c2y: sy + bulge,
    ex: sx,
    ey: sy,
  };
}

function lrEdgeGeometry(from: FlowRect, to: FlowRect): CurveGeometry {
  const fromMidY = from.y + FLOW_NODE_H / 2;
  const toMidY = to.y + FLOW_NODE_H / 2;
  if (to.x > from.x) {
    return horizontalCurve(
      from.x + FLOW_NODE_W,
      fromMidY,
      to.x,
      toMidY,
    );
  }
  if (to.x < from.x) {
    return horizontalCurve(
      from.x,
      fromMidY,
      to.x + FLOW_NODE_W,
      toMidY,
    );
  }
  if (to.y > from.y) {
    return verticalCurve(
      from.x + FLOW_NODE_W / 2,
      from.y + FLOW_NODE_H,
      to.x + FLOW_NODE_W / 2,
      to.y,
    );
  }
  if (to.y < from.y) {
    return verticalCurve(
      from.x + FLOW_NODE_W / 2,
      from.y,
      to.x + FLOW_NODE_W / 2,
      to.y + FLOW_NODE_H,
    );
  }
  return selfLoopCurve(from);
}

function tdEdgeGeometry(from: FlowRect, to: FlowRect): CurveGeometry {
  const fromMidX = from.x + FLOW_NODE_W / 2;
  const toMidX = to.x + FLOW_NODE_W / 2;
  if (to.y > from.y) {
    return verticalCurve(
      fromMidX,
      from.y + FLOW_NODE_H,
      toMidX,
      to.y,
    );
  }
  if (to.y < from.y) {
    return verticalCurve(
      fromMidX,
      from.y,
      toMidX,
      to.y + FLOW_NODE_H,
    );
  }
  if (to.x > from.x) {
    return horizontalCurve(
      from.x + FLOW_NODE_W,
      from.y + FLOW_NODE_H / 2,
      to.x,
      to.y + FLOW_NODE_H / 2,
    );
  }
  if (to.x < from.x) {
    return horizontalCurve(
      from.x,
      from.y + FLOW_NODE_H / 2,
      to.x + FLOW_NODE_W,
      to.y + FLOW_NODE_H / 2,
    );
  }
  return selfLoopCurve(from);
}

function buildFlowEdges(
  flow: ParsedMermaidFlow,
  layout: FlowLayout,
): FlowEdgePath[] {
  const isLR = flow.direction === 'LR';
  const edges: FlowEdgePath[] = [];
  flow.edges.forEach((edge, index) => {
    const from = layout.rects.get(edge.from);
    const to = layout.rects.get(edge.to);
    if (!from || !to) return;
    const curve = isLR
      ? lrEdgeGeometry(from, to)
      : tdEdgeGeometry(from, to);
    const d = `M ${curve.sx} ${curve.sy} C ${curve.c1x} ${curve.c1y}, ${curve.c2x} ${curve.c2y}, ${curve.ex} ${curve.ey}`;
    const labelX =
      (curve.sx + 3 * curve.c1x + 3 * curve.c2x + curve.ex) / 8;
    const labelY =
      (curve.sy + 3 * curve.c1y + 3 * curve.c2y + curve.ey) / 8;
    edges.push({
      key: `${edge.from}-${edge.to}-${index}`,
      d,
      labelX,
      labelY,
      label: edge.label,
    });
  });
  return edges;
}

function charWidthUnits(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  const wide =
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd);
  return wide ? 2 : 1;
}

function truncateFlowLabel(label: string, maxUnits = 24): string {
  const normalized = label.replace(/\s+/g, ' ').trim();
  let units = 0;
  let output = '';
  for (const ch of normalized) {
    const next = units + charWidthUnits(ch);
    if (next > maxUnits) return `${output.trimEnd()}…`;
    output += ch;
    units = next;
  }
  return output;
}

function ReportMermaid({ diagram }: { diagram: ParsedMermaidFlow }) {
  const rawId = useId();
  const markerId = `grm-arrow-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const markerUrl = `url(#${markerId})`;
  const layout = useMemo(() => buildFlowLayout(diagram), [diagram]);
  const edges = useMemo(
    () => buildFlowEdges(diagram, layout),
    [diagram, layout],
  );

  return (
    <div className="grm-mermaid">
      <div
        className="grm-flow-scroll"
        role="region"
        aria-label={t('任务流程图')}
        tabIndex={0}
      >
        <svg
          className="grm-flow-svg"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          role="img"
          aria-label={t('任务流程图')}
        >
          <defs>
            <marker
              id={markerId}
              viewBox="0 0 10 10"
              refX="8.6"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path className="grm-flow-arrow" d="M 0 1.2 L 9 5 L 0 8.8 Z" />
            </marker>
          </defs>

          <g className="grm-flow-edges">
            {edges.map((edge) => (
              <path
                key={edge.key}
                className="grm-flow-edge"
                d={edge.d}
                markerEnd={markerUrl}
              />
            ))}
          </g>

          <g className="grm-flow-edge-labels">
            {edges.map((edge) =>
              edge.label ? (
                <g className="grm-flow-edge-label-group" key={`label-${edge.key}`}>
                  <title>{edge.label}</title>
                  <text
                    className="grm-flow-edge-label"
                    x={edge.labelX}
                    y={edge.labelY}
                    textAnchor="middle"
                    dominantBaseline="central"
                  >
                    {truncateFlowLabel(edge.label, 28)}
                  </text>
                </g>
              ) : null,
            )}
          </g>

          <g className="grm-flow-nodes">
            {diagram.nodes.map((node) => {
              const rect = layout.rects.get(node.id);
              if (!rect) return null;
              return (
                <g
                  key={node.id}
                  className={`grm-flow-node grm-flow-status-${node.status}`}
                  transform={`translate(${rect.x} ${rect.y})`}
                >
                  <title>{node.label}</title>
                  <rect
                    className="grm-flow-node-card"
                    width={FLOW_NODE_W}
                    height={FLOW_NODE_H}
                    rx="10"
                    ry="10"
                  />
                  <circle
                    className="grm-flow-node-dot"
                    cx="18"
                    cy={FLOW_NODE_H / 2}
                    r="4.5"
                  />
                  <text
                    className="grm-flow-node-label"
                    x="30"
                    y={FLOW_NODE_H / 2}
                    dominantBaseline="central"
                  >
                    {truncateFlowLabel(node.label)}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
    </div>
  );
}

function ReportImageBlock({
  goalId,
  block,
  failed,
  onError,
}: {
  goalId: string;
  block: ReportImageBlockData;
  failed: boolean;
  onError: (src: string) => void;
}) {
  const resolved = resolveGoalImageSrc(goalId, block.src);
  const label = block.alt.trim() || t('未命名图片');
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    setLightboxOpen(false);
  }, [resolved]);

  if (!resolved) {
    return (
      <div className="grm-image-fallback" role="status">
        <div className="grm-image-fallback-title">{t('图片地址不可用')}</div>
        <div className="grm-image-fallback-meta" title={block.src}>
          {label}
        </div>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="grm-image-fallback" role="status">
        <div className="grm-image-fallback-title">{t('图片加载失败')}</div>
        <div className="grm-image-fallback-meta" title={block.src}>
          {label}
        </div>
      </div>
    );
  }

  return (
    <>
      <figure className="grm-image">
        <button
          type="button"
          className="ga-md-image-btn"
          title={t('点击放大')}
          aria-label={`${t('放大图片')}：${label}`}
          onClick={() => setLightboxOpen(true)}
        >
          <img
            key={resolved}
            className="grm-image-el"
            src={resolved}
            alt={block.alt}
            loading="lazy"
            decoding="async"
            onError={() => onError(block.src)}
          />
        </button>
        {block.alt.trim() && (
          <figcaption className="grm-image-caption" title={block.alt}>
            {block.alt}
          </figcaption>
        )}
      </figure>
      <GoalImageLightbox
        open={lightboxOpen}
        src={resolved}
        alt={block.alt}
        title={label}
        path={artifactPathFromUrl(resolved)}
        onClose={() => setLightboxOpen(false)}
      />
    </>
  );
}

function ReportBlockView({
  block,
  goalId,
  failedImages,
  onImageError,
}: {
  block: ReportBlock;
  goalId: string;
  failedImages: ReadonlySet<string>;
  onImageError: (src: string) => void;
}) {
  switch (block.type) {
    case 'heading':
      return <ReportHeading block={block} goalId={goalId} />;
    case 'paragraph':
      return (
        <p className="grm-paragraph">
          {renderInlineMarkdown(block.text, goalId)}
        </p>
      );
    case 'list':
      return <ReportList block={block} goalId={goalId} />;
    case 'blockquote':
      return (
        <blockquote className="grm-blockquote">
          {block.lines.map((line, index) => (
            <div className="grm-blockquote-line" key={index}>
              {renderInlineMarkdown(line, goalId)}
            </div>
          ))}
        </blockquote>
      );
    case 'table':
      return <ReportTable table={block.table} goalId={goalId} />;
    case 'code':
      return <ReportCodeBlock lang={block.lang} code={block.code} />;
    case 'mermaid':
      return block.diagram ? (
        <ReportMermaid diagram={block.diagram} />
      ) : (
        <div className="grm-mermaid-fallback">
          <div className="grm-mermaid-note">
            {t('流程图语法暂不支持，已按代码显示')}
          </div>
          <ReportCodeBlock lang="mermaid" code={block.code} />
        </div>
      );
    case 'image':
      return (
        <ReportImageBlock
          goalId={goalId}
          block={block}
          failed={failedImages.has(block.src)}
          onError={onImageError}
        />
      );
    case 'hr':
      return <hr className="grm-hr" />;
  }
}

function ReportState({
  kind,
  title,
  detail,
}: {
  kind: 'loading' | 'error' | 'empty';
  title: string;
  detail?: string;
}) {
  return (
    <div
      className={`grm-state grm-state-${kind}`}
      role={kind === 'error' ? 'alert' : 'status'}
    >
      {kind === 'loading' && <span className="grm-spinner" aria-hidden="true" />}
      <div className="grm-state-title">{title}</div>
      {detail && <div className="grm-state-detail">{detail}</div>}
    </div>
  );
}

export interface GoalMarkdownModalProps {
  open: boolean;
  goalId: string;
  /** Heading text; falls back to `fallbackTitle` when blank. */
  title: string;
  markdown: string | null;
  loading?: boolean;
  error?: string | null;
  /** Standalone file path shown next to the title (single line, ellipsized). */
  path?: string | null;
  fallbackTitle: string;
  viewGroupLabel: string;
  loadingLabel: string;
  errorTitle: string;
  emptyTitle: string;
  emptyDetail?: string;
  /** Optional content rendered above the report body (criteria, artifacts). */
  topSlot?: ReactNode;
  onRefresh?: () => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

/**
 * Shared read-only Markdown modal shell (Goal report / Goal plan): read +
 * source views, copy, refresh, Escape-to-close, max-height 84vh scroll body.
 */
export function GoalMarkdownModal({
  open,
  goalId,
  title,
  markdown,
  loading = false,
  error = null,
  path = null,
  fallbackTitle,
  viewGroupLabel,
  loadingLabel,
  errorTitle,
  emptyTitle,
  emptyDetail,
  topSlot,
  onRefresh,
  onClose,
  onToast,
}: GoalMarkdownModalProps) {
  useLang();
  const [view, setView] = useState<'read' | 'source'>('read');
  const [copied, setCopied] = useState(false);
  const [failedImages, setFailedImages] = useState<Set<string>>(
    () => new Set(),
  );
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const titleId = `grm-title-${safeId}`;

  const blocks = useMemo(
    () => (open && markdown ? parseReportMarkdownBlocks(markdown) : []),
    [open, markdown],
  );
  const hasMarkdown = Boolean(markdown && markdown.trim());
  const canCopy = hasMarkdown && !loading && !error;

  useEffect(() => {
    if (!open) return;
    setView('read');
    setCopied(false);
  }, [open, goalId]);

  useEffect(() => {
    setFailedImages(new Set());
  }, [open, goalId, markdown]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (hasOpenGoalArtifactOverlay()) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const displayTitle = title.trim() || fallbackTitle;

  const copyMarkdown = async () => {
    if (!markdown) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(markdown);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = markdown;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.pointerEvents = 'none';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(textarea);
        if (!ok) throw new Error('copy failed');
      }
      setCopied(true);
      onToast?.(t('已复制 Markdown'));
    } catch {
      onToast?.(t('复制失败，请切换到源码视图手动复制'));
    }
  };

  const handleImageError = (src: string) => {
    setFailedImages((current) => {
      if (current.has(src)) return current;
      const next = new Set(current);
      next.add(src);
      return next;
    });
  };

  const stopOverlayClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
  };

  return createPortal(
    <div className="grm-overlay" onClick={onClose}>
      <div
        className="grm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={loading || undefined}
        tabIndex={-1}
        onClick={stopOverlayClick}
      >
        <header className="grm-header">
          <div className="grm-head-left">
            <h2 className="grm-title" id={titleId} title={displayTitle}>
              {displayTitle}
            </h2>
            {path && (
              <span className="grm-path" title={path}>
                {path}
              </span>
            )}
          </div>

          <div className="grm-actions">
            <div
              className="grm-segmented"
              role="group"
              aria-label={viewGroupLabel}
            >
              <button
                type="button"
                className={`grm-seg-btn${view === 'read' ? ' is-active' : ''}`}
                aria-pressed={view === 'read'}
                onClick={() => setView('read')}
              >
                {t('阅读')}
              </button>
              <button
                type="button"
                className={`grm-seg-btn${view === 'source' ? ' is-active' : ''}`}
                aria-pressed={view === 'source'}
                onClick={() => setView('source')}
              >
                {t('源码')}
              </button>
            </div>

            <button
              type="button"
              className="grm-btn"
              disabled={!canCopy}
              title={copied ? t('已复制') : t('复制 Markdown')}
              onClick={() => void copyMarkdown()}
            >
              {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
              <span className="grm-btn-label">
                {copied ? t('已复制') : t('复制 Markdown')}
              </span>
            </button>

            <button
              type="button"
              className="grm-btn grm-icon-btn"
              disabled={loading || !onRefresh}
              title={t('刷新')}
              aria-label={t('刷新')}
              onClick={onRefresh}
            >
              <IconRefresh
                size={15}
                className={loading ? 'grm-spin' : undefined}
              />
            </button>

            <button
              type="button"
              className="grm-btn grm-icon-btn"
              title={t('关闭 (Esc)')}
              aria-label={t('关闭')}
              onClick={onClose}
            >
              <IconClose size={16} />
            </button>
          </div>
        </header>

        <div className="grm-body">
          {topSlot && <div className="ga-top-slot">{topSlot}</div>}
          {loading ? (
            <ReportState kind="loading" title={loadingLabel} />
          ) : error ? (
            <ReportState kind="error" title={errorTitle} detail={error} />
          ) : !hasMarkdown ? (
            <ReportState
              kind="empty"
              title={emptyTitle}
              detail={emptyDetail}
            />
          ) : view === 'source' ? (
            <pre
              className="grm-source"
              tabIndex={0}
              aria-label={t('Markdown 源码')}
            >
              <code>{markdown}</code>
            </pre>
          ) : blocks.length === 0 ? (
            <ReportState kind="empty" title={emptyTitle} />
          ) : (
            <article className="grm-prose">
              {blocks.map((block, index) => (
                <ReportBlockView
                  key={`${block.type}-${index}`}
                  block={block}
                  goalId={goalId}
                  failedImages={failedImages}
                  onImageError={handleImageError}
                />
              ))}
            </article>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Goal report modal: thin wrapper over `GoalMarkdownModal` with report copy. */
export function GoalReportModal({
  open,
  goalId,
  goalTitle,
  markdown,
  loading = false,
  error = null,
  reportPath = null,
  onRefresh,
  onClose,
  onToast,
}: GoalReportModalProps) {
  useLang();
  const [goalDetail, setGoalDetail] = useState<GoalDetail | null>(null);

  useEffect(() => {
    if (!open || !goalId) {
      setGoalDetail(null);
      return;
    }
    let cancelled = false;
    setGoalDetail(null);
    void (async () => {
      try {
        const response = await fetch(
          `/api/goals/${encodeURIComponent(goalId)}`,
        );
        if (!response.ok) return;
        const payload = (await response.json()) as { goal?: GoalDetail };
        if (!cancelled && payload.goal) setGoalDetail(payload.goal);
      } catch {
        // Detail fetch is best-effort; report still renders without criteria.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, goalId]);

  const rewrittenMarkdown = useMemo(
    () => (markdown ? rewriteGoalMarkdownImages(markdown, goalId) : markdown),
    [markdown, goalId],
  );

  const criteria = goalDetail?.criteria ?? [];
  const references = goalDetail?.references ?? [];
  const criteriaSlot =
    criteria.length > 0 ? (
      <section
        className="ga-criteria-section"
        aria-label={t('验收标准与多模态证据')}
      >
        <div className="ga-criteria-head">
          <h3 className="ga-section-title">{t('验收标准与多模态证据')}</h3>
          <span className="ga-criterion-kind">{criteria.length}</span>
        </div>
        <div className="ga-criteria-list">
          {criteria.map((criterion) => {
            const statusLabel = goalCriterionStatusLabel(criterion.status);
            const statusTone = goalCriterionStatusTone(criterion.status);
            const kindLabel = goalCriterionKindLabel(criterion.kind);
            return (
              <article className="ga-criterion-card" key={criterion.id}>
                <div className="ga-criterion-head">
                  <div className="ga-criterion-heading">
                    <h4
                      className="ga-criterion-title"
                      title={criterion.title}
                    >
                      {criterion.title}
                    </h4>
                    <div className="ga-criterion-meta">
                      <span
                        className={`ga-criterion-badge ga-tone-${statusTone}`}
                      >
                        {statusLabel}
                      </span>
                      <span className="ga-criterion-kind">{kindLabel}</span>
                    </div>
                  </div>
                </div>
                {criterion.summary?.trim() && (
                  <p className="ga-criterion-summary">{criterion.summary}</p>
                )}
                <GoalCriterionCompareStrip
                  goalId={goalId}
                  criterion={criterion}
                  references={references}
                />
              </article>
            );
          })}
        </div>
      </section>
    ) : null;

  return (
    <GoalMarkdownModal
      open={open}
      goalId={goalId}
      title={goalTitle}
      markdown={rewrittenMarkdown}
      loading={loading}
      error={error}
      path={reportPath}
      fallbackTitle={t('过程报告')}
      viewGroupLabel={t('报告视图')}
      loadingLabel={t('正在加载过程报告…')}
      errorTitle={t('报告加载失败')}
      emptyTitle={t('暂无过程报告')}
      emptyDetail={t('任务开始执行后，报告会随进展逐步更新在这里。')}
      topSlot={criteriaSlot}
      onRefresh={onRefresh}
      onClose={onClose}
      onToast={onToast}
    />
  );
}
