import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/fonts.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/sidebar.css';
import './styles/topbar.css';
import './styles/chat.css';
import './styles/composer.css';
import './styles/inspector.css';
import './styles/misc.css';
import { App } from './App.tsx';
// Modal + settings layers load after App so refresh overrides (notably .sm-*) still win.
import './styles/modal.css';
import './styles/operator-detail.css';
import './styles/settings.css';
import { QuickEntryApp } from './components/QuickEntryApp.tsx';
import { RootErrorBoundary } from './components/RootErrorBoundary.tsx';

const quickEntryMode = new URLSearchParams(window.location.search).get('mode') === 'quick-entry';
if (quickEntryMode) {
  document.documentElement.classList.add('quick-entry-root', 'quick-entry-mode');
  document.body.classList.add('quick-entry-mode');
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootErrorBoundary>
      {quickEntryMode ? <QuickEntryApp /> : <App />}
    </RootErrorBoundary>
  </StrictMode>,
);
