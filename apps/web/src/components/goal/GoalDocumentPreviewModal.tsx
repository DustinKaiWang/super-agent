import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import '../../styles/goal-surface-v2.css';

const MAX_DISPLAY_CHARS = 240_000;

export interface GoalDocumentPreviewModalProps {
  open: boolean;
  title: string;
  path: string;
  url: string;
  kind: 'document' | 'html';
  note?: string;
  onClose: () => void;
}

export function GoalDocumentPreviewModal({
  open,
  title,
  path,
  url,
  kind,
  note,
  onClose,
}: GoalDocumentPreviewModalProps) {
  const [content, setContent] = useState<string>('');
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [pathCopied, setPathCopied] = useState(false);
  const [contentCopied, setContentCopied] = useState(false);

  const loadDocument = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError(null);
    setTruncated(false);
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const text = await response.text();
      if (text.length > MAX_DISPLAY_CHARS) {
        setContent(text.slice(0, MAX_DISPLAY_CHARS));
        setTruncated(true);
      } else {
        setContent(text);
      }
    } catch (err) {
      if (signal.aborted) return;
      const msg = err instanceof Error ? err.message : '未知错误';
      setError(`读取内容失败（${msg}）`);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    if (!open || kind !== 'document') return;
    const controller = new AbortController();
    void loadDocument(controller.signal);
    return () => controller.abort();
  }, [open, kind, loadDocument, retryNonce]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setPathCopied(true);
      window.setTimeout(() => setPathCopied(false), 1600);
    } catch {
      /* ignore clipboard denial */
    }
  };

  const handleCopyContent = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setContentCopied(true);
      window.setTimeout(() => setContentCopied(false), 1600);
    } catch {
      /* ignore clipboard denial */
    }
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="gsv2-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className="gsv2-modal gsv2-modal-doc"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gsv2-header">
          <div className="gsv2-header-left">
            <span className="gsv2-badge">
              {kind === 'html' ? 'HTML' : '文档'}
            </span>
            <h3 className="gsv2-header-title" title={title}>
              {title}
            </h3>
            {path && (
              <button
                type="button"
                className={`gsv2-path-btn${pathCopied ? ' is-copied' : ''}`}
                title={pathCopied ? `已复制：${path}` : `点击复制路径：${path}`}
                aria-label="复制文件路径"
                onClick={handleCopyPath}
              >
                {pathCopied ? (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M3.5 8.5L6.5 11.5L12.5 4.5"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M6.5 9.5l3-3M5.5 7.5L4 9a2.12 2.12 0 103 3l1.5-1.5M10.5 8.5L12 7a2.12 2.12 0 10-3-3L7.5 5.5"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </button>
            )}
          </div>
          <div className="gsv2-header-actions">
            {kind === 'document' && (
              <button
                type="button"
                className="gsv2-btn gsv2-btn-ghost"
                disabled={loading || !content}
                onClick={handleCopyContent}
              >
                {contentCopied ? '已复制内容' : '复制内容'}
              </button>
            )}
            <a
              className="gsv2-btn gsv2-btn-ghost"
              href={url}
              target="_blank"
              rel="noopener noreferrer"
            >
              新窗口打开
            </a>
            <button
              type="button"
              className="gsv2-icon-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
              onClick={onClose}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M4 4l8 8M12 4l-8 8"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          </div>
        </div>

        <div className="gsv2-doc-body">
          {kind === 'html' ? (
            <iframe
              className="gsv2-doc-iframe"
              title={title}
              src={url}
              sandbox="allow-scripts"
            />
          ) : loading ? (
            <div className="gsv2-doc-state">正在加载文档内容…</div>
          ) : error ? (
            <div className="gsv2-doc-state" role="alert">
              <div>{error}</div>
              <button
                type="button"
                className="gsv2-btn"
                onClick={() => setRetryNonce((n) => n + 1)}
              >
                重试
              </button>
            </div>
          ) : (
            <>
              {truncated && (
                <div className="gsv2-doc-notice">
                  文件体积较大，已截取前 {MAX_DISPLAY_CHARS.toLocaleString()} 个字符预览；可点击右上角「新窗口打开」查看完整内容。
                </div>
              )}
              <div className="gsv2-doc-reader">
                <pre className="gsv2-doc-pre">{content || '（文件内容为空）'}</pre>
              </div>
            </>
          )}
        </div>

        {note && (
          <div className="gsv2-doc-note-bar" title={note}>
            {note}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
