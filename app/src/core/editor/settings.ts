import { z } from 'zod';
import { EDITOR_LIMITS } from './limits';

/** Profile settings of the editor (0047 section 5.2). Every key is optional; absent keys read as the defaults. */
export const editorSettingsSchema = z
  .object({
    fontSize: z.number().int().min(8).max(32).optional(),
    lineHeight: z.number().int().min(10).max(60).optional(),
    wordWrapCode: z.enum(['off', 'on']).optional(),
    maxModels: z.number().int().min(2).max(100).optional(),
    reviewSideBySide: z.boolean().optional(),
    reviewCollapseUnchanged: z.boolean().optional(),
  })
  .strict();

export type EditorSettingsInput = z.infer<typeof editorSettingsSchema>;

export interface EditorSettings {
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly wordWrapCode: 'off' | 'on';
  readonly maxModels: number;
  readonly reviewSideBySide: boolean;
  readonly reviewCollapseUnchanged: boolean;
}

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  fontSize: 13,
  lineHeight: 18,
  wordWrapCode: 'off',
  maxModels: EDITOR_LIMITS.maxModels,
  reviewSideBySide: true,
  reviewCollapseUnchanged: true,
};

export function resolveEditorSettings(input: EditorSettingsInput | undefined): EditorSettings {
  return {
    fontSize: input?.fontSize ?? DEFAULT_EDITOR_SETTINGS.fontSize,
    lineHeight: input?.lineHeight ?? DEFAULT_EDITOR_SETTINGS.lineHeight,
    wordWrapCode: input?.wordWrapCode ?? DEFAULT_EDITOR_SETTINGS.wordWrapCode,
    maxModels: input?.maxModels ?? DEFAULT_EDITOR_SETTINGS.maxModels,
    reviewSideBySide: input?.reviewSideBySide ?? DEFAULT_EDITOR_SETTINGS.reviewSideBySide,
    reviewCollapseUnchanged: input?.reviewCollapseUnchanged ?? DEFAULT_EDITOR_SETTINGS.reviewCollapseUnchanged,
  };
}
