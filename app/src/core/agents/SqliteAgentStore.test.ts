import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrate, openStore } from '../store/Store';
import { describeAgentStoreContract } from './agentStoreContract';
import { SqliteAgentStore } from './SqliteAgentStore';
import { repairAfterRestart } from './restore';
import type { AgentRef } from './types';

const treeTables = (db: ReturnType<typeof openStore>): void => {
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  db.exec("INSERT INTO tree_nodes (id) VALUES ('f1')");
};

const memoryStore = (now: () => number) => {
  const db = openStore(':memory:');
  treeTables(db);
  return new SqliteAgentStore(db, () => ({ projectDir: '/work', folderId: 'f1' }), now);
};

describeAgentStoreContract('SqliteAgentStore', memoryStore);

const ref = (agentKey: string): AgentRef => ({ sessionId: 's1', agentKey });

describe('SqliteAgentStore persistence', () => {
  const T = '2026-11-17T10:00:00.000Z';

  function twoRuns() {
    const db = openStore(':memory:');
    treeTables(db);
    const context = () => ({ projectDir: '/work', folderId: 'f1' });
    return { db, open: () => new SqliteAgentStore(db, context) };
  }

  it('cuts a long description at a whole character', () => {
    const { open } = twoRuns();
    const first = open();
    first.apply({ kind: 'started', ref: ref('a1'), at: T, agentId: 'a1', agentType: 'general-purpose', description: `a${'🚀'.repeat(300)}` });
    first.dispose();
    const second = open();
    expect(second.get(ref('a1'))?.description, 'the restored description').toBe(`a${'🚀'.repeat(199)}`);
    second.dispose();
  });

  it('writes rows and loads them, with state, outcome, tokens and folder, in a later run', () => {
    const { db, open } = twoRuns();
    const first = open();
    first.apply({ kind: 'started', ref: ref('a1'), at: T, agentId: 'a1', agentType: 'general-purpose', description: 'Read files' });
    first.apply({ kind: 'usage', ref: ref('a1'), at: T, messageId: 'm1', usage: { input: 5, output: 7, cacheWrite5m: 3, cacheWrite1h: 2, cacheRead: 11 } });
    first.apply({ kind: 'ended', ref: ref('a1'), at: '2026-11-17T10:01:00.000Z', outcome: 'failed', basis: 'derived', summary: 'broke' });
    first.dispose();

    const row = db.prepare('SELECT state, outcome, outcome_basis, folder_id, project_dir, cache_write_tokens FROM agents').get() as Record<string, unknown>;
    expect(row, 'saved row').toEqual({ state: 'failed', outcome: 'failed', outcome_basis: 'derived', folder_id: 'f1', project_dir: '/work', cache_write_tokens: 5 });

    const second = open();
    expect(second.get(ref('a1')), 'restored record').toMatchObject({ state: 'failed', outcome: 'failed', outcomeBasis: 'derived', summary: 'broke', description: 'Read files', tokens: { input: 5, output: 7, cacheRead: 11 } });
    expect(second.sessionContext('s1'), 'folder kept for history').toEqual({ projectDir: '/work', folderId: 'f1' });
    second.dispose();
  });

  it('ends rows left running by the earlier run as lost, or completed when the agent finished', () => {
    const { open } = twoRuns();
    const first = open();
    first.apply({ kind: 'started', ref: ref('a1'), at: T });
    first.apply({ kind: 'started', ref: ref('a2'), at: T });
    first.dispose();

    const second = open();
    expect(second.get(ref('a1'))?.state, 'still running after load').toBe('running');
    repairAfterRestart(second, T, (record) => record.ref.agentKey === 'a2');
    expect(second.get(ref('a1')), 'lost').toMatchObject({ state: 'failed', outcome: 'lost', outcomeBasis: 'derived' });
    expect(second.get(ref('a2')), 'finished').toMatchObject({ state: 'done', outcome: 'completed' });
    second.dispose();
  });

  it('keeps a revived agent running in the saved row and removes a deleted row', () => {
    const { db, open } = twoRuns();
    const store = open();
    store.apply({ kind: 'started', ref: ref('a1'), at: T });
    store.apply({ kind: 'ended', ref: ref('a1'), at: T, outcome: 'completed', basis: 'derived' });
    store.apply({ kind: 'started', ref: ref('a1'), at: T });
    store.flush();
    expect(db.prepare('SELECT state, ended_at FROM agents').get(), 'revived row').toEqual({ state: 'running', ended_at: null });
    store.remove(ref('a1'));
    expect(db.prepare('SELECT count(*) AS n FROM agents').get(), 'row deleted').toEqual({ n: 0 });
    store.dispose();
  });

  it('saves a workflow agent with texts over the column limits, and loads it under its key with its place in the workflow', () => {
    const { open } = twoRuns();
    const first = open();
    const long = 'x'.repeat(3000);
    first.apply({ kind: 'started', ref: ref('wf:w1:2'), at: T, agentType: long, description: long, workflow: { taskId: 'w1', index: 2, label: long, phase: long } });
    first.apply({ kind: 'ended', ref: ref('wf:w1:2'), at: T, outcome: 'completed', basis: 'reported', summary: long });
    first.dispose();

    const second = open();
    expect(second.get(ref('wf:w1:2')), 'each text cut to its limit').toMatchObject({
      state: 'done',
      agentType: 'x'.repeat(120),
      description: 'x'.repeat(400),
      summary: 'x'.repeat(2000),
      workflow: { taskId: 'w1', index: 2, label: 'x'.repeat(120), phase: 'x'.repeat(120) },
    });
    second.dispose();
  });

  it('keeps the folder of a session that is gone when the restart ends its agents', () => {
    const { db, open } = twoRuns();
    const first = open();
    first.apply({ kind: 'started', ref: ref('a1'), at: T });
    first.dispose();
    const second = new SqliteAgentStore(db, () => undefined);
    repairAfterRestart(second, T, () => false);
    second.dispose();
    expect(db.prepare('SELECT state, folder_id FROM agents').get()).toEqual({ state: 'failed', folder_id: 'f1' });
  });

  it('keeps the time of an end through a restart when usage was read after it', () => {
    const { open } = twoRuns();
    const first = open();
    first.apply({ kind: 'started', ref: ref('a1'), at: T });
    first.apply({ kind: 'ended', ref: ref('a1'), at: '2026-11-17T10:01:00.000Z', outcome: 'completed', basis: 'derived' });
    first.apply({ kind: 'usage', ref: ref('a1'), at: '2026-11-17T10:02:00.000Z', messageId: 'm1', usage: { input: 1, output: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 } });
    first.dispose();
    const second = open();
    expect(second.get(ref('a1'))?.endedAt).toBe('2026-11-17T10:01:00.000Z');
    second.dispose();
  });

  it('counts the transcript of an agent once when a resumed session reads it again after a restart', () => {
    const { open } = twoRuns();
    const usage = (key: string, messageId: string, output: number) => ({ kind: 'usage' as const, ref: ref(key), at: T, messageId, usage: { input: 1, output, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 } });
    const first = open();
    for (const key of ['a1', 'session']) {
      first.apply({ kind: 'started', ref: ref(key), at: T });
      first.apply(usage(key, 'm1', 100));
      first.apply(usage(key, 'm2', 50));
    }
    first.dispose();

    const second = open();
    for (const message of [usage('a1', 'm1', 100), usage('a1', 'm2', 50), usage('a1', 'm3', 7)]) second.apply(message);
    expect(second.get(ref('a1'))?.tokens, 'the whole transcript, with its new message').toMatchObject({ input: 3, output: 157 });
    second.apply(usage('session', 'm3', 7));
    expect(second.get(ref('session'))?.tokens, 'a process of the app reports only new messages').toMatchObject({ input: 3, output: 157 });
    second.dispose();
    expect(open().get(ref('a1'))?.tokens, 'saved').toMatchObject({ input: 3, output: 157 });
  });

  describe('between two flushes', () => {
    afterEach(() => vi.useRealTimers());

    it('writes each round of changes by itself soon after it', () => {
      vi.useFakeTimers();
      const { db, open } = twoRuns();
      const store = open();
      const state = () => db.prepare('SELECT state FROM agents').get();
      store.apply({ kind: 'started', ref: ref('a1'), at: T });
      expect(state(), 'gathered first').toBeUndefined();
      vi.advanceTimersByTime(500);
      expect(state(), 'the start').toEqual({ state: 'running' });
      store.apply({ kind: 'ended', ref: ref('a1'), at: T, outcome: 'completed', basis: 'derived' });
      vi.advanceTimersByTime(500);
      expect(state(), 'the end').toEqual({ state: 'done' });
      store.dispose();
    });
  });

  it('saves an unknown folder as no folder, and the schema refuses an app-started row with an agent key', () => {
    const db = openStore(':memory:');
    treeTables(db);
    const store = new SqliteAgentStore(db, () => ({ projectDir: '/w', folderId: 'gone' }));
    store.apply({ kind: 'started', ref: ref('a1'), at: T });
    store.flush();
    expect(db.prepare('SELECT folder_id FROM agents').get(), 'folder cleared').toEqual({ folder_id: null });
    expect(() => db.prepare("UPDATE agents SET origin = 'app-started'").run(), 'origin and key must agree').toThrow();
    store.dispose();
  });

  it('restores oversized SQL counts and keeps neighbours of negative rows', () => {
    const { db, open } = twoRuns();
    const first = open();
    for (const key of ['bad', 'good']) {
      first.apply({ kind: 'started', ref: ref(key), at: T });
      first.apply({ kind: 'usage', ref: ref(key), at: T, messageId: key, usage: { input: key === 'bad' ? -5 : 12, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 } });
    }
    first.dispose();
    expect(db.prepare('SELECT input_tokens FROM agents ORDER BY id').all(), 'both rows saved safely').toEqual([{ input_tokens: 0 }, { input_tokens: 12 }]);
    db.exec("UPDATE agents SET input_tokens = 1000000000000000000, workflow_index = 1000000000000000000 WHERE agent_key = 'bad'");
    const second = open();
    expect(second.get(ref('bad'))?.tokens.input, 'old database loads safely').toBe(Number.MAX_SAFE_INTEGER);
    expect(second.get(ref('good'))?.tokens.input, 'neighbour survives restart').toBe(12);
    second.dispose();
  });

  it('migrates twice without error', () => {
    const db = openStore(':memory:');
    treeTables(db);
    new SqliteAgentStore(db, () => undefined).dispose();
    expect(() => migrate(db, 'agents', [{ version: 1, sql: 'SELECT 1' }]), 'second run is a no-op').not.toThrow();
  });
});

it('keeps replayed transcript totals stable and adds new stream tokens across restarts', () => {
  const db = openStore(':memory:'); treeTables(db);
  const at = new Date().toISOString();
  for (let run = 0; run < 3; run++) {
    const store = new SqliteAgentStore(db, () => undefined, Date.now, () => 0.25);
    for (const agentKey of ['a', 'session']) {
      const ref = { sessionId: 's', agentKey };
      store.apply({ kind: 'started', ref, at });
      store.apply({ kind: 'usage', ref, at, messageId: 'm', usage: { input: 100, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 } });
    }
    expect(store.get({ sessionId: 's', agentKey: 'a' })?.tokens.input, 'replayed tokens stay stable').toBe(100);
    expect(store.get({ sessionId: 's', agentKey: 'session' })?.tokens.input, 'stream adds new messages').toBe((run + 1) * 100);
    if (run) expect(store.get({ sessionId: 's', agentKey: 'a' })?.costUsd, 'saved price survives').toBe(0.25);
    store.dispose();
  }
  db.close();
});

it('retries failed rows without losing their neighbours', () => {
  const db = openStore(':memory:'); treeTables(db);
  const store = new SqliteAgentStore(db, () => undefined);
  const at = new Date().toISOString();
  for (const agentKey of ['bad', 'good']) store.apply({ kind: 'started', ref: { sessionId: 's', agentKey }, at });
  db.exec("CREATE TRIGGER reject_bad BEFORE INSERT ON agents WHEN NEW.agent_key = 'bad' BEGIN SELECT RAISE(FAIL, 'injected'); END");
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  store.flush();
  expect(db.prepare('SELECT agent_key FROM agents').all(), 'good row survives neighbour failure').toEqual([{ agent_key: 'good' }]);
  db.exec('DROP TRIGGER reject_bad'); store.flush();
  expect(db.prepare('SELECT count(*) AS n FROM agents').get(), 'failed row retried').toEqual({ n: 2 });
  store.dispose(); db.close(); log.mockRestore();
});
