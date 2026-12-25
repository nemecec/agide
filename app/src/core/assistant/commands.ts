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
