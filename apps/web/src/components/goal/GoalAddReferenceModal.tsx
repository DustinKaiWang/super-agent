import { useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import '../../styles/goal-surface-v2.css';

export interface GoalAddReferenceModalProps {
  open: boolean;
  submitting?: boolean;
  onClose: () => void;
  onUploadFile: (payload: { file: File; label?: string; note?: string }) => Promise<void>;
  onAddPath: (payload: { path: string; label?: string; note?: string }) => Promise<void>;
}

const ACCEPT_EXTENSIONS =
  'image/*,.pdf,.md,.txt,.csv,.json,.yaml,.yml,.xml,.html,.htm,.ts,.tsx,.js,.jsx,.css,.sql,.log';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileBadge(file: File): string {
  const ext = file.name.split('.').pop()?.toUpperCase();
  return ext && ext.length <= 5 ? ext : 'FILE';
}

export function GoalAddReferenceModal({
  open,
  submitting = false,
  onClose,
  onUploadFile,
  onAddPath,
}: GoalAddReferenceModalProps) {
  const [mode, setMode] = useState<'upload' | 'path'>('upload');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [pathValue, setPathValue] = useState('');
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!selectedFile || !selectedFile.type.startsWith('image/')) {
      setPreviewUrl(null);
      return;
    }
    const objectUrl = URL.createObjectURL(selectedFile);
    setPreviewUrl(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
    };
  }, [selectedFile]);

  useEffect(() => {
    if (!open) return;
    setMode('upload');
    setSelectedFile(null);
    setDragging(false);
    setPathValue('');
    setLabel('');
    setNote('');
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  const handleSelectFile = (file: File | null) => {
    setError(null);
    setSelectedFile(file);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    if (file) handleSelectFile(file);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);
    const trimmedLabel = label.trim() || undefined;
    const trimmedNote = note.trim() || undefined;

    try {
      if (mode === 'upload') {
        if (!selectedFile) {
          setError('请先选择或拖入要上传的文件。');
          return;
        }
        await onUploadFile({ file: selectedFile, label: trimmedLabel, note: trimmedNote });
      } else {
        const trimmedPath = pathValue.trim();
        if (!trimmedPath) {
          setError('请输入仓库相对路径或本地文件路径。');
          return;
        }
        await onAddPath({ path: trimmedPath, label: trimmedLabel, note: trimmedNote });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加参考件失败，请重试。');
    }
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="gsv2-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="添加参考件"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <form
        className="gsv2-modal gsv2-modal-add"
        onSubmit={handleSubmit}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="gsv2-header">
          <div className="gsv2-header-left">
            <h3 className="gsv2-header-title">添加参考件</h3>
          </div>
          <div className="gsv2-header-actions">
            <button
              type="button"
              className="gsv2-icon-btn"
              title="关闭 (Esc)"
              aria-label="关闭"
              disabled={submitting}
              onClick={onClose}
            >
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </div>

        <div className="gsv2-body">
          <div className="gsv2-tabs" role="tablist" aria-label="添加方式">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'upload'}
              className={`gsv2-tab${mode === 'upload' ? ' is-active' : ''}`}
              onClick={() => { setMode('upload'); setError(null); }}
            >
              上传文件
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'path'}
              className={`gsv2-tab${mode === 'path' ? ' is-active' : ''}`}
              onClick={() => { setMode('path'); setError(null); }}
            >
              填写路径
            </button>
          </div>

          <div className="gsv2-form">
            {mode === 'upload' ? (
              <>
                <input
                  ref={inputRef}
                  type="file"
                  accept={ACCEPT_EXTENSIONS}
                  hidden
                  onChange={(event) => {
                    handleSelectFile(event.target.files?.[0] ?? null);
                    event.target.value = '';
                  }}
                />
                {selectedFile ? (
                  <div className="gsv2-file-preview">
                    {previewUrl ? (
                      <img className="gsv2-file-thumb" src={previewUrl} alt={selectedFile.name} />
                    ) : (
                      <div className="gsv2-file-icon-box">{getFileBadge(selectedFile)}</div>
                    )}
                    <div className="gsv2-file-info">
                      <div className="gsv2-file-name" title={selectedFile.name}>{selectedFile.name}</div>
                      <div className="gsv2-file-size">{formatBytes(selectedFile.size)}</div>
                    </div>
                    <button
                      type="button"
                      className="gsv2-btn gsv2-btn-sm gsv2-btn-ghost"
                      disabled={submitting}
                      onClick={() => handleSelectFile(null)}
                    >
                      更换
                    </button>
                  </div>
                ) : (
                  <div
                    role="button"
                    tabIndex={0}
                    className={`gsv2-dropzone${dragging ? ' is-dragging' : ''}`}
                    onClick={() => inputRef.current?.click()}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        inputRef.current?.click();
                      }
                    }}
                    onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={handleDrop}
                  >
                    <div>拖入文件到此处，或点击选择</div>
                    <div className="gsv2-dropzone-hint">支持图片、PDF、Markdown、HTML、CSV、JSON 及代码文件</div>
                  </div>
                )}
              </>
            ) : (
              <div className="gsv2-field">
                <label className="gsv2-label" htmlFor="gsv2-ref-path">文件路径</label>
                <input
                  id="gsv2-ref-path"
                  className="gsv2-input gsv2-input-mono"
                  type="text"
                  value={pathValue}
                  onChange={(event) => setPathValue(event.target.value)}
                  placeholder="例如：docs/design/home.png 或 C:/refs/spec.md"
                  autoComplete="off"
                />
              </div>
            )}

            <div className="gsv2-field">
              <label className="gsv2-label" htmlFor="gsv2-ref-label">显示名称（可选）</label>
              <input
                id="gsv2-ref-label"
                className="gsv2-input"
                type="text"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder="用于在画廊与列表中更直观地识别"
              />
            </div>

            <div className="gsv2-field">
              <label className="gsv2-label" htmlFor="gsv2-ref-note">说明（可选）</label>
              <textarea
                id="gsv2-ref-note"
                className="gsv2-textarea"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="简要备注该参考件的用途或对比要点"
              />
            </div>

            {error && <div className="gsv2-error-box" role="alert">{error}</div>}
          </div>
        </div>

        <div className="gsv2-footer">
          <button type="button" className="gsv2-btn gsv2-btn-ghost" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="gsv2-btn gsv2-btn-primary" disabled={submitting}>
            {submitting ? '提交中…' : mode === 'upload' ? '上传并添加' : '添加参考件'}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
