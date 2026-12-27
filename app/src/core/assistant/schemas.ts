import { HIDDEN } from '../summary/summaryText';
import { swarmDefinitionSchema } from '../swarm/definition';
import { taskStartInputSchema } from '../tasks/types';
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
  reason: z.enum(['hook_transport', 'directory_files', 'directory_writable', 'parent_claude_md', 'no_grant', 'launch_failed', 'stop_failed', 'preferences_missing', 'preferences_moved', 'preferences_leaf', 'preferences_setup', 'login_check']),
  paths: z.array(z.string()).exactOptional(),
  command: z.string().exactOptional(),
});

const taskLaunch = taskStartInputSchema.omit({ confirmBypassPermissions: true }).extend({
  kind: z.literal('task'),
  parentFolderId: id.describe('The folder the task goes into'),
});
const swarmLaunch = z.strictObject({ kind: z.literal('swarm'), definition: swarmDefinitionSchema, parentFolderId: id.describe('The folder the swarm goes into') });

/** One field over the union of the two kinds: the input of a tool is an object schema. */
export const assistantLaunchInputSchema = z.strictObject({ launch: z.discriminatedUnion('kind', [taskLaunch, swarmLaunch]) });

const ref = id.describe('A node id, or $0, $1, … for the folder that the operation with that number in this batch created');
const parentRef = ref.nullable().describe('A folder id, $n, or null for the top level');
const index = z.number().int().min(0).exactOptional().describe('Position among the children; absent puts the node last');

/** The shape of a batch. The references and rules of each operation are checked right before it runs. */
export const organiseInput = z.strictObject({
  ops: z
    .array(
      z.discriminatedUnion('op', [
        z.strictObject({ op: z.literal('create_folder'), parentId: parentRef, title: z.string(), index }),
        z.strictObject({ op: z.literal('move'), nodeId: ref, parentId: parentRef, index }),
        z.strictObject({ op: z.literal('rename'), nodeId: ref, title: z.string() }),
      ]),
    )
    .min(1)
    .max(20),
});

export const focusInput = z.strictObject({ nodeId: id });

/** The longest text `assistant_ask` types, in UTF-16 code units. */
export const ASK_TEXT_MAX = 2_000;

/** Why the app does not type this text into the assistant, or undefined when it may (section 3.1). It judges the trimmed text, which is what the app types. */
export function askTextRefusal(text: string): string | undefined {
  const line = text.trim();
  if (line === '') return 'There is no text for the assistant';
  if (line.length > ASK_TEXT_MAX) return "The text has more than 2,000 characters. Type it in the assistant's terminal";
  if (/[\n\r\u2028\u2029]/.test(line)) return "The text has more than one line. Type it in the assistant's terminal";
  if (HIDDEN.test(line)) return "The text holds a hidden or control character. Type it in the assistant's terminal";
  if (/^[!/#]/.test(line)) return "A text that starts with !, / or # is a command of the terminal. Type it in the assistant's terminal";
  if (line.endsWith('\\')) return "A \\ at the end makes a new line. Type it in the assistant's terminal";
  if (/(?:^|\s):[^\s:]{2,}$/.test(line)) return "A : before the last word opens the emoji list. Type it in the assistant's terminal";
  if (line === '?') return "? alone opens the help. Type it in the assistant's terminal";
  if (line.includes('@')) return "An @ can attach a file. Type it in the assistant's terminal";
  return undefined;
}

export const askInput = z.strictObject({ text: z.string().min(1).max(ASK_TEXT_MAX) });
export const auditListInput = z.strictObject({ before: id.optional(), limit: z.number().int().min(1).max(200) });
export const auditUndoInput = z.strictObject({ auditId: id });
