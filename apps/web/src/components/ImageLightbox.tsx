import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { t, useLang } from '../i18n/index.ts';
import { stepImageIndex, type ImagePreviewItem } from '../lib/image-preview.ts';
import { IconChevronRight, IconClose } from './icons.tsx';

interface ImageLightboxProps {
  images: ImagePreviewItem[];
  index: number;
  onClose: () => void;
  onIndexChange?: (index: number) => void;
}

export function ImageLightbox({ images, index, onClose, onIndexChange }: ImageLightboxProps) {
  useLang();
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const total = images.length;
  const activeIndex = total > 0 ? Math.min(total - 1, Math.max(0, index)) : -1;
  const current = activeIndex >= 0 ? images[activeIndex] : null;
  const canNavigate = total > 1 && Boolean(onIndexChange);
  const currentSrc = current?.src ?? null;

  useEffect(() => {
    setFailedSrc(null);
  }, [currentSrc]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowLeft' && total > 1 && onIndexChange) {
        event.preventDefault();
        onIndexChange(stepImageIndex(activeIndex, -1, total));
      } else if (event.key === 'ArrowRight' && total > 1 && onIndexChange) {
        event.preventDefault();
        onIndexChange(stepImageIndex(activeIndex, 1, total));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, onClose, onIndexChange, total]);

  if (!current || typeof document === 'undefined') return null;

  const failed = failedSrc === current.src;
  const label = current.name || t('预览');
  const stopClick = (event: ReactMouseEvent<HTMLElement>) => event.stopPropagation();
  const step = (delta: number) => {
    if (!onIndexChange || total <= 1) return;
    onIndexChange(stepImageIndex(activeIndex, delta, total));
  };

  return createPortal(
    <div
      className="img-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={t('预览')}
      onClick={onClose}
    >
      <button
        type="button"
        className="img-lightbox-btn img-lightbox-close"
        title={t('关闭 (Esc)')}
        aria-label={t('关闭')}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <IconClose size={18} />
      </button>

      {canNavigate && (
        <>
          <button
            type="button"
            className="img-lightbox-btn img-lightbox-nav img-lightbox-prev"
            title={t('上一张')}
            aria-label={t('上一张')}
            onClick={(event) => {
              event.stopPropagation();
              step(-1);
            }}
          >
            <IconChevronRight size={20} />
          </button>
          <button
            type="button"
            className="img-lightbox-btn img-lightbox-nav img-lightbox-next"
            title={t('下一张')}
            aria-label={t('下一张')}
            onClick={(event) => {
              event.stopPropagation();
              step(1);
            }}
          >
            <IconChevronRight size={20} />
          </button>
        </>
      )}

      {failed ? (
        <div className="img-lightbox-error" role="alert" onClick={stopClick}>
          <div className="img-lightbox-error-title">{t('图片加载失败')}</div>
          <div className="img-lightbox-error-name" title={current.name || undefined}>
            {current.name || t('未知文件')}
          </div>
        </div>
      ) : (
        <img
          key={current.src}
          className="img-lightbox-image"
          src={current.src}
          alt={label}
          draggable={false}
          style={{
            maxWidth: '90vw',
            maxHeight: 'calc(84vh - var(--desktop-titlebar-height, 0px))',
            width: 'auto',
            height: 'auto',
            objectFit: 'contain',
            display: 'block',
          }}
          onClick={stopClick}
          onError={() => setFailedSrc(current.src)}
        />
      )}

      {total > 1 && (
        <div className="img-lightbox-meta" onClick={stopClick}>
          {activeIndex + 1} / {total}
        </div>
      )}
    </div>,
    document.body,
  );
}