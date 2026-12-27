import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccessBroker } from '../../core/access/index';
import type { BrowserService } from '../../core/browser/index';
import { CommandRegistry, RemovalGuards, type Caller } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryNoticeDelivery, ScriptedDeliverySessions } from '../../core/inbox/delivery/index';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import type { AppMcpServer } from '../../core/mcp/index';
import type { NoteService } from '../../core/notes/index';
import type { ProfileService } from '../../core/profile/index';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore, type Database } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import type { ModuleHandle } from '../context';
import * as accessModule from './access';
import * as notesModule from './notes';

/**
 * The access and notes modules on one in-memory database with the session service of the tests: what a session may do with the
 * notes of its folder follows its leaf and ends with the session.
 */

let db: Database;
let tree: SqliteTreeService;
let inbox: SqliteInboxService;
let sessions: FakeSessionService;
let commands: CommandRegistry;
let removal: RemovalGuards;
let access: ModuleHandle<AccessBroker>;
let notes: ModuleHandle<NoteService>;
let observed: { readonly origin: string; readonly folderId: string; readonly outcome: string }[];
let home: string;
let other: string;

beforeEach(() => {
  db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree);
  sessions = new FakeSessionService();
  commands = new CommandRegistry();
  removal = new RemovalGuards();
  observed = [];
  const ctx = { events: createAppEventBus(), commands, db, dataDir: '/nonexistent' };
  const profile = { settings: () => ({ access: { waitSeconds: 0 } }) } as unknown as ProfileService;
  const browser = { observation: { record: (entry: (typeof observed)[number]) => void observed.push(entry) } } as unknown as BrowserService;
  access = accessModule.init(ctx, { inbox, sessions, profile, delivery: new InMemoryNoticeDelivery(new ScriptedDeliverySessions()), tree });
  notes = notesModule.init(ctx, { tree, profile, inbox, access: access.service, mcp: {} as AppMcpServer, browser, sessions, removal });
  home = tree.createFolder({ titleSource: 'user', title: 'Home' }).id;
  other = tree.createFolder({ titleSource: 'user', title: 'Other' }).id;
});
afterEach(async () => {
  await notes.dispose?.();
  await access.dispose?.();
  db.close();
});

const agent = (sessionId: string, folderId = home): Caller => ({ kind: 'mcp', sessionId, folderId });
const call = async (id: string, input: unknown, caller: Caller): Promise<{ code: string; value: unknown }> => {
  const result = await commands.invoke(id, input, caller);
  return result.ok ? { code: 'ok', value: result.value } : { code: result.error.code, value: result.error.message };
};
const offNote = (folderId = home) => {
  const note = notes.service.create({ folderId, body: 'secret text' }, { kind: 'ui' });
  return notes.service.setObserve(note.id, 'off');
};
const allowedRead = async (noteId: string, caller: Caller): Promise<string> => {
  const { value } = await call('note_read', { noteId }, caller);
  const { requestId } = value as { requestId: string };
  await access.service.decide(requestId, { allow: 'once' });
  return requestId;
};
const edit = (noteId: string) => ({ noteId, baseRevision: 1, changes: [{ oldText: 'secret', newText: 'x' }] });

describe('the notes of a session whose leaf moves or that ends', () => {
  it('gives an allowed read to the session in its folder, and not after it moved to another folder', async () => {
    const session = await sessions.create({ folderId: home, cwd: '/nonexistent' });
    const [first, second] = [offNote(), offNote()];
    const firstRead = await allowedRead(first.id, agent(session.id));
    const secondRead = await allowedRead(second.id, agent(session.id));
    expect((await call('access_request_result', { requestId: firstRead }, agent(session.id))).value, 'in the folder').toMatchObject({ state: 'allowed', result: { text: 'secret text' } });
    const moved = await call('access_request_result', { requestId: secondRead }, agent(session.id, other));
    expect(moved.value, 'in another folder').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(JSON.stringify(moved.value), 'no text').not.toContain('secret text');
  });

  it('denies an "always" for a note that left the folder while the request was open, and leaves the note closed to agents', async () => {
    const session = await sessions.create({ folderId: home, cwd: '/nonexistent' });
    const note = offNote();
    const { value } = await call('note_read', { noteId: note.id }, agent(session.id));
    tree.move(note.nodeId, { parentId: other });
    const { requestId } = value as { requestId: string };
    expect(await access.service.decide(requestId, { allow: 'always' }), 'the decision').toMatchObject({ state: 'denied', reason: 'scope' });
    expect(notes.service.get(note.id)?.observe, 'the switch of the note').toBe('off');
  });

  for (const end of ['exit', 'close'] as const) {
    it(`ends the read access of a session at its ${end}, and keeps that of another session`, async () => {
      const one = await sessions.create({ folderId: home, cwd: '/nonexistent' });
      const two = await sessions.create({ folderId: home, cwd: '/nonexistent' });
      const note = offNote();
      for (const session of [one, two]) {
        tree.createLeaf({ titleSource: 'user', title: 'Session', parentId: home, surfaceType: 'claude-session', surfaceId: session.id });
        const requestId = await allowedRead(note.id, agent(session.id));
        await call('access_request_result', { requestId }, agent(session.id));
      }
      if (end === 'exit') sessions.exit(one.id);
      else await sessions.close(one.id);
      expect((await call('note_edit', edit(note.id), agent(one.id))).code, 'the ended session needs a read again').toBe('refused');
      expect((await call('note_edit', edit(note.id), agent(two.id))).code, 'the other session holds its read access').toBe('ok');
    });
  }

  it('writes each allowed read to the observation log with the folder the note was read for', async () => {
    const session = await sessions.create({ folderId: home, cwd: '/nonexistent' });
    const requestId = await allowedRead(offNote().id, agent(session.id));
    await call('access_request_result', { requestId }, agent(session.id));
    expect(observed.map(({ origin, folderId, outcome }) => [origin, folderId, outcome]), 'the request, then the read').toEqual([['app:notes', home, 'requested'], ['app:notes', home, 'allowed']]);
  });

  it('asks the user about an agent removal through the guard, and takes the guard back when the module closes', async () => {
    const note = offNote();
    const caller = { kind: 'mcp', sessionId: 's1', folderId: home } as const;
    expect(await removal.run([note.nodeId], caller, new AbortController().signal), 'the guard asks').toMatchObject({ access: 'pending' });
    await notes.dispose?.();
    expect(await removal.run([note.nodeId], caller, new AbortController().signal), 'no guard is left').toBe('proceed');
  });
});
