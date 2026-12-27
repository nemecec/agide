import { describe, expect, it, vi } from 'vitest';
import { openStore, migrate } from '../store/Store';
import { agentMigrations, AGENTS_MODULE } from './agentMigrations';
import { SqliteAgentStore } from './SqliteAgentStore';

const at = '2026-12-01T10:00:00.000Z';
function rig() {
  const db = openStore(':memory:');
  db.exec('CREATE TABLE tree_nodes (id TEXT PRIMARY KEY)');
  migrate(db, AGENTS_MODULE, agentMigrations);
  for (const key of ['bad', 'good']) db.prepare(`INSERT INTO agents
    (id, session_id, agent_key, origin, source, state, project_dir, started_at, updated_at, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens)
    VALUES (?, 's', ?, 'session-started', 'hook', 'running', '/repo', ?, ?, 1, 2, 3, 4)`).run(`s:${key}`, key, at, at);
  db.exec('PRAGMA ignore_check_constraints = ON');
  return db;
}

describe('damaged agent rows', () => {
  it('omits an unknown state, shows what the agent does in this run and keeps the row', () => {
    const db = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      db.prepare('UPDATE agents SET state = ? WHERE id = ?').run('private unknown', 's:bad');
      const before = db.prepare('SELECT * FROM agents WHERE id = ?').get('s:bad');
      const store = new SqliteAgentStore(db, () => undefined, () => 0);
      expect(store.list().map((row) => row.ref.agentKey)).toEqual(['good']);
      store.apply({ kind: 'started', ref: { sessionId: 's', agentKey: 'bad' }, at });
      expect(store.get({ sessionId: 's', agentKey: 'bad' })?.state, 'the agent runs in front of the user').toBe('running');
      store.dispose();
      expect(db.prepare('SELECT * FROM agents WHERE id = ?').get('s:bad')).toEqual(before);
      expect(warn.mock.calls).toEqual([['Invalid stored agent', 's:bad']]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it.each(['input_tokens', 'output_tokens', 'cache_write_tokens', 'cache_read_tokens'])('counts a nonnumber in %s as zero, keeps it on disk and saves the end of the agent', (column) => {
    const db = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      db.prepare(`UPDATE agents SET ${column} = ? WHERE id = ?`).run('private damage', 's:bad');
      const store = new SqliteAgentStore(db, () => undefined, () => 0);
      const keys = { input_tokens: 'input', output_tokens: 'output', cache_write_tokens: 'cacheWrite5m', cache_read_tokens: 'cacheRead' } as const;
      expect(store.get({ sessionId: 's', agentKey: 'bad' })?.tokens).toEqual({ input: 1, output: 2, cacheWrite5m: 3, cacheWrite1h: 0, cacheRead: 4, [keys[column as keyof typeof keys]]: 0 });
      expect(store.get({ sessionId: 's', agentKey: 'good' })?.tokens).toEqual({ input: 1, output: 2, cacheWrite5m: 3, cacheWrite1h: 0, cacheRead: 4 });
      for (const agentKey of ['bad', 'good']) store.apply({ kind: 'ended', ref: { sessionId: 's', agentKey }, at, outcome: 'lost', basis: 'derived' });
      store.dispose();
      expect(db.prepare(`SELECT state, ended_at, ${column} AS amount FROM agents WHERE id = ?`).get('s:bad')).toEqual({ state: 'failed', ended_at: at, amount: 'private damage' });
      expect(warn.mock.calls).toEqual([['Invalid stored agent', 's:bad']]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it('reads a cost that is no number as no cost and keeps it on disk', () => {
    const db = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      db.prepare('UPDATE agents SET cost_usd = ? WHERE id = ?').run('private damage', 's:bad');
      db.prepare('UPDATE agents SET cost_usd = 0.5 WHERE id = ?').run('s:good');
      const store = new SqliteAgentStore(db, () => undefined, () => 0);
      expect(store.get({ sessionId: 's', agentKey: 'bad' })?.costUsd).toBeUndefined();
      expect(store.get({ sessionId: 's', agentKey: 'good' })?.costUsd).toBe(0.5);
      store.apply({ kind: 'progress', ref: { sessionId: 's', agentKey: 'bad' }, at });
      store.dispose();
      expect(db.prepare('SELECT cost_usd FROM agents WHERE id = ?').get('s:bad')?.cost_usd).toBe('private damage');
      expect(warn.mock.calls).toEqual([['Invalid stored agent', 's:bad']]);
    } finally { warn.mockRestore(); db.close(); }
  });
  it('ends the time of damaged rows with the time of the healthy ones', () => {
    const db = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      db.prepare("UPDATE agents SET state = 'done', outcome = 'completed', ended_at = ?, input_tokens = 'private damage' WHERE id = ?").run(at, 's:bad');
      db.prepare("INSERT INTO agents (id, session_id, agent_key, origin, source, state, project_dir, started_at, updated_at) VALUES ('s:odd', 's', 'odd', 'session-started', 'hook', 'private unknown', '/repo', ?, ?)").run(at, at);
      const store = new SqliteAgentStore(db, () => undefined, () => 0);
      expect(store.purgeExpired('2026-12-01T09:00:00.000Z'), 'before their time').toEqual([]);
      expect(store.purgeExpired('2026-12-02T10:00:00.000Z').map((ref) => ref.agentKey).sort()).toEqual(['bad', 'odd']);
      expect(store.purgeExpired('2026-12-02T10:00:00.000Z'), 'nothing is left for the next round').toEqual([]);
      expect(db.prepare('SELECT id FROM agents').all()).toEqual([{ id: 's:good' }]);
      store.dispose();
    } finally { warn.mockRestore(); db.close(); }
  });
  it('keeps an agent of an unknown state that ran after its row was written', () => {
    const db = rig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      db.prepare('UPDATE agents SET state = ? WHERE id = ?').run('private unknown', 's:bad');
      const store = new SqliteAgentStore(db, () => undefined, () => 0);
      const ref = { sessionId: 's', agentKey: 'bad' };
      store.apply({ kind: 'started', ref, at: '2026-12-20T10:00:00.000Z' });
      store.apply({ kind: 'ended', ref, at: '2026-12-20T11:00:00.000Z', outcome: 'completed', basis: 'reported' });
      expect(store.purgeExpired('2026-12-02T10:00:00.000Z'), 'its transcript copies stay').toEqual([]);
      expect(store.get(ref)?.state).toBe('done');
      expect(store.purgeExpired('2026-12-21T10:00:00.000Z'), 'its time has passed').toEqual([ref]);
      store.dispose();
    } finally { warn.mockRestore(); db.close(); }
  });
});
