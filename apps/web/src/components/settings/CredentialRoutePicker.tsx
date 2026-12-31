import { useMemo, type CSSProperties } from 'react';
import type { HarnessEngine, NodeInfo, RoleRouteConfig } from '@super-agent/protocol';

import { t, useLang } from '../../i18n/index.ts';
import {
  credentialRouteKey,
  groupRoutesByCredential,
  isCommanderEligibleNode,
  type CredentialRouteOption,
  type RouteOptionHarnessLike,
} from '../../lib/operator-pool.ts';

/* ============================================================
   CredentialRoutePicker — Minimal On-Demand Credential Route Select

   Replaces the legacy 20+ flat radio/checkbox wall with compact,
   on-demand `<select>` controls grouped by credential (`<optgroup>`).
   Only enabled routes appear in the dropdown; a single stale entry is
   rendered ONLY for the currently saved route if it was later disabled
   or its node went offline, preventing silent configuration loss.
   ============================================================ */

const SELECT_STYLE: CSSProperties = {
  // Route pickers sit in vertical stacks: a flex-basis here would be read as
  // height and blow the control up into an empty box, so never grow/shrink.
  flex: '0 0 auto',
  width: '100%',
  maxWidth: '520px',
  minWidth: 0,
  height: '36px',
  minHeight: '36px',
  padding: '0 10px',
  borderRadius: 'var(--r-md, 8px)',
  border: '1px solid var(--border-subtle, var(--line-default, rgba(255,255,255,0.12)))',
  background: 'var(--surface-2, rgba(255,255,255,0.04))',
  color: 'var(--text-primary, var(--text-1, #f3f4f6))',
  fontSize: 'var(--fs-ui, 13px)',
  outline: 'none',
};

export function formatRouteOptionLabel(
  option: CredentialRouteOption,
  options: { hideNodeName?: boolean } = {},
): string {
  const parts = [option.modelName, option.engineName];
  if (!options.hideNodeName && option.nodeName) parts.push(option.nodeName);
  let label = parts.join(' · ');
  if (!option.available) {
    label += `（${option.unavailableReason || t('已停用 / 节点离线')}）`;
  }
  return label;
}

/**
 * Build a single stale fallback option ONLY for a persisted route whose model
 * is no longer in the enabled catalog (disabled in credential/subscription or
 * node offline). Never exposes other disabled models.
 */
export function buildStaleSavedRouteOption(
  route: RoleRouteConfig | null | undefined,
  harnesses: readonly RouteOptionHarnessLike[],
  nodes: readonly NodeInfo[] = [],
  engines: readonly HarnessEngine[] = [],
  options: { localOnly?: boolean } = {},
): CredentialRouteOption | null {
  if (!route || !route.harnessId || !route.modelId) return null;
  const harness = harnesses.find((h) => h.id === route.harnessId);
  const model = harness?.models.find((m) => m.id === route.modelId);
  const engineId = harness?.adapterId?.trim() || route.harnessId;
  const engineName = engines.find((e) => e.id === engineId)?.name ?? engineId;
  const nodeId = harness?.nodeId?.trim() || '';
  const node = nodes.find((n) => n.id === nodeId);
  const nodeName = node?.name?.trim() || nodeId;
  const credentialId =
    route.credentialId?.trim() ||
    model?.credentialId ||
    harness?.credentialId ||
    harness?.preferredCredentialId ||
    `legacy:${route.harnessId}`;
  const credentialName =
    model?.credentialName?.trim() ||
    harness?.credentialName?.trim() ||
    harness?.name?.trim() ||
    credentialId;

  let reason = t('已停用 / 节点离线');
  if (options.localOnly && node && !isCommanderEligibleNode(node)) {
    reason = t('暂不支持远程节点');
  } else if (harness && harness.enabled === false) {
    reason = harness.unavailableReason || t('引擎已停用');
  } else if (node && (node.enabled === false || node.status === 'offline')) {
    reason = t('节点离线');
  } else if (model && model.enabled === false) {
    reason = t('已停用');
  } else if (!harness || !model) {
    reason = t('已停用或已移除');
  }

  return {
    key: credentialRouteKey({
      credentialId,
      harnessId: route.harnessId,
      modelId: route.modelId,
    }),
    credentialId,
    credentialName,
    credentialKind: model?.credentialKind ?? harness?.credentialKind ?? 'legacy',
    harnessId: route.harnessId,
    harnessName: harness?.name?.trim() || route.harnessId,
    engineId,
    engineName,
    nodeId,
    nodeName,
    ...(node?.isLocalWsl === true
      ? { isLocalWsl: true, mountedProjectIds: node.mountedProjectIds ?? [] }
      : {}),
    modelId: route.modelId,
    modelName: model?.name?.trim() || route.modelId,
    available: false,
    unavailableReason: reason,
  };
}

export interface CredentialRouteSelectProps {
  options: readonly CredentialRouteOption[];
  /** Currently selected option key (`credentialId::harnessId::modelId`). */
  value: string;
  /** Optional single stale option shown only when the saved route is disabled/offline. */
  staleOption?: CredentialRouteOption | null;
  placeholder?: string;
  disabled?: boolean;
  hideNodeName?: boolean;
  ariaLabel?: string;
  id?: string;
  style?: CSSProperties;
  onChange: (nextKey: string) => void;
}

export function CredentialRouteSelect({
  options,
  value,
  staleOption = null,
  placeholder,
  disabled = false,
  hideNodeName = false,
  ariaLabel,
  id,
  style,
  onChange,
}: CredentialRouteSelectProps) {
  useLang();
  const groups = useMemo(() => groupRoutesByCredential(options), [options]);
  const showStale = Boolean(
    staleOption && !options.some((candidate) => candidate.key === staleOption.key),
  );

  return (
    <select
      id={id}
      className="select"
      aria-label={ariaLabel}
      disabled={disabled || (groups.length === 0 && !showStale)}
      value={value}
      style={{ ...SELECT_STYLE, ...style }}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">
        {placeholder ??
          (groups.length === 0 ? t('暂无可用路由') : t('请选择路由…'))}
      </option>
      {showStale && staleOption && (
        <optgroup label={t('当前已保存（不可用）')}>
          <option value={staleOption.key}>
            {`${staleOption.credentialName} · ${formatRouteOptionLabel(staleOption, { hideNodeName })}`}
          </option>
        </optgroup>
      )}
      {groups.map((group) => (
        <optgroup key={group.credentialId} label={group.credentialName}>
          {group.routes.map((option) => (
            <option key={option.key} value={option.key}>
              {formatRouteOptionLabel(option, { hideNodeName })}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export interface CredentialRoutePickerProps {
  options: readonly CredentialRouteOption[];
  selected: readonly string[];
  multiple?: boolean;
  disabled?: boolean;
  emptyText?: string;
  onChange: (next: string[]) => void;
}

/**
 * Compatibility wrapper forwarding single-select usage to the minimal
 * `CredentialRouteSelect` dropdown.
 */
export function CredentialRoutePicker({
  options,
  selected,
  disabled = false,
  emptyText,
  onChange,
}: CredentialRoutePickerProps) {
  useLang();
  if (options.length === 0) {
    return (
      <span className="empty-note">
        {emptyText ?? t('请先在「凭据与模型」中启用至少一个模型。')}
      </span>
    );
  }
  return (
    <CredentialRouteSelect
      options={options}
      value={selected[0] ?? ''}
      disabled={disabled}
      onChange={(next) => onChange(next ? [next] : [])}
    />
  );
}

export default CredentialRouteSelect;
