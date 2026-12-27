import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NodeId, TreeService } from '../tree/types';
import type { NotesSettings } from './settings';
import {
  NOTE_AGENT_WRITES_OFF_TEXT,
  NOTE_CHANGES_PER_WINDOW,
  NOTE_CREATES_PER_WINDOW,
  NOTE_EDIT_NEEDS_READ_TEXT,
  NOTE_PENDING_PER_SESSION,
  NOTE_RATE_WINDOW_MS,
  NoteError,
  SNIPPET_END,
  SNIPPET_START,
  type AgentCaller,
  type CreateNoteInput,
  type Note,
  type NoteCaller,
  type NoteChange,
  type NoteEvent,
  type NoteService,
  type TextChange,
} from './types';

/** What the contract needs of the files a note can live in: a temporary directory for the Node implementation, memory otherwise. */
export interface NoteFileHarness {
  /** A path where a file note may live; each name is a different file. */
  path(name: string): string;
  /** The path of a file in a place a file note may not use (the app's own data or credentials, 0044 section 4.9); the file exists where the implementation reads real files. */
  refusedPath(): string;
  /** Another program writes the file. */
  externalWrite(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  read(path: string): Promise<string | undefined>;
}

export interface NoteHarness {
  readonly service: NoteService;
  readonly tree: TreeService;
  /** The settings the service reads; the tests change them. */
  readonly settings: { -readonly [K in keyof NotesSettings]: NotesSettings[K] };
  readonly files: NoteFileHarness;
  /** The folder of the agent caller, a folder below it, and a top-level folder outside it. */
  readonly folderId: NodeId;
  readonly subFolderId: NodeId;
  readonly otherFolderId: NodeId;
}

const START = new Date('2026-11-28T10:00:00.000Z');
const MINUTE = 60_000;
const DAY = 86_400_000;

const append = (text: string): NoteChange => ({ kind: 'append', text });
const edit = (baseRevision: number, ...changes: [string, string][]): NoteChange => ({
  kind: 'edit',
  baseRevision,
  changes: changes.map(([oldText, newText]): TextChange => ({ oldText, newText })),
});

/**
 * Behaviour every `NoteService` shows (0044 sections 4.2 to 4.7 and 4.10). `create` returns a service over its own tree.
 * The tests run on fake timers: the service reads the time from `Date`. The rules of the tool handlers above the service
 * (the access requests of `note.read`, `note.change` and `note.remove`, and the choice between `apply` and `propose`)
 * are the handlers' own tests; here the service answers `access_needed` where a handler would raise a request.
 */
export function describeNoteServiceContract(name: string, create: () => NoteHarness | Promise<NoteHarness>): void {
  describe(`${name} (NoteService contract)`, () => {
    let h: NoteHarness;
    let events: NoteEvent[];
    const agent = (sessionId = 's1', folderId?: NodeId): AgentCaller => {
      if (!h.tree.list().some((node) => node.kind === 'leaf' && node.surfaceId === sessionId))
        h.tree.createLeaf({ titleSource: 'user', title: 'Caller', parentId: folderId ?? h.folderId, surfaceType: 'claude-session', surfaceId: sessionId });
      return { kind: 'agent', sessionId, folderId: folderId ?? h.folderId };
    };
    const ui: NoteCaller = { kind: 'ui' };

    beforeEach(async () => {
      vi.useFakeTimers({ now: START });
      h = await create();
      events = [];
      h.service.subscribe((event) => events.push(event));
    });
    afterEach(() => {
      h.service.dispose();
      vi.useRealTimers();
    });

    const make = (body = '', options: { folder?: NodeId; title?: string; format?: 'markdown' | 'text' } = {}): Note =>
      h.service.create({ folderId: options.folder ?? h.folderId, body, ...(options.title === undefined ? {} : { title: options.title }), ...(options.format === undefined ? {} : { format: options.format }) }, ui);
    const textOf = (note: Note): string => h.service.read(note.id, { maxChars: 1_000_000 }, ui).text;
    const codeOf = async (work: () => unknown): Promise<string | undefined> => {
      try {
        await work();
        return undefined;
      } catch (error) {
        return error instanceof NoteError ? error.code : `not a NoteError: ${String(error)}`;
      }
    };
    const messageOf = async (work: () => unknown): Promise<string> => {
      try {
        await work();
        return '';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const propose = (note: Note, change: NoteChange, session = 's1') => h.service.change(note.id, change, agent(session), 'propose');
    const apply = (note: Note, change: NoteChange, session = 's1') => h.service.change(note.id, change, agent(session), 'apply');
    const proposalId = async (note: Note, change: NoteChange, session = 's1'): Promise<string> => {
      const result = await propose(note, change, session);
      if (result.status !== 'proposed') throw new Error('expected a proposal');
      return result.proposalId;
    };
    const save = async (note: Note, text: string): Promise<Note> => {
      const result = await h.service.save(note.id, text, h.service.get(note.id)?.revision ?? 0);
      if (result.status !== 'saved') throw new Error('expected a save');
      return result.note;
    };

    it('rejects a proposal independently of the current text revision', async () => {
      const note = make('base');
      const proposal = await h.service.change(note.id, append('one'), agent(), 'propose');
      await h.service.save(note.id, 'saved', 1);
      await h.service.decide([proposal.proposalId], 'reject', 1);
      expect(h.service.proposals(note.id)[0]?.state).toBe('rejected');
    });

    it('emits observation changes only for a different value', () => {
      const note = make('base');
      const events: NoteEvent[] = [];
      h.service.subscribe((event) => events.push(event));
      h.service.setObserve(note.id, note.observe);
      expect(events.filter((event) => event.type === 'note.observe_changed')).toHaveLength(0);
      h.service.setObserve(note.id, note.observe === 'off' ? 'on-demand' : 'off');
      expect(events.filter((event) => event.type === 'note.observe_changed')).toHaveLength(1);
    });

    describe('creating a note', () => {
      it('creates an inline note and its leaf in the folder, titled by the title, the first heading or "Untitled note"', () => {
        const titled = make('# Plan\n\nbody', { title: 'Given' });
        const headed = make('# Plan\n\nbody');
        const plain = make('no heading');
        expect(titled.title, 'a given title wins over the heading').toBe('Given');
        expect(headed.title, 'the first heading').toBe('Plan');
        expect(plain.title, 'neither').toBe('Untitled note');
        const leaf = h.tree.get(headed.nodeId);
        expect(leaf, 'the leaf is in the folder, of surface type note, and carries the note id').toMatchObject({ kind: 'leaf', parentId: h.folderId, surfaceType: 'note', surfaceId: headed.id, title: 'Plan' });
        expect(headed, 'the first revision of an inline user note').toMatchObject({ storage: 'inline', format: 'markdown', revision: 1, chars: 12, pendingProposals: 0, createdBy: { kind: 'user' }, suggestFile: 'pending' });
        expect(h.service.get(headed.id)?.id, 'the note can be read back').toBe(headed.id);
        expect(h.service.get('nope'), 'an unknown id').toBeUndefined();
      });

      it('takes no title from a heading in a plain-text note, and takes the defaults of observation and agent writes from the settings', () => {
        expect(make('# Not a title', { format: 'text' }).title, 'text notes have no headings').toBe('Untitled note');
        expect(make().observe, 'the default observation').toBe('on-demand');
        expect(make().agentWrites, 'the default agent writes').toBe('review');
        h.settings.defaultObserve = 'off';
        h.settings.defaultAgentWrites = 'none';
        expect(make(), 'a note created after the settings changed').toMatchObject({ observe: 'off', agentWrites: 'none' });
      });

      it('puts the leaf at the given position among its siblings', () => {
        make('first');
        make('second');
        const third = h.service.create({ folderId: h.folderId, body: 'third', index: 0 }, ui);
        expect(h.tree.children(h.folderId)[0]?.id, 'the new leaf is first').toBe(third.nodeId);
      });

      it('lets an agent create a note in its folder or below it, marks the creator, and refuses other folders and non-folders', () => {
        const note = h.service.create({ folderId: h.subFolderId, body: 'x' }, agent());
        expect(note.createdBy, 'created by the agent session').toEqual({ kind: 'agent', sessionId: 's1' });
        expect(h.tree.get(note.nodeId)?.parentId, 'in the subfolder').toBe(h.subFolderId);
        expect(() => h.service.create({ folderId: h.otherFolderId }, agent()), 'a folder outside').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
        expect(() => h.service.create({ folderId: 'nope' }, agent()), 'an unknown folder').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(() => h.service.create({ folderId: note.nodeId }, ui), 'a leaf is no folder').toThrow(expect.objectContaining({ code: 'invalid_input' }));
        expect(() => h.service.create({ folderId: h.folderId }, { kind: 'ui' }), 'the user may create anywhere').not.toThrow();
        expect(h.service.create({ folderId: h.otherFolderId }, ui).title, 'the user creates outside the agent folder').toBe('Untitled note');
      });

      it('limits the body: an agent\'s to 20000 characters, the user\'s to a million', () => {
        expect(() => h.service.create({ folderId: h.folderId, body: 'x'.repeat(20_001) }, agent()), 'an agent body above the limit').toThrow(expect.objectContaining({ code: 'invalid_input' }));
        expect(h.service.create({ folderId: h.folderId, body: 'x'.repeat(20_000) }, agent()).chars, 'an agent body at the limit').toBe(20_000);
        expect(make('x'.repeat(30_000)).chars, 'the user\'s long body').toBe(30_000);
        expect(() => make('x'.repeat(1_000_001)), 'a body above a million').toThrow(expect.objectContaining({ code: 'invalid_input' }));
      });

      it('limits the notes an agent session creates in ten minutes, per session, and frees the limit when the window has passed', async () => {
        for (let n = 0; n < NOTE_CREATES_PER_WINDOW; n += 1) h.service.create({ folderId: h.folderId }, agent());
        expect(() => h.service.create({ folderId: h.folderId }, agent()), 'one note over the limit').toThrow(expect.objectContaining({ code: 'limit_reached' }));
        expect(() => h.service.create({ folderId: h.folderId }, agent('s2')), 'another session').not.toThrow();
        expect(() => make(), 'the user is not limited').not.toThrow();
        await vi.advanceTimersByTimeAsync(NOTE_RATE_WINDOW_MS + 1);
        expect(() => h.service.create({ folderId: h.folderId }, agent()), 'after the window').not.toThrow();
      });
    });

    describe('reading a note', () => {
      it('returns ranges with the total and whether the text was cut', () => {
        const note = make('0123456789');
        expect(h.service.read(note.id, { offset: 2, maxChars: 3 }, ui), 'a middle range').toMatchObject({ text: '234', offset: 2, totalChars: 10, truncated: true });
        expect(h.service.read(note.id, { offset: 7, maxChars: 10 }, ui), 'the end').toMatchObject({ text: '789', truncated: false });
        expect(h.service.read(note.id, { offset: 50 }, ui), 'an offset past the end').toMatchObject({ text: '', totalChars: 10, truncated: false });
        expect(h.service.read(note.id, {}, ui).note.id, 'the note comes with its text').toBe(note.id);
      });

      it('cuts a long text at 20000 characters by default, and an agent\'s range at 40000 whatever it asks', () => {
        const note = make('y'.repeat(50_000));
        expect(h.service.read(note.id, {}, ui), 'the default range').toMatchObject({ truncated: true, totalChars: 50_000 });
        expect(h.service.read(note.id, {}, ui).text.length, 'default length').toBe(20_000);
        expect(h.service.read(note.id, { maxChars: 100_000 }, agent()).text.length, 'an agent asking for more').toBe(40_000);
        expect(h.service.read(note.id, { maxChars: 100_000 }, ui).text.length, 'the user may read it all').toBe(50_000);
      });

      it('keeps agents to their folder and to notes that are open to them', () => {
        const mine = make('secret', { folder: h.subFolderId });
        const theirs = make('other', { folder: h.otherFolderId });
        expect(h.service.read(mine.id, {}, agent()).text, 'a note below the agent folder').toBe('secret');
        expect(() => h.service.read(theirs.id, {}, agent()), 'a note of another folder').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
        expect(() => h.service.read('nope', {}, agent()), 'an unknown note').toThrow(expect.objectContaining({ code: 'not_found' }));
        h.service.setObserve(mine.id, 'off');
        expect(() => h.service.read(mine.id, {}, agent()), 'a note whose observation is off').toThrow(expect.objectContaining({ code: 'access_needed' }));
        expect(h.service.read(mine.id, {}, ui).text, 'the user reads it').toBe('secret');
        expect(h.service.read(mine.id, {}, agent(), { viaRequest: true }).text, 'a read the user allowed').toBe('secret');
        expect(() => h.service.read(mine.id, {}, agent('s2')), 'another session has no access from it').toThrow(expect.objectContaining({ code: 'access_needed' }));
      });
    });

    describe('saving', () => {
      it('stores the text with a new revision and refuses a save from a stale revision with the current note', async () => {
        const note = make('one');
        const saved = await h.service.save(note.id, 'two', 1);
        expect(saved, 'a saved note').toMatchObject({ status: 'saved', note: { revision: 2, chars: 3 } });
        expect(textOf(note), 'the text is stored').toBe('two');
        const stale = await h.service.save(note.id, 'three', 1);
        expect(stale, 'a save from revision 1').toMatchObject({ status: 'conflict', current: { revision: 2 } });
        expect(textOf(note), 'the stale save changed nothing').toBe('two');
        expect(events.filter((event) => event.type === 'note.changed'), 'one change event, by the user').toEqual([{ type: 'note.changed', noteId: note.id, revision: 2, by: 'user' }]);
      });

      it('does not make a revision of a save that changes nothing, and refuses text above a million characters', async () => {
        const note = make('same');
        expect(await h.service.save(note.id, 'same', 1), 'the same text').toMatchObject({ status: 'saved', note: { revision: 1 } });
        expect(await codeOf(() => h.service.save(note.id, 'x'.repeat(1_000_001), 1)), 'text above the limit').toBe('invalid_input');
        expect(await codeOf(() => h.service.save('nope', 'x', 1)), 'an unknown note').toBe('not_found');
      });

      it('takes the title from the first heading when it changes, renames the leaf, and keeps a title the user gave the leaf while the heading stays', async () => {
        const note = make('# First\n\ntext');
        await save(note, '# Second\n\ntext');
        expect(h.service.get(note.id)?.title, 'the heading changed').toBe('Second');
        expect(h.tree.get(note.nodeId)?.title, 'the leaf follows').toBe('Second');
        h.tree.rename(note.nodeId, 'My own name', 'user');
        expect(h.service.get(note.id)?.title, 'a rename of the leaf is the note\'s title').toBe('My own name');
        await save(note, '# Second\n\nmore text');
        expect(h.service.get(note.id)?.title, 'the heading did not change, so the name stays').toBe('My own name');
        await save(note, 'no heading any more');
        expect(h.service.get(note.id)?.title, 'a text without a heading keeps the title').toBe('My own name');
      });

      it('follows a rename of the leaf made by an agent, cut to 200 characters', () => {
        const note = make('x');
        h.tree.rename(note.nodeId, 'y'.repeat(300), 'user');
        expect(h.service.get(note.id)?.title.length, 'a long leaf title').toBe(200);
        h.tree.rename(note.nodeId, `y${'🚀'.repeat(200)}`, 'user');
        expect(h.service.get(note.id)?.title, 'a long leaf title that has a character across the limit').toBe(`y${'🚀'.repeat(99)}`);
        expect(events.at(-1), 'a meta event').toEqual({ type: 'note.meta_changed', noteId: note.id });
      });

      it('suggests a file once, when the text passes the size of the setting, and not again after the user said "Not now"', async () => {
        h.settings.suggestFileAtChars = 100;
        const note = make('short');
        expect(note.suggestFile, 'a short note').toBe('pending');
        const long = await save(note, 'x'.repeat(100));
        expect(long.suggestFile, 'at the size').toBe('shown');
        expect(h.service.dismissSuggestion(note.id).suggestFile, 'dismissed').toBe('dismissed');
        expect((await save(note, 'x'.repeat(150))).suggestFile, 'a later save does not suggest again').toBe('dismissed');
        expect(make('z'.repeat(120)).suggestFile, 'a note that starts long is suggested at once').toBe('shown');
      });

      it('changes the format and keeps the text', () => {
        const note = make('# Heading');
        expect(h.service.setFormat(note.id, 'text'), 'plain text now').toMatchObject({ format: 'text', chars: 9 });
        expect(h.service.links(note.id), 'a text note has no links').toEqual([]);
      });
    });

    describe('revisions', () => {
      it('keeps the first text, and the user\'s typing at most once in ten minutes', async () => {
        const note = make('v1');
        await save(note, 'v2');
        await vi.advanceTimersByTimeAsync(5 * MINUTE);
        await save(note, 'v3');
        expect(h.service.revisions(note.id).map((revision) => revision.revision), 'only the first text and no typing revision yet').toEqual([1]);
        await vi.advanceTimersByTimeAsync(6 * MINUTE);
        await save(note, 'v4');
        expect(h.service.revisions(note.id).map((revision) => revision.revision), 'a typing revision after ten minutes, newest first').toEqual([4, 1]);
        expect(h.service.revisionText(note.id, 4), 'its text').toBe('v4');
        expect(h.service.revisionText(note.id, 1), 'the first text').toBe('v1');
        expect(() => h.service.revisionText(note.id, 3), 'a revision that was not kept').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(h.service.revisions(note.id)[0], 'the author and time of a revision').toMatchObject({ author: { kind: 'user' }, createdAt: expect.any(String) });
      });

      it('removes revisions older than the setting at pruning, except the latest of each note', async () => {
        h.settings.revisionDays = 90;
        const note = make('v1');
        await vi.advanceTimersByTimeAsync(11 * MINUTE);
        await save(note, 'v2');
        await vi.advanceTimersByTimeAsync(80 * DAY);
        expect(h.service.prune().revisions, 'nothing is old enough').toBe(0);
        await vi.advanceTimersByTimeAsync(15 * DAY);
        expect(h.service.prune().revisions, 'the first revision is past 90 days').toBe(1);
        expect(h.service.revisions(note.id).map((revision) => revision.revision), 'the latest revision stays').toEqual([2]);
        expect(h.service.prune().revisions, 'the latest of a note is never pruned').toBe(0);
      });
    });

    describe('agent changes', () => {
      it.each(['apply', 'review', 'none'] as const)('marks explicit acceptance separately from the author in %s mode', async mode => {
        const note = make('text');
        const proposal = await propose(note, append('more'));
        h.service.setAgentWrites(note.id, mode);
        await h.service.decide([proposal.proposalId], 'accept', note.revision);
        expect(events.filter(event => event.type === 'note.changed'), 'explicit user acceptance has its own marker').toEqual([{ type: 'note.changed', noteId: note.id, revision: 2, by: 'agent', acceptedBy: 'user' }]);
        expect(h.service.revisions(note.id)[0]?.author, 'acceptance keeps the proposing agent as author').toEqual({ kind: 'agent', sessionId: 's1' });
      });

      it('applies an append at once under apply, with a newline between, as a revision by the agent and a proposal that is accepted', async () => {
        const note = make('first line');
        h.service.setAgentWrites(note.id, 'apply');
        const result = await apply(note, append('second line'));
        expect(result, 'applied as revision 2').toMatchObject({ status: 'applied', revision: 2, rebased: false });
        expect(textOf(note), 'the text').toBe('first line\nsecond line');
        expect(h.service.proposals(note.id), 'the change is a proposal row too').toMatchObject([{ state: 'accepted', appliedRevision: 2, sessionId: 's1', change: { kind: 'append' } }]);
        expect(h.service.proposals(note.id)[0]?.requestId, 'it applied at once, so no request carried it').toBeUndefined();
        expect(h.service.revisions(note.id)[0], 'the revision names the agent').toMatchObject({ revision: 2, author: { kind: 'agent', sessionId: 's1' } });
        expect(events, 'a change event by the agent').toContainEqual({ type: 'note.changed', noteId: note.id, revision: 2, by: 'agent' });
      });

      it('stores a proposal under propose and changes nothing until the user decides', async () => {
        const note = make('text');
        const result = await propose(note, append('more'));
        expect(result.status, 'proposed').toBe('proposed');
        expect(textOf(note), 'the text is unchanged').toBe('text');
        expect(h.service.get(note.id), 'a pending proposal is counted').toMatchObject({ revision: 1, pendingProposals: 1 });
        expect(h.service.proposals(note.id), 'the proposal is pending').toMatchObject([{ state: 'pending', baseRevision: 1, sessionId: 's1' }]);
      });

      it('refuses a change to a note whose agent changes are off, and stores nothing', async () => {
        const note = make('text');
        h.service.setAgentWrites(note.id, 'none');
        expect(await messageOf(() => apply(note, append('x'))), 'the refusal says why').toBe(NOTE_AGENT_WRITES_OFF_TEXT);
        expect(await codeOf(() => propose(note, append('x'))), 'a proposal is refused too').toBe('refused');
        expect(h.service.proposals(note.id), 'nothing was stored').toEqual([]);
      });

      it('keeps agents to their folder', async () => {
        const note = make('text', { folder: h.otherFolderId });
        expect(await codeOf(() => propose(note, append('x'))), 'a note of another folder').toBe('out_of_scope');
        expect(await codeOf(() => h.service.change('nope', append('x'), agent(), 'propose')), 'an unknown note').toBe('not_found');
      });

      it('refuses appended text that is empty or above 20000 characters', async () => {
        const note = make('text');
        expect(await codeOf(() => propose(note, append(''))), 'empty').toBe('invalid_input');
        expect(await codeOf(() => propose(note, append('x'.repeat(20_001)))), 'above the limit').toBe('invalid_input');
        expect((await propose(note, append('x'.repeat(20_000)))).status, 'at the limit').toBe('proposed');
      });

      it('limits pending proposals per note and session, and counts other sessions apart', async () => {
        const note = make('text');
        for (let n = 0; n < NOTE_PENDING_PER_SESSION; n += 1) await propose(note, append(`a${String(n)}`));
        expect(await codeOf(() => propose(note, append('over'))), 'one over the limit').toBe('limit_reached');
        expect((await propose(note, append('other'), 's2')).status, 'another session').toBe('proposed');
        const second = make('text 2');
        expect((await propose(second, append('x'))).status, 'another note').toBe('proposed');
      });

      it('limits appends and edits together in ten minutes per session', async () => {
        const note = make('text');
        h.service.setAgentWrites(note.id, 'apply');
        for (let n = 0; n < NOTE_CHANGES_PER_WINDOW; n += 1) await apply(note, append(`line ${String(n)}`));
        expect(await codeOf(() => apply(note, append('over'))), 'one over the limit').toBe('limit_reached');
        expect((await apply(note, append('other session'), 's2')).status, 'another session').toBe('applied');
        await vi.advanceTimersByTimeAsync(NOTE_RATE_WINDOW_MS + 1);
        expect((await apply(note, append('later'))).status, 'after the window').toBe('applied');
      });

      it('counts only changes that were accepted: refused ones leave the limit free', async () => {
        const note = make('text');
        h.service.setAgentWrites(note.id, 'apply');
        for (let n = 0; n < NOTE_CHANGES_PER_WINDOW + 5; n += 1) expect(await codeOf(() => apply(note, edit(1, ['absent', 'x']))), 'an edit that does not fit').toBe('invalid_input');
        expect((await apply(note, append('fine'))).status, 'a change after many refused ones').toBe('applied');
      });

      it('keeps what the user typed since the last typing revision before an agent change applies', async () => {
        const note = make('v1');
        h.service.setAgentWrites(note.id, 'apply');
        await vi.advanceTimersByTimeAsync(MINUTE);
        await save(note, 'v1 typed by the user');
        expect(h.service.revisions(note.id).map((revision) => revision.revision), 'the typing is not a revision yet').toEqual([1]);
        await apply(note, append('agent line'));
        expect(h.service.revisions(note.id).map((revision) => revision.revision), 'the typed text and the agent change are both kept').toEqual([3, 2, 1]);
        expect(h.service.revisionText(note.id, 2), 'the user\'s text can be brought back').toBe('v1 typed by the user');
        expect(h.service.revisions(note.id).find((revision) => revision.revision === 2)?.author, 'its author is the user').toEqual({ kind: 'user' });
      });

      it('keeps the text an agent read, so an edit made on that revision still has its base after the user typed more', async () => {
        const note = make('one two');
        h.service.setAgentWrites(note.id, 'apply');
        await vi.advanceTimersByTimeAsync(MINUTE);
        await save(note, 'one two three');
        const read = h.service.read(note.id, {}, agent());
        expect(read.note.revision, 'the agent read revision 2').toBe(2);
        await vi.advanceTimersByTimeAsync(MINUTE);
        await save(note, 'intro one two three');
        expect(await apply(note, edit(2, ['two', '2'])), 'the base revision was kept when the agent read it').toMatchObject({ status: 'applied', rebased: true });
        expect(textOf(note), 'the edit landed on the newer text').toBe('intro one 2 three');
      });

      it('also keeps the replaced text when an accepted proposal applies', async () => {
        const note = make('v1');
        const id = await proposalId(note, append('p'));
        await vi.advanceTimersByTimeAsync(MINUTE);
        await save(note, 'v1 typed');
        await h.service.decide([id], 'accept', 2);
        expect(h.service.revisionText(note.id, 2), 'the text that the proposal replaced').toBe('v1 typed');
      });
    });

    describe('edits', () => {
      it('applies an edit to the text of its base revision, with the rebased mark off', async () => {
        const note = make('alpha beta gamma');
        h.service.setAgentWrites(note.id, 'apply');
        expect(await apply(note, edit(1, ['beta', 'BETA'], ['gamma', 'GAMMA'])), 'applied').toMatchObject({ status: 'applied', revision: 2, rebased: false });
        expect(textOf(note), 'both replacements').toBe('alpha BETA GAMMA');
      });

      it('refuses an edit whose oldText is missing, occurs twice or overlaps another change, naming the change', async () => {
        const note = make('one two two three');
        expect(await messageOf(() => propose(note, edit(1, ['one', '1'], ['absent', 'x']))), 'a missing text names change 1').toContain('changes[1]');
        expect(await messageOf(() => propose(note, edit(1, ['two', '2']))), 'a text that occurs twice').toContain('more than once');
        expect(await messageOf(() => propose(note, edit(1, ['one two', 'x'], ['two two', 'y']))), 'overlapping ranges').toContain('overlaps');
        for (const change of [edit(1, ['absent', 'x']), edit(1, ['two', '2']), edit(1, ['one two', 'x'], ['two two', 'y'])]) expect(await codeOf(() => propose(note, change)), 'the code').toBe('invalid_input');
        expect(h.service.proposals(note.id), 'no proposal was stored').toEqual([]);
      });

      it('refuses an edit without changes, with more than 20, with a base revision that does not exist, or of text above the limit', async () => {
        const note = make('text');
        expect(await codeOf(() => propose(note, { kind: 'edit', baseRevision: 1, changes: [] })), 'no change').toBe('invalid_input');
        const many = Array.from({ length: 21 }, (): TextChange => ({ oldText: 't', newText: 'T' }));
        expect(await codeOf(() => propose(note, { kind: 'edit', baseRevision: 1, changes: many })), 'too many').toBe('invalid_input');
        expect(await codeOf(() => propose(note, edit(2, ['text', 'x']))), 'a revision the note has not reached').toBe('invalid_input');
        expect(await codeOf(() => propose(note, edit(0, ['text', 'x']))), 'revision zero').toBe('invalid_input');
        expect(await codeOf(() => propose(note, edit(1, ['text', 'y'.repeat(20_001)]))), 'text above the limit').toBe('invalid_input');
      });

      it('applies an edit made on an older revision to the newer text when each oldText is still unique, and says it was rebased', async () => {
        const note = make('intro\nthe plan is alpha');
        h.service.setAgentWrites(note.id, 'apply');
        await save(note, 'intro changed\nthe plan is alpha');
        await apply(note, append('tail'));
        expect(await apply(note, edit(1, ['alpha', 'beta'])), 'rebased onto revision 3').toMatchObject({ status: 'applied', revision: 4, rebased: true });
        expect(textOf(note), 'the user\'s and the agent\'s changes stay').toBe('intro changed\nthe plan is beta\ntail');
      });

      it('refuses an edit on an older revision when the text it replaces is gone or no longer unique, with the current revision', async () => {
        const note = make('the plan is alpha');
        h.service.setAgentWrites(note.id, 'apply');
        await save(note, 'the plan is gamma');
        const gone = await messageOf(() => apply(note, edit(1, ['alpha', 'beta'])));
        expect(gone, 'the text was changed by the user').toContain('current revision is 2');
        expect(await codeOf(() => apply(note, edit(1, ['alpha', 'beta']))), 'refused').toBe('refused');
        await save(note, 'plan plan');
        expect(await codeOf(() => apply(note, edit(1, ['the plan is alpha', 'x']))), 'still gone').toBe('refused');
        expect(textOf(note), 'nothing was applied').toBe('plan plan');
      });

      it('refuses an edit whose base revision is no longer kept', async () => {
        const note = make('v1');
        h.service.setAgentWrites(note.id, 'apply');
        await vi.advanceTimersByTimeAsync(11 * MINUTE);
        await save(note, 'v2');
        await vi.advanceTimersByTimeAsync(100 * DAY);
        h.service.prune();
        await apply(note, append('later'));
        expect(await messageOf(() => apply(note, edit(1, ['v1', 'x']))), 'the pruned base').toContain('no longer kept');
        expect(await codeOf(() => apply(note, edit(1, ['v1', 'x']))), 'refused with the current revision').toBe('refused');
      });
    });

    describe('edits on a note that is not open to agents', () => {
      it('refuses an edit before it looks at the text, so the answers hold no facts about the note', async () => {
        const note = make('secret text');
        h.service.setObserve(note.id, 'off');
        const fits = await messageOf(() => propose(note, edit(1, ['secret', 'x'])));
        const absent = await messageOf(() => propose(note, edit(1, ['absent', 'x'])));
        const badBase = await messageOf(() => propose(note, edit(9, ['absent', 'x'])));
        expect(fits, 'the same sentence for an edit that fits').toBe(NOTE_EDIT_NEEDS_READ_TEXT);
        expect(absent, 'and for one that does not').toBe(NOTE_EDIT_NEEDS_READ_TEXT);
        expect(badBase, 'and for a revision that does not exist').toBe(NOTE_EDIT_NEEDS_READ_TEXT);
        expect(await codeOf(() => propose(note, edit(1, ['secret', 'x']))), 'the code').toBe('refused');
      });

      it('lets an append through, since it reads nothing', async () => {
        const note = make('secret');
        h.service.setObserve(note.id, 'off');
        expect((await propose(note, append('more'))).status, 'an append to an off note').toBe('proposed');
      });

      it('allows the edit after a read the user allowed, for that session only and until it ends', async () => {
        const note = make('secret text');
        h.service.setObserve(note.id, 'off');
        h.service.read(note.id, {}, agent(), { viaRequest: true });
        expect((await propose(note, edit(1, ['secret', 'x']))).status, 'after the allowed read').toBe('proposed');
        expect(await codeOf(() => propose(note, edit(1, ['secret', 'x']), 's2')), 'another session').toBe('refused');
        h.service.endSession('s1');
        expect(await codeOf(() => propose(note, edit(1, ['secret', 'x']))), 'after the session ended').toBe('refused');
      });

      it('allows the edit of a session that holds a read grant with no read before it, for that call only, and still gives a session without the grant the refusal', async () => {
        const note = make('secret text');
        h.service.setObserve(note.id, 'off');
        const granted = await h.service.change(note.id, edit(1, ['secret', 'x']), agent(), 'propose', { readGranted: true });
        expect(granted.status, 'the grant stands for the read').toBe('proposed');
        expect(await codeOf(() => h.service.change(note.id, edit(1, ['secret', 'y']), agent(), 'propose')), 'the next call without the option').toBe('refused');
        expect(await codeOf(() => h.service.change(note.id, edit(1, ['secret', 'y']), agent(), 'propose', { readGranted: false })), 'an option that says no').toBe('refused');
        expect(h.service.revisions(note.id).map((revision) => revision.revision), 'the base revision of the edit is kept').toContain(1);
      });

      it('allows an edit when the note is open to agents, with no read before it', async () => {
        const note = make('open text');
        expect((await propose(note, edit(1, ['open', 'x']))).status, 'an on-demand note').toBe('proposed');
      });
    });

    describe('deciding on proposals', () => {
      it('accepts proposals in order, each a revision by its session, and ends them accepted with their revisions', async () => {
        const note = make('base');
        const first = await proposalId(note, append('one'));
        const second = await proposalId(note, append('two'));
        h.service.attachRequest([first, second], 'item-1');
        const decided = await h.service.decide([first, second], 'accept', 1);
        expect(decided, 'the note moved two revisions').toMatchObject({ revision: 3, pendingProposals: 0 });
        expect(textOf(note), 'both appended in order').toBe('base\none\ntwo');
        expect(h.service.proposals(note.id), 'accepted with their revisions and the request that carried them').toMatchObject([
          { id: first, state: 'accepted', appliedRevision: 2, requestId: 'item-1' },
          { id: second, state: 'accepted', appliedRevision: 3, requestId: 'item-1' },
        ]);
        expect(h.service.revisions(note.id).map((revision) => [revision.revision, revision.author.kind]), 'the first text and one revision per proposal').toEqual([[3, 'agent'], [2, 'agent'], [1, 'user']]);
        expect(events.filter((event) => event.type === 'note.proposal_changed').map((event) => event.type === 'note.proposal_changed' ? event.state : ''), 'two decisions announced').toEqual(['pending', 'pending', 'accepted', 'accepted']);
      });

      it('refuses a decision from a revision the note has left, and changes nothing', async () => {
        const note = make('base');
        const id = await proposalId(note, append('one'));
        await save(note, 'base changed');
        expect(await codeOf(() => h.service.decide([id], 'accept', 1)), 'the diff was shown against revision 1').toBe('conflict');
        expect(h.service.proposals(note.id)[0]?.state, 'the proposal stays pending').toBe('pending');
        expect(textOf(note), 'the text is unchanged').toBe('base changed');
      });

      it('applies an append to a newer revision, always', async () => {
        const note = make('base');
        const id = await proposalId(note, append('tail'));
        await save(note, 'rewritten completely');
        await h.service.decide([id], 'accept', 2);
        expect(textOf(note), 'the append went after the new end').toBe('rewritten completely\ntail');
      });

      it('applies an edit to a newer revision when each oldText is still unique, and ends it stale when not, leaving other proposals alone', async () => {
        const note = make('one two three');
        const keep = await proposalId(note, edit(1, ['one', '1']));
        const lost = await proposalId(note, edit(1, ['two', '2']));
        const moved = await proposalId(note, edit(1, ['three', '3']));
        await save(note, 'one TWO three');
        await h.service.decide([keep, lost, moved], 'accept', 2);
        expect(textOf(note), 'the edit of the changed text did not apply; the others did, in order').toBe('1 TWO 3');
        expect(h.service.proposals(note.id).map((proposal) => [proposal.id === keep ? 'keep' : proposal.id === lost ? 'lost' : 'moved', proposal.state]), 'one stale, two accepted').toEqual([
          ['keep', 'accepted'],
          ['lost', 'stale'],
          ['moved', 'accepted'],
        ]);
        expect(h.service.get(note.id)?.pendingProposals, 'none pending').toBe(0);
      });

      it('ends a proposal stale when an earlier proposal of the same decision took its text', async () => {
        const note = make('shared text here');
        const first = await proposalId(note, edit(1, ['shared', 'A']));
        const second = await proposalId(note, edit(1, ['shared', 'B']));
        await h.service.decide([first, second], 'accept', 1);
        expect(textOf(note), 'the first won').toBe('A text here');
        expect(h.service.proposals(note.id).map((proposal) => proposal.state), 'the second is stale').toEqual(['accepted', 'stale']);
      });

      it('rejects proposals without changing the text or writing a revision', async () => {
        const note = make('base');
        const id = await proposalId(note, append('no'));
        const decided = await h.service.decide([id], 'reject', 1);
        expect(decided, 'the note is as it was').toMatchObject({ revision: 1, pendingProposals: 0 });
        expect(h.service.proposals(note.id), 'rejected with a decision time').toMatchObject([{ state: 'rejected', decidedAt: expect.any(String) }]);
        expect(h.service.revisions(note.id).length, 'no revision was written').toBe(1);
      });

      it('refuses unknown, decided, repeated, empty and mixed proposals', async () => {
        const a = make('a');
        const b = make('b');
        const pa = await proposalId(a, append('x'));
        const pb = await proposalId(b, append('y'));
        expect(await codeOf(() => h.service.decide(['nope'], 'accept', 1)), 'an unknown proposal').toBe('not_found');
        expect(await codeOf(() => h.service.decide([], 'accept', 1)), 'no proposal').toBe('invalid_input');
        expect(await codeOf(() => h.service.decide([pa, pb], 'accept', 1)), 'proposals of two notes').toBe('invalid_input');
        expect(await codeOf(() => h.service.decide([pa, pa], 'accept', 1)), 'a proposal named twice').toBe('invalid_input');
        await h.service.decide([pa], 'reject', 1);
        expect(await codeOf(() => h.service.decide([pa], 'accept', 1)), 'a proposal that is decided').toBe('invalid_input');
      });

      it('shows the card the current text and the text with the pending proposals applied in order, and says which no longer apply', async () => {
        const note = make('one two three');
        const first = await proposalId(note, edit(1, ['one', '1']));
        const second = await proposalId(note, edit(1, ['two', '2']));
        await save(note, 'one TWO three');
        const preview = h.service.preview([first, second]);
        expect(preview, 'before, after and the revision to decide against').toMatchObject({ revision: 2, before: 'one TWO three', after: '1 TWO three' });
        expect(preview.proposals, 'the first applies rebased, the second does not apply').toEqual([
          { proposalId: first, result: { ok: true, text: '1 TWO three', rebased: true } },
          { proposalId: second, result: { ok: false, reason: 'not_found', change: 0 } },
        ]);
        expect(() => h.service.preview(['nope']), 'an unknown proposal').toThrow(expect.objectContaining({ code: 'not_found' }));
      });
    });

    describe('previewing several proposals', () => {
      it('gives the text that accepting them together gives, rebased onto a newer revision, and leaves out the one that no longer applies', async () => {
        const note = make('one two three four');
        const first = await proposalId(note, edit(1, ['one', '1']));
        const second = await proposalId(note, edit(1, ['three', '3']));
        const third = await proposalId(note, append('tail'));
        const lost = await proposalId(note, edit(1, ['four', '4']));
        await save(note, 'one two three FOUR');
        const ids = [first, second, third, lost];
        const preview = h.service.preview(ids);
        expect(preview.proposals.map((entry) => entry.result.ok), 'the last one no longer applies').toEqual([true, true, true, false]);
        await h.service.decide(ids, 'accept', preview.revision);
        expect(textOf(note), 'the preview shows the text the decision produces').toBe(preview.after);
        expect(preview.after, 'with the first three applied in order').toBe('1 two 3 FOUR\ntail');
        expect(h.service.proposals(note.id).map((proposal) => proposal.state), 'and the lost one ended stale').toEqual(['accepted', 'accepted', 'accepted', 'stale']);
      });

      it('shows a preview of one proposal as the text with only that proposal applied', async () => {
        const note = make('a b');
        const first = await proposalId(note, edit(1, ['a', 'A']));
        await proposalId(note, edit(1, ['b', 'B']));
        expect(h.service.preview([first]).after, 'the second proposal is not in it').toBe('A b');
      });
    });

    describe('removing notes at an agent\'s request', () => {
      const folderWithNotes = (): { folder: NodeId; leaf: Note; second: Note } => {
        const folder = h.tree.createFolder({ titleSource: 'user', title: 'Removed', parentId: h.folderId }).id;
        const leaf = h.service.create({ folderId: folder, body: '# Plan\nlast words' }, agent());
        const second = make('', { folder });
        return { folder, leaf, second };
      };

      it('lists the notes under the nodes and nothing else', () => {
        const { folder, leaf, second } = folderWithNotes();
        make('elsewhere');
        expect(h.service.notesUnder([folder]).map((note) => note.id).sort(), 'the two notes of the folder').toEqual([leaf.id, second.id].sort());
        expect(h.service.notesUnder([leaf.nodeId]).map((note) => note.id), 'a note leaf alone').toEqual([leaf.id]);
        expect(h.service.notesUnder([]), 'no nodes').toEqual([]);
      });

      it('removes the subtree with its notes, keeps a recovery copy of each inline note, and ends open proposals withdrawn', async () => {
        const { folder, leaf } = folderWithNotes();
        const pending = await proposalId(leaf, append('x'));
        h.service.attachRequest([pending], 'item-9');
        const removed = h.service.removeLeaves([folder], agent(), { requestId: 'req-1' });
        expect(removed.length, 'every node of the subtree: the folder and two leaves').toBe(3);
        expect(removed, 'the folder and the note leaf are among them').toEqual(expect.arrayContaining([folder, leaf.nodeId]));
        expect(h.tree.get(folder), 'the folder is gone').toBeUndefined();
        expect(h.service.get(leaf.id), 'the note is gone with its history').toBeUndefined();
        expect(events, 'the open proposal ended withdrawn').toContainEqual({ type: 'note.proposal_changed', noteId: leaf.id, proposalId: pending, state: 'withdrawn' });
        expect(events, 'the note\'s removal is announced').toContainEqual({ type: 'note.removed', noteId: leaf.id, nodeId: leaf.nodeId });
        const copies = h.service.recoverable({ requestId: 'req-1' });
        expect(copies.length, 'a copy of each inline note').toBe(2);
        expect(copies.find((copy) => copy.noteId === leaf.id), 'what the card lists').toMatchObject({ title: 'Plan', format: 'markdown', chars: 17, createdBy: 'agent', folderId: folder, removedBySessionId: 's1', requestId: 'req-1' });
        expect(copies[0]?.expiresAt, 'kept for the days of the setting').toBe(new Date(START.getTime() + 30 * DAY).toISOString());
      });

      it('takes the ids of the whole subtree as the removal guard gets them, in either order, keeps one copy per note and lists each removed node once', () => {
        for (const reversed of [false, true]) {
          const { folder, leaf, second } = folderWithNotes();
          const subtree = h.tree.list().filter((node) => h.tree.isWithin(node.id, folder)).map((node) => node.id);
          const removed = h.service.removeLeaves(reversed ? [...subtree].reverse() : subtree, agent(), { requestId: `req-${String(reversed)}` });
          expect([...removed].sort(), `every node of the subtree, each once${reversed ? ' (children first)' : ' (the root first)'}`).toEqual([...subtree].sort());
          expect(h.tree.get(folder), 'the folder is gone').toBeUndefined();
          expect(h.service.recoverable({ requestId: `req-${String(reversed)}` }).map((copy) => copy.noteId).sort(), 'one copy of each note').toEqual([leaf.id, second.id].sort());
        }
      });

      it('refuses nodes outside the agent folder, its own folder and unknown nodes, and removes nothing', () => {
        const { folder } = folderWithNotes();
        const outside = make('outside', { folder: h.otherFolderId });
        expect(() => h.service.removeLeaves([folder, outside.nodeId], agent()), 'one node outside').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
        expect(() => h.service.removeLeaves([h.folderId], agent()), 'the agent\'s own folder').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
        expect(() => h.service.removeLeaves(['nope'], agent()), 'an unknown node').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(h.tree.get(folder)?.id, 'the folder stays').toBe(folder);
        expect(h.service.get(outside.id)?.id, 'the outside note stays').toBe(outside.id);
        expect(h.service.recoverable(), 'no copy was kept').toEqual([]);
      });

      it('keeps no copy when the user removes a note through the tree, and the note is gone', () => {
        const note = make('mine');
        h.tree.remove(note.nodeId);
        expect(h.service.get(note.id), 'the note went with its leaf').toBeUndefined();
        expect(h.service.recoverable(), 'the user\'s own removal keeps today\'s behaviour').toEqual([]);
      });

      it('restores a copy as a new note by the user in the folder it was removed from, says so, and uses the copy up', () => {
        const { folder, leaf } = folderWithNotes();
        h.service.removeLeaves([leaf.nodeId], agent());
        const [copy] = h.service.recoverable();
        const { note: restored, folderId, placement } = h.service.restore(copy?.id ?? '');
        expect(restored, 'a new note with the old title and text').toMatchObject({ title: 'Plan', format: 'markdown', revision: 1, createdBy: { kind: 'user' }, observe: 'on-demand' });
        expect(restored.id, 'a new id').not.toBe(leaf.id);
        expect(textOf(restored), 'the last text').toBe('# Plan\nlast words');
        expect(h.tree.get(restored.nodeId)?.parentId, 'in the folder it was removed from').toBe(folder);
        expect([folderId, placement], 'the answer says where the note went').toEqual([folder, 'stored']);
        expect(h.service.recoverable(), 'the copy is used up').toEqual([]);
        expect(() => h.service.restore(copy?.id ?? ''), 'a second restore').toThrow(expect.objectContaining({ code: 'not_found' }));
      });

      it('gives a new note the default agent settings, also when its input carries others', () => {
        const input = { folderId: h.folderId, body: '# Plan', observe: 'off', agentWrites: 'none' } as CreateNoteInput;
        const byUser = h.service.create(input, ui);
        const byAgent = h.service.create(input, agent());
        expect([byUser.observe, byUser.agentWrites], 'a note of the user').toEqual(['on-demand', 'review']);
        expect([byAgent.observe, byAgent.agentWrites], 'a note of an agent').toEqual(['on-demand', 'review']);
      });

      it('restores a note with the agent settings it had, not the defaults', () => {
        const { leaf, second } = folderWithNotes();
        h.service.setObserve(leaf.id, 'off');
        h.service.setAgentWrites(second.id, 'none');
        h.service.removeLeaves([leaf.nodeId, second.nodeId], agent());
        const back = h.service.recoverable().map((copy) => h.service.restore(copy.id).note);
        const off = back.find((note) => note.title === 'Plan');
        const closed = back.find((note) => note.title !== 'Plan');
        expect([off?.observe, off?.agentWrites], 'a note off to agents is still off').toEqual(['off', 'review']);
        expect([closed?.observe, closed?.agentWrites], 'a note closed to agent writes is still closed').toEqual(['on-demand', 'none']);
        expect(() => h.service.read(off?.id ?? '', {}, agent()), 'an agent cannot read the restored note without a card').toThrow(expect.objectContaining({ code: 'access_needed' }));
      });

      it('restores into the nearest ancestor folder that still exists when the stored folder is gone', () => {
        const { folder, leaf } = folderWithNotes();
        h.service.removeLeaves([leaf.nodeId], agent());
        h.tree.remove(folder);
        const [copy] = h.service.recoverable();
        const { note, folderId, placement } = h.service.restore(copy?.id ?? '');
        expect(h.tree.get(note.nodeId)?.parentId, 'in the folder above the one that is gone').toBe(h.folderId);
        expect([folderId, placement], 'the answer names that folder').toEqual([h.folderId, 'ancestor']);
      });

      it('restores to the top of the tree when no folder of the stored chain is left', () => {
        const { leaf } = folderWithNotes();
        h.service.removeLeaves([leaf.nodeId], agent());
        h.tree.remove(h.folderId);
        const [copy] = h.service.recoverable();
        const { note, folderId, placement } = h.service.restore(copy?.id ?? '');
        expect(h.tree.get(note.nodeId)?.parentId, 'at the top of the tree').toBeNull();
        expect([folderId, placement], 'the answer says so').toEqual([null, 'top']);
        expect(textOf(note), 'the text is back').toBe('# Plan\nlast words');
      });

      it('restores the notes of a removed folder after the request removed the folder with them, each into the nearest folder that is left', () => {
        const outer = h.tree.createFolder({ titleSource: 'user', title: 'Outer', parentId: h.folderId }).id;
        const inner = h.tree.createFolder({ titleSource: 'user', title: 'Inner', parentId: outer }).id;
        make('# Deep\ndeep text', { folder: inner });
        make('# Shallow\nshallow text', { folder: outer });
        h.service.removeLeaves([outer], agent(), { requestId: 'req-1' });
        expect(h.tree.get(outer), 'the folder of the request is gone, with the folder below it').toBeUndefined();
        const copies = h.service.recoverable({ requestId: 'req-1' });
        expect(copies.length, 'a copy of each note').toBe(2);
        const restored = copies.map((copy) => ({ title: copy.title, ...h.service.restore(copy.id) }));
        for (const entry of restored) {
          expect(entry.placement, `${entry.title} cannot go back to its folder`).toBe('ancestor');
          expect(entry.folderId, `${entry.title} goes to the folder above the removed one`).toBe(h.folderId);
          expect(h.tree.get(entry.note.nodeId)?.parentId, `${entry.title} is a leaf there`).toBe(h.folderId);
        }
        expect(restored.map((entry) => textOf(entry.note)).sort(), 'the texts are back').toEqual(['# Deep\ndeep text', '# Shallow\nshallow text']);
        expect(h.service.recoverable(), 'the copies are used up').toEqual([]);
        const next = h.tree.createFolder({ titleSource: 'user', title: 'Middle', parentId: h.folderId }).id;
        const lower = h.tree.createFolder({ titleSource: 'user', title: 'Lower', parentId: next }).id;
        const kept = make('# Kept\nkept text', { folder: lower });
        h.service.removeLeaves([lower], agent());
        const [copy] = h.service.recoverable();
        const back = h.service.restore(copy?.id ?? '');
        expect([back.folderId, back.placement, kept.title], 'the nearest ancestor that exists is the folder directly above').toEqual([next, 'ancestor', 'Kept']);
      });

      it('forgets a copy after the days of the setting: it is no longer listed or restorable, and pruning counts it', async () => {
        const { leaf } = folderWithNotes();
        h.service.removeLeaves([leaf.nodeId], agent());
        await vi.advanceTimersByTimeAsync(29 * DAY);
        expect(h.service.recoverable().length, 'still there on day 29').toBe(1);
        await vi.advanceTimersByTimeAsync(2 * DAY);
        expect(h.service.recoverable(), 'gone after 30 days').toEqual([]);
        expect(() => h.service.restore('any'), 'not restorable').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(h.service.prune().copies, 'pruning removes it').toBe(1);
        expect(h.service.prune().copies, 'once').toBe(0);
      });

      it('follows the setting for the days a copy is kept', () => {
        h.settings.recoveryDays = 3;
        const { leaf } = folderWithNotes();
        h.service.removeLeaves([leaf.nodeId], agent());
        expect(h.service.recoverable()[0]?.expiresAt, 'three days').toBe(new Date(START.getTime() + 3 * DAY).toISOString());
      });

      it('keeps no copy of a file note, whose file stays on disk', async () => {
        const note = make('file text');
        const path = h.files.path('stays.md');
        await h.service.saveToFile(note.id, path, false);
        h.service.removeLeaves([note.nodeId], agent());
        expect(h.service.recoverable(), 'nothing to recover').toEqual([]);
        expect(await h.files.read(path), 'the file stays').toBe('file text');
      });
    });

    describe('file-backed notes', () => {
      const fileNote = async (text = 'on disk', name = 'note.md'): Promise<{ note: Note; path: string }> => {
        const note = make(text);
        const path = h.files.path(name);
        return { note: await h.service.saveToFile(note.id, path, false), path };
      };

      it('moves a note into a file: the text is written, the note keeps its id, revisions and links, and the file fields are set', async () => {
        const note = make('see [t](agide:task/t1)');
        await save(note, 'see [t](agide:task/t1) edited');
        const path = h.files.path('moved.md');
        const filed = await h.service.saveToFile(note.id, path, false);
        expect(await h.files.read(path), 'the file holds the text').toBe('see [t](agide:task/t1) edited');
        expect(filed, 'the same note, now a file note').toMatchObject({ id: note.id, storage: 'file', revision: 2, file: { state: 'ok', size: 29, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
        expect(filed.file?.path, 'the real path of the file').toEqual(expect.stringContaining('moved.md'));
        expect(h.service.links(note.id).map((link) => link.target), 'the links stay').toEqual(['t1']);
        expect(h.service.revisionText(note.id, 2), 'the text that went to the file is kept as a revision').toBe('see [t](agide:task/t1) edited');
        expect(textOf(filed), 'the note reads as before').toBe('see [t](agide:task/t1) edited');
      });

      it('refuses an existing target unless the user confirmed the overwrite, and a note that is a file note already', async () => {
        const first = await fileNote('first', 'a.md');
        const other = make('second');
        expect(await codeOf(() => h.service.saveToFile(other.id, first.path, false)), 'an existing file without the overwrite').toBe('conflict');
        expect((await h.service.saveToFile(other.id, first.path, true)).storage, 'with the overwrite').toBe('file');
        expect(await h.files.read(first.path), 'the file was replaced').toBe('second');
        expect(await codeOf(() => h.service.saveToFile(first.note.id, h.files.path('b.md'), false)), 'a file note again').toBe('invalid_input');
      });

      it('writes the file when the user saves a file note, and answers a conflict when another program changed the file first', async () => {
        const { note, path } = await fileNote('v1');
        const saved = await h.service.save(note.id, 'v2', 1);
        expect(saved.status, 'saved').toBe('saved');
        expect(await h.files.read(path), 'the file has the new text').toBe('v2');
        await h.files.externalWrite(path, 'by another program');
        const conflict = await h.service.save(note.id, 'v3', 2);
        expect(conflict, 'the file changed since the last read').toMatchObject({ status: 'conflict', current: { file: { state: 'changed' } } });
        expect(await h.files.read(path), 'the other program\'s text is on disk').toBe('by another program');
      });

      it('takes a changed file as a revision by the disk and announces it, and does nothing when the text is the same', async () => {
        const { note, path } = await fileNote('v1');
        expect((await h.service.checkFile(note.id)).revision, 'nothing changed').toBe(1);
        await h.files.externalWrite(path, 'edited elsewhere');
        const taken = await h.service.checkFile(note.id);
        expect(taken, 'the new text and revision').toMatchObject({ revision: 2, file: { state: 'ok' } });
        expect(textOf(note), 'the text').toBe('edited elsewhere');
        expect(h.service.revisions(note.id)[0], 'by the disk').toMatchObject({ revision: 2, author: { kind: 'disk' } });
        expect(events, 'announced').toContainEqual({ type: 'note.changed', noteId: note.id, revision: 2, by: 'disk' });
        await h.files.externalWrite(path, 'edited elsewhere');
        expect((await h.service.checkFile(note.id)).revision, 'the same text again').toBe(2);
      });

      it('sets the state missing when the file is gone, refuses to read it, and sets it back when the file returns', async () => {
        const { note, path } = await fileNote('keep');
        await h.files.remove(path);
        expect((await h.service.checkFile(note.id)).file?.state, 'the file is gone').toBe('missing');
        expect(events, 'announced').toContainEqual({ type: 'note.file_state', noteId: note.id, state: 'missing' });
        expect(() => h.service.read(note.id, {}, agent()), 'an agent cannot read it').toThrow(expect.objectContaining({ code: 'failed' }));
        expect(await codeOf(() => h.service.reloadFromDisk(note.id)), 'a reload of a missing file').toBe('failed');
        await h.files.externalWrite(path, 'keep');
        expect((await h.service.checkFile(note.id)).file?.state, 'the file is back').toBe('ok');
      });

      it('reloads the file on request and makes the note inline again without touching the file', async () => {
        const { note, path } = await fileNote('v1');
        await h.files.externalWrite(path, 'v2 from disk');
        expect(await h.service.reloadFromDisk(note.id), 'the disk text is taken').toMatchObject({ revision: 2 });
        expect(textOf(note), 'the text').toBe('v2 from disk');
        const inline = await h.service.makeInline(note.id);
        expect(inline, 'inline again, without file fields').toMatchObject({ storage: 'inline', revision: 2 });
        expect(inline.file, 'no file').toBeUndefined();
        expect(await h.files.read(path), 'the file stays unchanged').toBe('v2 from disk');
        expect(await codeOf(() => h.service.makeInline(note.id)), 'an inline note').toBe('invalid_input');
        expect(await codeOf(() => h.service.reloadFromDisk(note.id)), 'no file to reload').toBe('invalid_input');
        expect(await codeOf(() => h.service.checkFile(note.id)), 'no file to check').toBe('invalid_input');
        await h.files.externalWrite(path, 'ignored now');
        expect(textOf(note), 'the file is no longer followed').toBe('v2 from disk');
      });

      it('writes the file when an agent change applies, and ends the change when the file changed', async () => {
        const { note, path } = await fileNote('line one');
        h.service.setAgentWrites(note.id, 'apply');
        await apply(note, append('line two'));
        expect(await h.files.read(path), 'the agent change went to the file').toBe('line one\nline two');
        await h.files.externalWrite(path, 'someone else');
        expect(await codeOf(() => apply(note, append('line three'))), 'the file changed under the note').toBe('conflict');
        expect(await h.files.read(path), 'the other program\'s text stays').toBe('someone else');
        expect(h.service.get(note.id)?.file?.state, 'the note knows').toBe('changed');
      });

      it('follows its file to a new path: the file fields point at the new file, the state is ok, and a text that differs becomes a revision by the disk', async () => {
        const { note, path } = await fileNote('before');
        await h.files.remove(path);
        expect((await h.service.checkFile(note.id)).file?.state, 'the file is gone').toBe('missing');
        const moved = h.files.path('moved-away.md');
        await h.files.externalWrite(moved, 'before, edited after the move');
        const located = await h.service.relocate(note.id, moved);
        expect(located, 'the note follows the file and takes its text as revision 2').toMatchObject({ id: note.id, storage: 'file', revision: 2, file: { state: 'ok' } });
        expect(located.file?.path, 'the new path').toEqual(expect.stringContaining('moved-away.md'));
        expect(textOf(note), 'the text of the new file').toBe('before, edited after the move');
        expect(h.service.revisions(note.id)[0], 'taken from the disk').toMatchObject({ revision: 2, author: { kind: 'disk' } });
        expect(events, 'the state is announced ok again').toContainEqual({ type: 'note.file_state', noteId: note.id, state: 'ok' });
        expect(events, 'and the change is announced by the disk').toContainEqual({ type: 'note.changed', noteId: note.id, revision: 2, by: 'disk' });
        const saved = await h.service.save(note.id, 'saved to the new file', 2);
        expect(saved.status, 'a save now goes to the new file').toBe('saved');
        expect(await h.files.read(moved), 'the new file has the text').toBe('saved to the new file');
        expect(await h.files.read(path), 'the old path stays missing').toBeUndefined();
      });

      it('makes no revision when the new file holds the same text, and lets a file note move to another existing file', async () => {
        const { note } = await fileNote('same text', 'one.md');
        const copy = h.files.path('copy.md');
        await h.files.externalWrite(copy, 'same text');
        const located = await h.service.relocate(note.id, copy);
        expect(located.revision, 'the same text makes no revision').toBe(1);
        expect(located.file?.path, 'but the path moved').toEqual(expect.stringContaining('copy.md'));
        expect(events.filter((event) => event.type === 'note.meta_changed').length, 'the path change is announced').toBeGreaterThan(0);
      });

      it('refuses a file in a place file notes may not use, a file that is missing and an inline note, and changes nothing', async () => {
        const { note, path } = await fileNote('keep');
        const refused = h.files.refusedPath();
        expect(await codeOf(() => h.service.relocate(note.id, refused)), 'a refused place').toBe('refused');
        expect(await codeOf(() => h.service.relocate(note.id, h.files.path('never-written.md'))), 'a missing file').toBe('failed');
        expect(await codeOf(() => h.service.relocate(make('inline').id, path)), 'an inline note').toBe('invalid_input');
        expect(await codeOf(() => h.service.relocate('nope', path)), 'an unknown note').toBe('not_found');
        expect(h.service.get(note.id)?.file?.path, 'the file stays where it was').toEqual(expect.stringContaining('note.md'));
        expect(textOf(note), 'with its text').toBe('keep');
      });

      it('does not suggest a file for a file note, and finds its text in a search', async () => {
        h.settings.suggestFileAtChars = 10;
        const { note } = await fileNote('x'.repeat(5));
        await save(note, `${'x'.repeat(50)} keyword`);
        expect(h.service.get(note.id)?.suggestFile, 'a file note needs no suggestion').toBe('pending');
        expect(h.service.search('keyword', { folderId: null }, ui).map((hit) => hit.noteId), 'the cached text of a file note is searchable').toEqual([note.id]);
      });
    });

    describe('search', () => {
      it('finds notes with every word, as prefixes with a star, without diacritics and in any case', () => {
        const a = make('# Release plan\nThe Jääkarud ride bikes');
        make('# Other\nnothing here');
        expect(h.service.search('release bikes', { folderId: null }, ui).map((hit) => hit.noteId), 'two words from title and body').toEqual([a.id]);
        expect(h.service.search('rele*', { folderId: null }, ui).map((hit) => hit.noteId), 'a prefix').toEqual([a.id]);
        expect(h.service.search('JAAKARUD', { folderId: null }, ui).map((hit) => hit.noteId), 'upper case without diacritics').toEqual([a.id]);
        expect(h.service.search('release absent', { folderId: null }, ui), 'a word that is missing').toEqual([]);
        expect(h.service.search('   ', { folderId: null }, ui), 'empty text').toEqual([]);
      });

      it('answers any text without an error, and returns snippets with the match marked by delimiters and no markup of its own', () => {
        const note = make('Gardens <script>alert(1)</script> note');
        for (const text of ['"', 'a"b', 'cats OR dogs', 'title:x', '-y', 'NEAR(', '*']) expect(() => h.service.search(text, { folderId: null }, ui), JSON.stringify(text)).not.toThrow();
        const [hit] = h.service.search('gardens', { folderId: null }, ui);
        expect(hit?.snippet, 'the match is between the delimiters, in the case of the text').toContain(`${SNIPPET_START}Gardens${SNIPPET_END}`);
        expect(hit?.snippet, 'the text stays text').toContain('<script>');
        expect(hit, 'the hit names the note and its leaf').toMatchObject({ noteId: note.id, nodeId: note.nodeId, title: 'Untitled note' });
      });

      it('limits the hits to 20 by default and 50 at most, best first', () => {
        for (let n = 0; n < 60; n += 1) make(`common ${'word '.repeat(n % 5)}`);
        expect(h.service.search('common', { folderId: null }, ui).length, 'the default').toBe(20);
        expect(h.service.search('common', { folderId: null, limit: 100 }, ui).length, 'the most').toBe(50);
        expect(h.service.search('common', { folderId: null, limit: 3 }, ui).length, 'a smaller limit').toBe(3);
        const ranks = h.service.search('common', { folderId: null, limit: 50 }, ui).map((hit) => hit.rank);
        expect(ranks, 'sorted by rank, the lowest first').toEqual([...ranks].sort((a, b) => a - b));
      });

      it('keeps agents to their folder and below, leaves out notes that are off, and shows the user everything', () => {
        const open = make('findme open', { folder: h.subFolderId });
        const off = make('findme secret', { folder: h.subFolderId });
        h.service.setObserve(off.id, 'off');
        const outside = make('findme outside', { folder: h.otherFolderId });
        expect(h.service.search('findme', { folderId: null }, agent()).map((hit) => hit.noteId), 'an agent without a folder searches its own').toEqual([open.id]);
        expect(h.service.search('findme', { folderId: h.subFolderId }, agent()).map((hit) => hit.noteId), 'a folder below').toEqual([open.id]);
        expect(() => h.service.search('findme', { folderId: h.otherFolderId }, agent()), 'a folder outside').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
        expect(h.service.search('findme', { folderId: null }, ui).map((hit) => hit.noteId).sort(), 'the user sees all three').toEqual([open.id, off.id, outside.id].sort());
        expect(h.service.search('findme', { folderId: h.otherFolderId }, ui).map((hit) => hit.noteId), 'the user in a folder').toEqual([outside.id]);
      });

      it('moves a note out of an agent\'s scope when its leaf moves', () => {
        const note = make('movable word', { folder: h.subFolderId });
        expect(h.service.search('movable', { folderId: null }, agent()).length, 'in scope').toBe(1);
        h.tree.move(note.nodeId, { parentId: h.otherFolderId });
        expect(h.service.search('movable', { folderId: null }, agent()), 'out of scope after the move').toEqual([]);
        expect(() => h.service.read(note.id, {}, agent()), 'and unreadable').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
      });
    });

    describe('lists and links', () => {
      it('lists the notes of a folder and below, newest change first, with off notes and without their text, and refuses folders outside for an agent', async () => {
        const old = make('old');
        await vi.advanceTimersByTimeAsync(MINUTE);
        const fresh = make('fresh', { folder: h.subFolderId });
        await vi.advanceTimersByTimeAsync(MINUTE);
        const off = make('off', { folder: h.subFolderId });
        h.service.setObserve(off.id, 'off');
        make('outside', { folder: h.otherFolderId });
        expect(h.service.list({ folderId: null }, agent()).map((note) => note.id), 'the agent\'s folder, newest first').toEqual([off.id, fresh.id, old.id]);
        expect(h.service.list({ folderId: h.subFolderId }, agent()).map((note) => note.id), 'a subfolder').toEqual([off.id, fresh.id]);
        expect(() => h.service.list({ folderId: h.otherFolderId }, agent()), 'outside').toThrow(expect.objectContaining({ code: 'out_of_scope' }));
        expect(h.service.list({ folderId: null }, ui).length, 'the user lists every note').toBe(4);
      });

      it('lists the links of a note with their lines and task lines, and the notes that mention a target within the caller\'s scope', async () => {
        const mine = make('# Tasks\n- [ ] [Do it](agide:task/t1)\nsee https://example.test/a', { folder: h.subFolderId });
        const theirs = make('[t](agide:task/t1)', { folder: h.otherFolderId });
        expect(h.service.links(mine.id), 'links in document order').toEqual([
          { targetKind: 'task', target: 't1', line: 2, taskLine: true },
          { targetKind: 'url', target: 'https://example.test/a', line: 3, taskLine: false },
        ]);
        expect(h.service.backlinks({ kind: 'task', target: 't1' }, ui).map((note) => note.id).sort(), 'the user sees both').toEqual([mine.id, theirs.id].sort());
        expect(h.service.backlinks({ kind: 'task', target: 't1' }, agent()).map((note) => note.id), 'an agent sees its folder').toEqual([mine.id]);
        expect(h.service.backlinks({ kind: 'url', target: 'https://example.test/a' }, ui).map((note) => note.id), 'a URL').toEqual([mine.id]);
        expect(h.service.backlinks({ kind: 'note', target: 't1' }, ui), 'the kind counts').toEqual([]);
        await save(mine, 'no links now');
        expect(h.service.backlinks({ kind: 'task', target: 't1' }, agent()), 'links follow the text').toEqual([]);
      });

      it('leaves notes that are off out of an agent\'s backlinks, since a link would tell it about their text, and still shows them to the user', () => {
        const open = make('[t](agide:task/t1)', { folder: h.subFolderId });
        const off = make('[t](agide:task/t1) secret', { folder: h.subFolderId });
        h.service.setObserve(off.id, 'off');
        expect(h.service.backlinks({ kind: 'task', target: 't1' }, agent()).map((note) => note.id), 'an agent sees the open note only').toEqual([open.id]);
        expect(h.service.backlinks({ kind: 'task', target: 't1' }, ui).map((note) => note.id).sort(), 'the user sees both').toEqual([open.id, off.id].sort());
      });
    });

    describe('sessions and leaves', () => {
      it('forgets the read access and the rate counters of a session that ended', async () => {
        const note = make('x');
        h.service.setObserve(note.id, 'off');
        h.service.read(note.id, {}, agent(), { viaRequest: true });
        for (let n = 0; n < NOTE_CREATES_PER_WINDOW; n += 1) h.service.create({ folderId: h.folderId }, agent());
        h.service.endSession('s1');
        expect(() => h.service.read(note.id, {}, agent()), 'the allowed read is forgotten').toThrow(expect.objectContaining({ code: 'access_needed' }));
        expect(() => h.service.create({ folderId: h.folderId }, agent()), 'the counter starts again').not.toThrow();
      });

      it('removes a note with its leaf and ends its open proposals withdrawn', async () => {
        const note = make('x');
        const id = await proposalId(note, append('y'));
        h.tree.remove(note.nodeId);
        expect(h.service.get(note.id), 'the note is gone').toBeUndefined();
        expect(() => h.service.proposals(note.id), 'its proposals are gone').toThrow(expect.objectContaining({ code: 'not_found' }));
        expect(events, 'the proposal ended withdrawn').toContainEqual({ type: 'note.proposal_changed', noteId: note.id, proposalId: id, state: 'withdrawn' });
        expect(events.at(-1), 'the removal is announced').toEqual({ type: 'note.removed', noteId: note.id, nodeId: note.nodeId });
      });

      it('lets the user set observation and agent writes, announcing each change', () => {
        const note = make('x');
        expect(h.service.setObserve(note.id, 'off').observe, 'observation off').toBe('off');
        expect(h.service.setAgentWrites(note.id, 'apply').agentWrites, 'agent writes apply').toBe('apply');
        expect(events.filter((event) => event.type === 'note.meta_changed').length, 'two announcements').toBe(2);
        expect(() => h.service.setObserve('nope', 'off'), 'an unknown note').toThrow(expect.objectContaining({ code: 'not_found' }));
      });
    });
  });
}
