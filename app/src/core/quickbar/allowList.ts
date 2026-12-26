import { z } from 'zod';
import type { Command } from '../commands/types';
import { STEP_IDS } from '../setup/types';
import { HIDDEN, summaryTextOf } from '../summary/summaryText';
import { parseTaskSource } from '../tasks/parseSource';
import { taskSourceText } from './schemas';
import { FOCUSED_PAGE, QUICKBAR_TITLE_MAX, type QuickbarAction } from './types';

/** What the bar reads of the window and the app at resolve time. None of it is sent to the model. */
export interface QuickbarFacts {
  /** `node.current` of the window, with its kind, title, parent and surface. */
  currentNode(): Promise<{ id: string; kind: 'folder' | 'leaf'; title: string; parentId: string | null; surfaceType?: string } | undefined>;
  nodeTitle(id: string): string | undefined;
  /** The URL of a browser tab leaf, through browser_tab_state. */
  tabUrl(leafId: string): Promise<string | undefined>;
  /** The leafId the last quickbar_open carried: the tab that had the keyboard when the bar opened. */
  openerLeafId(): string | undefined;
  layouts(): readonly { id: string; title: string }[];
  profileName(): string;
  setupStepTitle(step: string): string | undefined;
  /** The registry command, for its title, description and input. */
  command(id: string): Pick<Command, 'id' | 'title' | 'description' | 'input'> | undefined;
  /** The id and title of every registered command, for the rule that names a command outside the list. */
  commands(): readonly { id: string; title: string }[];
}

export interface QuickbarTarget {
  readonly folderId: string | null;
  readonly nodeId?: string;
}

export interface QuickbarEntry {
  readonly id: string;
  /** Why the bar may propose the command. */
  readonly reason: string;
  readonly action: 'invoke' | 'dialog';
  /** The fields a rule or the model may set: a strict object. */
  barInput(facts: QuickbarFacts): z.ZodObject;
  /** `folder-or-top`: the current folder, the parent of the current leaf, else the top level. `folder`: the same without the top level. */
  readonly target: 'none' | 'folder-or-top' | 'folder' | 'node';
  /** The message of `needs_input` when the command is named without a required field. */
  readonly needsInputHint?: string;
  /** A bar input the allow-list test parses with the entry and with the registry command. */
  readonly sample: Readonly<Record<string, unknown>>;
  /** The command input (invoke) or the dialog (dialog) from the parsed bar input and the target. */
  build(input: Record<string, unknown>, target: QuickbarTarget): QuickbarAction;
  preview(input: Record<string, unknown>, target: QuickbarTarget, facts: QuickbarFacts): string;
}

/** Ids the bar must never propose: commands that delete, end, merge, decide, answer, widen access or write (section 5 rule 3). */
export const QUICKBAR_DENY_PATTERN = /_(delete|remove|revoke|stop|interrupt|merge|decide|answer|accept|reject|set_mode|write)/;
export const isDeniedId = (id: string): boolean => QUICKBAR_DENY_PATTERN.test(id) || id.startsWith('browser_extension');

/** A value the preview shows: hidden characters escaped, at most `max` characters, and "…" at the end of a value that was cut. */
const shown = (value: string, max: number = QUICKBAR_TITLE_MAX): string => {
  const whole = summaryTextOf(value, max + 12);
  return [...whole].length <= max ? whole : `${summaryTextOf(value, max - 1)}…`;
};

/** A title the preview shows in full: at most the preview length and no character that it would escape. */
const barTitle = z
  .string()
  .trim()
  .min(1)
  .max(QUICKBAR_TITLE_MAX)
  .refine((value) => value !== FOCUSED_PAGE)
  .refine((value) => !HIDDEN.test(value));

const folderTitle = (target: QuickbarTarget, facts: QuickbarFacts): string =>
  target.folderId === null ? 'the top level' : shown(facts.nodeTitle(target.folderId) ?? 'the folder');

const text = (input: Record<string, unknown>, key: string): string | undefined => (typeof input[key] === 'string' ? input[key] : undefined);

function taskSourcePreview(source: string): string {
  const parsed = parseTaskSource(source);
  if (parsed.kind === 'pull-request') return `Start a task from pull request ${shown(`${parsed.owner}/${parsed.repo}`, QUICKBAR_TITLE_MAX - `#${parsed.number}`.length)}#${parsed.number}`;
  if (parsed.kind === 'jira') return `Start a task from Jira ${shown(parsed.key)}`;
  return `Start a task from ${shown(source)}`;
}

const layoutIds = (facts: QuickbarFacts): z.ZodType => {
  const layouts = facts.layouts();
  const [first, ...rest] = layouts.map((layout) => layout.id);
  if (first === undefined) return z.never();
  // The user names a layout by its title, so the model needs the title of each id.
  return z.enum([first, ...rest]).describe(layouts.map((layout) => `${layout.id}: ${shown(layout.title)}`).join('; '));
};

export const QUICKBAR_ALLOW_LIST: readonly QuickbarEntry[] = [
  {
    id: 'task_start',
    reason: 'The New task dialog shows the repository, the mode and the preview of the start, and only its Start runs task_start; the bar sets the source only.',
    action: 'dialog',
    barInput: () => z.strictObject({ source: taskSourceText.optional() }),
    target: 'folder-or-top',
    sample: { source: 'octo/repo#1' },
    build: (input, target) => {
      const source = text(input, 'source');
      return { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: target.folderId, ...(source === undefined ? {} : { source }) } };
    },
    preview: (input, target, facts) => {
      const source = text(input, 'source');
      return source === undefined ? `New task in ${folderTitle(target, facts)} (opens the dialog)` : `${taskSourcePreview(source)} (opens New task)`;
    },
  },
  {
    id: 'session_create',
    reason: 'The dialog chooses the rest and starts the session.',
    action: 'dialog',
    barInput: () => z.strictObject({}),
    target: 'folder',
    sample: {},
    build: (_input, target) => ({ kind: 'dialog', dialog: { kind: 'new-session', folderId: target.folderId ?? '' } }),
    preview: (_input, target, facts) => `New Claude session in ${folderTitle(target, facts)} (opens the dialog)`,
  },
  {
    id: 'swarm_start',
    reason: 'The dialog shows the definition and its start.',
    action: 'dialog',
    barInput: () => z.strictObject({}),
    target: 'folder-or-top',
    sample: {},
    build: (_input, target) => ({ kind: 'dialog', dialog: { kind: 'new-swarm', parentFolderId: target.folderId } }),
    preview: (_input, target, facts) => `New swarm in ${folderTitle(target, facts)} (opens the dialog)`,
  },
  {
    id: 'setup_open',
    reason: 'It recreates and shows the setup leaves of the profile and posts their reminders again; it changes no setting.',
    action: 'invoke',
    barInput: () => z.strictObject({ step: z.enum(STEP_IDS).optional() }),
    target: 'none',
    sample: { step: 'login' },
    build: (input) => {
      const step = text(input, 'step');
      return { kind: 'invoke', commandId: 'setup_open', input: step === undefined ? {} : { step } };
    },
    preview: (input, _target, facts) => {
      const step = text(input, 'step');
      return step === undefined ? `Open Set up ${shown(facts.profileName())}` : `Open the setup step ${shown(facts.setupStepTitle(step) ?? step)}`;
    },
  },
  {
    id: 'layout_switch',
    reason: 'It changes the view only, and a second switch returns.',
    action: 'invoke',
    barInput: (facts) => z.strictObject({ layoutId: layoutIds(facts) }),
    target: 'none',
    needsInputHint: 'Switch layout needs the layout: type which one and press Enter.',
    sample: { layoutId: 'pair' },
    build: (input) => ({ kind: 'invoke', commandId: 'layout_switch', input: { layoutId: text(input, 'layoutId') } }),
    preview: (input, _target, facts) => {
      const id = text(input, 'layoutId') ?? '';
      return `Switch to the ${shown(facts.layouts().find((layout) => layout.id === id)?.title ?? id)} layout`;
    },
  },
  {
    id: 'ui_create_folder',
    reason: 'An empty folder, removed with Delete.',
    action: 'invoke',
    barInput: () => z.strictObject({ title: barTitle }),
    target: 'folder-or-top',
    needsInputHint: 'New folder needs a title: type it and press Enter.',
    sample: { title: 'Ideas' },
    build: (input, target) => ({ kind: 'invoke', commandId: 'ui_create_folder', input: { title: text(input, 'title'), ...(target.folderId === null ? {} : { parentId: target.folderId }) } }),
    preview: (input, target, facts) => `New folder ${shown(text(input, 'title') ?? '')} in ${folderTitle(target, facts)}`,
  },
  {
    id: 'note_create',
    reason: 'An empty note in the user\'s folder; the body is never taken from the model.',
    action: 'invoke',
    barInput: () => z.strictObject({ title: barTitle.optional() }),
    target: 'folder',
    sample: { title: 'Ideas' },
    build: (input, target) => {
      const title = text(input, 'title');
      return { kind: 'invoke', commandId: 'note_create', input: { ...(title === undefined ? {} : { title }), folderId: target.folderId } };
    },
    preview: (input, target, facts) => {
      const title = text(input, 'title');
      return `New note ${title === undefined ? '' : `${shown(title)} `}in ${folderTitle(target, facts)}`;
    },
  },
  {
    id: 'ui_open_to_side',
    reason: 'It changes the view only.',
    action: 'invoke',
    barInput: () => z.strictObject({}),
    target: 'node',
    sample: {},
    build: (_input, target) => ({ kind: 'invoke', commandId: 'ui_open_to_side', input: { nodeId: target.nodeId } }),
    preview: (_input, target, facts) => `Open ${shown(facts.nodeTitle(target.nodeId ?? '') ?? 'the node')} to the side`,
  },
];

export const allowListEntry = (id: string): QuickbarEntry | undefined => QUICKBAR_ALLOW_LIST.find((entry) => entry.id === id);
