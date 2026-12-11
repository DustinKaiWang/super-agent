import { PelicanMascot } from './PelicanMascot.tsx';
import { t, useLang } from '../i18n/index.ts';

interface GlobalChatEntryProps {
  /** Highlights the entry when the global workspace is the active view. */
  active: boolean;
  /** Shows the warm-orange breathing dot while the global Commander is running. */
  running: boolean;
  onClick: () => void;
}

/**
 * Pelican-themed global-chat entry: a compact, left-aligned single card pinned
 * between the brand bar and the project list. It opens the built-in project-less
 * workspace where scattered work is triaged before being routed to a real
 * project's Commander (with the user's confirmation).
 */
export function GlobalChatEntry({ active, running, onClick }: GlobalChatEntryProps) {
  useLang();
  return (
    <button
      type="button"
      className={`global-chat-entry ${active ? 'active' : ''}`}
      aria-current={active ? 'page' : undefined}
      title={t('鹈鹕 · 你的个人助理')}
      onClick={onClick}
    >
      <span className="gce-logo" aria-hidden="true">
        <PelicanMascot size={36} />
      </span>
      <span className="gce-main">
        <span className="gce-title">{t('鹈鹕')}</span>
        <span className="gce-sub">{t('你的个人助理')}</span>
      </span>
      {running && <span className="gce-running" title={t('运行中')} aria-label={t('运行中')} />}
    </button>
  );
}
