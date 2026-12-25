import { describe, expect, it } from 'vitest';
import { migrate, openStore } from '../store/index';
import { TaskStartStore } from './TaskStartStore';
import type { TaskStartRecord } from './types';

const record = (sessionId: string, folderId = `folder-${sessionId}`): TaskStartRecord => ({
  folderId,
  sourceKind: 'prompt',
  sourceRef: 'Check the build',
  sessionId,
  permissionMode: 'default',
  createdAt: '2026-12-06T10:00:00.000Z',
});

describe('TaskStartStore', () => {
  it('names the agent session that started a session, and none for a start by the user or an unknown session', () => {
    const store = new TaskStartStore(openStore(':memory:'));
    store.insert(record('child'), { kind: 'agent', sessionId: 'starter', spawnDepth: 2 });
    store.insert(record('mine'), { kind: 'user' });
    expect(store.startedBy('child'), 'a session an agent started').toBe('starter');
    expect(store.startedBy('mine'), 'a session the user started').toBeUndefined();
    expect(store.startedBy('ghost'), 'a session no task start created').toBeUndefined();
    expect(store.depthOf('child'), 'the spawn depth of the agent start').toBe(2);
    expect(store.depthOf('mine'), 'the spawn depth of a start by the user').toBe(0);
    expect(store.agentSessionIds(), 'the sessions agents started').toEqual(['child']);
  });

  it('gives the start of a folder with who made it, and nothing for a folder no start created', () => {
    const store = new TaskStartStore(openStore(':memory:'));
    const mine: TaskStartRecord = { ...record('mine'), sourceKind: 'pull-request', sourceRef: 'acme/api#42', worktreePath: '/work/api-42', branch: 'fix' };
    store.insert(mine, { kind: 'user' });
    store.insert(record('child'), { kind: 'agent', sessionId: 'starter', spawnDepth: 1 });
    expect(store.startOf('folder-mine'), 'a start by the user').toEqual({ record: mine, startedBy: 'user' });
    expect(store.startOf('folder-child'), 'a start by an agent').toEqual({ record: record('child'), startedBy: 'agent' });
    expect(store.startOf('mine'), 'a session id in place of a folder').toBeUndefined();
  });

  it('names each pull request and Jira issue the user started once, and none of a prompt or of an agent', () => {
    const store = new TaskStartStore(openStore(':memory:'));
    const user = { kind: 'user' } as const;
    const agent = { kind: 'agent', sessionId: 'starter', spawnDepth: 0 } as const;
    expect(store.userReferences(), 'no starts yet').toEqual([]);
    store.insert({ ...record('s1'), sourceKind: 'pull-request', sourceRef: 'acme/api#42' }, user);
    store.insert({ ...record('s2'), sourceKind: 'pull-request', sourceRef: 'acme/api#42' }, user);
    store.insert({ ...record('s3'), sourceKind: 'jira', sourceRef: 'OPS-7' }, user);
    store.insert({ ...record('s4'), sourceKind: 'prompt', sourceRef: 'acme/secret#1' }, user);
    store.insert({ ...record('s5'), sourceKind: 'pull-request', sourceRef: 'agent/choice#1' }, agent);
    store.insert({ ...record('s6'), sourceKind: 'jira', sourceRef: 'AGENT-1' }, agent);
    expect(store.userReferences(), 'the references of the user').toEqual([
      { sourceKind: 'jira', sourceRef: 'OPS-7' },
      { sourceKind: 'pull-request', sourceRef: 'acme/api#42' },
    ]);
  });

  it('adds the starting session in migration 3 and keeps the rows of version 2 with none', () => {
    const db = openStore(':memory:');
    migrate(db, 'taskstart', [
      {
        version: 1,
        sql: `CREATE TABLE task_starts (folder_id TEXT PRIMARY KEY, source_kind TEXT NOT NULL, source_ref TEXT NOT NULL, repo_path TEXT, worktree_path TEXT,
          branch TEXT, base TEXT, session_id TEXT NOT NULL, permission_mode TEXT NOT NULL, started_by TEXT NOT NULL, created_at TEXT NOT NULL);
          CREATE INDEX task_starts_session ON task_starts (session_id);`,
      },
      { version: 2, sql: 'ALTER TABLE task_starts ADD COLUMN spawn_depth INTEGER NOT NULL DEFAULT 0;' },
    ]);
    db.prepare("INSERT INTO task_starts (folder_id, source_kind, source_ref, session_id, permission_mode, started_by, created_at) VALUES ('f', 'prompt', 'x', 'old', 'default', 'agent', '2026-12-01T00:00:00.000Z')").run();
    const store = new TaskStartStore(db);
    expect((db.prepare("SELECT version FROM schema_versions WHERE module = 'taskstart'").get() as { version: number }).version, 'the module version').toBe(3);
    expect(store.startedBy('old'), 'an agent start recorded before the column').toBeUndefined();
    expect(store.agentSessionIds(), 'the earlier agent start still counts for the cap').toEqual(['old']);
  });
});
