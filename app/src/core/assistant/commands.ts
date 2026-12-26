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
 * The commands of the personal assistant (section 6.4). Its reads are tools of the tool set `assistant` alone; the switch, the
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
      'Returns the text of the user\'s preferences note that the app trusts, with its revision. truncated true means that the note holds more text than the answer. changedOutside true means that the note changed and the user has not confirmed the change; the text is then the last confirmed one.',
    input: emptyInput,
    ui: false,
    mcp: true,
    toolSets: ['assistant'],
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
} as const satisfies CommandTable;

export type AssistantCommandHandlers = TableHandlers<typeof ASSISTANT_COMMANDS>;

/** Registers the assistant's commands; returns the function that unregisters them. */
export const registerAssistantCommands = (registry: CommandRegistry, handlers: AssistantCommandHandlers): (() => void) => registerTable(registry, ASSISTANT_COMMANDS, handlers);

export const ASSISTANT_CALL_FAILED = 'The app could not do this; the user finds the reason in the app log';
export function assistantCalls(log: (commandId: string, error: unknown) => void): Parameters<CommandRegistry['setAssistantCalls']>[0] {
  return async (commandId, _input, _caller, run) => {
    try { return await run(); } catch (error) {
    if (error instanceof CommandError) throw error;
      log(commandId, error);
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
    assistant_preferences: (_input, ctx) => { requireAssistant(ctx.caller, deps.registry); return deps.preferences.answer(deps.lifecycle.view().state.preferencesNoteId); },
    assistant_state: () => deps.lifecycle.view(),
    assistant_enable: () => deps.lifecycle.enable(),
    assistant_disable: (input) => deps.lifecycle.disable(input.remove ?? false),
    assistant_restart_fresh: () => deps.lifecycle.restart(),
    assistant_settings_get: () => deps.lifecycle.settings(),
    assistant_settings_set: (input) => deps.lifecycle.setSettings(input),
    assistant_preferences_confirm: ({ revision }) => {
      const id = deps.lifecycle.view().state.preferencesNoteId;
      return { confirmed: id === undefined ? false : deps.preferences.confirm(id, revision) };
    },
  };
}
