import { useMemo, type CSSProperties } from 'react';

import { t, useLang } from '../../i18n/index.ts';
import {
  groupRoutesByCredential,
  type CredentialRouteOption,
} from '../../lib/operator-pool.ts';

/* ============================================================
   CredentialRoutePicker (Phase 4 Wave 4B)

   Credential-grouped route selector shared by the Pelican and Commander
   settings sections. Every option is one credential-scoped route
   (`credentialId + harnessId + modelId`); options are grouped by credential and
   never folded by model id, so same-named models stay independently
   selectable. 4+ options render as a compact two-column grid
   (docs/ui-guidelines.md), single-line rows with `title` tooltips.
   ============================================================ */

const GRID: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: 'var(--sp-2)',
};

const ELLIPSIS: CSSProperties = {
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
};

export interface CredentialRoutePickerProps {
  options: readonly CredentialRouteOption[];
  /** Selected option keys (`credentialId::harnessId::modelId`). */
  selected: readonly string[];
  /** `true` = checkboxes (fallback routes); `false` = radios (single route). */
  multiple?: boolean;
  disabled?: boolean;
  emptyText?: string;
  onChange: (next: string[]) => void;
}

export function CredentialRoutePicker({
  options,
  selected,
  multiple = false,
  disabled = false,
  emptyText,
  onChange,
}: CredentialRoutePickerProps) {
  useLang();
  const groups = useMemo(() => groupRoutesByCredential(options), [options]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  if (groups.length === 0) {
    return (
      <div className="opcard-empty">
        <span className="opcard-empty-title">{t('暂无可选路由')}</span>
        <span className="empty-note">
          {emptyText ?? t('请先在「凭据与模型」中启用至少一个模型。')}
        </span>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
      {groups.map((group) => (
        <section
          key={group.credentialId}
          style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)' }}
        >
          <span className="sm-row-title" style={ELLIPSIS} title={group.credentialName}>
            {group.credentialName}
          </span>
          <div style={GRID}>
            {group.routes.map((option) => {
              const checked = selectedSet.has(option.key);
              const sub = [option.engineName, option.nodeName || t('未绑定节点')]
                .filter(Boolean)
                .join(' · ');
              const title = [
                option.modelName,
                option.credentialName,
                option.harnessName,
                sub,
                option.available ? '' : option.unavailableReason,
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <label
                  key={option.key}
                  className="chip clickable"
                  title={title}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 'var(--sp-2)',
                    opacity: option.available ? 1 : 0.55,
                  }}
                >
                  <input
                    type={multiple ? 'checkbox' : 'radio'}
                    name={multiple ? undefined : 'credential-route-single'}
                    checked={checked}
                    disabled={disabled}
                    aria-label={title}
                    onChange={(event) => {
                      if (!multiple) {
                        onChange([option.key]);
                        return;
                      }
                      onChange(
                        event.target.checked
                          ? [...selected, option.key]
                          : selected.filter((key) => key !== option.key),
                      );
                    }}
                  />
                  <span style={{ ...ELLIPSIS, display: 'flex', flexDirection: 'column' }}>
                    <span style={ELLIPSIS} title={option.modelName}>
                      {option.modelName}
                    </span>
                    <span className="empty-note" style={ELLIPSIS} title={sub}>
                      {sub}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

export default CredentialRoutePicker;
