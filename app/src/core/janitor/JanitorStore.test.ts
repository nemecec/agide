import { afterEach, describe, expect, it } from 'vitest';
import { openStore, migrate, type Database } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { TaskStartStore } from '../tasks/TaskStartStore';
import { SqliteTabStore } from '../browser/SqliteBrowserStore';
import type { SessionInfo, SessionStatus } from '../session/types';
import { payloadSchemas } from '../proposals/schemas';
import { JanitorStore } from './JanitorStore';
import { JANITOR_MODULE, janitorMigrations } from './janitorMigrations';
const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
function rig() {
  const db = openStore(':memory:');
  dbs.push(db);
  const tree = new SqliteTreeService(db);
  new TaskStartStore(db);
  const tabs = new SqliteTabStore(db);
  migrate(db, JANITOR_MODULE, janitorMigrations);
  let time = Date.parse('2026-01-01T00:00:00Z');
  let status: SessionStatus = 'exited';
  const sessions = {
    get: (id: string) => id === 's' ? {
      id,
      status
    } as SessionInfo : undefined
  };
  const deps = {
    db,
    tree,
    tabs,
    sessions,
    now: () => new Date(time)
  };
  const store = new JanitorStore(deps);
  tree.subscribe(e => store.onTree(e));
  return {
    ...deps,
    store,
    restart: () => new JanitorStore(deps),
    advance: () => {
      time += 86400000;
    },
    status: (next: SessionStatus) => {
      const previous = status;
      status = next;
      store.onSession({
        type: 'session.status_changed',
        previous,
        session: sessions.get('s')!
      });
    }
  };
}
describe('JanitorStore', () => {
  it('preserves times over refresh and restart, resets after a failed resume and a parent move', () => {
    const r = rig();
    const folder = r.tree.createFolder({
      title: 'Folder',
      titleSource: 'user'
    });
    const leaf = r.tree.createLeaf({
      parentId: folder.id,
      title: 'Session',
      titleSource: 'app',
      surfaceType: 'claude-session',
      surfaceId: 's'
    });
    const first = r.store.since(leaf.id, 'ended');
    r.advance();
    r.store.refresh();
    expect(r.restart().since(leaf.id, 'ended'), 'restart keeps the observed end').toBe(first);
    r.tree.move(leaf.id, {
      parentId: folder.id,
      index: 0
    });
    expect(r.store.since(leaf.id, 'ended'), 'reordering keeps the end').toBe(first);
    r.status('starting');
    expect(r.store.since(leaf.id, 'ended'), 'resume removes the end').toBeUndefined();
    r.status('exited');
    const resumed = r.store.since(leaf.id, 'ended');
    expect(resumed, 'failed resume starts a new end').not.toBe(first);
    r.advance();
    r.tree.move(folder.id, {
      parentId: r.tree.createFolder({
        title: 'Outer',
        titleSource: 'user'
      }).id
    });
    expect(r.store.since(leaf.id, 'ended'), 'moving an ancestor resets descendants').not.toBe(resumed);
  });
  it('tracks empty task folders and ended task sessions, and keeps missing nodes harmlessly', () => {
    const r = rig();
    const folder = r.tree.createFolder({
      title: 'Task',
      titleSource: 'app'
    });
    r.db.prepare("INSERT INTO task_starts (folder_id, source_kind, source_ref, session_id, permission_mode, started_by, created_at) VALUES (?, 'prompt', '', 's', 'default', 'user', ?)").run(folder.id, r.now().toISOString());
    r.store.refresh();
    const empty = r.store.since(folder.id, 'empty');
    expect(r.store.since(folder.id, 'ended'), 'task session end is observed').toBe(empty);
    const child = r.tree.createFolder({
      title: 'Child',
      titleSource: 'user',
      parentId: folder.id
    });
    expect(r.store.since(folder.id, 'empty'), 'a child ends the empty state').toBeUndefined();
    r.advance();
    r.tree.remove(child.id);
    expect(r.store.since(folder.id, 'empty'), 'empty state starts again').not.toBe(empty);
    r.db.exec('BEGIN');
    r.store.keep([folder.id, 'gone', folder.id]);
    r.db.exec('COMMIT');
    expect(r.store.kept(), 'keep joins the proposal transaction and ignores missing ids').toEqual([folder.id]);
    expect(r.store.unkeep([folder.id, 'gone']), 'unkeep counts existing rows').toBe(1);
  });
  it('stores ordered rules and cascades a rule with its folder', () => {
    const r = rig();
    const folder = r.tree.createFolder({
      title: 'Rule',
      titleSource: 'user'
    });
    const rule = r.store.add({
      subject: 'ended-session',
      folderId: folder.id,
      afterDays: 3
    }, 'user');
    expect(rule, 'new rules require a card').toMatchObject({
      enabled: true,
      approval: 'ask',
      rank: 0
    });
    r.store.update(rule.id, {
      afterDays: 7
    });
    r.store.setEnabled(rule.id, false);
    expect(r.store.rules()[0], 'rule edits persist').toMatchObject({
      afterDays: 7,
      enabled: false
    });
    r.tree.remove(folder.id);
    expect(r.store.rules(), 'folder removal cascades its rule').toEqual([]);
    expect(() => r.store.update(rule.id, {}), 'unknown rule edits fail').toThrow('No such cleanup rule');
  });
  it('tracks agent tabs and excludes user tabs, preserving time across renames', () => {
    const r = rig();
    const agent = r.tree.createLeaf({
      parentId: null,
      title: 'Agent tab',
      titleSource: 'app',
      surfaceType: 'browser-tab',
      surfaceId: 'agent-tab'
    });
    const user = r.tree.createLeaf({
      parentId: null,
      title: 'User tab',
      titleSource: 'user',
      surfaceType: 'browser-tab',
      surfaceId: 'user-tab'
    });
    const state = {
      url: 'about:blank',
      title: '',
      service: 'web' as const,
      observe: 'off' as const,
      tabNumber: 1,
      zoom: 1
    };
    r.tabs.save(agent.id, 'agent-tab', {
      ...state,
      createdBy: 's'
    });
    r.tabs.save(user.id, 'user-tab', {
      ...state,
      createdBy: 'user'
    });
    r.store.refresh();
    const since = r.store.since(agent.id, 'ended');
    expect(since, 'ended creator starts the tab time').toBeDefined();
    expect(r.store.since(user.id, 'ended'), 'user tab gets no end time').toBeUndefined();
    r.advance();
    r.tree.rename(agent.id, 'Renamed', 'user');
    expect(r.store.since(agent.id, 'ended'), 'rename preserves time').toBe(since);
    r.status('starting');
    expect(r.store.since(agent.id, 'ended'), 'creator resume clears tab time').toBeUndefined();
  });
  it('requires identity and round trips cleanup payloads', () => {
    const worktree = {
      path: '/temporary/task',
      branch: 'task',
      deletesBranch: false,
      ignored: [],
      listedAt: '2026-01-01',
      identity: JSON.stringify([1, 2, 3])
    };
    const payload = {
      ruleId: 'rule',
      subject: 'finished-task',
      folderId: null,
      afterDays: 1,
      matches: [{
        nodeId: 'task',
        removes: ['task'],
        since: '2026-01-01',
        worktree
      }]
    };
    expect(payloadSchemas.cleanup.parse(JSON.parse(JSON.stringify(payload))), 'payload survives storage').toEqual(payload);
    const {
      identity: _identity,
      ...missing
    } = worktree;
    expect(payloadSchemas.cleanup.safeParse({
      ...payload,
      matches: [{
        ...payload.matches[0],
        worktree: missing
      }]
    }).success, 'missing identity refuses approval').toBe(false);
  });
});
it('retains removal rows across starts until explicitly cleared', () => {
  const r = rig();
  const path = '/temporary/removed-worktree';
  r.store.beginRemoval(path);
  expect(r.db.prepare('SELECT * FROM janitor_removals').all(), 'recovery stores only the path').toEqual([{ path }]);
  expect(r.store.recoverRemovals(), 'first start reads the hold').toEqual([{ path }]);
  expect(r.restart().recoverRemovals(), 'next start reads the same hold').toEqual([{ path }]);
  r.store.endRemoval(path);
  expect(r.restart().recoverRemovals(), 'completed removal has no recovery').toEqual([]);
});
it('requires an explicit user grant, resets scope edits and invalidates every successful edit', () => {
 const r = rig(); const scope = { subject: 'ended-session' as const, folderId: null, afterDays: 1 };
 const ask = r.store.add(scope, 'user');
 expect(ask.approval, 'default asks').toBe('ask');
 expect(() => r.store.add(scope, 'assistant_proposal', 'always'), 'internal assistant forgery refused').toThrow();
 const rule = r.store.add(scope, 'user', 'always');
 expect(r.store.revision(rule.id), 'initial revision').toBe(0);
 expect(r.store.update(rule.id, {}).approval, 'no scope change preserves grant').toBe('always');
 expect(r.store.update(rule.id, { afterDays: 2 }).approval, 'scope changes revoke grant').toBe('ask');
 expect(() => r.store.update(rule.id, { afterDays: 3, approval: 'always' }), 'partial regrant refused').toThrow('Read the complete rule');
 expect(r.store.revision(rule.id), 'refusal leaves revision').toBe(2);
 expect(r.store.update(rule.id, { afterDays: 3, folderId: null, approval: 'always' }).approval, 'complete regrant accepted').toBe('always');
 r.store.setEnabled(rule.id, false); r.store.setEnabled(rule.id, true);
 expect(r.store.revision(rule.id), 'off/on never revives old revision').toBe(5);
 const payload = { ...scope, ruleId: rule.id, matches: [] };
 expect(r.store.always(payload), 'old days cannot grant').toBe(false);
 expect(r.store.always({ ...payload, afterDays: 3 }), 'exact scope grants').toBe(true);
 r.store.setEnabled(rule.id, false);
 expect(r.store.always({ ...payload, afterDays: 3 }), 'disabled stays disabled').toBe(false);
 r.store.delete(rule.id);
 expect(r.store.always(payload), 'deleted rule stays absent').toBe(false);
});
it('failed SQL changes neither standing mode nor revision', () => {
 const r = rig(); const rule = r.store.add({ subject: 'ended-session', folderId: null, afterDays: 1 }, 'user', 'always');
 expect(() => r.store.update(rule.id, { afterDays: 0 }), 'SQL constraint refuses invalid days').toThrow();
 expect(r.store.rule(rule.id)?.approval, 'failed update retains original mode').toBe('always');
 expect(r.store.revision(rule.id), 'failed update retains revision').toBe(0);
});
