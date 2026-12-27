import { describe, expect, it, vi } from 'vitest';
import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
import { captureFixture, changesetRecord, policySnapshot } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import type { ChangesetRecord, ReviewRunRecord } from '../schemas';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { sqliteHarness } from '../store/sqliteHarness';
import { ThreadDesk } from '../threads/ThreadDesk';
import { lineThread, snapshotFixture } from '../threads/threadFixtures';
import type { ReviewerRuntime } from '../types';
vi.mock('../../swarm/manager/PersistentSwarmManager', () => ({ systemProcesses: { alive: () => false, commandLine: () => undefined, terminate: () => undefined } }));
import { PersistentReviewManager } from './PersistentReviewManager';
import { SqliteReviewBudget } from './SqliteReviewBudget';

const gate = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
};
const policy = policySnapshot();
const checked = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } }), 'overlap-check');
type Patch = { readonly swarmId?: string; readonly policyHash?: string };
const capture = (seed: string, patch: Patch = {}) => captureFixture({ seed, policyHash: policy.hash, files: [{ path: 'src/a.ts', hunks: [' keep\n+new one'] }, { path: 'src/b.ts', hunks: [' keep\n+new one'] }], ...patch });
const interruptedRun = (changeset: ChangesetRecord): ReviewRunRecord => ({ id: 'persisted-run', changesetId: changeset.id, attempt: 1, sessionId: 'old-session', model: 'test', effort: 'low', promptVersion: null, state: 'running', failure: null, pid: 123, reservedUsd: 2, reportedUsd: 0, rejectedCalls: 0, queuedAt: changeset.createdAt, startedAt: changeset.createdAt, endedAt: null });

class Manager extends PersistentReviewManager {
  review(record: ChangesetRecord) { return this.startReview(record); }
}

for (const kind of ['memory', 'sqlite'] as const) describe(`overlapping review work (${kind})`, () => {
  const rig = () => {
    const db = kind === 'sqlite' ? sqliteHarness() : undefined;
    const store = db?.store ?? new InMemoryChangesetStore();
    store.putPolicy(policy);
    store.putPolicy(checked);
    const read = gate();
    const entered = gate();
    const reviewer: ReviewerRuntime = { start: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined), subscribe: () => () => undefined, dispose: async () => undefined };
    const budget = new FakeReviewBudget(10);
    const checks = new FakeCheckExecutor();
    const manager = new Manager({ store, reviewer, budget, facts: new InMemorySwarmFacts(), checks, rules: new FakeRiskRules(), sendBack: new FakeSendBackChannel(), merger: new FakeMerger(), repo: { refreshRef: async () => true, compareRepo: async () => { entered.release(); await read.promise; return []; } }, blobs: { text: async () => { entered.release(); await read.promise; return { ok: true, text: 'keep\nnew one', bytes: 12 }; } } });
    let seq = 0;
    const insert = (seed: string, state: ChangesetRecord['state'] = 'in_review', patch: Patch = {}) => {
      const rows = changesetRecord(capture(seed, patch), ++seq, '2026-11-21T00:00:00.000Z');
      const record = { ...rows.changeset, state };
      store.insert(record, rows.files, rows.hunks);
      return record;
    };
    return { store, manager, reviewer, budget, checks, read, entered, insert, close: async () => { read.release(); await manager.shutdown(); db?.close(); } };
  };

  it.each((['assessed', 'in_review'] as const).flatMap((initial) => (['accepted', 'rejected', 'superseded'] as const).map((state) => ({ initial, state }))))('does not reserve or start from $initial after a comparison overlaps $state', async ({ initial, state }) => {
    const h = rig();
    try {
      const record = h.insert('start', initial);
      const started = h.manager.review(record);
      await h.entered.promise;
      h.store.applyDecision({ id: 'decision', changesetId: record.id, actor: 'user', actorSessionId: null, action: state === 'accepted' ? 'accept' : state === 'rejected' ? 'reject' : 'supersede', fromState: record.state, toState: state, fromRung: record.rung, toRung: record.rung, contentHash: record.contentHash, reason: null, createdAt: record.createdAt }, { state, rung: record.rung, floor: record.floor });
      h.read.release();
      await started;
      expect(h.reviewer.start).not.toHaveBeenCalled();
      expect(h.budget.reservations.size).toBe(0);
      expect(h.store.runs(record.id)).toEqual([]);
    } finally { await h.close(); }
  });

  it('settles the reservation when the state transition is refused', async () => {
    const h = rig();
    try {
      const record = h.insert('refused', 'assessed');
      vi.spyOn(h.store, 'applyDecision').mockReturnValueOnce(undefined);
      h.read.release();
      await expect(h.manager.review(record)).rejects.toThrow('changed meanwhile');
      expect([...h.budget.settled.values()]).toEqual([0]);
      expect(h.budget.reservations.size).toBe(0);
      expect(h.store.runs(record.id)).toEqual([]);
      expect(h.reviewer.start).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('leaves a refused budget release silent and retries a reservation error', async () => {
    const h = rig();
    try {
      const record = h.insert('budget', 'queued_for_budget');
      h.read.release();
      h.budget.setPot(0);
      const events = vi.fn(); h.manager.subscribe(events);
      const decisions = h.store.decisions(record.id);
      expect(await h.manager.releaseQueued()).toBe(0);
      expect(h.store.decisions(record.id)).toEqual(decisions);
      expect(events).not.toHaveBeenCalled();
      vi.spyOn(h.budget, 'reserve').mockImplementationOnce(() => { throw new Error('locked'); });
      await expect(h.manager.releaseQueued()).rejects.toThrow('locked');
      expect(h.store.get(record.id)?.state).toBe('queued_for_budget');
      h.budget.setPot(10);
      expect(await h.manager.releaseQueued()).toBe(1);
    } finally { await h.close(); }
  });

  it('waits for a release during shutdown and prevents its launch', async () => {
    const h = rig();
    try {
      h.insert('quit', 'queued_for_budget');
      const releasing = h.manager.releaseQueued();
      await h.entered.promise;
      let ended = false;
      const stopping = h.manager.shutdown().then(() => { ended = true; });
      await Promise.resolve(); await Promise.resolve();
      expect(ended).toBe(false);
      h.read.release();
      expect(await releasing).toBe(0);
      await stopping;
      expect(h.reviewer.start).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('counts no start when a queued changeset is rejected during comparison', async () => {
    const h = rig();
    try {
      const record = h.insert('count', 'queued_for_budget');
      const releasing = h.manager.releaseQueued();
      await h.entered.promise;
      await h.manager.reject({ changesetId: record.id, expectedHash: record.contentHash, reason: 'declined' }, { kind: 'ui' });
      h.read.release();
      expect(await releasing).toBe(0);
    } finally { await h.close(); }
  });

  it('reads no blobs when no line thread needs carrying', async () => {
    const h = rig();
    try {
      const before = h.insert('empty-before'); const after = h.insert('empty-after');
      h.store.putThread(lineThread(before, { anchor: { level: 'changeset' }, snapshot: { version: 1, context: 'none' } }));
      const text = vi.fn(async () => ({ ok: true as const, text: '', bytes: 0 }));
      const desk = new ThreadDesk({ store: h.store, clock: () => before.createdAt, emit: () => undefined, blobs: { text } });
      await desk.carry(before, after);
      expect(text).not.toHaveBeenCalled();
      expect(h.store.thread('th_000000000001')?.anchoredIn).toBe(after.id);
    } finally { await h.close(); }
  });

  it('reads no files or hunks when every thread is resolved', async () => {
    const h = rig();
    try {
      const before = h.insert('resolved-before'); const after = h.insert('resolved-after');
      h.store.putThread(lineThread(before, { state: 'resolved', resolvedAt: before.createdAt }));
      const files = vi.spyOn(h.store, 'files'); const hunks = vi.spyOn(h.store, 'hunks');
      await new ThreadDesk({ store: h.store, clock: () => before.createdAt, emit: () => undefined }).carry(before, after);
      expect(files).not.toHaveBeenCalled();
      expect(hunks).not.toHaveBeenCalled();
    } finally { await h.close(); }
  });

  it('carries a comment created while its original changeset is superseded', async () => {
    const h = rig();
    try {
      const before = h.insert('create-before');
      const creating = h.manager.thread({ action: 'create', changesetId: before.id, anchor: { level: 'line', file: 0, side: 'new', startLine: 2, endLine: 2 }, body: 'rename this' }, { kind: 'ui' });
      await h.entered.promise;
      const after = capture('create-after');
      await h.manager.submit(after);
      h.read.release();
      const thread = await creating;
      expect(thread).toMatchObject({ anchoredIn: after.id, anchorState: 'current' });
      expect(h.manager.threads(before.id, { kind: 'ui' })).toEqual([]);
    } finally { await h.close(); }
  });

  it.each([false, true])('finishes interrupted captures before recovering earlier reviewers (rejected: %s)', async (rejected) => {
    const h = rig();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const before = h.insert('recover-before'); h.store.putThread(lineThread(before));
      const data = changesetRecord(capture('recover-after'), 2, before.createdAt);
      const after = { ...data.changeset, supersedes: before.id };
      h.store.insert(after, data.files, data.hunks);
      const starting = vi.spyOn(h.manager as unknown as { startReview(record: ChangesetRecord): Promise<void> }, 'startReview');
      const recovering = h.manager.recover();
      await Promise.race([h.entered.promise, recovering]);
      if (rejected) await h.manager.reject({ changesetId: before.id, expectedHash: before.contentHash, reason: 'declined' }, { kind: 'ui' });
      h.read.release();
      await recovering;
      expect(starting).toHaveBeenCalledTimes(1);
      expect(starting.mock.calls[0]?.[0].id).toBe(after.id);
      expect(h.store.get(before.id)?.state).toBe(rejected ? 'rejected' : 'superseded');
      expect(h.store.thread('th_000000000001')?.anchoredIn).toBe(after.id);
      expect(h.store.runs(before.id)).toEqual([]);
      expect(h.store.get(after.id)?.state).not.toBe('captured');
      expect(logged, 'the manager asks for no transition that the state refuses').not.toHaveBeenCalled();
    } finally { logged.mockRestore(); await h.close(); }
  });

  it.each((['captured', 'checking', 'assessed', 'in_review', 'queued_for_budget', 'awaiting_human', 'accepted', 'sent_back', 'rejected', 'superseded'] as const).flatMap((state) => (['running', 'cancelled', 'reported'] as const).map((runState) => ({ state, runState }))))('settles a persisted $runState reviewer on $state before the first carry read', async ({ state, runState }) => {
    const h = rig();
    try {
      const before = h.insert('cleanup-before', state);
      h.store.putThread(lineThread(before));
      const latest = h.insert('cleanup-latest', 'accepted');
      h.budget.reserve(before.swarmId, 'persisted-run', 2);
      h.store.putRun({ ...interruptedRun(before), state: runState, reportedUsd: 0, settledAt: null });
      const processes = { alive: vi.fn(() => true), commandLine: vi.fn(() => 'reviewer old-session'), terminate: vi.fn(() => {
        expect.soft(h.store.get(before.id)?.state).toBe(state);
        expect.soft(h.store.thread('th_000000000001')?.anchoredIn).toBe(before.id);
      }) };
      const cleanupAtRead: boolean[] = [];
      const files = h.store.files.bind(h.store);
      vi.spyOn(h.store, 'files').mockImplementation((id) => {
        cleanupAtRead.push(processes.terminate.mock.calls.length === 1 && h.budget.settled.get('persisted-run') === 2);
        return files(id);
      });
      const recovering = h.manager.recover(processes);
      await Promise.race([h.entered.promise, recovering]);
      expect.soft(cleanupAtRead).toEqual([true]);
      expect.soft(processes.alive).toHaveBeenCalledWith(123);
      expect.soft(processes.commandLine).toHaveBeenCalledWith(123);
      expect.soft(processes.terminate).toHaveBeenCalledWith(123);
      expect.soft(h.budget.settled.get('persisted-run')).toBe(2);
      expect.soft(h.budget.reservations.size).toBe(0);
      expect.soft(h.store.runs(before.id)[0]).toMatchObject({ state: runState === 'running' ? 'failed' : runState, reportedUsd: 2, settledAt: expect.any(String) });
      h.read.release(); await recovering;
      expect.soft(h.store.thread('th_000000000001')?.anchoredIn).toBe(latest.id);
      expect.soft(h.store.runs(before.id)).toHaveLength(1);
      expect.soft(h.reviewer.start).not.toHaveBeenCalled();
      await h.manager.recover(processes);
      expect.soft(processes.terminate).toHaveBeenCalledTimes(1);
    } finally { await h.close(); }
  });

  it.each(['captured', 'in_review', 'accepted'] as const)('recovers through a superseded intermediate into a latest %s capture', async (state) => {
    const h = rig();
    try {
      const before = h.insert('interrupted-first');
      h.store.putThread(lineThread(before));
      const middle = h.insert('interrupted-middle', 'superseded');
      h.store.putThread(lineThread(middle, { id: 'th_000000000002', messages: [{ ...lineThread(middle).messages[0]!, id: 'tm_000000000002' }] }));
      const latest = h.insert('interrupted-latest', state);
      const carried: string[] = [];
      h.manager.subscribe((event) => { if (event.type === 'review.thread') carried.push(event.threadId); });
      const recovering = h.manager.recover();
      await Promise.race([h.entered.promise, recovering]);
      expect(h.reviewer.start).not.toHaveBeenCalled();
      h.read.release(); await recovering;
      expect(carried.slice(0, 2)).toEqual(['th_000000000001', 'th_000000000002']);
      expect(h.store.get(before.id)?.state).toBe('superseded');
      expect(h.store.get(middle.id)?.state).toBe('superseded');
      expect(h.store.thread('th_000000000001')?.anchoredIn).toBe(latest.id);
      expect(h.store.thread('th_000000000002')?.anchoredIn).toBe(latest.id);
      expect(h.store.runs(before.id)).toEqual([]);
      expect(h.store.runs(middle.id)).toEqual([]);
    } finally { await h.close(); }
  });

  it.each(['rejected', 'sent_back', 'merged'] as const)('carries unresolved threads without a predecessor link and keeps resolved history after %s', async (state) => {
    const h = rig();
    try {
      const before = h.insert('history-before', state === 'merged' ? 'accepted' : state);
      if (state === 'merged') h.store.applyDecision({ id: 'merge-history', changesetId: before.id, actor: 'user', actorSessionId: null, action: 'merge', fromState: 'accepted', toState: 'accepted', fromRung: before.rung, toRung: before.rung, contentHash: before.contentHash, reason: null, createdAt: before.createdAt }, { state: 'accepted', rung: before.rung, floor: before.floor, mergedCommit: before.checkpointCommit });
      const thread = lineThread(before);
      h.store.putThread(thread);
      const resolved = lineThread(before, { id: 'th_000000000002', state: 'resolved', resolvedAt: before.createdAt, messages: [{ ...thread.messages[0]!, id: 'tm_000000000002', state: 'sent', sentIn: 'send-history' }] });
      h.store.putThread(resolved);
      const latest = h.insert('history-latest', 'accepted');
      expect(latest.supersedes).toBeNull();
      const recovering = h.manager.recover();
      await Promise.race([h.entered.promise, recovering]);
      h.read.release(); await recovering;
      expect(h.store.thread(thread.id)?.anchoredIn).toBe(latest.id);
      expect(h.store.thread(resolved.id)).toEqual(resolved);
      expect(h.store.get(before.id)?.state).toBe(state === 'merged' ? 'accepted' : state === 'sent_back' ? 'superseded' : 'rejected');
    } finally { await h.close(); }
  });

  const recoversOthers = async (h: ReturnType<typeof rig>) => {
    const others = (['captured', 'in_review', 'queued_for_budget'] as const).map((state) => h.insert(`other-${state}`, state, { swarmId: `sw-${state}` }));
    h.read.release();
    await h.manager.recover();
    expect(others.map((changeset) => [h.store.get(changeset.id)?.state, h.store.runs(changeset.id).length]), 'every other swarm has its review running').toEqual(others.map(() => ['in_review', 1]));
  };

  it('recovers the other swarms when a carry fails, and repeats the carry at the next start', async () => {
    const h = rig();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const before = h.insert('refused-before'); h.store.putThread(lineThread(before));
      const latest = h.insert('refused-latest', 'captured');
      const write = vi.spyOn(h.store, 'putThread').mockImplementation(() => { throw new Error('the thread is refused'); });
      await recoversOthers(h);
      expect(h.store.get(latest.id)?.state, 'the capture whose carry failed goes on').toBe('in_review');
      expect(h.store.thread('th_000000000001')?.anchoredIn, 'the thread stays where it was').toBe(before.id);
      expect(logged).toHaveBeenCalledWith('review recovery', expect.objectContaining({ message: 'the thread is refused' }));
      write.mockRestore();
      await h.manager.recover();
      expect(h.store.thread('th_000000000001')?.anchoredIn, 'the next start carries the thread').toBe(latest.id);
    } finally { logged.mockRestore(); await h.close(); }
  });

  it('recovers the other swarms when the settlement of one run fails', async () => {
    const h = rig();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      h.store.putRun(interruptedRun(h.insert('unsettled')));
      vi.spyOn(h.budget, 'settle').mockImplementationOnce(() => { throw new Error('locked'); });
      await recoversOthers(h);
      expect(logged).toHaveBeenCalledWith('review recovery', expect.objectContaining({ message: 'locked' }));
    } finally { logged.mockRestore(); await h.close(); }
  });

  it('starts and decides nothing when the app quits while recovery reads a file', async () => {
    const h = rig();
    try {
      const before = h.insert('quit-before'); h.store.putThread(lineThread(before));
      h.insert('quit-latest', 'accepted');
      const states = ['captured', 'checking', 'assessed', 'in_review', 'queued_for_budget'] as const;
      const waiting = states.map((state) => h.insert(`quit-${state}`, state, { swarmId: `sw-${state}`, policyHash: checked.hash }));
      const { checkpoint } = await new FakeCheckExecutor().run({ ...waiting[2]!, changesetId: waiting[2]!.id, policy: checked.effective });
      h.store.putCheck(checkpoint);
      const recovering = h.manager.recover();
      await Promise.race([h.entered.promise, recovering]);
      await h.manager.shutdown();
      h.read.release(); await recovering;
      expect(h.checks.requests, 'no check starts after the quit').toEqual([]);
      expect(h.reviewer.start).not.toHaveBeenCalled();
      expect(waiting.map((changeset) => h.store.get(changeset.id)?.state), 'every changeset waits for the next start').toEqual(states);
    } finally { await h.close(); }
  });

  it('leaves a capture that is stored during the quit to the next start', async () => {
    const h = rig();
    try {
      h.store.putThread(lineThread(h.insert('late-before')));
      const late = capture('late-capture', { policyHash: checked.hash });
      const submitting = h.manager.submit(late);
      await h.entered.promise;
      await h.manager.shutdown();
      h.read.release(); await submitting;
      expect(h.checks.requests, 'no check starts after the quit').toEqual([]);
      expect(h.store.get(late.id)?.state).toBe('captured');
    } finally { await h.close(); }
  });

  it('carries into the latest capture when another capture finishes during a read', async () => {
    const h = rig();
    try {
      const before = h.insert('chain-before'); h.store.putThread(lineThread(before));
      const middle = capture('chain-middle'); const latest = capture('chain-latest');
      const submitting = h.manager.submit(middle);
      await h.entered.promise;
      await h.manager.submit(latest);
      h.read.release(); await submitting;
      expect(h.store.thread('th_000000000001')?.anchoredIn).toBe(latest.id);
    } finally { await h.close(); }
  });

  it.each(['accepted', 'rejected'] as const)('starts the stored capture after %s during carry', async (state) => {
    const h = rig();
    try {
      const record = h.insert('previous', 'awaiting_human');
      h.store.putThread(lineThread(record));
      const next = capture('next');
      const submitted = h.manager.submit(next);
      await h.entered.promise;
      if (state === 'accepted') await h.manager.accept({ changesetId: record.id, expectedHash: record.contentHash, expectedRung: record.rung, withoutReviewer: true }, { kind: 'ui' });
      else await h.manager.reject({ changesetId: record.id, expectedHash: record.contentHash, reason: 'declined' }, { kind: 'ui' });
      h.read.release();
      await submitted;
      expect(h.store.get(record.id)?.state).toBe(state === 'accepted' ? 'superseded' : 'rejected');
      expect(h.store.get(next.id)?.state).not.toBe('captured');
    } finally { await h.close(); }
  });

  it('starts the stored capture when cancelling the superseded work fails', async () => {
    const h = rig();
    try {
      const record = h.insert('cancel-fails');
      h.store.putThread(lineThread(record));
      const next = capture('after-cancel-fails');
      const stop = vi.spyOn(h.manager as unknown as { stopWork(): Promise<void> }, 'stopWork').mockRejectedValueOnce(new Error('cancel failed'));
      h.read.release();
      await expect(h.manager.submit(next)).rejects.toThrow('cancel failed');
      expect(h.store.get(next.id)?.state).not.toBe('captured');
      stop.mockRestore();
    } finally { await h.close(); }
  });

  it.each(['reply', 'edit', 'resolve', 'delete', 'create'] as const)('carries current threads after a concurrent %s', async (action) => {
    const h = rig();
    try {
      const previous = h.insert('threads-before');
      const next = h.insert('threads-after');
      const thread = lineThread(previous);
      h.store.putThread(thread);
      const text = vi.fn(async () => { h.entered.release(); await h.read.promise; return { ok: true as const, text: 'keep\nnew one', bytes: 12 }; });
      const desk = new ThreadDesk({ store: h.store, clock: () => '2026-11-22T00:00:00.000Z', emit: () => undefined, blobs: { text } });
      const carrying = desk.carry(previous, next);
      await h.entered.promise;
      if (action === 'create') h.store.putThread(lineThread(previous, { id: 'th_000000000002', messages: [{ ...thread.messages[0]!, id: 'tm_000000000002' }], anchor: { level: 'line', filePath: 'src/b.ts', fileIdx: 1, side: 'new', startLine: 2, endLine: 2, hunkHash: null }, snapshot: snapshotFixture(previous, { path: 'src/b.ts' }) }));
      else if (action === 'edit') await desk.apply({ action, threadId: thread.id, messageId: thread.messages[0]!.id, body: 'edited' });
      else if (action === 'reply') await desk.apply({ action, threadId: thread.id, body: 'reply' });
      else await desk.apply({ action, threadId: thread.id });
      h.read.release();
      await carrying;
      expect(text).toHaveBeenCalledTimes(action === 'create' ? 2 : 1);
      const current = h.store.thread(thread.id);
      if (action === 'delete') expect(current).toBeUndefined();
      else if (action === 'resolve') expect(current).toMatchObject({ state: 'resolved', anchoredIn: previous.id });
      else {
        expect(current?.anchoredIn).toBe(next.id);
        if (action === 'edit') expect(current?.messages[0]?.body).toBe('edited');
        if (action === 'reply') expect(current?.messages.map((message) => message.body)).toEqual([thread.messages[0]!.body, 'reply']);
        if (action === 'create') expect(h.store.thread('th_000000000002')).toMatchObject({ anchoredIn: next.id, anchorState: 'moved', anchor: { filePath: 'src/b.ts' } });
      }
    } finally { await h.close(); }
  });
});

it('charges an interrupted run once when the app crashes between the two writes of its settlement', async () => {
  const { store, db, close } = sqliteHarness();
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    store.putPolicy(policy);
    const start = () => {
      const budget = new SqliteReviewBudget({ db, potUsd: () => 10, dailyUsd: () => 10, dayOf: (at) => at.toISOString().slice(0, 10), now: () => new Date('2026-11-21T00:00:00.000Z') });
      const reviewer: ReviewerRuntime = { start: async () => undefined, cancel: async () => undefined, subscribe: () => () => undefined, dispose: async () => undefined };
      return { budget, manager: new PersistentReviewManager({ store, reviewer, budget, facts: new InMemorySwarmFacts(), checks: new FakeCheckExecutor(), rules: new FakeRiskRules(), sendBack: new FakeSendBackChannel(), merger: new FakeMerger() }) };
    };
    const crashed = start();
    const rows = changesetRecord(capture('charged-once'), 1, '2026-11-21T00:00:00.000Z');
    store.insert({ ...rows.changeset, state: 'accepted' }, rows.files, rows.hunks);
    crashed.budget.reserve('sw1', 'persisted-run', 2);
    store.putRun(interruptedRun(rows.changeset));
    let writes = 0;
    const crashAfterOne = <Args extends unknown[]>(write: (...args: Args) => void) => (...args: Args): void => {
      writes += 1;
      if (writes > 1) throw new Error('the app crashed');
      write(...args);
    };
    const originals = { putRun: store.putRun.bind(store), settle: crashed.budget.settle.bind(crashed.budget) };
    const putRun = vi.spyOn(store, 'putRun').mockImplementation(crashAfterOne(originals.putRun));
    vi.spyOn(crashed.budget, 'settle').mockImplementation(crashAfterOne(originals.settle));
    await crashed.manager.recover();
    expect(writes, 'the crash lies between the two writes').toBe(2);
    putRun.mockRestore();
    const restarted = start();
    await restarted.manager.recover();
    const day = restarted.budget.spentOn('2026-11-21');
    expect(day.reservedUsd + day.reportedUsd, 'the day has the run once').toBe(2);
    expect(restarted.budget.potSpent('sw1'), 'the pot has the run once').toBe(2);
    expect(store.run('persisted-run')).toMatchObject({ state: 'failed', failure: 'app-exit' });
  } finally { logged.mockRestore(); close(); }
});
