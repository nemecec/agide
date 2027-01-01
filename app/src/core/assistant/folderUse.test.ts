import { migrate } from '../store/index';
import { JANITOR_MODULE, janitorMigrations } from '../janitor/janitorMigrations';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { SqliteTaskStore } from '../inbox/SqliteTaskStore';
import { ItemContext } from '../inbox/ItemContext';
import { migrateCoord, SqliteResourceStore } from '../coord/leases/SqliteResourceStore';
import { folderInUse } from './folderUse';
let db: Database;
let tree: SqliteTreeService;
let tasks: SqliteTaskStore;
let resources: SqliteResourceStore;
let id: string;
let other: string;
beforeEach(() => {
  db = openStore(':memory:'); tree = new SqliteTreeService(db); new SqliteInboxService(db, tree);
  tasks = new SqliteTaskStore(db, tree, { defaultZone: 'Europe/Tallinn', now: () => new Date('2026-12-01T10:00:00.000Z') });
  migrate(db, JANITOR_MODULE, janitorMigrations);
  migrateCoord(db); resources = new SqliteResourceStore(db, { homeDir: '/test/home', now: () => new Date(0), isFolder: nodeId => tree.get(nodeId)?.kind === 'folder' });
  id = tree.createFolder({ title: 'Target', titleSource: 'user' }).id;
  other = tree.createFolder({ title: 'Other', titleSource: 'user' }).id;
});
afterEach(() => db.close());
it('does not count an empty folder', () => { expect(folderInUse(db, id), 'empty folder').toBe(false); });
it.each(['summary', 'project', 'description', 'task', 'done task', 'task link', 'reminder', 'reminder link', 'view', 'resource', 'rule'])('counts %s in the folder alone', kind => {
  if (kind === 'summary') new ItemContext(db, tree, { get: () => undefined }).setProjectSummary(id, 'Project');
  if (kind === 'project') db.prepare('UPDATE tree_nodes SET is_project = 1 WHERE id = ?').run(id);
  if (kind === 'description') db.prepare("UPDATE tree_nodes SET description = 'text' WHERE id = ?").run(id);
  if (kind === 'task' || kind === 'done task' || kind === 'task link') {
    const task = tasks.createTask({ title: 'Task', folderId: kind === 'task link' ? null : id, ...(kind === 'task link' ? { linkNodeId: id } : {}) });
    if (kind === 'done task') tasks.updateTask(task.id, { state: 'done' });
  }
  if (kind === 'reminder' || kind === 'reminder link') tasks.createReminder({ title: 'Reminder', dtstart: '2027-01-01T10:00', folderId: kind === 'reminder link' ? null : id, ...(kind === 'reminder link' ? { linkNodeId: id } : {}) });
  if (kind === 'view') db.prepare("INSERT INTO inbox_views (id, name, folder_id, filter, position) VALUES ('view', 'View', ?, '{}', 0)").run(id);
  if (kind === 'rule') db.prepare("INSERT INTO janitor_rules (id, subject, folder_id, after_days, created_by, created_at, rank) VALUES ('rule', 'ended-session', ?, 7, 'user', '2026-01-01', 0)").run(id);
  if (kind === 'resource') resources.define({ id: 'resource', title: 'Resource', kind: 'exclusive', folderId: id });
  expect(folderInUse(db, id), `${kind} keeps folder`).toBe(true);
  expect(folderInUse(db, other), `${kind} does not name other folder`).toBe(false);
});
