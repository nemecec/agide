import { SHARED_RESOURCE, scratchSwarm, type Side } from './foreignIdsWorld';

/** Each tool has behavioral inputs here and explicit field classifications in foreignFieldClasses.ts. */

/** What an id field refers to: the property of a `Side` that holds the id of that kind. */
export type IdKind = 'folder' | 'session' | 'sessionLeaf' | 'note' | 'noteLeaf' | 'tab' | 'tabLeaf' | 'mount' | 'task' | 'reminder' | 'item' | 'ask' | 'request' | 'swarm' | 'changeset' | 'resource' | 'lease' | 'message' | 'run' | 'cleanup';

export interface IdField {
  readonly kind: IdKind;
  /** The code of the answer to an id of the foreign folder and to an id that nothing has. A launch and a batch of the assistant hold it in their result. */
  readonly foreign: string;
  readonly unknown: string;
  /** The code of the answer to a node or a session of the sealed Assistant folder; for the fields of the assistant's tools. */
  readonly sealed?: string;
  /** A valid input with this field, where that of the row does not take it. */
  readonly input?: ToolRow['input'];
}

/** Makes things in the caller's folder that a tool may use up. */
export interface Make {
  leaf(): Promise<string>;
  task(): Promise<string>;
  reminder(): Promise<string>;
  item(): Promise<string>;
  swarm(): Promise<string>;
  lease(): Promise<string>;
  session(): Promise<string>;
  /** A tab that the caller's session opened. */
  tab(): Promise<number>;
  /** A proposal of the assistant; no tool uses it up, so every call names the same one. */
  proposal(): Promise<string>;
}

export interface ToolRow {
  /** A valid input that names things of the caller's own folder only. */
  readonly input: (own: Side, make: Make) => object | Promise<object>;
  /** The answer to that input; `ok` when absent. */
  readonly answer?: string;
  readonly ids?: Readonly<Record<string, IdField>>;
  /** Fields that look like ids or paths and name nothing of a folder, each with the reason. */
  readonly other?: Readonly<Record<string, string>>;
  /** Who calls it: the session of the folder, a running reviewer or a swarm agent. */
  readonly as?: 'session' | 'reviewer' | 'worker' | 'assistant';
}

/** `out_of_scope` for an id of another folder, `not_found` for an id that nothing has. */
const scoped = (kind: IdKind): IdField => ({ kind, foreign: 'out_of_scope', unknown: 'not_found' });
/** One answer for both, so it says nothing about the id. */
const same = (kind: IdKind, code: string): IdField => ({ kind, foreign: code, unknown: code });

const POINTERS = { 'patch[].path': 'a JSON pointer into the layout', 'patch[].from': 'a JSON pointer into the layout' };
const LAYOUT = { layoutId: 'layouts belong to the window, not to a folder' };
const LINK = { 'link.nodeId': scoped('noteLeaf') };
const MOUNT_PATH = { path: 'relative to the mount; the paths that leave it have tests of their own' };
const REPLACE_TITLE = [{ op: 'replace', path: '/title', value: 'Renamed' }];
/** Fields of a swarm definition that name nothing of a folder. */
const IN_DEFINITION = {
  'definition.repository.base': 'a branch of the selected repository',
  'definition.agents[].name': 'a name defined in this swarm',
  'definition.agents[].dependsOn[]': 'a name defined in this swarm',
  'definition.agents[].owns[]': 'a repository path of this swarm',
  'definition.agents[].tools.available[]': 'a tool name',
  'definition.agents[].tools.deny[]': 'a tool name',
  'definition.purpose.commitId': 'a commit of the repository of the definition',
  'definition.purpose.policyHash': 'a review policy of the repository of the definition',
  'definition.repository.path': 'repository facts may be inspected before authorization; error ordering for an unused foreign repository is not covered',
};
const IN_SOURCE = { base: 'a branch in the selected repository', repoPath: 'one of the repositories that the profile used in an earlier task start' };
const inLaunch = (fields: Readonly<Record<string, string>>) => Object.fromEntries(Object.entries(fields).map(([path, why]) => [`launch.${path}`, why]));
const report = { verdict: 'accept', claimCheck: 'confirmed', summary: 'fine', findings: [] };

export const TOOLS: Readonly<Record<string, ToolRow>> = {
  // The tree and the window.
  ui_list_surface_types: { input: () => ({}) },
  ui_list_tree: { input: () => ({}) },
  surfaces_list: { input: () => ({}) },
  ui_create_folder: { input: () => ({ title: 'new' }), ids: { parentId: scoped('folder') } },
  ui_create_leaf: {
    input: () => ({ title: 'new', surfaceType: 'browser-tab', surfaceId: 'unknown-surface' }),
    ids: { parentId: scoped('folder') },
    other: { "surfaceType": "a registered surface type", surfaceId: 'a new leaf names a surface; every tool of a surface goes by the leaf and by what the app recorded for it' },
  },
  ui_move_node: { input: async (own, make) => ({ nodeId: await make.leaf(), parentId: own.inner }), ids: { nodeId: scoped('noteLeaf'), parentId: scoped('folder') } },
  ui_rename_node: { input: async (_own, make) => ({ nodeId: await make.leaf(), title: 'renamed' }), ids: { nodeId: scoped('noteLeaf') } },
  ui_remove_node: { input: async (_own, make) => ({ nodeId: await make.leaf() }), ids: { nodeId: scoped('tabLeaf') } },
  ui_focus_node: { input: (own) => ({ nodeId: own.sessionLeaf }), ids: { nodeId: scoped('sessionLeaf') } },
  ui_open_to_side: { input: (own) => ({ nodeId: own.noteLeaf }), ids: { nodeId: scoped('noteLeaf') } },
  ui_capture_window: { input: () => ({}) },
  blocks_list: { input: () => ({}) },
  layout_get: { input: () => ({}), other: LAYOUT },
  layout_validate: { input: () => ({ patch: REPLACE_TITLE }), other: { ...LAYOUT, ...POINTERS } },
  layout_apply: { input: () => ({ expectedRevision: 1, patch: REPLACE_TITLE }), other: { ...LAYOUT, ...POINTERS } },
  layout_undo: { input: () => ({}), other: LAYOUT },
  layout_switch: { input: () => ({ layoutId: 'pair' }), other: LAYOUT },

  // Themes belong to the profile.
  theme_list: { input: () => ({}) },
  theme_get: { input: () => ({}), other: { id: 'a theme of the profile' } },
  theme_validate: { input: () => ({ document: {} }) },
  theme_preview: { input: () => ({ id: 'agide-dark' }), other: { id: 'a theme of the profile', windowId: 'a window of the profile' } },
  theme_revert_preview: { input: () => ({}), other: { previewId: 'a preview of the profile' } },
  theme_apply: { input: () => ({ expectedRevision: 1, id: 'agide-dark' }), other: { id: 'a theme of the profile', previewId: 'a preview of the profile' } },
  theme_undo: { input: () => ({}) },
  theme_import: { input: () => ({ data: 'e30=', dryRun: true }), answer: 'invalid_input', other: { "fileName": "a name for supplied theme data", path: 'only malformed JSON diagnostic text is covered; authorization and valid foreign theme contents are not covered' } },

  // The assistant reads projections across folders and puts nodes and work into every folder: its launch waits for the card that the
  // user approves, and a move gives no session a node that it did not reach.
  assistant_context: { as: 'assistant', input: () => ({}) },
  assistant_tree: { as: 'assistant', input: () => ({}), ids: { folderId: { kind: 'folder', foreign: 'ok', unknown: 'not_found', sealed: 'ok' } } },
  assistant_inbox: { as: 'assistant', input: () => ({}) },
  assistant_preferences: { as: 'assistant', input: () => ({}) },
  assistant_events: { as: 'assistant', input: () => ({}) },
  assistant_digest: { as: 'assistant', input: () => ({}) },
  assistant_launch: {
    as: 'assistant',
    input: (own) => ({ launch: { kind: 'task', source: 'do it', parentFolderId: own.folder } }),
    ids: { 'launch.parentFolderId': { ...same('folder', 'not_approved'), sealed: 'not_approved' } },
    other: inLaunch({ ...IN_SOURCE, ...IN_DEFINITION }),
  },
  assistant_organise: {
    as: 'assistant',
    input: async (own, make) => ({ ops: [{ op: 'move', nodeId: await make.leaf(), parentId: own.folder, index: 0 }] }),
    ids: {
      'ops[].nodeId': { kind: 'noteLeaf', foreign: 'widens_reach', unknown: 'not_found', sealed: 'protected' },
      'ops[].parentId': { kind: 'folder', foreign: 'widens_reach', unknown: 'not_found', sealed: 'protected' },
    },
  },
  assistant_focus: { as: 'assistant', input: (own) => ({ nodeId: own.sessionLeaf }), ids: { nodeId: { kind: 'sessionLeaf', foreign: 'ok', unknown: 'not_found', sealed: 'ok' } } },
  // A reader reads things of every folder for the assistant, which gets codes and ids. The runs and the proposals belong to the profile.
  reader_start: {
    as: 'assistant',
    input: (own) => ({ question: 'triage', source: { kind: 'pull-request', ref: 'sample/repo#2' }, candidates: [own.folder] }),
    ids: {
      'source.leafId': {
        kind: 'tabLeaf', foreign: 'ok', unknown: 'not_found', sealed: 'not_found',
        input: (own) => ({ question: 'page_refs', source: { kind: 'tab', leafId: own.tabLeaf } }),
      },
      'source.sessionId': {
        kind: 'session', foreign: 'ok', unknown: 'not_found', sealed: 'refused',
        input: (own) => ({ question: 'session_state', source: { kind: 'session', sessionId: own.session } }),
      },
      'candidates[]': { kind: 'folder', foreign: 'ok', unknown: 'invalid_input', sealed: 'invalid_input' },
    },
    other: { 'source.ref': 'a pull request that the GitHub CLI of the user can read' },
  },
  reader_result: { as: 'assistant', input: (own) => ({ runId: own.run }), ids: { runId: { kind: 'run', foreign: 'ok', unknown: 'not_found' } } },
  assistant_suggestion_apply: {
    as: 'assistant',
    input: (own) => ({ runId: own.run, use: ['newFolderTitle', 'placement'] }),
    ids: { runId: { kind: 'run', foreign: 'ok', unknown: 'invalid_input' } },
  },
  proposal_result: { as: 'assistant', input: async (_own, make) => ({ proposalId: await make.proposal() }), ids: { proposalId: same('cleanup', 'not_found') } },
  // A rule only makes a card: the user decides on it, and nothing in the folder changes.
  janitor_rule_propose: {
    as: 'assistant',
    input: (own) => ({ subject: 'empty-task-folder', folderId: own.folder, afterDays: 7 }),
    ids: { folderId: { kind: 'folder', foreign: 'ok', unknown: 'not_found', sealed: 'refused' } },
  },
  janitor_rules: { as: 'assistant', input: () => ({}) },

  // Sessions.
  session_get: { input: (own) => ({ sessionId: own.session }), ids: { sessionId: scoped('session') } },
  session_list: { input: () => ({}) },
  session_send_text: { input: async (_own, make) => ({ sessionId: await make.session(), text: 'hello' }), ids: { sessionId: scoped('session') } },
  session_label_add: { input: () => ({ ref: 'NEAR-2', relation: 'review' }), other: { ref: 'a Jira key or a pull request; the label goes on the session of the caller' } },
  task_start: {
    input: () => ({ source: 'do it' }),
    ids: { parentFolderId: scoped('folder') },
    other: IN_SOURCE,
  },

  // The inbox, tasks and reminders.
  inbox_post: { other: { "link.url": "an external web address", "dedupeKey": "a key scoped to the posting session" }, input: () => ({ message: 'done' }), ids: LINK },
  inbox_list: { input: () => ({}), ids: { folderId: scoped('folder'), sessionId: same('session', 'ok') } },
  inbox_resolve: { input: async (_own, make) => ({ itemId: await make.item() }), ids: { itemId: scoped('item') } },
  inbox_ask: { input: () => ({ question: 'which?', wait: false }), ids: LINK, other: { "link.url": "an external web address", 'options[].id': 'the caller names its own answers' } },
  inbox_ask_result: { input: (own) => ({ askId: own.ask }), ids: { askId: same('ask', 'not_found') } },
  access_request_result: { input: (own) => ({ requestId: own.request, waitSeconds: 0 }), ids: { requestId: same('request', 'not_found') } },
  task_create: { other: { "externalUrl": "an external web address" }, input: () => ({ title: 'new' }), ids: { folderId: scoped('folder'), linkNodeId: scoped('noteLeaf') } },
  task_list: { input: () => ({}), ids: { folderId: scoped('folder') } },
  task_update: { other: { "externalUrl": "an external web address" }, input: (own) => ({ taskId: own.task, title: 'changed' }), ids: { taskId: scoped('task') } },
  task_move: { input: async (own, make) => ({ taskId: await make.task(), folderId: own.folder, beforeTaskId: own.task }), ids: { taskId: scoped('task'), folderId: scoped('folder'), beforeTaskId: scoped('task') } },
  task_delete: { input: async (_own, make) => ({ taskId: await make.task() }), ids: { taskId: scoped('task') } },
  reminder_create: { input: () => ({ title: 'new', dtstart: '2099-01-01T10:00' }), ids: { folderId: scoped('folder'), linkNodeId: scoped('noteLeaf') } },
  reminder_list: { input: () => ({}), ids: { folderId: scoped('folder') } },
  reminder_update: { input: (own) => ({ reminderId: own.reminder, title: 'changed' }), ids: { reminderId: scoped('reminder') } },
  reminder_set_enabled: { input: (own) => ({ reminderId: own.reminder, enabled: false }), ids: { reminderId: scoped('reminder') } },
  reminder_delete: { input: async (_own, make) => ({ reminderId: await make.reminder() }), ids: { reminderId: scoped('reminder') } },

  // Browser tabs. A tab of another folder answers as one that does not exist.
  browser_tabs_context_mcp: { input: () => ({}) },
  browser_tabs_create_mcp: { input: () => ({}) },
  browser_tabs_close_mcp: { input: async (_own, make) => ({ tabId: await make.tab() }), ids: { tabId: same('tab', 'not_found') } },
  browser_navigate: { other: { "url": "a web address checked by the browser navigation policy" }, input: (own) => ({ url: `https://${own.word}.example/next`, tabId: own.tab }), ids: { tabId: same('tab', 'not_found') } },
  browser_computer: { input: (own) => ({ action: 'left_click', coordinate: [1, 1], tabId: own.tab }), ids: { tabId: same('tab', 'not_found') }, other: { ref: 'an element of the page' } },
  browser_read_page: { input: (own) => ({ tabId: own.tab }), ids: { tabId: same('tab', 'not_found') }, other: { ref_id: 'an element of the page' } },
  browser_find: { input: (own) => ({ query: 'button', tabId: own.tab }), ids: { tabId: same('tab', 'not_found') } },
  browser_form_input: { input: (own) => ({ ref: 'ref_1', value: 'x', tabId: own.tab }), answer: 'failed', ids: { tabId: same('tab', 'not_found') }, other: { ref: 'an element of the page' } },
  browser_get_page_text: { input: (own) => ({ tabId: own.tab }), ids: { tabId: same('tab', 'not_found') } },
  browser_javascript_tool: { input: (own) => ({ action: 'javascript_exec', text: '1', tabId: own.tab }), ids: { tabId: same('tab', 'not_found') } },
  browser_read_console_messages: { input: (own) => ({ tabId: own.tab }), ids: { tabId: same('tab', 'not_found') } },
  browser_read_network_requests: { input: (own) => ({ tabId: own.tab }), ids: { tabId: same('tab', 'not_found') } },
  browser_browser_batch: { input: (own) => ({ actions: [{ name: 'get_page_text', input: { tabId: own.tab } }] }), ids: { 'actions[].input.tabId': same('tab', 'failed') } },
  browser_list_connected_browsers: { input: () => ({}) },
  browser_select_browser: { input: () => ({}) },
  browser_switch_browser: { input: () => ({}) },
  browser_open_in_chrome: { input: (own) => ({ nodeId: own.tabLeaf }), ids: { nodeId: scoped('tabLeaf') } },
  surfaces_observe: { input: (own) => ({ nodeId: own.tabLeaf, kind: 'text' }), ids: { nodeId: scoped('tabLeaf') } },
  surface_highlight: { input: (own) => ({ nodeId: own.tabLeaf, rect: { x: 1, y: 1, width: 5, height: 5 } }), ids: { nodeId: scoped('tabLeaf') }, other: { ref: 'an element of the page' } },

  // Swarms and reviews.
  swarm_start: {
    input: () => ({ definition: scratchSwarm('new') }),
    ids: { parentFolderId: same('folder', 'out_of_scope') },
    other: IN_DEFINITION,
  },
  swarm_list: { input: () => ({}) },
  swarm_status: { input: (own) => ({ swarmId: own.swarm }), ids: { swarmId: same('swarm', 'not_found') } },
  swarm_results: { input: (own) => ({ swarmId: own.swarm }), ids: { swarmId: same('swarm', 'not_found') }, other: { agent: 'a name within the swarm' } },
  swarm_send: { input: async (_own, make) => ({ swarmId: await make.swarm(), agent: 'helper', message: 'go on' }), ids: { swarmId: same('swarm', 'not_found') }, other: { agent: 'a name within the swarm' } },
  swarm_interrupt: { input: async (_own, make) => ({ swarmId: await make.swarm() }), ids: { swarmId: same('swarm', 'not_found') }, other: { agent: 'a name within the swarm' } },
  swarm_stop: { input: async (_own, make) => ({ swarmId: await make.swarm() }), ids: { swarmId: same('swarm', 'not_found') }, other: { agent: 'a name within the swarm' } },
  swarm_merge: { input: (own) => ({ swarmId: own.swarm, target: 'main', dryRun: true }), answer: 'failed', ids: { swarmId: same('swarm', 'out_of_scope') }, other: { "exclude[]": "agent names within the selected swarm", target: 'a branch of the repository of the swarm' } },
  review_list: { input: (own) => ({ swarmId: own.swarm }), ids: { swarmId: same('swarm', 'ok') } },
  review_get: { input: (own) => ({ changesetId: own.changeset, hunks: true }), ids: { changesetId: scoped('changeset') } },
  review_request_escalation: { input: (own) => ({ changesetId: own.changeset, toRung: 'C', reason: 'look' }), ids: { changesetId: scoped('changeset') } },
  review_base_status: { input: (own) => ({ swarmId: own.swarm }), ids: { swarmId: scoped('swarm') } },
  report_review: { as: 'reviewer', input: (own) => ({ changesetId: own.changeset, ...report }), ids: { changesetId: same('changeset', 'out_of_scope') }, other: { 'findings[].path': 'a file of the changeset' } },
  report_outcome: { as: 'worker', input: () => ({ summary: 'done', confidence: 'high' }), answer: 'out_of_scope', other: { 'replies[].thread': 'see UNREACHED' } },

  // Resources and messages between sessions.
  resource_list: { input: () => ({}) },
  resource_acquire: { input: () => ({ parts: [{ resourceId: SHARED_RESOURCE }], reason: 'work', waitSeconds: 0 }), ids: { 'parts[].resourceId': scoped('resource') } },
  resource_lease_status: { input: (own) => ({ leaseId: own.lease }), ids: { leaseId: same('lease', 'not_found') } },
  resource_renew: { input: (own) => ({ leaseId: own.lease, minutes: 5 }), ids: { leaseId: same('lease', 'not_found') } },
  resource_release: { input: async (_own, make) => ({ leaseId: await make.lease() }), ids: { leaseId: same('lease', 'not_found') } },
  message_peers: { input: () => ({}) },
  message_send: {
    input: (own) => ({ to: { session: own.peer }, subject: 'hi', body: 'hello' }),
    ids: { 'to.session': same('session', 'out_of_scope'), 'to.swarm': same('swarm', 'out_of_scope'), 'to.replyTo': same('message', 'not_found') },
    other: { 'to.agent': 'a name within the swarm' },
  },
  message_read: { input: () => ({}) },

  // Notes and mounts.
  note_create: { input: () => ({ title: 'new', body: 'text' }), ids: { folderId: scoped('folder') } },
  note_read: { input: (own) => ({ noteId: own.note }), ids: { noteId: scoped('note') } },
  note_append: { input: (own) => ({ noteId: own.note, text: 'more' }), ids: { noteId: scoped('note') } },
  note_edit: { input: (own) => ({ noteId: own.note, baseRevision: 1, changes: [{ oldText: 'common text', newText: 'common words' }] }), ids: { noteId: scoped('note') } },
  note_search: { input: () => ({ query: 'common' }), ids: { folderId: scoped('folder') } },
  note_list: { other: { "cursor": "a numeric page offset" }, input: (own) => ({ folderId: own.folder }), ids: { folderId: scoped('folder') } },
  note_backlinks: { input: (own) => ({ targetKind: 'note', target: own.note }), ids: { target: same('note', 'ok') } },
  mount_list: { input: () => ({}), ids: { folderId: scoped('folder') } },
  mount_list_dir: { input: (own) => ({ mountId: own.mount, path: '' }), ids: { mountId: scoped('mount') }, other: MOUNT_PATH },
  mount_read: { input: (own) => ({ mountId: own.mount, path: 'readme.md' }), ids: { mountId: scoped('mount') }, other: MOUNT_PATH },
  mount_write: { input: (own) => ({ mountId: own.mount, path: 'new.md', text: 'x', expectedSha256: null }), ids: { mountId: scoped('mount') }, other: MOUNT_PATH },
};

/** Fields of tools that the parts of this test cannot bring to their check, each with the reason. */
export const UNREACHED: Readonly<Record<string, string>> = {
  'report_outcome replies[].thread': 'only an agent with a worktree reports, and a worktree needs git',
};
