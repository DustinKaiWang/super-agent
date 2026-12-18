import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { platform } from '../platform.ts';
import { PelicanMascot } from './PelicanMascot.tsx';
import './quick-entry.css';

const MIN_HEIGHT = 96;
const MAX_HEIGHT = 560;
const MAX_TEXTAREA_HEIGHT = 132;

/** Quick-entry is a single-line-styled composer: no hint copy, just the brand line. */
const PLACEHOLDER = '鹈鹕等候差遣';

export type QuickEntryKeyAction = 'send' | 'newline' | 'ignore';

export interface QuickEntryKeyEventLike {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * Enter hands the draft to the main window; Shift+Enter keeps the native
 * newline; IME composition and every other key stay untouched.
 */
export function resolveQuickEntryKeyAction(event: QuickEntryKeyEventLike): QuickEntryKeyAction {
  if (event.isComposing || event.keyCode === 229) return 'ignore';
  if (event.key !== 'Enter') return 'ignore';
  return event.shiftKey ? 'newline' : 'send';
}

/** Empty / whitespace-only input never leaves the floating window. */
export function normalizeHandoffText(raw: string): string | null {
  const text = raw.trim();
  return text.length > 0 ? text : null;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function QuickEntryApp() {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = useRef('');
  const sendingRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const lastRequestedHeightRef = useRef(0);

  const showNotice = useCallback((message: string | null) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(message);
    if (message) {
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice(null);
      }, 3200);
    }
  }, []);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    document.documentElement.classList.add('quick-entry-mode');
    document.body.classList.add('quick-entry-mode');
    return () => {
      document.documentElement.classList.remove('quick-entry-mode');
      document.body.classList.remove('quick-entry-mode');
    };
  }, []);

  const focusInput = useCallback((select = false) => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    if (select) el.select();
  }, []);

  const reportHeight = useCallback((height: number) => {
    const next = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height)));
    if (next === lastRequestedHeightRef.current) return;
    lastRequestedHeightRef.current = next;
    platform.resizeQuickEntry(next);
  }, []);

  const resizeQuickEntry = useCallback(() => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const card = cardRef.current;
        if (!card) return;
        reportHeight(card.getBoundingClientRect().height);
      });
    });
  }, [reportHeight]);

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const schedule = () => {
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        const card = cardRef.current;
        if (!card) return;
        reportHeight(card.getBoundingClientRect().height);
      }, 48);
    };
    schedule();
    if (typeof ResizeObserver === 'undefined') return () => undefined;
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
    };
  }, [reportHeight]);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(MAX_TEXTAREA_HEIGHT, Math.max(26, el.scrollHeight));
    el.style.height = `${next}px`;
  }, []);

  useLayoutEffect(() => {
    resizeTextarea();
    resizeQuickEntry();
  }, [input, resizeQuickEntry, resizeTextarea]);

  useEffect(() => {
    const handler = () => {
      focusInput();
      resizeQuickEntry();
    };
    return platform.onQuickEntryShow(handler);
  }, [focusInput, resizeQuickEntry]);

  const handleSend = useCallback(async () => {
    if (sendingRef.current) return;
    const text = normalizeHandoffText(inputRef.current);
    if (!text) return;

    sendingRef.current = true;
    setSending(true);
    setNotice(null);
    try {
      // apps/web 侧 QuickEntryOpenPelicanPayload 尚未声明 `text`（desktop 主进程已支持），
      // 绑定到变量以绕开新鲜字面量的多余属性检查。
      const payload: { draft?: string; text?: string } = { text };
      await platform.openPelicanInMain(payload);
      setInput('');
      inputRef.current = '';
    } catch (error) {
      showNotice(getErrorMessage(error));
    } finally {
      sendingRef.current = false;
      setSending(false);
      focusInput();
    }
  }, [focusInput, showNotice]);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      const action = resolveQuickEntryKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.keyCode,
      });
      if (action !== 'send') return;
      event.preventDefault();
      void handleSend();
    },
    [handleSend],
  );

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        platform.hideQuickEntry();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const canSend = !sending && input.trim().length > 0;

  return (
    <div className="qe-root">
      <div className="qe-card" ref={cardRef}>
        {notice && (
          <div className="qe-notice" role="status">
            <span className="qe-notice-text">{notice}</span>
            <button
              type="button"
              className="qe-notice-close"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              ×
            </button>
          </div>
        )}

        <div className="qe-composer">
          <span className="qe-mascot" aria-hidden="true">
            <PelicanMascot size={28} />
          </span>
          <textarea
            ref={textareaRef}
            className="qe-textarea"
            rows={1}
            value={input}
            autoFocus
            spellCheck={false}
            placeholder={PLACEHOLDER}
            onChange={(event) => {
              setInput(event.target.value);
              inputRef.current = event.target.value;
            }}
            onKeyDown={handleKeyDown}
            aria-label={PLACEHOLDER}
          />
          <button
            type="button"
            className="qe-send"
            title="发送"
            aria-label="发送"
            disabled={!canSend}
            onClick={() => void handleSend()}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
