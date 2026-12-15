import { afterEach, describe, expect, it } from 'vitest';
import { parsedRun, RecordingBaseline, ScriptedBaseRunner } from '../fakes/fakeBase';
import { catalogueReason } from '../fakes/fakes';
import { captureFixture, changesetRecord, policySnapshot, sha1Of } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import { SqliteBaseChecks } from '../base/SqliteBaseChecks';
import { openStore, type Database } from '../../store/Store';
import { sqliteHarness } from '../store/sqliteHarness';
import type { SqliteChangesetStore } from '../store/SqliteChangesetStore';
import type { ReviewCaller } from '../types';
import { persistentRig } from './persistentRig';

const UI: ReviewCaller = { kind: 'ui' };
const POLICY = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'], reports: { junit: ['reports/*.xml'] } } }), 'deciding-row');
const BASE = sha1Of('base');
const AT = '2026-11-21T09:00:00.000Z';

const toClose: { close(): Promise<void> | void }[] = [];
afterEach(async () => {
  for (const item of toClose.splice(0).reverse()) await item.close();
});

/**
 * A base job that ended green on its first run, whose baseline run then failed: the newest row of the pair is the failed
 * baseline run and the deciding row of the job is the passed first run.
 */
async function greenJobWithFailedBaselineRun(db: Database, store: SqliteChangesetStore): Promise<{ bases: SqliteBaseChecks; runner: ScriptedBaseRunner; decidingId: string }> {
  db.prepare("INSERT INTO swarms (id, depth, definition, state, usd_total, created_at, updated_at) VALUES ('sw1', 0, '{}', 'running', 1, ?, ?)").run(AT, AT);
  store.putPolicy(POLICY);
  const runner = new ScriptedBaseRunner();
  const bases = new SqliteBaseChecks({ db, store, runner, computeBaseline: new RecordingBaseline().compute, slots: 1 });
  toClose.push({ close: () => bases.shutdown() });
  bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'swarm_start' });
  const first = await runner.next();
  first.finish('passed', parsedRun({ passed: ['a', 'b'] }));
  const baseline = await runner.next();
  baseline.finish('failed', parsedRun({ passed: ['a'], failed: ['b'] }));
  const verdict = await bases.await(BASE, POLICY.hash, new AbortController().signal);
  expect([verdict.state, verdict.check?.id], 'the job ends green on its first run').toEqual(['green', first.check.id]);
  expect(store.baseCheck(BASE, POLICY.hash)?.id, 'the newest row of the pair is the baseline run').toBe(baseline.check.id);
  return { bases, runner, decidingId: first.check.id };
}

describe('the base run that the card and a restart read', () => {
  it('shows the deciding run of the base job on the card, not the newest row of the pair', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases, decidingId } = await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'card', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'in_review', rung: 'B' }, rows.files, rows.hunks);
    const rig = persistentRig(db, { bases });
    toClose.push({ close: () => rig.stop() });
    const detail = rig.manager.get({ changesetId: rows.changeset.id, hunks: false }, UI);
    expect(
      detail.checks.filter((check) => check.target === 'base').map((check) => [check.id, check.outcome]),
      'the one base run on the card is the passed run that decided the job',
    ).toEqual([[decidingId, 'passed']]);
  });

  it('keeps the deciding run of the earlier job on the card while a rerun of the pair is open', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases, decidingId } = await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'open', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'in_review', rung: 'B' }, rows.files, rows.hunks);
    bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'user' });
    expect(bases.verdict(BASE, POLICY.hash).state, 'the rerun is open').toBe('pending');
    const rig = persistentRig(db, { bases });
    toClose.push({ close: () => rig.stop() });
    const detail = rig.manager.get({ changesetId: rows.changeset.id, hunks: false }, UI);
    expect(
      detail.checks.filter((check) => check.target === 'base').map((check) => [check.id, check.outcome]),
      'the failed baseline run of the green job is not the base on the card',
    ).toEqual([[decidingId, 'passed']]);
  });

  it('keeps the deciding run of the earlier job on the card when the newest job of the pair did not run', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases, runner, decidingId } = await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'not-run', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'in_review', rung: 'B' }, rows.files, rows.hunks);
    bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'user' });
    (await runner.next()).finish('not_run');
    await bases.await(BASE, POLICY.hash, new AbortController().signal);
    expect(bases.verdict(BASE, POLICY.hash).state, 'the newest job did not run').toBe('not_run');
    const rig = persistentRig(db, { bases });
    toClose.push({ close: () => rig.stop() });
    const detail = rig.manager.get({ changesetId: rows.changeset.id, hunks: false }, UI);
    expect(detail.checks.filter((check) => check.target === 'base').map((check) => [check.id, check.outcome]), 'a job that did not run decides nothing').toEqual([[decidingId, 'passed']]);
  });

  it('reads the verdict of the newest job of a base check store that has no lookup of the deciding job', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases, decidingId } = await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'verdict-only', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'in_review', rung: 'B' }, rows.files, rows.hunks);
    const rig = persistentRig(db, { bases: { verdict: (commitId, policyHash) => bases.verdict(commitId, policyHash) } });
    toClose.push({ close: () => rig.stop() });
    const detail = rig.manager.get({ changesetId: rows.changeset.id, hunks: false }, UI);
    expect(detail.checks.filter((check) => check.target === 'base').map((check) => check.id), 'the job that ended decides').toEqual([decidingId]);
  });

  it('shows the newest stored base row when a base check store without the lookup says that its newest job did not run', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases, runner } = await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'verdict-not-run', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'in_review', rung: 'B' }, rows.files, rows.hunks);
    bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'user' });
    (await runner.next()).finish('not_run');
    await bases.await(BASE, POLICY.hash, new AbortController().signal);
    expect(bases.verdict(BASE, POLICY.hash).check?.outcome, 'the verdict of the newest job carries the record of the run that did not run').toBe('not_run');
    const rig = persistentRig(db, { bases: { verdict: (commitId, policyHash) => bases.verdict(commitId, policyHash) } });
    toClose.push({ close: () => rig.stop() });
    const detail = rig.manager.get({ changesetId: rows.changeset.id, hunks: false }, UI);
    expect(detail.checks.filter((check) => check.target === 'base').map((check) => check.outcome), 'a job that did not run decides nothing').toEqual(['failed']);
  });

  it('shows the newest stored base row when no job of the pair ended with a result', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'no-result', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'in_review', rung: 'B' }, rows.files, rows.hunks);
    const unknown = { state: 'unknown', job: undefined, check: undefined, baseline: undefined } as const;
    const rig = persistentRig(db, { bases: { verdict: () => unknown, decided: () => unknown } });
    toClose.push({ close: () => rig.stop() });
    const detail = rig.manager.get({ changesetId: rows.changeset.id, hunks: false }, UI);
    expect(detail.checks.filter((check) => check.target === 'base').map((check) => check.outcome), 'a pair that no job decided shows the newest row of the store').toEqual(['failed']);
  });

  it('decides a restarted changeset on the deciding run of the base job', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases } = await greenJobWithFailedBaselineRun(db, store);
    const rows = changesetRecord(captureFixture({ seed: 'restart', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'assessed', rung: 'C' }, rows.files, rows.hunks);
    store.addReasons(rows.changeset.id, [catalogueReason('check.failed', { minRung: 'C' })], AT);
    store.putCheck({
      id: 'chk_checkpoint',
      changesetId: rows.changeset.id,
      target: 'checkpoint',
      commitId: rows.changeset.checkpointCommit,
      policyHash: POLICY.hash,
      command: ['pnpm', 'test'],
      outcome: 'failed',
      notRunReason: null,
      exitCode: 1,
      signal: null,
      durationMs: 1,
      outputPath: null,
      outputTail: 'FAIL',
      truncated: false,
      startedAt: AT,
      endedAt: AT,
    });

    const restarted = persistentRig(db, { bases });
    toClose.push({ close: () => restarted.stop() });
    restarted.facts.addAgent('sw1', { name: 'worker', sessionId: 'session-worker' });
    await restarted.manager.recover();
    expect(restarted.store.get(rows.changeset.id)?.state, 'a failed check on a green base goes back to the agent').toBe('sent_back');
  });

  it('decides a restarted changeset on the deciding run of the earlier job while a rerun of the pair is open', async () => {
    const db = openStore(':memory:');
    toClose.push({ close: () => db.close() });
    const { store } = sqliteHarness(db);
    const { bases } = await greenJobWithFailedBaselineRun(db, store);
    bases.request({ swarmId: 'sw1', commonDir: '/repo/.git', commitId: BASE, policyHash: POLICY.hash, policy: POLICY.effective, trigger: 'user' });
    const rows = changesetRecord(captureFixture({ seed: 'restart-open', policyHash: POLICY.hash }), 1, AT);
    store.insert({ ...rows.changeset, state: 'assessed', rung: 'C' }, rows.files, rows.hunks);
    store.addReasons(rows.changeset.id, [catalogueReason('check.failed', { minRung: 'C' })], AT);
    store.putCheck({
      id: 'chk_checkpoint',
      changesetId: rows.changeset.id,
      target: 'checkpoint',
      commitId: rows.changeset.checkpointCommit,
      policyHash: POLICY.hash,
      command: ['pnpm', 'test'],
      outcome: 'failed',
      notRunReason: null,
      exitCode: 1,
      signal: null,
      durationMs: 1,
      outputPath: null,
      outputTail: 'FAIL',
      truncated: false,
      startedAt: AT,
      endedAt: AT,
    });

    const restarted = persistentRig(db, { bases });
    toClose.push({ close: () => restarted.stop() });
    restarted.facts.addAgent('sw1', { name: 'worker', sessionId: 'session-worker' });
    await restarted.manager.recover();
    expect(restarted.store.get(rows.changeset.id)?.state, 'a failed check on a green base goes back to the agent').toBe('sent_back');
  });
});
