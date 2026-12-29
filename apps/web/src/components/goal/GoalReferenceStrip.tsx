import { useMemo, useState } from 'react';
import { GoalDocumentPreviewModal } from './GoalDocumentPreviewModal.tsx';
import { GoalLightboxModal } from './GoalLightboxModal.tsx';
import '../../styles/goal-surface-v2.css';

export interface GoalReferenceItem {
  id: string;
  kind: 'image' | 'html' | 'document';
  title: string;
  path: string;
  note?: string;
  url: string;
}

export interface GoalReferenceStripProps {
  title?: string;
  items: GoalReferenceItem[];
  onAdd?: () => void;
  onRemove?: (id: string) => void;
  defaultCollapsed?: boolean;
  compact?: boolean;
}

function withCacheBust(url: string, nonce: number): string {
  if (!nonce || url.startsWith('data:') || url.startsWith('blob:')) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}_r=${nonce}`;
}

export function GoalReferenceStrip({
  title = '基准参考件',
  items,
  onAdd,
  onRemove,
  defaultCollapsed = false,
  compact = false,
}: GoalReferenceStripProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const [retryMap, setRetryMap] = useState<Record<string, number>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [previewDoc, setPreviewDoc] = useState<GoalReferenceItem | null>(null);

  const images = useMemo(
    () => items.filter((item) => item.kind === 'image'),
    [items],
  );
  const docs = useMemo(
    () => items.filter((item) => item.kind !== 'image'),
    [items],
  );

  const lightboxItems = useMemo(
    () =>
      images.map((img) => ({
        src: withCacheBust(img.url, retryMap[img.id] ?? 0),
        title: img.title,
        subtitle: img.note,
        rawPath: img.path,
      })),
    [images, retryMap],
  );

  const summaryParts: string[] = [];
  if (images.length > 0) summaryParts.push(`图片 ${images.length}`);
  if (docs.length > 0) summaryParts.push(`文档 ${docs.length}`);
  const summaryLabel = summaryParts.length > 0 ? summaryParts.join(' · ') : '0 项';

  const handleRetryImage = (id: string) => {
    setFailedImages((prev) => ({ ...prev, [id]: false }));
    setRetryMap((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
  };

  if (items.length === 0 && !onAdd) return null;

  return (
    <section className={`gsv2-strip${compact ? ' is-compact' : ''}`}>
      <div className="gsv2-strip-head">
        <button
          type="button"
          className="gsv2-strip-toggle"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((prev) => !prev)}
        >
          <svg
            className={`gsv2-chevron${collapsed ? '' : ' is-open'}`}
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M6 4l4 4-4 4"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span>{title}</span>
          <span className="gsv2-badge gsv2-badge-count">{summaryLabel}</span>
        </button>

        {onAdd && (
          <button
            type="button"
            className="gsv2-btn gsv2-btn-sm"
            onClick={onAdd}
          >
            + 添加参考件
          </button>
        )}
      </div>

      {!collapsed && items.length > 0 && (
        <div className="gsv2-strip-body">
          {images.length > 0 && (
            <div className="gsv2-gallery" role="list" aria-label="图片附件">
              {images.map((img, idx) => {
                const isFailed = Boolean(failedImages[img.id]);
                const src = withCacheBust(img.url, retryMap[img.id] ?? 0);

                return (
                  <div key={img.id} className="gsv2-img-card" role="listitem">
                    {isFailed ? (
                      <div className="gsv2-img-fallback">
                        <span>图片加载失败</span>
                        <button
                          type="button"
                          className="gsv2-btn gsv2-btn-sm"
                          onClick={() => handleRetryImage(img.id)}
                        >
                          重试
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="gsv2-img-btn"
                        title={img.title}
                        onClick={() => setLightboxIndex(idx)}
                      >
                        <div className="gsv2-img-frame">
                          <img
                            key={src}
                            src={src}
                            alt={img.title}
                            loading="lazy"
                            onError={() =>
                              setFailedImages((prev) => ({ ...prev, [img.id]: true }))
                            }
                          />
                        </div>
                      </button>
                    )}

                    <div className="gsv2-img-meta">
                      <span className="gsv2-img-title" title={img.path || img.title}>
                        {img.title}
                      </span>
                      {onRemove && (
                        <button
                          type="button"
                          className="gsv2-card-remove"
                          title="移除参考件"
                          aria-label={`移除 ${img.title}`}
                          onClick={() => onRemove(img.id)}
                        >
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <path
                              d="M4 4l8 8M12 4l-8 8"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {docs.length > 0 && (
            <div className="gsv2-doc-grid" role="list" aria-label="文档与 HTML 附件">
              {docs.map((doc) => {
                const subText = doc.note || doc.path;
                return (
                  <div
                    key={doc.id}
                    role="listitem"
                    tabIndex={0}
                    className="gsv2-doc-row"
                    onClick={() => setPreviewDoc(doc)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setPreviewDoc(doc);
                      }
                    }}
                  >
                    <div className="gsv2-doc-row-main">
                      <span className="gsv2-badge">
                        {doc.kind === 'html' ? 'HTML' : '文档'}
                      </span>
                      <div className="gsv2-doc-row-text">
                        <span className="gsv2-doc-row-title" title={doc.title}>
                          {doc.title}
                        </span>
                        {subText && (
                          <span className="gsv2-doc-row-note" title={doc.path || subText}>
                            {subText}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="gsv2-doc-row-actions">
                      <button
                        type="button"
                        className="gsv2-btn gsv2-btn-sm"
                        onClick={(event) => {
                          event.stopPropagation();
                          setPreviewDoc(doc);
                        }}
                      >
                        预览
                      </button>
                      {onRemove && (
                        <button
                          type="button"
                          className="gsv2-card-remove"
                          title="移除参考件"
                          aria-label={`移除 ${doc.title}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            onRemove(doc.id);
                          }}
                        >
                          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <path
                              d="M4 4l8 8M12 4l-8 8"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <GoalLightboxModal
        open={lightboxIndex !== null}
        items={lightboxItems}
        initialIndex={lightboxIndex ?? 0}
        onClose={() => setLightboxIndex(null)}
      />

      <GoalDocumentPreviewModal
        open={previewDoc !== null}
        title={previewDoc?.title ?? ''}
        path={previewDoc?.path ?? ''}
        url={previewDoc?.url ?? ''}
        kind={previewDoc?.kind === 'html' ? 'html' : 'document'}
        note={previewDoc?.note}
        onClose={() => setPreviewDoc(null)}
      />
    </section>
  );
}
