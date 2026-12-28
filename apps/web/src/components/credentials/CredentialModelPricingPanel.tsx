import type { CredentialModel, ModelPricingPreset } from '@super-agent/protocol';
import { t } from '../../i18n/index.ts';
import {
  isInvalidPriceValue,
  parsePricingDraft,
  presetMatchesModelId,
  type PricingCurrency,
  type PricingDraft,
} from './credential-ui-helpers.ts';

export interface CredentialModelPricingPanelProps {
  model: CredentialModel;
  draft: PricingDraft;
  pricingPresets: readonly ModelPricingPreset[];
  onClose: () => void;
  onFieldChange: (
    model: CredentialModel,
    field: 'input' | 'output' | 'cacheRead' | 'cacheCreation',
    value: string,
  ) => void;
  onCurrencyChange: (model: CredentialModel, currency: PricingCurrency) => void;
  onApplyPreset: (model: CredentialModel, preset: ModelPricingPreset) => void;
  onClear: (model: CredentialModel) => void;
}

export function CredentialModelPricingPanel({
  model,
  draft,
  pricingPresets,
  onClose,
  onFieldChange,
  onCurrencyChange,
  onApplyPreset,
  onClear,
}: CredentialModelPricingPanelProps) {
  const parsed = parsePricingDraft(draft);
  const recommendedPreset = pricingPresets.find((preset) =>
    presetMatchesModelId(preset.matchPattern, model.id),
  );
  const orderedPresets = recommendedPreset
    ? [recommendedPreset, ...pricingPresets.filter((preset) => preset.id !== recommendedPreset.id)]
    : pricingPresets;

  return (
    <div className="cv-pricing-panel">
      <div className="cv-pricing-head">
        <span className="cv-pricing-title">{t('模型单价')}</span>
        <span className="cv-pricing-note">{t('参考价，可按实际账单修改')}</span>
        <button type="button" className="icon-btn" title={t('收起')} onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="cv-pricing-toolbar">
        <select
          className="cv-input cv-pricing-preset-select"
          value=""
          aria-label={t('套用参考预设')}
          onChange={(e) => {
            const preset = pricingPresets.find((item) => item.id === e.target.value);
            if (preset) onApplyPreset(model, preset);
          }}
        >
          <option value="">{t('套用参考预设…')}</option>
          {orderedPresets.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.id === recommendedPreset?.id
                ? t('★ {label}（推荐）', { label: preset.label })
                : preset.label}
            </option>
          ))}
        </select>
        {recommendedPreset && (
          <button
            type="button"
            className="btn cv-pricing-apply-btn"
            onClick={() => onApplyPreset(model, recommendedPreset)}
          >
            {t('套用推荐')}
          </button>
        )}
        <div className="cv-currency-toggle" role="group" aria-label={t('币种')}>
          <button
            type="button"
            className={draft.currency === 'USD' ? 'active' : ''}
            onClick={() => onCurrencyChange(model, 'USD')}
          >
            USD ($)
          </button>
          <button
            type="button"
            className={draft.currency === 'CNY' ? 'active' : ''}
            onClick={() => onCurrencyChange(model, 'CNY')}
          >
            CNY (¥)
          </button>
        </div>
      </div>
      <div className="cv-pricing-grid">
        {(
          [
            ['input', t('输入 / 1M'), '0'],
            ['output', t('输出 / 1M'), '0'],
            ['cacheRead', t('缓存读 / 1M'), t('可选')],
            ['cacheCreation', t('缓存写 / 1M'), t('可选')],
          ] as const
        ).map(([field, label, placeholder]) => (
          <label className="cv-pricing-field" key={field}>
            <span className="cv-pricing-field-label">{label}</span>
            <input
              type="number"
              min="0"
              step="any"
              inputMode="decimal"
              className="cv-input"
              aria-invalid={isInvalidPriceValue(draft[field]) || undefined}
              value={draft[field]}
              placeholder={placeholder}
              onChange={(e) => onFieldChange(model, field, e.target.value)}
            />
          </label>
        ))}
      </div>
      <div className="cv-pricing-foot">
        <span
          className={`cv-pricing-msg${parsed.error ? ' is-error' : ''}`}
          title={parsed.error}
        >
          {parsed.error
            ? parsed.error
            : draft.cleared
              ? t('保存后将清除该模型单价')
              : t('单位：每 1M Tokens，可填小数')}
        </span>
        <button type="button" className="btn cv-pricing-clear-btn" onClick={() => onClear(model)}>
          {t('清除单价')}
        </button>
      </div>
    </div>
  );
}
