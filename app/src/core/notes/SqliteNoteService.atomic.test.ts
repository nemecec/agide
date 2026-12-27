import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openStore, migrate, type Database } from '../store/index';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteNoteService } from './SqliteNoteService';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { NodeNoteFiles } from './NodeNoteFiles';
import type { NoteFiles } from './types';
import { DEFAULT_NOTES_SETTINGS } from './settings';
const databases: Database[] = [], folders: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});
function fixture<Files extends NoteFiles = InMemoryNoteFiles>(files: Files = new InMemoryNoteFiles() as NoteFiles as Files) {
  const db = openStore(':memory:'); databases.push(db);
  const tree = new SqliteTreeService(db); migrate(db, INBOX_MODULE, inboxMigrations);
  const service = new SqliteNoteService({ db, tree, files, settings: () => DEFAULT_NOTES_SETTINGS, extract: () => ({ headings: [], links: [] }) });
  const folderId = tree.createFolder({ title: 'Folder', titleSource: 'user' }).id;
  tree.createLeaf({ parentId: folderId, title: 'Caller', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 's' });
  const note = service.create({ folderId, body: 'old' }, { kind: 'ui' });
  return { db, tree, files, service, note, folderId };
}
it.each(['reload', 'relocate'])('rolls back text and stamp when %s fails', async action => {
  const f = fixture(); await f.service.saveToFile(f.note.id, '/a.md', false);
  const old = f.db.prepare('SELECT * FROM notes WHERE id = ?').get(f.note.id);
  f.files.external(action === 'reload' ? '/a.md' : '/b.md', 'external');
  f.db.exec("CREATE TRIGGER fail_revision BEFORE INSERT ON note_revisions WHEN NEW.author = 'disk' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(action === 'reload' ? f.service.checkFile(f.note.id) : f.service.relocate(f.note.id, '/b.md'), 'injected failure reaches caller').rejects.toThrow('injected');
  expect(f.db.prepare('SELECT * FROM notes WHERE id = ?').get(f.note.id), 'the whole note remains unchanged').toEqual(old);
});
it.each(['inline', 'file'])('recovers %s proposal acceptance exactly once', async storage => {
  const f = fixture(); if (storage === 'file') await f.service.saveToFile(f.note.id, '/a.md', false);
  const result = await f.service.change(f.note.id, { kind: 'append', text: 'agent' }, { kind: 'agent', sessionId: 's', folderId: f.folderId }, 'propose');
  if (result.status !== 'proposed') throw Error('proposal');
  f.db.exec("CREATE TRIGGER fail_accept BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(f.service.decide([result.proposalId], 'accept', 1), 'accept fails atomically').rejects.toThrow('injected');
  expect(f.service.get(f.note.id)?.revision, 'database revision is unchanged').toBe(1);
  f.db.exec('DROP TRIGGER fail_accept');
  await f.service.decide([result.proposalId], 'accept', 1);
  expect(f.service.proposal(result.proposalId)?.state, 'proposal agrees with stored text').toBe('accepted');
  expect(f.service.get(f.note.id)?.revision, 'text is applied once').toBe(2);
});
it('adopts an identical file after save-to-file metadata fails', async () => {
  const f = fixture();
  f.db.exec("CREATE TRIGGER fail_file BEFORE UPDATE ON notes WHEN NEW.storage = 'file' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(f.service.saveToFile(f.note.id, '/a.md', false), 'metadata failure reaches caller').rejects.toThrow();
  f.db.exec('DROP TRIGGER fail_file');
  expect((await f.service.saveToFile(f.note.id, '/a.md', false)).storage, 'retry adopts the complete file').toBe('file');
});
it('rolls back a restored note if consuming its recovery copy fails', () => {
  const f = fixture();
  f.service.removeLeaves([f.note.nodeId], { kind: 'agent', sessionId: 's', folderId: f.folderId });
  const copy = f.db.prepare('SELECT id FROM note_recovery').get() as { id: string };
  f.db.exec("CREATE TRIGGER fail_consume BEFORE DELETE ON note_recovery BEGIN SELECT RAISE(ABORT, 'injected'); END");
  expect(() => f.service.restore(copy.id), 'restore failure reaches caller').toThrow('injected');
  expect(f.db.prepare('SELECT count(*) AS n FROM notes').get()?.['n'], 'no restored note remains').toBe(0);
  f.db.exec('DROP TRIGGER fail_consume');
  f.service.restore(copy.id);
  expect(f.db.prepare('SELECT count(*) AS n FROM note_recovery').get()?.['n'], 'successful restore consumes the copy').toBe(0);
});
it('creates an immediate inline proposal in the text transaction', async () => {
  const f = fixture();
  f.db.exec("CREATE TRIGGER fail_accept BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(f.service.change(f.note.id, { kind: 'append', text: 'agent' }, { kind: 'agent', sessionId: 's', folderId: f.folderId }, 'apply'), 'immediate acceptance fails').rejects.toThrow('injected');
  expect(f.service.proposals(f.note.id), 'no pending duplicate proposal remains').toEqual([]);
  expect(f.service.get(f.note.id)?.revision, 'text is untouched').toBe(1);
});
it('repairs dangling note leaves when the service starts', () => {
  const f = fixture(); const dangling = f.tree.createLeaf({ parentId: f.folderId, title: 'lost', titleSource: 'user', surfaceType: 'note', surfaceId: 'missing' });
  f.service.dispose();
  const service = new SqliteNoteService({ db: f.db, tree: f.tree, files: f.files, settings: () => DEFAULT_NOTES_SETTINGS, extract: () => ({ headings: [], links: [] }) });
  expect(f.tree.get(dangling.id), 'the dangling leaf is removed').toBeUndefined();
  expect(service.get(f.note.id), 'valid notes survive').toBeDefined(); service.dispose();
});
it('recovers a published file proposal after service restart', async () => {
  const f = fixture(); await f.service.saveToFile(f.note.id, '/a.md', false);
  const result = await f.service.change(f.note.id, { kind: 'append', text: 'agent' }, { kind: 'agent', sessionId: 's', folderId: f.folderId }, 'propose');
  if (result.status !== 'proposed') throw Error('proposal');
  f.db.exec("CREATE TRIGGER fail_accept BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(f.service.decide([result.proposalId], 'accept', 1), 'file publication precedes the injected failure').rejects.toThrow();
  f.service.dispose(); f.db.exec('DROP TRIGGER fail_accept');
  const service = new SqliteNoteService({ db: f.db, tree: f.tree, files: f.files, settings: () => DEFAULT_NOTES_SETTINGS, extract: () => ({ headings: [], links: [] }) });
  await service.checkFile(f.note.id);
  expect(service.proposal(result.proposalId)?.state, 'the marked proposal is accepted').toBe('accepted');
  expect(service.revisions(f.note.id).filter(r => r.author.kind === 'agent'), 'one agent revision records the publication').toHaveLength(1);
  service.dispose();
});
it('recovers a published proposal of a file that starts with a byte order mark', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'note-mark-')); folders.push(dir);
  const path = join(dir, 'a.md'), f = fixture(new NodeNoteFiles({ layout: () => ({ home: join(dir, 'home'), protectedPaths: [], fileNoteDirs: [] }) }));
  await f.service.saveToFile(f.note.id, path, false);
  writeFileSync(path, '\uFEFFold');
  await f.service.checkFile(f.note.id);
  const result = await f.service.change(f.note.id, { kind: 'append', text: 'agent' }, { kind: 'agent', sessionId: 's', folderId: f.folderId }, 'propose');
  if (result.status !== 'proposed') throw Error('proposal');
  f.db.exec("CREATE TRIGGER fail_accept BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(f.service.decide([result.proposalId], 'accept', 1), 'file publication precedes the injected failure').rejects.toThrow('injected');
  f.db.exec('DROP TRIGGER fail_accept');
  expect(readFileSync(path, 'utf8'), 'the written file keeps its mark').toMatch(/^\uFEFFold/);
  await f.service.checkFile(f.note.id);
  expect(f.service.proposal(result.proposalId)?.state, 'the marked proposal is accepted').toBe('accepted');
  expect(f.service.revisions(f.note.id)[0]?.author.kind, 'the change is recorded as the agent\'s and not as one of the disk').toBe('agent');
});

it.each([false, true])('leaves an unreadable marked proposal untouched, changed file=%s', async changed => {
  const f = fixture(); await f.service.saveToFile(f.note.id, '/a.md', false);
  const result = await f.service.change(f.note.id, { kind: 'append', text: 'agent' }, { kind: 'agent', sessionId: 's', folderId: f.folderId }, 'propose');
  if (result.status !== 'proposed') throw Error('proposal');
  f.db.exec("CREATE TRIGGER fail_accept BEFORE UPDATE ON note_proposals WHEN NEW.state = 'accepted' BEGIN SELECT RAISE(ABORT, 'injected'); END");
  await expect(f.service.decide([result.proposalId], 'accept', 1), 'file publication precedes the injected failure').rejects.toThrow();
  f.service.dispose(); f.db.exec('DROP TRIGGER fail_accept');
  f.db.prepare("UPDATE note_proposals SET kind = 'edit', text = NULL, changes = '[1]' WHERE id = ?").run(result.proposalId);
  const damaged = f.db.prepare('SELECT * FROM note_proposals WHERE id = ?').get(result.proposalId);
  if (changed) f.files.external('/a.md', 'disk text');
  const service = new SqliteNoteService({ db: f.db, tree: f.tree, files: f.files, settings: () => DEFAULT_NOTES_SETTINGS, extract: () => ({ headings: [], links: [] }) });
  await service.checkFile(f.note.id);
  expect(f.db.prepare('SELECT * FROM note_proposals WHERE id = ?').get(result.proposalId), 'unreadable proposal and write marker remain untouched').toEqual(damaged);
  expect(service.revisions(f.note.id).filter(r => r.author.kind === 'agent'), 'no agent acceptance is recorded').toHaveLength(0);
  expect(service.revisions(f.note.id).filter(r => r.author.kind === 'disk'), 'readable file is imported as a disk revision').toHaveLength(1);
  expect(service.get(f.note.id)?.revision, 'disk text remains available').toBe(2);
  await service.checkFile(f.note.id);
  expect(service.get(f.note.id)?.revision, 'repeated checks do not duplicate the disk revision').toBe(2);
  service.dispose();
});
