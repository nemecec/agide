import { afterEach, describe, expect, it } from 'vitest';
import { SqliteBaseChecks } from '../base/SqliteBaseChecks';
import { SqliteCaptureState } from '../capture/captureState';
import { policySnapshot } from '../fakes/fixtures';
import { sqliteHarness } from './sqliteHarness';

const handles: ReturnType<typeof sqliteHarness>[] = [];
afterEach(() => { for (const h of handles.splice(0)) h.close(); });
function setup() {
  const h = sqliteHarness(); handles.push(h); const policy = policySnapshot(); h.store.putPolicy(policy);
  h.db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
  return { ...h, policy };
}
const at = '2026-11-21T00:00:00.000Z';
describe('damaged recovery records', () => {
  it.each(['{', 'null', '{}', '[1]'])('does not make a green base from unreadable check ids %s', ids => {
    const { db, store, policy } = setup();
    db.prepare('INSERT INTO review_base_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('job', 'sw1', policy.baseCommit, policy.hash, 'swarm_start', 'green', ids, at, at);
    const bases = new SqliteBaseChecks({ db, store, clock: () => at, runner: { runBase: async () => { throw new Error('unexpected runner'); } } });
    expect(bases.verdict(policy.baseCommit, policy.hash).state).not.toBe('green');
    expect(bases.decided(policy.baseCommit, policy.hash).state).not.toBe('green');
    expect(db.prepare('SELECT check_ids FROM review_base_jobs').get()?.['check_ids']).toBe(ids);
  });
  it('isolates a damaged pending job and reads an older snapshot without accepted ref changes', () => {
    const { db, policy } = setup(); const state = new SqliteCaptureState(db);
    const job = { id: 'bad', swarmId: 'sw1', agent: 'worker', sessionId: 'session', trigger: 'removal' as const, state: 'pending' as const, changesetId: null, error: null, createdAt: at, endedAt: null };
    state.putJob(job); state.putJob({ ...job, id: 'good' });
    db.prepare("UPDATE review_capture_jobs SET trigger = 'future' WHERE id = 'bad'").run();
    expect(state.pendingJobs().map(row => row.id)).toEqual(['good']);
    const snapshot = { swarmId: 'sw1', commonDir: '/repo/.git', configHash: 'c', hooksHash: 'h', infoAttributesHash: 'i', refs: { 'refs/heads/main': 'tip' }, userConfigHash: 'u', policyHash: policy.hash, baseDiffers: false, armedAccepted: null, createdAt: at };
    state.putSnapshot(snapshot);
    db.prepare('UPDATE review_repo_snapshots SET refs = ?').run(JSON.stringify({ refs: snapshot.refs, armedAccepted: null }));
    expect(state.snapshot('sw1')).toEqual({ ...snapshot, refsAccepted: [] });
    for (const value of ['{', 'null', '{}', '{"refs":[],"armedAccepted":null}']) {
      db.prepare('UPDATE review_repo_snapshots SET refs = ?').run(value);
      expect(state.snapshot('sw1')).toBeUndefined();
      expect(db.prepare('SELECT refs FROM review_repo_snapshots').get()?.['refs']).toBe(value);
    }
  });
});

const baseCheck = (policy: ReturnType<typeof policySnapshot>) => ({ id: 'base', changesetId: null, target: 'base' as const, commitId: policy.baseCommit, policyHash: policy.hash, command: ['test'], outcome: 'passed' as const, notRunReason: null, exitCode: 0, signal: null, durationMs: 1, outputPath: null, outputTail: null, truncated: false, startedAt: at, endedAt: at });

it('does not fall back to an older green job, and runs an open job that cannot be read again when its base is asked for', async () => {
  const { db, store, policy } = setup();
  const insert = db.prepare('INSERT INTO review_base_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  store.putCheck(baseCheck(policy));
  insert.run('old', 'sw1', policy.baseCommit, policy.hash, 'swarm_start', 'green', '["base"]', at, at);
  insert.run('bad', 'sw1', policy.baseCommit, policy.hash, 'future', 'future', '{', 'yesterday', null);
  const bases = new SqliteBaseChecks({ db, store, clock: () => at, runner: { runBase: async () => ({ check: { ...baseCheck(policy), id: 'again' } }) } });
  expect([bases.verdict(policy.baseCommit, policy.hash).state, bases.decided(policy.baseCommit, policy.hash).state, bases.verdictsOfCommit(policy.baseCommit)[0]?.state], 'the newer job may have said anything').toEqual(['unknown', 'unknown', 'unknown']);
  expect(db.prepare("SELECT state, check_ids FROM review_base_jobs WHERE id = 'bad'").get(), 'a start leaves the row').toMatchObject({ state: 'future', check_ids: '{' });
  const job = bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: policy.baseCommit, policyHash: policy.hash, policy: policy.effective, trigger: 'user' });
  expect(job, 'the same job, with the values of the request').toMatchObject({ id: 'bad', trigger: 'user', requestedAt: at });
  const verdict = await bases.await(policy.baseCommit, policy.hash, new AbortController().signal);
  expect([verdict.state, verdict.job?.checkIds], 'it ran').toEqual(['green', ['again']]);
});

it('lets a later job decide the base after one that cannot be read', () => {
  const { db, store, policy } = setup();
  const insert = db.prepare('INSERT INTO review_base_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  store.putCheck(baseCheck(policy));
  insert.run('bad', 'sw1', policy.baseCommit, policy.hash, 'swarm_start', 'red', '[]', 'yesterday', at);
  const bases = new SqliteBaseChecks({ db, store, clock: () => at, runner: { runBase: async () => { throw new Error('unexpected runner'); } } });
  expect(bases.verdict(policy.baseCommit, policy.hash).state, 'the time of the job is no time').toBe('unknown');
  insert.run('new', 'sw1', policy.baseCommit, policy.hash, 'user', 'green', '["base"]', at, at);
  expect([bases.verdict(policy.baseCommit, policy.hash).state, bases.decided(policy.baseCommit, policy.hash).state, bases.verdictsOfCommit(policy.baseCommit)[0]?.state], 'the newest job is green').toEqual(['green', 'green', 'green']);
});

it('does not trust a green job whose deciding check is absent', () => {
  const { db, store, policy } = setup();
  db.prepare('INSERT INTO review_base_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('missing', 'sw1', policy.baseCommit, policy.hash, 'swarm_start', 'green', '["absent"]', at, at);
  const bases = new SqliteBaseChecks({ db, store, clock: () => at, runner: { runBase: async () => { throw new Error('unexpected runner'); } } });
  expect(bases.verdict(policy.baseCommit, policy.hash).state).toBe('unknown');
});
