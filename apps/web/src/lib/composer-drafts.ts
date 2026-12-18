import type { FileAttachment, ImageAttachment } from '@super-agent/protocol';

export interface ComposerPendingImage {
  localId: string;
  name: string;
  previewUrl: string;
  dataUrl?: string;
  url?: string;
  attachment?: ImageAttachment;
  uploading: boolean;
}

export interface ComposerPendingFile {
  localId: string;
  name: string;
  size: number;
  uploading: boolean;
  att?: FileAttachment;
}

export interface ComposerDraft {
  text: string;
  images: ComposerPendingImage[];
  files: ComposerPendingFile[];
}

export type ComposerDraftMap = Record<string, ComposerDraft>;

export function commanderDraftKey(projectId: string, sessionId?: string | null): string {
  return sessionId ? `commander:${projectId}:${sessionId}` : `commander:${projectId}`;
}

export function operatorDraftKey(operatorId: string): string {
  return `operator:${operatorId}`;
}

export function emptyComposerDraft(): ComposerDraft {
  return { text: '', images: [], files: [] };
}

export function readComposerDraft(drafts: ComposerDraftMap, key: string): ComposerDraft {
  return (key ? drafts[key] : undefined) ?? emptyComposerDraft();
}

export function hasComposerDraftContent(draft: ComposerDraft): boolean {
  return draft.text.length > 0 || draft.images.length > 0 || draft.files.length > 0;
}

export function writeComposerDraft(
  drafts: ComposerDraftMap,
  key: string,
  draft: ComposerDraft,
): ComposerDraftMap {
  if (!key) return drafts;
  if (!hasComposerDraftContent(draft)) return clearComposerDraft(drafts, key);
  const current = drafts[key];
  if (
    current &&
    current.text === draft.text &&
    current.images === draft.images &&
    current.files === draft.files
  ) {
    return drafts;
  }
  return { ...drafts, [key]: draft };
}

export function updateComposerDraft(
  drafts: ComposerDraftMap,
  key: string,
  updater: (current: ComposerDraft) => ComposerDraft,
): ComposerDraftMap {
  if (!key) return drafts;
  const current = drafts[key] ?? emptyComposerDraft();
  const next = updater(current);
  if (next === current) return drafts;
  return writeComposerDraft(drafts, key, next);
}

export function clearComposerDraft(drafts: ComposerDraftMap, key: string): ComposerDraftMap {
  if (!key || !(key in drafts)) return drafts;
  const next = { ...drafts };
  delete next[key];
  return next;
}

/**
 * Promote a temporary project-level Commander draft to the loaded session key.
 * Pending text/attachments win while empty fields fall back to any saved session draft.
 */
export function migratePendingComposerDraft(
  drafts: ComposerDraftMap,
  pendingKey: string,
  sessionKey: string,
): ComposerDraftMap {
  if (!pendingKey || !sessionKey || pendingKey === sessionKey) return drafts;
  const pending = drafts[pendingKey];
  if (!pending) return drafts;
  const existing = drafts[sessionKey];
  const merged: ComposerDraft = existing
    ? {
        text: pending.text || existing.text,
        images: [...existing.images, ...pending.images],
        files: [...existing.files, ...pending.files],
      }
    : pending;
  return clearComposerDraft(writeComposerDraft(drafts, sessionKey, merged), pendingKey);
}

export function setComposerDraftText(
  drafts: ComposerDraftMap,
  key: string,
  text: string,
): ComposerDraftMap {
  return updateComposerDraft(drafts, key, (draft) => (draft.text === text ? draft : { ...draft, text }));
}

export function addComposerDraftImage(
  drafts: ComposerDraftMap,
  key: string,
  image: ComposerPendingImage,
): ComposerDraftMap {
  return updateComposerDraft(drafts, key, (draft) => ({ ...draft, images: [...draft.images, image] }));
}

export function settleComposerDraftImage(
  drafts: ComposerDraftMap,
  key: string,
  localId: string,
  attachment: ImageAttachment,
): ComposerDraftMap {
  return updateComposerDraft(drafts, key, (draft) => {
    let changed = false;
    const images = draft.images.map((item) => {
      if (item.localId !== localId) return item;
      changed = true;
      return { ...item, attachment, uploading: false };
    });
    return changed ? { ...draft, images } : draft;
  });
}

export function removeComposerDraftImage(
  drafts: ComposerDraftMap,
  key: string,
  localId: string,
): { drafts: ComposerDraftMap; removed: ComposerPendingImage | null } {
  const current = key ? drafts[key] : undefined;
  const removed = current?.images.find((item) => item.localId === localId) ?? null;
  if (!removed) return { drafts, removed: null };
  return {
    drafts: updateComposerDraft(drafts, key, (draft) => ({
      ...draft,
      images: draft.images.filter((item) => item.localId !== localId),
    })),
    removed,
  };
}

export function addComposerDraftFile(
  drafts: ComposerDraftMap,
  key: string,
  file: ComposerPendingFile,
): ComposerDraftMap {
  return updateComposerDraft(drafts, key, (draft) => ({ ...draft, files: [...draft.files, file] }));
}

export function settleComposerDraftFile(
  drafts: ComposerDraftMap,
  key: string,
  localId: string,
  attachment: FileAttachment,
): ComposerDraftMap {
  return updateComposerDraft(drafts, key, (draft) => {
    let changed = false;
    const files = draft.files.map((item) => {
      if (item.localId !== localId) return item;
      changed = true;
      return { ...item, uploading: false, att: attachment };
    });
    return changed ? { ...draft, files } : draft;
  });
}

export function removeComposerDraftFile(
  drafts: ComposerDraftMap,
  key: string,
  localId: string,
): { drafts: ComposerDraftMap; removed: ComposerPendingFile | null } {
  const current = key ? drafts[key] : undefined;
  const removed = current?.files.find((item) => item.localId === localId) ?? null;
  if (!removed) return { drafts, removed: null };
  return {
    drafts: updateComposerDraft(drafts, key, (draft) => ({
      ...draft,
      files: draft.files.filter((item) => item.localId !== localId),
    })),
    removed,
  };
}
