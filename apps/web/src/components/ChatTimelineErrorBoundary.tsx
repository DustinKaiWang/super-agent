import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t } from '../i18n/index.ts';

interface Props {
  /** Changing this key clears a previously caught error (e.g. session switch). */
  resetKey?: string;
  /** Optional callback triggered when the user clicks "重新加载". */
  onReload?: () => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Lightweight error boundary around `ChatTimeline` so any unexpected render
 * error shows a recoverable dark-theme notice instead of blanking the stage.
 */
export class ChatTimelineErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ChatTimeline] render error:', error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReload = (): void => {
    this.setState({ error: null });
    this.props.onReload?.();
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="chat-timeline-error" role="alert">
        <div className="chat-timeline-error-title">{t('对话视图渲染异常')}</div>
        <div className="chat-timeline-error-detail" title={error.message}>
          {error.message || t('发生了未知的渲染错误')}
        </div>
        <div className="chat-timeline-error-actions">
          <button type="button" className="btn btn-sm btn-primary" onClick={this.handleReload}>
            {t('重新加载')}
          </button>
        </div>
      </div>
    );
  }
}
