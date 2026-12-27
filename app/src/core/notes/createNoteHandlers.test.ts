import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import { ACCESS_QUIET_DENY_TEXT, AccessError } from '../access/types';
import type { ObservationOutcome } from '../browser/types';
import { CommandRegistry } from '../commands/CommandRegistry';
import { RemovalGuards } from '../commands/removalGuard';
import { registerTreeCommands } from '../commands/treeCommands';
import type { Caller, CommandResult } from '../commands/types';
import { createAppEventBus } from '../events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { registerNoteCommands } from './commands';
import { createNoteHandlers, suggestedFileName, type NoteDialogs } from './createNoteHandlers';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { extractMdastFacts, extractNoteFacts, MDAST_MAX_CHARS } from './mdastFacts';
import { registerNoteAccess, type NoteAccess } from './noteAccess';
import { SqliteNoteService } from './SqliteNoteService';
import { DEFAULT_NOTES_SETTINGS, type NotesSettings } from './settings';
import { NOTE_AGENT_WRITES_OFF_TEXT, NOTE_EDIT_NEEDS_READ_TEXT, type NoteCaller } from './types';
import { removeTrees } from '../fixtures/tempTrees';

interface LogLine {
  sessionId: string;
  nodeId: string;
  kind: string;
  bytes: number;
  outcome: ObservationOutcome;
}

interface Rig {
  tree: SqliteTreeService;
  inbox: SqliteInboxService;
  notes: SqliteNoteService;
  broker: InMemoryAccessBroker;
  registry: CommandRegistry;
  access: NoteAccess;
  files: InMemoryNoteFiles;
  settings: { -readonly [K in keyof NotesSettings]: NotesSettings[K] };
  wait: { waitSeconds: number };
  logs: LogLine[];
  dialogs: NoteDialogs & { picked: string | undefined; revealed: string[] };
  live: Set<string>;
  /** The temporary directory of the test; it holds the notes directory the handlers use and is removed afterwards. */
  root: string;
  folder: string;
  sub: string;
  other: string;
}

let rig: Rig;
const tasksMade: string[] = [];

function build(): Rig {
  const root = mkdtempSync(join(tmpdir(), 'note-handlers-'));
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const files = new InMemoryNoteFiles(['/protected']);
  const settings: Rig['settings'] = { ...DEFAULT_NOTES_SETTINGS };
  const notes = new SqliteNoteService({ db, tree, settings: () => settings, files, extract: extractMdastFacts });
  const wait = { waitSeconds: 115 };
  const live = new Set(['s1', 's2']);
  const broker = new InMemoryAccessBroker({
    inbox,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: wait.waitSeconds, requestHours: 24 }),
    sessionTitle: (id) => `Build ${id}`,
    isLive: (id) => live.has(id),
  });
  const logs: LogLine[] = [];
  const log = (entry: LogLine & { folderId: string }): void => void logs.push({ sessionId: entry.sessionId, nodeId: entry.nodeId, kind: entry.kind, bytes: entry.bytes, outcome: entry.outcome });
  const access = registerNoteAccess({ broker, notes, tree, inbox, log });
  const registry = new CommandRegistry();
  const guards = new RemovalGuards();
  guards.add(access.removalGuard);
  registerTreeCommands(registry, { tree, events: createAppEventBus(), removalGuard: guards.run });
  registry.register({
    id: 'task_create',
    title: 'New task',
    description: 'stub',
    input: z.object({ title: z.string(), folderId: z.string() }).strict(),
    ui: {},
    mcp: false,
    run: (input: { title: string }) => {
      tasksMade.push(input.title);
      return { id: 'task-1', title: input.title };
    },
  });
  const dialogs: Rig['dialogs'] = {
    picked: undefined,
    revealed: [],
    chooseSavePath: () => Promise.resolve(dialogs.picked),
    chooseOpenFile: () => Promise.resolve(dialogs.picked),
    revealInFinder: (path) => void dialogs.revealed.push(path),
  };
  registerNoteCommands(registry, createNoteHandlers({ notes, tree, inbox, commands: registry, access, broker, log, dialogs: () => dialogs, notesDir: join(root, 'notes') }));
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' }).id;
  for (const surfaceId of ['s1', 's2']) tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folder, surfaceType: 'claude-session', surfaceId });
  return { tree, inbox, notes, broker, registry, access, files, settings, wait, logs, dialogs, live, root, folder, sub: tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: folder }).id, other: tree.createFolder({ titleSource: 'user', title: 'Other' }).id };
}

const ui: Caller = { kind: 'ui' };
const uiCaller: NoteCaller = { kind: 'ui' };
const agent = (session = 's1'): Caller => ({ kind: 'mcp', sessionId: session, folderId: rig.folder });
const call = (id: string, input: unknown, caller: Caller = ui): Promise<CommandResult> => rig.registry.invoke(id, input, caller);
const value = async <T = Record<string, unknown>>(id: string, input: unknown, caller: Caller = ui): Promise<T> => {
  const result = await call(id, input, caller);
  if (!result.ok) throw new Error(`${id}: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
};
const errorOf = async (id: string, input: unknown, caller: Caller = ui): Promise<string> => {
  const result = await call(id, input, caller);
  return result.ok ? 'ok' : `${result.error.code}: ${result.error.message}`;
};
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const approvals = () => rig.inbox.list({ kinds: ['approval'] });
const make = (body: string, options: { folder?: string; observe?: 'off' | 'on-demand' } = {}) => {
  const note = rig.notes.create({ folderId: options.folder ?? rig.folder, body }, uiCaller);
  return options.observe === 'off' ? rig.notes.setObserve(note.id, 'off') : note;
};
const textOf = (noteId: string): string => rig.notes.read(noteId, { maxChars: 1_000_000 }, uiCaller).text;

/** Starts a tool call that waits for the user and returns the pending result, so a test can decide meanwhile. */
function asking(id: string, input: unknown, caller: Caller = agent()): Promise<CommandResult> {
  return call(id, input, caller);
}

/** Decides as the card does: with the revision and the digest it shows. */
const press = async (requestId: string, decision: 'once' | 'deny') => {
  if (decision === 'deny') return rig.broker.decide(requestId, { deny: true });
  const { diff, digest } = await rig.broker.detail(requestId);
  return rig.broker.decide(requestId, { allow: 'once' }, { revision: diff!.revision!, digest: digest! });
};
/** A note in a file, whose next write waits for `release`; `started` resolves when that write began. */
const heldFile = async (body: string) => {
  const note = make(body);
  await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
  const write = rig.files.write.bind(rig.files);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  rig.files.write = async (...args) => { entered(); await held; return write(...args); };
  return { note, started, release };
};
const statesOf = (noteId: string): string[] => rig.notes.proposals(noteId).map((proposal) => `${proposal.change.kind === 'append' ? proposal.change.text : 'edit'}: ${proposal.state}`);
const cardOf = async (requestId: string) => (await rig.broker.detail(requestId)).diff;

beforeEach(() => {
  tasksMade.length = 0;
  rig = build();
});
afterEach(() => {
  try {
    rig.notes.dispose();
    rig.access.dispose();
    rig.broker.dispose();
  } finally {
    removeTrees(rig.root);
  }
});

describe('note_create and the listing commands', () => {
  it('creates a note in the folder of the agent or below it, returns its leaf, and refuses folders outside and a UI call without a folder', async () => {
    const made = await value<{ noteId: string; nodeId: string; revision: number; node: { parentId: string; surfaceType: string } }>('note_create', { title: 'Plan', body: 'text' }, agent());
    expect(made, 'ids, revision and the leaf').toMatchObject({ revision: 1, node: { parentId: rig.folder, surfaceType: 'note' } });
    expect(rig.notes.get(made.noteId)?.createdBy, 'created by the session').toEqual({ kind: 'agent', sessionId: 's1' });
    expect(await errorOf('note_create', { folderId: rig.other }, agent()), 'a folder outside').toMatch(/^out_of_scope/);
    expect(await errorOf('note_create', { folderId: 'nope' }, agent()), 'an unknown folder').toMatch(/^not_found/);
    expect(await errorOf('note_create', {}, ui), 'the user names the folder').toMatch(/^invalid_input/);
    expect((await value<{ node: { parentId: string } }>('note_create', { folderId: rig.other }, ui)).node.parentId, 'the user creates anywhere').toBe(rig.other);
    expect(await errorOf('note_create', { folderId: rig.sub, body: 'x'.repeat(20_001) }, ui), 'the schema bounds a body for everyone').toMatch(/^invalid_input/);
  });

  it('lists notes with the fields of the tool, in pages, and keeps an agent to its folder', async () => {
    for (const n of [1, 2, 3]) make(`note ${String(n)}`);
    make('elsewhere', { folder: rig.other });
    const first = await value<{ notes: { noteId: string; title: string }[]; next?: string }>('note_list', { limit: 2 }, agent());
    expect(first.notes.length, 'a page of two').toBe(2);
    expect(first.next, 'a cursor for the rest').toBe('2');
    const second = await value<{ notes: unknown[]; next?: string }>('note_list', { limit: 2, cursor: first.next }, agent());
    expect([second.notes.length, second.next], 'the last page has no cursor').toEqual([1, undefined]);
    expect(first.notes[0], 'the fields of the tool').toEqual(expect.objectContaining({ noteId: expect.any(String), nodeId: expect.any(String), chars: 6, observe: 'on-demand', agentWrites: 'review', pendingProposals: 0 }));
    expect(await errorOf('note_list', { folderId: rig.other }, agent()), 'a folder outside').toMatch(/^out_of_scope/);
    expect(await errorOf('note_list', { cursor: 'x' }, agent()), 'a cursor that was not issued').toMatch(/^invalid_input/);
    expect((await value<{ notes: unknown[] }>('note_list', {}, ui)).notes.length, 'the user lists all four').toBe(4);
  });

  it('searches within the folder, leaves off notes out, marks the text untrusted and writes one log line per hit', async () => {
    const open = make('findme open');
    make('findme secret', { observe: 'off' });
    make('findme outside', { folder: rig.other });
    const result = await value<{ hits: { noteId: string; snippet: string }[]; untrusted: boolean }>('note_search', { query: 'findme' }, agent());
    expect(result.hits.map((hit) => hit.noteId), 'the open note in the folder only').toEqual([open.id]);
    expect(result.untrusted, 'the text is data').toBe(true);
    expect(rig.logs, 'the log names the tool, the node and the outcome and no text').toEqual([{ sessionId: 's1', nodeId: open.nodeId, kind: 'note_search', bytes: result.hits[0]?.snippet.length, outcome: 'ok' }]);
    expect(await errorOf('note_search', { query: 'x', folderId: rig.other }, agent()), 'a folder outside').toMatch(/^out_of_scope/);
    expect((await value<{ hits: unknown[] }>('note_search', { query: 'findme' }, ui)).hits.length, 'the user sees all three').toBe(3);
  });

  it('lists the notes that mention a target, without the notes that are off for an agent', async () => {
    const open = make('[t](agide:task/t1)');
    make('[t](agide:task/t1) secret', { observe: 'off' });
    const result = await value<{ notes: { noteId: string }[] }>('note_backlinks', { targetKind: 'task', target: 't1' }, agent());
    expect(result.notes.map((note) => note.noteId), 'the open note only').toEqual([open.id]);
  });
});

describe('note_read by an agent', () => {
  it('returns the text with the fields of the tool, marked untrusted, and logs the read', async () => {
    const note = make('hello world');
    const read = await value<Record<string, unknown>>('note_read', { noteId: note.id, offset: 6 }, agent());
    expect(read, 'the result of the tool').toEqual({ noteId: note.id, title: 'Untitled note', format: 'markdown', storage: 'inline', revision: 1, offset: 6, totalChars: 11, truncated: false, text: 'world', untrusted: true });
    expect(rig.logs, 'one line, no text').toEqual([{ sessionId: 's1', nodeId: note.nodeId, kind: 'note_read', bytes: 5, outcome: 'ok' }]);
  });

  it('answers unknown notes and notes of other folders as the tree commands do, and raises no request', async () => {
    const outside = make('x', { folder: rig.other });
    expect(await errorOf('note_read', { noteId: 'nope' }, agent()), 'unknown').toMatch(/^not_found/);
    expect(await errorOf('note_read', { noteId: outside.id }, agent()), 'another folder').toMatch(/^out_of_scope/);
    expect(approvals(), 'no item').toEqual([]);
  });

  it('gives the user the note and the text of any note without a request', async () => {
    const note = make('secret', { observe: 'off' });
    expect(await value('note_read', { noteId: note.id }, ui), 'the user reads an off note').toMatchObject({ text: 'secret', note: { id: note.id } });
    expect(approvals(), 'no item').toEqual([]);
  });

  it('raises a note.read request for an off note, returns pending when the user has not decided, and posts no title or text in the item', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('top secret text', { observe: 'off' });
    const result = await value<{ access: string; requestId: string }>('note_read', { noteId: note.id }, agent());
    expect(result, 'pending with the request id').toMatchObject({ access: 'pending', requestId: approvals()[0]?.id });
    expect(approvals()[0]?.message, 'app text only').toBe('Build s1 asks to read a note');
    expect(rig.logs.at(-1), 'logged as requested').toMatchObject({ kind: 'note_read', outcome: 'requested' });
  });

  it('returns the read when the user allows once while the call waits, and the note stays off', async () => {
    const note = make('top secret text', { observe: 'off' });
    const pending = asking('note_read', { noteId: note.id, maxChars: 3 });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'once' });
    const result = await pending;
    expect(result, 'the result of the original call, with its range').toEqual({ ok: true, value: expect.objectContaining({ text: 'top', untrusted: true, truncated: true }) });
    expect(rig.notes.get(note.id)?.observe, 'allow once changes nothing').toBe('off');
    expect(rig.logs.at(-1), 'logged as allowed').toMatchObject({ outcome: 'allowed', bytes: 3 });
  });

  it('answers a deny with the user\'s message, and refuses the same session\'s next ask without an item, for that session only', async () => {
    const note = make('secret', { observe: 'off' });
    const pending = asking('note_read', { noteId: note.id });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { deny: true, message: 'not this one' });
    expect(await pending, 'denied with the message').toEqual({ ok: true, value: expect.objectContaining({ access: 'denied', reason: 'user', message: 'not this one' }) });
    expect(rig.logs.at(-1), 'logged as denied').toMatchObject({ outcome: 'denied' });
    expect(await errorOf('note_read', { noteId: note.id }, agent()), 'quiet deny').toBe(`refused: ${ACCESS_QUIET_DENY_TEXT}`);
    expect(approvals().length, 'no second item').toBe(1);
  });

  it('lets a session grant read again without an item, and "always" sets the note to on-demand', async () => {
    const note = make('secret', { observe: 'off' });
    let pending = asking('note_read', { noteId: note.id });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'session' });
    await pending;
    expect(await value('note_read', { noteId: note.id }, agent()), 'a read under the grant').toMatchObject({ text: 'secret' });
    expect(approvals().length, 'no second item').toBe(1);
    rig.wait.waitSeconds = 0;
    expect(await value('note_read', { noteId: note.id }, agent('s2')), 'another session is asked').toMatchObject({ access: 'pending' });
    rig.wait.waitSeconds = 115;
    const second = make('other', { observe: 'off' });
    pending = asking('note_read', { noteId: second.id });
    await tick();
    await rig.broker.decide(approvals().find((item) => item.state === 'new' && item.sessionId === 's1')?.id ?? '', { allow: 'always' });
    await pending;
    expect(rig.notes.get(second.id)?.observe, 'always opens the note').toBe('on-demand');
  });

  it('runs the request again against the facts at the decision: a note moved out of the folder ends the request with scope', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('secret', { observe: 'off' });
    await call('note_read', { noteId: note.id }, agent());
    rig.tree.move(note.nodeId, { parentId: rig.other });
    const requestId = approvals()[0]?.id ?? '';
    await rig.broker.decide(requestId, { allow: 'once' });
    const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folder }, requestId, 0, new AbortController().signal);
    expect(result, 'the read runs when the agent asks for the result, and the session holds no right to a note of another folder').toMatchObject({ state: 'denied', reason: 'scope' });
  });
});

describe('note_append and note_edit by an agent', () => {
  it('runs the change again against the folder at the decision: a note moved out of the folder before the allow ends the request with scope and stays as it was', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await call('note_append', { noteId: note.id, text: 'more' }, agent());
    rig.tree.move(note.nodeId, { parentId: rig.other });
    const requestId = approvals()[0]?.id ?? '';
    await rig.broker.decide(requestId, { allow: 'once' });
    const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folder }, requestId, 0, new AbortController().signal);
    expect(result, 'the session holds no right to a note of another folder').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(textOf(note.id), 'the text is unchanged').toBe('base');
    expect(rig.notes.get(note.id)?.revision, 'no revision was made').toBe(1);
  });

  it('refuses a note whose agent changes are off, without a proposal or an item', async () => {
    const note = make('text');
    rig.notes.setAgentWrites(note.id, 'none');
    expect(await errorOf('note_append', { noteId: note.id, text: 'x' }, agent()), 'refused with the app text').toBe(`refused: ${NOTE_AGENT_WRITES_OFF_TEXT}`);
    expect([rig.notes.proposals(note.id), approvals()], 'nothing stored or posted').toEqual([[], []]);
  });

  it('applies at once under apply, as a revision by the agent, with no item, and keeps the text it replaced', async () => {
    const note = make('one two');
    rig.notes.setAgentWrites(note.id, 'apply');
    const appended = await value('note_append', { noteId: note.id, text: 'three' }, agent());
    expect(appended, 'the result of the tool').toMatchObject({ status: 'applied', revision: 2 });
    const edited = await value('note_edit', { noteId: note.id, baseRevision: 2, changes: [{ oldText: 'two', newText: '2' }] }, agent());
    expect(edited, 'an edit says whether it was rebased').toMatchObject({ status: 'applied', revision: 3, rebased: false });
    expect(textOf(note.id), 'both changes').toBe('one 2\nthree');
    expect(approvals(), 'no card').toEqual([]);
    expect(rig.notes.revisions(note.id).map((revision) => revision.author.kind), 'revisions by the agent').toEqual(['agent', 'agent', 'user']);
  });

  it('under review stores a proposal, raises a note.change request with the diff, and returns pending without a decision', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    const result = await value<{ access: string; requestId: string }>('note_append', { noteId: note.id, text: 'more' }, agent());
    expect(result, 'pending').toMatchObject({ access: 'pending' });
    expect(textOf(note.id), 'nothing applied').toBe('base');
    expect(rig.notes.proposals(note.id), 'the proposal carries the request').toMatchObject([{ state: 'pending', requestId: result.requestId }]);
    expect(await rig.broker.detail(result.requestId), 'the card shows the text against the text with the change').toMatchObject({ targetTitle: 'Untitled note', diff: { before: 'base', after: 'base\nmore', revision: 1 } });
    expect(approvals()[0]?.message, 'app text only').toBe('Build s1 asks to change a note');
  });

  it('applies the change when the user allows once while the call waits, and answers the applied result', async () => {
    const note = make('base');
    const pending = asking('note_append', { noteId: note.id, text: 'more' });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'once' });
    const result = await pending;
    expect(result, 'applied, with the proposal of the call').toEqual({ ok: true, value: expect.objectContaining({ status: 'applied', revision: 2, proposalId: rig.notes.proposals(note.id)[0]?.id }) });
    expect(textOf(note.id), 'the text').toBe('base\nmore');
    expect(rig.notes.get(note.id)?.agentWrites, 'allow once changes no setting').toBe('review');
  });

  it('joins the changes of a session into one request, shows every diff and applies all of them with one allow', async () => {
    const note = make('base');
    const first = asking('note_append', { noteId: note.id, text: 'one' });
    await tick();
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    await tick();
    expect(approvals().length, 'one item for both').toBe(1);
    const requestId = approvals()[0]?.id ?? '';
    expect((await rig.broker.detail(requestId)).diff, 'the diff holds both in order').toMatchObject({ before: 'base', after: 'base\none\ntwo' });
    expect(rig.notes.proposals(note.id).map((proposal) => proposal.requestId), 'both name the request').toEqual([requestId, requestId]);
    await rig.broker.decide(requestId, { allow: 'once' }, { revision: 1, digest: (await rig.broker.detail(requestId)).digest! });
    const [a, b] = await Promise.all([first, second]);
    expect([a, b].map((result) => result.ok && (result.value as { proposalIds: string[] }).proposalIds.length), 'both calls learn that two changes applied').toEqual([2, 2]);
    expect(textOf(note.id), 'in order').toBe('base\none\ntwo');
  });

  it('answers a deny by rejecting the proposals, changes nothing, and does not quiet the next request', async () => {
    const note = make('base');
    const pending = asking('note_append', { noteId: note.id, text: 'no' });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { deny: true, message: 'later' });
    expect(await pending, 'denied with the message').toEqual({ ok: true, value: expect.objectContaining({ access: 'denied', message: 'later' }) });
    expect(rig.notes.proposals(note.id).map((proposal) => proposal.state), 'the proposal was rejected').toEqual(['rejected']);
    expect(textOf(note.id), 'unchanged').toBe('base');
    const again = asking('note_append', { noteId: note.id, text: 'again' });
    await tick();
    expect(approvals().filter((item) => item.state === 'new').length, 'a change raises a new request: changes are never quieted').toBe(1);
    await rig.broker.decide(approvals().find((item) => item.state === 'new')?.id ?? '', { deny: true });
    await again;
  });

  it('refuses a decision from a revision the note has left, and shows a change that no longer applies as denied with stale', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('one two');
    await call('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'two', newText: '2' }] }, agent());
    const requestId = approvals()[0]?.id ?? '';
    await rig.notes.save(note.id, 'one TWO', 1);
    await expect(rig.broker.decide(requestId, { allow: 'once' }, { revision: 1 }), 'the card showed revision 1').rejects.toMatchObject({ code: 'refused' });
    const record = await rig.broker.decide(requestId, { allow: 'once' }, { revision: 2 });
    expect(record, 'the text it replaced is gone').toMatchObject({ state: 'denied', reason: 'stale' });
    expect(textOf(note.id), 'nothing was applied').toBe('one TWO');
    expect(rig.notes.proposals(note.id)[0]?.state, 'the proposal is stale').toBe('stale');
  });

  it('leaves the request open when the user saves between the look at the card and the change', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('one');
    await call('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'one', newText: 'by the agent' }] }, agent());
    const requestId = approvals()[0]?.id ?? '';
    await rig.notes.save(note.id, 'two', 1);
    const { diff, digest } = await rig.broker.detail(requestId);
    expect(diff, 'the card shows a change that does not apply').toMatchObject({ before: 'two', after: 'two', revision: 2 });
    const preview = rig.notes.preview.bind(rig.notes);
    let saved: Promise<unknown> | undefined;
    vi.spyOn(rig.notes, 'preview').mockImplementationOnce((ids) => {
      const shown = preview(ids);
      saved = rig.notes.save(note.id, 'one', 2);
      return shown;
    });
    await expect(rig.broker.decide(requestId, { allow: 'once' }, { revision: 2, digest: digest! }), 'the allow of the text the card showed').rejects.toMatchObject({ code: 'refused' });
    await saved;
    expect(textOf(note.id), 'the text of the user').toBe('one');
    expect(rig.broker.get(requestId)?.state, 'the card stays').toBe('pending');
  });

  it('applies later changes of the session at once after "for this session", keeping the text the user typed in between', async () => {
    const note = make('v1');
    let pending = asking('note_append', { noteId: note.id, text: 'a' });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'session' });
    await pending;
    await rig.notes.save(note.id, 'v1 a typed by the user', 2);
    const later = await value('note_append', { noteId: note.id, text: 'b' }, agent());
    expect(later, 'applied with no new item').toMatchObject({ status: 'applied', revision: 4 });
    expect(approvals().length, 'one item in all').toBe(1);
    expect(rig.notes.revisionText(note.id, 3), 'the typed text is recoverable after the change').toBe('v1 a typed by the user');
    pending = asking('note_append', { noteId: note.id, text: 'c' }, agent('s2'));
    await tick();
    expect(approvals().length, 'another session is asked').toBe(2);
    await rig.broker.decide(approvals().find((item) => item.state === 'new')?.id ?? '', { deny: true });
    await pending;
  });

  it('sets the note to apply with "always" and applies the next change at once', async () => {
    const note = make('base');
    const pending = asking('note_append', { noteId: note.id, text: 'a' });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'always' });
    await pending;
    expect(rig.notes.get(note.id)?.agentWrites, 'the setting').toBe('apply');
    expect(await value('note_append', { noteId: note.id, text: 'b' }, agent()), 'the next one applies').toMatchObject({ status: 'applied' });
  });

  it('keeps a grant of one session off another, and ends it when the note is under none', async () => {
    const note = make('base');
    const pending = asking('note_append', { noteId: note.id, text: 'a' });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'session' });
    await pending;
    rig.notes.setAgentWrites(note.id, 'none');
    expect(await errorOf('note_append', { noteId: note.id, text: 'b' }, agent()), 'none is checked before the grant').toBe(`refused: ${NOTE_AGENT_WRITES_OFF_TEXT}`);
  });

  it('needs read access before an edit of an off note, with the same answer whatever the edit says, and accepts it after an allowed read or under a read grant', async () => {
    const note = make('secret text', { observe: 'off' });
    for (const changes of [[{ oldText: 'secret', newText: 'x' }], [{ oldText: 'absent', newText: 'x' }]]) {
      expect(await errorOf('note_edit', { noteId: note.id, baseRevision: 1, changes }, agent()), 'the same refusal').toBe(`refused: ${NOTE_EDIT_NEEDS_READ_TEXT}`);
    }
    expect(approvals(), 'no request is raised by an edit').toEqual([]);
    rig.wait.waitSeconds = 0;
    await call('note_read', { noteId: note.id }, agent());
    const requestId = approvals()[0]?.id ?? '';
    await rig.broker.decide(requestId, { allow: 'once' });
    await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folder }, requestId, 0, new AbortController().signal);
    const edit = await value<{ access: string }>('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'secret', newText: 'x' }] }, agent());
    expect(edit.access, 'after a read that the user allowed once, the edit is a proposal and raises its own request').toBe('pending');
    expect(await errorOf('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'secret', newText: 'y' }] }, agent('s2')), 'another session has no read').toBe(`refused: ${NOTE_EDIT_NEEDS_READ_TEXT}`);
  });

  it('answers an edit of an off file note whose file is missing like any edit without read access, and tells nothing about the file', async () => {
    const note = make('secret text', { observe: 'off' });
    rig.dialogs.picked = '/notes/off.md';
    await value('note_save_to_file', { noteId: note.id });
    rig.files.remove('/notes/off.md');
    await rig.notes.checkFile(note.id);
    expect(rig.notes.get(note.id)?.file?.state, 'the file is missing').toBe('missing');
    const edit = { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'secret', newText: 'x' }] };
    expect(await errorOf('note_edit', edit, agent()), 'the same refusal as for an inline note, with no word about the file').toBe(`refused: ${NOTE_EDIT_NEEDS_READ_TEXT}`);
    expect(await errorOf('note_append', { noteId: note.id, text: 'x' }, agent()), 'an append needs no read and says what is wrong').toMatch(/^failed: the file of the note is missing/);
  });

  it('passes the read grant to an edit: under a session grant for the read, an edit needs no read call first', async () => {
    const note = make('secret text', { observe: 'off' });
    const pending = asking('note_read', { noteId: note.id });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'session' });
    await pending;
    rig.wait.waitSeconds = 0;
    rig.notes.endSession('s1');
    const edit = await value<{ access: string }>('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'secret', newText: 'x' }] }, agent('s1'));
    expect(edit.access, 'the edit was accepted as a proposal and asked about').toBe('pending');
    expect(rig.notes.proposals(note.id).length, 'a proposal exists').toBe(1);
  });

  it('refuses the append and edit commands to the user, who edits the note itself', async () => {
    const note = make('base');
    expect(await errorOf('note_append', { noteId: note.id, text: 'x' }, ui), 'the user\'s call').toMatch(/^refused/);
    expect(await errorOf('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'base', newText: 'x' }] }, ui), 'an edit').toMatch(/^refused/);
  });
});

describe('the limits of access requests', () => {
  it('answers limit_reached when a session has too many open requests, and leaves no proposal behind that nobody can decide on', async () => {
    rig.wait.waitSeconds = 0;
    const open = Array.from({ length: 5 }, (_, n) => make(`open ${String(n)}`));
    for (const note of open) await call('note_append', { noteId: note.id, text: 'x' }, agent());
    const sixth = make('sixth');
    expect(await errorOf('note_append', { noteId: sixth.id, text: 'x' }, agent()), 'the sixth open request').toMatch(/^limit_reached/);
    expect(rig.notes.proposals(sixth.id).map((proposal) => proposal.state), 'its proposal was rejected').toEqual(['rejected']);
    const off = make('secret', { observe: 'off' });
    expect(await errorOf('note_read', { noteId: off.id }, agent()), 'a read request is limited too').toMatch(/^limit_reached/);
    const doomed = rig.tree.createFolder({ titleSource: 'user', title: 'Doomed', parentId: rig.folder }).id;
    make('in it', { folder: doomed });
    expect(await errorOf('ui_remove_node', { nodeId: doomed }, agent()), 'and a removal request').toMatch(/^limit_reached/);
    expect(rig.tree.get(doomed)?.id, 'nothing was removed').toBe(doomed);
  });
});

describe('the merge view and the requests', () => {
  it('ends the request allowed when the user accepts the only proposal, and denied when the user rejects it', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await call('note_append', { noteId: note.id, text: 'one' }, agent());
    const proposal = rig.notes.proposals(note.id)[0];
    const requestId = proposal?.requestId ?? '';
    await value('note_decide_proposal', { proposalIds: [proposal?.id], decision: 'accept', expectedRevision: 1 });
    expect(rig.broker.get(requestId), 'the request ended allowed once').toMatchObject({ state: 'allowed', scope: 'once' });
    expect(textOf(note.id), 'applied once, by the merge view').toBe('base\none');
    await call('note_append', { noteId: note.id, text: 'two' }, agent());
    const second = rig.notes.proposals(note.id).find((entry) => entry.state === 'pending');
    await value('note_decide_proposal', { proposalIds: [second?.id], decision: 'reject', expectedRevision: 2 });
    expect(rig.broker.get(second?.requestId ?? '')?.state, 'a rejected request ends denied').toBe('denied');
    expect(textOf(note.id), 'unchanged').toBe('base\none');
  });

  it('keeps the request open while a proposal of it is pending', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await call('note_append', { noteId: note.id, text: 'one' }, agent());
    await call('note_append', { noteId: note.id, text: 'two' }, agent());
    const [first, second] = rig.notes.proposals(note.id);
    expect(first?.requestId, 'one request').toBe(second?.requestId);
    await value('note_decide_proposal', { proposalIds: [first?.id], decision: 'accept', expectedRevision: 1 });
    expect(rig.broker.get(first?.requestId ?? '')?.state, 'one proposal is still pending').toBe('pending');
    await value('note_decide_proposal', { proposalIds: [second?.id], decision: 'reject', expectedRevision: 2 });
    expect(rig.broker.get(first?.requestId ?? '')?.state, 'allowed, since one was accepted').toBe('allowed');
  });

  it('previews proposals for the merge view and refuses a decision against another revision', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await call('note_append', { noteId: note.id, text: 'one' }, agent());
    const id = rig.notes.proposals(note.id)[0]?.id;
    expect(await value('note_proposal_preview', { proposalIds: [id] }), 'the text now and after').toMatchObject({ before: 'base', after: 'base\none', revision: 1 });
    expect(await errorOf('note_decide_proposal', { proposalIds: [id], decision: 'accept', expectedRevision: 5 }), 'a stale card').toMatch(/^refused/);
    expect((await value<{ proposals: unknown[] }>('note_proposals', { noteId: note.id })).proposals.length, 'the proposals of the note').toBe(1);
  });

  it('ends the pending requests of a note that is removed, as withdrawn', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await call('note_append', { noteId: note.id, text: 'one' }, agent());
    const requestId = rig.notes.proposals(note.id)[0]?.requestId ?? '';
    rig.tree.remove(note.nodeId);
    expect(rig.broker.get(requestId)?.state, 'the request ended withdrawn').toBe('withdrawn');
  });
});

describe('ui_remove_node by an agent on a subtree with notes', () => {
  const folderWithNote = (): { folder: string; note: ReturnType<typeof make> } => {
    const folder = rig.tree.createFolder({ titleSource: 'user', title: 'Doomed', parentId: rig.folder }).id;
    return { folder, note: make('# Plan\nlast words', { folder }) };
  };

  it('raises a note.remove request that lists size, creator and change time, returns pending, and removes nothing', async () => {
    rig.wait.waitSeconds = 0;
    const { folder, note } = folderWithNote();
    const result = await value<{ access: string; requestId: string }>('ui_remove_node', { nodeId: folder }, agent());
    expect(result.access, 'pending').toBe('pending');
    expect(rig.tree.get(folder)?.id, 'the folder is still there').toBe(folder);
    const detail = await rig.broker.detail(result.requestId);
    expect(detail.items, 'app facts per note, the title as data').toEqual([{ title: 'Plan', bytes: 17, createdBy: 'user', changedAt: expect.any(String) }]);
    expect(detail.digest, 'a digest of what the card shows').toMatch(/^[0-9a-f]{64}$/);
    expect(rig.logs.at(-1), 'logged').toMatchObject({ nodeId: note.nodeId, kind: 'note_remove', outcome: 'requested' });
  });

  it('removes the subtree after an allow, keeps a recovery copy, and returns the removed ids to the waiting call', async () => {
    const { folder, note } = folderWithNote();
    const pending = asking('ui_remove_node', { nodeId: folder });
    await tick();
    const requestId = approvals()[0]?.id ?? '';
    const ancestry = vi.spyOn(rig.tree, 'isWithin');
    const digest = (await rig.broker.detail(requestId)).digest ?? '';
    expect(ancestry, 'removal cards use a subtree walk').not.toHaveBeenCalled();
    await rig.broker.decide(requestId, { allow: 'once' }, { digest });
    const result = await pending;
    expect(result.ok && (result.value as { removedIds: string[] }).removedIds, 'the folder and the leaf').toEqual(expect.arrayContaining([folder, note.nodeId]));
    expect(rig.tree.get(folder), 'removed').toBeUndefined();
    expect(rig.notes.recoverable({ requestId }).map((copy) => [copy.title, copy.removedBySessionId]), 'a copy for the request').toEqual([['Plan', 's1']]);
    expect(rig.broker.get(requestId), 'the request ended allowed, not withdrawn by its own removal').toMatchObject({ state: 'allowed', scope: 'once', performed: true });
  });

  it('removes at the decision when the call has returned, and offers once only', async () => {
    rig.wait.waitSeconds = 0;
    const { folder } = folderWithNote();
    await call('ui_remove_node', { nodeId: folder }, agent());
    const requestId = approvals()[0]?.id ?? '';
    expect(rig.broker.get(requestId)?.offered, 'no session or always scope').toEqual(['once']);
    await rig.broker.decide(requestId, { allow: 'once' });
    expect(rig.tree.get(folder), 'removed at the decision').toBeUndefined();
  });

  it('refuses the decision when a note was renamed between the card and the decision, and shows the new list', async () => {
    rig.wait.waitSeconds = 0;
    const { folder, note } = folderWithNote();
    await call('ui_remove_node', { nodeId: folder }, agent());
    const requestId = approvals()[0]?.id ?? '';
    const shown = (await rig.broker.detail(requestId)).digest ?? '';
    rig.tree.rename(note.nodeId, 'Harmless', 'user');
    await expect(rig.broker.decide(requestId, { allow: 'once' }, { digest: shown }), 'the card showed the old title').rejects.toMatchObject({ code: 'refused' });
    expect((await rig.broker.detail(requestId)).items?.[0]?.title, 'the card shows the new title').toBe('Harmless');
    expect(rig.tree.get(folder)?.id, 'nothing was removed').toBe(folder);
  });

  it('ends the request stale when a note was added below the node while it waited, and removes nothing', async () => {
    rig.wait.waitSeconds = 0;
    const { folder } = folderWithNote();
    await call('ui_remove_node', { nodeId: folder }, agent());
    const requestId = approvals()[0]?.id ?? '';
    make('added later', { folder });
    const record = await rig.broker.decide(requestId, { allow: 'once' });
    expect(record, 'the list is not the one the request was made for').toMatchObject({ state: 'denied', reason: 'stale' });
    expect(rig.tree.get(folder)?.id, 'the folder stays').toBe(folder);
  });

  it('quiets a denied removal for the session, lets a subtree without notes go as before, and never asks about the user\'s own removal', async () => {
    const { folder } = folderWithNote();
    const pending = asking('ui_remove_node', { nodeId: folder });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { deny: true });
    expect(await pending, 'denied').toEqual({ ok: true, value: expect.objectContaining({ access: 'denied' }) });
    expect(await errorOf('ui_remove_node', { nodeId: folder }, agent()), 'quiet deny').toBe(`refused: ${ACCESS_QUIET_DENY_TEXT}`);
    const empty = rig.tree.createFolder({ titleSource: 'user', title: 'Empty', parentId: rig.folder }).id;
    expect(await value('ui_remove_node', { nodeId: empty }, agent()), 'no notes, no request').toEqual({ removedIds: [empty] });
    const mine = rig.tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: rig.folder }).id;
    make('mine', { folder: mine });
    expect(await value('ui_remove_node', { nodeId: mine }, ui), 'the user removes at once').toEqual({ removedIds: [mine, expect.any(String)] });
    expect(rig.notes.recoverable().length, 'no copy for the user\'s removal').toBe(0);
  });

  it('removes a single note leaf by request as well', async () => {
    const note = make('leaf alone');
    const pending = asking('ui_remove_node', { nodeId: note.nodeId });
    await tick();
    await rig.broker.decide(approvals()[0]?.id ?? '', { allow: 'once' });
    expect(await pending, 'the leaf was removed').toEqual({ ok: true, value: { removedIds: [note.nodeId] } });
    expect(rig.notes.get(note.id), 'the note is gone').toBeUndefined();
  });
});

describe('the commands of the user', () => {
  it('saves with a revision check and answers a conflict as a value', async () => {
    const note = make('one');
    expect(await value('note_save', { noteId: note.id, text: 'two', expectedRevision: 1 }), 'saved').toMatchObject({ status: 'saved', note: { revision: 2 } });
    expect(await value('note_save', { noteId: note.id, text: 'three', expectedRevision: 1 }), 'a stale editor').toMatchObject({ status: 'conflict', current: { revision: 2 } });
    expect(await errorOf('note_save', { noteId: 'nope', text: 'x', expectedRevision: 1 }), 'unknown').toMatch(/^not_found/);
  });

  it('moves a note to the file chosen in the dialog, answers cancelled when the user cancels, and says so without a dialog', async () => {
    const note = make('to a file');
    expect(await errorOf('note_save_to_file', { noteId: note.id }), 'a cancelled dialog changes nothing').toBe('ok');
    expect(rig.notes.get(note.id)?.storage, 'still inline').toBe('inline');
    rig.dialogs.picked = '/notes/chosen.md';
    expect(await value('note_save_to_file', { noteId: note.id }), 'the file note').toMatchObject({ storage: 'file', file: { path: '/notes/chosen.md' } });
    expect(rig.files.text('/notes/chosen.md'), 'the file has the text').toBe('to a file');
    expect(existsSync(join(rig.root, 'notes')), 'the notes directory of the dialog is made inside the temporary root of the test').toBe(true);
    expect(await errorOf('note_save_to_file', { noteId: note.id }), 'a file note again').toMatch(/^invalid_input/);
    const replacing = make('replaces the old file');
    rig.files.external('/notes/existing.md', 'old text');
    rig.dialogs.picked = '/notes/existing.md';
    expect(await value('note_save_to_file', { noteId: replacing.id }), 'the dialog asked the user about the existing file').toMatchObject({ storage: 'file' });
    expect(rig.files.text('/notes/existing.md'), 'the file was replaced').toBe('replaces the old file');
    const other = make('x');
    delete rig.dialogs.chooseSavePath;
    expect(await errorOf('note_save_to_file', { noteId: other.id }), 'no dialog').toBe('failed: no dialog is available in this run');
  });

  it('opens the dialog for the file of a note whose file is gone, follows the file it is pointed at, and reveals the file in Finder', async () => {
    const note = make('before');
    rig.dialogs.picked = '/notes/a.md';
    await value('note_save_to_file', { noteId: note.id });
    rig.files.remove('/notes/a.md');
    await rig.notes.checkFile(note.id);
    rig.files.external('/notes/moved.md', 'before, changed');
    rig.dialogs.picked = '/notes/moved.md';
    expect(await value('note_locate', { noteId: note.id }), 'the note follows the file').toMatchObject({ file: { path: '/notes/moved.md', state: 'ok' }, revision: 2 });
    expect(await value('note_reveal', { noteId: note.id }), 'revealed').toEqual({ revealed: true });
    expect(rig.dialogs.revealed, 'the path went to Finder').toEqual(['/notes/moved.md']);
    rig.dialogs.picked = undefined;
    expect(await value('note_locate', { noteId: note.id }), 'a cancelled dialog').toEqual({ cancelled: true });
    const inline = make('inline');
    expect(await errorOf('note_reveal', { noteId: inline.id }), 'an inline note has no file').toMatch(/^invalid_input/);
    expect(await errorOf('note_locate', { noteId: inline.id }), 'nor a file to locate').toMatch(/^invalid_input/);
  });

  it('names the save dialog\'s file after the title without characters a file name cannot hold', () => {
    expect(suggestedFileName({ title: 'Plan: a/b?', format: 'markdown' }), 'markdown').toBe('Plan- a-b.md');
    expect(suggestedFileName({ title: '...', format: 'text' }), 'nothing left').toBe('note.txt');
    expect(suggestedFileName({ title: 'x'.repeat(200), format: 'text' }).length, 'cut').toBe(84);
  });

  it('turns a "- [ ]" line into a task and links the line, and refuses other lines and a stale revision', async () => {
    const note = make('# Todo\n- [ ] Write the *report* [now]\n- [x] done\nplain');
    const made = await value<{ taskId: string; note: { revision: number } }>('note_make_task', { noteId: note.id, line: 2, expectedRevision: 1 });
    expect(made.taskId, 'the task id of task_create').toBe('task-1');
    expect(textOf(note.id), 'the line links the task, the rest is as it was').toBe('# Todo\n- [ ] [Write the *report* \\[now\\]](agide:task/task-1)\n- [x] done\nplain');
    expect(rig.notes.links(note.id), 'the task line is recorded').toMatchObject([{ targetKind: 'task', target: 'task-1', line: 2, taskLine: true }]);
    expect(await errorOf('note_make_task', { noteId: note.id, line: 2, expectedRevision: 2 }), 'a linked line').toMatch(/^invalid_input/);
    expect(await errorOf('note_make_task', { noteId: note.id, line: 3, expectedRevision: 2 }), 'a checked line').toMatch(/^invalid_input/);
    expect(await errorOf('note_make_task', { noteId: note.id, line: 9, expectedRevision: 2 }), 'no such line').toMatch(/^invalid_input/);
    const made2 = tasksMade.length;
    expect(await errorOf('note_make_task', { noteId: note.id, line: 2, expectedRevision: 1 }), 'a stale revision').toMatch(/^refused: the note is at revision 2/);
    expect(tasksMade.length, 'no task was created for the stale call').toBe(made2);
  });

  it('keeps the line endings of the note when it makes a task', async () => {
    const note = make('- [ ] one\r\n- [ ] two\r\n');
    await value('note_make_task', { noteId: note.id, line: 1, expectedRevision: 1 });
    expect(textOf(note.id), 'CRLF stays').toBe('- [ ] [one](agide:task/task-1)\r\n- [ ] two\r\n');
  });

  it('cuts the title of a task and of a captured item at a whole character', async () => {
    const note = make(`- [ ] a${'🚀'.repeat(150)}\n`);
    await value('note_make_task', { noteId: note.id, line: 1, expectedRevision: 1 });
    expect(textOf(note.id), 'the title of the task links it, and the rest of the line follows').toBe(`- [ ] [a${'🚀'.repeat(99)}](agide:task/task-1)${'🚀'.repeat(51)}\n`);
    expect(rig.notes.links(note.id), 'the line is a task line').toMatchObject([{ targetKind: 'task', target: 'task-1', line: 1, taskLine: true }]);
    const { item } = rig.inbox.post({ folderId: rig.sub, kind: 'status', source: 'app', origin: 'test', message: `a${'🚀'.repeat(60)}`, textAuthor: 'app' });
    const made = await value<{ noteId: string }>('note_capture_item', { itemId: item.id });
    expect(rig.notes.get(made.noteId)?.title, 'the title of the note').toBe(`a${'🚀'.repeat(39)}`);
  });

  it.each([
    ['a code span', '`pnpm install --frozen-lockfile`'],
    ['an autolink', '<https://example.test/a/long/path>'],
    ['a tag', '<span title="one two three four">'],
  ])('links a long line in which the title ends inside %s', async (_what, inner) => {
    const note = make(`- [ ] ${'a'.repeat(189)} ${inner} b\n`);
    await value('note_make_task', { noteId: note.id, line: 1, expectedRevision: 1 });
    expect(rig.notes.links(note.id), 'the line is a task line').toMatchObject([{ targetKind: 'task', target: 'task-1', line: 1, taskLine: true }]);
    expect(textOf(note.id).endsWith(`](agide:task/task-1)${inner.slice(10)} b\n`), 'the rest of the line follows the link').toBe(true);
  });

  it.each([
    ['a code span', 'run `pnpm', '  install` first'],
    ['a tag', 'see <span title="one', '  two"> first'],
  ])('links a line in which %s goes on to the next line of the item', async (_what, first, second) => {
    const note = make(`- [ ] ${first}\n${second}\n`);
    await value('note_make_task', { noteId: note.id, line: 1, expectedRevision: 1 });
    expect(extractMdastFacts(textOf(note.id)).links, 'the line is a task line').toMatchObject([{ targetKind: 'task', target: 'task-1', line: 1, taskLine: true }]);
  });

  it('links a long line in which the title ends inside a code span, behind the part of a long note that mdast reads', async () => {
    const note = make(`${'word\n'.repeat(MDAST_MAX_CHARS / 5)}- [ ] ${'a'.repeat(189)} \`pnpm install --frozen-lockfile\` b\n`);
    await value('note_make_task', { noteId: note.id, line: MDAST_MAX_CHARS / 5 + 1, expectedRevision: 1 });
    expect(extractNoteFacts(textOf(note.id)).links, 'the line is a task line').toMatchObject([{ targetKind: 'task', target: 'task-1', taskLine: true }]);
  });

  it('keeps the code formatting in the title of a short line', async () => {
    const note = make('- [ ] run `ls <dir>` first\n');
    await value('note_make_task', { noteId: note.id, line: 1, expectedRevision: 1 });
    expect(textOf(note.id), 'the whole line is the title').toBe('- [ ] [run `ls <dir>` first](agide:task/task-1)\n');
    const compared = make('- [ ] run `ls` when a < b\n');
    await value('note_make_task', { noteId: compared.id, line: 1, expectedRevision: 1 });
    expect(textOf(compared.id), 'a comparison opens no tag').toBe('- [ ] [run `ls` when a < b](agide:task/task-1)\n');
  });

  it('captures an inbox item as a note in its folder with the text quoted and a link to the item', async () => {
    const { item } = rig.inbox.post({ folderId: rig.sub, kind: 'status', source: 'app', origin: 'test', message: 'Deploy failed', details: 'line one\n\nline two', textAuthor: 'app' });
    const made = await value<{ noteId: string; node: { parentId: string } }>('note_capture_item', { itemId: item.id });
    expect(made.node.parentId, 'in the item\'s folder').toBe(rig.sub);
    expect(textOf(made.noteId), 'quoted, with the link').toBe(`> Deploy failed\n>\n> line one\n>\n> line two\n\n[Inbox item](agide:item/${item.id})\n`);
    expect(rig.notes.get(made.noteId)?.title, 'titled by the message').toBe('Deploy failed');
    expect(await errorOf('note_capture_item', { itemId: 'nope' }), 'unknown').toMatch(/^not_found/);
  });

  it('lists the recovery copies of a removal and restores one as a new note', async () => {
    rig.wait.waitSeconds = 0;
    const folder = rig.tree.createFolder({ titleSource: 'user', title: 'Doomed', parentId: rig.folder }).id;
    make('# Kept\nbody', { folder });
    await call('ui_remove_node', { nodeId: folder }, agent());
    const requestId = approvals()[0]?.id ?? '';
    await rig.broker.decide(requestId, { allow: 'once' });
    const { copies } = await value<{ copies: { id: string; title: string }[] }>('note_recovery_list', { requestId });
    expect(copies.map((copy) => copy.title), 'the copy of the request').toEqual(['Kept']);
    const back = await value<{ note: { title: string; nodeId: string }; folderId: string; placement: string }>('note_restore', { recoveryId: copies[0]?.id });
    expect(back, 'the folder of the request is gone: the note goes into the folder above it, and the answer says so').toMatchObject({ note: { title: 'Kept' }, folderId: rig.folder, placement: 'ancestor' });
    expect(rig.tree.get(back.note.nodeId)?.parentId, 'the leaf is there').toBe(rig.folder);
    const sub = rig.tree.createFolder({ titleSource: 'user', title: 'Back', parentId: rig.folder }).id;
    const second = make('# Second\nbody', { folder: sub });
    const removal = asking('ui_remove_node', { nodeId: second.nodeId });
    await tick();
    await rig.broker.decide(approvals().find((item) => item.state === 'new')?.id ?? '', { allow: 'once' });
    await removal;
    const list = await value<{ copies: { id: string; title: string }[] }>('note_recovery_list', {});
    const restored = await value<{ note: { title: string; createdBy: { kind: string } }; folderId: string; placement: string }>('note_restore', { recoveryId: list.copies.find((copy) => copy.title === 'Second')?.id });
    expect(restored, 'a new note by the user in the folder it was removed from').toMatchObject({ note: { title: 'Second', createdBy: { kind: 'user' } }, folderId: sub, placement: 'stored' });
  });

  it('sets settings through the commands and lists revisions with their text', async () => {
    const note = make('v1');
    expect(await value('note_set_observation', { noteId: note.id, mode: 'off' }), 'observation').toMatchObject({ observe: 'off' });
    expect(await value('note_set_agent_writes', { noteId: note.id, mode: 'apply' }), 'agent writes').toMatchObject({ agentWrites: 'apply' });
    expect(await value('note_set_format', { noteId: note.id, format: 'text' }), 'format').toMatchObject({ format: 'text' });
    expect(await value('note_dismiss_suggestion', { noteId: note.id }), 'suggestion').toMatchObject({ suggestFile: 'dismissed' });
    expect((await value<{ revisions: unknown[] }>('note_revisions', { noteId: note.id })).revisions.length, 'one revision').toBe(1);
    expect(await value('note_revision_text', { noteId: note.id, revision: 1 }), 'its text').toEqual({ text: 'v1' });
    expect(await value('note_get', { noteId: note.id }), 'the note').toMatchObject({ id: note.id });
  });

  it('keeps every user command away from an agent', async () => {
    const note = make('x');
    for (const [id, input] of [
      ['note_save', { noteId: note.id, text: 'y', expectedRevision: 1 }],
      ['note_decide_proposal', { proposalIds: ['p'], decision: 'accept', expectedRevision: 1 }],
      ['note_set_agent_writes', { noteId: note.id, mode: 'apply' }],
      ['note_set_observation', { noteId: note.id, mode: 'on-demand' }],
      ['note_restore', { recoveryId: 'r' }],
    ] as const) expect(await errorOf(id, input, agent()), `${id} is not found for an agent`).toMatch(/^not_found/);
  });
});

it('records the caller source and the captured item source', async () => {
  for (const caller of [ui, agent()]) {
    const made = await value<{ nodeId: string }>('note_create', { folderId: rig.folder, title: 'Named' }, caller);
    expect(rig.tree.get(made.nodeId)?.titleSource).toBe(caller.kind === 'ui' ? 'user' : 'agent');
  }
  const { item } = rig.inbox.post({ folderId: rig.folder, kind: 'alert', source: 'agent', origin: 'mcp:inbox_post', message: 'Captured', textAuthor: 'agent' });
  const captured = await value<{ nodeId: string }>('note_capture_item', { itemId: item.id });
  expect(rig.tree.get(captured.nodeId)?.titleSource).toBe('external');
});

it('refuses a task line in a sealed folder without changing the note or tasks', async () => {
  const note = make('- [ ] Work');
  rig.tree.seal(rig.folder, 'assistant');
  const before = rig.notes.get(note.id);
  expect(await errorOf('note_make_task', { noteId: note.id, line: 1, expectedRevision: note.revision })).toMatch(/^refused:/);
  expect(rig.notes.get(note.id)).toEqual(before);
  expect(textOf(note.id)).toBe('- [ ] Work');
  expect(tasksMade).toEqual([]);
});

describe('decisions use the current note permissions and proposals', () => {
  it('refuses a card when a proposal joined and announces the joined request', async () => {
    const note = make('base');
    const first = asking('note_append', { noteId: note.id, text: 'one' });
    await tick();
    const id = approvals()[0]!.id;
    const detail = await rig.broker.detail(id);
    const changed = vi.fn();
    const off = rig.broker.subscribe(changed);
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    await tick();
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ requestId: id, state: 'pending' }));
    await expect(rig.broker.decide(id, { allow: 'once' }, { digest: detail.digest! })).rejects.toMatchObject({ code: 'refused' });
    expect(textOf(note.id)).toBe('base');
    await rig.broker.decide(id, { deny: true });
    await Promise.all([first, second]);
    off();
  });

  it('checks the proposal list inside perform after the broker checked the detail', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    const { requestId } = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'one' }, agent());
    await call('note_append', { noteId: note.id, text: 'two' }, agent());
    const detail = await rig.broker.detail(requestId);
    const deciding = rig.broker.decide(requestId, { allow: 'once' }, { digest: detail.digest! });
    // The detail promise is resolved, but the broker has not resumed perform.
    const rejecting = rig.notes.decide([rig.notes.proposals(note.id)[0]!.id], 'reject', 1);
    await expect(deciding).rejects.toMatchObject({ code: 'refused' });
    await rejecting;
    expect(textOf(note.id)).toBe('base');
    expect(rig.broker.get(requestId)?.state).toBe('pending');
  });

  it.each(['review', 'revoke'] as const)('checks %s after the previous file write', async (mode) => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    if (mode === 'review') rig.notes.setAgentWrites(note.id, 'apply');
    else {
      const request = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'grant' }, agent());
      await rig.broker.decide(request.requestId, { allow: 'session' });
    }
    await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
    const write = rig.files.write.bind(rig.files);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    rig.files.write = async (...args) => { await held; return write(...args); };
    const first = asking('note_append', { noteId: note.id, text: 'one' });
    await tick();
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    await tick();
    if (mode === 'review') rig.notes.setAgentWrites(note.id, 'review');
    else rig.broker.revoke({ sessionId: 's1', action: 'note.change', targetId: note.id });
    release();
    await first;
    expect(await second).toMatchObject({ ok: true, value: { access: 'pending' } });
    expect(textOf(note.id)).not.toContain('two');
  });

  it('ends a deferred read when observation is switched off', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base', { observe: 'off' });
    const request = await value<{ requestId: string }>('note_read', { noteId: note.id }, agent());
    await rig.broker.decide(request.requestId, { allow: 'always' });
    rig.notes.setObserve(note.id, 'off');
    expect(rig.broker.get(request.requestId)).toMatchObject({ state: 'denied', reason: 'stale' });
  });
});


it('uses the current caller folder for a deferred note read', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base', { observe: 'off' });
  const request = await value<{ requestId: string }>('note_read', { noteId: note.id }, agent());
  await rig.broker.decide(request.requestId, { allow: 'once' });
  const result = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.other }, request.requestId, 0, new AbortController().signal);
  expect(result).toMatchObject({ state: 'denied', reason: 'scope' });
});


it('evaluates the read grant of an edit inside the note queue', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base', { observe: 'off' });
  const request = await value<{ requestId: string }>('note_read', { noteId: note.id }, agent());
  await rig.broker.decide(request.requestId, { allow: 'session' });
  rig.notes.setAgentWrites(note.id, 'apply');
  await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
  const write = rig.files.write.bind(rig.files);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  rig.files.write = async (...args) => { await held; return write(...args); };
  const first = asking('note_append', { noteId: note.id, text: 'one' });
  await tick();
  const second = asking('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'base', newText: 'changed' }] });
  await tick();
  rig.broker.revoke({ sessionId: 's1', action: 'note.read', targetId: note.id });
  release();
  await first;
  expect(await second).toMatchObject({ ok: false, error: { code: 'refused' } });
  expect(textOf(note.id)).toBe('base\none');
});

it.each(['same', 'open'] as const)('preserves a read when the observation setting is %s', async (mode) => {
  rig.wait.waitSeconds = 0;
  const note = make('base', { observe: 'off' });
  const request = await value<{ requestId: string }>('note_read', { noteId: note.id }, agent());
  await rig.broker.decide(request.requestId, { allow: 'session' });
  rig.notes.setObserve(note.id, mode === 'same' ? 'off' : 'on-demand');
  if (mode === 'open') rig.broker.revoke({ sessionId: 's1', action: 'note.read', targetId: note.id });
  expect(rig.broker.get(request.requestId)?.state).toBe('allowed');
});

it('announces a partial merge decision and answers a rejected proposal denied', async () => {
  const note = make('base');
  const first = asking('note_append', { noteId: note.id, text: 'one' });
  const second = asking('note_append', { noteId: note.id, text: 'two' });
  await tick();
  const proposals = rig.notes.proposals(note.id);
  const id = proposals[0]!.requestId!;
  const changed = vi.fn();
  const off = rig.broker.subscribe(changed);
  await value('note_decide_proposal', { proposalIds: [proposals[0]!.id], decision: 'reject', expectedRevision: 1 });
  expect(changed).toHaveBeenCalledWith(expect.objectContaining({ requestId: id, state: 'pending' }));
  await rig.broker.decide(id, { allow: 'once' });
  expect(await first).toMatchObject({ ok: true, value: { access: 'denied' } });
  expect(await second).toMatchObject({ ok: true, value: { status: 'applied' } });
  off();
});

it.each(['merge', 'deny', 'conflict', 'overlap'] as const)('settles proposals across a held file write: %s', async (mode) => {
  rig.wait.waitSeconds = mode === 'overlap' ? 115 : 0;
  const note = make('base');
  await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
  const first = asking('note_append', { noteId: note.id, text: 'one' });
  await tick();
  const proposal = rig.notes.proposals(note.id)[0]!;
  const id = proposal.requestId!;
  const write = rig.files.write.bind(rig.files);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  rig.files.write = async (...args) => { entered(); await held; return write(...args); };
  const saving = mode === 'merge' || mode === 'overlap'
    ? value('note_decide_proposal', { proposalIds: [proposal.id], decision: 'accept', expectedRevision: 1 })
    : rig.notes.save(note.id, 'saved', 1);
  await started;
  if (mode === 'deny') {
    await rig.broker.decide(id, { deny: true });
    release(); await saving; await tick();
    expect(rig.notes.proposals(note.id)[0]?.state).toBe('rejected');
    const next = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'two' }, agent());
    await rig.broker.decide(next.requestId, { allow: 'once' }, { digest: (await rig.broker.detail(next.requestId)).digest! });
    expect(textOf(note.id)).toBe('saved\ntwo');
  } else if (mode === 'merge') {
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    release(); await saving; await second;
    expect(textOf(note.id)).toBe('base\none');
    expect(rig.broker.get(id), 'the accepted change ends its request').toMatchObject({ state: 'allowed' });
    const open = rig.inbox.list({ kinds: ['approval'], states: ['new', 'seen'] });
    expect(open, 'the change that waited has a card').toHaveLength(1);
    expect(await cardOf(open[0]!.id)).toMatchObject({ before: 'base\none', after: 'base\none\ntwo' });
  } else {
    const deciding = rig.broker.decide(id, { allow: 'once' });
    const checked = mode === 'conflict' ? expect(deciding).rejects.toMatchObject({ code: 'refused' }) : expect(deciding).resolves.toMatchObject({ state: 'allowed' });
    release(); await saving; await checked;
    if (mode === 'conflict') expect(rig.broker.get(id)?.state).toBe('pending');
    else expect(await first).toMatchObject({ ok: true, value: { status: 'applied' } });
  }
  await first;
});


it('lists and applies the changes of its own request only', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base');
  const other = await rig.notes.change(note.id, { kind: 'append', text: 'one' }, { kind: 'agent', sessionId: 's1', folderId: rig.folder }, 'propose');
  const ended = rig.inbox.post({ folderId: rig.folder, kind: 'approval', urgency: 'high', source: 'app', origin: 'access:request', message: 'Ended request', textAuthor: 'app' }).item;
  rig.inbox.resolve(ended.id, 'denied');
  rig.notes.attachRequest([other.proposalId], ended.id);
  const next = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'two' }, agent());
  expect(await cardOf(next.requestId)).toMatchObject({ before: 'base', after: 'base\ntwo' });
  await expect(press(next.requestId, 'once')).resolves.toMatchObject({ state: 'allowed' });
  expect(textOf(note.id)).toBe('base\ntwo');
});

it('guards merge settlement against a proposal arriving after the empty list check', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base');
  const first = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'one' }, agent());
  const proposal = rig.notes.proposals(note.id)[0]!;
  const settle = rig.broker.settle.bind(rig.broker);
  rig.broker.settle = async (...args) => {
    await call('note_append', { noteId: note.id, text: 'two' }, agent());
    return settle(...args);
  };
  await value('note_decide_proposal', { proposalIds: [proposal.id], decision: 'accept', expectedRevision: 1 });
  expect(textOf(note.id), 'late proposal is not applied').toBe('base\none');
  expect(rig.broker.get(first.requestId)?.state, 'late proposal keeps the request pending').toBe('pending');
});


it('rejects remaining request proposals after an overlapping merge acceptance', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base');
  await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
  await asking('note_append', { noteId: note.id, text: 'one' });
  await asking('note_append', { noteId: note.id, text: 'two' });
  const [first, second] = rig.notes.proposals(note.id);
  const write = rig.files.write.bind(rig.files);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  rig.files.write = async (...args) => { entered(); await held; return write(...args); };
  const accepting = rig.notes.decide([first!.id], 'accept', 1);
  await started;
  await rig.broker.decide(first!.requestId!, { deny: true });
  const rejected = new Promise<void>((resolve) => {
    const off = rig.notes.subscribe((event) => {
      if (event.type === 'note.proposal_changed' && event.proposalId === second!.id && event.state === 'rejected') { off(); resolve(); }
    });
  });
  release(); await accepting; await rejected;
  expect(rig.notes.proposals(note.id).map((p) => p.state)).toEqual(['accepted', 'rejected']);
  const next = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'three' }, agent());
  await rig.broker.decide(next.requestId, { allow: 'once' });
  expect(textOf(note.id)).toBe('base\none\nthree');
});

it('logs a failed rejection of an ended request', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base');
  const answer = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'one' }, agent());
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(rig.notes, 'rejectRequest').mockRejectedValue(new Error('rejection failed'));
  try {
    await rig.broker.decide(answer.requestId, { deny: true });
    expect(logged).toHaveBeenCalledWith('Failed to reject proposals for an ended access request', answer.requestId);
  } finally { logged.mockRestore(); }
});


describe('a change that arrives while a decision runs', () => {
  it.each(['once', 'deny'] as const)('has a card of its own, and %s on that card decides that change only', async (decision) => {
    const { note, started, release } = await heldFile('base');
    const first = asking('note_append', { noteId: note.id, text: 'one' });
    await tick();
    const firstId = rig.notes.proposals(note.id)[0]!.requestId!;
    const merging = value('note_decide_proposal', { proposalIds: [rig.notes.proposals(note.id)[0]!.id], decision: 'accept', expectedRevision: 1 });
    await started;
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    await tick();
    const allowing = press(firstId, 'once');
    await tick();
    release();
    await merging;
    expect(await allowing, 'the allow of the change that the merge view accepted').toMatchObject({ state: 'allowed' });
    expect(await first).toMatchObject({ ok: true, value: { status: 'applied' } });
    await tick();
    const secondId = rig.notes.proposals(note.id)[1]!.requestId!;
    expect(secondId, 'the later change has its own request').not.toBe(firstId);
    expect(await cardOf(secondId)).toMatchObject({ before: 'base\none', after: 'base\none\ntwo' });
    await press(secondId, decision);
    expect(await second).toMatchObject({ ok: true, value: decision === 'once' ? { status: 'applied' } : { access: 'denied', reason: 'user' } });
    const third = asking('note_append', { noteId: note.id, text: 'three' });
    await tick();
    await press(rig.notes.proposals(note.id)[2]!.requestId!, 'once');
    await third;
    expect(textOf(note.id), 'a denied change stays out of the text').toBe(decision === 'once' ? 'base\none\ntwo\nthree' : 'base\none\nthree');
  });

  it('leaves two cards with their own changes when the first allow is refused', async () => {
    const { note, started, release } = await heldFile('base');
    const first = asking('note_append', { noteId: note.id, text: 'one' });
    await tick();
    const firstId = rig.notes.proposals(note.id)[0]!.requestId!;
    const saving = rig.notes.save(note.id, 'typed', 1);
    await started;
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    await tick();
    const refused = expect(press(firstId, 'once')).rejects.toMatchObject({ code: 'refused' });
    await tick();
    release();
    await saving;
    await refused;
    await tick();
    const secondId = rig.notes.proposals(note.id)[1]!.requestId!;
    expect(await cardOf(firstId)).toMatchObject({ before: 'typed', after: 'typed\none' });
    expect(await cardOf(secondId)).toMatchObject({ before: 'typed', after: 'typed\ntwo' });
    await press(firstId, 'once');
    expect(await first).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(rig.broker.get(secondId)?.state, 'the second change waits for its own decision').toBe('pending');
    await press(secondId, 'deny');
    expect(await second).toMatchObject({ ok: true, value: { access: 'denied', reason: 'user' } });
    expect(textOf(note.id)).toBe('typed\none');
  });
});

describe('an allow that cannot apply every change of its card', () => {
  it('keeps the rest on the card when the merge view decided one of the changes meanwhile', async () => {
    const { note, started, release } = await heldFile('base');
    const first = asking('note_append', { noteId: note.id, text: 'one' });
    const second = asking('note_append', { noteId: note.id, text: 'two' });
    await tick();
    const proposal = rig.notes.proposals(note.id)[0]!;
    const merging = value('note_decide_proposal', { proposalIds: [proposal.id], decision: 'accept', expectedRevision: 1 });
    await started;
    const refused = expect(press(proposal.requestId!, 'once')).rejects.toMatchObject({ code: 'refused' });
    await tick();
    release();
    await merging;
    await refused;
    expect(statesOf(note.id)).toEqual(['one: accepted', 'two: pending']);
    expect(await cardOf(proposal.requestId!)).toMatchObject({ before: 'base\none', after: 'base\none\ntwo' });
    await press(proposal.requestId!, 'once');
    expect(await first).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(await second).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(textOf(note.id)).toBe('base\none\ntwo');
  });

  it('keeps the rest on the card when a change of it ended stale in the merge view meanwhile', async () => {
    rig.wait.waitSeconds = 0;
    const { note, started, release } = await heldFile('base');
    const { requestId } = await value<{ requestId: string }>('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'base', newText: 'changed' }] }, agent());
    await call('note_append', { noteId: note.id, text: 'two' }, agent());
    const saving = rig.notes.save(note.id, 'typed', 1);
    await started;
    const merging = value('note_decide_proposal', { proposalIds: [rig.notes.proposals(note.id)[0]!.id], decision: 'accept', expectedRevision: 2 });
    const refused = expect(press(requestId, 'once')).rejects.toMatchObject({ code: 'refused' });
    await tick();
    release();
    await Promise.all([saving, merging, refused]);
    expect(statesOf(note.id)).toEqual(['edit: stale', 'two: pending']);
    expect(await cardOf(requestId)).toMatchObject({ before: 'typed', after: 'typed\ntwo' });
  });

  it('ends the request denied with the text of the error when the file changed, and rejects its other changes', async () => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
    const { requestId } = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'one' }, agent());
    await call('note_append', { noteId: note.id, text: 'two' }, agent());
    rig.files.external('/notes/plan.md', 'other');
    expect(await press(requestId, 'once')).toMatchObject({ state: 'denied', reason: 'conflict', message: 'the file of the note changed or is gone (conflict); the change was not applied' });
    await tick();
    expect(statesOf(note.id)).toEqual(['one: stale', 'two: rejected']);
  });

  it.each([2, 3] as const)('says what was applied when the file changed after the first of %i changes', async (count) => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
    const { requestId } = await value<{ requestId: string }>('note_append', { noteId: note.id, text: 'one' }, agent());
    for (const text of ['two', 'three'].slice(0, count - 1)) await call('note_append', { noteId: note.id, text }, agent());
    const write = rig.files.write.bind(rig.files);
    let writes = 0;
    rig.files.write = async (...args) => { writes += 1; if (writes === 2) rig.files.external('/notes/plan.md', 'other'); return write(...args); };
    if (count === 3) {
      await expect(press(requestId, 'once'), 'a change that was not tried stays on the card').rejects.toMatchObject({ code: 'refused' });
      expect(statesOf(note.id)).toEqual(['one: accepted', 'two: stale', 'three: pending']);
    }
    expect(await press(requestId, 'once')).toMatchObject({ state: 'allowed' });
    const [one, ...rest] = rig.notes.proposals(note.id).map((proposal) => proposal.id);
    const answer = await rig.broker.result({ kind: 'mcp', sessionId: 's1', folderId: rig.folder }, requestId, 0, new AbortController().signal);
    expect(answer).toMatchObject({ state: 'allowed', result: { status: 'applied', proposalIds: [one], staleProposalIds: rest } });
    expect(textOf(note.id)).toBe('base\none');
  });

  it.each(['file', 'text'] as const)('ends the request of a change that the merge view accepts but the %s refuses, with the reason', async (cause) => {
    rig.wait.waitSeconds = 0;
    const note = make('base');
    await rig.notes.saveToFile(note.id, '/notes/plan.md', false);
    const { requestId } = await value<{ requestId: string }>('note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'base', newText: 'changed' }] }, agent());
    if (cause === 'file') rig.files.external('/notes/plan.md', 'other');
    else await rig.notes.save(note.id, 'typed', 1);
    const input = { proposalIds: [rig.notes.proposals(note.id)[0]!.id], decision: 'accept', expectedRevision: cause === 'file' ? 1 : 2 };
    if (cause === 'file') expect(await errorOf('note_decide_proposal', input), 'the user reads why the accept failed').toContain('the file of the note changed or is gone');
    else await value('note_decide_proposal', input);
    expect(rig.broker.get(requestId)).toMatchObject({ state: 'denied', reason: cause === 'file' ? 'conflict' : 'stale' });
  });
});

it('answers the limit of open requests when the clean-up of the proposal fails', async () => {
  const note = make('base');
  vi.spyOn(rig.broker, 'request').mockRejectedValue(new AccessError('limit_reached', 'too many'));
  vi.spyOn(rig.notes, 'decide').mockRejectedValue(new Error('clean-up failed'));
  expect(await errorOf('note_append', { noteId: note.id, text: 'one' }, agent())).toBe('limit_reached: too many');
});

it('answers a waiting change of a removed note, and logs no failure', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const note = make('base');
    const waiting = asking('note_append', { noteId: note.id, text: 'one' });
    await tick();
    rig.tree.remove(note.nodeId);
    expect(await waiting).toMatchObject({ ok: true, value: { access: 'denied', reason: 'stale', message: 'The target was removed.' } });
    await tick();
    expect(logged).not.toHaveBeenCalled();
  } finally { logged.mockRestore(); }
});

/** The user drags the session s1 to another folder, or to the top level; its open items follow, as the inbox module has it. */
const moveCaller = (parentId: string | null): void => {
  rig.tree.move(rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === 's1')!.id, { parentId });
  rig.inbox.moveSessionItems('s1', parentId);
};

it('refuses a proposal request after the caller moves while the change waits', async () => {
  rig.wait.waitSeconds = 0;
  const note = make('base');
  const change = rig.notes.change.bind(rig.notes);
  vi.spyOn(rig.notes, 'change').mockImplementation(async (...args) => {
    const result = await change(...args);
    moveCaller(rig.other);
    return result;
  });
  expect(await errorOf('note_append', { noteId: note.id, text: 'one' }, agent())).toMatch(/^out_of_scope:/);
  expect(statesOf(note.id), 'nobody could decide on the proposal').toEqual(['one: rejected']);
  expect(approvals()).toHaveLength(0);
});

it('gives the text of an allowed read only to a caller that has the note in its folder', async () => {
  const note = make('secret text', { observe: 'off' });
  const request = rig.broker.request.bind(rig.broker);
  vi.spyOn(rig.broker, 'request').mockImplementation(async (...args) => {
    const result = await request(...args);
    moveCaller(rig.other);
    return result as never;
  });
  const read = asking('note_read', { noteId: note.id });
  await tick();
  await rig.broker.decide(approvals()[0]!.id, { allow: 'once' });
  const answer = await read;
  expect(answer).toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
  expect(JSON.stringify(answer), 'no text of the note').not.toContain('secret text');
});

it.each(['another folder', 'the top level'])('answers a change that was applied as applied when the caller moves to %s during the write of the file', async (where) => {
  const { note, started, release } = await heldFile('first');
  rig.notes.setAgentWrites(note.id, 'apply');
  const change = call('note_append', { noteId: note.id, text: 'one' }, agent());
  await started;
  moveCaller(where === 'another folder' ? rig.other : null);
  release();
  expect(await change, 'the agent reads that its change is in the note').toEqual({ ok: true, value: { status: 'applied', revision: 2, proposalId: expect.any(String) } });
  expect(await errorOf('note_append', { noteId: note.id, text: 'two' }, agent()), 'the next change').toMatch(/^out_of_scope:/);
  expect(rig.files.text('/notes/plan.md')).toBe('first\none');
});

it('answers a change that the user allowed on the card as applied when the caller moves during the write of the file', async () => {
  const { note, started, release } = await heldFile('first');
  const change = asking('note_append', { noteId: note.id, text: 'one' });
  await tick();
  const allowed = press(approvals()[0]!.id, 'once');
  await started;
  moveCaller(rig.other);
  release();
  await allowed;
  expect(await change).toMatchObject({ ok: true, value: { status: 'applied', revision: 2 } });
  expect(rig.files.text('/notes/plan.md')).toBe('first\none');
});

it('answers a proposal that the user accepts in the note as applied after the caller moved', async () => {
  const note = make('first');
  const change = asking('note_append', { noteId: note.id, text: 'one' });
  await tick();
  moveCaller(rig.other);
  const [proposal] = rig.notes.proposals(note.id);
  await value('note_decide_proposal', { proposalIds: [proposal!.id], decision: 'accept', expectedRevision: 1 });
  expect(await change).toEqual({ ok: true, value: { status: 'applied', revision: 2, proposalId: proposal!.id, proposalIds: [proposal!.id] } });
  expect(textOf(note.id)).toBe('first\none');
});
