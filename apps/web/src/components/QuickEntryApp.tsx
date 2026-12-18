import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { GLOBAL_PROJECT_ID, type ImageAttachment, type SessionEvent } from '@super-agent/protocol';
import { api, connectWs } from '../api.ts';
import { platform } from '../platform.ts';
import { PelicanMascot } from './PelicanMascot.tsx';
import './quick-entry.css';

const MIN_HEIGHT = 88;
const MAX_HEIGHT = 560;

interface LocalAttachment {
  localId: string;
  name: string;
  previewUrl: string;
  uploading: boolean;
  attachment?: ImageAttachment;
}

interface SessionSnapshot {
  id: string;
  status: string;
}

interface ThreadItem {
  kind: 'user' | 'assistant' | 'tool' | 'error' | 'divider';
  id: string;
  text: string;
  attachments?: ImageAttachment[];
  tool?: string;
  toolStatus?: 'running' | 'done' | 'error';
  interrupted?: boolean;
}

interface OptimisticMessage {
  key: string;
  text: string;
  attachments: ImageAttachment[];
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildThreadItems(events: SessionEvent[]): ThreadItem[] {
  const items: ThreadItem[] = [];
  const toolIndexByCallId = new Map<string, number>();

  for (const event of events) {
    if (event.type === 'user_msg' || event.type === 'commander_dispatch') {
      const attachments = Array.isArray(event.payload.attachments)
        ? (event.payload.attachments as ImageAttachment[]).filter(
            (item) => item && typeof item.url === 'string',
          )
        : [];
      items.push({
        kind: 'user',
        id: event.id,
        text: String(event.payload.text ?? ''),
        attachments,
      });
      continue;
    }

    if (event.type === 'assistant_msg') {
      const text = String(event.payload.text ?? '').trim();
      if (!text) continue;
      items.push({
        kind: 'assistant',
        id: event.id,
        text,
        interrupted:
          event.interrupted === true ||
          (event.payload as { interrupted?: unknown }).interrupted === true,
      });
      continue;
    }

    if (event.type === 'tool_call') {
      const callId = String(event.payload.callId ?? event.id);
      const tool = String(event.payload.tool ?? 'Tool');
      toolIndexByCallId.set(callId, items.length);
      items.push({
        kind: 'tool',
        id: event.id,
        text: tool,
        tool,
        toolStatus: 'running',
      });
      continue;
    }

    if (event.type === 'tool_result') {
      const callId = String(event.payload.callId ?? '');
      const idx = toolIndexByCallId.get(callId);
      if (idx !== undefined) {
        const prev = items[idx];
        if (prev && prev.kind === 'tool') {
          items[idx] = {
            ...prev,
            toolStatus: event.payload.isError ? 'error' : 'done',
          };
        }
      }
      continue;
    }

    if (event.type === 'error') {
      const code = String(event.payload.code ?? 'ERROR');
      const message = String(event.payload.message ?? code);
      items.push({
        kind: 'error',
        id: event.id,
        text: code === 'CANCELLED' ? '已停止生成' : `${code} · ${message}`,
      });
      continue;
    }

    if (event.type === 'divider') {
      const text = event.dividerText || String(event.payload.text ?? '');
      if (text) {
        items.push({ kind: 'divider', id: event.id, text });
      }
    }
  }

  return items;
}

export function QuickEntryApp() {
  const [input, setInput] = useState('');
  const [session, setSession] = useState<SessionSnapshot | null>(null);
  const [sessionStatus, setSessionStatus] = useState('idle');
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [streamingText, setStreamingText] = useState('');
  const [optimistic, setOptimistic] = useState<OptimisticMessage[]>([]);
  const [pendingImages, setPendingImages] = useState<LocalAttachment[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [sending, setSending] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<SessionSnapshot | null>(null);
  const initPromiseRef = useRef<Promise<SessionSnapshot | null> | null>(null);
  const lastSeqRef = useRef(0);
  const suppressedSeqRef = useRef(0);
  const sendingRef = useRef(false);
  const resettingRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);
  const optimisticCounterRef = useRef(0);
  const pendingImagesRef = useRef<LocalAttachment[]>([]);
  const inputRef = useRef('');
  const resizeTimerRef = useRef<number | null>(null);
  const lastRequestedHeightRef = useRef(0);
  const initialEventsLoadedRef = useRef<string | null>(null);
  const newConversationRef = useRef<() => Promise<void>>(async () => undefined);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);
  useEffect(() => {
    pendingImagesRef.current = pendingImages;
  }, [pendingImages]);
  useEffect(() => {
    inputRef.current = input;
  }, [input]);

  const isRunning = sessionStatus === 'running' || sessionStatus === 'queued';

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
      for (const item of pendingImagesRef.current) URL.revokeObjectURL(item.previewUrl);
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

  const loadSession = useCallback(async (): Promise<SessionSnapshot | null> => {
    if (sessionRef.current) return sessionRef.current;
    if (initPromiseRef.current) return initPromiseRef.current;

    const promise = api
      .getGlobalProject()
      .then(({ commander }) => {
        const snapshot: SessionSnapshot = { id: commander.id, status: commander.status };
        sessionRef.current = snapshot;
        setSession(snapshot);
        setSessionStatus(String(commander.status));
        return snapshot;
      })
      .catch((error) => {
        showNotice(`鹈鹕助理未就绪：${getErrorMessage(error)}`);
        return null;
      })
      .finally(() => {
        initPromiseRef.current = null;
      });

    initPromiseRef.current = promise;
    return promise;
  }, [showNotice]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  const loadMissedEvents = useCallback(async (sid: string, expandOnFresh = false) => {
    try {
      const response = await api.getSessionEvents(sid, lastSeqRef.current);
      const fresh = response.events.filter(
        (event) => event.seq > lastSeqRef.current && event.seq > suppressedSeqRef.current,
      );
      if (fresh.length > 0) {
        lastSeqRef.current = Math.max(lastSeqRef.current, ...fresh.map((event) => event.seq));
        setEvents((prev) => {
          const seen = new Set(prev.map((event) => event.id));
          return [...prev, ...fresh.filter((event) => !seen.has(event.id))];
        });
        if (expandOnFresh) setExpanded(true);
      }
      setStreamingText(response.streamingText);
      if (response.streamingText) setExpanded(true);
    } catch {
      // Reconnect recovery is best-effort; the live socket stays authoritative.
    }
  }, []);

  useEffect(() => {
    const sid = session?.id;
    if (!sid || initialEventsLoadedRef.current === sid) return;
    initialEventsLoadedRef.current = sid;
    void loadMissedEvents(sid, false);
  }, [session, loadMissedEvents]);

  useEffect(() => {
    const unsubscribe = connectWs(
      (message) => {
        const sid = sessionRef.current?.id;
        if (message.type === 'session.updated') {
          if (message.session.role !== 'commander' || message.session.projectId !== GLOBAL_PROJECT_ID) {
            return;
          }
          const next = { id: message.session.id, status: message.session.status };
          if (sid && message.session.id !== sid) return;
          sessionRef.current = next;
          setSession(next);
          setSessionStatus(String(message.session.status));
          if (message.session.status !== 'running' && message.session.status !== 'queued') {
            setStreamingText('');
          }
          return;
        }

        if (sid && message.type === 'session.delta' && message.sessionId === sid) {
          setStreamingText((prev) => prev + message.text);
          setExpanded(true);
          return;
        }

        if (sid && message.type === 'session.event' && message.sessionId === sid) {
          const event = message.event;
          if (event.seq <= suppressedSeqRef.current) return;
          if (event.seq > lastSeqRef.current) lastSeqRef.current = event.seq;
          if (event.type === 'user_msg') {
            const text = String(event.payload.text ?? '');
            setOptimistic((prev) => {
              const idx = prev.findIndex((item) => item.text === text);
              if (idx < 0) return prev;
              return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
            });
          }
          if (event.type === 'assistant_msg' || event.type === 'error') {
            setStreamingText('');
          }
          setEvents((prev) => {
            if (prev.some((item) => item.id === event.id)) return prev;
            return [...prev, event];
          });
          setExpanded(true);
        }
      },
      () => {
        const sid = sessionRef.current?.id;
        if (sid) void loadMissedEvents(sid, true);
      },
    );

    return unsubscribe;
  }, [loadMissedEvents]);

  useEffect(() => {
    const handler = () => {
      focusInput();
      if (!sessionRef.current) {
        void loadSession().then((loaded) => {
          if (loaded) focusInput();
        });
      }
    };
    const unsubscribe = platform.onQuickEntryShow(handler);
    return unsubscribe;
  }, [focusInput, loadSession]);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const next = Math.min(132, Math.max(26, el.scrollHeight));
    el.style.height = `${next}px`;
  }, []);

  useLayoutEffect(() => {
    resizeTextarea();
  }, [input, resizeTextarea]);

  const reportHeight = useCallback((height: number) => {
    const next = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(height)));
    if (next === lastRequestedHeightRef.current) return;
    lastRequestedHeightRef.current = next;
    platform.resizeQuickEntry(next);
  }, []);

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

  const threadItems = useMemo(() => buildThreadItems(events), [events]);
  const hasConversation = threadItems.length > 0 || optimistic.length > 0 || streamingText.length > 0;
  const showThread = expanded;

  useEffect(() => {
    if (!showThread) return;
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [showThread, threadItems, optimistic, streamingText]);

  const resizeQuickEntry = useCallback(() => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const card = cardRef.current;
        if (!card) return;
        reportHeight(card.getBoundingClientRect().height);
      });
    });
  }, [reportHeight]);

  const addImageFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        if (!file.type.startsWith('image/')) continue;
        const localId = `qe_img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const previewUrl = URL.createObjectURL(file);
        const local: LocalAttachment = {
          localId,
          name: file.name || 'clipboard-image.png',
          previewUrl,
          uploading: true,
        };
        setPendingImages((prev) => [...prev, local]);
        resizeQuickEntry();
        void api
          .uploadImage(file)
          .then(({ attachment }) => {
            setPendingImages((prev) =>
              prev.map((item) =>
                item.localId === localId ? { ...item, uploading: false, attachment } : item,
              ),
            );
          })
          .catch((error) => {
            URL.revokeObjectURL(previewUrl);
            setPendingImages((prev) => prev.filter((item) => item.localId !== localId));
            showNotice(getErrorMessage(error));
            resizeQuickEntry();
          });
      }
    },
    [resizeQuickEntry, showNotice],
  );

  const removePendingImage = useCallback(
    (localId: string) => {
      const target = pendingImagesRef.current.find((item) => item.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      setPendingImages((prev) => prev.filter((item) => item.localId !== localId));
      resizeQuickEntry();
    },
    [resizeQuickEntry],
  );

  const handleSend = useCallback(async () => {
    if (sendingRef.current) return;
    const text = inputRef.current.trim();
    if (!text && pendingImagesRef.current.length === 0) return;
    if (pendingImagesRef.current.some((item) => item.uploading)) {
      showNotice('图片上传中，请稍候');
      return;
    }

    const active = sessionRef.current ?? (await loadSession());
    if (!active) return;

    const attachments = pendingImagesRef.current
      .map((item) => item.attachment)
      .filter((item): item is ImageAttachment => Boolean(item));

    const optimisticKey = `qe_local_${++optimisticCounterRef.current}`;
    const snapshotImages = pendingImagesRef.current;
    const optimisticMessage: OptimisticMessage = {
      key: optimisticKey,
      text,
      attachments,
    };

    sendingRef.current = true;
    setSending(true);
    setOptimistic((prev) => [...prev, optimisticMessage]);
    setInput('');
    inputRef.current = '';
    setPendingImages([]);
    pendingImagesRef.current = [];
    setExpanded(true);
    setNotice(null);
    resizeQuickEntry();

    try {
      const response = await api.sendMessage(
        active.id,
        text,
        attachments.length > 0 ? attachments : undefined,
      );
      for (const item of snapshotImages) URL.revokeObjectURL(item.previewUrl);
      if (response.queued) {
        showNotice('已加入队列，等待当前回复完成');
      }
    } catch (error) {
      setOptimistic((prev) => prev.filter((item) => item.key !== optimisticKey));
      setInput(text);
      inputRef.current = text;
      setPendingImages(snapshotImages);
      pendingImagesRef.current = snapshotImages;
      showNotice(getErrorMessage(error));
    } finally {
      sendingRef.current = false;
      setSending(false);
      resizeQuickEntry();
      focusInput();
    }
  }, [focusInput, loadSession, resizeQuickEntry, showNotice]);

  const handleStop = useCallback(async () => {
    const sid = sessionRef.current?.id;
    if (!sid) return;
    try {
      await api.cancelSession(sid);
    } catch (error) {
      showNotice(getErrorMessage(error));
    }
  }, [showNotice]);

  const handleNewConversation = useCallback(async () => {
    if (resettingRef.current) return;
    const sid = sessionRef.current?.id;
    if (!sid) {
      for (const item of pendingImagesRef.current) URL.revokeObjectURL(item.previewUrl);
      setPendingImages([]);
      pendingImagesRef.current = [];
      setEvents([]);
      setStreamingText('');
      setOptimistic([]);
      setExpanded(false);
      resizeQuickEntry();
      showNotice('已开始新对话');
      return;
    }

    resettingRef.current = true;
    setResetting(true);
    try {
      const response = await api.resetSessionContext(sid);
      if (response.event && response.event.seq > 0) {
        suppressedSeqRef.current = Math.max(suppressedSeqRef.current, response.event.seq);
        lastSeqRef.current = Math.max(lastSeqRef.current, response.event.seq);
      }
      for (const item of pendingImagesRef.current) URL.revokeObjectURL(item.previewUrl);
      setEvents([]);
      setStreamingText('');
      setOptimistic([]);
      setPendingImages([]);
      pendingImagesRef.current = [];
      setExpanded(false);
      setNotice(null);
      resizeQuickEntry();
      showNotice('已开始新对话');
      focusInput();
    } catch (error) {
      showNotice(`暂不能开始新对话：${getErrorMessage(error)}`);
    } finally {
      resettingRef.current = false;
      setResetting(false);
    }
  }, [focusInput, resizeQuickEntry, showNotice]);

  const handleCollapse = useCallback(() => {
    setExpanded(false);
    resizeQuickEntry();
  }, [resizeQuickEntry]);

  const handleOpenInMain = useCallback(() => {
    const draft = inputRef.current.trim();
    void platform.openPelicanInMain({ draft: draft || undefined });
  }, []);

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void handleSend();
      }
    },
    [handleSend],
  );

  useEffect(() => {
    newConversationRef.current = handleNewConversation;
  }, [handleNewConversation]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        platform.hideQuickEntry();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'n') {
        event.preventDefault();
        void newConversationRef.current();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  useEffect(() => {
    const handler = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length === 0) return;
      const hasText = Boolean(event.clipboardData.getData('text/plain'));
      if (!hasText) event.preventDefault();
      addImageFiles(imageFiles);
    };
    window.addEventListener('paste', handler);
    return () => window.removeEventListener('paste', handler);
  }, [addImageFiles]);

  const handleNoticeDismiss = useCallback(() => setNotice(null), []);

  return (
    <div className="qe-root">
      <div className="qe-card" ref={cardRef}>
        {showThread && (
          <div className="qe-thread" ref={threadRef} aria-live="polite">
            {hasConversation && (
              <span className="qe-thread-label">鹈鹕助理</span>
            )}
            {optimistic.map((message) => (
              <div className="qe-msg qe-msg-user" key={message.key}>
                {message.attachments.length > 0 && (
                  <div className="qe-msg-images">
                    {message.attachments.map((attachment) => (
                      <img
                        key={attachment.id}
                        className="qe-msg-image"
                        src={attachment.url}
                        alt={attachment.name}
                        title={attachment.name}
                      />
                    ))}
                  </div>
                )}
                {message.text && <span className="qe-msg-text">{message.text}</span>}
              </div>
            ))}
            {threadItems.map((item) => {
              if (item.kind === 'user') {
                return (
                  <div className="qe-msg qe-msg-user" key={item.id}>
                    {item.attachments && item.attachments.length > 0 && (
                      <div className="qe-msg-images">
                        {item.attachments.map((attachment) => (
                          <img
                            key={attachment.id}
                            className="qe-msg-image"
                            src={attachment.url}
                            alt={attachment.name}
                            title={attachment.name}
                          />
                        ))}
                      </div>
                    )}
                    {item.text && <span className="qe-msg-text">{item.text}</span>}
                  </div>
                );
              }
              if (item.kind === 'assistant') {
                return (
                  <div className="qe-msg qe-msg-assistant" key={item.id}>
                    <span className="qe-msg-text">{item.text}</span>
                    {item.interrupted && <span className="qe-msg-meta">已中断</span>}
                  </div>
                );
              }
              if (item.kind === 'tool') {
                return (
                  <div
                    className={`qe-tool-row qe-tool-${item.toolStatus ?? 'running'}`}
                    key={item.id}
                    title={item.tool}
                  >
                    <span className="qe-tool-dot" aria-hidden="true" />
                    <span className="qe-tool-text">
                      {item.toolStatus === 'running'
                        ? `正在调用 ${item.tool ?? '工具'}`
                        : item.toolStatus === 'error'
                          ? `${item.tool ?? '工具'} 调用失败`
                          : `${item.tool ?? '工具'} 已完成`}
                    </span>
                  </div>
                );
              }
              if (item.kind === 'error') {
                return (
                  <div className="qe-msg qe-msg-error" key={item.id}>
                    {item.text}
                  </div>
                );
              }
              return (
                <div className="qe-divider" key={item.id}>
                  <span>{item.text}</span>
                </div>
              );
            })}
            {streamingText && (
              <div className="qe-msg qe-msg-assistant">
                <span className="qe-msg-text">{streamingText}</span>
              </div>
            )}
            {isRunning && !streamingText && (
              <div className="qe-thinking" aria-label="鹈鹕正在思考">
                <PelicanMascot size={18} />
                <span>鹈鹕正在思考</span>
                <span className="qe-thinking-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </div>
            )}
          </div>
        )}

        {notice && (
          <div className="qe-notice" role="status">
            <span className="qe-notice-text">{notice}</span>
            <button
              type="button"
              className="qe-notice-close"
              aria-label="关闭提示"
              onClick={handleNoticeDismiss}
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
            placeholder="随时问鹈鹕助理…  Enter 发送 · Shift+Enter 换行 · Esc 隐藏"
            onChange={(event) => {
              setInput(event.target.value);
              inputRef.current = event.target.value;
            }}
            onKeyDown={handleKeyDown}
            aria-label="给鹈鹕助理发消息"
          />
          {isRunning ? (
            <button
              type="button"
              className="qe-stop"
              title="停止生成"
              aria-label="停止生成"
              onClick={() => void handleStop()}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="qe-send"
              title="发送 (Enter)"
              aria-label="发送"
              disabled={sending || (input.trim().length === 0 && pendingImages.length === 0)}
              onClick={() => void handleSend()}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 19V5" />
                <path d="m5 12 7-7 7 7" />
              </svg>
            </button>
          )}
        </div>

        {pendingImages.length > 0 && (
          <div className="qe-attachments">
            {pendingImages.map((item) => (
              <div className="qe-attachment" key={item.localId} title={item.name}>
                <img src={item.previewUrl} alt={item.name} className="qe-attachment-img" />
                {item.uploading && <span className="qe-attachment-uploading">上传中</span>}
                <button
                  type="button"
                  className="qe-attachment-remove"
                  aria-label={`移除 ${item.name}`}
                  onClick={() => removePendingImage(item.localId)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="qe-footer">
          <span className="qe-hints" title="Esc 隐藏 · Ctrl+V 贴图">
            Esc 隐藏 · Ctrl+V 贴图
          </span>
          <div className="qe-actions">
            {expanded && (
              <>
                <button
                  type="button"
                  className="qe-action"
                  title="新对话 (Ctrl/Cmd+N)"
                  disabled={resetting}
                  onClick={() => void handleNewConversation()}
                >
                  新对话
                </button>
                <button
                  type="button"
                  className="qe-action"
                  title="收起对话"
                  onClick={handleCollapse}
                >
                  收起
                </button>
              </>
            )}
            <button
              type="button"
              className="qe-action qe-action-primary"
              title="在主窗口打开鹈鹕助理"
              onClick={handleOpenInMain}
            >
              在主窗口打开
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
