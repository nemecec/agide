import type { AssistantEvents } from './events';
import { callSummary } from './auditText';
import type { SqliteAuditStore } from './auditStore';
import type { Caller } from '../commands/types';
import type { AssistantLaunchInput, LaunchResult, AuditEntry, ApplyOrganise } from './types';
import type { AskResult } from './ask';
import { assistantLaunchInputSchema, organiseInput, focusInput, askInput, auditListInput, auditUndoInput } from './schemas';
import { CommandError } from '../commands/types';
import type { InboxItem } from '../inbox/types';
import type { NodeId, TreeService } from '../tree/types';
import { requireAssistant } from './caller';
import type { AssistantLifecycle } from './lifecycle';
import type { TrustedPreferences } from './preferences';
import { nodeView, inboxSummary, type ProjectionFacts } from './projection';
import type { AssistantRegistry } from './registry';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { registerTable, type CommandTable, type TableHandlers } from '../commands/commandTable';
import { assistantSettingsSchema, disableInput, emptyInput, preferencesConfirmInput, treeInput } from './schemas';

const SWITCH_EXEMPT = "The assistant's switch and state are the user's.";
const SETTINGS_EXEMPT = "Only the user sets the assistant's model and budgets.";

/**
 * The commands of the personal assistant (section 6.4). Its reads and actions are tools of the tool set `assistant` alone; the switch, the
 * settings and the confirmations are the user's and no tool.
 */
export const ASSISTANT_COMMANDS = {
  assistant_context: {
    title: 'What the user looks at',
    description:
      'Returns the nodes the user has in front: current is the focused node, secondary the one beside it; each is absent when there is none. The app gives a title only when the user, the app or you wrote it: any other title is null, and descriptor, a text the app makes from facts, describes the node. handover, when present, is the app\'s summary for you at the start of this session.',
    input: emptyInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_tree: {
    title: 'Task tree for the assistant',
    description:
      'Lists the nodes of the task tree, at most 500, with facts about their sessions, tasks, labels and browser tabs. folderId limits the list to one folder, depth to a number of levels. The app gives a title only when the user, the app or you wrote it: any other title is null, and descriptor, a text the app makes from facts, describes the node. A reference to a repository or a Jira project in which the user started no task appears as refHash. truncated true means that more nodes exist; ask again for one folder.',
    input: treeInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_inbox: {
    title: 'Inbox for the assistant',
    description:
      'Returns the open inbox items without the text that agents or pages wrote: open counts them by kind and urgency, appItems hold a line the app wrote, otherItems only the ids, the kind, the origin and the time. The user reads the text of an item in the inbox.',
    input: emptyInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_preferences: {
    title: 'Preferences of the user',
    description:
      'Returns the text of the user\'s preferences note that the app trusts, with its revision and optional validated noteId. Propose corrections only on that noteId with note_append or note_edit, and wait for user approval of the complete change. Ask for Confirm when changedOutside is true; do not replace unseen truncated text. truncated true means that the note holds more text than the answer. changedOutside true means that the note changed and the user has not confirmed the change; the text is then the last confirmed one.',
    input: emptyInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_launch: {
    title: 'Start work for the user',
    description:
      'Starts a task or a swarm in a folder of the tree once the user approves it on a card in the app. launch.kind "task" takes source (a pull request, a Jira key, or a prompt you write from the user\'s request), parentFolderId, and optional instruction, repoPath, base and permissionMode. launch.kind "swarm" takes a swarm definition and parentFolderId. The parent is a folder of the user; make one with assistant_organise when none fits. The Assistant folder, the setup folder and the folders of tasks and swarms are refused. Returns ids and codes only. not_approved means that the user did not approve this launch on its card: say so, and ask again only when the user wants it. A started task does not report to you.',
    input: assistantLaunchInputSchema,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_organise: {
    title: 'Organise the tree',
    description:
      'Creates folders, moves nodes and renames nodes: 1 to 20 operations, run in order. $0, $1, … names the folder that the operation with that number in this batch created. A title has 1 to 60 visible characters. The first operation that is refused stops the batch, and the ones before it stay. A move that would let a session reach more than before answers widens_reach; the user can make it by hand. Nothing is removed. The user sees each operation in Activity and can undo it.',
    input: organiseInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_focus: {
    title: 'Show a node',
    description: 'Brings a node to the front of the window, as if the user had selected it. Use it when the user asks to see the node.',
    input: focusInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
  },
  assistant_events: {
    title: 'Read events',
    description: 'Returns what happened in the app since you last asked, oldest first, as kinds, ids, states and times, and marks it read. truncated means that older unread events were dropped. It does not wait.',
    input: emptyInput, ui: false, mcp: true, toolSets: ['assistant'],
  },
  assistant_digest: {
    title: 'Count the open work',
    description: 'Returns counts: sessions and open inbox items per folder, sessions by status, open items by kind, pending proposals by kind. The Assistant folder is left out.',
    input: emptyInput, ui: false, mcp: true, toolSets: ['assistant'],
  },
  assistant_state: {
    title: 'State of the assistant',
    description: 'Returns the assistant\'s state, its settings, the reason when it did not start, and the trusted text of the preferences.',
    input: emptyInput,
    ui: {},
    mcp: false,
    mcpExempt: SWITCH_EXEMPT,
  },
  assistant_enable: {
    title: 'Turn on the assistant',
    description: 'Turns the personal assistant on and starts a fresh session of it in the Assistant folder. Returns its state.',
    input: emptyInput,
    ui: {},
    mcp: false,
    mcpExempt: SWITCH_EXEMPT,
  },
  assistant_disable: {
    title: 'Turn off the assistant',
    description: 'Stops the assistant\'s session and keeps its folder; with remove the folder goes with its leaf and the preferences note. Returns its state.',
    input: disableInput,
    ui: {},
    mcp: false,
    mcpExempt: SWITCH_EXEMPT,
  },
  assistant_preferences_make: {
    title: 'Make a new preferences note',
    description: 'Creates a starter after invalid preferences identity, preserving old notes and text. Returns the assistant state.',
    input: emptyInput,
    ui: {},
    mcp: false,
    mcpExempt: 'Only the user replaces the preferences identity.',
  },
  assistant_preferences_confirm: {
    title: 'Confirm the preferences',
    description: 'Makes the text of the preferences note at the given revision the text the assistant reads. Returns whether the note is at that revision.',
    input: preferencesConfirmInput,
    ui: {},
    mcp: false,
    mcpExempt: 'Only the user says which preferences the assistant reads.',
  },
  assistant_settings_get: {
    title: 'Settings of the assistant',
    description: 'Returns the model, the daily estimates and the wake settings of the assistant.',
    input: emptyInput,
    ui: {},
    mcp: false,
    mcpExempt: SETTINGS_EXEMPT,
  },
  assistant_settings_set: {
    title: 'Change the settings of the assistant',
    description: 'Replaces the settings of the assistant. Returns the settings.',
    input: assistantSettingsSchema,
    ui: {},
    mcp: false,
    mcpExempt: SETTINGS_EXEMPT,
  },
  assistant_restart_fresh: {
    title: 'Start fresh',
    description: 'Ends the assistant\'s session and starts a fresh one in a new leaf. Returns the id of the new leaf.',
    input: emptyInput,
    ui: { menu: 'tree-node' },
    mcp: false,
    mcpExempt: 'Only the user starts the assistant afresh.',
  },
  assistant_ask: {
    title: 'Ask the assistant',
    description: "Types one line of the user into the assistant's session while it is idle and submits it. Returns sent, with the reason when it is false.",
    input: askInput,
    ui: {},
    mcp: false,
    mcpExempt: "The user's own words to the assistant.",
  },
  assistant_audit_list: {
    title: 'Activity of the assistant',
    description: 'Returns what the assistant did, the last first. With before, only the rows written before that one.',
    input: auditListInput,
    ui: {},
    mcp: false,
    mcpExempt: "The user's view of what the assistant did.",
  },
  assistant_audit_undo: {
    title: 'Undo what the assistant did',
    description: 'Takes back one operation of the assistant on the tree when nothing changed the same part of the node since. Returns undone, or skipped with the reason.',
    input: auditUndoInput,
    ui: {},
    mcp: false,
    mcpExempt: "Only the user undoes the assistant's work.",
  },
} as const satisfies CommandTable;

/** The commands on tasks, reminders and the inbox that the assistant may call in its own folder (section 6.4). */
export const OWN_FOLDER_COMMANDS: readonly string[] = [
  'reminder_create', 'reminder_list', 'reminder_update', 'reminder_set_enabled', 'task_create', 'task_list', 'task_update', 'inbox_post',
];

export type AssistantCommandHandlers = TableHandlers<typeof ASSISTANT_COMMANDS>;

/** Registers the assistant's commands; returns the function that unregisters them. */
export const registerAssistantCommands = (registry: CommandRegistry, handlers: AssistantCommandHandlers): (() => void) => registerTable(registry, ASSISTANT_COMMANDS, handlers);

export const ASSISTANT_CALL_FAILED = 'The app could not do this; the user finds the reason in the app log';
export const ASSISTANT_READS: readonly string[] = [
  'assistant_context', 'assistant_tree', 'assistant_inbox', 'assistant_preferences', 'task_list', 'reminder_list',
  'reader_result', 'proposal_result', 'janitor_rules', 'assistant_events', 'assistant_digest',
];
const OWN_ROWS: readonly string[] = ['assistant_launch', 'assistant_organise'];
export interface AssistantCallDeps {
  readonly registry: AssistantRegistry;
  readonly tree: Pick<TreeService, 'get'>;
  readonly audit: Pick<SqliteAuditStore, 'begin' | 'finish'>;
  readonly log: (commandId: string, error: unknown) => void;
}
export function assistantCalls(deps: AssistantCallDeps): Parameters<CommandRegistry['setAssistantCalls']>[0] {
  const safe = async (commandId: string, run: () => Promise<unknown>) => {
    try { return await run(); } catch (error) {
    if (error instanceof CommandError) throw error;
      deps.log(commandId, error);
      throw new CommandError('failed', ASSISTANT_CALL_FAILED);
    }
  };
  return async (commandId, input, caller, run) => {
    if (OWN_ROWS.includes(commandId)) return safe(commandId, run);
    const assistant = requireAssistant(caller, deps.registry);
    if (OWN_FOLDER_COMMANDS.includes(commandId) && assistant.folderId !== deps.registry.folderId) {
      throw new CommandError('refused', 'The assistant uses this command in its own folder only');
    }
    if (ASSISTANT_READS.includes(commandId)) return safe(commandId, run);
    let id: string;
    try { id = deps.audit.begin({ sessionId: assistant.sessionId, command: commandId, summary: callSummary(commandId, input, deps.tree) }); }
    catch (error) { deps.log(commandId, error); throw new CommandError('failed', ASSISTANT_CALL_FAILED); }
    try {
      const answer = await run();
      deps.audit.finish(id, 'ok');
      return answer;
    } catch (error) {
      if (error instanceof CommandError) { if (error.code === 'failed') deps.log(commandId, error); deps.audit.finish(id, error.code === 'failed' ? 'failed' : 'refused', error.code); throw error; }
      deps.audit.finish(id, 'failed', 'failed');
      deps.log(commandId, error);
      throw new CommandError('failed', ASSISTANT_CALL_FAILED);
    }
  };
}
export interface AssistantReads {
  context(): Promise<{ readonly current?: NodeId; readonly secondary?: NodeId }>;
  facts(nodeIds: readonly NodeId[]): Promise<ProjectionFacts>;
  inboxItems(): readonly InboxItem[];
}
export interface AssistantHandlerDeps {
  readonly events: Pick<AssistantEvents, 'read' | 'digest' | 'today' | 'wakeTurn'>;
  readonly launch: (launch: AssistantLaunchInput, caller: Caller, rawInput: unknown, signal?: AbortSignal) => Promise<LaunchResult>;
  readonly organise: ApplyOrganise;
  readonly ask: (text: string, caller: Caller) => Promise<AskResult>;
  readonly focus: (nodeId: NodeId) => void;
  readonly audit: {
    list(input: { readonly before?: string | undefined; readonly limit: number }): readonly AuditEntry[];
    undo(auditId: string): { readonly status: 'undone' } | { readonly status: 'skipped'; readonly reason: string };
  };
  readonly registry: AssistantRegistry;
  readonly tree: Pick<TreeService, 'get' | 'children'>;
  readonly lifecycle: AssistantLifecycle;
  readonly preferences: TrustedPreferences;
  readonly reads: AssistantReads;
  readonly projection?: Pick<typeof import('./projection'), 'nodeView' | 'inboxSummary'>;
}
const TREE_NODES_MAX = 500;
export function createAssistantHandlers(deps: AssistantHandlerDeps): AssistantCommandHandlers {
  const projection = deps.projection ?? { nodeView, inboxSummary };
  const project = (id: string | undefined, facts: ProjectionFacts) => {
    const node = id === undefined ? undefined : deps.tree.get(id);
    return node === undefined ? undefined : projection.nodeView(node, facts);
  };
  return {
    assistant_context: async (_input, ctx) => {
      requireAssistant(ctx.caller, deps.registry);
      const context = await deps.reads.context();
      const facts = await deps.reads.facts([context.current, context.secondary].filter((id): id is string => id !== undefined));
      const current = project(context.current, facts);
      const secondary = project(context.secondary, facts);
      return { ...(current ? { current } : {}), ...(secondary ? { secondary } : {}) };
    },
    assistant_tree: async (input, ctx) => {
      requireAssistant(ctx.caller, deps.registry);
      if (input.folderId != null) {
        const folder = deps.tree.get(input.folderId);
        if (!folder) throw new CommandError('not_found', 'The folder does not exist');
        if (folder.kind !== 'folder') throw new CommandError('invalid_input', 'The node is not a folder');
      }
      const ids: string[] = [];
      const visit = (parent: string | null, level: number): void => {
        if (input.depth !== undefined && level > input.depth) return;
        for (const node of deps.tree.children(parent)) {
          if (ids.length > TREE_NODES_MAX) return;
          ids.push(node.id);
          if (node.kind === 'folder') visit(node.id, level + 1);
        }
      };
      visit(input.folderId ?? null, 1);
      const truncated = ids.length > TREE_NODES_MAX;
      const shown = ids.slice(0, TREE_NODES_MAX);
      const facts = await deps.reads.facts(shown);
      return { nodes: shown.flatMap((id) => { const node = project(id, facts); return node === undefined ? [] : [node]; }), truncated };
    },
    assistant_inbox: (_input, ctx) => { requireAssistant(ctx.caller, deps.registry); return projection.inboxSummary(deps.reads.inboxItems().filter((item) => item.state !== 'done')); },
    assistant_preferences: (_input, ctx) => { requireAssistant(ctx.caller, deps.registry); return deps.preferences.answer(deps.lifecycle.preferencesNoteId()); },
    assistant_launch: ({ launch }, ctx) => deps.launch(launch, ctx.caller, ctx.rawInput, ctx.signal),
    assistant_organise: ({ ops }, ctx) => deps.organise(ops, requireAssistant(ctx.caller, deps.registry)),
    assistant_focus: ({ nodeId }, ctx) => {
      requireAssistant(ctx.caller, deps.registry);
      if (deps.events.wakeTurn()) throw new CommandError('refused', 'The user did not ask for this turn');
      if (!deps.tree.get(nodeId)) throw new CommandError('not_found', 'The node does not exist');
      deps.focus(nodeId);
      return { focused: true };
    },
    assistant_ask: ({ text }, ctx) => deps.ask(text, ctx.caller),
    assistant_audit_list: input => deps.audit.list(input),
    assistant_audit_undo: ({ auditId }) => deps.audit.undo(auditId),
    assistant_events: (_input, ctx) => { requireAssistant(ctx.caller, deps.registry); return deps.events.read(); },
    assistant_digest: (_input, ctx) => { requireAssistant(ctx.caller, deps.registry); return deps.events.digest(); },
    assistant_state: () => ({ ...deps.lifecycle.view(), today: deps.events.today() }),
    assistant_enable: () => deps.lifecycle.enable(),
    assistant_disable: (input) => deps.lifecycle.disable(input.remove ?? false),
    assistant_restart_fresh: () => deps.lifecycle.restart(),
    assistant_settings_get: () => deps.lifecycle.settings(),
    assistant_settings_set: (input) => deps.lifecycle.setSettings(input),
    assistant_preferences_make: () => deps.lifecycle.makePreferences(),
    assistant_preferences_confirm: ({ revision }) => {
      const id = deps.lifecycle.view().state.preferencesNoteId;
      return { confirmed: id === undefined ? false : deps.preferences.confirm(id, revision) };
    },
  };
}
