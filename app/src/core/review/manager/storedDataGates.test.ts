import { afterEach, describe, expect, it } from 'vitest';
import { openStore, type Database } from '../../store/Store';
import { REVIEW_COMMAND_INPUTS } from '../commands';
import { captureFixture, changesetRecord, policySnapshot } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import type { ReviewEvent } from '../types';
import { persistentRig, type PersistentRig } from './persistentRig';

const AT = '2026-11-21T00:00:00.000Z';
const UI = { kind: 'ui' } as const;
const NO_PROCESSES = { alive: () => false, commandLine: () => undefined, terminate: () => { throw new Error('no processes'); } };
const policy = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['test'] } }));
const handles: { db: Database; rigs: PersistentRig[] }[] = [];
afterEach(async () => {
  for (const { db, rigs } of handles.splice(0)) {
    for (const rig of rigs) await rig.stop();
    db.close();
  }
});

const unitOf = (seed: string, agent: 'worker' | 'helper' = 'worker') => captureFixture({ seed, agent, policyHash: policy.hash });

/** A worker and a helper whose changesets the user accepted, with one value of the worker's row damaged. */
function damagedWorker() {
  const db = openStore(':memory:');
  const rig = persistentRig(db, { clock: () => AT });
  const rigs = [rig];
  handles.push({ db, rigs });
  rig.store.putPolicy(policy);
  const bad = changesetRecord(unitOf('bad'));
  const good = changesetRecord(unitOf('good', 'helper'));
  for (const { changeset, files, hunks } of [bad, good]) {
    rig.store.insert(changeset, files, hunks);
    rig.store.applyDecision({ id: `accept ${changeset.id}`, changesetId: changeset.id, actor: 'user', actorSessionId: null, action: 'accept', fromState: 'captured', toState: 'accepted', fromRung: 'A', toRung: 'A', contentHash: changeset.contentHash, reason: null, createdAt: AT }, { state: 'accepted', rung: 'A', floor: 'A' });
  }
  db.prepare("UPDATE review_changesets SET telemetry = 'null' WHERE id = ?").run(bad.changeset.id);
  const restart = () => {
    const next = persistentRig(db, { clock: () => AT });
    rigs.push(next);
    return next;
  };
  return { db, rig, restart, bad: bad.changeset, good: good.changeset };
}

describe('a changeset with stored data that cannot be read', () => {
  it('keeps the merge closed and shows the reason, while the open work of the others is recovered', async () => {
    const { db, rig, bad } = damagedWorker();
    const open = changesetRecord(unitOf('open', 'helper'), 2);
    rig.store.insert(open.changeset, open.files, open.hunks);
    const seen: ReviewEvent[] = [];
    rig.manager.subscribe((event) => seen.push(event));
    await rig.manager.recover(NO_PROCESSES);
    expect(rig.store.get(open.changeset.id)?.state, 'the open work of the other agent went on').toBe('accepted');
    expect(seen, 'the user hears of the one that waits').toContainEqual(expect.objectContaining({ type: 'review.changed', changesetId: bad.id, state: 'awaiting_human', rung: 'E' }));
    expect(rig.manager.mergeGate('sw1').agents.find((entry) => entry.agent === 'worker'), 'the gate').toMatchObject({ ok: false, why: expect.stringContaining('stored review data cannot be read') });
    await expect(rig.manager.merge({ swarmId: 'sw1', exclude: ['worker'], dryRun: true }, UI), 'leaving the agent out is not enough').rejects.toMatchObject({ code: 'refused' });
    expect(rig.merger.calls, 'nothing is merged').toEqual([]);
    expect(rig.manager.get({ changesetId: bad.id, hunks: true }, UI).reasons, 'the detail').toContainEqual(expect.objectContaining({ id: 'data.unreadable' }));
    expect(db.prepare('SELECT telemetry, state FROM review_changesets WHERE id = ?').get(bad.id), 'the row is as it was').toMatchObject({ telemetry: 'null', state: 'accepted' });
  });

  it('is accepted and sent back by nobody, and once the user rejects it the work of the others merges without it', async () => {
    const { rig, bad } = damagedWorker();
    const basis = { changesetId: bad.id, expectedHash: bad.contentHash };
    for (const file of rig.manager.get({ changesetId: bad.id, hunks: true }, UI).files)
      for (const hunk of rig.store.hunks(bad.id, file.idx)) rig.manager.seen({ changesetId: bad.id, level: 'hunk', file: file.idx, hunk: hunk.idx, how: 'marked' }, UI);
    await expect(rig.manager.accept({ ...basis, expectedRung: 'E', withoutReviewer: true }, UI), 'accept').rejects.toThrow('stored review data cannot be read: reject the changeset');
    await expect(rig.manager.sendBack({ ...basis, message: 'again' }, UI), 'send back').rejects.toThrow('stored review data cannot be read');
    expect(rig.sendBack.sent, 'nothing was sent').toEqual([]);
    await expect(rig.manager.reject({ ...basis, reason: 'damaged' }, UI), 'reject').resolves.toMatchObject({ state: 'rejected' });
    expect(rig.manager.mergeGate('sw1').agents.find((entry) => entry.agent === 'worker'), 'not left out').toMatchObject({ ok: false, why: 'the latest changeset is rejected' });
    await rig.manager.merge({ swarmId: 'sw1', exclude: ['worker'], dryRun: true }, UI);
    expect(rig.merger.calls.map((call) => call.steps.map((step) => step.agent)), 'the merge has the helper only').toEqual([['helper']]);
  });

  it('is replaced by the next changeset of its agent', async () => {
    const { rig, bad } = damagedWorker();
    const next = unitOf('next');
    await rig.manager.submit(next);
    expect(rig.store.get(bad.id)?.state, 'the damaged one').toBe('superseded');
    expect(rig.store.latest('sw1', 'worker')?.id, 'the newest').toBe(next.id);
  });

  it('that is merged keeps nothing closed', () => {
    const { db, rig, bad, good } = damagedWorker();
    db.prepare('UPDATE review_changesets SET merged_commit = ? WHERE id = ?').run(bad.headCommit, bad.id);
    db.prepare("UPDATE review_decisions SET created_at = 'yesterday' WHERE changeset_id = ?").run(bad.id);
    expect(rig.manager.mergeGate('sw1'), 'the gate').toMatchObject({ open: true });
    expect(rig.store.get(good.id)?.state, 'the other').toBe('accepted');
  });
});

describe('a changeset whose own row says nothing readable about its place or its content', () => {
  it.each(['x', -1])('leaves the newest changeset of its agent the newest when its number is %s', async (seq) => {
    const { db, rig, restart, bad } = damagedWorker();
    const newest = changesetRecord(unitOf('newest'), 2);
    rig.store.insert(newest.changeset, newest.files, newest.hunks);
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare("UPDATE review_changesets SET state = 'superseded', seq = ? WHERE id = ?").run(seq, bad.id);
    const after = restart();
    await after.manager.recover(NO_PROCESSES);
    expect(after.store.latest('sw1', 'worker')?.id, 'the newest').toBe(newest.changeset.id);
    expect(after.store.get(newest.changeset.id)?.state, 'its work goes on').toBe('accepted');
  });

  it.each(['x', -1])('is replaced for good by the next one when its number is %s', async (seq) => {
    const { db, rig, restart, bad } = damagedWorker();
    const second = changesetRecord(unitOf('second'), 2);
    rig.store.insert(second.changeset, second.files, second.hunks);
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.prepare("UPDATE review_changesets SET state = 'superseded' WHERE id = ?").run(bad.id);
    db.prepare('UPDATE review_changesets SET seq = ? WHERE id = ?').run(seq, second.changeset.id);
    const next = unitOf('next');
    await rig.manager.submit(next);
    expect(rig.store.get(next.id)?.seq, 'the number after the one that cannot be read').toBe(3);
    const after = restart();
    await after.manager.recover(NO_PROCESSES);
    expect(after.store.get(second.changeset.id)?.state, 'the damaged one').toBe('superseded');
    expect(after.store.latest('sw1', 'worker'), 'the next one').toMatchObject({ id: next.id, state: 'accepted' });
  });

  it('is rejected through the command when its content hash is damaged', async () => {
    const { db, rig, bad } = damagedWorker();
    db.prepare("UPDATE review_changesets SET content_hash = 'damaged' WHERE id = ?").run(bad.id);
    const shown = rig.manager.get({ changesetId: bad.id, hunks: false }, UI).changeset;
    const input = REVIEW_COMMAND_INPUTS.review_reject.parse({ changesetId: bad.id, expectedHash: shown.contentHash, reason: 'damaged' });
    await expect(rig.manager.reject(input, UI)).resolves.toMatchObject({ state: 'rejected' });
    expect(db.prepare('SELECT content_hash FROM review_changesets WHERE id = ?').get(bad.id)?.['content_hash'], 'the row keeps its value').toBe('damaged');
  });
});

it('sends a long message back to the agent and stays readable after a restart', async () => {
  const { db, rig, good, restart } = damagedWorker();
  db.prepare("UPDATE review_changesets SET telemetry = ?").run(JSON.stringify(good.telemetry));
  await rig.manager.sendBack({ changesetId: good.id, expectedHash: good.contentHash, message: 'm'.repeat(4_000) }, UI);
  const after = restart();
  expect(after.store.get(good.id)?.state, 'the changeset is sent back').toBe('sent_back');
  const next = unitOf('after the send-back', 'helper');
  await after.manager.submit(next);
  expect(after.store.get(good.id)?.state, 'the next one replaces it').toBe('superseded');
  expect(after.store.get(next.id)?.attempt, 'and counts the send-back').toBe(1);
});
