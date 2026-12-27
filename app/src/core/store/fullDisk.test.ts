import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { migrate, openStore, type Database } from './Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { migrateCoord, SqliteResourceStore } from '../coord/leases/SqliteResourceStore';
import { SqliteMessageService } from '../coord/messages/SqliteMessageService';
import { FakeClock, FakeCoordWorld } from '../coord/fakes';
import { DEFAULT_COORD_SETTINGS } from '../coord/settings';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { InMemoryNoticeDelivery } from '../inbox/delivery/InMemoryNoticeDelivery';
import { SqliteExtensionStore } from '../browser/extensions/store/SqliteExtensionStore';
import { pendingRow } from '../browser/extensions/extensionStoreContract';
import type { NewPendingVersion } from '../browser/extensions/types';
import { SqliteNoteService } from '../notes/SqliteNoteService';
import { InMemoryNoteFiles } from '../notes/InMemoryNoteFiles';
import { extractMdastFacts } from '../notes/mdastFacts';
import { DEFAULT_NOTES_SETTINGS } from '../notes/settings';
import { NOTE_CHANGES_PER_WINDOW, NOTE_CREATES_PER_WINDOW } from '../notes/types';
import { sqliteHarness } from '../review/store/sqliteHarness';
import { captureFixture, changesetRecord, policySnapshot, sha1Of } from '../review/fakes/fixtures';
import { SqliteBaseChecks } from '../review/base/SqliteBaseChecks';
import { RecordingBaseline, ScriptedBaseRunner } from '../review/fakes/fakeBase';
import { openImportLog } from '../import/log/index';
import { SqliteImportLog } from '../import/log/SqliteImportLog';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
function database(): Database {
  const db = openStore(':memory:');
  cleanups.push(() => db.close());
  return db;
}
function fail(db: Database, table: string, operation = 'INSERT', when = ''): void {
  db.exec(`CREATE TRIGGER fail_write BEFORE ${operation} ON ${table} ${when} BEGIN SELECT RAISE(ROLLBACK, 'write failed'); END`);
}
function retry(db: Database): void { db.exec('DROP TRIGGER fail_write'); }

it('preserves an automatic rollback during a migration and retries the same version', () => {
  const db = database();
  fail(db, 'schema_versions');
  const steps = [{ version: 1, sql: 'CREATE TABLE sample (body TEXT)' }];
  expect(() => migrate(db, 'sample', steps)).toThrow('write failed');
  expect(db.isTransaction).toBe(false);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sample'").get()).toBeUndefined();
  retry(db);
  expect(migrate(db, 'sample', steps)).toBe(1);
});

it('reports SQLITE_FULL without filling the disk, and the next tree write succeeds', () => {
  const db = database();
  const tree = new SqliteTreeService(db);
  const before = tree.createFolder({ title: 'kept', titleSource: 'user' });
  const events: unknown[] = [];
  tree.subscribe(e => events.push(e));
  const pages = db.prepare('PRAGMA page_count').get()!['page_count'];
  db.exec(`PRAGMA max_page_count = ${String(pages)}`);
  expect(() => tree.rename(before.id, 'x'.repeat(100_000), 'user')).toThrow('database or disk is full');
  expect(tree.get(before.id)).toEqual(before);
  expect(events).toEqual([]);
  expect(db.isTransaction).toBe(false);
  db.exec('PRAGMA max_page_count = 100000');
  expect(tree.rename(before.id, 'saved', 'user').title).toBe('saved');
  expect(events).toHaveLength(1);
});

it('keeps tree ordering and events intact after a middle statement rolls back', () => {
  const db = database();
  const tree = new SqliteTreeService(db);
  tree.createFolder({ title: 'kept', titleSource: 'user' });
  const before = tree.list();
  const events: unknown[] = [];
  tree.subscribe(e => { expect(db.isTransaction).toBe(false); events.push(e); });
  fail(db, 'tree_nodes', 'UPDATE');
  expect(() => tree.createFolder({ title: 'next', titleSource: 'user', index: 0 })).toThrow('write failed');
  expect(tree.list()).toEqual(before);
  expect(events).toEqual([]);
  retry(db);
  tree.createFolder({ title: 'next', titleSource: 'user', index: 0 });
  expect(tree.list().map(n => n.title)).toEqual(['next', 'kept']);
  expect(events).toHaveLength(1);
});

it('refuses nested tree writes without rolling back the caller transaction', () => {
  const db = database();
  const tree = new SqliteTreeService(db);
  db.exec('BEGIN');
  expect(() => tree.createFolder({ title: 'nested', titleSource: 'user' })).toThrow('within a transaction');
  expect(db.isTransaction).toBe(true);
  db.exec('ROLLBACK');
  expect(tree.list()).toEqual([]);
});

const options = { homeDir: '/home', now: () => new Date(), isFolder: () => true };
it('retries resource seeding after its marker write rolls back', () => {
  const db = database();
  new SqliteTreeService(db);
  migrateCoord(db);
  fail(db, 'coord_meta');
  expect(() => new SqliteResourceStore(db, options)).toThrow('write failed');
  expect(db.prepare('SELECT * FROM coord_resources').all()).toEqual([]);
  retry(db);
  expect(new SqliteResourceStore(db, options).list().length).toBeGreaterThan(0);
});

it('keeps the resource cache and events at the committed order', () => {
  const db = database();
  new SqliteTreeService(db);
  migrateCoord(db);
  const store = new SqliteResourceStore(db, options);
  const before = structuredClone(store.list());
  const order = before.map(r => r.id).reverse();
  const events: unknown[] = [];
  store.subscribe(e => { expect(db.isTransaction).toBe(false); events.push(e); });
  fail(db, 'coord_resources', 'UPDATE', 'WHEN NEW.rank >= 0');
  expect(() => store.reorder(order)).toThrow('write failed');
  expect(store.list()).toEqual(before);
  expect(new SqliteResourceStore(db, options).list()).toEqual(before);
  expect(events).toEqual([]);
  retry(db);
  expect(store.reorder(order).map(r => r.id)).toEqual(order);
  expect(events).toHaveLength(order.length);
});

it('does not consume message sequence or deliver events on a failed send', async () => {
  const db = database();
  new SqliteTreeService(db);
  migrateCoord(db);
  const clock = new FakeClock();
  const world = new FakeCoordWorld(clock);
  world.add('a', { folders: ['team'], status: 'busy' });
  world.add('b', { folders: ['team'], status: 'busy' });
  const delivery = new InMemoryNoticeDelivery(world);
  const service = new SqliteMessageService({ db, clock, facts: world, delivery, settings: () => DEFAULT_COORD_SETTINGS });
  cleanups.push(() => service.dispose());
  const caller = { kind: 'mcp' as const, sessionId: 'a', folderId: 'team' };
  const send = () => service.send(caller, { to: { session: 'b' }, subject: 'hello', body: 'body' });
  const events: unknown[] = [];
  service.subscribe(e => { expect(db.isTransaction).toBe(false); events.push(e); });
  fail(db, 'coord_message_recipients');
  expect(send).toThrow('write failed');
  expect(service.list({ limit: 10 })).toEqual([]);
  expect(events).toEqual([]);
  retry(db);
  send();
  expect(service.list({ limit: 10 }).map(m => m.seq)).toEqual([1]);
  expect(events).toHaveLength(1);
  expect(await service.read({ ...caller, sessionId: 'b' }, { limit: 10, waitSeconds: 0 })).toHaveLength(1);
  send();
  expect(service.list({ limit: 10 }).map(m => m.seq)).toEqual([1, 2]);
});

it('restores a pending extension when replacement rolls back', () => {
  const db = database();
  const store = new SqliteExtensionStore(db);
  const before = store.insert(pendingRow());
  const next = pendingRow({ version: '2', treeSeed: 'c' }) as NewPendingVersion;
  fail(db, 'browser_extension_versions');
  expect(() => store.replacePending(next)).toThrow('write failed');
  expect(store.list()).toEqual([before]);
  retry(db);
  expect(store.replacePending(next).replaced).toEqual(before);
  expect(store.list().map(r => r.version)).toEqual(['2']);
});

function notes() {
  const db = database();
  const tree = new SqliteTreeService(db);
  migrate(db, INBOX_MODULE, inboxMigrations);
  const service = new SqliteNoteService({ db, tree, files: new InMemoryNoteFiles(), extract: extractMdastFacts, settings: () => DEFAULT_NOTES_SETTINGS });
  cleanups.push(() => service.dispose());
  const folderId = tree.createFolder({ title: 'notes', titleSource: 'user' }).id;
  return { db, tree, service, folderId };
}
it('does not charge failed note creations against the agent quota', () => {
  const { db, tree, service, folderId } = notes();
  const create = () => service.create({ folderId, body: 'text' }, { kind: 'agent', sessionId: 'agent', folderId });
  fail(db, 'note_revisions');
  for (let i = 0; i < NOTE_CREATES_PER_WINDOW; i++) expect(create).toThrow('write failed');
  expect(tree.children(folderId)).toEqual([]);
  retry(db);
  for (let i = 0; i < NOTE_CREATES_PER_WINDOW; i++) expect(create().revision).toBe(1);
  expect(create).toThrow('ten minutes');
});

it('keeps note text, cached metadata and events after rollback and releases the save lock', async () => {
  const { db, service, folderId } = notes();
  const note = service.create({ folderId, body: '# Before\ntext' }, { kind: 'ui' });
  const events: unknown[] = [];
  service.subscribe(e => { expect(db.isTransaction).toBe(false); events.push(e); });
  fail(db, 'note_links');
  await expect(service.save(note.id, '# After\n[link](https://example.com)', 1)).rejects.toThrow('write failed');
  expect(service.get(note.id)).toEqual(note);
  expect(service.read(note.id, {}, { kind: 'ui' }).text).toBe('# Before\ntext');
  expect(events).toEqual([]);
  retry(db);
  expect(await service.save(note.id, '# After\n[link](https://example.com)', 1)).toMatchObject({ status: 'saved', note: { revision: 2, title: 'After' } });
});

it('rolls back changeset rows when a file write fails and accepts a retry', () => {
  const db = database();
  const { store } = sqliteHarness(db);
  const policy = policySnapshot();
  store.putPolicy(policy);
  const { changeset, files, hunks } = changesetRecord(captureFixture({ seed: 'full', policyHash: policy.hash, files: [{ path: 'a', hunks: ['+a'] }] }));
  fail(db, 'review_files');
  expect(() => store.insert(changeset, files, hunks)).toThrow('write failed');
  expect(store.get(changeset.id)).toBeUndefined();
  retry(db);
  store.insert(changeset, files, hunks);
  expect(store.get(changeset.id)).toEqual(changeset);
  expect(store.hunks(changeset.id)).toEqual(hunks);
});

it('keeps base jobs out of the live queue when their requester write rolls back', async () => {
  const db = database();
  const { store } = sqliteHarness(db);
  db.exec("INSERT INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES ('sw1', 0, '{}', 'running', 1, 't', 't')");
  const policy = policySnapshot();
  store.putPolicy(policy);
  const runner = new ScriptedBaseRunner();
  let at = '2026-12-01T10:00:00.000Z';
  const checks = new SqliteBaseChecks({ db, store, runner, computeBaseline: new RecordingBaseline().compute, slots: 0, clock: () => at });
  const request = { swarmId: 'sw1', commonDir: '/repo', commitId: sha1Of('base'), policyHash: policy.hash, policy: policy.effective, trigger: 'user' as const };
  const events: unknown[] = [];
  checks.subscribe(e => { expect(db.isTransaction).toBe(false); events.push(e); });
  fail(db, 'review_base_job_swarms');
  expect(() => checks.request(request)).toThrow('the job tables refuse');
  expect(checks.verdict(request.commitId, request.policyHash).state).toBe('unknown');
  expect(events).toEqual([]);
  expect(runner.calls).toEqual([]);
  retry(db);
  at = '2026-12-01T11:00:00.000Z';
  expect(checks.request(request)).toMatchObject({ state: 'queued', requestedAt: at });
  expect(checks.verdict(request.commitId, request.policyHash).state).toBe('pending');
  await checks.shutdown();
});

it('keeps import batches atomic and retries after a rollback', () => {
  const root = mkdtempSync(join(tmpdir(), 'full-disk-log-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  openImportLog(root).close();
  const db = openStore(join(root, 'imports', 'imports.db'));
  cleanups.push(() => db.close());
  const log = new SqliteImportLog(db);
  const row = { sourceSessionId: 'a', sourceFolder: '/source', sourceCwd: '/repo', sourceTitle: 'source', targetProfile: 'target', newSessionId: 'b', mode: 'fork' as const };
  fail(db, 'imports', 'INSERT', "WHEN NEW.source_session_id = 'second'");
  expect(() => log.enqueue([row, { ...row, sourceSessionId: 'second' }])).toThrow('write failed');
  expect(log.claim('target')).toEqual([]);
  retry(db);
  const ids = log.enqueue([row]);
  expect(log.claim('target').map(r => r.importId)).toEqual(ids);
});

it('rolls back earlier migration statements when a statement aborts', () => {
  const db = database();
  expect(() => migrate(db, 'abort', [{ version: 1, sql: 'CREATE TABLE first_write (id); INSERT INTO missing VALUES (1)' }])).toThrow('no such table');
  expect(db.isTransaction).toBe(false);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE name='first_write'").get()).toBeUndefined();
  expect(migrate(db, 'abort', [{ version: 1, sql: 'CREATE TABLE first_write (id)' }])).toBe(1);
});

it('rolls back a migration whose deferred constraint fails at commit', () => {
  const db = database();
  db.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)');
  expect(() => migrate(db, 'commit', [{ version: 1, sql: 'INSERT INTO child VALUES (1)' }])).toThrow('FOREIGN KEY');
  expect(db.isTransaction).toBe(false);
  expect(db.prepare('SELECT * FROM child').all()).toEqual([]);
  db.exec('INSERT INTO parent VALUES (1)');
  expect(migrate(db, 'commit', [{ version: 1, sql: 'INSERT INTO child VALUES (1)' }])).toBe(1);
});


it.each(['propose', 'apply'] as const)('does not charge a failed %s proposal insert against the change quota', async how => {
  const { db, tree, service, folderId } = notes();
  tree.createLeaf({ parentId: folderId, title: 'Agent', titleSource: 'user', surfaceType: 'claude-session', surfaceId: 'agent' });
  const note = service.create({ folderId, body: 'text' }, { kind: 'ui' });
  service.setAgentWrites(note.id, 'apply');
  const caller = { kind: 'agent' as const, sessionId: 'agent', folderId };
  const change = () => service.change(note.id, { kind: 'append', text: 'next' }, caller, how);
  const events: unknown[] = [];
  service.subscribe(e => events.push(e));
  fail(db, 'note_proposals');
  for (let i = 0; i < NOTE_CHANGES_PER_WINDOW; i++) await expect(change()).rejects.toThrow('write failed');
  expect(service.get(note.id)?.revision).toBe(1);
  expect(service.proposals(note.id)).toEqual([]);
  expect(events).toEqual([]);
  retry(db);
  expect(await change()).toMatchObject({ status: how === 'propose' ? 'proposed' : 'applied' });
});
