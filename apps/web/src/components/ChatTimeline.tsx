import {
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  CommanderHandoverTimelineMeta,
  DividerKind,
  ImageAttachment,
  SessionEvent,
  SessionStatus,
} from '@super-agent/protocol';
import { formatFileBytes, type FileAttachment } from '../api.ts';
import { BrandLogo } from './BrandLogo.tsx';
import { ImageLightbox } from './ImageLightbox.tsx';
import { t, useLang } from '../i18n/index.ts';
import type { ImagePreviewItem } from '../lib/image-preview.ts';
import {
  IconArrowRight,
  IconListTree,
  IconPaperclip,
  IconRefresh,
  IconShield,
  IconSparkles,
} from './icons.tsx';
import {
  findInlineImages,
  isHorizontalRule,
  parseTableBlock,
  resolveChatImageSrc,
  splitTextWithLinks,
  tokenizeInlineMarkdown,
  type InlineToken,
  type ParsedTable,
} from '../lib/markdown-links.ts';
import { formatDuration } from '../lib/duration.ts';
import { formatToolStepInput } from '../lib/tool-input-summary.ts';
import { platform } from '../platform.ts';

interface ToolStep {
  id: string;
  callId: string;
  tool: string;
  input: string;
  output?: string;
  isError?: boolean;
}

type TimelineItem =
  | {
      kind: 'user';
      id: string;
      text: string;
      attachments: ImageAttachment[];
      files: FileAttachment[];
      isSystemDispatch: boolean;
    }
  | { kind: 'assistant'; id: string; text: string; interrupted?: boolean }
  | { kind: 'tools'; id: string; steps: ToolStep[] }
  | { kind: 'merged'; id: string; text: string }
  | {
      kind: 'compacted';
      id: string;
      trigger: 'manual' | 'auto';
      preTokens: number | null;
      postTokens: number | null;
      summary: string;
    }
  | {
      kind: 'divider';
      id: string;
      dividerKind: DividerKind;
      text: string;
      handover?: CommanderHandoverTimelineMeta;
    }
  | { kind: 'error'; id: string; code: string; message: string };

/** Parse persisted handover meta defensively (top-level field or payload copy). */
function parseHandoverMeta(raw: unknown): CommanderHandoverTimelineMeta | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const fromHarnessId = typeof r.fromHarnessId === 'string' ? r.fromHarnessId : '';
  const toHarnessId = typeof r.toHarnessId === 'string' ? r.toHarnessId : '';
  if (!fromHarnessId && !toHarnessId) return undefined;
  const rawElapsed =
    typeof r.elapsedMs === 'number' && Number.isFinite(r.elapsedMs)
      ? r.elapsedMs
      : typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)
        ? r.durationMs
        : 0;
  const usedFallback = r.usedFallback === true || r.degraded === true;
  return {
    kind: 'commander_handover',
    fromHarnessId,
    toHarnessId,
    fromHarnessName: typeof r.fromHarnessName === 'string' ? r.fromHarnessName : '',
    toHarnessName: typeof r.toHarnessName === 'string' ? r.toHarnessName : '',
    reason: r.reason === 'failover' ? 'failover' : 'manual_switch',
    briefMarkdown: typeof r.briefMarkdown === 'string' ? r.briefMarkdown : '',
    degraded: r.degraded === true || usedFallback,
    usedFallback,
    elapsedMs: Math.max(0, Math.trunc(rawElapsed)),
    createdAt:
      typeof r.createdAt === 'string' && r.createdAt ? r.createdAt : new Date().toISOString(),
  };
}

/** Compact elapsed duration for the handover divider (`820ms`, `3s`, `1m 12s`). */
function formatHandoverElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return formatDuration(ms / 1000);
}

/** Initial number of timeline items rendered; older history loads on demand. */
const INITIAL_VISIBLE_ITEMS = 40;
/** How many more items each "load earlier" click reveals. */
const LOAD_MORE_STEP = 40;

function formatTokens(n: number): string {
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 10 ? k.toFixed(0) : k.toFixed(1)}k tokens`;
  }
  return `${n} tokens`;
}

/** Server-side event timestamp in ms; null when unparsable. */
function eventTimestampMs(ev: SessionEvent): number | null {
  const ts = Date.parse(String(ev.createdAt ?? ''));
  return Number.isFinite(ts) ? ts : null;
}

function groupEvents(events: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];

  for (const ev of events) {
    if (ev.type === 'user_msg' || ev.type === 'commander_dispatch') {
      const rawAtts = Array.isArray(ev.payload.attachments) ? (ev.payload.attachments as ImageAttachment[]) : [];
      // Generic file attachments arrive under `ev.payload.files` (contract still
      // landing in the shared protocol union); fall back to the top-level field.
      const rawFiles =
        (ev.payload as { files?: unknown }).files ?? (ev as { files?: unknown }).files;
      const files = Array.isArray(rawFiles)
        ? (rawFiles as FileAttachment[]).filter((f) => f && typeof f.name === 'string')
        : [];
      items.push({
        kind: 'user',
        id: ev.id,
        text: String(ev.payload.text ?? ''),
        attachments: rawAtts.filter((a) => a && typeof a.url === 'string'),
        files,
        isSystemDispatch: ev.type === 'commander_dispatch',
      });
      continue;
    }

    if (ev.type === 'assistant_msg') {
      const text = String(ev.payload.text ?? '').trim();
      if (text) {
        const interrupted =
          ev.interrupted === true ||
          (ev.payload as { interrupted?: unknown }).interrupted === true;
        items.push({
          kind: 'assistant',
          id: ev.id,
          text,
          ...(interrupted ? { interrupted: true } : {}),
        });
      }
      continue;
    }

    if (ev.type === 'tool_call') {
      const step: ToolStep = {
        id: ev.id,
        callId: String(ev.payload.callId ?? ev.id),
        tool: String(ev.payload.tool ?? 'Command'),
        input: String(ev.payload.input ?? ''),
      };
      const prev = items[items.length - 1];
      if (prev && prev.kind === 'tools') {
        prev.steps.push(step);
      } else {
        items.push({ kind: 'tools', id: ev.id, steps: [step] });
      }
      continue;
    }

    if (ev.type === 'tool_result') {
      const callId = String(ev.payload.callId ?? '');
      const output = String(ev.payload.output ?? '');
      const isError = Boolean(ev.payload.isError);
      // Attach result to matching step in the latest tool group
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.kind === 'tools') {
          const match = it.steps.find((s) => s.callId === callId) ?? it.steps[it.steps.length - 1];
          if (match) {
            match.output = output;
            match.isError = isError;
          }
          break;
        }
      }
      continue;
    }

    if (ev.type === 'merged') {
      items.push({
        kind: 'merged',
        id: ev.id,
        text: t('已合并 {src} → {dst} ({sha})', {
          src: String(ev.payload.sourceBranch ?? ''),
          dst: String(ev.payload.targetBranch ?? ''),
          sha: String(ev.payload.commitSha ?? ''),
        }),
      });
      continue;
    }

    if (ev.type === 'compacted') {
      const pre = typeof ev.payload.preTokens === 'number' ? ev.payload.preTokens : null;
      const post = typeof ev.payload.postTokens === 'number' ? ev.payload.postTokens : null;
      items.push({
        kind: 'compacted',
        id: ev.id,
        trigger: ev.payload.trigger === 'auto' ? 'auto' : 'manual',
        preTokens: pre,
        postTokens: post,
        summary: typeof ev.payload.summary === 'string' ? ev.payload.summary : '',
      });
      continue;
    }

    // Context-boundary dividers (new conversation / engine switch / Commander handover).
    if ((ev.type as string) === 'divider') {
      const payload = (ev.payload ?? {}) as Record<string, unknown>;
      const payloadMeta =
        payload.commanderHandover && typeof payload.commanderHandover === 'object'
          ? payload.commanderHandover
          : payload.kind === 'commander_handover'
            ? payload
            : undefined;
      const handover = parseHandoverMeta(ev.commanderHandover ?? payloadMeta);
      const dividerKind: DividerKind =
        ev.dividerKind === 'commander_handover' || handover
          ? 'commander_handover'
          : ev.dividerKind === 'engine_switched'
            ? 'engine_switched'
            : 'new_conversation';
      const defaultText =
        dividerKind === 'commander_handover'
          ? handover
            ? handover.reason === 'failover'
              ? t('主引擎异常，已自动交接至 {engine}', {
                  engine: handover.toHarnessName || handover.toHarnessId || '-',
                })
              : t('已交接至 {engine}', {
                  engine: handover.toHarnessName || handover.toHarnessId || '-',
                })
            : t('已交接至备选引擎')
          : dividerKind === 'engine_switched'
            ? t('已切换 Commander 引擎 · 对话记忆重新开始')
            : t('新对话 · 上下文已重置，重新开始');
      const rawText = ev.dividerText || String(payload.text ?? '');
      items.push({
        kind: 'divider',
        id: ev.id,
        dividerKind,
        text: dividerKind === 'commander_handover' && handover ? defaultText : rawText ? t(rawText) : defaultText,
        ...(dividerKind === 'commander_handover' && handover ? { handover } : {}),
      });
      continue;
    }

    if (ev.type === 'error') {
      items.push({
        kind: 'error',
        id: ev.id,
        code: String(ev.payload.code ?? 'ERROR'),
        message: String(ev.payload.message ?? ''),
      });
    }
  }

  return items;
}

type QuickPromptIcon = typeof IconArrowRight;

/** Minimal left-aligned quick prompts shown on the centered empty state. */
const QUICK_PROMPTS: Array<{ label: string; description: string; prompt: string; icon: QuickPromptIcon }> = [
  {
    label: '梳理项目结构',
    description: '识别核心模块与边界',
    prompt: '帮我梳理当前项目的目录结构与核心模块，输出一份简明概览。',
    icon: IconListTree,
  },
  {
    label: '审查未提交改动',
    description: '总结意图与潜在风险',
    prompt: '审查工作区当前的未提交改动，总结改动意图与潜在风险。',
    icon: IconShield,
  },
  {
    label: '拆解为任务',
    description: '梳理并行 Operator 方案',
    prompt: '我想实现一个新功能，请帮我把它拆解成可并行执行的 Operator 任务。',
    icon: IconSparkles,
  },
  {
    label: '继续上次任务',
    description: '恢复最近的工作上下文',
    prompt: '继续我上次未完成的任务，先简要回顾当前上下文。',
    icon: IconRefresh,
  },
];

/**
 * Plain left click (no modifiers) on a chat link inside the desktop shell opens
 * the URL in the OS default browser instead of navigating the Electron window.
 * In a normal web browser the native `target="_blank"` anchor behaviour is kept.
 */
function handleExternalLinkClick(href: string): React.MouseEventHandler<HTMLAnchorElement> {
  return (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (!platform.isDesktop) return; // plain browser: let the anchor open a new tab
    e.preventDefault();
    void platform.openExternal(href);
  };
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a className="inline-link" href={href} target="_blank" rel="noopener noreferrer" onClick={handleExternalLinkClick(href)}>
      {children}
    </a>
  );
}

export function renderTextWithLinks(text: string): ReactNode[] {
  return splitTextWithLinks(text).map((tok, idx) =>
    tok.kind === 'link' ? (
      <ExternalLink key={idx} href={tok.href}>
        {tok.text}
      </ExternalLink>
    ) : tok.kind === 'image' ? (
      // splitTextWithLinks never emits image tokens; keep the label if one ever appears.
      <Fragment key={idx}>{tok.alt || tok.src}</Fragment>
    ) : (
      <Fragment key={idx}>{tok.text}</Fragment>
    ),
  );
}

/**
 * Runtime needed to render inline markdown images (`![alt](src)`) inside the
 * timeline: the current project scope for local-path proxying, plus the shared
 * lightbox opener. Provided once by `ChatTimeline`, consumed by `MarkdownProse`.
 */
interface ChatImageRuntime {
  projectId?: string | null;
  openLightbox?: (images: ImagePreviewItem[], index: number) => void;
}

const ChatImageRuntimeContext = createContext<ChatImageRuntime>({});

/** Render context threaded through inline token renderers. */
interface InlineRenderContext extends ChatImageRuntime {
  /** Every resolvable image of the current message, for multi-image paging. */
  gallery: ImagePreviewItem[];
}

const EMPTY_INLINE_CONTEXT: InlineRenderContext = { gallery: [] };

/** Caption label for an inline image: alt text, else the trailing file name. */
function inlineImageLabel(alt: string, src: string): string {
  const trimmed = alt.trim();
  if (trimmed) return trimmed;
  const pathPart = src.split(/[?#]/)[0];
  const segment = pathPart.split(/[\\/]/).filter(Boolean).pop();
  return segment || src;
}

/**
 * Compact inline preview card for a markdown image. Clicking opens the shared
 * full-screen `ImageLightbox` (paging across every previewable image of the
 * message); a failed load degrades to a quiet chip instead of a broken icon.
 */
function MarkdownImageCard({
  alt,
  src,
  resolved,
  ctx,
}: {
  alt: string;
  src: string;
  resolved: string;
  ctx: InlineRenderContext;
}) {
  useLang();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [resolved]);

  const label = inlineImageLabel(alt, src);
  const openLightbox = ctx.openLightbox;
  const index = ctx.gallery.findIndex((item) => item.src === resolved);
  const canOpen = Boolean(openLightbox) && index >= 0;
  const open = () => {
    if (canOpen && openLightbox) openLightbox(ctx.gallery, index);
  };

  if (failed) {
    const body = (
      <>
        <span className="md-image-fallback-name">{label}</span>
        <span className="md-image-fallback-hint">{t('图片加载失败')}</span>
      </>
    );
    return canOpen ? (
      <button type="button" className="md-image-fallback is-clickable" title={src} onClick={open}>
        {body}
      </button>
    ) : (
      <span className="md-image-fallback" title={src}>
        {body}
      </span>
    );
  }

  return (
    <button
      type="button"
      className="md-image-card"
      title={src}
      aria-label={`${t('放大图片')}：${label}`}
      onClick={open}
    >
      <img
        className="md-image-thumb"
        src={resolved}
        alt={alt}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
      />
      <span className="md-image-caption">
        <span className="md-image-caption-name">{label}</span>
        {canOpen && <span className="md-image-caption-zoom">{t('点击放大')}</span>}
      </span>
    </button>
  );
}

/** Resolve an image token against the current project scope. */
function renderInlineImage(
  tok: { alt: string; src: string },
  ctx: InlineRenderContext,
  key: number,
): ReactNode {
  const resolved = resolveChatImageSrc(tok.src, ctx.projectId ?? undefined);
  if (!resolved) {
    // Unsafe / unsupported target: keep the label visible as plain text.
    return (
      <span className="md-image-fallback" key={key} title={tok.src}>
        <span className="md-image-fallback-name">{inlineImageLabel(tok.alt, tok.src)}</span>
      </span>
    );
  }
  return <MarkdownImageCard key={key} alt={tok.alt} src={tok.src} resolved={resolved} ctx={ctx} />;
}

/**
 * Compact clickable chip for local `[name](file:///...)` links. In the desktop
 * shell it reveals the file in Finder/Explorer; in a plain browser it copies
 * the path (with a brief confirmation). Never executes the target.
 */
function InlineFileChip({ text, path, lineRange }: { text: string; path: string; lineRange?: string }) {
  useLang();
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const id = window.setTimeout(() => setState('idle'), 1400);
    return () => window.clearTimeout(id);
  }, [state]);

  const fullPath = lineRange ? `${path}#${lineRange}` : path;
  const actionHint = platform.isDesktop ? t('在文件夹中显示') : t('点击复制路径');
  const okHint = platform.isDesktop ? t('已在文件夹中显示') : t('已复制路径');
  const title = state === 'ok' ? `${fullPath} · ${okHint}` : `${fullPath} · ${actionHint}`;

  return (
    <button
      type="button"
      className={`inline-file-chip is-${state}`}
      title={title}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void platform.revealInFolder(path).then((ok) => setState(ok ? 'ok' : 'fail'));
      }}
    >
      <span className="inline-file-chip-name">{text}</span>
      {lineRange && <span className="inline-file-chip-range">:{lineRange}</span>}
      {state === 'ok' && (
        <span className="inline-file-chip-state" aria-hidden="true">
          ✓
        </span>
      )}
    </button>
  );
}

function renderInlineTokens(tokens: InlineToken[], ctx: InlineRenderContext = EMPTY_INLINE_CONTEXT): ReactNode[] {
  return tokens.map((tok, idx) => {
    if (tok.kind === 'image') {
      return renderInlineImage(tok, ctx, idx);
    }
    if (tok.kind === 'code') {
      return (
        <code className="md-inline-code" key={idx}>
          {renderTextWithLinks(tok.text)}
        </code>
      );
    }
    if (tok.kind === 'bold') {
      return (
        <strong key={idx}>
          {tok.children ? renderInlineTokens(tok.children, ctx) : tok.text}
        </strong>
      );
    }
    if (tok.kind === 'file-link') {
      return <InlineFileChip key={idx} text={tok.text} path={tok.path} lineRange={tok.lineRange} />;
    }
    if (tok.kind === 'link') {
      return (
        <ExternalLink key={idx} href={tok.href}>
          {tok.text}
        </ExternalLink>
      );
    }
    return <Fragment key={idx}>{tok.text}</Fragment>;
  });
}

function renderInlineMarkdown(text: string, ctx: InlineRenderContext = EMPTY_INLINE_CONTEXT): ReactNode[] {
  // Fenced blocks are split off before this runs; inline code spans stay
  // monospace but their inner http(s) URLs may become links. Fenced blocks
  // themselves are never passed through here.
  return renderInlineTokens(tokenizeInlineMarkdown(text), ctx);
}

/**
 * Render a table cell's raw inline markdown, honouring `<br>` / `<br/>` line
 * breaks in addition to the standard inline tokens (bold, code, links, chips).
 */
function renderTableCell(text: string, ctx: InlineRenderContext = EMPTY_INLINE_CONTEXT): ReactNode[] {
  const parts = text.split(/<br\s*\/?>/i);
  const nodes: ReactNode[] = [];
  parts.forEach((part, idx) => {
    if (idx > 0) nodes.push(<br key={`br-${idx}`} />);
    nodes.push(<Fragment key={`s-${idx}`}>{renderInlineMarkdown(part, ctx)}</Fragment>);
  });
  return nodes;
}

/** GFM table: horizontally scrollable wrapper so wide tables never break the bubble. */
function MarkdownTable({ table, ctx = EMPTY_INLINE_CONTEXT }: { table: ParsedTable; ctx?: InlineRenderContext }) {
  return (
    <div className="md-table-wrap">
      <table className="md-table">
        <thead>
          <tr>
            {table.header.map((cell, ci) => (
              <th key={ci} style={{ textAlign: table.aligns[ci] }}>
                {renderTableCell(cell, ctx)}
              </th>
            ))}
          </tr>
        </thead>
        {table.rows.length > 0 && (
          <tbody>
            {table.rows.map((row, ri) => (
              <tr key={ri}>
                {row.map((cell, ci) => (
                  <td key={ci} style={{ textAlign: table.aligns[ci] }}>
                    {renderTableCell(cell, ctx)}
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

/**
 * Compact file capsules under a user message for generic (non-image) uploads.
 * With a `url` they become download links (opened externally in the desktop
 * shell); otherwise the local storage path stays in the tooltip.
 */
function UserFileChips({ files }: { files: FileAttachment[] }) {
  useLang();
  return (
    <div className="chat-file-chips">
      {files.map((f, idx) => {
        const title = f.path || f.name;
        const content = (
          <>
            <IconPaperclip size={12} className="chat-file-chip-icon" />
            <span className="chat-file-chip-name">{f.name}</span>
            <span className="chat-file-chip-size">{formatFileBytes(f.size)}</span>
          </>
        );
        // Same-origin relative download links use the native anchor behaviour;
        // only absolute http(s) URLs route through the openExternal handler.
        return f.url ? (
          <a
            key={f.id || `${f.name}-${idx}`}
            className="chat-file-chip"
            href={f.url}
            title={title}
            download={f.name}
            {...(/^https?:\/\//.test(f.url)
              ? { target: '_blank', rel: 'noopener noreferrer', onClick: handleExternalLinkClick(f.url) }
              : {})}
          >
            {content}
          </a>
        ) : (
          <span key={f.id || `${f.name}-${idx}`} className="chat-file-chip" title={title}>
            {content}
          </span>
        );
      })}
    </div>
  );
}

export function MarkdownProse({ text }: { text: string }) {
  const runtime = useContext(ChatImageRuntimeContext);
  // Gallery of every previewable image in this message, so the lightbox can
  // page across them. Built from the raw text so table cells / list items are
  // included too.
  const gallery = useMemo<ImagePreviewItem[]>(() => {
    const items: ImagePreviewItem[] = [];
    for (const image of findInlineImages(text)) {
      const resolved = resolveChatImageSrc(image.src, runtime.projectId ?? undefined);
      if (!resolved) continue;
      items.push({ src: resolved, name: inlineImageLabel(image.alt, image.src) });
    }
    return items;
  }, [text, runtime.projectId]);

  const ctx = useMemo<InlineRenderContext>(
    () => ({ projectId: runtime.projectId, openLightbox: runtime.openLightbox, gallery }),
    [runtime.projectId, runtime.openLightbox, gallery],
  );

  // Split fenced code blocks first
  const blocks = text.split(/(```[\s\S]*?```)/g);
  return (
    <div className="md-prose">
      {blocks.map((block, bi) => {
        if (block.startsWith('```') && block.endsWith('```')) {
          const langMatch = block.slice(3).match(/^([a-zA-Z0-9_+-]*)\r?\n/);
          const lang = langMatch?.[1] ?? '';
          const inner = block.slice(3, -3).replace(/^[a-zA-Z0-9_+-]*\r?\n/, '');
          return (
            <div className="md-code-wrap" key={bi}>
              <div className="md-code-head">
                <span className="md-code-lang">{lang || 'code'}</span>
                <CopyButton text={inner} />
              </div>
              <pre className="md-code-block">
                <code>{inner}</code>
              </pre>
            </div>
          );
        }

        const lines = block.split(/\r?\n/);
        const nodes: ReactNode[] = [];
        let li = 0;
        while (li < lines.length) {
          const line = lines[li];
          const trimmed = line.trim();

          // GFM table: header (with a real pipe) + alignment row + data rows.
          // Falls through to plain rendering when the shape doesn't match, so
          // partially streamed tables degrade gracefully.
          if (trimmed.includes('|')) {
            const parsed = parseTableBlock(lines, li);
            if (parsed) {
              nodes.push(<MarkdownTable key={`tbl-${li}`} table={parsed.table} ctx={ctx} />);
              li = parsed.next;
              continue;
            }
          }

          if (!trimmed) {
            nodes.push(<div className="md-spacer" key={`sp-${li}`} />);
          } else if (isHorizontalRule(trimmed)) {
            nodes.push(<hr className="md-hr" key={`hr-${li}`} />);
          } else if (trimmed.startsWith('### ')) {
            nodes.push(
              <h4 className="md-h" key={`h-${li}`}>
                {renderInlineMarkdown(trimmed.slice(4), ctx)}
              </h4>,
            );
          } else if (trimmed.startsWith('## ')) {
            nodes.push(
              <h3 className="md-h" key={`h-${li}`}>
                {renderInlineMarkdown(trimmed.slice(3), ctx)}
              </h3>,
            );
          } else if (/^[-*•]\s+/.test(trimmed)) {
            nodes.push(
              <div className="md-li" key={`li-${li}`}>
                <span className="md-bullet">•</span>
                <span>{renderInlineMarkdown(trimmed.replace(/^[-*•]\s+/, ''), ctx)}</span>
              </div>,
            );
          } else {
            nodes.push(
              <p className="md-p" key={`p-${li}`}>
                {renderInlineMarkdown(line, ctx)}
              </p>,
            );
          }
          li++;
        }

        return <Fragment key={bi}>{nodes}</Fragment>;
      })}
    </div>
  );
}

/** Small "copy to clipboard" button with a transient ✓ confirmation. */
function CopyButton({ text, label, className = '' }: { text: string; label?: string; className?: string }) {
  useLang();
  const displayLabel = label ?? t('复制');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(id);
  }, [copied]);
  return (
    <button
      type="button"
      className={`copy-btn ${copied ? 'is-copied' : ''} ${className}`}
      title={copied ? t('已复制') : displayLabel}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(text).then(() => setCopied(true));
      }}
    >
      {copied ? (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      ) : (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="13" height="13" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
        </svg>
      )}
      <span>{copied ? t('已复制') : displayLabel}</span>
    </button>
  );
}

function ToolGroupRow({ steps }: { steps: ToolStep[] }) {
  const [open, setOpen] = useState(false);
  const failedCount = steps.filter((s) => s.isError).length;
  const pendingCount = steps.filter((s) => s.output === undefined).length;
  const count = steps.length;
  const label =
    count === 1
      ? `Ran 1 command · ${steps[0].tool}${failedCount ? ' (failed)' : ''}`
      : `Ran ${count} commands${failedCount ? ` (${failedCount} failed)` : ''}`;
  const state = failedCount ? 'failed' : pendingCount ? 'pending' : 'ok';

  return (
    <div className={`tool-group is-${state} ${open ? 'is-open' : ''}`}>
      <button className="tool-group-trigger" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`tool-group-state ${state}`} aria-hidden="true" />
        <span>{label}</span>
        <svg
          className={`tool-group-chevron ${open ? 'open' : ''}`}
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </button>

      {open && (
        <div className="tool-group-detail">
          {steps.map((s) => (
            <div className="tool-step-item" key={s.id}>
              <div className="tool-step-head">
                <span className={`tool-step-name ${s.isError ? 'err' : ''}`}>{s.tool}</span>
                {s.isError && <span className="badge danger">failed</span>}
              </div>
              {s.input && <pre className="tool-step-io">$ {formatToolStepInput(s.input)}</pre>}
              {s.output && <pre className="tool-step-io out">{s.output}</pre>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Thinking / working indicator whose elapsed seconds derive from the round's
 * server-side start timestamp, so switching pages or refreshing never resets
 * the timer. A single cumulative duration is shown (no phase + round pair).
 */
function ThinkingIndicator({ label, sinceMs }: { label: string; sinceMs: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [sinceMs]);

  const elapsedSec = Math.max(0, Math.floor((now - sinceMs) / 1000));

  return (
    <div className="thinking-row">
      <span className="thinking-dot" aria-hidden="true" />
      <span className="thinking-label">{label}</span>
      {elapsedSec > 0 && <span className="thinking-time">{formatDuration(elapsedSec)}</span>}
    </div>
  );
}

/**
 * Collapsible Commander cross-harness handover divider. Collapsed by default as
 * a quiet single-line pill; clicking expands the persisted brief + elapsed time.
 */
function HandoverDivider({
  meta,
  fallbackText,
}: {
  meta: CommanderHandoverTimelineMeta;
  fallbackText: string;
}) {
  useLang();
  const [open, setOpen] = useState(false);
  const targetName = meta.toHarnessName || meta.toHarnessId || fallbackText;
  const summary =
    meta.reason === 'failover'
      ? t('主引擎异常，已自动交接至 {engine}', { engine: targetName })
      : t('已交接至 {engine}', { engine: targetName });
  const degraded = meta.degraded || meta.usedFallback;
  const brief = meta.briefMarkdown.trim();
  const fromLabel = meta.fromHarnessName || meta.fromHarnessId;
  const toLabel = meta.toHarnessName || meta.toHarnessId;

  return (
    <div className={`timeline-divider timeline-divider-commander_handover ${open ? 'is-open' : ''}`}>
      <span className="timeline-divider-line" aria-hidden="true" />
      <div className="timeline-handover">
        <button
          type="button"
          className="timeline-handover-summary"
          aria-expanded={open}
          title={`${summary}${degraded ? ` · ${t('已降级为骨架交接')}` : ''} · ${open ? t('收起交接摘要') : t('展开交接摘要')}`}
          onClick={() => setOpen((v) => !v)}
        >
          <svg
            className={`timeline-handover-chevron ${open ? 'is-open' : ''}`}
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="9 18 15 12 9 6" />
          </svg>
          <span className="timeline-handover-label">{summary}</span>
          {degraded && <span className="timeline-handover-badge">{t('已降级为骨架交接')}</span>}
        </button>
        {open && (
          <div className="timeline-handover-detail">
            <div className="timeline-handover-meta">
              <span className="timeline-handover-route" title={`${fromLabel} → ${toLabel}`}>
                {fromLabel} → {toLabel}
              </span>
              <span className="timeline-handover-elapsed">
                {t('交接耗时 {duration}', { duration: formatHandoverElapsed(meta.elapsedMs) })}
              </span>
            </div>
            {brief ? (
              <div className="timeline-handover-brief">
                <MarkdownProse text={brief} />
              </div>
            ) : (
              <div className="timeline-handover-empty">{t('无交接摘要')}</div>
            )}
          </div>
        )}
      </div>
      <span className="timeline-divider-line" aria-hidden="true" />
    </div>
  );
}

/**
 * Memoized renderer for the windowed history list. `items` comes from a
 * useMemo-stabilized slice, so per-token streamingText updates skip this
 * subtree entirely — only the streaming bubble re-renders.
 */
const TimelineItemsList = memo(function TimelineItemsList({
  items,
  onOpenLightbox,
}: {
  items: TimelineItem[];
  onOpenLightbox: (images: ImagePreviewItem[], index: number) => void;
}) {
  useLang();
  return (
    <>
      {items.map((item) => {
        if (item.kind === 'user') {
          if (item.isSystemDispatch) {
            return (
              <div className="dispatch-note" key={item.id}>
                <div className="dispatch-note-label mono">Commander Dispatch</div>
                <div className="dispatch-note-text">{item.text}</div>
              </div>
            );
          }
          const previewImages = item.attachments.map((att) => ({ src: att.url, name: att.name }));
          return (
            <div className="user-row" key={item.id}>
              <div className="user-bubble-stack">
                {item.attachments.length > 0 && (
                  <div className="user-attachments">
                    {item.attachments.map((att, index) => (
                      <img
                        key={att.id}
                        src={att.url}
                        alt={att.name}
                        title={att.name}
                        className="user-attach-img"
                        onClick={() => onOpenLightbox(previewImages, index)}
                      />
                    ))}
                  </div>
                )}
                {item.files.length > 0 && <UserFileChips files={item.files} />}
                {item.text.trim() && <div className="user-pill">{renderTextWithLinks(item.text)}</div>}
              </div>
            </div>
          );
        }

        if (item.kind === 'assistant') {
          return (
            <div className="assistant-row" key={item.id}>
              <MarkdownProse text={item.text} />
              {item.interrupted && (
                <div className="assistant-interrupted-row">
                  <span
                    className="assistant-interrupted"
                    title={t('本轮在生成中被中断，已保留已生成内容')}
                  >
                    {t('已中断')}
                  </span>
                </div>
              )}
              <div className="msg-actions">
                <CopyButton text={item.text} />
              </div>
            </div>
          );
        }

        if (item.kind === 'tools') {
          return <ToolGroupRow key={item.id} steps={item.steps} />;
        }

        if (item.kind === 'merged') {
          return (
            <div className="system-pill merged mono" key={item.id}>
              ✓ {item.text}
            </div>
          );
        }

        if (item.kind === 'compacted') {
          return (
            <div className="compact-divider" key={item.id}>
              <span className="compact-divider-line" aria-hidden="true" />
              <div className="compact-card">
                <span className="compact-badge">{t('⟳ 对话已压缩')}</span>
                <span className="compact-meta mono">
                  {item.trigger === 'auto' ? t('自动触发') : t('手动触发')}
                  {item.preTokens != null ? ` · ${formatTokens(item.preTokens)}` : ''}
                  {item.postTokens != null ? ` → ${formatTokens(item.postTokens)}` : ''}
                </span>
                {item.summary && (
                  <span className="compact-summary" title={item.summary}>
                    {item.summary}
                  </span>
                )}
              </div>
              <span className="compact-divider-line" aria-hidden="true" />
            </div>
          );
        }

        if (item.kind === 'divider') {
          if (item.dividerKind === 'commander_handover' && item.handover) {
            return <HandoverDivider key={item.id} meta={item.handover} fallbackText={item.text} />;
          }
          return (
            <div className={`timeline-divider timeline-divider-${item.dividerKind}`} key={item.id}>
              <span className="timeline-divider-line" aria-hidden="true" />
              <span className="timeline-divider-label">{item.text}</span>
              <span className="timeline-divider-line" aria-hidden="true" />
            </div>
          );
        }

        if (item.kind === 'error') {
          const cancelled = item.code === 'CANCELLED';
          return (
            <div
              className={`system-pill ${cancelled ? 'cancelled' : 'error'} mono`}
              key={item.id}
            >
              <strong>[{item.code}]</strong> {renderTextWithLinks(item.message)}
            </div>
          );
        }

        return null;
      })}
    </>
  );
});

export function ChatTimeline({
  events,
  streamingText,
  status,
  onQuickPrompt,
  projectId,
}: {
  events: SessionEvent[];
  streamingText: string;
  status: SessionStatus;
  /** Fills the composer input when a quick-prompt suggestion is clicked. */
  onQuickPrompt?: (text: string) => void;
  /** Current project scope, forwarded to inline markdown image resolution. */
  projectId?: string | null;
}) {
  useLang();
  const [lightbox, setLightbox] = useState<{ images: ImagePreviewItem[]; index: number } | null>(null);
  const [mountMs] = useState(() => Date.now());

  const items = useMemo(() => groupEvents(events), [events]);

  // Windowed rendering: only the most recent `visibleLimit` items render;
  // older history is revealed on demand via the bar at the top of the list.
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_ITEMS);
  const sessionKey = events[0]?.sessionId ?? '';
  useEffect(() => {
    // Reset the window whenever the conversation changes, so expanded
    // history from one session never leaks into another.
    setVisibleLimit(INITIAL_VISIBLE_ITEMS);
    setLightbox(null);
  }, [sessionKey]);

  const hiddenCount = Math.max(0, items.length - visibleLimit);
  const visibleItems = useMemo(
    () => (hiddenCount > 0 ? items.slice(hiddenCount) : items),
    [items, hiddenCount],
  );

  const openLightbox = useCallback((images: ImagePreviewItem[], index: number) => {
    if (images.length === 0) return;
    setLightbox({ images, index });
  }, []);
  const closeLightbox = useCallback(() => setLightbox(null), []);
  const imageRuntime = useMemo<ChatImageRuntime>(
    () => ({ projectId: projectId ?? null, openLightbox }),
    [projectId, openLightbox],
  );
  const changeLightboxIndex = useCallback((index: number) => {
    setLightbox((prev) => (prev ? { ...prev, index } : prev));
  }, []);

  // Scroll anchoring for "load earlier": capture the .chat-scroll container
  // metrics before the React update, then restore the anchor after the DOM
  // grows so the content the user is looking at stays visually fixed.
  const pendingScrollAnchor = useRef<{ el: HTMLElement; prevHeight: number; prevTop: number } | null>(null);
  useLayoutEffect(() => {
    const anchor = pendingScrollAnchor.current;
    pendingScrollAnchor.current = null;
    if (!anchor) return;
    const delta = anchor.el.scrollHeight - anchor.prevHeight;
    if (delta !== 0) anchor.el.scrollTop = anchor.prevTop + delta;
  }, [visibleItems]);

  const loadEarlier = useCallback(() => {
    const scroller = document.querySelector<HTMLElement>('.chat-scroll');
    if (scroller) {
      pendingScrollAnchor.current = {
        el: scroller,
        prevHeight: scroller.scrollHeight,
        prevTop: scroller.scrollTop,
      };
    }
    setVisibleLimit((n) => n + LOAD_MORE_STEP);
  }, []);

  const loadAll = useCallback(() => {
    const scroller = document.querySelector<HTMLElement>('.chat-scroll');
    if (scroller) {
      pendingScrollAnchor.current = {
        el: scroller,
        prevHeight: scroller.scrollHeight,
        prevTop: scroller.scrollTop,
      };
    }
    setVisibleLimit(items.length);
  }, [items.length]);
  const isWorking = status === 'running' || status === 'queued';

  // Real timeline anchors derived from server-side `createdAt` stamps, so the
  // thinking timer survives page switches / refreshes instead of restarting at 0s.
  let phaseStartMs = mountMs;
  for (let i = events.length - 1; i >= 0; i--) {
    const ts = eventTimestampMs(events[i]);
    if (ts !== null) {
      phaseStartMs = ts;
      break;
    }
  }

  let roundStartMs: number | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type === 'user_msg' || ev.type === 'commander_dispatch') {
      const ts = eventTimestampMs(ev);
      if (ts !== null) {
        roundStartMs = ts;
        break;
      }
    }
  }
  if (roundStartMs === null) roundStartMs = phaseStartMs;

  let workingLabel = t('思考中');
  if (isWorking) {
    const last = items[items.length - 1];
    if (last?.kind === 'tools') {
      const latestStep = last.steps[last.steps.length - 1];
      if (latestStep && latestStep.output === undefined) {
        workingLabel = t('正在执行 {tool}', { tool: latestStep.tool });
      } else {
        workingLabel = t('整理结果中');
      }
    } else if (streamingText) {
      workingLabel = t('输出中');
    }
  }

  return (
    <>
      {/* Centered pelican empty state: shown when the conversation has no visible
          messages yet (a still-working empty session keeps the thinking row). */}
      {items.length === 0 && !streamingText && (isWorking ? (
        <ThinkingIndicator label={workingLabel} sinceMs={roundStartMs} />
      ) : (
        <div className="chat-empty-hero">
          <div className="chat-empty-logo-glow">
            <BrandLogo size={44} className="chat-empty-logo" title="Super Agent" />
          </div>
          <h2 className="chat-empty-title">{t('有什么可以帮你推进？')}</h2>
          <div className="chat-empty-suggestions">
            {QUICK_PROMPTS.map((qp) => (
              <button
                key={qp.label}
                type="button"
                className="chat-empty-suggestion"
                title={t(qp.prompt)}
                onClick={() => onQuickPrompt?.(t(qp.prompt))}
              >
                <span className="chat-empty-suggestion-icon" aria-hidden="true">
                  <qp.icon size={16} />
                </span>
                <span className="chat-empty-suggestion-content">
                  <span className="chat-empty-suggestion-title">{t(qp.label)}</span>
                  <span className="chat-empty-suggestion-description">{t(qp.description)}</span>
                </span>
                <IconArrowRight size={16} className="chat-empty-suggestion-arrow" />
              </button>
            ))}
          </div>
        </div>
      ))}

      {hiddenCount > 0 && (
        <div className="timeline-load-more">
          <button type="button" className="timeline-load-more-btn" onClick={loadEarlier}>
            {t('加载更早记录（剩余 {n} 条）', { n: hiddenCount })}
          </button>
          {hiddenCount > LOAD_MORE_STEP && (
            <button type="button" className="timeline-load-all-btn" onClick={loadAll}>
              {t('全部展开')}
            </button>
          )}
        </div>
      )}

      <ChatImageRuntimeContext.Provider value={imageRuntime}>
        <TimelineItemsList items={visibleItems} onOpenLightbox={openLightbox} />

        {streamingText && (
          <div className="assistant-row">
            <MarkdownProse text={streamingText} />
            {isWorking && <span className="stream-cursor" />}
          </div>
        )}
      </ChatImageRuntimeContext.Provider>

      {isWorking && !streamingText && <ThinkingIndicator label={workingLabel} sinceMs={roundStartMs} />}

      {lightbox && (
        <ImageLightbox
          images={lightbox.images}
          index={lightbox.index}
          onClose={closeLightbox}
          onIndexChange={changeLightboxIndex}
        />
      )}
    </>
  );
}
