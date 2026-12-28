/* ============================================================
   Quick-entry → main-window Pelican handoff planning

   Pure functions only — no DOM, no React, no protocol runtime import — so the
   handoff rules stay unit-testable under `node --test` and App.tsx only has to
   apply the returned plan.

   The quick-entry window hands over either:
     - `text`:  a message the user already submitted there → switch to Pelican
                and send it through the regular composer send path.
     - `draft`: unsent input to prefill into the composer without sending.
   ============================================================ */

/** Structural subset of the desktop `desktop:open-pelican` IPC payload. */
export interface QuickEntryHandoffPayloadLike {
  text?: unknown;
  draft?: unknown;
}

export type QuickEntryHandoffPlan =
  | { kind: 'none'; signature: null }
  | { kind: 'send'; text: string; signature: string }
  | { kind: 'draft'; draft: string; signature: string };

/** Bookkeeping for dropping a repeated delivery of the same handoff. */
export interface QuickEntryHandoffMark {
  signature: string;
  at: number;
}

/** Identical handoffs arriving inside this window are treated as one event. */
export const QUICK_ENTRY_HANDOFF_DEDUPE_MS = 800;

/**
 * Decide what a handoff payload asks for.
 *
 * A non-empty `text` always wins (it is a submitted message, so an accompanying
 * leftover draft is not prefilled). `draft` is kept verbatim (only its blankness
 * is tested) so the user's own whitespace survives into the composer.
 */
export function planQuickEntryHandoff(
  payload?: QuickEntryHandoffPayloadLike | null,
): QuickEntryHandoffPlan {
  const rawText = typeof payload?.text === 'string' ? payload.text : '';
  const text = rawText.trim();
  if (text.length > 0) {
    return { kind: 'send', text, signature: `send:${text}` };
  }
  const draft = typeof payload?.draft === 'string' ? payload.draft : '';
  if (draft.trim().length > 0) {
    return { kind: 'draft', draft, signature: `draft:${draft}` };
  }
  return { kind: 'none', signature: null };
}

/**
 * True when `signature` repeats the previous handoff inside the dedupe window
 * (e.g. the same IPC event delivered twice while the switch is still settling).
 */
export function isDuplicateQuickEntryHandoff(
  last: QuickEntryHandoffMark | null,
  signature: string | null,
  now: number,
  windowMs: number = QUICK_ENTRY_HANDOFF_DEDUPE_MS,
): boolean {
  if (!last || !signature || last.signature !== signature) return false;
  return now - last.at < windowMs;
}
