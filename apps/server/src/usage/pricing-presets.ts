import type { ModelPricingPreset } from '@super-agent/protocol';

/**
 * Built-in reference unit-price presets (per 1M tokens) for common models.
 * These are advisory starting points only — actual cost estimation always uses
 * the pricing explicitly configured on credentials, never these presets.
 */
const PRESET_DEFINITIONS: ModelPricingPreset[] = [
  {
    id: 'claude-opus-4',
    label: 'Claude Opus 4 系列',
    matchPattern: 'claude-opus-4*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 15,
      outputPerMillion: 75,
      cacheReadPerMillion: 1.5,
      cacheCreationPerMillion: 18.75,
    },
  },
  {
    id: 'claude-sonnet-4',
    label: 'Claude Sonnet 4 系列',
    matchPattern: 'claude-sonnet-4*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheCreationPerMillion: 3.75,
    },
  },
  {
    id: 'claude-haiku-4',
    label: 'Claude Haiku 4 系列',
    matchPattern: 'claude-haiku-4*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1,
      outputPerMillion: 5,
      cacheReadPerMillion: 0.1,
      cacheCreationPerMillion: 1.25,
    },
  },
  {
    id: 'claude-3-7-sonnet',
    label: 'Claude 3.7 Sonnet',
    matchPattern: 'claude-3-7-sonnet*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 3,
      outputPerMillion: 15,
      cacheReadPerMillion: 0.3,
      cacheCreationPerMillion: 3.75,
    },
  },
  {
    id: 'gpt-5',
    label: 'GPT-5',
    matchPattern: 'gpt-5*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.125,
    },
  },
  {
    id: 'gpt-5-codex',
    label: 'GPT-5 Codex',
    matchPattern: 'gpt-5-codex*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.125,
    },
  },
  {
    id: 'gpt-4-1',
    label: 'GPT-4.1',
    matchPattern: 'gpt-4.1*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.5,
    },
  },
  {
    id: 'o3',
    label: 'OpenAI o3',
    matchPattern: 'o3*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.5,
    },
  },
  {
    id: 'o4-mini',
    label: 'OpenAI o4-mini',
    matchPattern: 'o4-mini*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.1,
      outputPerMillion: 4.4,
      cacheReadPerMillion: 0.275,
    },
  },
  {
    id: 'codex-mini',
    label: 'Codex Mini',
    matchPattern: 'codex-mini*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.5,
      outputPerMillion: 6,
      cacheReadPerMillion: 0.375,
    },
  },
  {
    id: 'gemini-2-5-pro',
    label: 'Gemini 2.5 Pro',
    matchPattern: 'gemini-2.5-pro*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 1.25,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.31,
    },
  },
  {
    id: 'gemini-2-5-flash',
    label: 'Gemini 2.5 Flash',
    matchPattern: 'gemini-2.5-flash*',
    pricing: {
      currency: 'USD',
      inputPerMillion: 0.15,
      outputPerMillion: 0.6,
      cacheReadPerMillion: 0.0375,
    },
  },
  {
    id: 'deepseek-v3',
    label: 'DeepSeek V3',
    matchPattern: 'deepseek-v3*',
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.5,
    },
  },
  {
    id: 'deepseek-v4',
    label: 'DeepSeek V4',
    matchPattern: 'deepseek-v4*',
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.5,
    },
  },
  {
    id: 'deepseek-r1',
    label: 'DeepSeek R1',
    matchPattern: 'deepseek-r1*',
    pricing: {
      currency: 'CNY',
      inputPerMillion: 4,
      outputPerMillion: 16,
      cacheReadPerMillion: 1,
    },
  },
  {
    id: 'glm-4',
    label: 'GLM-4 系列',
    matchPattern: 'glm-4*',
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2,
      outputPerMillion: 2,
    },
  },
  {
    id: 'glm-5',
    label: 'GLM-5',
    matchPattern: 'glm-5*',
    pricing: {
      currency: 'CNY',
      inputPerMillion: 2,
      outputPerMillion: 8,
      cacheReadPerMillion: 0.4,
    },
  },
];

/** Return fresh copies of the built-in reference pricing presets. */
export function getPricingPresets(): ModelPricingPreset[] {
  return PRESET_DEFINITIONS.map((preset) => ({
    ...preset,
    pricing: { ...preset.pricing },
  }));
}
