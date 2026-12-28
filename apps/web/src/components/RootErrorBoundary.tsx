import { Component, type ErrorInfo, type ReactNode } from 'react';

interface RootErrorBoundaryProps {
  children: ReactNode;
}

interface RootErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Top-level safety net so an uncaught React render error shows a readable
 * dark-mode recovery panel instead of unmounting the whole tree to black.
 */
export class RootErrorBoundary extends Component<RootErrorBoundaryProps, RootErrorBoundaryState> {
  state: RootErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: Error): RootErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || '发生了未预期的渲染错误。',
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[RootErrorBoundary]', error, info);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div
        role="alert"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          boxSizing: 'border-box',
          background: 'var(--surface-stage, #0B0C0F)',
          color: 'var(--text-1, #F0F1F5)',
          fontFamily:
            'var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif)',
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: 440,
            background: 'var(--surface-2, #15171E)',
            border: '1px solid var(--line-default, rgba(255, 255, 255, 0.10))',
            borderRadius: 12,
            padding: 24,
            boxSizing: 'border-box',
            textAlign: 'left',
          }}
        >
          <h1 style={{ margin: '0 0 8px 0', fontSize: 16, fontWeight: 600 }}>界面渲染遇到问题</h1>
          <p
            style={{
              margin: '0 0 18px 0',
              fontSize: 13,
              lineHeight: 1.6,
              color: 'var(--text-2, #B0B4C0)',
              wordBreak: 'break-word',
            }}
          >
            {this.state.message}
          </p>
          <button
            type="button"
            onClick={this.handleReload}
            style={{
              height: 34,
              padding: '0 16px',
              borderRadius: 8,
              border: '1px solid rgba(138, 180, 248, 0.35)',
              background: 'rgba(138, 180, 248, 0.14)',
              color: 'var(--accent, #8AB4F8)',
              fontSize: 13,
              fontWeight: 500,
              cursor: 'pointer',
            }}
          >
            刷新页面
          </button>
        </div>
      </div>
    );
  }
}
