import { z } from 'zod';

const id = z.string().min(1);

/** The input of a command that takes nothing. */
export const emptyInput = z.strictObject({});

export const treeInput = z.strictObject({
  folderId: id.nullable().optional().describe('Id of the folder to list; null or absent lists the whole tree'),
  depth: z.number().int().min(1).max(8).optional().describe('Levels below the folder, 1 to 8'),
});

export const disableInput = z.strictObject({
  /** Removes the Assistant folder with its leaf and the preferences note. */
  remove: z.boolean().optional(),
});

export const preferencesConfirmInput = z.strictObject({ revision: z.number().int().min(1) });

const model = z.enum(['haiku', 'sonnet', 'opus']);
const dailyUsd = z.number().min(0).max(1_000);
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** `AssistantSettings` of section 6.2 with its bounds; also the input of `assistant_settings_set`. */
export const assistantSettingsSchema = z.strictObject({
  model,
  dailyUsd,
  readers: z.strictObject({ model, dailyUsd }),
  wake: z.strictObject({
    facts: z.array(z.enum(['session_ended', 'session_waiting', 'task_started', 'swarm_changed', 'review_ready', 'janitor_card'])),
    minutes: z.number().int().min(5).max(240),
    perDay: z.number().int().min(1).max(96),
    quiet: z.strictObject({ from: timeOfDay, to: timeOfDay }).exactOptional(),
  }),
});

/** The state file `assistant.json` of the profile (section 6.3). */
export const assistantStateFileSchema = z.strictObject({
  schema: z.literal(1),
  enabled: z.boolean(),
  folderId: id.exactOptional(),
  leafId: id.exactOptional(),
  sessionId: id.exactOptional(),
  preferencesNoteId: id.exactOptional(),
  settings: assistantSettingsSchema,
});

/** The reason carried by assistant.changed and assistant_state. */
export const assistantBlockedSchema = z.strictObject({
  reason: z.enum(['hook_transport', 'directory_files', 'directory_writable', 'parent_claude_md', 'no_grant', 'launch_failed', 'stop_failed']),
  paths: z.array(z.string()).exactOptional(),
  command: z.string().exactOptional(),
});
