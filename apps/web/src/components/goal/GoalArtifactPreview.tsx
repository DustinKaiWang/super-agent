import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  GoalArtifactKind,
  GoalArtifactRef,
  GoalCriterion,
} from '@super-agent/protocol';
import { t, useLang } from '../../i18n/index.ts';
import { IconClose } from '../icons.tsx';
import '../../styles/goal-artifacts.css';

/* ------------------------------------------------------------
   URL / Markdown / safety helpers
   ------------------------------------------------------------ */

export function buildGoalArtifactUrl(goalId: string, artifactPath: string): string {
  return `/api/goals/${encodeURIComponent(goalId)}/artifact?path=${encodeURIComponent(artifactPath)}`;
}

const IMAGE_TARGET_SKIP_RE = /^(?:https?:\/\/|data:|\/api\/)/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const MARKDOWN_IMAGE_RE =
  /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))((?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'))?)\s*\)/g;
const INLINE_CODE_SPAN_RE = /(`+[^`]*`+)/g;

function rewriteImageMatches(text: string, goalId: string): string {
  if (!text.includes('![')) return text;
  return text.replace(
    MARKDOWN_IMAGE_RE,
    (
      match: string,
      alt: string,
      angleTarget?: string,
      plainTarget?: string,
      titleSuffix?: string,
    ) => {
      const target = (angleTarget ?? plainTarget ?? '').trim();
      if (!target || IMAGE_TARGET_SKIP_RE.test(target)) return match;
      const url = buildGoalArtifactUrl(goalId, target);
      return `![${alt}](${url}${titleSuffix ?? ''})`;
    },
  );
}

function rewriteLineImages(line: string, goalId: string): string {
  if (!line.includes('![')) return line;
  const segments = line.split(INLINE_CODE_SPAN_RE);
  return segments
    .map((segment, index) =>
      index % 2 === 1 ? segment : rewriteImageMatches(segment, goalId),
    )
    .join('');
}

/**
 * Rewrites relative/local Markdown image targets to the Goal artifact endpoint,
 * leaving external URLs, data URIs, existing /api/ paths, inline code spans, and
 * fenced code blocks untouched.
 */
export function rewriteGoalMarkdownImages(markdown: string, goalId: string): string {
  if (!markdown || !goalId || !markdown.includes('![')) return markdown;
  let inFence: { marker: string; length: number } | null = null;
  let changed = false;
  const lines = markdown.split('\n');
  const rewrittenLines = lines.map((rawLine) => {
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    if (inFence) {
      const closing = FENCE_CLOSE_RE.exec(line);
      if (
        closing &&
        closing[1][0] === inFence.marker &&
        closing[1].length >= inFence.length
      ) {
        inFence = null;
      }
      return rawLine;
    }
    const opening = FENCE_OPEN_RE.exec(line);
    if (opening) {
      inFence = { marker: opening[1][0], length: opening[1].length };
      return rawLine;
    }
    if (!line.includes('![')) return rawLine;
    const rewritten = rewriteLineImages(line, goalId);
    if (rewritten !== line) changed = true;
    return hasCr ? `${rewritten}\r` : rewritten;
  });
  return changed ? rewrittenLines.join('\n') : markdown;
}

export function inferGoalArtifactKind(path: string): GoalArtifactKind {
  const clean = path.trim().split(/[?#]/, 1)[0]?.toLowerCase() ?? '';
  const dot = clean.lastIndexOf('.');
  const ext = dot >= 0 ? clean.slice(dot + 1) : '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico'].includes(ext)) {
    return 'image';
  }
  if (ext === 'html' || ext === 'htm') return 'html';
  if (
    [
      'md',
      'markdown',
      'txt',
      'json',
      'yaml',
      'yml',
      'csv',
      'tsv',
      'xml',
      'pdf',
      'doc',
      'docx',
      'xls',
      'xlsx',
      'ppt',
      'pptx',
      'rtf',
      'log',
    ].includes(ext)
  ) {
    return 'document';
  }
  return 'other';
}

/**
 * Validates same-origin Goal API preview URLs only (no host, no traversal).
 * Accepts the artifact endpoint and the legacy report asset endpoint.
 */
export function isSafeGoalArtifactUrl(url: string, goalId?: string): boolean {
  const candidate = url.trim();
  if (!candidate.startsWith('/api/goals/') || candidate.startsWith('//')) return false;
  if (/[\u0000-\u001F\u007F\\]/.test(candidate)) return false;
  let parsed: URL;
  try {
    parsed = new URL(candidate, 'http://goal-artifact.local');
  } catch {
    return false;
  }
  if (parsed.origin !== 'http://goal-artifact.local') return false;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments[0] !== 'api' || segments[1] !== 'goals' || !segments[2]) return false;
  const isArtifact = segments.length === 4 && segments[3] === 'artifact';
  const isReportAsset =
    segments.length === 5 && segments[3] === 'report' && segments[4] === 'asset';
  if (!isArtifact && !isReportAsset) return false;
  if (goalId !== undefined) {
    let decodedGoalId: string;
    try {
      decodedGoalId = decodeURIComponent(segments[2]);
    } catch {
      return false;
    }
    if (decodedGoalId !== goalId) return false;
  }
  const rawPath = parsed.searchParams.get('path');
  if (!rawPath) return false;
  let probe = rawPath;
  for (let pass = 0; pass < 3; pass++) {
    if (
      !probe ||
      probe.includes('..') ||
      probe.includes('\\') ||
      /[\u0000-\u001F\u007F]/.test(probe)
    ) {
      return false;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(probe);
    } catch {
      return false;
    }
    if (decoded === probe) break;
    probe = decoded;
  }
  if (
    !probe ||
    probe.includes('..') ||
    probe.includes('\\') ||
    /[\u0000-\u001F\u007F]/.test(probe)
  ) {
    return false;
  }
  return true;
}

interface GoalArtifactOverlayEntry {
  id: number;
  close: () => void;
}

let nextGoalArtifactOverlayId = 1;
const openGoalArtifactOverlays: GoalArtifactOverlayEntry[] = [];

/** True while a lightbox / sandbox / compare overlay is open above a modal. */
export function hasOpenGoalArtifactOverlay(): boolean {
  return openGoalArtifactOverlays.length > 0;
}

function artifactLabel(artifact: GoalArtifactRef): string {
  const title = artifact.title?.trim();
  if (title) return title;
  const segments = artifact.path.trim().split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] || t('未命名参考件');
}

/* ------------------------------------------------------------
   Shared modal shell
   ------------------------------------------------------------ */

interface ArtifactModalShellProps {
  title: string;
  path?: string;
  note?: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  overlayClassName?: string;
}

function ArtifactModalShell({
  title,
  path,
  note,
  onClose,
  children,
  className,
  bodyClassName,
  overlayClassName,
}: ArtifactModalShellProps) {
  useLang();
  const rawId = useId();
  const titleId = `ga-modal-title-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const entry: GoalArtifactOverlayEntry = {
      id: nextGoalArtifactOverlayId++,
      close: () => onCloseRef.current(),
    };
    openGoalArtifactOverlays.push(entry);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const top = openGoalArtifactOverlays[openGoalArtifactOverlays.length - 1];
      if (!top || top.id !== entry.id) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      entry.close();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      const index = openGoalArtifactOverlays.findIndex(
        (item) => item.id === entry.id,
      );
      if (index >= 0) openGoalArtifactOverlays.splice(index, 1);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={`ga-overlay${overlayClassName ? ` ${overlayClassName}` : ''}`}
      onClick={onClose}
    >
      <div
        className={`ga-modal${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="ga-modal-header">
          <div className="ga-modal-head-left">
            <h3 className="ga-modal-title" id={titleId} title={title}>
              {title}
            </h3>
            {path && (
              <span className="ga-modal-path" title={path}>
                {path}
              </span>
            )}
          </div>
          <button
            type="button"
            className="ga-btn ga-icon-btn"
            onClick={onClose}
            title={t('关闭 (Esc)')}
            aria-label={t('关闭')}
          >
            <IconClose size={16} />
          </button>
        </header>

        <div className={`ga-modal-body${bodyClassName ? ` ${bodyClassName}` : ''}`}>
          {children}
        </div>

        {note && note.trim() && (
          <footer className="ga-modal-footer">
            <p className="ga-modal-note" title={note}>
              {note}
            </p>
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------
   Image lightbox
   ------------------------------------------------------------ */

export interface GoalImageLightboxProps {
  open: boolean;
  src: string | null;
  alt?: string;
  title?: string;
  path?: string;
  note?: string;
  onClose: () => void;
}

export function GoalImageLightbox({
  open,
  src,
  alt,
  title,
  path,
  note,
  onClose,
}: GoalImageLightboxProps) {
  useLang();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [open, src]);

  if (!open || !src) return null;
  const heading = title?.trim() || alt?.trim() || t('图片预览');

  return (
    <ArtifactModalShell
      title={heading}
      path={path}
      note={note}
      onClose={onClose}
      className="ga-modal-lightbox"
      bodyClassName="ga-lightbox-body"
      overlayClassName="ga-overlay-top"
    >
      {failed ? (
        <div className="ga-lightbox-fallback" role="status">
          <div className="ga-lightbox-fallback-title">{t('图片加载失败')}</div>
          <div className="ga-lightbox-fallback-path" title={path || src}>
            {path || src}
          </div>
        </div>
      ) : (
        <img
          className="ga-lightbox-image"
          src={src}
          alt={alt?.trim() || heading}
          decoding="async"
          onError={() => setFailed(true)}
        />
      )}
    </ArtifactModalShell>
  );
}

/* ------------------------------------------------------------
   HTML prototype sandbox
   ------------------------------------------------------------ */

function GoalHtmlSandboxModal({
  open,
  goalId,
  artifact,
  onClose,
}: {
  open: boolean;
  goalId: string;
  artifact: GoalArtifactRef | null;
  onClose: () => void;
}) {
  useLang();
  if (!open || !artifact) return null;

  const url = buildGoalArtifactUrl(goalId, artifact.path);
  const title = artifactLabel(artifact);
  const safe = isSafeGoalArtifactUrl(url, goalId);

  return (
    <ArtifactModalShell
      title={title}
      path={artifact.path}
      note={artifact.note}
      onClose={onClose}
      className="ga-modal-sandbox"
      bodyClassName="ga-sandbox-body"
    >
      {safe ? (
        <>
          <div className="ga-sandbox-notice">
            <span className="ga-kind-badge">{t('受限沙箱')}</span>
            <span className="ga-sandbox-hint">
              {t('HTML 原型在隔离沙箱中渲染，脚本可运行，但无法访问宿主页面数据。')}
            </span>
          </div>
          <iframe
            className="ga-sandbox-frame"
            sandbox="allow-scripts"
            src={url}
            title={`${t('HTML 原型沙箱预览')}：${title}`}
            referrerPolicy="no-referrer"
          />
        </>
      ) : (
        <div className="ga-inline-state" role="alert">
          {t('原型地址不可用')}
        </div>
      )}
    </ArtifactModalShell>
  );
}

/* ------------------------------------------------------------
   Document / other artifacts
   ------------------------------------------------------------ */

function DocumentArtifactCard({
  goalId,
  artifact,
}: {
  goalId: string;
  artifact: GoalArtifactRef;
}) {
  useLang();
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [content, setContent] = useState('');
  const [truncated, setTruncated] = useState(false);

  const url = buildGoalArtifactUrl(goalId, artifact.path);
  const title = artifactLabel(artifact);
  const note = artifact.note?.trim();
  const isHtmlPath = /\.html?$/i.test(artifact.path.trim());
  const canOpenWindow = isSafeGoalArtifactUrl(url, goalId) && !isHtmlPath;

  const toggleExpanded = async () => {
    if (expanded) {
      setExpanded(false);
      return;
    }
    setExpanded(true);
    if (status === 'ready' || status === 'loading') return;
    if (!isSafeGoalArtifactUrl(url, goalId)) {
      setStatus('error');
      return;
    }
    setStatus('loading');
    try {
      const response = await fetch(url, {
        headers: { Accept: 'text/plain, text/*, application/json, */*' },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const raw = await response.text();
      const contentType = response.headers.get('content-type') ?? '';
      const binary =
        raw.slice(0, 2048).includes('\u0000') ||
        (/^(?:image|audio|video)\//i.test(contentType) &&
          !/^image\/svg\+xml/i.test(contentType)) ||
        /^(?:application\/pdf|application\/octet-stream)$/i.test(contentType);
      if (binary) {
        setStatus('error');
        return;
      }
      const limit = 200_000;
      setTruncated(raw.length > limit);
      setContent(raw.length > limit ? raw.slice(0, limit) : raw);
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  };

  return (
    <article className="ga-card ga-card-file">
      <div className="ga-card-body">
        <div className="ga-file-head">
          <span className="ga-kind-badge">
            {artifact.kind === 'document' ? t('文档') : t('文件')}
          </span>
          <div className="ga-file-heading">
            <div className="ga-card-title" title={title}>
              {title}
            </div>
            <div className="ga-card-path" title={artifact.path}>
              {artifact.path}
            </div>
          </div>
        </div>
        {note && (
          <div className="ga-card-note" title={artifact.note}>
            {artifact.note}
          </div>
        )}
        <div className="ga-card-actions">
          <button
            type="button"
            className="ga-btn"
            aria-expanded={expanded}
            onClick={() => void toggleExpanded()}
          >
            {expanded ? t('收起') : t('查看文本')}
          </button>
          {canOpenWindow && (
            <a className="ga-btn" href={url} target="_blank" rel="noopener noreferrer">
              {t('新窗口预览')}
            </a>
          )}
        </div>
        {expanded && (
          <div className="ga-text-panel">
            {status === 'loading' && (
              <div className="ga-inline-state">{t('正在加载文件内容…')}</div>
            )}
            {status === 'error' && (
              <div className="ga-inline-state">
                {canOpenWindow
                  ? t('无法内联显示该文件，可尝试新窗口预览。')
                  : t('无法内联显示该文件。')}
              </div>
            )}
            {status === 'ready' && (
              <>
                <pre className="ga-text-preview" tabIndex={0}>
                  {content || t('（空文件）')}
                </pre>
                {truncated && (
                  <div className="ga-inline-state">
                    {t('内容过长，仅显示前 200,000 个字符。')}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </article>
  );
}

/* ------------------------------------------------------------
   Artifact gallery
   ------------------------------------------------------------ */

export interface GoalArtifactGalleryProps {
  goalId: string;
  artifacts: GoalArtifactRef[];
  compact?: boolean;
  emptyText?: string;
}

export function GoalArtifactGallery({
  goalId,
  artifacts,
  compact = false,
  emptyText,
}: GoalArtifactGalleryProps) {
  useLang();
  const [failedImageUrls, setFailedImageUrls] = useState<Set<string>>(() => new Set());
  const [lightbox, setLightbox] = useState<{ artifact: GoalArtifactRef; src: string } | null>(
    null,
  );
  const [sandboxArtifact, setSandboxArtifact] = useState<GoalArtifactRef | null>(null);

  useEffect(() => {
    setFailedImageUrls(new Set());
    setLightbox(null);
    setSandboxArtifact(null);
  }, [goalId]);

  if (artifacts.length === 0) {
    return emptyText ? <div className="ga-empty">{emptyText}</div> : null;
  }

  const markImageFailed = (url: string) => {
    setFailedImageUrls((current) => {
      if (current.has(url)) return current;
      const next = new Set(current);
      next.add(url);
      return next;
    });
  };

  return (
    <>
      <div className={`ga-gallery${compact ? ' ga-gallery-compact' : ''}`}>
        {artifacts.map((artifact, index) => {
          const key = `${artifact.id}-${artifact.path}-${index}`;
          const title = artifactLabel(artifact);
          const note = artifact.note?.trim();

          if (artifact.kind === 'image') {
            const url = buildGoalArtifactUrl(goalId, artifact.path);
            const failed = failedImageUrls.has(url);
            return (
              <article className="ga-card ga-card-image" key={key}>
                {failed ? (
                  <button
                    type="button"
                    className="ga-thumb-btn ga-thumb-btn-failed"
                    onClick={() => setLightbox({ artifact, src: url })}
                    title={artifact.path}
                    aria-label={`${t('查看图片')}：${title}`}
                  >
                    <span className="ga-thumb-fallback">
                      <span className="ga-thumb-fallback-title">{t('缩略图加载失败')}</span>
                      <span className="ga-thumb-fallback-path" title={artifact.path}>
                        {artifact.path}
                      </span>
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="ga-thumb-btn"
                    onClick={() => setLightbox({ artifact, src: url })}
                    title={t('点击放大')}
                    aria-label={`${t('放大图片')}：${title}`}
                  >
                    <img
                      className="ga-thumb"
                      src={url}
                      alt={title}
                      loading="lazy"
                      decoding="async"
                      onError={() => markImageFailed(url)}
                    />
                  </button>
                )}
                <div className="ga-card-body">
                  <div className="ga-card-title" title={title}>
                    {title}
                  </div>
                  <div className="ga-card-path" title={artifact.path}>
                    {artifact.path}
                  </div>
                  {note && (
                    <div className="ga-card-note" title={artifact.note}>
                      {artifact.note}
                    </div>
                  )}
                </div>
              </article>
            );
          }

          if (artifact.kind === 'html') {
            return (
              <article className="ga-card ga-card-html" key={key}>
                <div className="ga-html-stage" aria-hidden="true">
                  <span className="ga-kind-badge">HTML</span>
                </div>
                <div className="ga-card-body">
                  <div className="ga-card-title" title={title}>
                    {title}
                  </div>
                  <div className="ga-card-path" title={artifact.path}>
                    {artifact.path}
                  </div>
                  {note && (
                    <div className="ga-card-note" title={artifact.note}>
                      {artifact.note}
                    </div>
                  )}
                  <div className="ga-card-actions">
                    <button
                      type="button"
                      className="ga-btn ga-btn-primary"
                      onClick={() => setSandboxArtifact(artifact)}
                    >
                      {t('沙箱预览')}
                    </button>
                  </div>
                </div>
              </article>
            );
          }

          return <DocumentArtifactCard key={key} goalId={goalId} artifact={artifact} />;
        })}
      </div>

      <GoalImageLightbox
        open={Boolean(lightbox)}
        src={lightbox?.src ?? null}
        alt={lightbox?.artifact.title}
        title={lightbox ? artifactLabel(lightbox.artifact) : undefined}
        path={lightbox?.artifact.path}
        note={lightbox?.artifact.note}
        onClose={() => setLightbox(null)}
      />
      <GoalHtmlSandboxModal
        open={Boolean(sandboxArtifact)}
        goalId={goalId}
        artifact={sandboxArtifact}
        onClose={() => setSandboxArtifact(null)}
      />
    </>
  );
}

/* ------------------------------------------------------------
   Side-by-side compare
   ------------------------------------------------------------ */

interface LightboxTarget {
  src: string;
  title: string;
  path?: string;
  note?: string;
}

function CompareArtifactItem({
  goalId,
  artifact,
  onOpenImage,
}: {
  goalId: string;
  artifact: GoalArtifactRef;
  onOpenImage: (image: LightboxTarget) => void;
}) {
  useLang();
  const [imageFailed, setImageFailed] = useState(false);
  const url = buildGoalArtifactUrl(goalId, artifact.path);
  const title = artifactLabel(artifact);
  const note = artifact.note?.trim();

  useEffect(() => {
    setImageFailed(false);
  }, [goalId, artifact.path]);

  const head = (
    <div className="ga-compare-item-head">
      <div className="ga-compare-item-title" title={title}>
        {title}
      </div>
      <div className="ga-compare-item-path" title={artifact.path}>
        {artifact.path}
      </div>
      {note && (
        <div className="ga-compare-item-note" title={artifact.note}>
          {artifact.note}
        </div>
      )}
    </div>
  );

  if (artifact.kind === 'image') {
    return (
      <article className="ga-compare-item">
        {head}
        {imageFailed ? (
          <div className="ga-compare-fallback" role="status">
            <div>{t('图片加载失败')}</div>
            <div className="ga-compare-fallback-path" title={artifact.path}>
              {artifact.path}
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="ga-compare-image-btn"
            title={t('点击放大')}
            aria-label={`${t('放大图片')}：${title}`}
            onClick={() =>
              onOpenImage({
                src: url,
                title,
                path: artifact.path,
                note: artifact.note,
              })
            }
          >
            <img
              className="ga-compare-image"
              src={url}
              alt={title}
              loading="lazy"
              decoding="async"
              onError={() => setImageFailed(true)}
            />
          </button>
        )}
      </article>
    );
  }

  if (artifact.kind === 'html') {
    return (
      <article className="ga-compare-item">
        {head}
        {isSafeGoalArtifactUrl(url, goalId) ? (
          <iframe
            className="ga-compare-frame"
            sandbox="allow-scripts"
            src={url}
            title={`${t('HTML 原型沙箱预览')}：${title}`}
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="ga-compare-fallback" role="alert">
            {t('原型地址不可用')}
          </div>
        )}
      </article>
    );
  }

  const canOpenWindow =
    isSafeGoalArtifactUrl(url, goalId) && !/\.html?$/i.test(artifact.path.trim());
  return (
    <article className="ga-compare-item">
      {head}
      <div className="ga-compare-file">
        <span className="ga-kind-badge">
          {artifact.kind === 'document' ? t('文档') : t('文件')}
        </span>
        {canOpenWindow ? (
          <a className="ga-btn" href={url} target="_blank" rel="noopener noreferrer">
            {t('新窗口预览')}
          </a>
        ) : (
          <span className="ga-compare-item-note">{t('该文件类型不支持内联预览。')}</span>
        )}
      </div>
    </article>
  );
}

function CompareColumn({
  goalId,
  label,
  emptyText,
  artifacts,
  onOpenImage,
}: {
  goalId: string;
  label: string;
  emptyText: string;
  artifacts: GoalArtifactRef[];
  onOpenImage: (image: LightboxTarget) => void;
}) {
  return (
    <section className="ga-compare-col" aria-label={label}>
      <div className="ga-compare-col-head">
        <div className="ga-compare-col-title">{label}</div>
        <span className="ga-count">{artifacts.length}</span>
      </div>
      {artifacts.length === 0 ? (
        <div className="ga-compare-empty">{emptyText}</div>
      ) : (
        artifacts.map((artifact, index) => (
          <CompareArtifactItem
            key={`${artifact.id}-${artifact.path}-${index}`}
            goalId={goalId}
            artifact={artifact}
            onOpenImage={onOpenImage}
          />
        ))
      )}
    </section>
  );
}

export interface GoalArtifactCompareModalProps {
  open: boolean;
  goalId: string;
  criterionTitle?: string;
  baselineArtifacts: GoalArtifactRef[];
  evidenceArtifacts: GoalArtifactRef[];
  onClose: () => void;
}

export function GoalArtifactCompareModal({
  open,
  goalId,
  criterionTitle,
  baselineArtifacts,
  evidenceArtifacts,
  onClose,
}: GoalArtifactCompareModalProps) {
  useLang();
  const [lightbox, setLightbox] = useState<LightboxTarget | null>(null);

  useEffect(() => {
    if (!open) setLightbox(null);
  }, [open]);

  if (!open) return null;

  const trimmedTitle = criterionTitle?.trim();
  const title = trimmedTitle ? `${t('并排比对')} · ${trimmedTitle}` : t('并排比对');

  return (
    <>
      <ArtifactModalShell
        title={title}
        onClose={() => {
          if (lightbox) return;
          onClose();
        }}
        className="ga-modal-compare"
        bodyClassName="ga-compare-modal-body"
      >
        <div className="ga-compare-grid">
          <CompareColumn
            goalId={goalId}
            label={t('基准参考件')}
            emptyText={t('该验收标准未关联可用的基准参考件。')}
            artifacts={baselineArtifacts}
            onOpenImage={setLightbox}
          />
          <CompareColumn
            goalId={goalId}
            label={t('验收实测证据')}
            emptyText={t('该验收标准暂无实测证据件。')}
            artifacts={evidenceArtifacts}
            onOpenImage={setLightbox}
          />
        </div>
      </ArtifactModalShell>
      <GoalImageLightbox
        open={Boolean(lightbox)}
        src={lightbox?.src ?? null}
        title={lightbox?.title}
        path={lightbox?.path}
        note={lightbox?.note}
        onClose={() => setLightbox(null)}
      />
    </>
  );
}

/* ------------------------------------------------------------
   Criterion evidence strip
   ------------------------------------------------------------ */

export interface GoalCriterionCompareStripProps {
  goalId: string;
  criterion: GoalCriterion;
  references: GoalArtifactRef[];
}

export function GoalCriterionCompareStrip({
  goalId,
  criterion,
  references,
}: GoalCriterionCompareStripProps) {
  useLang();
  const [compareOpen, setCompareOpen] = useState(false);

  const referenceIds = useMemo(
    () => criterion.referenceIds ?? [],
    [criterion.referenceIds],
  );
  const evidenceArtifacts = useMemo<GoalArtifactRef[]>(() => {
    const declared = criterion.evidenceArtifacts ?? [];
    if (declared.length > 0) return declared;
    const legacyPath = criterion.evidencePath?.trim();
    if (!legacyPath) return [];
    return [
      {
        id: `${criterion.id}-evidence`,
        kind: inferGoalArtifactKind(legacyPath),
        path: legacyPath,
        title: criterion.title,
      },
    ];
  }, [
    criterion.evidenceArtifacts,
    criterion.evidencePath,
    criterion.id,
    criterion.title,
  ]);

  const baselineArtifacts = useMemo(() => {
    if (referenceIds.length === 0 || references.length === 0) return [];
    const byId = new Map(references.map((reference) => [reference.id, reference]));
    const resolved: GoalArtifactRef[] = [];
    const seen = new Set<string>();
    for (const id of referenceIds) {
      const reference = byId.get(id);
      if (reference && !seen.has(reference.id)) {
        seen.add(reference.id);
        resolved.push(reference);
      }
    }
    return resolved;
  }, [referenceIds, references]);

  const hasCompare = baselineArtifacts.length > 0 && evidenceArtifacts.length > 0;
  if (evidenceArtifacts.length === 0 && !hasCompare) return null;

  const baselineSummary = baselineArtifacts
    .map((reference) => reference.title?.trim() || reference.path)
    .join(' · ');

  return (
    <div className="ga-criterion-strip">
      {evidenceArtifacts.length > 0 && (
        <GoalArtifactGallery goalId={goalId} artifacts={evidenceArtifacts} compact />
      )}
      {hasCompare && (
        <div className="ga-compare-entry">
          <div className="ga-compare-entry-copy">
            <span className="ga-compare-entry-label">{t('基准参考件')}</span>
            <span className="ga-compare-entry-text" title={baselineSummary}>
              {baselineSummary}
            </span>
          </div>
          <button
            type="button"
            className="ga-btn ga-btn-primary"
            onClick={() => setCompareOpen(true)}
          >
            {t('并排比对')}
          </button>
        </div>
      )}
      {compareOpen && (
        <GoalArtifactCompareModal
          open
          goalId={goalId}
          criterionTitle={criterion.title}
          baselineArtifacts={baselineArtifacts}
          evidenceArtifacts={evidenceArtifacts}
          onClose={() => setCompareOpen(false)}
        />
      )}
    </div>
  );
}
