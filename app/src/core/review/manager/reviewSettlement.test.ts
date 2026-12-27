import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../../store/Store';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import type { TurnResult } from '../../swarm/runtime/types';
import { localDay } from '../budgetDay';
import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
import { captureFixture, changesetRecord, policySnapshot } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import { StreamReviewerRuntime } from '../reviewer/StreamReviewerRuntime';
import { sqliteHarness } from '../store/sqliteHarness';
import type { ReviewBudget, ReviewerEvent, ReviewerRuntime } from '../types';
vi.mock('../../swarm/manager/PersistentSwarmManager', () => ({ systemProcesses: { alive: () => false, commandLine: () => undefined, terminate: () => undefined } }));
import { PersistentReviewManager } from './PersistentReviewManager';
import { persistentRig, type PersistentRig } from './persistentRig';
import { reportStep } from './reviewManagerContract';
import { SqliteReviewBudget } from './SqliteReviewBudget';

const POLICY = policySnapshot(reviewPolicySchema.parse({ version: 1 }), 'settlement');
const POT_USD = 1;

let rigs: PersistentRig[] = [];
let dbs: Database[] = [];
afterEach(async () => {
  for (const rig of rigs) await rig.stop();
  for (const db of dbs) db.close();
  rigs = [];
  dbs = [];
});

const database = (): Database => {
  const db = openStore(':memory:');
  dbs.push(db);
  return db;
};
const storedBudget = (db: Database, potUsd = POT_USD): SqliteReviewBudget => new SqliteReviewBudget({ db, potUsd: () => potUsd, dailyUsd: () => 5, dayOf: localDay });
const open = (db: Database, budget: ReviewBudget): PersistentRig => {
  const rig = persistentRig(db, { budget });
  rig.store.putPolicy(POLICY);
  rig.setReviewer((request) => reportStep(request.changesetId));
  rigs.push(rig);
  return rig;
};
const reach = (rig: PersistentRig, id: string, state: string) => vi.waitFor(() => expect(rig.store.get(id)?.state).toBe(state));

/** A changeset whose reviewer has reported and given its result, with a process that has not ended. */
async function reported(rig: PersistentRig): Promise<string> {
  rig.agents.holdExits = true;
  const unit = captureFixture({ seed: 'reported', policyHash: POLICY.hash });
  await rig.manager.submit(unit);
  await reach(rig, unit.id, 'accepted');
  await vi.waitFor(() => expect(rig.agents.heldExits().length).toBe(1));
  expect(rig.store.runs(unit.id).map((run) => [run.state, run.reservedUsd, run.reportedUsd]), 'the run took the whole pot and has no cost yet').toEqual([['reported', POT_USD, 0]]);
  return unit.id;
}

describe('the reservation of a reviewer that has reported', () => {
  it.each<[string, (db: Database) => ReviewBudget]>([
    ['the stored budget', (db) => storedBudget(db)],
    ['the budget in memory', () => new FakeReviewBudget(POT_USD)],
  ])('is held until its process ends, and the queued review starts then (%s)', async (_what, budget) => {
    const db = database();
    const rig = open(db, budget(db));
    const first = await reported(rig);
    const second = captureFixture({ seed: 'queued', policyHash: POLICY.hash, agent: 'helper', sessionId: 'session-helper' });
    await rig.manager.submit(second);
    await reach(rig, second.id, 'queued_for_budget');

    rig.agents.holdExits = false;
    rig.agents.finishExit(rig.agents.heldExits()[0]!);
    await reach(rig, second.id, 'awaiting_human');
    expect(rig.store.runs(first).map((run) => run.reportedUsd), 'the first run is charged its cost').toEqual([0.05]);
    expect(rig.store.runs(second.id).map((run) => [run.state, run.reservedUsd]), 'the second run got the rest of the pot').toEqual([['reported', POT_USD - 0.05]]);
  });

  it('goes back to the queue also when the end of the run cannot be stored', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rig = open(database(), new FakeReviewBudget(POT_USD));
    await reported(rig);
    const second = captureFixture({ seed: 'queued-locked', policyHash: POLICY.hash, agent: 'helper', sessionId: 'session-helper' });
    await rig.manager.submit(second);
    await reach(rig, second.id, 'queued_for_budget');
    vi.spyOn(rig.store, 'putRun').mockImplementationOnce(() => {
      throw new Error('locked');
    });
    rig.agents.holdExits = false;
    rig.agents.finishExit(rig.agents.heldExits()[0]!);
    await reach(rig, second.id, 'awaiting_human');
    expect(logged, 'the log names the failed write').toHaveBeenCalledWith('review pipeline', expect.objectContaining({ message: 'locked' }));
    logged.mockRestore();
  });

  it.each(['quit', 'crash'] as const)('stays charged to the pot and the day when a %s comes before the end of its process', async (how) => {
    const db = database();
    const rig = open(db, storedBudget(db));
    await reported(rig);
    rigs = [];
    await (how === 'quit' ? rig.stop() : rig.crash());

    const restarted = storedBudget(db);
    expect(restarted.potSpent('sw1'), 'the pot').toBe(POT_USD);
    expect(restarted.spentOn(localDay(new Date())), 'the day').toEqual({ reservedUsd: POT_USD, reportedUsd: 0 });
  });
});

describe('a reviewer that the quit ends', () => {
  const result: TurnResult = { subtype: 'error_during_execution', isError: true, terminalReason: 'aborted_streaming', totalCostUsd: 0.3, numTurns: 1, text: undefined, errors: [], permissionDenials: [], interrupted: true };

  it.each([
    ['its reservation when the process gave no result', {}, { reservedUsd: 2, reportedUsd: 0 }, 2],
    ['its cost when the process gave its result', { result }, { reservedUsd: 0, reportedUsd: 0.3 }, 0.3],
  ])('is charged %s', async (_what, given, day, pot) => {
    const { store, db, close } = sqliteHarness();
    try {
      store.putPolicy(POLICY);
      const budget = storedBudget(db, 10);
      let tell: (event: ReviewerEvent) => void = () => undefined;
      const reviewer: ReviewerRuntime = {
        start: async () => undefined,
        cancel: async (runId, failure) => tell({ type: 'ended', runId, sessionId: 'session-review', costUsd: 'result' in given ? 0.3 : 0, failure, deniedRequests: 0, ...given }),
        subscribe: (listener) => {
          tell = listener;
          return () => (tell = () => undefined);
        },
        dispose: async () => undefined,
      };
      const manager = new PersistentReviewManager({ store, reviewer, budget, facts: new InMemorySwarmFacts(), checks: new FakeCheckExecutor(), rules: new FakeRiskRules(), sendBack: new FakeSendBackChannel(), merger: new FakeMerger() });
      const unit = captureFixture({ seed: 'quit', policyHash: POLICY.hash });
      await manager.submit(unit);
      await vi.waitFor(() => expect(store.runs(unit.id).map((run) => run.state)).toEqual(['running']));
      const list = vi.spyOn(store, 'list');
      await manager.shutdown();
      await new Promise((resolve) => setImmediate(resolve));
      expect(list, 'the queue is not read after the quit').not.toHaveBeenCalledWith({ states: ['queued_for_budget'] });
      expect(budget.spentOn(localDay(new Date())), 'the day').toEqual(day);
      expect(storedBudget(db, 10).potSpent('sw1'), 'the pot at the next start').toBeCloseTo(pot);
    } finally {
      close();
    }
  });

  it.each([
    ['hangs', () => new Promise<void>(() => undefined), false],
    ['fails', () => Promise.reject(new Error('stop failed')), true],
  ] as const)('is cancelled also when the cancel of another one %s', async (_what, first, quits) => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { store, db, close } = sqliteHarness();
    try {
      store.putPolicy(POLICY);
      const cancelled: string[] = [];
      const reviewer: ReviewerRuntime = { start: async () => undefined, cancel: (runId) => (cancelled.push(runId) === 1 ? first() : Promise.resolve()), subscribe: () => () => undefined, dispose: async () => undefined };
      const manager = new PersistentReviewManager({ store, reviewer, budget: storedBudget(db, 10), facts: new InMemorySwarmFacts(), checks: new FakeCheckExecutor(), rules: new FakeRiskRules(), sendBack: new FakeSendBackChannel(), merger: new FakeMerger() });
      const units = [captureFixture({ seed: 'quit-one', policyHash: POLICY.hash }), captureFixture({ seed: 'quit-two', policyHash: POLICY.hash, agent: 'helper', sessionId: 'session-helper' })];
      for (const unit of units) await manager.submit(unit);
      await vi.waitFor(() => expect(units.flatMap((unit) => store.runs(unit.id)).length, 'both reviews run').toBe(2));
      const shutdown = manager.shutdown();
      if (quits) await shutdown;
      await vi.waitFor(() => expect(cancelled.length, 'both are cancelled').toBe(2));
    } finally {
      close();
      logged.mockRestore();
    }
  });

  it('is charged its cost also when its checkout is removed after its process has ended', async () => {
    const { store, db, close } = sqliteHarness();
    const agents = new InMemoryAgentRuntime();
    const launch = agents.launch.bind(agents);
    vi.spyOn(agents, 'launch').mockImplementation((spec) => launch({ ...spec, firstMessage: '/cost 0.3\n/sleep 600000' }));
    const dispose = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
    const reviewer = new StreamReviewerRuntime({ runtime: agents, checkouts: { prepare: async () => ({ cwd: '/checkout', inputsDir: '/inputs', dispose }) } });
    try {
      store.putPolicy(POLICY);
      const budget = storedBudget(db, 10);
      const manager = new PersistentReviewManager({ store, reviewer, budget, facts: new InMemorySwarmFacts(), checks: new FakeCheckExecutor(), rules: new FakeRiskRules(), sendBack: new FakeSendBackChannel(), merger: new FakeMerger() });
      const unit = captureFixture({ seed: 'quit-checkout', policyHash: POLICY.hash });
      await manager.submit(unit);
      await vi.waitFor(() => expect(agents.launches.length, 'the reviewer runs').toBe(1));
      await manager.shutdown();
      expect(budget.spentOn(localDay(new Date())), 'the day').toEqual({ reservedUsd: 0, reportedUsd: 0.3 });
    } finally {
      await reviewer.dispose();
      await agents.dispose();
      close();
    }
  });
});
