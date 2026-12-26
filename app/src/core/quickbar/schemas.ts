import { z } from 'zod';
import { parseTaskSource } from '../tasks/parseSource';
import { FOCUSED_PAGE, QUICKBAR_INPUT_MAX, QUICKBAR_TEXT_MAX } from './types';

const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const leafId = z.string().min(1).max(64);

export const resolveInput = z.strictObject({
  /** Assistant text is checked by askTextRefusal; other text answers `too_long` above QUICKBAR_TEXT_MAX. */
  text: z.string().max(QUICKBAR_INPUT_MAX),
  requestId,
  mode: z.enum(['local', 'full']),
  /** The `leafId` of `quickbar.open`, if any. */
  leafId: leafId.optional(),
});

/** The source a bar proposal may give `task_start`: never a prompt. */
export const taskSourceText = z
  .string()
  .trim()
  .min(1)
  .max(QUICKBAR_TEXT_MAX)
  .refine((value) => value === FOCUSED_PAGE || parseTaskSource(value).kind !== 'prompt');

export const openInput = z.strictObject({ leafId: leafId.optional() });
export const cancelInput = z.strictObject({ requestId: requestId.optional() });
export const settingsSetInput = z.strictObject({ modelHelp: z.boolean() });

export const modelAnswerSchema = z.strictObject({
  command: z
    .string()
    .regex(/^[a-z]+(_[a-z0-9]+)+$/)
    .nullable(),
  input: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string().min(1).max(200),
});

export const quickbarSettingsFileSchema = z.object({ schema: z.number().int().min(1), modelHelp: z.boolean() });
