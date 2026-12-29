import { useEffect, useMemo, useState } from 'react';
import type { GoalArtifactRefInput, GoalDetail } from '@super-agent/protocol';
import { api } from '../../api.ts';
import { t, useLang } from '../../i18n/index.ts';
import {
  buildGoalArtifactUrl,
  rewriteGoalMarkdownImages,
} from '../../lib/goal-artifact-url.ts';
import { GoalAddReferenceModal } from './GoalAddReferenceModal.tsx';
import { inferGoalArtifactKind } from './GoalArtifactPreview.tsx';
import {
  GoalReferenceStrip,
  type GoalReferenceItem,
} from './GoalReferenceStrip.tsx';
import { GoalMarkdownModal } from './GoalReportModal.tsx';

export interface GoalPlanModalProps {
  open: boolean;
  goalId: string;
  goalTitle: string;
  markdown: string | null;
  loading?: boolean;
  error?: string | null;
  /** Standalone plan file path when the server exposes one. */
  planPath?: string | null;
  /** Optional goal detail passed by parent to avoid redundant loading/flicker. */
  goal?: GoalDetail | null;
  /** Called whenever references are uploaded, added, or removed. */
  onGoalUpdated?: (goal: GoalDetail) => void;
  onRefresh?: () => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

async function fetchGoalDetail(goalId: string): Promise<GoalDetail | null> {
  try {
    const response = await fetch(`/api/goals/${encodeURIComponent(goalId)}`);
    if (!response.ok) return null;
    const payload = (await response.json()) as { goal?: GoalDetail };
    return payload.goal ?? null;
  } catch {
    return null;
  }
}

function refDisplayName(path: string, title?: string): string {
  const cleaned = title?.trim();
  if (cleaned) return cleaned;
  const segments = path.trim().split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] || t('未命名参考件');
}

function toRefStripKind(kind: string): 'image' | 'html' | 'document' {
  if (kind === 'image') return 'image';
  if (kind === 'html') return 'html';
  return 'document';
}

/**
 * Goal execution-plan modal: wraps the shared read-only Markdown modal shell
 * with a clean separated reference strip (images gallery + 2-col docs list),
 * upload/path modal, and plan-mode Markdown image rewriting + lightbox.
 */
export function GoalPlanModal({
  open,
  goalId,
  goalTitle,
  markdown,
  loading = false,
  error = null,
  planPath = null,
  goal = null,
  onGoalUpdated,
  onRefresh,
  onClose,
  onToast,
}: GoalPlanModalProps) {
  useLang();
  const [goalDetail, setGoalDetail] = useState<GoalDetail | null>(goal);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (goal && goal.id === goalId) {
      setGoalDetail(goal);
    }
  }, [goal, goalId]);

  useEffect(() => {
    setAddModalOpen(false);
    if (!open || !goalId) {
      setGoalDetail(null);
      return;
    }
    let cancelled = false;
    if (goal && goal.id === goalId) {
      setGoalDetail(goal);
    } else {
      setGoalDetail(null);
    }
    void (async () => {
      const detail = await fetchGoalDetail(goalId);
      if (!cancelled && detail) setGoalDetail(detail);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, goalId]);

  const rewrittenMarkdown = useMemo(
    () => (markdown ? rewriteGoalMarkdownImages(markdown, goalId, 'plan') : markdown),
    [markdown, goalId],
  );

  const references = goalDetail?.references ?? [];

  const referenceItems = useMemo<GoalReferenceItem[]>(() => {
    const items: GoalReferenceItem[] = [];
    references.forEach((ref, index) => {
      const url = buildGoalArtifactUrl(goalId, ref.path);
      if (!url) return;
      items.push({
        id: ref.id || `ref-${index}`,
        kind: toRefStripKind(ref.kind),
        title: refDisplayName(ref.path, ref.title),
        path: ref.path,
        note: ref.note,
        url,
      });
    });
    return items;
  }, [references, goalId]);

  const syncUpdatedGoal = (updated: GoalDetail) => {
    setGoalDetail(updated);
    onGoalUpdated?.(updated);
    onRefresh?.();
  };

  const handleUploadReference = async (payload: {
    file: File;
    label?: string;
    note?: string;
  }) => {
    setSaving(true);
    try {
      const res = await api.uploadGoalReference(goalId, payload);
      if (res.goal) {
        syncUpdatedGoal(res.goal);
      } else {
        const fresh = await fetchGoalDetail(goalId);
        if (fresh) syncUpdatedGoal(fresh);
        else onRefresh?.();
      }
      onToast?.(t('已上传并添加基准参考件'));
    } finally {
      setSaving(false);
    }
  };

  const handleAddPathReference = async (payload: {
    path: string;
    label?: string;
    note?: string;
  }) => {
    setSaving(true);
    try {
      const detail = goalDetail ?? (await fetchGoalDetail(goalId));
      if (!detail) {
        throw new Error(t('无法读取目标详情，请稍后重试'));
      }
      const newReference: GoalArtifactRefInput = {
        kind: inferGoalArtifactKind(payload.path),
        path: payload.path,
        ...(payload.label ? { title: payload.label } : {}),
        ...(payload.note ? { note: payload.note } : {}),
      };
      const nextReferences = [...(detail.references ?? []), newReference];
      const res = await api.updateGoal(goalId, { references: nextReferences });
      if (res.goal) {
        syncUpdatedGoal(res.goal);
      } else {
        const fallback: GoalDetail = {
          ...detail,
          references: nextReferences.map((reference, index) => ({
            id: reference.id ?? `reference-${index + 1}`,
            kind: reference.kind ?? inferGoalArtifactKind(reference.path),
            path: reference.path,
            ...(reference.title ? { title: reference.title } : {}),
            ...(reference.note ? { note: reference.note } : {}),
          })),
        };
        syncUpdatedGoal(fallback);
      }
      onToast?.(t('已添加基准参考件'));
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveReference = async (refId: string) => {
    if (saving) return;
    setSaving(true);
    try {
      const detail = goalDetail ?? (await fetchGoalDetail(goalId));
      if (!detail) return;
      const nextReferences = (detail.references ?? []).filter(
        (ref, index) => (ref.id || `ref-${index}`) !== refId,
      );
      const res = await api.updateGoal(goalId, { references: nextReferences });
      if (res.goal) {
        syncUpdatedGoal(res.goal);
      }
      onToast?.(t('已移除基准参考件'));
    } catch {
      onToast?.(t('移除参考件失败，请重试'));
    } finally {
      setSaving(false);
    }
  };

  const planSlot = (
    <GoalReferenceStrip
      title={t('基准参考件')}
      items={referenceItems}
      onAdd={() => setAddModalOpen(true)}
      onRemove={(id) => void handleRemoveReference(id)}
    />
  );

  return (
    <>
      <GoalMarkdownModal
        open={open}
        goalId={goalId}
        title={goalTitle}
        markdown={rewrittenMarkdown}
        loading={loading}
        error={error}
        path={planPath}
        imageMode="plan"
        fallbackTitle={t('执行计划')}
        viewGroupLabel={t('计划视图')}
        loadingLabel={t('正在加载执行计划…')}
        errorTitle={t('计划加载失败')}
        emptyTitle={t('暂无执行计划')}
        emptyDetail={t('任务生成执行计划后会显示在这里。')}
        topSlot={planSlot}
        onRefresh={onRefresh}
        onClose={onClose}
        onToast={onToast}
      />

      <GoalAddReferenceModal
        open={open && addModalOpen}
        submitting={saving}
        onClose={() => setAddModalOpen(false)}
        onUploadFile={handleUploadReference}
        onAddPath={handleAddPathReference}
      />
    </>
  );
}
