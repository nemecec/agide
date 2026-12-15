import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureFixture, changesetRecord, policySnapshot, sha1Of, sha256Of } from '../fakes/fixtures';
import type { Baseline, FailureSets, TestFailure, TestRunSummary } from '../reports/types';
import type { CheckRecord } from '../schemas';
import { openStore, type Database } from '../../store/Store';
import { describeTestRunStoreContract } from './changesetStoreContract';
import { SqliteChangesetStore } from './SqliteChangesetStore';
import { sqliteHarness } from './sqliteHarness';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A clock that moves one second at each call, so the baselines of a pair are told apart by their time. */
function ticking(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 10, 28, 10, 0, (tick += 1))).toISOString();
}

/** Job rows for the baselines of the contract: a baseline belongs to a job row of its own. */
function seedJobs(db: Database, ...ids: string[]): void {
  for (const id of ids)
    db.prepare("INSERT INTO review_base_jobs (id, swarm_id, commit_id, policy_hash, trigger, state, requested_at, ended_at) VALUES (?, 'sw1', ?, ?, 'swarm_start', 'green', ?, ?)").run(
      id,
      sha1Of('base'),
      sha256Of('job policy'),
      '2026-11-28T09:00:00.000Z',
      '2026-11-28T09:01:00.000Z',
    );
}

function rig(options: { readonly jobs?: readonly string[]; readonly clock?: () => string; readonly db?: Database } = {}) {
  const { db, close } = sqliteHarness(options.db);
  seedJobs(db, ...(options.jobs ?? ['bjob_1', 'bjob_2', 'bjob_3']));
  return { store: new SqliteChangesetStore(db, options.clock ?? ticking()), db, close };
}

describeTestRunStoreContract('sqlite store', async () => {
  const { store, close } = rig();
  return { store, close, holdsJobs: true };
});

const policy = policySnapshot();
const T = '2026-11-21T10:00:00.000Z';
const summary = (patch: Partial<TestRunSummary> = {}): TestRunSummary => ({ source: 'junit', status: 'parsed', refusal: null, files: 1, bytes: 400, executed: 5, passed: 3, failed: 2, skipped: 1, ...patch });
const failure = (seed: string): TestFailure => ({ key: sha256Of(seed), suite: 'suite', name: `test ${seed}`, status: 'failed', message: `message ${seed}` });
const ref = (seed: string) => ({ key: sha256Of(seed), suite: 'suite', name: `test ${seed}`, message: `message ${seed}` });
const sets: FailureSets = { against: 'baseline', baselineState: 'red', new: [ref('n')], known: [ref('k')], flaky: [ref('f')], fixed: [ref('x')], missing: 2, truncated: false };
const baseline = (jobId: string, patch: Partial<Baseline> = {}): Baseline => ({ commitId: sha1Of('base'), policyHash: sha256Of('job policy'), jobId, state: 'red', known: [sha256Of('a')], flaky: [sha256Of('b')], executed: 5, ...patch });
const baseRun = (id: string, patch: Partial<CheckRecord> = {}): CheckRecord => ({
  id,
  changesetId: null,
  target: 'base',
  commitId: sha1Of('base'),
  policyHash: sha256Of('job policy'),
  command: ['pnpm', 'test'],
  outcome: 'failed',
  notRunReason: null,
  exitCode: 1,
  signal: null,
  durationMs: 10,
  outputPath: null,
  outputTail: 'boom',
  truncated: false,
  startedAt: T,
  endedAt: T,
  ...patch,
});

describe('sqlite store: test runs, base checks and baselines', () => {
  it('reads one check by id with its counts, and a check that repeats another with the name of the first', () => {
    const { store, close } = rig();
    store.putCheck(baseRun('chk_first'));
    store.putCheck(baseRun('chk_second', { outcome: 'passed', exitCode: 0, rerunOf: 'chk_first' }));
    store.putTestRun('chk_second', summary({ source: 'libtest', status: 'partial', refusal: 'the output lost its middle' }), [], null);
    expect(store.check('chk_first')?.rerunOf ?? null, 'a first run repeats nothing').toBeNull();
    expect(store.check('chk_first')?.tests ?? null, 'and has no counts before a test run is stored').toBeNull();
    expect(store.check('chk_second'), 'the repeat and its counts').toMatchObject({ rerunOf: 'chk_first', tests: { source: 'libtest', status: 'partial', refusal: 'the output lost its middle', executed: 5 } });
    expect(store.check('chk_unknown'), 'an unknown id').toBeUndefined();
    store.putCheck(baseRun('chk_second', { outcome: 'passed', exitCode: 0, rerunOf: null }));
    expect(store.check('chk_second')?.rerunOf ?? null, 'storing the check again replaces what it repeats').toBeNull();
    close();
  });

  it('keeps the checks, counts, failures, failure sets and baselines of the database file across a restart', () => {
    const dir = mkdtempSync(join(tmpdir(), 'review-testruns-'));
    dirs.push(dir);
    const file = join(dir, 'app.db');
    const first = rig({ db: openStore(file), jobs: ['bjob_1'] });
    first.store.putPolicy(policy);
    const rows = changesetRecord(captureFixture({ seed: 'restart', policyHash: policy.hash }));
    first.store.insert(rows.changeset, rows.files, rows.hunks);
    first.store.putCheck(baseRun('chk_cp', { changesetId: rows.changeset.id, target: 'checkpoint', commitId: rows.changeset.checkpointCommit, policyHash: policy.hash }));
    first.store.putTestRun('chk_cp', summary(), [failure('a'), failure('b')], 'review/sw1/chk_cp.tests.jsonl', sets);
    first.store.putBaseline(baseline('bjob_1'));
    first.close();

    const second = sqliteHarness(openStore(file));
    const store = new SqliteChangesetStore(second.db);
    expect(store.checks(rows.changeset.id)[0]?.tests, 'the counts').toEqual(summary());
    expect(store.testFailures('chk_cp').map((row) => row.name), 'the failing cases in order').toEqual(['test a', 'test b']);
    expect(store.failureSets('chk_cp'), 'the failure sets').toEqual(sets);
    expect(store.baseline(sha1Of('base'), sha256Of('job policy')), 'the baseline').toEqual(baseline('bjob_1'));
    store.putBaseline(baseline('bjob_1', { state: 'clean', known: [] }));
    expect(store.baseline(sha1Of('base'), sha256Of('job policy'))?.state, 'a baseline put by the store of the second start replaces it').toBe('clean');
    expect(second.db.prepare('SELECT created_at FROM review_baselines').get(), 'the store stamps it with the time of the put').toEqual({ created_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    second.close();
  });

  it('writes the counts, the failures and the sets of a run in one transaction: a failure the table refuses leaves the earlier put whole', () => {
    const { store, close } = rig();
    store.putCheck(baseRun('chk_one'));
    store.putTestRun('chk_one', summary(), [failure('a')], null, sets);
    expect(() => store.putTestRun('chk_one', summary({ executed: 7, passed: 5 }), [failure('b'), { ...failure('c'), key: 'short' }], null, null), 'a failure with a key of the wrong length').toThrow(expect.objectContaining({ code: 'refused' }));
    expect(store.check('chk_one')?.tests?.executed, 'the counts of the first put').toBe(5);
    expect(store.testFailures('chk_one').map((row) => row.name), 'the failures of the first put').toEqual(['test a']);
    expect(store.failureSets('chk_one'), 'the sets of the first put').toEqual(sets);
    close();
  });

  it('refuses counts that are not whole numbers', () => {
    const { store, close } = rig();
    store.putCheck(baseRun('chk_one'));
    expect(() => store.putTestRun('chk_one', summary({ executed: 2.5, passed: 2.5, failed: 0 }), [], null), 'a count with a fraction').toThrow(expect.objectContaining({ code: 'refused' }));
    expect(() => store.putTestRun('chk_one', summary({ executed: -1, passed: -1, failed: 0 }), [], null), 'a negative count').toThrow(expect.objectContaining({ code: 'refused' }));
    close();
  });

  it('tells two baselines of one pair put at the same time by the order of the puts', () => {
    const { store, close } = rig({ clock: () => T });
    store.putBaseline(baseline('bjob_1'));
    store.putBaseline(baseline('bjob_2', { state: 'clean' }));
    expect(store.baseline(sha1Of('base'), sha256Of('job policy'))?.jobId, 'the later put').toBe('bjob_2');
    store.putBaseline(baseline('bjob_1', { state: 'flaky' }));
    expect(store.baseline(sha1Of('base'), sha256Of('job policy'))?.jobId, 'a put again is the latest').toBe('bjob_1');
    close();
  });

  it('prepares each statement once', () => {
    const { store, db, close } = rig();
    store.putCheck(baseRun('chk_one'));
    const prepare = vi.spyOn(db, 'prepare');
    store.testFailures('chk_one');
    store.testFailures('chk_one');
    store.putTestRun('chk_one', summary(), [failure('a')], null);
    store.putTestRun('chk_one', summary(), [failure('b')], null);
    store.baseline(sha1Of('base'), sha256Of('job policy'));
    store.baseline(sha1Of('base'), sha256Of('job policy'));
    const texts = prepare.mock.calls.map((call) => String(call[0]));
    expect(new Set(texts).size, 'no statement text is prepared twice').toBe(texts.length);
    close();
  });
});
