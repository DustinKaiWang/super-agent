import { t, useLang } from '../../i18n/index.ts';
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
  onRefresh?: () => void;
  onClose: () => void;
  onToast?: (msg: string) => void;
}

/**
 * Goal execution-plan modal: thin wrapper over the shared read-only Markdown
 * modal shell (`GoalMarkdownModal`), reusing the report modal styles.
 */
export function GoalPlanModal({
  open,
  goalId,
  goalTitle,
  markdown,
  loading = false,
  error = null,
  planPath = null,
  onRefresh,
  onClose,
  onToast,
}: GoalPlanModalProps) {
  useLang();
  return (
    <GoalMarkdownModal
      open={open}
      goalId={goalId}
      title={goalTitle}
      markdown={markdown}
      loading={loading}
      error={error}
      path={planPath}
      fallbackTitle={t('执行计划')}
      viewGroupLabel={t('计划视图')}
      loadingLabel={t('正在加载执行计划…')}
      errorTitle={t('计划加载失败')}
      emptyTitle={t('暂无执行计划')}
      emptyDetail={t('任务生成执行计划后会显示在这里。')}
      onRefresh={onRefresh}
      onClose={onClose}
      onToast={onToast}
    />
  );
}
