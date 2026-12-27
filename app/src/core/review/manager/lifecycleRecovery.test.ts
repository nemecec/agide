import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import { FakeCheckExecutor, FakeMerger, FakeReviewBudget, FakeRiskRules, FakeSendBackChannel, InMemorySwarmFacts } from '../fakes/fakes';
import { captureFixture, policySnapshot, changesetRecord } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import { InMemoryReviewerRuntime } from '../reviewer/InMemoryReviewerRuntime';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { sqliteHarness } from '../store/sqliteHarness';
import { type InMemoryReviewManagerDeps } from './InMemoryReviewManager';

vi.mock('../../swarm/manager/PersistentSwarmManager', () => ({ systemProcesses: { alive: () => false, commandLine: () => undefined, terminate: () => undefined } }));
import { PersistentReviewManager } from './PersistentReviewManager';

const policy = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['test'] } }), 'lifecycle');
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
function rig(patch: Partial<InMemoryReviewManagerDeps> = {}) {
  const store = patch.store ?? new InMemoryChangesetStore();
  store.putPolicy(policy);
  const agents = new InMemoryAgentRuntime();
  const reviewer = new InMemoryReviewerRuntime({ runtime: agents, script: () => '/text nothing', onReportCall: async () => undefined });
  const facts = new InMemorySwarmFacts();
  facts.addSwarm('sw1', { folderId: 'folder', defaultTarget: 'main', callerSessionId: 'session-starter' });
  facts.addAgent('sw1', { name: 'worker', sessionId: 'session-worker' });
  const checks = new FakeCheckExecutor();
  const sendBack = new FakeSendBackChannel();
  const merger = new FakeMerger();
  const manager = new PersistentReviewManager({ store, facts, checks, sendBack, merger, reviewer, rules: new FakeRiskRules(), budget: new FakeReviewBudget(10), ...patch });
  closers.push(async () => { await manager.shutdown(); await reviewer.dispose(); await agents.dispose(); });
  return { manager, store, checks, sendBack, merger };
}
const unit = (seed: string) => captureFixture({ seed, policyHash: policy.hash });
const ready = async (h: ReturnType<typeof rig>, id: string) => vi.waitFor(() => expect(h.store.get(id)?.state, 'the pipeline accepted the passed check').toBe('accepted'));

it.each([false, true])('preserves checking at shutdown during repeat=%s', async (repeat) => {
  const h = rig({ checkDecision: { rerun: () => repeat, decide: () => ({ kind: 'accept' }) } });
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const run = h.checks.run.bind(h.checks);
  h.checks.run = async (request) => { if ((request.rerunOf !== undefined) === repeat) { entered(); await held; } return run(request); };
  h.checks.cancel = async () => { release(); };
  const capture = unit(`quit-${repeat}`);
  await h.manager.submit(capture);
  await started;
  await h.manager.shutdown();
  expect(h.store.get(capture.id)?.state, 'unfinished checks remain recoverable').toBe('checking');
});

it('shutdown waits until merge records exist', async () => {
  const h = rig(); const capture = unit('merge-close');
  await h.manager.submit(capture); await ready(h, capture.id);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const merge = h.merger.merge.bind(h.merger);
  const steps = vi.fn(async (input: Parameters<typeof merge>[0]) => { await held; return merge(input); });
  h.merger.merge = steps;
  const work = h.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: false }, { kind: 'ui' });
  await vi.waitFor(() => expect(steps, 'the git steps run').toHaveBeenCalled());
  let closed = false;
  const closing = h.manager.shutdown().then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const early = closed;
  release(); await work; await closing;
  expect(early, 'merge persistence holds shutdown').toBe(false);
  expect(h.store.get(capture.id)?.mergedCommit, 'the merge is recorded').not.toBeNull();
  await expect(h.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: false }, { kind: 'ui' }), 'closed managers refuse merge').rejects.toThrow('closing');
});

it.each(['pending', 'failed', 'unstored'] as const)('blocks a %s capture even with an accepted predecessor', async (state) => {
  const h = rig({ repo: { compareRepo: async () => [], refreshRef: async () => true, latestJob: () => ({ id: 'job', swarmId: 'sw1', agent: 'worker', sessionId: 'session-worker', trigger: 'agent-ended', state: state === 'unstored' ? 'pending' : state, changesetId: null, error: state === 'pending' ? null : 'disk', createdAt: '', endedAt: null }) } });
  const capture = unit(state); await h.manager.submit(capture); await ready(h, capture.id);
  expect(h.manager.mergeGate('sw1').open, 'unfinished capture closes the gate').toBe(false);
  expect(h.manager.mergeGate('sw1', ['worker']).open, 'only a failed capture can be explicitly excluded').toBe(state !== 'pending');
});

it.each([false, true])('restores comments after refused delivery, throwing=%s', async (throwing) => {
  const h = rig(); const capture = unit('send'); await h.manager.submit(capture); await ready(h, capture.id);
  await h.manager.thread({ action: 'create', changesetId: capture.id, anchor: { level: 'changeset' }, body: 'Please explain this' }, { kind: 'ui' });
  const deliver = h.sendBack.deliver.bind(h.sendBack);
  h.sendBack.deliver = async () => { if (throwing) throw new Error('unreachable'); return { delivered: false, why: 'unreachable' }; };
  const input = { changesetId: capture.id, expectedHash: capture.contentHash };
  await h.manager.sendBack(input, { kind: 'ui' });
  expect(h.store.threads('sw1/worker')[0]?.state, 'undelivered thread returns to draft').toBe('draft');
  expect(h.manager.sendBackPreview(input, { kind: 'ui' }).threads, 'the retry includes the unsent comment').toBe(1);
  h.sendBack.deliver = deliver;
  await h.manager.sendBack(input, { kind: 'ui' });
  expect(h.sendBack.sent[0]?.message, 'the agent receives the original comment').toContain('Please explain this');
});

it('stores the next capture when the stored report of the agent cannot be read', async () => {
  const db = sqliteHarness(); closers.push(() => db.close());
  const h = rig({ store: db.store });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const [seed, claim] of [['cut', '{'], ['wrong', '{"summary":1}']] as const) {
    db.db.prepare('INSERT OR REPLACE INTO review_outcomes (scope, claim) VALUES (?, ?)').run('sw1/worker', claim);
    expect(db.store.outcome('sw1/worker'), `the report ${seed} counts as none`).toBeUndefined();
    expect((await h.manager.submit(unit(seed))).id, 'the work is stored').toBe(db.store.latest('sw1', 'worker')?.id);
  }
  expect(warn.mock.calls.flat().join(' '), 'the log names the row').toContain('sw1/worker');
  warn.mockRestore();
  await h.manager.shutdown();
});

it('persists outcomes across managers and consumes them only with a successful insert', async () => {
  const db = sqliteHarness(); closers.push(() => db.close());
  const h = rig({ store: db.store });
  const claim = { summary: 'needs a person', confidence: 'low' as const, testsRun: [], unverified: [], requestRung: 'D' as const };
  db.store.putOutcome('sw1/worker', claim);
  const second = rig({ store: db.store });
  const insert = vi.spyOn(db.store, 'insert').mockImplementationOnce(() => { throw new Error('full'); });
  await expect(second.manager.submit(unit('failed-insert')), 'a failed insert propagates').rejects.toThrow('full');
  expect(db.store.outcome('sw1/worker'), 'failed insertion preserves the report').toEqual(claim);
  insert.mockRestore();
  const saved = await second.manager.submit(unit('saved'));
  expect(saved.rung, 'the persisted requested rung applies').toBe('D');
  expect(db.store.outcome('sw1/worker'), 'the next capture consumes the report').toBeUndefined();
  await h.manager.shutdown();
});

it('does not store escalation reasons while a merge holds decisions', async () => {
  const h = rig(); const capture = unit('escalate'); await h.manager.submit(capture); await ready(h, capture.id);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  h.merger.merge = async () => { await held; return { ok: false, from: '', why: 'dirty' }; };
  const work = h.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: false }, { kind: 'ui' });
  const input = { changesetId: capture.id, toRung: 'D' as const, reason: 'needs review' };
  const caller = { kind: 'session' as const, sessionId: 'session-worker', folderId: 'folder' };
  await expect(h.manager.requestEscalation(input, caller), 'merge holds escalation').rejects.toThrow('merge');
  await expect(h.manager.escalate(input, { kind: 'ui' }), 'merge holds user escalation too').rejects.toThrow('merge');
  await expect(h.manager.sendBack({ changesetId: capture.id, expectedHash: capture.contentHash }, { kind: 'ui' }), 'merge holds send-back decisions').rejects.toThrow('merge');
  const reasons = h.store.reasons(capture.id);
  release(); await work;
  expect(reasons.some((reason) => reason.id === 'agent.requested' || reason.id === 'user.escalated'), 'refusal stores no escalation').toBe(false);
  expect((await h.manager.requestEscalation(input, caller)).rung, 'retry applies the requested rung').toBe('D');
});

it.each(['putCheck', 'addReasons'] as const)('retries a transient %s failure', async (method) => {
  const h = rig();
  vi.spyOn(h.store, method).mockImplementationOnce(() => { throw new Error('locked'); });
  const capture = unit(method);
  if (method === 'addReasons') {
    // The submission stores its initial reasons before the pipeline starts.
    vi.restoreAllMocks();
    const assess = h.checks.run.bind(h.checks);
    let failed = false;
    h.checks.run = async (request) => { const result = await assess(request); if (!failed) { failed = true; vi.spyOn(h.store, method).mockImplementationOnce(() => { throw new Error('locked'); }); } return result; };
  }
  await h.manager.submit(capture); await ready(h, capture.id);
});

it('retries a budget reservation failure without abandoning assessed work', async () => {
  const budget = new FakeReviewBudget(10);
  vi.spyOn(budget, 'reserve').mockImplementationOnce(() => { throw new Error('locked'); });
  const h = rig({ budget });
  h.store.putOutcome('sw1/worker', { summary: 'review', confidence: 'low', testsRun: [], unverified: [], requestRung: 'D' });
  const capture = unit('reserve');
  await h.manager.submit(capture);
  await vi.waitFor(() => expect(h.store.get(capture.id)?.state, 'the retry reaches a human decision').toBe('awaiting_human'));
  expect(h.store.runs(capture.id).length, 'review starts after reservation recovers').toBeGreaterThan(0);
});

it('keeps an outcome when SQLite rolls back the changeset transaction', () => {
  const db = sqliteHarness(); closers.push(() => db.close()); db.store.putPolicy(policy);
  const claim = { summary: 'review', confidence: 'low' as const, testsRun: [], unverified: [], requestRung: 'D' as const };
  db.store.putOutcome('sw1/worker', claim);
  const rows = changesetRecord(unit('outcome-rollback'), 1, '2026-01-01T00:00:00.000Z');
  db.db.exec("CREATE TRIGGER refuse_capture BEFORE INSERT ON review_changesets BEGIN SELECT RAISE(ABORT, 'full'); END");
  expect(() => db.store.insert({ ...rows.changeset, claim: { source: 'report_outcome', ...claim } }, rows.files, rows.hunks), 'capture failure rolls back').toThrow('full');
  expect(db.store.outcome('sw1/worker'), 'report consumption belongs to the insertion transaction').toEqual(claim);
});

it.each(['checking', 'in_review'] as const)('startup snapshot leaves a resumed %s pipeline alone', async (state) => {
  const checks = new FakeCheckExecutor();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const run = vi.spyOn(checks, 'run').mockImplementation(async (request) => { await held; return new FakeCheckExecutor().run(request); });
  const reviewer = { start: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined), subscribe: () => () => undefined, dispose: async () => undefined };
  const h = rig({ checks, reviewer });
  const saved = h.store.list();
  if (state === 'in_review') { h.store.putOutcome('sw1/worker', { summary: 'review', confidence: 'low', testsRun: [], unverified: [], requestRung: 'D' }); release(); }
  const capture = unit(`resumed-${state}`);
  await h.manager.submit(capture);
  await vi.waitFor(() => expect(h.store.get(capture.id)?.state, 'the resumed pipeline started').toBe(state));
  const recovering = h.manager.recover(undefined, saved);
  await Promise.resolve();
  release();
  await recovering;
  expect(run, 'recovery does not duplicate the live check').toHaveBeenCalledTimes(1);
  expect(reviewer.cancel, 'recovery does not cancel the live reviewer').not.toHaveBeenCalled();
  expect(reviewer.start, 'only the resumed pipeline starts the reviewer').toHaveBeenCalledTimes(state === 'in_review' ? 1 : 0);
  release();
});

it('persistent pipeline failure requires a person and records its cause', async () => {
  const pipelineFailed = vi.fn();
  const h = rig({ pipelineFailed });
  vi.spyOn(h.store, 'putCheck').mockImplementation(() => { throw new Error('check storage full'); });
  const capture = unit('permanent-failure');
  await h.manager.submit(capture);
  await vi.waitFor(() => expect(h.store.get(capture.id)?.state, 'failed processing reaches a person').toBe('awaiting_human'));
  expect(h.store.get(capture.id)?.rung, 'unchecked work requires human review').toBe('C');
  expect(h.store.reasons(capture.id), 'the failure is stored with its cause').toEqual(expect.arrayContaining([expect.objectContaining({ id: 'check.not_run', minRung: 'C', evidence: { error: 'check storage full' } })]));
  expect(h.store.decisions(capture.id).at(-1)?.reason, 'the decision names the failure').toContain('check storage full');
  expect(pipelineFailed, 'the pipeline alert names the failure').toHaveBeenCalledWith(expect.objectContaining({ rung: 'C' }), 'check storage full');
});

it('merge decisions retain the caller session', async () => {
  const h = rig(); const capture = unit('merge-session');
  await h.manager.submit(capture); await ready(h, capture.id);
  await h.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: false }, { kind: 'session', sessionId: 'session-starter', folderId: 'folder' });
  expect(h.store.decisions(capture.id).at(-1), 'the merge records the requesting session').toMatchObject({ action: 'merge', actorSessionId: 'session-starter' });
});

it('recovery leaves a reviewer released during this startup unsettled', async () => {
  const budget = new FakeReviewBudget(0);
  const reviewer = { start: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined), subscribe: () => () => undefined, dispose: async () => undefined };
  const h = rig({ budget, reviewer });
  h.store.putOutcome('sw1/worker', { summary: 'review', confidence: 'low', testsRun: [], unverified: [], requestRung: 'D' });
  const capture = unit('released-before-recover'); await h.manager.submit(capture);
  await vi.waitFor(() => expect(h.store.get(capture.id)?.state, 'budget initially queues review').toBe('queued_for_budget'));
  const saved = h.store.list(); budget.setPot(10); await h.manager.releaseQueued();
  const settle = vi.spyOn(budget, 'settle');
  await h.manager.recover(undefined, saved);
  expect(settle, 'startup does not charge its own live reviewer').not.toHaveBeenCalled();
  expect(reviewer.start, 'startup starts the queued reviewer once').toHaveBeenCalledTimes(1);
  expect(h.store.runs(capture.id)[0]?.state, 'the current reviewer remains running').toBe('running');
});

it('recovers remaining changesets when a saved changeset has been removed', async () => {
  const h = rig();
  const gone = changesetRecord(unit('gone'), 1, '2026-01-01T00:00:00Z').changeset;
  const rows = changesetRecord(unit('remaining'), 1, '2026-01-01T00:00:00Z');
  h.store.insert(rows.changeset, rows.files, rows.hunks);
  await h.manager.recover(undefined, [{ ...gone, swarmId: 'removed' }, rows.changeset]);
  await ready(h, rows.changeset.id);
});

it.each([false, true])('recovers other work after ended send-back, storage refuses=%s', async (refuses) => {
  const facts = new InMemorySwarmFacts();
  facts.addSwarm('sw1', { folderId: 'folder', defaultTarget: 'main' });
  facts.addAgent('sw1', { name: 'worker', state: 'done' });
  const h = rig({ facts });
  const sent = changesetRecord(unit('sent-ended'), 1, '2026-01-01T00:00:00Z');
  h.store.insert({ ...sent.changeset, state: 'sent_back' }, sent.files, sent.hunks);
  const other = changesetRecord({ ...unit('other-ended'), subject: { kind: 'swarm-agent', swarmId: 'sw1', agent: 'other' } }, 1, '2026-01-01T00:00:00Z');
  h.store.insert(other.changeset, other.files, other.hunks);
  if (refuses) vi.spyOn(h.manager, 'noNewCapture').mockRejectedValueOnce(new Error('locked'));
  await h.manager.recover();
  expect(h.store.get(sent.changeset.id)?.state, 'ended send-back reaches a person when storage permits').toBe(refuses ? 'sent_back' : 'awaiting_human');
  await ready(h, other.changeset.id);
});

it('processing failure preserves a stored rung even when its initial reasons are missing', async () => {
  const h = rig();
  const rows = changesetRecord(unit('high-rung'), 1, '2026-01-01T00:00:00Z');
  h.store.insert({ ...rows.changeset, rung: 'D', floor: 'D' }, rows.files, rows.hunks);
  vi.spyOn(h.store, 'putCheck').mockImplementation(() => { throw new Error('full'); });
  await h.manager.recover();
  expect(h.store.get(rows.changeset.id), 'failure cannot lower either stored rung').toMatchObject({ state: 'awaiting_human', rung: 'D', floor: 'D' });
});

it('processing failure has its own reason when check.not_run already exists', async () => {
  const budget = new FakeReviewBudget(10);
  vi.spyOn(budget, 'reserve').mockImplementation(() => { throw new Error('budget locked'); });
  const h = rig({ budget });
  const low = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['test'] }, rungs: { 'check.not_run': 'A' } }), 'low-check');
  h.store.putPolicy(low);
  const capture = { ...unit('separate-reason'), policyHash: low.hash };
  h.checks.set(capture.id, 'not_run');
  await h.manager.submit(capture);
  await vi.waitFor(() => expect(h.store.get(capture.id)?.state, 'processing failure reaches a person').toBe('awaiting_human'));
  expect(h.store.reasons(capture.id).filter((reason) => reason.id === 'check.not_run').map((reason) => reason.subject), 'check and processing reasons coexist').toEqual(['', 'processing']);
  expect(h.store.get(capture.id)?.rung, 'the processing reason raises the rung').toBe('C');
});

it('retries through longer storage refusal with increasing pauses', async () => {
  const h = rig();
  const write = h.store.putCheck.bind(h.store); const times: number[] = [];
  vi.spyOn(h.store, 'putCheck').mockImplementation((row) => { times.push(Date.now()); if (times.length < 4) throw new Error('locked'); write(row); });
  const capture = unit('long-refusal'); await h.manager.submit(capture); await ready(h, capture.id);
  expect(times.length, 'storage is retried beyond one failure').toBeGreaterThanOrEqual(4);
  expect(times[2]! - times[1]!, 'the second pause grows').toBeGreaterThanOrEqual(180);
  expect(times[3]! - times[2]!, 'the last pause grows').toBeGreaterThanOrEqual(380);
});

it('alerts even when storage refuses the processing reason', async () => {
  const pipelineFailed = vi.fn(); const h = rig({ pipelineFailed });
  vi.spyOn(h.store, 'putCheck').mockImplementation(() => { throw new Error('check full'); });
  const capture = unit('alert-without-reason'); await h.manager.submit(capture);
  vi.spyOn(h.store, 'addReasons').mockImplementation(() => { throw new Error('reason full'); });
  await vi.waitFor(() => expect(pipelineFailed, 'an unavailable reason store cannot hide the alert').toHaveBeenCalledWith(expect.objectContaining({ id: capture.id }), 'check full'));
});

it.each(['quit', 'supersede'] as const)('does not retry after %s', async (action) => {
  const h = rig();
  const put = vi.spyOn(h.store, 'putCheck').mockImplementationOnce(() => { throw new Error('locked'); });
  const attempts = vi.spyOn(h.manager as unknown as { continuePipeline(id: string): Promise<void> }, 'continuePipeline');
  const capture = unit(`no-retry-${action}`); await h.manager.submit(capture);
  await vi.waitFor(() => expect(put, 'the first write failed before the interruption').toHaveBeenCalledTimes(1));
  if (action === 'quit') await h.manager.shutdown();
  else { await h.manager.submit(unit('replacement')); await new Promise((resolve) => setTimeout(resolve, 150)); }
  expect(attempts.mock.calls.filter(([id]) => id === capture.id), 'the abandoned pipeline is not attempted again').toHaveLength(1);
  expect(put.mock.calls.filter(([row]) => row.changesetId === capture.id), 'the abandoned pipeline has only its original write').toHaveLength(1);
});

it('send-back delivers even if stopping the reviewer fails', async () => {
  const h = rig(); const capture = unit('cancel-refused'); await h.manager.submit(capture); await ready(h, capture.id);
  vi.spyOn(h.checks, 'cancel').mockRejectedValueOnce(new Error('cannot stop'));
  await h.manager.sendBack({ changesetId: capture.id, expectedHash: capture.contentHash, message: 'Please fix' }, { kind: 'ui' });
  expect(h.sendBack.sent, 'stopping failure does not prevent delivery').toHaveLength(1);
});

it.each([false, true])('ended reviewer is settled across restart, cancelled=%s', async (cancelled) => {
  let notify!: (event: import('../types').ReviewerEvent) => void;
  const reviewer = { start: async () => undefined, cancel: async () => undefined, subscribe: (listener: typeof notify) => { notify = listener; return () => undefined; }, dispose: async () => undefined };
  const budget = new FakeReviewBudget(10); const h = rig({ budget, reviewer });
  h.store.putOutcome('sw1/worker', { summary: 'review', confidence: 'low', testsRun: [], unverified: [], requestRung: 'D' });
  const capture = unit(`settled-${cancelled}`); await h.manager.submit(capture);
  await vi.waitFor(() => expect(h.store.runs(capture.id), 'the reviewer started').toHaveLength(1));
  const run = h.store.runs(capture.id)[0]!;
  if (cancelled) await h.manager.reject({ changesetId: capture.id, expectedHash: capture.contentHash, reason: 'declined' }, { kind: 'ui' });
  notify({ type: 'ended', runId: run.id, sessionId: run.sessionId!, deniedRequests: 0, costUsd: 0.002, failure: 'no-report' });
  expect(h.store.run(run.id)?.settledAt, 'the end records settlement').toEqual(expect.any(String));
  await h.manager.shutdown();
  const next = rig({ store: h.store, budget, reviewer }); const settle = vi.spyOn(budget, 'settle');
  await next.manager.recover();
  expect(settle.mock.calls.filter(([id]) => id === run.id), 'restart does not charge the ended reviewer twice').toEqual([]);
});

it.each([false, true])('merge returns the agents left out, preview=%s', async (dryRun) => {
  const facts = new InMemorySwarmFacts(); facts.addSwarm('sw1', { folderId: 'folder', defaultTarget: 'main' });
  facts.addAgent('sw1', { name: 'worker' }); facts.addAgent('sw1', { name: 'omitted' });
  const h = rig({ facts }); const capture = unit(`excluded-${dryRun}`); await h.manager.submit(capture); await ready(h, capture.id);
  const other = changesetRecord(captureFixture({ seed: 'omit', agent: 'omitted', policyHash: policy.hash }), 1, '2026-01-01T00:00:00Z');
  h.store.insert({ ...other.changeset, state: 'rejected' }, other.files, other.hunks);
  const result = await h.manager.merge({ swarmId: 'sw1', exclude: ['omitted'], dryRun }, { kind: 'ui' });
  expect(result.excluded, 'the response names the omitted agent').toEqual(['omitted']);
});

it.each([false, true])('retries pipeline state reads, permanent=%s', async (permanent) => {
  const pipelineFailed = vi.fn();
  const h = rig({ pipelineFailed });
  const capture = unit(`read-refusal-${permanent}`);
  const read = h.store.get.bind(h.store);
  let reads = 0;
  const get = vi.spyOn(h.store, 'get').mockImplementation((id) => {
    if (id === capture.id && (++reads === 1 || permanent)) throw new Error('read locked');
    return read(id);
  });
  await h.manager.submit(capture);
  if (permanent) {
    await vi.waitFor(() => expect(pipelineFailed, 'persistent read refusal reports the stored submission').toHaveBeenCalledWith(expect.objectContaining({ id: capture.id, state: 'captured' }), 'read locked'));
    expect(reads, 'state reads participate in every retry').toBeGreaterThanOrEqual(4);
  } else {
    await ready(h, capture.id);
    expect(pipelineFailed, 'a recovered read does not report failure').not.toHaveBeenCalled();
  }
  get.mockRestore();
});

it.each(['captured', 'checking', 'assessed'] as const)('names a %s changeset whose reads all fail in its recovery', async (state) => {
  const pipelineFailed = vi.fn();
  const h = rig({ pipelineFailed });
  const rows = changesetRecord(unit(`recovery-${state}`), 1, '2026-01-01T00:00:00Z');
  h.store.insert({ ...rows.changeset, state }, rows.files, rows.hunks);
  const read = h.store.get.bind(h.store);
  let reads = 0;
  vi.spyOn(h.store, 'get').mockImplementation((id) => {
    // The recovery itself reads the changeset once.
    if (++reads > 1) throw new Error('read locked');
    return read(id);
  });
  await h.manager.recover();
  expect(pipelineFailed, 'the alert has the changeset').toHaveBeenCalledWith(expect.objectContaining({ id: rows.changeset.id, agent: 'worker' }), 'read locked');
});

it.each(['post', 'change'] as const)('stores a refused processing alert at the next %s once', async (chance) => {
  const { InMemoryInboxService } = await import('../../inbox/InMemoryInboxService');
  const { InMemoryTreeService } = await import('../../tree/InMemoryTreeService');
  const { ReviewInbox } = await import('./ReviewInbox');
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ title: 'Review', titleSource: 'user' });
  const facts = new InMemorySwarmFacts();
  facts.addSwarm('sw1', { folderId: folder.id });
  facts.addAgent('sw1', { name: 'worker' });
  const inbox = new InMemoryInboxService(tree);
  let reviewInbox!: InstanceType<typeof ReviewInbox>;
  const h = rig({ facts, pipelineFailed: (row, error) => reviewInbox.pipelineFailed(row.swarmId, row.agent, error) });
  reviewInbox = new ReviewInbox(inbox, h.store, facts);
  const post = vi.spyOn(inbox, 'post').mockImplementation(() => { throw new Error('inbox full'); });
  vi.spyOn(h.store, 'putCheck').mockImplementation(() => { throw new Error('check full'); });
  const capture = unit(`pending-alert-${chance}`);
  await h.manager.submit(capture);
  const reason = vi.spyOn(h.store, 'addReasons').mockImplementation(() => { throw new Error('reason full'); });
  await vi.waitFor(() => expect(post, 'the reason and alert stores both refuse the failure').toHaveBeenCalled());
  expect(reason, 'the processing reason cannot be stored').toHaveBeenCalled();
  expect(inbox.list({ kinds: ['failure'] }), 'the refused alert is absent from storage').toHaveLength(0);
  post.mockRestore();
  const accepted = vi.spyOn(inbox, 'post');
  const retry = () => chance === 'post' ? reviewInbox.captureFailed('sw1', 'other', 'capture failed') : reviewInbox.onEvent({ type: 'review.changed', swarmId: 'sw1', changesetId: capture.id, state: 'checking', agent: 'worker', rung: 'A' });
  retry(); retry();
  expect(inbox.list({ kinds: ['failure'] }).filter((item) => item.origin === 'review:pipeline'), 'the original processing cause is retained').toEqual([expect.objectContaining({ message: 'Review processing failed for worker: check full' })]);
  expect(accepted.mock.calls.filter(([item]) => item.origin === 'review:pipeline'), 'successful storage removes the pending alert').toHaveLength(1);
});

it.each(['cancel', 'list'] as const)('waits for merge persistence when shutdown %s fails', async (failure) => {
  const h = rig(); const capture = unit(`merge-close-${failure}`);
  await h.manager.submit(capture); await ready(h, capture.id);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const merge = h.merger.merge.bind(h.merger);
  const steps = vi.fn(async (input: Parameters<typeof merge>[0]) => { await held; return merge(input); });
  h.merger.merge = steps;
  const work = h.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: false }, { kind: 'ui' });
  await vi.waitFor(() => expect(steps, 'the git steps run').toHaveBeenCalled());
  const other = changesetRecord(captureFixture({ seed: 'other', swarmId: 'sw2', policyHash: policy.hash }));
  h.store.insert({ ...other.changeset, state: 'checking' }, other.files, other.hunks);
  const error = new Error('shutdown failure');
  const spy = failure === 'cancel'
    ? vi.spyOn(h.checks, 'cancel').mockRejectedValueOnce(error)
    : vi.spyOn(h.store, 'list').mockImplementationOnce(() => { throw error; });
  let settled = false;
  const logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const closing = h.manager.shutdown().then(() => { settled = true; });
  await new Promise(resolve => setTimeout(resolve, 0));
  const early = settled;
  release(); await work;
  await closing;
  expect(logged, 'the log names the failure').toHaveBeenCalledWith(expect.any(String), error);
  logged.mockRestore();
  spy.mockRestore();
  expect(early, 'a stop failure cannot bypass the active merge').toBe(false);
  expect(h.store.get(capture.id)?.mergedCommit, 'the merge record exists before shutdown settles').not.toBeNull();
});

it('cancels every check at a quit before it waits for the first one', async () => {
  const h = rig();
  for (const seed of ['one', 'two']) {
    const row = changesetRecord(captureFixture({ seed, swarmId: seed, policyHash: policy.hash }));
    h.store.insert({ ...row.changeset, state: 'checking' }, row.files, row.hunks);
  }
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const cancel = vi.spyOn(h.checks, 'cancel').mockReturnValue(held);
  const closing = h.manager.shutdown();
  const cancelled = cancel.mock.calls.length;
  release(); await closing;
  expect(cancelled, 'both checks are cancelled while the first cancel is held').toBe(2);
});
