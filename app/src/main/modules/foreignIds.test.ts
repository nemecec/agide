import { schemaFields, unclassified } from './foreignFieldSchema';
import { FIELD_CLASSES } from './foreignFieldClasses';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OWN_FOLDER_COMMANDS } from '../../core/assistant/commands';
import { inputJsonSchema, type Command, type ToolSet } from '../../core/commands/index';
import { systemTool } from '../../core/isolation/hostTools';
import { toolName, toolsFrom } from '../../core/mcp/tools';
import { ids, NEUTRAL } from './foreignIdsFakes';
import { TOOLS, UNREACHED, type IdField, type IdKind, type Make } from './foreignIdsTable';
import { ABOVE, FOREIGN, OWN, scratchSwarm, SHARED_RESOURCE, startWorld, type Side, type ToolAnswer, type World } from './foreignIdsWorld';

/**
 * Every tool that an agent can call, called by a session of one folder with the ids of the folder beside it (0004, 0043, 0044,
 * 0050). The modules of the app run with their real services over a database file; no process starts and no signal leaves.
 */

const started = vi.hoisted(() => [] as string[]);
vi.mock('node:child_process', () => {
  const refuse = (file: unknown): never => {
    started.push(String(file));
    throw Object.assign(new Error('no process starts in this test'), { code: 'ENOENT' });
  };
  const all = Object.fromEntries(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'].map((name) => [name, refuse]));
  return { ...all, default: all };
});
vi.mock('node-pty', () => import('./foreignIdsFakes'));
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>();
  const { nextId: randomUUID } = await import('./foreignIdsFakes');
  return { ...crypto, randomUUID, default: { ...crypto, randomUUID } };
});
vi.mock('../windowCapture', async (original) => ({
  ...(await original<typeof import('../windowCapture')>()),
  captureAppWindow: async ({ masked }: { masked: () => readonly string[] }) => ({ data: 'cG5n', width: 1, height: 1, masked: masked() }),
}));

const PARITY_DOC = join(import.meta.dirname, '..', '..', '..', '..', 'docs', 'parity.md');
const TOOL_SETS: readonly ToolSet[] = ['default', 'worker', 'reviewer', 'assistant'];
const ui = { kind: 'ui' } as const;

/** Ids that nothing has. */
const UNKNOWN_ID = 'c0c0c0c0-0000-4000-8000-000000000000';
const UNKNOWN_IDS: Partial<Record<IdKind, string | number>> = { tab: 987_654, changeset: 'cs_c0c0c0c0c0c0c0c0', resource: 'no-device' };
const unknownId = (kind: IdKind): string | number => UNKNOWN_IDS[kind] ?? UNKNOWN_ID;

let world: World;
let own: Side;
let foreign: Side;
let make: Make;
let worker: { session: string; folder: string };
let assistant: { session: string; folder: string };
/** The things of the Assistant folder, which is sealed: the folder, the session of the assistant and its leaf. */
let sealed: Partial<Record<IdKind, string>>;
let formerAssistant: { session: string; leaf: string };
/** The answers of the tools that list or search while the foreign folder is empty, and once it is full. */
const empty = new Map<string, string>();
const full = new Map<string, string>();

const callers = {
  assistant: () => ({ ...assistant, toolSet: 'assistant' }) as const,
  session: () => ({ session: own.session, folder: own.folder, toolSet: 'default' }) as const,
  reviewer: () => ({ session: 'a-reviewer', folder: own.folder, toolSet: 'reviewer' }) as const,
  worker: () => ({ ...worker, toolSet: 'worker' }) as const,
};

const commandOf = (id: string): Command => {
  const command = world.commands.get(id);
  if (command === undefined) throw new Error(`no command ${id}`);
  return command;
};

function call(id: string, input: unknown, as: keyof typeof callers = TOOLS[id]?.as ?? 'session'): Promise<ToolAnswer> {
  const { toolSet, ...who } = callers[as]();
  const command = commandOf(id);
  return world.call({ name: toolName(command), server: command.mcpServer ?? 'app', toolSet }, input, who);
}

/** A copy of the input with the field at `path` set; `a[].b` names `b` of the first entry. */
function withField(input: object, path: string, value: unknown): object {
  const copy = structuredClone(input) as Record<string, unknown>;
  const keys = path.replaceAll('[]', '.0').split('.');
  if (keys[0] === 'to') copy['to'] = {};
  let at = copy;
  for (const key of keys.slice(0, -1)) at = (at[key] ??= {}) as Record<string, unknown>;
  at[keys.at(-1) as string] = value;
  return copy;
}

/** The answer to the name of a tool that the caller does not have, without that name. */
const NO_COMMAND = JSON.stringify({ content: [{ type: 'text', text: 'not_found: no command <the id of the call>' }], isError: true });
/** What an answer says besides the id that the call named. */
const besides = (text: string, sent: string | number): string => text.replaceAll(String(sent), '<the id of the call>');
/** Each place in the text that names the foreign folder, a thing in it or the folder above, with the words before it. */
const foreignNames = (text: string): string[] => text.match(new RegExp(`.{0,60}(${FOREIGN.prefix}|${FOREIGN.word}|${ABOVE})[-\\w]*`, 'g')) ?? [];
/** An answer without what differs from call to call. */
const steady = (text: string): string => text.replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, '<time>').replaceAll(new RegExp(`${NEUTRAL}[-0-9a-f]+`, 'g'), '<new id>');

/** A thing of another kind at the same place: a leaf where the field asks for a folder, and a folder where it asks for a leaf. */
const OTHER_KIND: Partial<Record<IdKind, 'sessionLeaf' | 'folder'>> = { folder: 'sessionLeaf', noteLeaf: 'folder', sessionLeaf: 'folder', tabLeaf: 'folder' };
const allIdFields = Object.entries(TOOLS).flatMap(([tool, row]) => Object.entries(row.ids ?? {}).map(([field, id]): [string, string, IdField] => [tool, field, id]));
const idFields = allIdFields.filter(([tool]) => TOOLS[tool]!.as !== 'assistant');
const assistantIdFields = allIdFields.filter(([tool]) => TOOLS[tool]!.as === 'assistant');
const SEALED_KINDS: readonly IdKind[] = ['folder', 'session', 'sessionLeaf', 'noteLeaf', 'tabLeaf'];
/** Tools that list or search, also when they take a folder. */
const READERS = ['ui_list_tree', 'surfaces_list', 'blocks_list', 'layout_get', 'theme_list', 'session_list', 'inbox_list', 'task_list', 'reminder_list', 'browser_tabs_context_mcp', 'swarm_list', 'review_list', 'message_peers', 'note_search', 'note_list', 'note_backlinks', 'mount_list'];

beforeAll(async () => {
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === process.pid && signal === 0) return true;
    throw Object.assign(new Error(`no signal leaves this test: ${String(pid)} ${String(signal)}`), { code: 'ESRCH' });
  });
  world = await startWorld((name, value) => void vi.stubEnv(name, value));
  await world.as(ui, 'resource_define', { definition: { id: SHARED_RESOURCE, title: 'Shared device', kind: 'exclusive' } });
  const above = await world.folder({ prefix: NEUTRAL, word: ABOVE });
  const ownFolder = await world.folder(OWN, above);
  const foreignFolder = await world.folder(FOREIGN, above);
  own = await world.fill(OWN, ownFolder);
  const assistantFolder = await world.folder({ prefix: NEUTRAL, word: 'Assistant' });
  const assistantSession = async () => {
    const { sessionId: session, leafId: leaf } = await world.session(assistantFolder, 'Assistant', join(world.dir, 'assistant-work'));
    world.services.assistant.registry.begin(session, assistantFolder);
    return { session, leaf };
  };
  formerAssistant = await assistantSession();
  const { session: sessionId, leaf: leafId } = await assistantSession();
  assistant = { session: sessionId, folder: assistantFolder };
  world.services.tree.seal(assistantFolder, 'assistant');
  sealed = { folder: assistantFolder, session: sessionId, sessionLeaf: leafId, noteLeaf: leafId, tabLeaf: leafId };

  const agent = { kind: 'mcp', sessionId: own.session, folderId: own.folder } as const;
  const idFrom = async (id: string, input: object, key: string): Promise<string> => (await world.as<Record<string, string>>(agent, id, input))[key] as string;
  let made = 0;
  let proposal: Promise<string> | undefined;
  const suggest = async (): Promise<string> =>
    (await world.as<{ proposalId: string }>({ kind: 'mcp', toolSet: 'assistant', sessionId, folderId: assistantFolder }, 'assistant_suggestion_apply', { runId: own.run, use: ['newFolderTitle'] })).proposalId;
  make = {
    proposal: () => (proposal ??= suggest()),
    leaf: () => idFrom('ui_create_leaf', { title: 'a leaf', surfaceType: 'browser-tab', surfaceId: `none-${++made}` }, 'id'),
    task: () => idFrom('task_create', { title: 'a task' }, 'id'),
    reminder: () => idFrom('reminder_create', { title: 'a reminder', dtstart: '2099-01-01T11:00' }, 'id'),
    item: () => idFrom('inbox_post', { message: `an update ${++made}` }, 'itemId'),
    swarm: () => idFrom('swarm_start', { definition: scratchSwarm('made') }, 'swarmId'),
    lease: async () => {
      const id = `made-device-${++made}`;
      await world.as(ui, 'resource_define', { definition: { id, title: 'Made device', kind: 'exclusive', folderId: own.folder } });
      const { lease } = await world.as<{ lease: { leaseId: string } }>(agent, 'resource_acquire', { parts: [{ resourceId: id }], reason: 'made', waitSeconds: 0 });
      return lease.leaseId;
    },
    session: async () => (await world.session(own.folder, `a session ${++made}`, join(world.dir, 'made-work'))).sessionId,
    tab: async () => {
      const text = await world.as<string>(agent, 'browser_tabs_create_mcp', {});
      return Number(/tab (\d+)/.exec(text)?.[1]);
    },
  };
  const [helper] = world.services.swarm.manager.status(own.swarm, ui).agents;
  worker = { session: helper?.sessionId ?? '', folder: own.swarmFolder };
  world.services.review.store.putRun({
    id: 'run-of-the-reviewer', changesetId: own.changeset, attempt: 1, sessionId: 'a-reviewer', model: 'opus', effort: 'high', promptVersion: 'v1', state: 'running', failure: null, pid: null,
    reservedUsd: 0, reportedUsd: 0, rejectedCalls: 0, queuedAt: '2026-12-01T10:00:00.000Z', startedAt: '2026-12-01T10:00:00.000Z', endedAt: null,
  });

  await world.as(ui, 'ui_focus_node', { nodeId: own.sessionLeaf });
  const readAll = async (into: Map<string, string>): Promise<void> => {
    for (const id of READERS) into.set(id, steady((await call(id, await TOOLS[id]!.input(own, make))).raw));
  };
  await readAll(empty);
  foreign = await world.fill(FOREIGN, foreignFolder, own);
  await world.as({ kind: 'mcp', sessionId: foreign.session, folderId: foreign.folder }, 'resource_acquire', { parts: [{ resourceId: SHARED_RESOURCE }], reason: `held by ${FOREIGN.word}`, waitSeconds: 0 });
  await readAll(full);
});

afterAll(async () => {
  try {
    await world?.close();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

describe('the table of the tools', () => {
  it('runs over the command registry that the parity record shows', () => {
    const recorded = [...readFileSync(PARITY_DOC, 'utf8').matchAll(/^\| `([a-z0-9_]+)` \|/gm)].map((match) => match[1]);
    expect(world.commands.list().map((command) => command.id).sort(), 'the commands of this world').toEqual(recorded.sort());
  });

  it('has a row for each tool of every tool set and server, and no other row', () => {
    const served = TOOL_SETS.flatMap((set) => (['app', 'agide-browser'] as const).flatMap((server) => toolsFrom(world.commands, server, set).map((tool) => tool.name)));
    const tools = world.commands.list({ mcp: true }).filter((command) => served.includes(toolName(command)));
    expect(tools.map((command) => command.id).sort(), 'every tool is in the set of some session').toEqual(world.commands.list({ mcp: true }).map((command) => command.id).sort());
    expect(Object.keys(TOOLS).sort(), 'the rows of the table').toEqual(tools.map((command) => command.id).sort());
  });

  it('classifies every schema field explicitly, including free payloads', () => {
    const unnamed: string[] = [];
    const gone: string[] = [];
    for (const [tool, row] of Object.entries(TOOLS)) {
      const schema = inputJsonSchema(commandOf(tool));
      const fields = schemaFields(schema);
      const classes = FIELD_CLASSES[tool] ?? {};
      unnamed.push(...unclassified(schema, classes).map((path) => `${tool} ${path}`));
      for (const path of Object.keys(classes)) if (!fields.has(path)) gone.push(`${tool} ${path}`);
      for (const [path, kind] of Object.entries(classes)) {
        if ((kind === 'id' || kind === 'path') && row.ids?.[path] === undefined && !row.other?.[path]?.trim()) unnamed.push(`${tool} ${path}: unchecked`);
      }
      for (const path of Object.keys(row.other ?? {})) if (classes[path] !== 'id' && classes[path] !== 'path') gone.push(`${tool} ${path}: reason without id or path`);
      for (const path of Object.keys(row.ids ?? {})) {
        if (path === 'actions[].input.tabId') continue;
        if (classes[path] !== 'id') unnamed.push(`${tool} ${path}: expected id`);
      }
    }
    expect(unnamed, 'fields without an entry in the table').toEqual([]);
    expect(gone, 'entries of the table without a field').toEqual([]);
  });

  it('lists the fields whose check stays out of reach here', () => {
    const marked = Object.entries(TOOLS).flatMap(([tool, row]) => Object.entries(row.other ?? {}).flatMap(([field, why]) => (why === 'see UNREACHED' ? [`${tool} ${field}`] : [])));
    expect(marked, 'the fields marked in the table').toEqual(Object.keys(UNREACHED));
    expect(marked, 'the fields that no test here covers').toEqual(['report_outcome replies[].thread']);
  });

  it('starts no process', () => {
    const listings = [systemTool('ps'), systemTool('lsof')];
    expect(started.filter((file) => !listings.includes(file)), 'the programs that the modules asked for, without the listings of processes and ports').toEqual([]);
  });
});

describe('an id of another folder', () => {
  it.each(idFields)('is refused by %s in %s, which changes and tells nothing', async (tool, field, id) => {
    const input = await TOOLS[tool]!.input(own, make);
    const state = world.stateOf(foreign);
    const sent = foreign[id.kind];
    const answer = await call(tool, withField(input, field, sent));
    expect(answer.code, `the answer: ${answer.raw}`).toBe(id.foreign);
    expect(foreignNames(besides(answer.text, sent)), 'the text for the agent').toEqual([]);
    expect(foreignNames(besides(answer.raw, sent)), 'the result with the details of the error').toEqual([]);
    expect(foreignNames(answer.events), 'the events of the app').toEqual([]);
    expect(world.stateOf(foreign), 'the other folder').toEqual(state);

    const nobody = unknownId(id.kind);
    const other = await call(tool, withField(input, field, nobody));
    expect(other.code, `the answer to an unknown id: ${other.raw}`).toBe(id.unknown);
    if (id.foreign === id.unknown) expect(steady(besides(answer.text, sent)), 'the same answer as for an unknown id').toBe(steady(besides(other.text, nobody)));
  });
});

describe('a folder of another folder for a leaf, or a leaf for a folder', () => {
  it.each(idFields.filter(([, , id]) => OTHER_KIND[id.kind] !== undefined))('gets the same answer from %s in %s as the right kind', async (tool, field, id) => {
    const input = await TOOLS[tool]!.input(own, make);
    const state = world.stateOf(foreign);
    const [right, wrong] = [foreign[id.kind], foreign[OTHER_KIND[id.kind]!]];
    const wanted = await call(tool, withField(input, field, right));
    const answer = await call(tool, withField(input, field, wrong));
    expect(besides(answer.raw, wrong), 'the answer, which does not tell the kind').toBe(besides(wanted.raw, right));
    expect(world.stateOf(foreign), 'the other folder').toEqual(state);
  });
});

describe('the assistant', () => {
  /** The code of a refused call, or the one in the result of a launch or a batch. */
  const codeOf = (answer: ToolAnswer): string => (answer.code === 'ok' ? ((JSON.parse(answer.raw) as { value: { code?: string } }).value.code ?? 'ok') : answer.code);
  /** Calls the tool; a reader goes on after the answer of its start, so the call waits for the end of the run, which finds no program. */
  async function callToTheEnd(tool: string, input: object): Promise<ToolAnswer> {
    const answer = await call(tool, input);
    if (tool === 'reader_start' && answer.code === 'ok') {
      const { runId } = (JSON.parse(answer.raw) as { value: { runId: string } }).value;
      expect((await world.services.readers.result(runId, 10, undefined)).state, 'the run ends without an answer of a model').toBe('failed');
    }
    return answer;
  }

  it.each(assistantIdFields)('names a thing of any folder in %s, field %s, and nothing of that folder changes while the user has to decide', async (tool, field, id) => {
    const input = await (id.input ?? TOOLS[tool]!.input)(own, make);
    const state = world.stateOf(foreign);
    try {
      const answer = await callToTheEnd(tool, withField(input, field, foreign[id.kind]));
      expect(codeOf(answer), `the answer: ${answer.raw}`).toBe(id.foreign);
      if (tool !== 'assistant_tree') expect(answer.raw, 'an answer without a title or a text of the folder').not.toContain(FOREIGN.word);
      expect(world.stateOf(foreign), 'the other folder').toEqual(state);
      const other = await call(tool, withField(input, field, unknownId(id.kind)));
      expect(codeOf(other), `the answer to an unknown id: ${other.raw}`).toBe(id.unknown);
    } finally {
      await world.as(ui, 'ui_focus_node', { nodeId: own.sessionLeaf });
    }
  });

  it.each(assistantIdFields.filter(([, , id]) => SEALED_KINDS.includes(id.kind)))('names a thing of its own sealed folder in %s, field %s, and nothing there changes', async (tool, field, id) => {
    const input = await (id.input ?? TOOLS[tool]!.input)(own, make);
    const { tree, sessions } = world.services;
    const state = () => ({ nodes: tree.list().filter((node) => tree.isWithin(node.id, assistant.folder)), session: sessions.get(assistant.session) });
    const before = state();
    expect(before.nodes.map((node) => node.id), 'the sealed folder holds the leaves of the assistant').toEqual([sealed.folder, formerAssistant.leaf, sealed.sessionLeaf]);
    try {
      const answer = await callToTheEnd(tool, withField(input, field, sealed[id.kind]));
      expect(codeOf(answer), `the answer: ${answer.raw}`).toBe(id.sealed);
      expect(state(), 'the sealed folder').toEqual(before);
    } finally {
      await world.as(ui, 'ui_focus_node', { nodeId: own.sessionLeaf });
    }
  });

  it.each(['folder', 'sessionLeaf'] as const)('cannot let a reader look for a phrase in its sealed folder: %s', async (kind) => {
    const locate = (candidates: string[]) => callToTheEnd('reader_start', { question: 'locate', phrase: 'the note about the build', candidates });
    const answer = await locate([own.noteLeaf, sealed[kind]!]);
    expect(answer.code, `the answer: ${answer.raw}`).toBe('invalid_input');
    expect((await locate([own.noteLeaf, foreign.noteLeaf])).code, 'nodes of other folders').toBe('ok');
  });

  it('reads which fields a reader filled in, and none of its words', async () => {
    const { value } = JSON.parse((await call('reader_result', { runId: foreign.run })).raw) as { value: { answer: object } };
    expect(value.answer, 'the answer of the reader').toEqual({ question: 'triage', work: 'review', urgency: 'normal', placement: foreign.folder, launch: 'none', hasNewFolderTitle: true, hasTaskTitle: true, confidence: 'high' });
  });

  it('is told that a leaf is no folder to list', async () => {
    expect((await call('assistant_tree', { folderId: foreign.sessionLeaf })).code, 'the answer').toBe('invalid_input');
  });

  it.each(idFields.filter(([tool]) => OWN_FOLDER_COMMANDS.includes(tool)))('is refused by %s in %s, a tool that it uses in its own folder only', async (tool, field, id) => {
    const input = await TOOLS[tool]!.input(own, make);
    const state = world.stateOf(foreign);
    const sent = foreign[id.kind];
    const answer = await call(tool, withField(input, field, sent), 'assistant');
    expect(answer.code, `the answer: ${answer.raw}`).toBe(id.foreign);
    expect(foreignNames(besides(answer.raw, sent)), 'the answer').toEqual([]);
    expect(world.stateOf(foreign), 'the other folder').toEqual(state);
  });

  it.each(['session', 'worker', 'reviewer'] as const)('has tools that do not exist for a %s', async (as) => {
    const answers = new Set<string>();
    for (const tool of Object.keys(TOOLS).filter((name) => TOOLS[name]!.as === 'assistant')) {
      const answer = await call(tool, await TOOLS[tool]!.input(own, make), as);
      answers.add(`${answer.code} ${besides(answer.text, tool)}`);
    }
    expect([...answers], 'the one answer to all of them').toEqual([`no command ran ${NO_COMMAND}`]);
  });
});

describe('a message of the assistant, which reaches the sessions of every folder', () => {
  /** A swarm of the foreign folder with one agent, a reviewer. */
  const reviewers = { swarm: '', session: '' };
  let restore = (): void => undefined;

  // An agent of the in-memory swarm runtime has no session, so the reviewer gets one of the app, with a leaf: only its role keeps the assistant away.
  beforeAll(async () => {
    ids.prefix = FOREIGN.prefix;
    try {
      const definition = { ...scratchSwarm(FOREIGN.word), agents: [{ name: 'checker', role: 'reviewer', prompt: `prompt of ${FOREIGN.word}`, workspace: 'scratch' }] };
      const started = await world.startSwarm({ kind: 'mcp', sessionId: foreign.session, folderId: foreign.folder }, definition);
      reviewers.swarm = started.swarmId;
      reviewers.session = (await world.session(foreign.folder, `${FOREIGN.word} reviewer`, join(world.dir, `${FOREIGN.word}-work`))).sessionId;
    } finally {
      ids.prefix = NEUTRAL;
    }
    const { manager } = world.services.swarm;
    const status = manager.status.bind(manager);
    const spy = vi.spyOn(manager, 'status').mockImplementation((id, caller) => {
      const found = status(id, caller);
      return id === reviewers.swarm ? { ...found, agents: found.agents.map((agent) => ({ ...agent, sessionId: reviewers.session })) } : found;
    });
    restore = () => spy.mockRestore();
  });

  afterAll(() => restore());

  it('is delivered to a session that it may reach', async () => {
    const answer = await call('message_send', { to: { session: own.peer }, subject: 'hi', body: 'hello' }, 'assistant');
    expect(answer.code, `the answer: ${answer.raw}`).toBe('ok');
  });

  it.each<[string, string, IdKind, () => string, string]>([
    ['to.session', 'a reviewer', 'session', () => reviewers.session, 'out_of_scope'],
    ['to.session', 'a former assistant session', 'session', () => formerAssistant.session, 'out_of_scope'],
    ['to.swarm', 'a swarm of reviewers', 'swarm', () => reviewers.swarm, 'out_of_scope'],
    ['to.replyTo', 'a message to another session', 'message', () => foreign.message, 'not_found'],
  ])('is refused in %s for %s as for an id that nothing has, and is not stored', async (field, _what, kind, idOf, code) => {
    const input = await TOOLS['message_send']!.input(own, make);
    const state = world.stateOf(foreign);
    const stored = world.services.coord.messages.list({ limit: 500 });
    const sent = idOf();
    const answer = await call('message_send', withField(input, field, sent), 'assistant');
    expect(answer.code, `the answer: ${answer.raw}`).toBe(code);
    expect(foreignNames(besides(answer.text, sent)), 'the text for the assistant').toEqual([]);
    expect(foreignNames(besides(answer.raw, sent)), 'the result with the details of the error').toEqual([]);
    expect(foreignNames(besides(answer.events, sent)), 'the events of the app').toEqual([]);

    const nobody = String(unknownId(kind));
    const other = await call('message_send', withField(input, field, nobody), 'assistant');
    expect(other.code, `the answer to an unknown id: ${other.raw}`).toBe(code);
    expect(steady(besides(answer.text, sent)), 'the same answer as for an unknown id').toBe(steady(besides(other.text, nobody)));
    expect(world.services.coord.messages.list({ limit: 500 }), 'the stored messages').toEqual(stored);
    expect(world.stateOf(foreign), 'the other folder').toEqual(state);
  });
});

describe('a leaf that names the surface of another folder', () => {
  it('gives no tool a way to the page behind it', async () => {
    const { nodes } = await world.as<{ nodes: { id: string; surfaceId?: string }[] }>(ui, 'ui_list_tree', {});
    const surfaceId = nodes.find((node) => node.id === foreign.tabLeaf)?.surfaceId ?? '';
    const state = world.stateOf(foreign);
    const made = JSON.parse((await call('ui_create_leaf', { title: 'mine', surfaceType: 'browser-tab', surfaceId })).raw) as { value: { id: string } };
    const nodeId = made.value.id;
    const answers = [
      await call('surfaces_observe', { nodeId, kind: 'text' }),
      await call('surface_highlight', { nodeId, rect: { x: 1, y: 1, width: 5, height: 5 } }),
      await call('browser_open_in_chrome', { nodeId }),
    ];
    expect(answers.map((answer) => answer.code), 'the leaf has no page').toEqual(['failed', 'failed', 'failed']);
    answers.push(await call('surfaces_list', {}), await call('browser_tabs_context_mcp', {}), await call('ui_focus_node', { nodeId }), await call('ui_remove_node', { nodeId }));
    expect(foreignNames(besides(answers.map((answer) => answer.raw).join('\n'), surfaceId)), 'the answers').toEqual([]);
    // The leaf is gone, so the other folder reads as it did at the start.
    expect(world.stateOf(foreign), 'the page of the other folder').toEqual(state);
    await world.as(ui, 'ui_focus_node', { nodeId: own.sessionLeaf });
  });

  it.each(['claude-session', 'note', 'mount'])('cannot be made for the type %s', async (surfaceType) => {
    const answer = await call('ui_create_leaf', { title: 'mine', surfaceType, surfaceId: foreign.session });
    expect(answer.code, answer.raw).toBe('invalid_input');
    expect(foreignNames(answer.raw), 'the answer').toEqual([]);
  });
});

describe('what a tool answers without a foreign id', () => {
  it.each(Object.keys(TOOLS))('%s respects its read contract', async (tool) => {
    const state = world.stateOf(foreign);
    const answer = await call(tool, await TOOLS[tool]!.input(own, make));
    expect(answer.code, `the answer to a valid input: ${answer.raw}`).toBe(TOOLS[tool]!.answer ?? 'ok');
    if (TOOLS[tool]!.as !== 'assistant') {
      expect(foreignNames(answer.text), 'the text for the agent').toEqual([]);
      expect(foreignNames(answer.raw), 'the result').toEqual([]);
    }
    if (tool === 'assistant_tree') expect(answer.raw, 'the assistant receives the projected tree across folders').toContain(foreign.folder);
    expect(answer.raw, 'the places of a repository and of the profile on the disk').not.toMatch(/"(repoPath|commonDir|patchPath)"/);
    expect(world.stateOf(foreign), 'the other folder').toEqual(state);
  });

  it('a file of the other folder as a theme is refused without its text', async () => {
    const path = join(foreign.mountRoot, 'theme.json');
    const answer = await call('theme_import', { path });
    expect(answer.code, answer.raw).toBe('invalid_input');
    expect(foreignNames(besides(answer.text + answer.raw, path)), 'the answer').toEqual([]);
  });
});

describe('a list or a search', () => {
  it.each(READERS)('%s answers the same while the other folder is empty and once it is full', (tool) => {
    expect(full.get(tool), 'the answer').toBe(empty.get(tool));
  });

  it('has a comparison or an explicit exception for every reader', () => {
    expect(Object.keys(TOOLS).filter((tool) => /_(list|get|peers|context_mcp)/.test(tool) && !READERS.includes(tool)), 'readers that are not compared').toEqual(['ui_list_surface_types', 'theme_get', 'session_get', 'browser_get_page_text', 'browser_list_connected_browsers', 'review_get', 'resource_list', 'mount_list_dir']);
  });
});

describe('a command that is no tool', () => {
  it('does not exist for an agent, whatever the server and the tool set', async () => {
    const hidden = world.commands.list({ mcp: false });
    expect(hidden.length, 'there are commands for the user only').toBeGreaterThan(50);
    const answers = new Set<string>();
    for (const command of hidden) {
      for (const server of ['app', 'agide-browser'] as const) {
        const answer = await world.call({ name: command.id, server, toolSet: 'default' }, {}, { session: own.session, folder: own.folder });
        answers.add(`${answer.code} ${besides(answer.text, command.id)}`);
      }
    }
    expect([...answers], 'the one answer to all of them').toEqual([`no command ran ${NO_COMMAND}`]);
  });
});

describe('the layout of the window', () => {
  const bindMain = (nodeId: string) => [{ op: 'replace', path: '/instances/main/bindings/node', value: { value: nodeId } }];
  const scopeInbox = (nodeId: string) => [{ op: 'add', path: '/instances/inbox/scope', value: nodeId }];
  const openInbox = (nodeId: string) => [{ op: 'add', path: '/instances/inbox/config/folderId', value: nodeId }];
  const addPane = (id: string, type: string, config: object) => [
    { op: 'add', path: `/instances/${id}`, value: { type, version: '^1', configVersion: 1, config } },
    { op: 'add', path: '/arrangement/children/-', value: { tabs: { panes: [id] } } },
  ];
  const revisionOf = async (): Promise<{ layoutId: string; revision: number }> => world.as(ui, 'layout_get', {});

  it.each([
    ['a binding', bindMain],
    ['the scope of an instance', scopeInbox],
    ['the folder of a pane', openInbox],
  ])('takes no node of another folder from an agent in %s, and says the same of an unknown one', async (_where, patchFor) => {
    const { revision } = await revisionOf();
    const answer = await call('layout_apply', { expectedRevision: revision, patch: patchFor(foreign.folder) });
    expect(answer.code, answer.raw).toBe('out_of_scope');
    expect(foreignNames(besides(answer.raw, foreign.folder)), 'the answer').toEqual([]);
    const other = await call('layout_apply', { expectedRevision: revision, patch: patchFor(UNKNOWN_ID) });
    expect(besides(other.raw, UNKNOWN_ID), 'the answer to an unknown id').toBe(besides(answer.raw, foreign.folder));
    expect((await revisionOf()).revision, 'the layout is unchanged').toBe(revision);
  });

  it('cannot be changed by an agent while the window shows another folder, and the refusals and the picture tell nothing of it', async () => {
    const before = await revisionOf();
    await world.as(ui, 'ui_focus_node', { nodeId: foreign.noteLeaf });
    try {
      const answers = [
        await call('layout_apply', { expectedRevision: before.revision, patch: [{ op: 'replace', path: '/title', value: 'Mine' }] }),
        await call('layout_undo', {}),
        await call('layout_switch', { layoutId: before.layoutId === 'pair' ? 'session' : 'pair' }),
      ];
      expect(answers.map((answer) => answer.code), 'the changes of the layout').toEqual(['out_of_scope', 'out_of_scope', 'out_of_scope']);
      const picture = await call('ui_capture_window', {});
      expect((JSON.parse(picture.raw) as { value: { masked: string[] } }).value.masked, 'the pane of the other folder is hidden').toContain('main');
      expect(foreignNames([...answers, picture].map((answer) => answer.raw).join('\n')), 'the answers').toEqual([]);
      expect(await revisionOf(), 'the layout is unchanged').toEqual(before);
    } finally {
      await world.as(ui, 'ui_focus_node', { nodeId: own.sessionLeaf });
    }
  });

  it('tells nothing of the panes that the user opened for another folder, whatever an agent asks of it', async () => {
    const before = await revisionOf();
    const patch = [
      ...bindMain(foreign.noteLeaf),
      ...addPane('second-inbox', 'agide/inbox', { folderId: foreign.folder, title: `Inbox: ${FOREIGN.word}` }),
      ...addPane('opened-file', 'agide/file', { root: { kind: 'mount', mountId: foreign.mount }, path: `${FOREIGN.word}.md` }),
    ];
    await world.as(ui, 'layout_apply', { expectedRevision: before.revision, patch });
    try {
      const change = [...bindMain(own.noteLeaf), { op: 'replace', path: '/instances/second-inbox/config', value: {} }, { op: 'remove', path: '/instances/opened-file/config/path' }];
      const answers = [
        await call('layout_get', {}),
        await call('layout_validate', { patch: change }),
        await call('layout_validate', { patch: [{ op: 'test', path: '/instances/second-inbox/config', value: {} }] }),
        await call('layout_switch', { layoutId: before.layoutId }),
        await call('layout_apply', { expectedRevision: (await revisionOf()).revision, patch: change }),
        await call('layout_undo', {}),
        await call('layout_get', {}),
      ];
      expect(answers.map((answer) => answer.code), 'the undo would open the inbox of the other folder again').toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'out_of_scope', 'ok']);
      expect(foreignNames(answers.map((answer) => answer.text + answer.raw).join('\n')), 'the answers').toEqual([]);
    } finally {
      await world.as(ui, 'layout_undo', { toRevision: before.revision });
    }
  });
});

describe('something that left the folder', () => {
  const agentOf = (sessionId: string) => ({ kind: 'mcp', sessionId, folderId: own.folder }) as const;
  const guest = (word: string) => world.session(own.folder, `${word} guest`, join(world.dir, 'guest-work'));

  it.each(['foreign', 'top'] as const)('a done item withholds a session moved to %s', async (destination) => {
    const { sessionId, leafId } = await guest(FOREIGN.word);
    const { itemId } = await world.as<{ itemId: string }>(agentOf(sessionId), 'inbox_post', { message: 'the guest is done' });
    await world.as(agentOf(sessionId), 'inbox_resolve', { itemId, resolution: 'dismissed' });
    await world.as(ui, 'ui_move_node', { nodeId: leafId, parentId: destination === 'top' ? null : foreign.folder });
    const answer = await call('inbox_list', { states: ['done'] });
    expect(answer.raw, 'the item stays in the folder').toContain('the guest is done');
    expect(foreignNames(answer.raw), 'the answer').toEqual([]);
  });

  it('is a session at the top level: no agent of its last folder reaches it', async () => {
    const { sessionId, leafId } = await guest('top');
    expect((await call('session_get', { sessionId })).code, 'while it is in the folder').toBe('ok');
    await world.as(ui, 'resource_define', { definition: { id: 'top-held', title: 'Held device', kind: 'exclusive', folderId: own.folder } });
    await world.as(agentOf(sessionId), 'resource_acquire', { parts: [{ resourceId: 'top-held' }], reason: 'top reason', waitSeconds: 0 });
    expect((await call('message_peers', {})).raw).toContain(sessionId);
    await world.as(ui, 'ui_move_node', { nodeId: leafId, parentId: null });
    const answers = [await call('session_get', { sessionId }), await call('session_send_text', { sessionId, text: 'hello' })];
    expect(answers.map((answer) => answer.code), 'by its id').toEqual(['out_of_scope', 'out_of_scope']);
    expect((await call('session_list', {})).raw, 'the list').not.toContain(sessionId);
    expect((await call('message_peers', {})).raw).not.toContain(sessionId);
    expect((await call('message_send', { to: { session: sessionId }, subject: 'hello', body: 'hello' })).code).toBe('out_of_scope');
    expect((await call('resource_list', {})).raw).not.toContain(sessionId);
    await world.hook(sessionId, 'Stop', { last_assistant_message: 'Should I continue?' });
    const asked = { text: 'Should I continue?' };
    expect((await call('inbox_list', asked)).raw, 'the inbox of an agent').not.toContain('Should I continue?');
    const { items } = await world.as<{ items: { folderId: string | null; sessionId?: string }[] }>(ui, 'inbox_list', asked);
    expect(items.map((item) => [item.sessionId, item.folderId]), 'the item of the question, which the user reads').toEqual([[sessionId, null]]);
  });

  it('is the caller itself: it gets no text that was allowed before, and merges and escalates nothing of the folder', async () => {
    const { noteId } = await world.as<{ noteId: string }>(ui, 'note_create', { folderId: own.folder, title: 'left behind', body: 'text that stays behind' });
    await world.as(ui, 'note_set_observation', { noteId, mode: 'off' });
    const { requestId } = await world.as<{ requestId: string }>(agentOf(own.session), 'note_read', { noteId });
    await world.as(ui, 'access_decide', { requestId, decision: 'once' });
    await world.as(ui, 'ui_move_node', { nodeId: own.sessionLeaf, parentId: foreign.folder });
    try {
      const answers = [
        await call('access_request_result', { requestId, waitSeconds: 0 }),
        await call('swarm_merge', { swarmId: own.swarm, target: 'main', dryRun: true }),
        await call('review_request_escalation', { changesetId: own.changeset, toRung: 'C', reason: 'look' }),
      ];
      expect(answers[0]?.raw, 'the allowed read').not.toContain('text that stays behind');
      expect(answers.slice(1).map((answer) => answer.code), 'the swarm of the folder').toEqual(['out_of_scope', 'out_of_scope']);
    } finally {
      await world.as(ui, 'ui_move_node', { nodeId: own.sessionLeaf, parentId: own.folder });
    }
  });
});

it('records text typed into a foreign terminal in its state', async () => {
  const before = world.stateOf(foreign);
  await world.as(ui, 'session_send_text', { sessionId: foreign.session, text: 'hello' });
  expect(world.stateOf(foreign).effects).not.toEqual(before.effects);
});
