import type {
  PromptTemplateEffectivePreview,
  PromptTemplateEntry,
  PromptTemplateKey,
  PromptTemplateMode,
  UpdatePromptTemplateInput,
} from '@super-agent/protocol';

/* ============================================================
   Prompt Templates REST client (`/api/prompts/templates`)

   Five customizable system-prompt slots. Each slot is edited either in
   `append` mode (custom text appended after the built-in prompt) or
   `override` mode (custom text replaces the built-in prompt entirely).

   Responses are parsed tolerantly: the backend may wrap payloads
   (`{ templates }`, `{ template }`, `{ preview }`) or return the bare
   object, and an un-mounted endpoint degrades into a plain Error that
   the settings panel renders as a non-fatal error bar.
   ============================================================ */

export const PROMPT_TEMPLATE_KEYS: readonly PromptTemplateKey[] = [
  'commander.interactive',
  'commander.goal_runner',
  'commander.goal_handover',
  'goal.draft_blueprint',
  'operator.goal_guardrails',
];

export type PromptTemplateGroup = 'commander' | 'goal' | 'operator';

export interface PromptTemplateMeta {
  key: PromptTemplateKey;
  group: PromptTemplateGroup;
  /** i18n key (the Chinese source string passed to t()). */
  title: string;
  desc: string;
  placeholder: string;
}

export const PROMPT_TEMPLATE_GROUP_LABELS: Record<PromptTemplateGroup, string> = {
  commander: 'Commander 调度',
  goal: 'Goal 流程',
  operator: 'Operator 执行',
};

export const PROMPT_TEMPLATE_META: readonly PromptTemplateMeta[] = [
  {
    key: 'commander.interactive',
    group: 'commander',
    title: 'Commander 交互对话',
    desc: '主调度器在交互式对话中使用的系统提示词槽位',
    placeholder: '例如：回答前先确认工作区状态；派单前给出简短计划并等待确认。',
  },
  {
    key: 'commander.goal_runner',
    group: 'commander',
    title: 'Commander 目标执行',
    desc: '目标（Goal）自动推进循环中注入的系统提示词槽位',
    placeholder: '例如：每轮先读 goal 事件再决定下一步；无进展时主动上报并停止空转。',
  },
  {
    key: 'commander.goal_handover',
    group: 'commander',
    title: 'Commander 交接简报',
    desc: '引擎切换或故障转移时生成交接摘要所用的提示词槽位',
    placeholder: '例如：交接摘要必须包含已完成项、未完成项、关键文件路径与下一步动作。',
  },
  {
    key: 'goal.draft_blueprint',
    group: 'goal',
    title: 'Goal 蓝图草稿',
    desc: '把模糊目标拆解为可执行蓝图时使用的提示词槽位',
    placeholder: '例如：蓝图必须先列验收标准，再列里程碑，每个里程碑不超过 3 个子任务。',
  },
  {
    key: 'operator.goal_guardrails',
    group: 'operator',
    title: 'Operator 目标护栏',
    desc: '派发给 Operator 时附加的安全护栏与边界约束槽位',
    placeholder: '例如：禁止改动锁文件与 CI 配置；涉及删除文件时必须先书面确认。',
  },
];

export function getPromptTemplateMeta(key: PromptTemplateKey): PromptTemplateMeta {
  return PROMPT_TEMPLATE_META.find((m) => m.key === key) ?? PROMPT_TEMPLATE_META[0];
}

/** Canonical ordering (meta order), unknown keys sink to the end. */
export function sortPromptTemplates(entries: PromptTemplateEntry[]): PromptTemplateEntry[] {
  const rank = new Map<string, number>(PROMPT_TEMPLATE_KEYS.map((k, i) => [k, i]));
  return [...entries].sort((a, b) => {
    const ra = rank.get(a.key) ?? Number.MAX_SAFE_INTEGER;
    const rb = rank.get(b.key) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

export interface PromptTemplateDraft {
  mode: PromptTemplateMode;
  customContent: string;
}

export function draftFromEntry(entry: PromptTemplateEntry): PromptTemplateDraft {
  return { mode: entry.mode, customContent: entry.customContent };
}

export function hasPromptTemplateUnsavedChanges(
  draft: PromptTemplateDraft,
  entry: PromptTemplateEntry,
): boolean {
  return draft.mode !== entry.mode || draft.customContent !== entry.customContent;
}

/** Exact character count (code points), matching what the user sees. */
export function countPromptTemplateChars(text: string): number {
  return text ? [...text].length : 0;
}

/**
 * Rough token estimate used for the local fallback counter:
 * CJK ideographs/full-width punctuation ≈ 1 token each, other chars ≈ 4 per token.
 */
export function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/u.test(ch)) cjk += 1;
    else other += 1;
  }
  if (other === 0) return cjk;
  return cjk + Math.ceil(other / 4);
}

export interface PromptTemplateStats {
  charCount: number;
  estimatedTokens: number;
}

export function promptTemplateStats(text: string): PromptTemplateStats {
  return {
    charCount: countPromptTemplateChars(text),
    estimatedTokens: estimatePromptTokens(text),
  };
}

/* ---------- Response parsing (pure, unit-tested) ---------- */

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function isTemplateKey(v: unknown): v is PromptTemplateKey {
  return typeof v === 'string' && (PROMPT_TEMPLATE_KEYS as readonly string[]).includes(v);
}

function isTemplateMode(v: unknown): v is PromptTemplateMode {
  return v === 'append' || v === 'override';
}

/** Normalize one template entry; returns null when the payload is unusable. */
export function parsePromptTemplateEntry(raw: unknown): PromptTemplateEntry | null {
  const rec = asRecord(raw);
  if (!isTemplateKey(rec.key)) return null;
  const meta = getPromptTemplateMeta(rec.key);
  return {
    key: rec.key,
    title: typeof rec.title === 'string' && rec.title ? rec.title : meta.title,
    description:
      typeof rec.description === 'string' && rec.description ? rec.description : meta.desc,
    mode: isTemplateMode(rec.mode) ? rec.mode : 'append',
    customContent: typeof rec.customContent === 'string' ? rec.customContent : '',
    defaultContent: typeof rec.defaultContent === 'string' ? rec.defaultContent : '',
    updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : null,
    isCustomized: rec.isCustomized === true,
  };
}

/** Accepts `{ templates }`, `{ prompts }`, a bare array, or `{ template }`. */
export function parsePromptTemplateList(raw: unknown): PromptTemplateEntry[] {
  const rec = asRecord(raw);
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray(rec.templates)
      ? rec.templates
      : Array.isArray(rec.prompts)
        ? rec.prompts
        : Array.isArray(rec.data)
          ? rec.data
          : rec.template
            ? [rec.template]
            : [];
  const out: PromptTemplateEntry[] = [];
  for (const item of list) {
    const entry = parsePromptTemplateEntry(item);
    if (entry) out.push(entry);
  }
  return sortPromptTemplates(out);
}

/** Accepts `{ template }` or a bare entry. */
export function parsePromptTemplateSingle(raw: unknown): PromptTemplateEntry | null {
  const rec = asRecord(raw);
  return parsePromptTemplateEntry(rec.template ?? raw);
}

/** Accepts `{ preview }` or a bare preview object. */
export function parsePromptTemplatePreview(raw: unknown): PromptTemplateEffectivePreview | null {
  const rec = asRecord(raw);
  const inner = asRecord(rec.preview ?? raw);
  if (!isTemplateKey(inner.key)) return null;
  const effectivePrompt = typeof inner.effectivePrompt === 'string' ? inner.effectivePrompt : null;
  if (effectivePrompt === null) return null;
  const stats = promptTemplateStats(effectivePrompt);
  const charCount =
    typeof inner.charCount === 'number' && Number.isFinite(inner.charCount) && inner.charCount >= 0
      ? Math.trunc(inner.charCount)
      : stats.charCount;
  const estimatedTokens =
    typeof inner.estimatedTokens === 'number' &&
    Number.isFinite(inner.estimatedTokens) &&
    inner.estimatedTokens >= 0
      ? Math.trunc(inner.estimatedTokens)
      : stats.estimatedTokens;
  return {
    key: inner.key,
    mode: isTemplateMode(inner.mode) ? inner.mode : 'append',
    effectivePrompt,
    estimatedTokens,
    charCount,
  };
}

/* ---------- HTTP ---------- */

const BASE = '/api/prompts/templates';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? (JSON.parse(text) as unknown) : {};
  } catch {
    data = {};
  }
  if (!res.ok) {
    const rec = asRecord(data);
    const msg =
      typeof rec.error === 'string' && rec.error
        ? rec.error
        : typeof rec.message === 'string' && rec.message
          ? rec.message
          : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

function encodeKey(key: string): string {
  return encodeURIComponent(key);
}

/** 1/4 — list all five prompt template slots. */
export async function listPromptTemplates(): Promise<PromptTemplateEntry[]> {
  const data = await request<unknown>('');
  return parsePromptTemplateList(data);
}

/** 2/4 — persist one slot (mode + custom content). Empty content resets to default. */
export async function updatePromptTemplate(
  input: UpdatePromptTemplateInput,
): Promise<PromptTemplateEntry | null> {
  const data = await request<unknown>(`/${encodeKey(input.key)}`, {
    method: 'PUT',
    body: JSON.stringify({
      key: input.key,
      mode: input.mode,
      customContent: input.customContent,
    }),
  });
  return parsePromptTemplateSingle(data);
}

/** 3/4 — restore one slot to its built-in default (drops the customization). */
export async function resetPromptTemplate(
  key: PromptTemplateKey,
): Promise<PromptTemplateEntry | null> {
  const data = await request<unknown>(`/${encodeKey(key)}/reset`, { method: 'POST' });
  return parsePromptTemplateSingle(data);
}

/** 4/4 — effective-prompt preview (what the engine would actually receive). */
export async function previewPromptTemplate(
  key: PromptTemplateKey,
): Promise<PromptTemplateEffectivePreview> {
  const data = await request<unknown>(`/${encodeKey(key)}/preview`, { method: 'POST' });
  const preview = parsePromptTemplatePreview(data);
  if (!preview) throw new Error('Invalid preview payload');
  return preview;
}
