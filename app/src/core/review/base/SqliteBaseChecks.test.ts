import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTrees } from '../../fixtures/tempTrees';
import type { SwarmId } from '../../swarm/types';
import { openStore, type Database } from '../../store/Store';
import { parsedRun, RecordingBaseline, ScriptedBaseRunner } from '../fakes/fakeBase';
import { policySnapshot, sha1Of, sha256Of } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import { SqliteChangesetStore } from '../store/SqliteChangesetStore';
import { sqliteHarness } from '../store/sqliteHarness';
import { describeBaseChecksContract, type BaseChecksHarness } from './baseChecksContract';
import { SqliteBaseChecks, type BaseChecksStore } from './SqliteBaseChecks';
import type { BaseRequest, BaseRunner } from './types';

const A = sha1Of('commit a');
const B = sha1Of('commit b');
const P1 = sha256Of('policy one');
const P2 = sha256Of('policy two');
const PLAIN = reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } });
const WITH_REPORTS = reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'], reports: { junit: ['reports/*.xml'] } } });
const SWARMS: readonly SwarmId[] = ['sw1', 'sw2', 'sw3'];
const T = '2026-11-28T09:00:00.000Z';
const never = (): AbortSignal => new AbortController().signal;

const dirs: string[] = [];
afterEach(() => {
  try {
    removeTrees(...dirs.splice(0));
  } finally {
    vi.restoreAllMocks();
  }
});

let tick = 0;
const clock = (): string => new Date(Date.UTC(2026, 10, 28, 10, 0, (tick += 1))).toISOString();

function seedSwarm(db: Database, id: SwarmId): void {
  db.prepare("INSERT OR IGNORE INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES (?, 0, '{}', 'running', 1, ?, ?)").run(id, T, T);
  db.prepare(
    `INSERT OR IGNORE INTO review_repo_snapshots (swarm_id, common_dir, config_hash, hooks_hash, info_attributes_hash, refs, user_config_hash, policy_hash, base_differs, created_at)
     VALUES (?, '/repo/.git', 'c', 'h', 'i', '{}', 'u', ?, 0, ?)`,
  ).run(id, P1, T);
}

interface Rig extends BaseChecksHarness {
  readonly store: SqliteChangesetStore;
  readonly db: Database;
  restart(liveSwarms: readonly SwarmId[]): Promise<Rig>;
}
interface RigOptions {
  readonly runner?: BaseRunner;
  readonly store?: (store: SqliteChangesetStore) => BaseChecksStore;
  readonly slots?: number;
}

/**
 * One instance over the database file. With `live`, the file is that of an earlier instance: the swarms outside the
 * list are deleted before this one starts (a removed swarm), and are added again after it started, as swarms that
 * start later under the same ids.
 */
function rig(file: string, live?: readonly SwarmId[], options: RigOptions = {}): Rig {
  const { db } = sqliteHarness(openStore(file));
  const store = new SqliteChangesetStore(db, clock);
  const removed = live === undefined ? [] : SWARMS.filter((id) => !live.includes(id));
  if (live === undefined) {
    store.putPolicy({ ...policySnapshot(PLAIN), hash: P1 });
    for (const id of SWARMS) seedSwarm(db, id);
  } else {
    for (const id of removed) db.prepare('DELETE FROM swarms WHERE id = ?').run(id);
  }
  const runner = new ScriptedBaseRunner();
  const baseline = new RecordingBaseline();
  const checks = new SqliteBaseChecks({
    db,
    runner: options.runner ?? runner,
    store: options.store?.(store) ?? store,
    computeBaseline: baseline.compute,
    slots: options.slots ?? 1,
    clock,
  });
  for (const id of removed) seedSwarm(db, id);
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    db.close();
  };
  return {
    checks,
    runner,
    store,
    baseline,
    db,
    keepsEndedJobs: true,
    close,
    restart: async (liveSwarms) => {
      await checks.shutdown();
      close();
      return rig(file, liveSwarms, options);
    },
  };
}

function start(options: RigOptions = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'review-base-'));
  dirs.push(dir);
  return rig(join(dir, 'app.db'), undefined, options);
}

describeBaseChecksContract('sqlite base checks', async () => start());

const request = (patch: Partial<BaseRequest> = {}): BaseRequest => ({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: A, policyHash: P1, policy: PLAIN, trigger: 'swarm_start', ...patch });
const rows = (db: Database, sql: string, ...params: string[]) => db.prepare(sql).all(...params) as Record<string, unknown>[];
/** Ends the instance as a quit does and closes its database. */
const stop = async (h: Rig): Promise<void> => {
  await h.checks.shutdown();
  h.close();
};

describe('sqlite base checks: the tables', () => {
  it('writes the job, its requesters and its runs as it goes', async () => {
    const h = start();
    const job = h.checks.request(request());
    h.checks.request(request({ swarmId: 'sw2', trigger: 'capture' }));
    const call = await h.runner.next();
    expect(rows(h.db, 'SELECT id, swarm_id, trigger, state, check_ids, ended_at FROM review_base_jobs'), 'one open job, first requested by sw1').toEqual([
      { id: job.id, swarm_id: 'sw1', trigger: 'swarm_start', state: 'running', check_ids: '[]', ended_at: null },
    ]);
    expect(rows(h.db, 'SELECT swarm_id FROM review_base_job_swarms WHERE job_id = ? ORDER BY rowid', job.id).map((row) => row['swarm_id']), 'both swarms requested it').toEqual(['sw1', 'sw2']);
    call.finish('passed');
    await h.checks.await(A, P1, never());
    expect(rows(h.db, 'SELECT state, check_ids, ended_at FROM review_base_jobs'), 'the ended job lists its run').toEqual([{ state: 'green', check_ids: JSON.stringify([call.check.id]), ended_at: expect.any(String) }]);
    expect(h.store.check(call.check.id)?.outcome, 'the run is a row of the checks').toBe('passed');
    await stop(h);
  });

  it('refuses a second open job of a pair in the table, whatever the code does', async () => {
    const h = start();
    h.checks.request(request());
    const second = () => h.db.prepare("INSERT INTO review_base_jobs (id, swarm_id, commit_id, policy_hash, trigger, state, requested_at) VALUES ('bjob_other', 'sw1', ?, ?, 'user', 'queued', ?)").run(A, P1, T);
    expect(second, 'an open job of the same pair').toThrow(/UNIQUE/);
    h.db.prepare("INSERT INTO review_base_jobs (id, swarm_id, commit_id, policy_hash, trigger, state, requested_at, ended_at) VALUES ('bjob_ended', 'sw1', ?, ?, 'user', 'green', ?, ?)").run(A, P1, T, T);
    expect(rows(h.db, 'SELECT id FROM review_base_jobs ORDER BY rowid').map((row) => row['id']), 'a job that ended does not count').toHaveLength(2);
    await stop(h);
  });

  it('lets a swarm that requests a pair twice join its job once', async () => {
    const h = start();
    const job = h.checks.request(request());
    expect(h.checks.request(request({ trigger: 'capture' })).id, 'the same job').toBe(job.id);
    expect(rows(h.db, 'SELECT swarm_id FROM review_base_job_swarms WHERE job_id = ?', job.id), 'one requester row').toEqual([{ swarm_id: 'sw1' }]);
    await stop(h);
  });

  it('keeps the requesters of a job that ended when the swarm is released', async () => {
    const h = start();
    h.checks.request(request());
    h.checks.request(request({ swarmId: 'sw2' }));
    (await h.runner.next()).finish('passed');
    await h.checks.await(A, P1, never());
    await h.checks.release('sw1');
    expect(rows(h.db, 'SELECT swarm_id FROM review_base_job_swarms ORDER BY rowid').map((row) => row['swarm_id']), 'the swarms that requested the job stay on it').toEqual(['sw1', 'sw2']);
    await stop(h);
  });

  it('refuses a request of a swarm that has no row, and leaves no job behind', async () => {
    const h = start();
    expect(() => h.checks.request(request({ swarmId: 'ghost' })), 'an unknown swarm').toThrow(expect.objectContaining({ code: 'refused', message: 'the job tables refuse a base check requested by swarm ghost' }));
    expect(rows(h.db, 'SELECT id FROM review_base_jobs'), 'no job row of the refused request').toEqual([]);
    expect(h.checks.verdict(A, P1).state, 'the pair is not open').toBe('unknown');
    const job = h.checks.request(request());
    expect(() => h.checks.request(request({ swarmId: 'ghost' })), 'an unknown swarm joining the open job').toThrow(expect.objectContaining({ code: 'refused', message: 'the job tables refuse a base check requested by swarm ghost' }));
    expect(rows(h.db, 'SELECT swarm_id FROM review_base_job_swarms WHERE job_id = ?', job.id), 'the open job keeps the requester it had').toEqual([{ swarm_id: 'sw1' }]);
    await stop(h);
  });

  it('throws an error of the database that is not a violated constraint as it is, and leaves no job behind', async () => {
    const h = start();
    h.db.exec('DROP TABLE review_base_job_swarms');
    let thrown: unknown;
    try {
      h.checks.request(request());
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error | undefined)?.message, 'the error of the missing table').toMatch(/no such table/);
    expect(thrown, 'it is not turned into a refusal').not.toMatchObject({ code: 'refused' });
    expect(rows(h.db, 'SELECT id FROM review_base_jobs'), 'no job row is left').toEqual([]);
    await stop(h);
  });

  it('leaves the open jobs open at shutdown and writes nothing afterwards', async () => {
    const h = start();
    h.checks.request(request());
    h.checks.request(request({ commitId: B }));
    await h.runner.next();
    await h.checks.shutdown();
    expect(rows(h.db, 'SELECT commit_id, state, ended_at FROM review_base_jobs ORDER BY rowid'), 'the running and the queued job stay open').toEqual([
      { commit_id: A, state: 'running', ended_at: null },
      { commit_id: B, state: 'queued', ended_at: null },
    ]);
    await h.checks.release('sw1');
    expect(rows(h.db, 'SELECT swarm_id FROM review_base_job_swarms ORDER BY rowid').map((row) => row['swarm_id']), 'a release after the shutdown changes no row').toEqual(['sw1', 'sw1']);
    await stop(h);
  });

  it('refuses a request after shutdown also for a pair that has no open job, and writes no row', async () => {
    const h = start();
    await h.checks.shutdown();
    expect(() => h.checks.request(request()), 'a request for a new pair').toThrow(expect.objectContaining({ code: 'refused' }));
    expect(rows(h.db, 'SELECT id FROM review_base_jobs'), 'no job row').toEqual([]);
    await stop(h);
  });

  it('cancels a job whose last requester is deleted before the release arrives', async () => {
    const h = start();
    h.checks.request(request());
    const call = await h.runner.next();
    h.db.prepare('DELETE FROM swarms WHERE id = ?').run('sw1');
    expect(rows(h.db, 'SELECT job_id FROM review_base_job_swarms'), 'the requester row went with the swarm').toEqual([]);
    await h.checks.release('sw1');
    expect(call.signal.aborted, 'the job has no requester left').toBe(true);
    expect(rows(h.db, 'SELECT state, ended_at FROM review_base_jobs'), 'cancelled').toEqual([{ state: 'cancelled', ended_at: expect.any(String) }]);
    await stop(h);
  });

  it('gives the verdict of a job that did not run its record, and no baseline of an earlier job', async () => {
    const h = start();
    h.checks.request(request({ policy: WITH_REPORTS }));
    (await h.runner.next()).finish('passed', parsedRun({ passed: ['a'] }));
    (await h.runner.next()).finish('passed', parsedRun({ passed: ['a'] }));
    const green = await h.checks.await(A, P1, never());
    expect(green.baseline?.jobId, 'the baseline of the green job').toBe(green.job?.id);
    h.checks.rerun('sw1', A, P1);
    const skipped = await h.runner.next();
    skipped.finish('not_run');
    const result = await h.checks.await(A, P1, never());
    expect(result.state, 'the newest job did not run').toBe('not_run');
    expect(result.check, 'the record of the run that did not run, which has no row').toMatchObject({ id: skipped.check.id, outcome: 'not_run', notRunReason: 'the base run did not run' });
    expect(h.store.check(skipped.check.id), 'no row of it').toBeUndefined();
    expect(result.baseline, 'the baseline of the earlier job belongs to that job').toBeUndefined();
    expect(h.store.baseCheck(A, P1)?.outcome, 'the newest row of the pair is the green one').toBe('passed');
    await stop(h);
  });

  it('has no record of a run that did not run after a restart, and keeps the job', async () => {
    const h = start();
    h.checks.request(request());
    (await h.runner.next()).finish('not_run');
    await h.checks.await(A, P1, never());
    const after = await h.restart!(['sw1']);
    const verdict = after.checks.verdict(A, P1);
    expect(verdict.state, 'the job did not run').toBe('not_run');
    expect(verdict.check, 'its run left no row').toBeUndefined();
    expect(verdict.job?.checkIds, 'the job lists the run').toHaveLength(1);
    await stop(after);
  });

  it('starts a restarted job for the requesting swarm that has a repository snapshot, with the stored policy of its pair', async () => {
    const h = start();
    const job = h.checks.request(request());
    h.checks.request(request({ swarmId: 'sw2' }));
    await h.runner.next();
    h.db.prepare('DELETE FROM review_repo_snapshots WHERE swarm_id = ?').run('sw1');
    h.db.prepare("UPDATE review_repo_snapshots SET common_dir = '/other/.git' WHERE swarm_id = 'sw2'").run();
    const after = await h.restart!(['sw1', 'sw2']);
    const call = await after.runner.next();
    expect(call.request, 'the run is for the swarm that has a snapshot, in its repository').toMatchObject({ swarmId: 'sw2', commonDir: '/other/.git', commitId: A, policyHash: P1 });
    expect(after.checks.verdict(A, P1).job, 'the same job').toMatchObject({ id: job.id, swarmId: 'sw1', checkIds: [] });
    call.finish('passed');
    await after.checks.await(A, P1, never());
    await stop(after);
  });

  it('lists the runs of the new start only on a restarted job', async () => {
    const h = start();
    h.checks.request(request({ policy: WITH_REPORTS }));
    (await h.runner.next()).finish('passed', parsedRun({ passed: ['a'] }));
    await h.runner.next();
    expect(rows(h.db, 'SELECT check_ids FROM review_base_jobs'), 'the job lists the run it finished').toEqual([{ check_ids: expect.stringContaining('chk_base_1') }]);
    const after = await h.restart!(['sw1']);
    expect(after.checks.verdict(A, P1).job?.checkIds, 'the earlier start left no run on the job').toEqual([]);
    const call = await after.runner.next();
    call.finish('passed');
    expect((await after.checks.await(A, P1, never())).job?.checkIds, 'the new start lists its own run').toEqual([call.check.id]);
    await stop(after);
  });

  it('ends a restarted job cancelled when no requesting swarm has a repository snapshot or the policy of its pair is not stored', async () => {
    const h = start();
    h.checks.request(request());
    h.checks.request(request({ commitId: B, policyHash: P2 }));
    await h.runner.next();
    h.db.prepare('DELETE FROM review_repo_snapshots WHERE swarm_id = ?').run('sw1');
    const after = await h.restart!(['sw1']);
    expect(await after.runner.idle(), 'neither job starts').toBe(false);
    expect(rows(after.db, 'SELECT commit_id, state, ended_at FROM review_base_jobs ORDER BY rowid').map((row) => [row['commit_id'], row['state'], typeof row['ended_at']]), 'both are cancelled').toEqual([
      [A, 'cancelled', 'string'],
      [B, 'cancelled', 'string'],
    ]);
    await stop(after);
  });

  it('reads a stored policy that does not parse as not stored: the job ends cancelled and a rerun is refused', async () => {
    const h = start();
    h.db.prepare("UPDATE review_policies SET effective_json = '{\"version\": 99}' WHERE hash = ?").run(P1);
    expect(() => h.store.policy(P1), 'the stored policy fails the schema').toThrow();
    h.checks.request(request());
    (await h.runner.next()).finish('passed');
    await h.checks.await(A, P1, never());
    h.checks.request(request({ commitId: B }));
    await h.runner.next();
    const after = await h.restart!(['sw1']);
    expect(await after.runner.idle(), 'the open job does not start').toBe(false);
    expect(rows(after.db, 'SELECT state FROM review_base_jobs WHERE commit_id = ?', B), 'it ended cancelled').toEqual([{ state: 'cancelled' }]);
    expect(() => after.checks.rerun('sw1', A, P1), 'a rerun has no policy to run with').toThrow(expect.objectContaining({ code: 'not_found' }));
    await stop(after);
  });

  it('does not reopen a job that ended, whatever its state', async () => {
    const h = start();
    h.checks.request(request());
    (await h.runner.next()).finish('failed');
    (await h.runner.next()).finish('failed');
    await h.checks.await(A, P1, never());
    h.checks.request(request({ commitId: B }));
    await h.runner.next();
    await h.checks.release('sw1');
    const after = await h.restart!(['sw1']);
    expect(await after.runner.idle(), 'no job of the earlier instance starts again').toBe(false);
    expect(rows(after.db, 'SELECT state FROM review_base_jobs ORDER BY rowid').map((row) => row['state']), 'the states are as they ended').toEqual(['red', 'cancelled']);
    await stop(after);
  });

  it('refuses a rerun of a pair when the swarm has no repository snapshot or the policy is not stored, after a restart', async () => {
    const h = start();
    h.checks.request(request());
    h.checks.request(request({ commitId: B, policyHash: P2 }));
    (await h.runner.next()).finish('passed');
    await h.checks.await(A, P1, never());
    (await h.runner.next()).finish('passed');
    await h.checks.await(B, P2, never());
    const after = await h.restart!(['sw1']);
    expect(() => after.checks.rerun('sw1', B, P2), 'the policy of the pair is not stored').toThrow(expect.objectContaining({ code: 'not_found' }));
    after.db.prepare('DELETE FROM review_repo_snapshots WHERE swarm_id = ?').run('sw1');
    expect(() => after.checks.rerun('sw1', A, P1), 'the swarm has no repository snapshot').toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(rows(after.db, 'SELECT id FROM review_base_jobs'), 'no job is added').toHaveLength(2);
    await stop(after);
  });

  it('runs a rerun of a pair after a restart in the repository of the swarm that asks', async () => {
    const h = start();
    h.checks.request(request());
    (await h.runner.next()).finish('passed');
    await h.checks.await(A, P1, never());
    h.db.prepare("UPDATE review_repo_snapshots SET common_dir = '/other/.git' WHERE swarm_id = 'sw2'").run();
    const after = await h.restart!(['sw1', 'sw2']);
    after.checks.rerun('sw2', A, P1);
    expect((await after.runner.next()).request, 'the repository of sw2').toMatchObject({ swarmId: 'sw2', commonDir: '/other/.git' });
    await stop(after);
  });
});

describe('sqlite base checks: the deciding job of a pair', () => {
  const decided = (h: Rig) => (h.checks as SqliteBaseChecks).decided(A, P1);

  it('gives the deciding run of the newest job that ended green while a job of the pair is open', async () => {
    const h = start();
    h.checks.request(request({ policy: WITH_REPORTS }));
    const first = await h.runner.next();
    first.finish('passed', parsedRun({ passed: ['a', 'b'] }));
    (await h.runner.next()).finish('failed', parsedRun({ passed: ['a'], failed: ['b'] }));
    await h.checks.await(A, P1, never());
    h.checks.rerun('sw1', A, P1);
    expect([h.checks.verdict(A, P1).state, decided(h).state, decided(h).check?.id], 'the rerun is open; the green job is the deciding one, decided by its first run').toEqual(['pending', 'green', first.check.id]);
    await stop(h);
  });

  it('skips a job that did not run and a job that ended cancelled', async () => {
    const h = start();
    h.checks.request(request());
    const green = await h.runner.next();
    green.finish('passed');
    await h.checks.await(A, P1, never());
    h.checks.rerun('sw1', A, P1);
    (await h.runner.next()).finish('not_run');
    await h.checks.await(A, P1, never());
    h.checks.rerun('sw1', A, P1);
    await h.runner.next();
    await h.checks.release('sw1');
    expect([h.checks.verdict(A, P1).state, decided(h).state, decided(h).check?.id], 'the newest job that ended with a result is the first').toEqual(['not_run', 'green', green.check.id]);
    await stop(h);
  });

  it('gives the newer job when it ended red', async () => {
    const h = start();
    h.checks.request(request());
    (await h.runner.next()).finish('passed');
    await h.checks.await(A, P1, never());
    h.checks.rerun('sw1', A, P1);
    (await h.runner.next()).finish('failed');
    (await h.runner.next()).finish('failed');
    await h.checks.await(A, P1, never());
    expect([decided(h).state, decided(h).check?.outcome], 'the newer job decides').toEqual(['red', 'failed']);
    await stop(h);
  });

  it('knows nothing of a pair whose jobs are open, did not run or ended cancelled', async () => {
    const h = start();
    h.checks.request(request());
    const call = await h.runner.next();
    expect(decided(h), 'an open job').toEqual({ state: 'unknown', job: undefined, check: undefined, baseline: undefined });
    call.finish('not_run');
    await h.checks.await(A, P1, never());
    expect(decided(h), 'a job that did not run').toEqual({ state: 'unknown', job: undefined, check: undefined, baseline: undefined });
    h.checks.rerun('sw1', A, P1);
    await h.runner.next();
    await h.checks.release('sw1');
    expect(decided(h), 'a job that ended cancelled').toEqual({ state: 'unknown', job: undefined, check: undefined, baseline: undefined });
    await stop(h);
  });
});

describe('sqlite base checks: running', () => {
  it('runs without a clock, a baseline computer or a slot count of its own, one job at a time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-base-'));
    dirs.push(dir);
    const { db } = sqliteHarness(openStore(join(dir, 'app.db')));
    const store = new SqliteChangesetStore(db);
    store.putPolicy({ ...policySnapshot(PLAIN), hash: P1 });
    seedSwarm(db, 'sw1');
    const runner = new ScriptedBaseRunner();
    const checks = new SqliteBaseChecks({ db, runner, store });
    const first = checks.request(request({ policy: WITH_REPORTS }));
    checks.request(request({ commitId: B }));
    expect(first.requestedAt, 'stamped by the clock of the date').toMatch(/^\d{4}-\d\d-\d\dT/);
    const call = await runner.next();
    expect(await runner.idle(), 'the second job waits for the only slot').toBe(false);
    call.finish('passed', parsedRun({ passed: ['a'] }));
    (await runner.next()).finish('passed', parsedRun({ passed: ['a'] }));
    expect((await checks.await(A, P1, never())).baseline, 'without a baseline computer nothing is stored').toBeUndefined();
    expect(store.baseline(A, P1), 'no baseline row').toBeUndefined();
    await checks.shutdown();
    db.close();
  });

  it('runs two jobs at once with two slots', async () => {
    const h = start({ slots: 2 });
    h.checks.request(request());
    h.checks.request(request({ commitId: B }));
    const first = await h.runner.next();
    const second = await h.runner.next();
    expect([first.request.commitId, second.request.commitId], 'both runs started').toEqual([A, B]);
    first.finish('passed');
    second.finish('passed');
    await h.checks.await(A, P1, never());
    await h.checks.await(B, P1, never());
    await stop(h);
  });

  it('ends a job cancelled when the swarm is released during the baseline run or the confirm run', async () => {
    const h = start();
    h.checks.request(request({ policy: WITH_REPORTS }));
    (await h.runner.next()).finish('passed', parsedRun({ passed: ['a'] }));
    const baselineRun = await h.runner.next();
    await h.checks.release('sw1');
    expect(baselineRun.signal.aborted, 'the baseline run is told to stop').toBe(true);
    expect(h.checks.verdict(A, P1).state, 'a cancelled job says nothing').toBe('unknown');
    h.checks.request(request({ commitId: B }));
    (await h.runner.next()).finish('failed');
    const confirmRun = await h.runner.next();
    await h.checks.release('sw1');
    expect(confirmRun.signal.aborted, 'the confirm run is told to stop').toBe(true);
    expect(rows(h.db, 'SELECT state FROM review_base_jobs ORDER BY rowid'), 'both jobs ended cancelled').toEqual([{ state: 'cancelled' }, { state: 'cancelled' }]);
    await stop(h);
  });

  it('ends a job cancelled when its run is rejected after the job is told to stop', async () => {
    const runner: BaseRunner = { runBase: (_request, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('killed')), { once: true })) };
    const h = start({ runner });
    h.checks.request(request());
    await h.checks.release('sw1');
    expect(h.checks.verdict(A, P1).state, 'a cancelled job says nothing').toBe('unknown');
    expect(rows(h.db, 'SELECT state FROM review_base_jobs'), 'the job ended cancelled').toEqual([{ state: 'cancelled' }]);
    await stop(h);
  });

  it('ends a job not_run, and says why on the console, when the store fails while it runs', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = start({
      store: (store): BaseChecksStore => ({
        putCheck: () => {
          throw new Error('disk full');
        },
        policy: (hash) => store.policy(hash),
        check: (id) => store.check(id),
        putTestRun: (...args) => store.putTestRun(...args),
        failureSets: (id) => store.failureSets(id),
        testFailures: (id) => store.testFailures(id),
        putBaseline: (baseline) => store.putBaseline(baseline),
        baseline: (commit, policy) => store.baseline(commit, policy),
      }),
    });
    h.checks.request(request());
    (await h.runner.next()).finish('passed');
    expect((await h.checks.await(A, P1, never())).state, 'the job did not run').toBe('not_run');
    expect(error, 'the failure is reported').toHaveBeenCalledWith('base check', expect.objectContaining({ message: 'disk full' }));
    await stop(h);
  });

  it('ends a job not_run when its end cannot be written, and lets the waiting calls go when nothing can be written', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = start();
    h.db.exec("CREATE TRIGGER no_green BEFORE UPDATE ON review_base_jobs WHEN NEW.state = 'green' BEGIN SELECT RAISE(ABORT, 'no green'); END");
    h.checks.request(request());
    (await h.runner.next()).finish('passed');
    expect((await h.checks.await(A, P1, never())).state, 'the second try wrote not_run').toBe('not_run');
    expect(error, 'the first failure is reported').toHaveBeenCalledWith('base check', expect.objectContaining({ message: expect.stringContaining('no green') }));
    h.db.exec("CREATE TRIGGER no_end BEFORE UPDATE ON review_base_jobs WHEN NEW.ended_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'no end'); END");
    h.checks.request(request({ commitId: B }));
    (await h.runner.next()).finish('passed');
    expect((await h.checks.await(B, P1, never())).state, 'the job is not open for this instance, so the wait ends').toBe('unknown');
    expect(error, 'both failures are reported').toHaveBeenCalledTimes(3);
    expect(rows(h.db, 'SELECT state, ended_at FROM review_base_jobs WHERE commit_id = ?', B), 'the row stays open for the next start').toEqual([{ state: 'running', ended_at: null }]);
    await stop(h);
  });

  describe('a job whose end could not be written', () => {
    const stuck = async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const h = start();
      h.db.exec("CREATE TRIGGER no_end BEFORE UPDATE ON review_base_jobs WHEN NEW.ended_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'no end'); END");
      const job = h.checks.request(request());
      const call = await h.runner.next();
      call.finish('passed');
      expect((await h.checks.await(A, P1, never())).state, 'the wait ends with nothing to say').toBe('unknown');
      h.db.exec('DROP TRIGGER no_end');
      return { h, job, runId: call.check.id };
    };

    it('is joined by the next request of its pair, which runs it again to its end', async () => {
      const { h, job } = await stuck();
      const joined = h.checks.request(request({ swarmId: 'sw2' }));
      expect(joined.id, 'the open row of the pair, not a second job').toBe(job.id);
      expect(rows(h.db, 'SELECT swarm_id FROM review_base_job_swarms WHERE job_id = ? ORDER BY rowid', job.id).map((row) => row['swarm_id']), 'the new requester joined').toEqual(['sw1', 'sw2']);
      expect(h.checks.verdict(A, P1).state, 'the pair is pending again').toBe('pending');
      (await h.runner.next()).finish('passed');
      const verdict = await h.checks.await(A, P1, never());
      expect([verdict.state, verdict.job?.id], 'the job ended green').toEqual(['green', job.id]);
      expect(rows(h.db, 'SELECT id, state, ended_at FROM review_base_jobs'), 'one job, ended in its row').toEqual([{ id: job.id, state: 'green', ended_at: expect.any(String) }]);
      await stop(h);
    });

    it('is run again by a rerun of its pair', async () => {
      const { h, job } = await stuck();
      expect(h.checks.rerun('sw1', A, P1).id, 'the rerun answers with the open row').toBe(job.id);
      (await h.runner.next()).finish('failed');
      (await h.runner.next()).finish('failed');
      expect((await h.checks.await(A, P1, never())).state, 'the job ended red').toBe('red');
      await stop(h);
    });

    it('is joined with a refusal in the words of the app when the requesting swarm has no row', async () => {
      const { h, job, runId } = await stuck();
      expect(() => h.checks.request(request({ swarmId: 'ghost' })), 'an unknown swarm').toThrow(expect.objectContaining({ code: 'refused', message: 'the job tables refuse a base check requested by swarm ghost' }));
      expect(rows(h.db, 'SELECT state, check_ids FROM review_base_jobs WHERE id = ?', job.id), 'the row is not started again').toEqual([{ state: 'running', check_ids: JSON.stringify([runId]) }]);
      await stop(h);
    });
  });

  it('leaves a job closed behind its back as it is', async () => {
    const h = start();
    const job = h.checks.request(request());
    const first = await h.runner.next();
    h.db.prepare("UPDATE review_base_jobs SET state = 'cancelled', ended_at = ? WHERE id = ?").run(T, job.id);
    first.finish('failed');
    (await h.runner.next()).finish('failed');
    await h.checks.await(A, P1, never());
    expect(rows(h.db, 'SELECT state, check_ids, ended_at FROM review_base_jobs'), 'neither its state, nor its runs, nor its end changed').toEqual([{ state: 'cancelled', check_ids: '[]', ended_at: T }]);
    await stop(h);
  });
});
