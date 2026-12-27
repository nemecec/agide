import { afterEach, expect, it, vi } from 'vitest';
import { openStore, migrate, type Database } from '../store/index';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { subtree } from '../tree/traversal';
import { SqliteNoteService } from './SqliteNoteService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { NoteFileWatcher } from './NoteFileWatcher';
import { NOTES_MODULE, notesMigrations } from './notesMigrations';
import { DEFAULT_NOTES_SETTINGS } from './settings';
import type { NoteFiles } from './types';
const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture(wrap: (f: InMemoryNoteFiles) => NoteFiles = f => f) {
  const db = openStore(':memory:'); databases.push(db);
  const tree = new SqliteTreeService(db); migrate(db, INBOX_MODULE, inboxMigrations);
  const files = new InMemoryNoteFiles();
  let at = Date.parse('2026-12-01T10:00:00.000Z');
  const service = new SqliteNoteService({ db, tree, files: wrap(files), now: () => new Date(at), settings: () => DEFAULT_NOTES_SETTINGS, extract: () => ({ headings: [], links: [] }) });
  const folderId = tree.createFolder({ title: 'Folder', titleSource: 'user' }).id;
  tree.createLeaf({ parentId: folderId, title: 'Caller', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 's' });
  const note = service.create({ folderId, title: 'Note', body: 'old' }, { kind: 'ui' });
  return { db, tree, files, service, note, folderId, later: (ms: number) => { at += ms; } };
}
const agent = (folderId: string) => ({ kind: 'agent' as const, sessionId: 's', folderId });

it('N1 a focus of the window leaves the change time and the order of file notes alone', async () => {
  const f = fixture(); await f.service.saveToFile(f.note.id, '/a.md', false);
  f.later(60_000);
  const newer = f.service.create({ folderId: f.folderId, title: 'newer', body: 'x' }, { kind: 'ui' });
  const before = f.service.get(f.note.id)!.updatedAt;
  f.later(3_600_000);
  const watcher = new NoteFileWatcher({ source: f.service, watchDirectory: () => ({ close() {} }) });
  await watcher.checkAll();
  watcher.dispose();
  expect(f.service.get(f.note.id)!.updatedAt, 'nothing changed').toBe(before);
  expect(f.service.list({ folderId: null }, { kind: 'ui' })[0]!.id, 'the newer note stays first').toBe(newer.id);
});
it.each(['missing', 'refused'] as const)('a proposal whose accept failed can be rejected when the file is %s', async reason => {
  let fail = false; let unavailable = false;
  const f = fixture(m => ({ read: p => unavailable ? Promise.resolve({ ok: false, reason }) : m.read(p), write: (p, t, o) => fail ? Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })) : m.write(p, t, o) }));
  await f.service.saveToFile(f.note.id, '/a.md', false);
  const r = await f.service.change(f.note.id, { kind: 'append', text: 'agent' }, agent(f.folderId), 'propose');
  if (r.status !== 'proposed') throw Error('p');
  fail = true;
  await expect(f.service.decide([r.proposalId], 'accept', 1)).rejects.toThrow('ENOSPC');
  unavailable = true;
  await f.service.decide([r.proposalId], 'reject', 1);
  expect(f.service.proposal(r.proposalId)?.state).toBe('rejected');
});
it.each(['check', 'relocate', 'recovery'])('a rename during %s keeps one title', async action => {
  let hold: (() => void) | undefined; let gate: Promise<void> | undefined;
  const f = fixture(m => ({ read: async p => { const r = await m.read(p); await gate; return r; }, write: (p, t, o) => m.write(p, t, o) }));
  await f.service.saveToFile(f.note.id, '/a.md', false);
  if (action === 'recovery') {
    const proposal = await f.service.change(f.note.id, { kind: 'append', text: 'agent' }, agent(f.folderId), 'propose');
    if (proposal.status !== 'proposed') throw Error('proposal');
    f.db.exec("CREATE TRIGGER fail_accept BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    await expect(f.service.decide([proposal.proposalId], 'accept', 1), 'publication precedes interrupted acceptance').rejects.toThrow('injected');
    f.db.exec('DROP TRIGGER fail_accept');
  } else f.files.external('/a.md', 'external');
  gate = new Promise(res => { hold = res; });
  const check = action !== 'relocate' ? f.service.checkFile(f.note.id) : f.service.relocate(f.note.id, '/a.md');
  await Promise.resolve(); await Promise.resolve();
  f.tree.rename(f.note.nodeId, 'Renamed by the user', 'user');
  hold!(); await check;
  expect(f.service.get(f.note.id)!.title, 'the note keeps the title of the leaf').toBe('Renamed by the user');
  expect(f.tree.get(f.note.nodeId)!.title).toBe('Renamed by the user');
});

it('removes a deep chain with a note at each level in one walk, and stores each folder once', () => {
  const f = fixture(), levels = 400;
  const folder = f.db.prepare("INSERT INTO tree_nodes (id,parent_id,kind,title,position) VALUES (?,?,'folder','old',0)");
  const leaf = f.db.prepare("INSERT INTO tree_nodes (id,parent_id,kind,title,position,surface_type,surface_id) VALUES (?,?,'leaf','old',1,'note',?)");
  const note = f.db.prepare("INSERT INTO notes (id,node_id,title,format,storage,body,observe,created_by,created_at,updated_at) VALUES (?,?,'old','text','inline','text','on-demand','user','t','t')");
  f.db.exec('BEGIN');
  for (let i = 0; i < levels; i++) {
    folder.run(`old-${i}`, i ? `old-${i - 1}` : f.folderId);
    leaf.run(`leaf-${i}`, `old-${i}`, `note-${i}`);
    note.run(`note-${i}`, `leaf-${i}`);
  }
  f.db.exec('COMMIT');
  const deepestFirst = subtree(f.tree.list(), 'old-0').map((node) => node.id).reverse();
  const get = vi.spyOn(f.tree, 'get'), list = vi.spyOn(f.tree, 'list');
  expect(f.service.removeLeaves(deepestFirst, agent(f.folderId)).length, 'every folder and leaf goes').toBe(2 * levels);
  expect(get.mock.calls.length, 'the lookups grow with the nodes, not with the depth of each').toBeLessThan(4 * levels);
  expect(list.mock.calls.length, 'the whole tree is read by the service and by the removal, not for each node').toBeLessThanOrEqual(2);
  const stored = () => f.db.prepare("SELECT (SELECT count(*) FROM note_recovery) AS copies, (SELECT count(*) FROM note_recovery_folders) AS folders, (SELECT coalesce(max(length(ancestor_ids)), 0) FROM note_recovery) AS own").get();
  expect(stored(), 'the copies share one row for each folder above them').toEqual({ copies: levels, folders: levels + 1, own: 2 });
  const [first, second] = f.service.recoverable();
  expect(f.service.restore(first!.id), 'the nearest folder that is left').toMatchObject({ folderId: f.folderId, placement: 'ancestor' });
  expect(stored(), 'the other copies keep their folders').toEqual({ copies: levels - 1, folders: levels + 1, own: 2 });
  expect(f.service.restore(second!.id), 'the next copy finds its folder too').toMatchObject({ folderId: f.folderId, placement: 'ancestor' });
  f.later(400 * 86_400_000);
  f.service.prune();
  expect(stored(), 'the folders go with the last copy').toEqual({ copies: 0, folders: 0, own: 0 });
});

it('removes a selected parent and child together when the caller names the child first', () => {
  const f = fixture();
  const parent = f.tree.createFolder({ parentId: f.folderId, title: 'Parent', titleSource: 'user' });
  f.tree.move(f.note.nodeId, { parentId: parent.id });
  const events: { rootId: string; removedIds: string[]; parentExists: boolean }[] = [];
  f.tree.subscribe(event => {
    if (event.type === 'tree.subtree_removed') events.push({
      rootId: event.rootId,
      removedIds: event.removed.map(node => node.id),
      parentExists: f.tree.get(parent.id) !== undefined,
    });
  });
  const removed = f.service.removeLeaves([f.note.nodeId, parent.id], agent(f.folderId));
  expect(events, 'listeners observe the complete selected subtree after its transaction').toEqual([
    { rootId: parent.id, removedIds: [parent.id, f.note.nodeId], parentExists: false },
  ]);
  expect(removed, 'the command result contains the parent followed by its removed child').toEqual([parent.id, f.note.nodeId]);
});

it('keeps a selected child when removing its selected parent fails', () => {
  const f = fixture();
  const parent = f.tree.createFolder({ parentId: f.folderId, title: 'Parent', titleSource: 'user' });
  f.tree.move(f.note.nodeId, { parentId: parent.id });
  f.db.exec(`CREATE TRIGGER refuse_parent_removal BEFORE DELETE ON tree_nodes
    WHEN OLD.kind = 'folder' AND OLD.title = 'Parent'
    BEGIN SELECT RAISE(ABORT, 'parent removal refused'); END`);
  const nodes = f.tree.list();
  const note = f.service.get(f.note.id);
  const events = vi.fn();
  f.tree.subscribe(events);

  expect(() => f.service.removeLeaves([f.note.nodeId, parent.id], agent(f.folderId)), 'the parent deletion reports its storage failure').toThrow('parent removal refused');
  expect(f.tree.list(), 'the selected subtree rolls back together despite the caller naming the child first').toEqual(nodes);
  expect(f.service.get(f.note.id), 'the child note keeps its content and metadata').toEqual(note);
  expect(f.service.recoverable(), 'a failed removal leaves no recovery copies').toEqual([]);
  expect(events, 'a rolled-back subtree emits no removal event').not.toHaveBeenCalled();
});

it('restores a copy that carries its own chain of folders', () => {
  const db = openStore(':memory:'); databases.push(db);
  const tree = new SqliteTreeService(db); migrate(db, INBOX_MODULE, inboxMigrations);
  migrate(db, NOTES_MODULE, notesMigrations.filter((migration) => migration.version < 3));
  const top = tree.createFolder({ title: 'Top', titleSource: 'user' });
  const copy = db.prepare("INSERT INTO note_recovery (id,note_id,folder_id,ancestor_ids,title,format,body,observe,agent_writes,created_by,changed_at,removed_by_session_id,removed_at,expires_at) VALUES (?,'n','gone',?,'Kept','text','last text','off','none','user','t','s','2026-12-01T10:00:00.000Z','2027-12-01T10:00:00.000Z')");
  copy.run('chain', JSON.stringify(['gone', 'gone too', top.id]));
  copy.run('folder only', '[]');
  const service = new SqliteNoteService({ db, tree, files: new InMemoryNoteFiles(), now: () => new Date('2026-12-02T10:00:00.000Z'), settings: () => DEFAULT_NOTES_SETTINGS, extract: () => ({ headings: [], links: [] }) });
  expect(service.restore('chain'), 'the nearest folder of the chain that is left').toMatchObject({ folderId: top.id, placement: 'ancestor', note: { title: 'Kept' } });
  expect(service.restore('folder only'), 'without a chain the folder counts, and it is gone').toMatchObject({ folderId: null, placement: 'top' });
});

it('removes a deep note using membership and restores to an ancestor with space', () => {
  const f = fixture();
  f.db.exec('BEGIN');
  for (let i = 0; i < 20000; i++) f.db.prepare("INSERT INTO tree_nodes (id,parent_id,kind,title,position) VALUES (?,?,'folder','old',0)").run(`old-${i}`, i ? `old-${i - 1}` : f.folderId);
  f.db.prepare('UPDATE tree_nodes SET parent_id = ? WHERE id = ?').run('old-19999', f.note.nodeId);
  f.db.exec('COMMIT');
  const within = vi.spyOn(f.tree, 'isWithin').mockImplementation(() => { throw Error('repeated ancestry lookup'); });
  expect(f.service.removeLeaves([f.note.nodeId], agent(f.folderId)), 'the note is removed without ancestry lookups').toContain(f.note.nodeId);
  expect(within, 'membership replaces per-node ancestry').not.toHaveBeenCalled();
  const restored = f.service.restore(f.service.recoverable()[0]!.id);
  expect(restored.folderId, 'the nearest folder with room is at depth 63').toBe('old-61');
  expect(restored.placement, 'recovery reports fallback to an ancestor').toBe('ancestor');
  expect(f.service.recoverable(), 'successful recovery consumes its copy').toEqual([]);
});
