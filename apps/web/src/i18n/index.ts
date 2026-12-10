/**
 * Minimal zero-dependency i18n.
 *
 * - The Chinese source string IS the key: `t('设置')`. Readable in code, and
 *   Chinese renders even when an English entry is missing.
 * - Interpolation via `{name}` placeholders: `t('{n} 个在线节点', { n: 3 })`.
 * - Components that render translated text must call `useLang()` so they
 *   re-render when the language changes.
 */
import { useSyncExternalStore } from 'react';
import { enApp } from './en-app.ts';
import { enSettings } from './en-settings.ts';
import { enComponents } from './en-components.ts';

export type Lang = 'zh' | 'en';

const STORAGE_KEY = 'super-agent.lang';
const en: Record<string, string> = { ...enComponents, ...enSettings, ...enApp };

function detectInitial(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    /* storage unavailable */
  }
  // First visit with no saved preference: default to English.
  return 'en';
}

let current: Lang = detectInitial();
const listeners = new Set<() => void>();

function applyDocumentLang(lang: Lang) {
  if (typeof document !== 'undefined') document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
}
applyDocumentLang(current);

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang): void {
  if (lang === current) return;
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* ignore */
  }
  applyDocumentLang(lang);
  listeners.forEach((l) => l());
}

export function toggleLang(): void {
  setLang(current === 'zh' ? 'en' : 'zh');
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Subscribe the calling component to language changes. */
export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, getLang);
}

/** Translate a Chinese source string (optionally with `{var}` placeholders). */
export function t(zh: string, vars?: Record<string, string | number>): string {
  let s = current === 'en' ? (en[zh] ?? zh) : zh;
  if (vars) {
    s = s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  }
  return s;
}
