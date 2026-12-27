import { describe, expect, it } from 'vitest';
import { migrate, openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { treeMigrations } from '../tree/treeMigrations';
import { describeInboxServiceContract } from './inboxServiceContract';
import { inboxMigrations } from './inboxMigrations';
import { SqliteInboxService } from './SqliteInboxService';

describeInboxServiceContract('SqliteInboxService', (now) => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  return { inbox: new SqliteInboxService(db, tree, { now }), tree };
});

describe('SqliteInboxService storage', () => {
  it('keeps items and folder-removed marks across a reopen of the database', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const inbox = new SqliteInboxService(db, tree);
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const { item } = inbox.post({ folderId: folder.id, kind: 'approval', source: 'hook', origin: 'hook:PermissionRequest', message: 'm', textAuthor: 'agent', payload: { a: [1] }, linkAnchor: { url: 'https://example.org/x' } });
    tree.remove(folder.id);
    const again = new SqliteInboxService(db, tree);
    expect(again.get(item.id)?.folderRemoved, 'mark survives').toBe(true);
    expect(again.get(item.id)?.payload, 'payload round trip').toEqual({ a: [1] });
    expect(again.get(item.id)?.linkAnchor, 'anchor round trip').toEqual({ url: 'https://example.org/x' });
  });

  it('reports an item of a removed folder once, also after a restart and further removals', () => {
    const db = openStore(':memory:');
    const tree = new SqliteTreeService(db);
    const folders = ['A', 'B', 'C'].map((title) => tree.createFolder({ titleSource: 'user', title }));
    const post = (inbox: SqliteInboxService, at: number) =>
      inbox.post({ folderId: folders[at]!.id, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' }).item.id;
    const reported: string[] = [];
    const listen = (inbox: SqliteInboxService) => inbox.subscribe((event) => event.type === 'inbox.item_changed' && reported.push(event.item.id));
    const first = new SqliteInboxService(db, tree);
    const ids = [post(first, 0), post(first, 1), post(first, 2)];
    listen(first);
    tree.remove(folders[0]!.id);
    tree.remove(folders[1]!.id);
    expect(reported, 'each at its own removal').toEqual([ids[0], ids[1]]);
    first.dispose();
    reported.length = 0;
    listen(new SqliteInboxService(db, tree));
    tree.remove(folders[2]!.id);
    expect(reported, 'after a restart only the new one').toEqual([ids[2]]);
  });

  it('tells the other listeners when one of them fails', () => {
    const db = openStore(':memory:');
    const failures: unknown[] = [];
    const inbox = new SqliteInboxService(db, new SqliteTreeService(db), { onListenerError: (error) => failures.push(error) });
    inbox.subscribe(() => {
      throw new Error('listener');
    });
    const seen: string[] = [];
    inbox.subscribe((event) => seen.push(event.type));
    inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    expect(seen, 'both events').toEqual(['inbox.item_changed', 'inbox.unread_changed']);
    expect(failures, 'both failures are reported').toHaveLength(2);
  });

  it('opens a database at tree version 1 and migrates it without losing nodes', () => {
    const db = openStore(':memory:');
    migrate(db, 'tree', treeMigrations.slice(0, 1));
    db.exec("INSERT INTO tree_nodes (id, parent_id, kind, title, position) VALUES ('a', NULL, 'folder', 'Old', 0)");
    const tree = new SqliteTreeService(db);
    new SqliteInboxService(db, tree);
    expect(tree.get('a')?.title, 'node kept').toBe('Old');
    expect(db.prepare("SELECT is_project FROM tree_nodes WHERE id = 'a'").get(), 'new column default').toEqual({ is_project: 0 });
  });

  it('refuses a database that a newer build migrated further', () => {
    const db = openStore(':memory:');
    new SqliteTreeService(db);
    db.prepare("INSERT INTO schema_versions (module, version) VALUES ('inbox', ?)").run(inboxMigrations.length + 1);
    expect(() => new SqliteInboxService(db, new SqliteTreeService(db)), 'newer schema').toThrow(/inbox schema is at version/);
  });

  it('rejects an open duplicate dedupe key at the database level', () => {
    const db = openStore(':memory:');
    new SqliteInboxService(db, new SqliteTreeService(db));
    const insert = () =>
      db.exec(`INSERT INTO inbox_items (id, kind, source, origin, message, text_author, dedupe_key, created_at, updated_at)
               VALUES ('${Math.random()}', 'status', 'app', 'o', 'm', 'app', 'k', 't', 't')`);
    insert();
    expect(insert, 'unique index on open keys').toThrow();
  });

  it('purges a done item with the ask that belongs to it and keeps the ask of an open item', () => {
    const db = openStore(':memory:');
    let time = Date.parse('2026-11-17T12:00:00.000Z');
    const inbox = new SqliteInboxService(db, new SqliteTreeService(db), { now: () => new Date(time) });
    const post = (message: string) => inbox.post({ folderId: null, kind: 'input', source: 'agent', origin: 'mcp:inbox_ask', message, textAuthor: 'agent' }).item;
    const addAsk = (itemId: string) =>
      db
        .prepare("INSERT INTO inbox_asks (item_id, session_id, options, allow_free_text, wait, timeout_at, call_state) VALUES (?, 's1', '[]', 1, 0, 't', 'returned')")
        .run(itemId);
    const open = post('Open question');
    const done = post('Answered question');
    addAsk(open.id);
    addAsk(done.id);
    inbox.resolve(done.id, 'answered');
    time += 60_000;
    expect(inbox.purgeDone(new Date(time).toISOString()), 'the done item goes').toBe(1);
    const asks = db.prepare('SELECT item_id FROM inbox_asks').all() as { item_id: string }[];
    expect(asks.map((row) => row.item_id), 'only the ask of the open item remains').toEqual([open.id]);
  });

  it('keeps an open item even when its row still carries a finish time from an earlier state', () => {
    const db = openStore(':memory:');
    const inbox = new SqliteInboxService(db, new SqliteTreeService(db), { now: () => new Date('2026-11-17T12:00:00.000Z') });
    const { item } = inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'mcp:inbox_post', message: 'Open one', textAuthor: 'agent' });
    db.prepare('UPDATE inbox_items SET done_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', item.id);
    expect(inbox.purgeDone('2026-11-17T12:00:00.000Z'), 'nothing is done, so nothing goes').toBe(0);
    expect(inbox.get(item.id)?.state, 'the item stays open').toBe('new');
  });
});
