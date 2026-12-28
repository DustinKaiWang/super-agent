import { useEffect, useState } from 'react';
import { t, useLang } from '../i18n/index.ts';
import { isLikelyDirectoryPath } from '../lib/markdown-links.ts';
import { platform } from '../platform.ts';
import { IconFolder } from './icons.tsx';

function InlineFileIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}

/**
 * Compact clickable chip for local paths (`file:///...`, Windows drive paths,
 * allowed POSIX absolute paths). In the desktop shell it opens directories in
 * Finder/Explorer or highlights files without ever executing them; in a plain
 * browser it copies the path with a brief confirmation.
 */
export function InlineFileChip({
  text,
  path,
  lineRange,
  inCode = false,
  className = '',
}: {
  text: string;
  path: string;
  lineRange?: string;
  inCode?: boolean;
  className?: string;
}) {
  useLang();
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const id = window.setTimeout(() => setState('idle'), 1400);
    return () => window.clearTimeout(id);
  }, [state]);

  const isDir = !lineRange && isLikelyDirectoryPath(path);
  const fullPath = lineRange ? `${path}:${lineRange}` : path;
  const actionHint = platform.isDesktop
    ? isDir
      ? t('在文件夹中打开')
      : t('在文件夹中显示')
    : t('点击复制路径');
  const okHint = platform.isDesktop
    ? isDir
      ? t('已在文件夹中打开')
      : t('已在文件夹中显示')
    : t('已复制路径');
  const title = state === 'ok' ? `${fullPath} · ${okHint}` : `${fullPath} · ${actionHint}`;

  const classes = [
    'inline-file-chip',
    isDir ? 'is-dir' : 'is-file',
    inCode ? 'is-in-code' : '',
    `is-${state}`,
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <button
      type="button"
      className={classes}
      title={title}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void platform.revealInFolder(path).then((ok) => setState(ok ? 'ok' : 'fail'));
      }}
    >
      <span className="inline-file-chip-icon" aria-hidden="true">
        {isDir ? <IconFolder size={12} /> : <InlineFileIcon size={12} />}
      </span>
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
