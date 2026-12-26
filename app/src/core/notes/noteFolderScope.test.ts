import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryAccessBroker } from '../access/InMemoryAccessBroker';
import { SqliteAccessBroker } from '../access/SqliteAccessBroker';
import { ACCESS_QUIET_DENY_TEXT } from '../access/types';
import type { ObservationOutcome } from '../browser/types';
import { CommandRegistry } from '../commands/CommandRegistry';
import { RemovalGuards } from '../commands/removalGuard';
import { registerTreeCommands } from '../commands/treeCommands';
import type { Caller, CommandResult } from '../commands/types';
import { createAppEventBus } from '../events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../inbox/delivery/index';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { registerNoteCommands } from './commands';
import { createNoteHandlers } from './createNoteHandlers';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { InMemoryNoteService } from './InMemoryNoteService';
import { extractMdastFacts } from './mdastFacts';
import { registerNoteAccess, type NoteAccess } from './noteAccess';
import { removalDigest } from './removal';
import { SqliteNoteService } from './SqliteNoteService';
import { DEFAULT_NOTES_SETTINGS } from './settings';
import { NOTE_CHANGES_PER_WINDOW, NOTE_CREATES_PER_WINDOW, NoteError, type AgentCaller, type NoteCaller, type NoteService } from './types';

/**
 * The folder scope of the note tools and of their access requests, over the SQLite services and the broker of the app: an agent
 * of the folder Home, notes in Home, in Home/Sub and in the folder Other. Every text, title and link of Other holds `MARK`, so a
 * result that holds it tells about the other folder.
 */

const MARK = 'zzforeign';

interface LogLine {
  readonly sessionId: string;
  readonly folderId: string;
  readonly nodeId: string;
  readonly kind: string;
  readonly outcome: ObservationOutcome;
}

interface Rig {
  readonly db: Database;
  readonly tree: SqliteTreeService;
  readonly inbox: SqliteInboxService;
  readonly notes: SqliteNoteService;
  readonly broker: SqliteAccessBroker;
  readonly access: NoteAccess;
  readonly registry: CommandRegistry;
  readonly wait: { waitSeconds: number };
  readonly logs: LogLine[];
  readonly home: string;
  readonly sub: string;
  readonly other: string;
}

let rig: Rig;

function build(): Rig {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const notes = new SqliteNoteService({ db, tree, settings: () => DEFAULT_NOTES_SETTINGS, files: new InMemoryNoteFiles(), extract: extractMdastFacts });
  const wait = { waitSeconds: 0 };
  const broker = new SqliteAccessBroker({
    db,
    inbox,
    delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()),
    settings: () => ({ waitSeconds: wait.waitSeconds, requestHours: 24 }),
    sessionTitle: (id) => `Build ${id}`,
    isLive: () => true,
    inScope: (target, folderId) => tree.get(target.nodeId) !== undefined && tree.isWithin(target.nodeId, folderId),
  });
  const logs: LogLine[] = [];
  const log = ({ sessionId, folderId, nodeId, kind, outcome }: LogLine): void => void logs.push({ sessionId, folderId, nodeId, kind, outcome });
  const access = registerNoteAccess({ broker, notes, tree, inbox, log });
  const registry = new CommandRegistry();
  const guards = new RemovalGuards();
  guards.add(access.removalGuard);
  registerTreeCommands(registry, { tree, events: createAppEventBus(), removalGuard: guards.run });
  registerNoteCommands(registry, createNoteHandlers({ notes, tree, inbox, commands: registry, access, broker, log, dialogs: () => undefined, notesDir: '/nonexistent' }));
  const home = tree.createFolder({ titleSource: 'user', title: 'Home' }).id;
  for (const surfaceId of ['s1', 's2']) tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: home, surfaceType: 'claude-session', surfaceId });
  return { db, tree, inbox, notes, broker, access, registry, wait, logs, home, sub: tree.createFolder({ titleSource: 'user', title: 'Sub', parentId: home }).id, other: tree.createFolder({ titleSource: 'user', title: `${MARK} Other` }).id };
}

beforeEach(() => {
  rig = build();
});
afterEach(() => {
  rig.access.dispose();
  rig.broker.dispose();
  rig.notes.dispose();
  rig.db.close();
});

type McpCaller = Caller & { readonly kind: 'mcp' };
const user: NoteCaller = { kind: 'ui' };
const agent = (sessionId = 's1', folderId = rig.home): McpCaller => ({ kind: 'mcp', sessionId, folderId });
const call = (id: string, input: unknown, caller: Caller = agent()): Promise<CommandResult> => rig.registry.invoke(id, input, caller);
const value = async <T>(id: string, input: unknown, caller: Caller = agent()): Promise<T> => {
  const result = await call(id, input, caller);
  if (!result.ok) throw new Error(`${id}: ${result.error.code}: ${result.error.message}`);
  return result.value as T;
};
const codeOf = async (id: string, input: unknown, caller: Caller = agent()): Promise<string> => {
  const result = await call(id, input, caller);
  return result.ok ? 'ok' : result.error.code;
};
const make = (body: string, folderId = rig.home) => rig.notes.create({ folderId, body }, user);
const foreign = (body = 'text') => rig.notes.create({ folderId: rig.other, title: `${MARK} title`, body: `${MARK} ${body}` }, user);
const textOf = (noteId: string): string => rig.notes.read(noteId, { maxChars: 1_000_000 }, user).text;
const approvals = () => rig.inbox.list({ kinds: ['approval'] });
const result = (requestId: string, caller: McpCaller = agent()) => rig.broker.result(caller, requestId, 0, new AbortController().signal);
const requestOf = async (id: string, input: unknown, caller: McpCaller = agent()): Promise<string> => (await value<{ requestId: string }>(id, input, caller)).requestId;
/** The user moves the leaf of a session: its scope is the new folder, and its open items follow, as in the running app. */
const moveSession = (sessionId: string, folderId: string): McpCaller => {
  rig.inbox.moveSessionItems(sessionId, folderId);
  const leaf = rig.tree.list().find((node) => node.kind === 'leaf' && node.surfaceId === sessionId);
  if (leaf) rig.tree.move(leaf.id, { parentId: folderId });
  return agent(sessionId, folderId);
};

describe('a note tool that names something of another folder', () => {
  it('answers out_of_scope for the note, names only the id the agent gave, changes nothing and posts no item, whatever the settings of the note', async () => {
    for (const observe of ['on-demand', 'off'] as const) {
      for (const agentWrites of ['review', 'apply', 'none'] as const) {
        const note = foreign('one');
        rig.notes.setObserve(note.id, observe);
        rig.notes.setAgentWrites(note.id, agentWrites);
        const before = [textOf(note.id), rig.notes.get(note.id), rig.notes.revisions(note.id)];
        const calls: [string, Record<string, unknown>][] = [
          ['note_read', { noteId: note.id }],
          ['note_append', { noteId: note.id, text: 'more' }],
          ['note_edit', { noteId: note.id, baseRevision: 1, changes: [{ oldText: 'one', newText: 'two' }] }],
          ['note_edit', { noteId: note.id, baseRevision: 99, changes: [{ oldText: 'absent', newText: 'two' }] }],
        ];
        for (const [id, input] of calls) {
          const answer = await call(id, input);
          expect(answer.ok ? 'ok' : answer.error.code, `${id} on a note that is ${observe} and ${agentWrites}`).toBe('out_of_scope');
          expect(JSON.stringify(answer), `${id} tells no text and no title of the note`).not.toContain(MARK);
          expect(JSON.stringify(answer), `${id} does not tell which leaf holds the note`).not.toContain(note.nodeId);
        }
        expect([textOf(note.id), rig.notes.get(note.id), rig.notes.revisions(note.id)], 'the note is unchanged').toEqual(before);
        expect(rig.notes.proposals(note.id), 'no proposal is stored').toEqual([]);
      }
    }
    expect(approvals(), 'the user is not asked').toEqual([]);
    expect(rig.logs, 'nothing was observed').toEqual([]);
  });

  it('answers not_found for an id that no note has, also for the id of a leaf', async () => {
    const note = make('text');
    for (const noteId of ['nope', note.nodeId, foreign().nodeId]) {
      expect(await codeOf('note_read', { noteId }), 'a read').toBe('not_found');
      expect(await codeOf('note_append', { noteId, text: 'x' }), 'an append').toBe('not_found');
    }
  });

  it('creates no note in a folder outside, and does not say that a node outside is not a folder', async () => {
    const leaf = foreign().nodeId;
    const before = rig.notes.list({ folderId: null }, user).length;
    expect(await codeOf('note_create', { folderId: rig.other }), 'a folder outside').toBe('out_of_scope');
    expect(await codeOf('note_create', { folderId: leaf }), 'a leaf outside answers as every node outside').toBe('out_of_scope');
    expect(await codeOf('note_create', { folderId: 'nope' }), 'an unknown id').toBe('not_found');
    expect(await codeOf('note_create', { folderId: make('own').nodeId }), 'a leaf of the own folder is no folder').toBe('invalid_input');
    expect(rig.notes.list({ folderId: null }, user).length, 'only the note of the user was made').toBe(before + 1);
    const made = await value<{ nodeId: string }>('note_create', { body: 'x' });
    expect(rig.tree.get(made.nodeId)?.parentId, 'without a folder the note goes to the folder of the agent').toBe(rig.home);
  });

  it('refuses a listing and a search of a folder outside, of a leaf outside and of an unknown folder, also when nothing would be found', async () => {
    const leaf = foreign().nodeId;
    for (const [folderId, code] of [[rig.other, 'out_of_scope'], [leaf, 'out_of_scope'], ['nope', 'not_found']] as const) {
      for (const [id, input] of [['note_list', { folderId }], ['note_search', { folderId, query: MARK }], ['note_search', { folderId, query: '" "' }]] as const) {
        const answer = await call(id, input);
        expect(answer.ok ? 'ok' : answer.error.code, `${id} ${JSON.stringify(input)}`).toBe(code);
        expect(JSON.stringify(answer), `${id} tells nothing of the folder`).not.toContain(MARK);
      }
    }
  });
});

describe('the lists and searches of notes without a folder', () => {
  it('hold the notes of the folder and its subfolders, and no title, text, id or count of another folder', async () => {
    const mine = [make('apple pie [t](agide:task/t1)'), make('apple tart [t](agide:task/t1)', rig.sub)];
    const outside = [foreign('apple [t](agide:task/t1)'), rig.notes.create({ folderId: rig.other, title: MARK, body: 'apple' }, user)];
    const parentNote = rig.notes.create({ folderId: rig.home, title: `${MARK} parent`, body: 'apple [t](agide:task/t1)' }, user);
    const callers: [string, McpCaller, string[]][] = [
      ['the agent of the folder', agent(), [...mine.map((note) => note.id), parentNote.id]],
      ['an agent of the subfolder, which does not see its parent', agent('s2', rig.sub), [(mine[1] as { id: string }).id]],
    ];
    for (const [who, caller, expected] of callers) {
      const listed = await value<{ notes: { noteId: string }[]; next?: string }>('note_list', {}, caller);
      const found = await value<{ hits: { noteId: string }[] }>('note_search', { query: 'apple' }, caller);
      const linked = await value<{ notes: { noteId: string }[] }>('note_backlinks', { targetKind: 'task', target: 't1' }, caller);
      expect(listed.notes.map((note) => note.noteId).sort(), `${who} lists`).toEqual([...expected].sort());
      expect(found.hits.map((hit) => hit.noteId).sort(), `${who} finds`).toEqual([...expected].sort());
      expect(linked.notes.map((note) => note.noteId).sort(), `${who} sees the links`).toEqual([...expected].sort());
      const all = JSON.stringify([listed, found, linked]);
      for (const note of outside) expect(all.includes(note.id) || all.includes(note.nodeId), `${who} learns no id of the other folder`).toBe(false);
    }
    expect(JSON.stringify(await value('note_list', { limit: 1, cursor: '3' })), 'a page past the end is empty and has no cursor').toBe('{"notes":[]}');
  });

  it('tell nothing about a target outside: the links to it are those of the own notes', async () => {
    const outside = foreign('see [n](agide:node/target)');
    const mine = make(`[n](agide:note/${outside.id})`);
    const linked = await value<{ notes: { noteId: string; title: string }[] }>('note_backlinks', { targetKind: 'note', target: outside.id });
    expect(linked.notes, 'the own note only, with its own title').toEqual([{ noteId: mine.id, nodeId: mine.nodeId, title: mine.title }]);
    expect((await value<{ notes: unknown[] }>('note_backlinks', { targetKind: 'node', target: 'target' })).notes, 'a link made in the other folder').toEqual([]);
  });

  it('follow the leaf of a note: a note that is moved out is gone from them, and one that is moved in appears', async () => {
    const leaving = make('apple leaving');
    const coming = rig.notes.create({ folderId: rig.other, body: 'apple coming' }, user);
    rig.tree.move(leaving.nodeId, { parentId: rig.other });
    rig.tree.move(coming.nodeId, { parentId: rig.sub });
    expect((await value<{ hits: { noteId: string }[] }>('note_search', { query: 'apple' })).hits.map((hit) => hit.noteId), 'the search').toEqual([coming.id]);
    expect((await value<{ notes: { noteId: string }[] }>('note_list', {})).notes.map((note) => note.noteId), 'the list').toEqual([coming.id]);
  });
});

describe('the rank of a search hit', () => {
  const ranked = async (query: string) => (await value<{ hits: { noteId: string; rank: number }[] }>('note_search', { query })).hits.map(({ noteId, rank }) => [noteId, rank]);

  it('is the same whatever the notes of other folders and the notes that are off hold, so an agent cannot count the notes that have a word', async () => {
    const both = make('alpha alpha beta');
    const second = make('alpha beta beta beta');
    make('gamma');
    const before = await ranked('alpha beta');
    for (let n = 0; n < 12; n += 1) rig.notes.create({ folderId: rig.other, body: `alpha ${'filler '.repeat(n * 10)}` }, user);
    const off = make('alpha alpha');
    rig.notes.setObserve(off.id, 'off');
    expect(await ranked('alpha beta'), 'the ranks and the order of the own notes').toEqual(before);
    expect(before.map(([id]) => id), 'the note with more matches comes first').toEqual([second.id, both.id]);
  });

  it('counts a match in the title', async () => {
    const inBody = make('delta');
    const inBoth = rig.notes.create({ folderId: rig.home, title: 'delta', body: 'delta' }, user);
    expect((await ranked('delta')).map(([id]) => id), 'the note with the word in both comes first').toEqual([inBoth.id, inBody.id]);
  });
});

describe('an access request of a note after something moved', () => {
  it('gives no text to a session that moved to another folder after the user allowed the read', async () => {
    const note = make('home secret');
    rig.notes.setObserve(note.id, 'off');
    const requestId = await requestOf('note_read', { noteId: note.id });
    await rig.broker.decide(requestId, { allow: 'once' });
    const moved = moveSession('s1', rig.other);
    const answer = await result(requestId, moved);
    expect(answer, 'the note lies outside the folder the session has when it asks for the text').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(JSON.stringify(answer), 'no text').not.toContain('home secret');
    expect(await result(requestId, agent()), 'the request stays denied').toMatchObject({ state: 'denied', reason: 'scope' });
  });

  it('gives the text to a session that moved to a subfolder that holds the note', async () => {
    const note = make('sub text', rig.sub);
    rig.notes.setObserve(note.id, 'off');
    const requestId = await requestOf('note_read', { noteId: note.id });
    await rig.broker.decide(requestId, { allow: 'once' });
    expect(await result(requestId, moveSession('s1', rig.sub)), 'the note is within the new folder').toMatchObject({ state: 'allowed', result: { text: 'sub text' } });
  });

  it('refuses a read and a change that the user allows after the session moved', async () => {
    const note = make('home text');
    rig.notes.setObserve(note.id, 'off');
    const read = await requestOf('note_read', { noteId: note.id });
    const change = await requestOf('note_append', { noteId: note.id, text: 'more' });
    moveSession('s1', rig.other);
    expect(await rig.broker.decide(read, { allow: 'session' }), 'the read').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(await rig.broker.decide(change, { allow: 'session' }), 'the change').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(textOf(note.id), 'the text').toBe('home text');
    expect(rig.notes.proposals(note.id).map((proposal) => proposal.state), 'the proposal ends with its request').toEqual(['rejected']);
    expect(rig.broker.grants(), 'no session grant').toEqual([]);
  });

  it('does not open a note to agents with "always" when the note moved out of the folder of the request', async () => {
    const note = make('text');
    rig.notes.setObserve(note.id, 'off');
    const read = await requestOf('note_read', { noteId: note.id });
    const change = await requestOf('note_append', { noteId: note.id, text: 'more' });
    rig.tree.move(note.nodeId, { parentId: rig.other });
    expect(await rig.broker.decide(read, { allow: 'always' }), 'the read').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(await rig.broker.decide(change, { allow: 'always' }), 'the change').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(rig.notes.get(note.id), 'the settings of the note in the other folder').toMatchObject({ observe: 'off', agentWrites: 'review' });
  });

  it('removes nothing when the subtree of the request moved out of the folder', async () => {
    const doomed = rig.tree.createFolder({ titleSource: 'user', title: 'Doomed', parentId: rig.home }).id;
    const note = make('text', doomed);
    const requestId = await requestOf('ui_remove_node', { nodeId: doomed });
    rig.tree.move(doomed, { parentId: rig.other });
    expect(await rig.broker.decide(requestId, { allow: 'once' }), 'the removal').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(rig.notes.get(note.id)?.id, 'the note is there').toBe(note.id);
    expect(rig.notes.recoverable(), 'no recovery copy').toEqual([]);
  });

  it('refuses every action when the folder of the request is gone', async () => {
    const note = make('text');
    rig.notes.setObserve(note.id, 'off');
    const read = await requestOf('note_read', { noteId: note.id });
    const change = await requestOf('note_append', { noteId: note.id, text: 'more' });
    rig.inbox.moveSessionItems('s1', null);
    for (const [name, id] of [['the read', read], ['the change', change]] as const) expect(await rig.broker.decide(id, { allow: 'once' }), name).toMatchObject({ state: 'denied', reason: 'scope' });
    expect(textOf(note.id), 'the text').toBe('text');
  });
});

describe('what one session holds is not open to another', () => {
  it('keeps the read access, the grants, the quiet deny and the requests of a session to that session and that note', async () => {
    const note = make('first text');
    const second = make('second text');
    for (const { id } of [note, second]) rig.notes.setObserve(id, 'off');
    const requestId = await requestOf('note_read', { noteId: note.id });
    await rig.broker.decide(requestId, { allow: 'session' });
    await expect(result(requestId, agent('s2')), 'the request of another session').rejects.toMatchObject({ code: 'not_found' });
    expect(await result(requestId), 'the own request').toMatchObject({ state: 'allowed', result: { text: 'first text' } });
    expect(await value('note_read', { noteId: note.id }), 'a read under the grant').toMatchObject({ text: 'first text' });
    expect(await value('note_read', { noteId: second.id }), 'the grant is for one note').toMatchObject({ access: 'pending' });
    expect(await value('note_read', { noteId: note.id }, agent('s2')), 'the grant is for one session').toMatchObject({ access: 'pending' });
    const edit = (noteId: string) => ({ noteId, baseRevision: 1, changes: [{ oldText: 'text', newText: 'x' }] });
    expect(await codeOf('note_edit', edit(note.id)), 'an edit with the read access').toBe('ok');
    expect(await codeOf('note_edit', edit(second.id)), 'an edit of a note the session did not read').toBe('refused');
    expect(await codeOf('note_edit', edit(note.id), agent('s2')), 'an edit by a session that did not read').toBe('refused');
  });

  it('applies the proposals of the session of the request, and leaves those of another session on the same note pending', async () => {
    const note = make('base');
    const first = await requestOf('note_append', { noteId: note.id, text: 'from s1' });
    const second = await requestOf('note_append', { noteId: note.id, text: 'from s2' }, agent('s2'));
    expect(second, 'each session has its own request').not.toBe(first);
    expect((await rig.broker.detail(first)).diff?.after, 'the card of the first session').toBe('base\nfrom s1');
    await rig.broker.decide(first, { allow: 'once' });
    expect(textOf(note.id), 'the change of the first session only').toBe('base\nfrom s1');
    expect(rig.notes.proposals(note.id).map(({ sessionId, state, requestId }) => [sessionId, state, requestId]), 'the proposals').toEqual([['s1', 'accepted', first], ['s2', 'pending', second]]);
    await rig.broker.decide(second, { deny: true });
    expect(rig.notes.proposals(note.id).map((proposal) => proposal.state), 'a deny ends the proposal of its own session').toEqual(['accepted', 'rejected']);
  });

  it('leaves a proposal of another session that no request names out of the card, the decision and the request', async () => {
    const note = make('base');
    const stray = await rig.notes.change(note.id, { kind: 'append', text: 'stray' }, { kind: 'agent', sessionId: 's2', folderId: rig.home }, 'propose');
    const requestId = await requestOf('note_append', { noteId: note.id, text: 'mine' });
    expect((await rig.broker.detail(requestId)).diff?.after, 'the card').toBe('base\nmine');
    await rig.broker.decide(requestId, { allow: 'once' });
    expect(textOf(note.id), 'the text').toBe('base\nmine');
    expect(rig.notes.proposals(note.id).find((proposal) => proposal.id === stray.proposalId), 'the stray proposal').toMatchObject({ state: 'pending' });
    expect(rig.notes.proposals(note.id).find((proposal) => proposal.id === stray.proposalId)?.requestId, 'its request').toBeUndefined();
  });

  it('quiets a denied removal for the session and the node of the request only', async () => {
    const [first, second] = [make('one'), make('two')];
    const requestId = await requestOf('ui_remove_node', { nodeId: first.nodeId });
    await rig.broker.decide(requestId, { deny: true });
    const again = await call('ui_remove_node', { nodeId: first.nodeId });
    expect(again, 'the same session and node').toMatchObject({ ok: false, error: { code: 'refused', message: ACCESS_QUIET_DENY_TEXT } });
    expect(await value('ui_remove_node', { nodeId: second.nodeId }), 'another node').toMatchObject({ access: 'pending' });
    expect(await value('ui_remove_node', { nodeId: first.nodeId }, agent('s2')), 'another session').toMatchObject({ access: 'pending' });
    expect(await codeOf('ui_remove_node', { nodeId: foreign().nodeId }), 'a node of another folder').toBe('out_of_scope');
  });
});

describe('the folder check of the note actions behind a broker that has none', () => {
  it('refuses a read, a change and a removal when the target moved out or the folder of the request is gone', async () => {
    const live = new InMemoryAccessBroker({ inbox: rig.inbox, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), settings: () => ({ waitSeconds: 0, requestHours: 24 }), sessionTitle: () => 'Build', isLive: () => true });
    const access = registerNoteAccess({ broker: live, notes: rig.notes, tree: rig.tree, inbox: rig.inbox, log: () => undefined });
    try {
      const signal = new AbortController().signal;
      const ways: [string, (sessionId: string, nodeId: string) => void][] = [
        ['the target moved out', (_sessionId, nodeId) => void rig.tree.move(nodeId, { parentId: rig.other })],
        ['the session has no folder', (sessionId) => void rig.inbox.moveSessionItems(sessionId, null)],
      ];
      for (const [way, change] of ways) {
        for (const action of ['note.read', 'note.change', 'note.remove'] as const) {
          const sessionId = `${way} ${action}`;
          rig.tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: rig.home, surfaceType: 'claude-session', surfaceId: sessionId });
          const note = make('text');
          if (action === 'note.change') await rig.notes.change(note.id, { kind: 'append', text: 'more' }, { kind: 'agent', sessionId, folderId: rig.home }, 'propose');
          const target = { kind: 'note', id: action === 'note.remove' ? note.nodeId : note.id, nodeId: note.nodeId } as const;
          const input = action === 'note.remove' ? { rootId: note.nodeId, digest: removalDigest([note]) } : { noteId: note.id };
          const asked = (await live.request(agent(sessionId), action, target, input, signal)) as { requestId: string };
          change(sessionId, note.nodeId);
          await live.decide(asked.requestId, { allow: 'once' });
          expect(await live.result({ ...agent(sessionId), folderId: rig.inbox.get(asked.requestId)?.folderId ?? '' }, asked.requestId, 0, signal), `${action} when ${way}`).toMatchObject({ state: 'denied', reason: 'scope' });
          expect(textOf(note.id), `${action} when ${way} leaves the note`).toBe('text');
        }
      }
    } finally {
      access.dispose();
      live.dispose();
    }
  });
});

const services: [string, (tree: SqliteTreeService, db: Database) => NoteService][] = [
  ['SqliteNoteService', (tree, db) => new SqliteNoteService({ db, tree, settings: () => DEFAULT_NOTES_SETTINGS, files: new InMemoryNoteFiles(), extract: extractMdastFacts })],
  ['InMemoryNoteService', (tree) => new InMemoryNoteService({ tree, settings: () => DEFAULT_NOTES_SETTINGS })],
];

describe.each(services)('the folder check of %s itself', (_name, create) => {
  let service: NoteService;
  beforeEach(() => {
    service = create(rig.tree, rig.db);
  });
  afterEach(() => service.dispose());
  const caller = (sessionId = 's1', folderId = rig.home): AgentCaller => ({ kind: 'agent', sessionId, folderId });
  const code = async (work: () => unknown): Promise<string> => {
    try {
      await work();
      return 'ok';
    } catch (error) {
      return error instanceof NoteError ? error.code : String(error);
    }
  };

  it('answers for a leaf outside as for a folder outside when an agent creates a note, and counts no refused note toward the limit', async () => {
    const leaf = service.create({ folderId: rig.other, title: MARK }, user).nodeId;
    for (let n = 0; n <= NOTE_CREATES_PER_WINDOW; n += 1) expect(await code(() => service.create({ folderId: leaf }, caller())), 'a leaf outside').toBe('out_of_scope');
    expect(await code(() => service.create({ folderId: rig.home }, caller())), 'the own folder is open').toBe('ok');
  });

  it('counts the limits of notes and changes per session', async () => {
    const note = service.create({ folderId: rig.home, body: 'x' }, user);
    for (let n = 0; n < NOTE_CREATES_PER_WINDOW; n += 1) service.create({ folderId: rig.home }, caller());
    for (let n = 0; n < NOTE_CHANGES_PER_WINDOW; n += 1) await service.change(note.id, { kind: 'append', text: 'y' }, caller(), 'apply');
    expect(await code(() => service.create({ folderId: rig.home }, caller())), 'notes of the session').toBe('limit_reached');
    expect(await code(() => service.change(note.id, { kind: 'append', text: 'y' }, caller(), 'apply')), 'changes of the session').toBe('limit_reached');
    expect(await code(() => service.create({ folderId: rig.home }, caller('s2'))), 'notes of another session').toBe('ok');
    expect(await code(() => service.change(note.id, { kind: 'append', text: 'y' }, caller('s2'), 'apply')), 'changes of another session').toBe('ok');
  });

  it('gives no read access with a read that the folder refused', async () => {
    const note = service.create({ folderId: rig.other, body: 'text' }, user);
    service.setObserve(note.id, 'off');
    expect(await code(() => service.read(note.id, {}, caller(), { viaRequest: true })), 'an allowed read of a note outside').toBe('out_of_scope');
    rig.tree.move(note.nodeId, { parentId: rig.home });
    expect(await code(() => service.change(note.id, { kind: 'edit', baseRevision: 1, changes: [{ oldText: 'text', newText: 'x' }] }, caller(), 'propose')), 'the refused read opened nothing').toBe('refused');
  });

  it('names the note in the refusal of a read and a change, and not the leaf that holds it', async () => {
    const note = service.create({ folderId: rig.other, body: 'text' }, user);
    const refusal = { code: 'out_of_scope', message: `note ${note.id} is not in your folder ${rig.home}` };
    await expect((async () => service.read(note.id, {}, caller()))(), 'a read').rejects.toMatchObject(refusal);
    await expect((async () => service.change(note.id, { kind: 'append', text: 'more' }, caller(), 'propose'))(), 'a change').rejects.toMatchObject(refusal);
  });

  it('refuses a change of a note outside, applied or proposed, and stores nothing', async () => {
    const note = service.create({ folderId: rig.other, body: 'text' }, user);
    for (const how of ['apply', 'propose'] as const) expect(await code(() => service.change(note.id, { kind: 'append', text: 'x' }, caller(), how)), how).toBe('out_of_scope');
    expect([service.get(note.id)?.revision, service.proposals(note.id)], 'the revision and the proposals').toEqual([1, []]);
  });

  it('lists, finds and links nothing for an agent whose folder is gone', async () => {
    service.create({ folderId: rig.home, body: 'apple [t](agide:task/t1)' }, user);
    const lost = caller('s1', 'gone');
    expect(await code(() => service.list({ folderId: null }, lost)), 'the list').toBe('not_found');
    expect(await code(() => service.search('apple', { folderId: null }, lost)), 'the search').toBe('not_found');
    expect(service.backlinks({ kind: 'task', target: 't1' }, lost), 'the links').toEqual([]);
  });

  it('removes neither the folder of the agent nor one above it nor one beside it, and keeps the notes', async () => {
    const note = service.create({ folderId: rig.sub, body: 'x' }, user);
    const inSub = caller('s1', rig.sub);
    for (const id of [rig.sub, rig.home, rig.other]) expect(await code(() => service.removeLeaves([id], inSub)), 'a folder the agent does not own').toBe('out_of_scope');
    expect(await code(() => service.removeLeaves([note.nodeId, rig.other], inSub)), 'one node outside refuses all').toBe('out_of_scope');
    expect(service.get(note.id)?.id, 'the note is there').toBe(note.id);
    expect(service.recoverable(), 'no copy was made').toEqual([]);
  });
});
