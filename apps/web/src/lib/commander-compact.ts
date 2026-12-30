import {
  DEFAULT_COMMANDER_COMPACT_LEVEL,
  type CommanderCompactLevel,
} from '@super-agent/protocol';
import { t } from '../i18n/index.ts';

/** Canonical order for the four Commander compaction tiers. */
export const COMMANDER_COMPACT_LEVELS: readonly CommanderCompactLevel[] = [
  'standard',
  'large',
  'xlarge',
  'max',
];

/** ChipSelect value for a Commander session; `global` means follow the global default. */
export type CommanderCompactSelectValue = CommanderCompactLevel | 'global';

export interface CommanderCompactOptionMeta {
  level: CommanderCompactLevel;
  label: string;
  description: string;
}

/** Short tier label shared by settings cards and session dropdowns. */
export function commanderCompactLabel(level: CommanderCompactLevel): string {
  switch (level) {
    case 'standard':
      return t('紧凑 · 120K');
    case 'large':
      return t('均衡 · 256K');
    case 'xlarge':
      return t('扩展 · 512K');
    case 'max':
      return t('深度 · 自适应');
    default:
      return commanderCompactLabel(DEFAULT_COMMANDER_COMPACT_LEVEL);
  }
}

/** One-line explanation of the tier in the settings page. */
export function commanderCompactDescription(level: CommanderCompactLevel): string {
  switch (level) {
    case 'standard':
      return t('更省 Token，适合短对话');
    case 'large':
      return t('推荐 · 兼顾记忆与成本');
    case 'xlarge':
      return t('长上下文记忆，适合大型复杂任务');
    case 'max':
      return t('自动适配模型可用上限');
    default:
      return commanderCompactDescription(DEFAULT_COMMANDER_COMPACT_LEVEL);
  }
}

/** Options for the settings page segmented cards. */
export function commanderCompactOptionMetas(): CommanderCompactOptionMeta[] {
  return COMMANDER_COMPACT_LEVELS.map((level) => ({
    level,
    label: commanderCompactLabel(level),
    description: commanderCompactDescription(level),
  }));
}

/** Session override (`null` / `undefined`) falls back to the global default tier. */
export function resolveEffectiveCommanderCompactLevel(
  sessionLevel: CommanderCompactLevel | null | undefined,
  globalLevel: CommanderCompactLevel | null | undefined,
): CommanderCompactLevel {
  return sessionLevel ?? globalLevel ?? DEFAULT_COMMANDER_COMPACT_LEVEL;
}

/** Label shown in the topbar trigger; overrides show their tier, follow-global stays compact. */
export function commanderCompactTriggerLabel(
  sessionLevel: CommanderCompactLevel | null | undefined,
): string {
  return sessionLevel ? commanderCompactLabel(sessionLevel) : t('跟随全局');
}

/** Dropdown option label for following the global setting. */
export function commanderCompactFollowGlobalLabel(
  globalLevel: CommanderCompactLevel | null | undefined,
): string {
  const effective = resolveEffectiveCommanderCompactLevel(null, globalLevel);
  return t('跟随全局（当前为 {level}）', { level: commanderCompactLabel(effective) });
}

export function commanderCompactSelectValue(
  sessionLevel: CommanderCompactLevel | null | undefined,
): CommanderCompactSelectValue {
  return sessionLevel ?? 'global';
}

export function commanderCompactLevelFromSelect(
  value: CommanderCompactSelectValue,
): CommanderCompactLevel | null {
  return value === 'global' ? null : value;
}

export interface CommanderCompactSelectOption {
  value: CommanderCompactSelectValue;
  label: string;
  hint: string;
}

/** Options for the Commander session topbar selector. */
export function commanderCompactSelectOptions(
  globalLevel: CommanderCompactLevel | null | undefined,
): CommanderCompactSelectOption[] {
  const effectiveGlobal = resolveEffectiveCommanderCompactLevel(null, globalLevel);
  return [
    {
      value: 'global',
      label: commanderCompactFollowGlobalLabel(effectiveGlobal),
      hint: t('使用设置页的全局阈值'),
    },
    ...COMMANDER_COMPACT_LEVELS.map((level) => ({
      value: level,
      label: commanderCompactLabel(level),
      hint: commanderCompactDescription(level),
    })),
  ];
}

/** Only Commander sessions expose the compaction tier override. */
export function supportsCommanderCompactOverride(role: string | null | undefined): boolean {
  return role === 'commander';
}
