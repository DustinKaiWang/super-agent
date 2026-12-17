import { z } from 'zod';

/* ============================================================
   PROMPT TEMPLATES
   User-customizable system prompt slots (append or override).
   ============================================================ */

export const PromptTemplateKeySchema = z.enum([
  'commander.interactive',
  'commander.goal_runner',
  'commander.goal_handover',
  'goal.draft_blueprint',
  'operator.goal_guardrails',
]);
export type PromptTemplateKey = z.infer<typeof PromptTemplateKeySchema>;

export const PromptTemplateModeSchema = z.enum(['append', 'override']);
export type PromptTemplateMode = z.infer<typeof PromptTemplateModeSchema>;

export const PromptTemplateEntrySchema = z.object({
  key: PromptTemplateKeySchema,
  title: z.string(),
  description: z.string(),
  mode: PromptTemplateModeSchema,
  customContent: z.string(),
  defaultContent: z.string(),
  updatedAt: z.string().nullable().optional(),
  isCustomized: z.boolean(),
});
export type PromptTemplateEntry = z.infer<typeof PromptTemplateEntrySchema>;

export const UpdatePromptTemplateInputSchema = z.object({
  key: PromptTemplateKeySchema,
  mode: PromptTemplateModeSchema,
  customContent: z.string(),
});
export type UpdatePromptTemplateInput = z.infer<typeof UpdatePromptTemplateInputSchema>;

export const PromptTemplateEffectivePreviewSchema = z.object({
  key: PromptTemplateKeySchema,
  mode: PromptTemplateModeSchema,
  effectivePrompt: z.string(),
  estimatedTokens: z.number().int().nonnegative(),
  charCount: z.number().int().nonnegative(),
});
export type PromptTemplateEffectivePreview = z.infer<typeof PromptTemplateEffectivePreviewSchema>;
