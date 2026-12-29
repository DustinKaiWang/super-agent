import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import '../../styles/goal-surface-v2.css';

export interface GoalLightboxItem {
  src: string;
  title: string;
  subtitle?: string;
  rawPath?: string;
}

export interface GoalLightboxModalProps {
  open: boolean;
  items: GoalLightboxItem[];
  initialIndex: number;
  onClose: () => void;
}

function appendCacheBust(url: string, nonce: number): string {
  if (!nonce || url.startsWith('data:') || url.startsWith('blob:')) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_r=${nonce}`;
}

export function GoalLightboxModal({
  open,
  items,
  initialIndex,
  onClose,
}: GoalLightboxModalProps) {
  const [index, setIndex] = useState(initialIndex);
  const [zoomed, setZoomed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [copied, setCopied] = useState(false);

  const total = items.length;
  const safeIndex = total > 0 ? Math.min(total - 1, Math.max(0, index)) : 0;
  const current = total > 0 ? items[safeIndex] : null;

  useEffect(() => {
    if (!open) return;
    setIndex(Math.min(Math.max(0, items.length - 1), Math.max(0, initialIndex)));
    setZoomed(false);
    setFailed(false);
    setRetryNonce(0);
    setCopied(false);
  }, [open, initialIndex, items.length]);

  useEffect(() => {
    setZoomed(false);
    setFailed(false);
    setRetryNonce(0);
    setCopied(false);
  }, [safeIndex]);

  const step = useCallback(
    (delta: number) => {
      if (total <= 1) return;
      setIndex((prev) => (prev + delta + total) % total);
    },
    [total],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft' && total > 1) {
        event.preventDefault();
        step(-1);
      } else if (event.key === 'ArrowRight' && total > 1) {
        event.preventDefault();
        step(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, step, total]);

  const handleCopyPath = async () => {
    const text = current?.rawPath || current?.src;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore clipboard denial */
    }
  };

  if (!open || !current || typeof document === 'undefined') return null;

  const displaySrc = appendCacheBust(current.src, retryNonce);
  const pathText = current.rawPath || '';

  return createPortal(
    <div
      className="gsv2-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={current.title || '图片预览'}
      onClick={onClose}
    >
      <div
        className="gsv2-modal gsv2-modal-lightbox"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gsv2-header">
          <div className="gsv2-header-left">
            <span className="gsv2-counter">
              第 {safeIndex + 1} / {total} 张
            </span>
            <h3 className="gsv2-header-title" title={current.title}>
              {current.title}
            </h3>
          </div>
          <div className="gsv2-header-actions">
            <button
              type="button"
              className="gsv2-btn gsv2-btn-ghost"
              onClick={() => setZoomed((prev) => !prev)}
            >
              {zoomed ? '适应窗口' : '1:1 缩放'}
            </button>
            <a
              className="gsv2-btn gsv2-btn-ghost"
              href={current.src}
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

        <div className={`gsv2-lb-stage${zoomed ? ' is-zoomed' : ''}`}>
          {total > 1 && (
            <>
              <button
                type="button"
                className="gsv2-lb-nav gsv2-lb-prev"
                title="上一张 (←)"
                aria-label="上一张"
                onClick={() => step(-1)}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M10 3.5L5.5 8 10 12.5"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className="gsv2-lb-nav gsv2-lb-next"
                title="下一张 (→)"
                aria-label="下一张"
                onClick={() => step(1)}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path
                    d="M6 3.5L10.5 8 6 12.5"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </>
          )}

          {failed ? (
            <div className="gsv2-doc-state" role="alert">
              <div>图片加载失败，请检查文件是否仍存在或网络是否可达。</div>
              <button
                type="button"
                className="gsv2-btn"
                onClick={() => {
                  setFailed(false);
                  setRetryNonce((n) => n + 1);
                }}
              >
                重试
              </button>
            </div>
          ) : (
            <img
              key={displaySrc}
              className={`gsv2-lb-img${zoomed ? ' is-zoomed' : ''}`}
              src={displaySrc}
              alt={current.title}
              draggable={false}
              onClick={() => setZoomed((prev) => !prev)}
              onError={() => setFailed(true)}
            />
          )}
        </div>

        {(pathText || current.subtitle) && (
          <div className="gsv2-lb-footer">
            <div className="gsv2-lb-path-wrap">
              {current.subtitle && (
                <div className="gsv2-lb-subtitle" title={current.subtitle}>
                  {current.subtitle}
                </div>
              )}
              {pathText && (
                <div className="gsv2-lb-path" title={pathText}>
                  {pathText}
                </div>
              )}
            </div>
            {pathText && (
              <button
                type="button"
                className="gsv2-btn gsv2-btn-sm"
                onClick={handleCopyPath}
              >
                {copied ? '已复制' : '复制路径'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
