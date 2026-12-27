import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore, migrate, type Database } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from '../inbox/SqliteInboxService';
import { FakeSessionService } from '../session/FakeSessionService';
import { TaskStartStore } from '../tasks/TaskStartStore';
import { SqliteTabStore } from '../browser/SqliteBrowserStore';
import { SwarmStore } from '../swarm/manager/SwarmStore';
import { COORD_MODULE, coordMigrations } from '../coord/coordMigrations';
import { REVIEW_MODULE, reviewMigrations } from '../review/store/reviewMigrations';
import { MOUNTS_MODULE, mountsMigrations } from '../mounts/mountsMigrations';
import { JANITOR_MODULE, janitorMigrations } from './janitorMigrations';
import { JanitorStore } from './JanitorStore';
import { Matches, type MatchesDeps } from './matches';
import { REMOVED_NODES_MAX, type WorktreeLook } from './types';
import type { JanitorSubject } from '../assistant/types';

let db: Database, tree: SqliteTreeService, sessions: FakeSessionService, tasks: TaskStartStore, tabs: SqliteTabStore, inbox: SqliteInboxService, facts: JanitorStore, matches: Matches, deps: MatchesDeps, root: string;
const now = () => new Date('2026-12-27T00:00:00Z');
const since = '2026-12-01T00:00:00.000Z';
const folder = (parentId: string | null = null) => tree.createFolder({ title: 'Folder', titleSource: 'user', parentId });
const leaf = (parentId: string | null, surfaceType = 'claude-session', surfaceId: string = randomUUID()) => tree.createLeaf({ parentId, title: 'Leaf', titleSource: 'user', surfaceType, surfaceId });
const age = (id: string, state = 'ended') => db.prepare('INSERT OR REPLACE INTO janitor_since VALUES (?, ?, ?)').run(id, state, since);
const task = (withWorktree = true) => { const node = folder(); tasks.insert({ folderId: node.id, sourceKind: 'pull-request', sourceRef: 'https://github.com/example/project/pull/1', sessionId: randomUUID(), permissionMode: 'default', createdAt: since, ...(withWorktree ? { repoPath: join(root, 'repo'), worktreePath: join(root, 'wt'), branch: 'task', base: 'a'.repeat(40) } : {}) }, { kind: 'user' }); age(node.id); age(node.id, 'empty'); return node; };
const look = (id: string, subject: JanitorSubject = 'finished-task') => matches.look({ subject, afterDays: 7 }, id, { isOpen: () => true, reads: { read: async () => undefined } });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'matches-'));
  db = openStore(':memory:'); tree = new SqliteTreeService(db); sessions = new FakeSessionService(); tasks = new TaskStartStore(db); tabs = new SqliteTabStore(db); inbox = new SqliteInboxService(db, tree);
  const swarms = new SwarmStore(db);
  migrate(db, COORD_MODULE, coordMigrations); migrate(db, REVIEW_MODULE, reviewMigrations); migrate(db, MOUNTS_MODULE, mountsMigrations); migrate(db, JANITOR_MODULE, janitorMigrations);
  facts = new JanitorStore({ db, tree, sessions, tabs, now });
  const worktrees: WorktreeLook = { exists: vi.fn(async () => true), check: vi.fn(async () => ({ ok: true as const, head: 'a'.repeat(40), worktree: { path: join(root, 'wt'), branch: 'task', identity: 'identity', deletesBranch: true, ignored: [], listedAt: since } })), remove: vi.fn(), deleteBranch: vi.fn() };
  deps = { hasView: () => false, db, tree, sessions, tasks, tabs, inbox, swarms, facts, worktrees, assistantFolder: () => undefined, setupFolder: () => undefined, now, env: { AGIDE_SESSION_CWD: root } };
  matches = new Matches(deps);
});
afterEach(() => { vi.restoreAllMocks(); inbox.dispose(); db.close(); rmSync(root, { recursive: true }); });

it.each(['finished-task', 'merged-worktree', 'empty-task-folder', 'ended-session', 'agent-tab'] as const)('selects %s and enforces age', async subject => {
  const node = subject === 'ended-session' || subject === 'agent-tab' ? leaf(folder().id, subject === 'agent-tab' ? 'browser-tab' : 'claude-session') : task(false);
  if (subject === 'agent-tab') tabs.save(node.id, 'tab', { url: 'about:blank', title: 'Tab', service: 'web', observe: 'off', tabNumber: 1, createdBy: randomUUID(), zoom: 1 });
  if (subject === 'merged-worktree') db.prepare('UPDATE task_starts SET repo_path = ?, worktree_path = ? WHERE folder_id = ?').run(join(root, 'repo'), join(root, 'wt'), node.id);
  age(node.id, subject === 'empty-task-folder' ? 'empty' : 'ended');
  expect(await look(node.id, subject), 'valid subject matches').toHaveProperty('match');
  expect(matches.candidates({ subject, folderId: null, afterDays: 7 }), 'candidate includes aged node').toContain(node.id);
  expect(await matches.look({ subject, afterDays: 365 }, node.id, { isOpen: () => true, reads: { read: async () => undefined } }), 'young node excluded').toBeUndefined();
  db.prepare('DELETE FROM janitor_since WHERE node_id = ?').run(node.id);
  expect(await look(node.id, subject), 'missing time excluded').toBeUndefined();
});

it('excludes user tabs and sessions owned by tasks', async () => {
  const node = task(); const own = leaf(node.id, 'claude-session', tasks.get(node.id)!.sessionId); age(own.id);
  expect(await look(own.id, 'ended-session'), 'task session excluded').toBeUndefined();
  const tab = leaf(node.id, 'browser-tab'); age(tab.id);
  tabs.save(tab.id, 'tab', { url: 'about:blank', title: 'Tab', service: 'web', observe: 'off', tabNumber: 1, createdBy: 'user', zoom: 1 });
  expect(await look(tab.id, 'agent-tab'), 'user tab excluded').toBeUndefined();
});

it.each(['kept', 'project', 'assistant', 'setup', 'sealed', 'nested', 'rule', 'running', 'inbox'] as const)('keeps %s before filesystem checks', async kind => {
  const node = task();
  if (kind === 'kept') facts.keep([node.id]);
  if (kind === 'project') db.prepare('UPDATE tree_nodes SET is_project = 1 WHERE id = ?').run(node.id);
  if (kind === 'assistant') deps.assistantFolder = () => node.id;
  if (kind === 'setup') deps.setupFolder = () => node.id;
  if (kind === 'sealed') tree.seal(node.id, 'assistant');
  if (kind === 'nested') folder(node.id);
  if (kind === 'rule') facts.add({ subject: 'finished-task', folderId: node.id, afterDays: 7 }, 'user');
  if (kind === 'running') await sessions.create({ folderId: node.id, cwd: root });
  if (kind === 'inbox') inbox.post({ folderId: node.id, kind: 'review', source: 'app', origin: 'test', message: 'Review', textAuthor: 'app' });
  const expected = ['kept', 'project', 'assistant', 'setup', 'sealed'].includes(kind) ? 'protected' : ['nested', 'rule'].includes(kind) ? 'content' : 'quiet';
  expect(await look(node.id), 'first failed app check').toEqual({ kept: expected });
  expect(deps.worktrees.exists, 'filesystem untouched').not.toHaveBeenCalled();
  expect(deps.worktrees.check, 'git untouched').not.toHaveBeenCalled();
});

it('ignores only authenticated app cleanup cards', async () => {
  const node = task();
  const item = { folderId: node.id, kind: 'approval' as const, source: 'app' as const, origin: 'janitor:finished-task', message: 'Cleanup', payload: { proposalId: 'prop_' + randomUUID() } };
  inbox.post({ ...item, textAuthor: 'app' });
  expect(await look(node.id), 'own card allows match').toHaveProperty('match');
  inbox.post({ ...item, textAuthor: 'agent' });
  expect(await look(node.id), 'agent origin cannot hide use').toEqual({ kept: 'quiet' });
});

function fakeQuery(fragment: string, rows: object[], single = false): void {
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, 'prepare').mockImplementation(sql => sql.includes(fragment) ? { all: () => rows, get: () => single ? rows[0] : undefined } as ReturnType<Database['prepare']> : prepare(sql));
}
it.each(['session', 'task', 'mount', 'changeset', 'swarm', 'swarm-agent'] as const)('keeps path user %s even for an absent directory', async kind => {
  const node = task(); const path = join(root, 'wt', 'gone');
  if (kind === 'session') { const session = await sessions.create({ folderId: folder().id, cwd: path }); sessions.exit(session.id, 0); }
  if (kind === 'task') { const other = task(); db.prepare('UPDATE task_starts SET repo_path = ? WHERE folder_id = ?').run(path, other.id); }
  if (kind === 'mount') fakeQuery('SELECT real_path AS path FROM mounts', [{ path }]);
  if (kind === 'changeset') fakeQuery('SELECT repo_path AS path FROM review_changesets', [{ path }]);
  if (kind === 'swarm' || kind === 'swarm-agent') { vi.spyOn(deps.swarms, 'swarms').mockReturnValue([{ id: 'swarm', folder_id: null, repo_path: kind === 'swarm' ? path : null } as ReturnType<SwarmStore['swarms']>[number]]); vi.spyOn(deps.swarms, 'agents').mockReturnValue(kind === 'swarm-agent' ? [{ cwd: path } as ReturnType<SwarmStore['agents']>[number]] : []); }
  expect(await look(node.id), 'path user keeps match').toEqual({ kept: 'quiet' });
});

it.each(['session', 'mount', 'resource'] as const)('rechecks %s arriving during checks', async kind => {
  const node = task(); const original = deps.worktrees.check;
  deps.worktrees.check = async (...args) => {
    if (kind === 'session') await sessions.create({ folderId: node.id, cwd: root });
    if (kind === 'mount') fakeQuery('SELECT real_path AS path FROM mounts', [{ path: join(root, 'wt') }]);
    if (kind === 'resource') fakeQuery('FROM coord_resources WHERE folder_id', [{}], true);
    return original(...args);
  };
  expect(await look(node.id), 'late use keeps match').toEqual({ kept: kind === 'resource' ? 'content' : 'quiet' });
});

it('limits removal disclosure and preserves every node', async () => {
  const node = task(false);
  for (let i = 1; i < REMOVED_NODES_MAX; i++) leaf(node.id, 'browser-tab');
  expect(await look(node.id), 'full permitted disclosure matches').toHaveProperty('match.removes.length', REMOVED_NODES_MAX);
  leaf(node.id, 'browser-tab');
  expect(await look(node.id), 'excess disclosure kept').toEqual({ kept: 'content' });
  expect(tree.list(), 'every node preserved').toHaveLength(REMOVED_NODES_MAX + 1);
});

it('resolves existing path ancestors through links', async () => {
  mkdirSync(join(root, 'wt')); symlinkSync(join(root, 'wt'), join(root, 'link'));
  const node = task(); const session = await sessions.create({ folderId: folder().id, cwd: join(root, 'link', 'gone') }); sessions.exit(session.id, 0);
  expect(await look(node.id), 'missing child through link keeps directory').toEqual({ kept: 'quiet' });
});

it.each(['exists', 'check'] as const)('does no database work after a closed %s fulfillment', async wait => {
  const node = task(); let open = true; const original = deps.worktrees[wait];
  (deps.worktrees[wait] as unknown) = async (...args: never[]) => { const result = await (original as (...args: never[]) => unknown)(...args); open = false; vi.spyOn(db, 'prepare').mockImplementation(() => { throw Error('closed database'); }); return result; };
  expect(await matches.look({ subject: 'finished-task', afterDays: 7 }, node.id, { isOpen: () => open, reads: { read: async () => undefined } }), 'closed look has no result').toBeUndefined();
});

it.each(['note', 'mount', 'other-session', 'resource', 'view'] as const)('keeps user content %s', async kind => {
  const node = task();
  if (kind === 'resource' || kind === 'view') fakeQuery(`FROM ${kind === 'resource' ? 'coord_resources' : 'inbox_views'} WHERE folder_id`, [{}], true);
  else leaf(node.id, kind === 'other-session' ? 'claude-session' : kind);
  expect(await look(node.id), 'user content keeps folder').toEqual({ kept: 'content' });
  expect(deps.worktrees.check, 'content keeps git idle').not.toHaveBeenCalled();
});

it.each(['session', 'node', 'folder'] as const)('keeps open inbox link to %s', async link => {
  const node = task();
  inbox.post({ folderId: link === 'folder' ? node.id : null, ...(link === 'session' ? { sessionId: tasks.get(node.id)!.sessionId } : {}), ...(link === 'node' ? { linkNodeId: node.id } : {}), kind: 'input', source: 'app', origin: 'test', message: 'Input', textAuthor: 'app' });
  expect(await look(node.id), 'inbox reference keeps match').toEqual({ kept: 'quiet' });
});

it('checks current session status even with an old time row', async () => {
  const parent = folder(); const session = await sessions.create({ folderId: parent.id, cwd: root }); const node = leaf(parent.id, 'claude-session', session.id); age(node.id);
  expect(await look(node.id, 'ended-session'), 'live session excluded despite old row').toBeUndefined();
  sessions.exit(session.id, 0); expect(await look(node.id, 'ended-session'), 'ended session matches').toHaveProperty('match');
});

it('requires complete task paths and handles absent worktrees by subject', async () => {
  const node = task();
  db.prepare('UPDATE task_starts SET repo_path = NULL WHERE folder_id = ?').run(node.id);
  expect(await look(node.id), 'half path record kept').toEqual({ kept: 'clean' });
  db.prepare('UPDATE task_starts SET repo_path = ? WHERE folder_id = ?').run(root, node.id);
  vi.mocked(deps.worktrees.exists).mockResolvedValue(false);
  expect(await look(node.id, 'merged-worktree'), 'absent worktree cannot merge cleanup').toBeUndefined();
  expect(await look(node.id, 'empty-task-folder'), 'absent worktree allows empty folder cleanup').toHaveProperty('match');
  vi.mocked(deps.worktrees.exists).mockRejectedValue(Error('denied'));
  expect(await look(node.id), 'filesystem failure keeps match').toEqual({ kept: 'clean' });
});

it('scopes and sorts candidates and reads pull request references', () => {
  const first = task(false), second = task(false), parent = folder();
  tree.move(second.id, { parentId: parent.id });
  db.prepare('UPDATE janitor_since SET since = ? WHERE node_id = ?').run('2026-11-01T00:00:00Z', second.id);
  expect(matches.candidates({ subject: 'finished-task', folderId: null, afterDays: 7 }), 'oldest match first').toEqual([second.id, first.id]);
  expect(matches.candidates({ subject: 'finished-task', folderId: parent.id, afterDays: 7 }), 'scope narrows candidates').toEqual([second.id]);
  expect(matches.refs([first.id, second.id]), 'references deduplicated').toEqual([tasks.get(first.id)!.sourceRef]);
});

it('protects kept descendants and swarm folders', async () => {
  const node = task(); const child = leaf(node.id, 'browser-tab'); facts.keep([child.id]);
  expect(await look(node.id), 'kept descendant protects root').toEqual({ kept: 'protected' }); facts.unkeep([child.id]);
  vi.spyOn(deps.swarms, 'swarms').mockReturnValue([{ id: 'swarm', folder_id: node.id, repo_path: null } as ReturnType<SwarmStore['swarms']>[number]]);
  expect(await look(node.id), 'swarm owns folder').toEqual({ kept: 'quiet' });
});
it('queries live views only for browser leaves in the actual removal list', () => {
 const tab = leaf(null, 'browser-tab', 'tab');
 const session = leaf(null, 'claude-session', 'session');
 deps.hasView = vi.fn(() => true);
 const candidate = { nodeId: tab.id, removes: [tab.id, session.id], since };
 expect(matches.needsCard(candidate), 'standalone live browser view requires card').toBe('live-view');
 expect(matches.liveViewNodeIds(candidate), 'capture browser leaves only').toEqual([tab.id]);
 expect(matches.needsCard({ ...candidate, removes: [session.id] }), 'non-browser node is not a view').toBeUndefined();
 deps.hasView = () => false;
 expect(matches.needsCard(candidate), 'closed browser view is eligible').toBeUndefined();
});
