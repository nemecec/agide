import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import { InboxError } from '../../inbox/types';
import { openStore, type Database } from '../../store/Store';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import { catalogueReason, FakeReviewBudget } from '../fakes/fakes';
import { captureFixture, policySnapshot, sha1Of } from '../fakes/fixtures';
import { reviewPolicySchema } from '../policy/schema';
import type { BaseChecks, BaseVerdict } from '../base/types';
import type { Baseline } from '../reports/types';
import type { CheckRecord } from '../schemas';
import { BASE_ALERT_ORIGIN, BASE_NO_TESTS_ALERT_ORIGIN, REVIEW_ITEM_ORIGIN, type ReviewCaller } from '../types';
import { persistentRig, type PersistentRig } from './persistentRig';
import { reportStep } from './reviewManagerContract';
import { describeRepoChange, ReviewInbox } from './ReviewInbox';

const UI: ReviewCaller = { kind: 'ui' };
const NO_CHECK = policySnapshot(reviewPolicySchema.parse({ version: 1 }), 'inbox');
const PASSING = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } }), 'inbox-check');

let rig: PersistentRig | undefined;
let db: Database | undefined;
afterEach(async () => {
  await rig?.stop();
  db?.close();
  rig = undefined;
  db = undefined;
});

/** The verdicts of the base jobs, set by the test: the part of `BaseChecks` the inbox reads. */
class ScriptedVerdicts implements Pick<BaseChecks, 'verdict'> {
  private readonly verdicts = new Map<string, BaseVerdict>();
  set(commitId: string, policyHash: string, verdict: BaseVerdict): void {
    this.verdicts.set(`${commitId}:${policyHash}`, verdict);
  }
  verdict(commitId: string, policyHash: string): BaseVerdict {
    return this.verdicts.get(`${commitId}:${policyHash}`) ?? { state: 'unknown', job: undefined, check: undefined, baseline: undefined };
  }
}

function setup(budget?: FakeReviewBudget, verdicts?: ScriptedVerdicts) {
  db = openStore(':memory:');
  const tree = new InMemoryTreeService();
  const folder = tree.createFolder({ titleSource: 'user', title: 'swarm' });
  let time = Date.now();
  const inbox = new InMemoryInboxService(tree, { now: () => new Date((time += 1)) });
  rig = persistentRig(db, { folderId: folder.id, ...(budget === undefined ? {} : { budget }) });
  rig.store.putPolicy(NO_CHECK);
  rig.store.putPolicy(PASSING);
  const reviewInbox = new ReviewInbox(inbox, rig.store, rig.facts, verdicts);
  const unsubscribe = rig.manager.subscribe(reviewInbox.onEvent);
  const until = async (check: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 3_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  return { inbox, reviewInbox, unsubscribe, tree, folder, until, rig };
}
const open = (inbox: InMemoryInboxService) => inbox.list({ kinds: ['review'], states: ['new', 'seen', 'snoozed'] });

describe('review items in the inbox', () => {
  it('posts one item when a changeset waits for a person, with the payload the card reads', async () => {
    const { inbox, folder, until, rig } = setup(new FakeReviewBudget(0));
    rig.rules.set('worker', [catalogueReason('config.git', { subject: '.gitattributes' })]);
    const unit = captureFixture({ seed: 'one', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => open(inbox).length === 1, 'the item');
    const item = open(inbox)[0]!;
    expect(item, 'kind, origin, folder, text author and urgency of a floor').toMatchObject({ kind: 'review', origin: REVIEW_ITEM_ORIGIN, folderId: folder.id, textAuthor: 'app', urgency: 'high', source: 'app', dedupeKey: 'review:sw1:worker' });
    expect(item.message, 'a changeset that waits for budget says so').toBe('worker: waiting for review budget; rung E');
    expect(item.payload, 'the payload of the card').toEqual({ swarmId: 'sw1', agent: 'worker', changesetId: unit.id, rung: 'E', contentHash: rig.store.get(unit.id)!.contentHash, state: 'queued_for_budget', cardAccept: false, hasReport: false });
    expect(item.linkAnchor, 'the item opens the changeset').toEqual({ changesetId: unit.id });
  });

  it('names the agent, the goal and the three highest reasons when the reviewer is done', async () => {
    const { inbox, until, rig } = setup();
    rig.rules.set('worker', [catalogueReason('config.git', { subject: '.gitattributes' }), catalogueReason('size.large'), catalogueReason('file.binary', { subject: 'a.png' }), catalogueReason('diffusion.dirs')]);
    const unit = captureFixture({ seed: 'awaiting', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => rig.store.get(unit.id)?.state === 'awaiting_human', 'the reviewer to fail twice');
    await until(() => open(inbox).length === 1, 'the item');
    expect(open(inbox)[0]!.message, 'agent in goal: rung, three ids from the highest rung down').toBe('worker in contract goal: rung E, config.git, size.large, reviewer.no_report');
    expect(open(inbox)[0]!.payload, 'the card does not accept at rung E, and no report came').toMatchObject({ state: 'awaiting_human', cardAccept: false, hasReport: false });
  });

  it('offers the card Accept at rung C after the reviewer failed twice, marked as without a report', async () => {
    const { inbox, until, rig } = setup();
    rig.rules.set('worker', [catalogueReason('size.large')]);
    const unit = captureFixture({ seed: 'at-c', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => rig.store.get(unit.id)?.state === 'awaiting_human', 'the reviewer to fail twice');
    await until(() => open(inbox).length === 1, 'the item');
    expect(open(inbox)[0]!.payload, 'rung C, no finding, no report').toMatchObject({ rung: 'C', cardAccept: true, hasReport: false });
  });

  it.each(['major', 'blocker'] as const)('withholds the card Accept when the reviewer report holds a %s finding', async (severity) => {
    const { inbox, until, rig } = setup();
    rig.rules.set('worker', [catalogueReason('size.large')]);
    rig.setReviewer((request) => reportStep(request.changesetId, { verdict: 'accept', findings: [{ path: 'src/a.ts', line: 2, side: 'new', severity, title: 'wrong', body: 'this breaks' }] }));
    const unit = captureFixture({ seed: `finding-${severity}`, policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => rig.store.get(unit.id)?.state === 'awaiting_human', 'the report');
    await until(() => open(inbox).length === 1, 'the item');
    expect(open(inbox)[0]!.payload, `a ${severity} finding at rung C`).toMatchObject({ rung: 'C', cardAccept: false, hasReport: true });
  });

  it('coalesces the item of a superseding changeset into the open one and returns it to new', async () => {
    const { inbox, until, rig } = setup(new FakeReviewBudget(0));
    const first = captureFixture({ seed: 'a', policyHash: NO_CHECK.hash });
    await rig.manager.submit(first);
    await until(() => open(inbox).length === 1, 'the first item');
    const id = open(inbox)[0]!.id;
    inbox.markSeen(id);
    const second = captureFixture({ seed: 'b', policyHash: NO_CHECK.hash });
    await rig.manager.submit(second);
    await until(() => rig.store.get(second.id)?.state === 'queued_for_budget', 'the second changeset');
    await until(() => (open(inbox)[0]?.payload as { changesetId: string } | undefined)?.changesetId === second.id, 'the item to follow');
    expect([open(inbox).length, open(inbox)[0]!.id, open(inbox)[0]!.state], 'one item, the same one, unread again').toEqual([1, id, 'new']);
  });

  it('resolves the item by the decision: approved by the user accept, denied, acted on a send-back', async () => {
    const { inbox, until, rig } = setup(new FakeReviewBudget(0));
    const decide = async (seed: string, agent: string, act: (id: string, hash: string) => Promise<unknown>) => {
      const unit = captureFixture({ seed, agent, sessionId: `session-${agent}`, policyHash: NO_CHECK.hash });
      await rig.manager.submit(unit);
      await until(() => rig.store.get(unit.id)?.state === 'queued_for_budget', seed);
      await until(() => inbox.list({ kinds: ['review'] }).some((item) => (item.payload as { changesetId: string }).changesetId === unit.id), `item of ${seed}`);
      await act(unit.id, rig.store.get(unit.id)!.contentHash);
      return inbox.list({ kinds: ['review'] }).find((item) => (item.payload as { changesetId: string }).changesetId === unit.id)!;
    };
    expect((await decide('acc', 'worker', (id, hash) => rig.manager.accept({ changesetId: id, expectedHash: hash, expectedRung: 'C', withoutReviewer: true }, UI))).resolution, 'accept').toBe('approved');
    expect((await decide('rej', 'helper', (id, hash) => rig.manager.reject({ changesetId: id, expectedHash: hash, reason: 'no' }, UI))).resolution, 'reject').toBe('denied');
    rig.facts.addAgent('sw1', { name: 'third', sessionId: 'session-third' });
    expect((await decide('back', 'third', (id, hash) => rig.manager.sendBack({ changesetId: id, expectedHash: hash }, UI))).resolution, 'send back').toBe('acted');
  });

  it('resolves the item as superseded when the next changeset needs no person', async () => {
    const { inbox, until, rig } = setup(new FakeReviewBudget(0));
    const first = captureFixture({ seed: 'p1', policyHash: NO_CHECK.hash });
    await rig.manager.submit(first);
    await until(() => open(inbox).length === 1, 'the item');
    const second = captureFixture({ seed: 'p2', policyHash: PASSING.hash });
    await rig.manager.submit(second);
    await until(() => rig.store.get(second.id)?.state === 'accepted', 'the auto accept');
    expect(inbox.list({ kinds: ['review'] })[0], 'the open item ends as superseded').toMatchObject({ state: 'done', resolution: 'superseded' });
  });

  it('says why a send-back could not reach the agent', async () => {
    const { inbox, until, rig } = setup(new FakeReviewBudget(0));
    rig.sendBack.unreachable.set('worker', 'the agent budget is spent');
    const unit = captureFixture({ seed: 'undeliverable', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => rig.store.get(unit.id)?.state === 'queued_for_budget', 'queue');
    await rig.manager.sendBack({ changesetId: unit.id, expectedHash: rig.store.get(unit.id)!.contentHash }, UI);
    await until(() => rig.store.get(unit.id)?.state === 'awaiting_human', 'the undeliverable decision');
    await until(() => open(inbox)[0]?.message === 'worker: the send-back could not reach the agent (the agent budget is spent)', 'the message');
  });

  it('says that the agent ended without new work after a send-back and why', async () => {
    const { inbox, until, rig } = setup(new FakeReviewBudget(0));
    const unit = captureFixture({ seed: 'no-new-work', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => rig.store.get(unit.id)?.state === 'queued_for_budget', 'queue');
    await rig.manager.sendBack({ changesetId: unit.id, expectedHash: rig.store.get(unit.id)!.contentHash }, UI);
    await until(() => rig.store.get(unit.id)?.state === 'sent_back', 'the send-back');
    await rig.manager.noNewCapture('sw1', 'worker', 'the agent ended without changing its work tree');
    await until(() => rig.store.get(unit.id)?.state === 'awaiting_human', 'the move to the person');
    await until(() => (open(inbox)[0]?.message ?? '').startsWith('worker ended without new work after the send-back (the agent ended without changing its work tree)'), 'the message');
  });

  it('posts the capture failure, the repository alert and the policy alert under their keys', async () => {
    const { inbox, reviewInbox } = setup();
    reviewInbox.captureFailed('sw1', 'worker', 'git said\nno');
    reviewInbox.repositoryChanged('sw1', 'its configuration', 'hash-of-the-change');
    reviewInbox.policyInvalid('/repo', 'abc');
    const items = inbox.list({});
    expect(items.map((item) => [item.kind, item.urgency, item.dedupeKey]).sort(), 'one item per condition').toEqual(
      [
        ['failure', 'normal', 'review:capture:sw1:worker'],
        ['alert', 'high', 'review:repo:sw1'],
        ['alert', 'normal', 'review:policy:/repo:abc'],
      ].sort(),
    );
    expect(inbox.list({ kinds: ['alert'] }).find((item) => item.dedupeKey === 'review:repo:sw1')?.payload, 'the alert carries the swarm and the hash of the change').toEqual({ swarmId: 'sw1', repoDifferenceHash: 'hash-of-the-change' });
    reviewInbox.captureFailed('sw1', 'worker', 'again');
    expect(inbox.list({ kinds: ['failure'] }).length, 'a repeat coalesces').toBe(1);
  });

  it('ends a cut error and a cut message on a whole character', () => {
    const { inbox, reviewInbox } = setup();
    reviewInbox.captureFailed('sw1', 'worker', `a${'🚀'.repeat(80)}`);
    expect(inbox.list({ kinds: ['failure'] })[0]?.message, 'the error of the capture').toBe(`Agide could not capture the work of worker: a${'🚀'.repeat(39)}`);
    for (const [key, agent] of [['sw2', '🚀'.repeat(100)], ['sw3', `a${'🚀'.repeat(100)}`]] as const) {
      reviewInbox.captureFailed(key, agent, 'no');
      const message = inbox.list({ kinds: ['failure'] }).find((item) => item.dedupeKey?.startsWith(`review:capture:${key}`))?.message;
      expect(message, 'a cut message').toMatch(/🚀…$/u);
      expect(message, 'no half character').not.toMatch(/\p{Cs}/u);
    }
  });

  it('holds the full text of a capture failure or a repository alert in the details when the line cuts it', () => {
    const { inbox, reviewInbox } = setup();
    const error = `git could not read ${'folder/'.repeat(20)}config`;
    reviewInbox.captureFailed('sw1', 'worker', error);
    reviewInbox.repositoryChanged('sw1', error);
    reviewInbox.captureFailed('sw1', 'helper', 'short');
    expect(inbox.list({}).map((item) => [item.dedupeKey, item.details?.endsWith(error) ?? false]).sort(), 'the failures and the alert').toEqual([
      ['review:capture:sw1:helper', false],
      ['review:capture:sw1:worker', true],
      ['review:repo:sw1', true],
    ]);
  });

  it('gives the last repository alert of a swarm until the user accepts it or the repository is as before', () => {
    const { inbox, reviewInbox } = setup();
    const last = () => reviewInbox.repositoryAlert('sw1')?.payload;
    const shows = (hash: string) => ({ swarmId: 'sw1', repoDifferenceHash: hash });
    reviewInbox.repositoryChanged('sw2', 'a branch', 'of-another-swarm');
    expect(last(), 'the alert of another swarm').toBeUndefined();
    reviewInbox.repositoryChanged('sw1', 'a branch', 'one');
    expect(last(), 'an open alert').toEqual(shows('one'));
    inbox.resolve(reviewInbox.repositoryAlert('sw1')!.id, 'dismissed');
    expect(last(), 'a dismissed alert').toEqual(shows('one'));
    reviewInbox.repositoryRestored('sw1');
    expect(last(), 'the repository is as before').toBeUndefined();
    reviewInbox.repositoryChanged('sw1', 'a branch', 'two');
    reviewInbox.repositoryRestored('sw1');
    expect(last(), 'an alert that the user did not answer stays, without a change to accept').toEqual({ swarmId: 'sw1' });
    reviewInbox.repositoryChanged('sw1', 'a branch', 'two');
    reviewInbox.resolve('review:repo:sw1', 'approved');
    expect(last(), 'the user accepted').toBeUndefined();
    reviewInbox.repositoryRestored('sw1');
    const ends = inbox.list({ kinds: ['alert'] }).map((item) => `${(item.payload as { repoDifferenceHash: string }).repoDifferenceHash} ${item.resolution ?? item.state}`);
    expect(ends.sort(), 'the accept stays, and so does the alert of the other swarm').toEqual(['of-another-swarm new', 'one superseded', 'two approved']);
  });

  it('keeps the whole text of a repository alert whose change is gone', () => {
    const { inbox, reviewInbox } = setup();
    const what = `configuration changed (hooks: ${'folder/'.repeat(20)}pre-commit)`;
    reviewInbox.repositoryChanged('sw1', what, 'one');
    for (let i = 0; i < 2; i += 1) reviewInbox.repositoryRestored('sw1');
    expect(inbox.list({}).map((item) => [item.state, item.details, item.occurrences])).toEqual([['new', `The repository of sw1 looks as before at the last comparison. It had changed outside the agents' worktrees: ${what}`, 2]]);
  });

  it('ends full failure and repository details on a whole character', () => {
    const { inbox, reviewInbox } = setup();
    const text = '🚀'.repeat(12_000);
    reviewInbox.captureFailed('sw1', 'workerx', text);
    reviewInbox.repositoryChanged('sw1', text);
    for (const item of inbox.list({})) {
      expect(item.details).toBeDefined();
      expect(item.details).not.toMatch(/\p{Cs}/u);
    }
  });

  it('resolves the open item of a key and ignores a key that has none', () => {
    const { inbox, reviewInbox } = setup();
    reviewInbox.repositoryChanged('sw1', 'a branch');
    reviewInbox.resolve('review:repo:none', 'approved');
    expect(inbox.list({ kinds: ['alert'] })[0]?.state, 'an unknown key leaves the alert open').not.toBe('done');
    reviewInbox.resolve('review:repo:sw1', 'approved');
    expect(inbox.list({ kinds: ['alert'] })[0], 'the alert ends with the resolution').toMatchObject({ state: 'done', resolution: 'approved' });
  });

  it('reports whether the repository alert is stored', () => {
    const { inbox, reviewInbox } = setup();
    expect(reviewInbox.repositoryChanged('sw1', 'a branch')).toBe(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const post = vi.spyOn(inbox, 'post').mockImplementationOnce(() => { throw new Error('inbox write failed'); });
    try {
      expect(reviewInbox.repositoryChanged('sw1', 'a hook')).toBe(false);
    } finally {
      post.mockRestore();
      warn.mockRestore();
    }
  });

  it('does not let a failing inbox stop the review', () => {
    const { inbox, reviewInbox } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(inbox, 'post').mockImplementation(() => {
      throw new Error('inbox is down');
    });
    vi.spyOn(inbox, 'resolveByDedupeKey').mockImplementation(() => {
      throw new Error('inbox is down');
    });
    expect(() => {
      reviewInbox.captureFailed('sw1', 'worker', 'git said no');
      reviewInbox.repositoryChanged('sw1', 'a branch');
      reviewInbox.policyInvalid('/repo', 'abc');
      reviewInbox.resolve('review:repo:sw1', 'approved');
    }, 'every call swallows the failure').not.toThrow();
    expect(warn, 'each failure is logged').toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });
});

describe('the alert for a check that fails on the base commit', () => {
  const alerts = (inbox: InMemoryInboxService, states: ('new' | 'seen' | 'snoozed' | 'done')[] = ['new', 'seen', 'snoozed']) => inbox.list({ kinds: ['alert'], states }).filter((item) => item.origin === BASE_ALERT_ORIGIN);

  it('posts one alert for the base, with the command of the policy, and none for a second or third changeset on it', async () => {
    const { inbox, until, rig } = setup();
    const first = captureFixture({ seed: 'red-1', policyHash: PASSING.hash });
    rig.checks.set(first.id, 'failed', 'failed');
    await rig.manager.submit(first);
    await until(() => alerts(inbox).length === 1, 'the alert');
    const second = captureFixture({ seed: 'red-2', agent: 'helper', sessionId: 'session-helper', policyHash: PASSING.hash });
    rig.checks.set(second.id, 'passed', 'failed');
    await rig.manager.submit(second);
    await until(() => rig.store.get(second.id)?.state === 'in_review' || rig.store.get(second.id)?.state === 'awaiting_human' || rig.store.get(second.id)?.state === 'accepted', 'the second changeset');
    const [alert] = alerts(inbox);
    expect(alert, 'an alert of the app in the folder of the swarm').toMatchObject({ kind: 'alert', origin: BASE_ALERT_ORIGIN, urgency: 'high', textAuthor: 'app', source: 'app', occurrences: 1 });
    expect(alerts(inbox).length, 'one alert for the base, not one per changeset').toBe(1);
    expect(alert!.message, 'the headline names the command').toBe('The check fails on the base commit, also on a second run: pnpm test');
    expect(alert!.details, 'the text of the decision').toBe('The check fails on the base commit, also on a second run: pnpm test. Reviews stay at rung C until the base is green: fix the base, or change check.command in the policy.');
    expect(alert!.payload, 'the payload names the swarm, the base commit and the policy, with no job and no count').toEqual({ swarmId: 'sw1', baseCommit: rig.store.get(first.id)!.baseCommit, policyHash: PASSING.hash, failing: null, canFix: true });
    expect(`${alert!.message} ${alert!.details}`, 'nothing of the output of the check is in the alert').not.toContain('FAIL one test');
  });

  it('posts the alert for a stored base run that timed out, as for one that failed, when no job decides', async () => {
    const { inbox, until, rig } = setup();
    const first = captureFixture({ seed: 'timed-out-base', policyHash: PASSING.hash });
    rig.checks.set(first.id, 'failed', 'timed_out');
    await rig.manager.submit(first);
    await until(() => alerts(inbox).length === 1, 'the alert of the base that timed out');
    expect(alerts(inbox)[0]?.message, 'the same alert').toBe('The check fails on the base commit, also on a second run: pnpm test');
  });

  it('does not post again for a base that stays red after the user dismissed the alert', async () => {
    const { inbox, until, rig } = setup();
    const first = captureFixture({ seed: 'dismissed-1', policyHash: PASSING.hash });
    rig.checks.set(first.id, 'failed', 'failed');
    await rig.manager.submit(first);
    await until(() => alerts(inbox).length === 1, 'the alert');
    inbox.resolve(alerts(inbox)[0]!.id, 'dismissed');
    const again = captureFixture({ seed: 'dismissed-2', policyHash: PASSING.hash });
    rig.checks.set(again.id, 'failed', 'failed');
    await rig.manager.submit(again);
    await until(() => rig.store.get(again.id)?.state === 'awaiting_human', 'the second changeset');
    expect([alerts(inbox).length, alerts(inbox, ['done']).length], 'no open alert and one dismissed one').toEqual([0, 1]);
  });

  it('posts again for another base commit or policy that is red', async () => {
    const { inbox, until, rig } = setup();
    const first = captureFixture({ seed: 'pair-1', policyHash: PASSING.hash });
    rig.checks.set(first.id, 'failed', 'failed');
    await rig.manager.submit(first);
    await until(() => alerts(inbox).length === 1, 'the first alert');
    const other = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'lint'] } }), 'inbox-other');
    rig.store.putPolicy(other);
    const second = captureFixture({ seed: 'pair-2', agent: 'helper', sessionId: 'session-helper', policyHash: other.hash });
    rig.checks.set(second.id, 'failed', 'failed');
    await rig.manager.submit(second);
    await until(() => alerts(inbox).length === 2, 'the second alert');
    expect(alerts(inbox).map((item) => item.message).sort(), 'one alert per policy, each with its command').toEqual(['The check fails on the base commit, also on a second run: pnpm lint', 'The check fails on the base commit, also on a second run: pnpm test']);
  });

  it('resolves the alert when a later base run is green', async () => {
    const { inbox, until, rig } = setup();
    const red = captureFixture({ seed: 'turn-1', policyHash: PASSING.hash });
    rig.checks.set(red.id, 'failed', 'failed');
    await rig.manager.submit(red);
    await until(() => alerts(inbox).length === 1, 'the alert');
    const green = captureFixture({ seed: 'turn-2', agent: 'helper', sessionId: 'session-helper', policyHash: PASSING.hash });
    rig.checks.set(green.id, 'passed', 'passed');
    await rig.manager.submit(green);
    await until(() => alerts(inbox).length === 0, 'the alert to end');
    expect(alerts(inbox, ['done'])[0], 'the alert is resolved, not deleted').toMatchObject({ state: 'done', resolution: 'superseded' });
  });

  /** A capture on a base of its own: after a merge an agent's changesets stand on its own checkpoint, so one swarm has several bases. */
  const onBase = (seed: string, agent: string, base: string) => ({ ...captureFixture({ seed, agent, sessionId: `session-${agent}`, policyHash: PASSING.hash }), baseCommit: sha1Of(base) });
  const everything = ['new', 'seen', 'snoozed', 'done'] as const;

  it('keeps the alert of a red base open while a changeset of another agent runs on a green base, in every round', async () => {
    const { inbox, until, rig } = setup();
    const settled = (id: string) => until(() => ['awaiting_human', 'accepted'].includes(rig.store.get(id)?.state ?? ''), `changeset ${id}`);
    for (const round of [1, 2, 3]) {
      const red = onBase(`two-red-${round}`, 'worker', 'red-base');
      rig.checks.set(red.id, 'failed', 'failed');
      await rig.manager.submit(red);
      await settled(red.id);
      const green = onBase(`two-green-${round}`, 'helper', 'green-base');
      rig.checks.set(green.id, 'passed', 'passed');
      await rig.manager.submit(green);
      await settled(green.id);
      expect([alerts(inbox).length, alerts(inbox, [...everything]).length], `after round ${round}: the alert of the red base is open, and it was posted once`).toEqual([1, 1]);
    }
    expect(alerts(inbox)[0]?.payload, 'the open alert is the one of the red base').toMatchObject({ baseCommit: sha1Of('red-base') });
  });

  it('ends the alert of a green base only, when the base run of that base and policy turns green', async () => {
    const { inbox, until, rig } = setup();
    const red = onBase('end-red', 'worker', 'red-base');
    rig.checks.set(red.id, 'failed', 'failed');
    await rig.manager.submit(red);
    const other = onBase('end-other', 'helper', 'other-base');
    rig.checks.set(other.id, 'failed', 'failed');
    await rig.manager.submit(other);
    await until(() => alerts(inbox).length === 2, 'both alerts');
    const fixed = onBase('end-fixed', 'helper', 'other-base');
    rig.checks.set(fixed.id, 'passed', 'passed');
    await rig.manager.submit(fixed);
    await until(() => alerts(inbox).length === 1, 'the alert of the fixed base to end');
    expect([alerts(inbox)[0]?.payload, alerts(inbox, ['done'])[0]?.payload], 'the red base is still open, the fixed one is resolved').toMatchObject([{ baseCommit: sha1Of('red-base') }, { baseCommit: sha1Of('other-base') }]);
  });

  it('ends the alert of a base that no changeset of the swarm stands on any more, when the last changeset on it is superseded', async () => {
    const { inbox, until, rig } = setup();
    const red = onBase('gone-red', 'worker', 'red-base');
    rig.checks.set(red.id, 'failed', 'failed');
    await rig.manager.submit(red);
    await until(() => alerts(inbox).length === 1, 'the alert');
    const merged = onBase('gone-next', 'worker', 'merged-checkpoint');
    rig.checks.set(merged.id, 'passed', 'passed');
    await rig.manager.submit(merged);
    await until(() => alerts(inbox).length === 0, 'the alert of the old base to end');
    expect([rig.store.get(red.id)?.state, alerts(inbox, ['done'])[0]], 'the changeset on the red base is superseded and its alert is resolved, not deleted').toMatchObject(['superseded', { state: 'done', resolution: 'superseded' }]);
  });

  it.each(['accept', 'reject'] as const)('ends the alert of a base when the last changeset on it is decided by %s', async (decision) => {
    const { inbox, until, rig } = setup();
    const red = onBase(`decided-${decision}`, 'worker', 'red-base');
    rig.checks.set(red.id, 'failed', 'failed');
    await rig.manager.submit(red);
    await until(() => alerts(inbox).length === 1 && rig.store.get(red.id)?.state === 'awaiting_human', 'the alert and the wait for a person');
    const expectedHash = rig.store.get(red.id)!.contentHash;
    if (decision === 'accept') await rig.manager.accept({ changesetId: red.id, expectedHash, expectedRung: 'C', withoutReviewer: true }, UI);
    else await rig.manager.reject({ changesetId: red.id, expectedHash, reason: 'no' }, UI);
    await until(() => alerts(inbox).length === 0, 'the alert to end');
    expect(alerts(inbox, ['done'])[0], 'resolved when nothing stands on the base').toMatchObject({ state: 'done', resolution: 'superseded' });
  });

  it('posts a new alert when a base whose alert the app resolved comes into use again, in the same run and after a restart', async () => {
    const { inbox, until, rig, unsubscribe } = setup();
    const red = onBase('again-1', 'worker', 'red-base');
    rig.checks.set(red.id, 'failed', 'failed');
    await rig.manager.submit(red);
    await until(() => alerts(inbox).length === 1, 'the alert');
    await rig.manager.reject({ changesetId: red.id, expectedHash: rig.store.get(red.id)!.contentHash, reason: 'no' }, UI);
    await until(() => alerts(inbox).length === 0, 'the alert to end');
    expect(alerts(inbox, ['done'])[0], 'the app resolved the alert as superseded; nobody dismissed it').toMatchObject({ state: 'done', resolution: 'superseded' });
    const newcomer = onBase('again-2', 'newcomer', 'red-base');
    rig.checks.set(newcomer.id, 'failed', 'failed');
    await rig.manager.submit(newcomer);
    await until(() => alerts(inbox).length === 1, 'a new alert for the same base');
    expect(alerts(inbox, [...everything]).map((item) => item.resolution ?? 'open').sort(), 'the resolved alert and a new open one').toEqual(['open', 'superseded']);
    // The same after a restart, with the first instance gone: the superseded alert is not a record of a dismissal.
    await rig.manager.reject({ changesetId: newcomer.id, expectedHash: rig.store.get(newcomer.id)!.contentHash, reason: 'no' }, UI);
    await until(() => alerts(inbox).length === 0, 'the second alert to end');
    unsubscribe();
    rig.manager.subscribe(new ReviewInbox(inbox, rig.store, rig.facts).onEvent);
    const third = onBase('again-3', 'third', 'red-base');
    rig.checks.set(third.id, 'failed', 'failed');
    await rig.manager.submit(third);
    await until(() => alerts(inbox).length === 1, 'an alert after the restart');
  });

  it('does not post again for a dismissed alert after the app restarted, and posts for a base that was never alerted', async () => {
    const { inbox, until, rig } = setup();
    const first = onBase('restart-1', 'worker', 'red-base');
    rig.checks.set(first.id, 'failed', 'failed');
    await rig.manager.submit(first);
    await until(() => alerts(inbox).length === 1, 'the alert');
    inbox.resolve(alerts(inbox)[0]!.id, 'dismissed');
    // A new instance over the same inbox and store: nothing but the inbox items and the rows carries over.
    rig.manager.subscribe(new ReviewInbox(inbox, rig.store, rig.facts).onEvent);
    const again = onBase('restart-2', 'helper', 'red-base');
    rig.checks.set(again.id, 'failed', 'failed');
    await rig.manager.submit(again);
    await until(() => rig.store.get(again.id)?.state === 'awaiting_human', 'the second changeset');
    expect([alerts(inbox).length, alerts(inbox, ['done']).length], 'the dismissed alert stays the only one for the base').toEqual([0, 1]);
    const other = onBase('restart-3', 'helper', 'other-red-base');
    rig.checks.set(other.id, 'failed', 'failed');
    await rig.manager.submit(other);
    await until(() => alerts(inbox).length === 1, 'the alert of the other base');
    expect(alerts(inbox, [...everything]).length, 'one dismissed alert and one open alert').toBe(2);
  });

  it('posts no alert when the base run did not run, or the check passes on a green base', async () => {
    const { inbox, rig } = setup();
    const unsure = captureFixture({ seed: 'none-1', policyHash: PASSING.hash });
    rig.checks.set(unsure.id, 'failed', 'not_run');
    await rig.manager.submit(unsure);
    const fine = captureFixture({ seed: 'none-2', agent: 'helper', sessionId: 'session-helper', policyHash: PASSING.hash });
    rig.checks.set(fine.id, 'passed', 'passed');
    await rig.manager.submit(fine);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alerts(inbox, ['new', 'seen', 'snoozed', 'done']).length, 'a base that did not run is not red').toBe(0);
  });
});

describe('the alerts that follow the base jobs', () => {
  const COMMIT = sha1Of('base');
  const alerts = (inbox: InMemoryInboxService, origin = BASE_ALERT_ORIGIN, states: ('new' | 'seen' | 'snoozed' | 'done')[] = ['new', 'seen', 'snoozed']) => inbox.list({ kinds: ['alert'], states }).filter((item) => item.origin === origin);

  const checkRow = (outcome: CheckRecord['outcome'], command = ['pnpm', 'test']): CheckRecord => ({
    id: `chk_${outcome}`,
    changesetId: null,
    target: 'base',
    commitId: COMMIT,
    policyHash: PASSING.hash,
    command,
    outcome,
    notRunReason: outcome === 'not_run' ? 'offline' : null,
    exitCode: outcome === 'passed' ? 0 : outcome === 'failed' ? 1 : null,
    signal: null,
    durationMs: 1,
    outputPath: null,
    outputTail: 'FAIL one test',
    truncated: false,
    startedAt: '2026-12-01T10:00:00.000Z',
    endedAt: '2026-12-01T10:00:01.000Z',
  });
  const baseline = (state: Baseline['state'], patch: Partial<Baseline> = {}): Baseline => ({ commitId: COMMIT, policyHash: PASSING.hash, jobId: 'bjob_1', state, known: [], flaky: [], executed: 4, ...patch });
  const KEYS = ['a', 'b', 'c'].map((name) => sha1Of(name).padEnd(64, '0'));
  const verdict = (state: BaseVerdict['state'], patch: Partial<BaseVerdict> = {}): BaseVerdict => ({
    state,
    job: state === 'unknown' ? undefined : { id: 'bjob_1', swarmId: 'sw1', commitId: COMMIT, policyHash: PASSING.hash, trigger: 'swarm_start', state: state === 'pending' ? 'running' : state, checkIds: ['chk_failed'], requestedAt: '2026-12-01T10:00:00.000Z', endedAt: null },
    check: state === 'red' ? checkRow('failed') : state === 'green' ? checkRow('passed') : state === 'not_run' ? checkRow('not_run') : undefined,
    baseline: undefined,
    ...patch,
  });
  const changed = (state: 'green' | 'red' | 'not_run' | 'cancelled' = 'red') => ({ type: 'review.base_changed' as const, swarmId: 'sw1', commitId: COMMIT, policyHash: PASSING.hash, jobId: 'bjob_1', state });

  /** A changeset of the swarm that stands on the base and waits for a person, so the pair is in use. */
  async function waiting(verdicts: ScriptedVerdicts, budget = new FakeReviewBudget(0)) {
    const made = setup(budget, verdicts);
    const unit = captureFixture({ seed: `wait-${Math.random()}`, policyHash: PASSING.hash });
    made.rig.rules.set('worker', [catalogueReason('size.large')]);
    await made.rig.manager.submit(unit);
    await made.until(() => made.rig.store.get(unit.id)?.state === 'queued_for_budget', 'the changeset to wait');
    return { ...made, unit };
  }

  it('ends a long command in the alert on a whole character', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red', { check: checkRow('failed', ['🚀'.repeat(60)]) }));
    reviewInbox.onEvent(changed('red'));
    expect(alerts(inbox)[0]?.message, 'the command up to its limit').toBe(`The check fails on the base commit, also on a second run: ${'🚀'.repeat(34)}…`);
  });

  it('posts the alert when the job of the pair ends red, with the text of the record, the count of failing tests and the payload of the job', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox, folder } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red', { baseline: baseline('red', { known: KEYS }) }));
    reviewInbox.onEvent(changed());
    const [alert] = alerts(inbox);
    expect(alert, 'an alert of the app in the folder of the swarm').toMatchObject({ kind: 'alert', urgency: 'high', textAuthor: 'app', source: 'app', folderId: folder.id, dedupeKey: `review:base:sw1:${COMMIT}:${PASSING.hash}` });
    expect(alert!.message, 'the headline').toBe('The check fails on the base commit, also on a second run: pnpm test');
    expect(alert!.details, 'the details end with the count of the tests that fail').toBe('The check fails on the base commit, also on a second run: pnpm test. Reviews stay at rung C until the base is green: fix the base, or change check.command in the policy. 3 tests fail on the base.');
    expect(alert!.payload, 'the payload names the job, its state, the count and whether a fix swarm may be offered').toEqual({ swarmId: 'sw1', baseCommit: COMMIT, policyHash: PASSING.hash, jobId: 'bjob_1', state: 'red', failing: 3, canFix: true });
    expect(`${alert!.message} ${alert!.details}`, 'nothing of the output of the check is in the alert').not.toContain('FAIL one test');
  });

  it.each([
    ['one test', baseline('red', { known: [KEYS[0]!] }), 1, ' 1 test fails on the base.'],
    ['none', baseline('flaky', { flaky: [KEYS[0]!] }), 0, ' 0 tests fail on the base.'],
    ['no baseline', undefined, null, ''],
    ['reports that are not parsed', baseline('unparsed'), null, ''],
  ])('says the count of the failing tests for a baseline of %s', async (_name, base, failing, sentence) => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red', { baseline: base }));
    reviewInbox.onEvent(changed());
    const [alert] = alerts(inbox);
    expect(alert!.details, 'the count ends the details, only when the reports are parsed').toBe(`The check fails on the base commit, also on a second run: pnpm test. Reviews stay at rung C until the base is green: fix the base, or change check.command in the policy.${sentence}`);
    expect((alert!.payload as { failing: number | null }).failing, 'the payload says it too').toBe(failing);
  });

  it('posts no alert for a red pair that no undecided changeset of the swarm stands on', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    const other = sha1Of('some-other-base');
    verdicts.set(other, PASSING.hash, verdict('red'));
    reviewInbox.onEvent({ ...changed(), commitId: other });
    expect(alerts(inbox, BASE_ALERT_ORIGIN, ['new', 'seen', 'snoozed', 'done']).length, 'the pair is not the base of a changeset').toBe(0);
  });

  it('keeps the alert when a newer job of the pair did not run, is running or ended cancelled, and ends it when a newer job ends green', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red'));
    reviewInbox.onEvent(changed());
    for (const state of ['not_run', 'pending', 'unknown'] as const) {
      verdicts.set(COMMIT, PASSING.hash, verdict(state));
      reviewInbox.onEvent(changed(state === 'not_run' ? 'not_run' : 'cancelled'));
      expect(alerts(inbox).length, `the alert stays while the newest result is ${state}`).toBe(1);
    }
    verdicts.set(COMMIT, PASSING.hash, verdict('green'));
    reviewInbox.onEvent(changed('green'));
    expect([alerts(inbox).length, alerts(inbox, BASE_ALERT_ORIGIN, ['done'])[0]?.resolution], 'a green job resolves it as superseded').toEqual([0, 'superseded']);
  });

  it('ends the alert of every swarm that stands on the pair when a job that another swarm asked for ends green', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox, rig, folder, until } = setup(new FakeReviewBudget(0), verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red'));
    for (const swarm of ['sw1', 'sw2']) {
      if (swarm === 'sw2') {
        rig.facts.addSwarm('sw2', { folderId: folder.id });
        rig.facts.addAgent('sw2', { name: 'worker', sessionId: 'session-w2' });
      }
      const unit = captureFixture({ seed: `pair-${swarm}`, swarmId: swarm, sessionId: swarm === 'sw2' ? 'session-w2' : 'session-worker', policyHash: PASSING.hash });
      rig.rules.set('worker', [catalogueReason('size.large')]);
      await rig.manager.submit(unit);
      await until(() => rig.store.get(unit.id)?.state === 'queued_for_budget', `the changeset of ${swarm} to wait`);
    }
    expect(alerts(inbox).map((item) => item.dedupeKey).sort(), 'both swarms have the alert').toEqual(['sw1', 'sw2'].map((swarm) => `review:base:${swarm}:${COMMIT}:${PASSING.hash}`));
    verdicts.set(COMMIT, PASSING.hash, verdict('green'));
    reviewInbox.onEvent({ ...changed('green'), swarmId: 'sw2' });
    expect([alerts(inbox).length, alerts(inbox, BASE_ALERT_ORIGIN, ['done']).map((item) => item.resolution)], 'the green job ends both, whichever swarm it names').toEqual([0, ['superseded', 'superseded']]);
  });

  it('posts once for a pair that stays red after a second red job, and again after a green job and a new red one', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red'));
    reviewInbox.onEvent(changed());
    reviewInbox.onEvent(changed());
    expect(alerts(inbox, BASE_ALERT_ORIGIN, ['new', 'seen', 'snoozed', 'done']).length, 'one alert for the pair, however many red jobs end').toBe(1);
    verdicts.set(COMMIT, PASSING.hash, verdict('green'));
    reviewInbox.onEvent(changed('green'));
    verdicts.set(COMMIT, PASSING.hash, verdict('red'));
    reviewInbox.onEvent(changed());
    expect([alerts(inbox).length, alerts(inbox, BASE_ALERT_ORIGIN, ['done']).length], 'the alert the app resolved is posted again').toEqual([1, 1]);
  });

  it('reads a timed-out job that ended red as a red base, the record 3.1 rule', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red', { check: { ...checkRow('timed_out'), exitCode: null } }));
    reviewInbox.onEvent(changed());
    expect(alerts(inbox).map((item) => item.message), 'the alert names the command of the deciding run').toEqual(['The check fails on the base commit, also on a second run: pnpm test']);
  });

  it('takes the command from the policy of the pair when the red verdict names no run', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox } = await waiting(verdicts);
    verdicts.set(COMMIT, PASSING.hash, verdict('red', { check: undefined }));
    reviewInbox.onEvent(changed());
    expect(alerts(inbox).map((item) => item.message), 'the command of the stored policy').toEqual(['The check fails on the base commit, also on a second run: pnpm test']);
  });

  it('offers no fix for a swarm whose purpose is a fix of a base', async () => {
    const verdicts = new ScriptedVerdicts();
    const { inbox, reviewInbox, rig, folder, until } = setup(new FakeReviewBudget(0), verdicts);
    rig.facts.addSwarm('sw2', { folderId: folder.id, purpose: { kind: 'base_fix', commitId: COMMIT, policyHash: PASSING.hash } });
    rig.facts.addAgent('sw2', { name: 'worker', sessionId: 'session-w2' });
    const unit = captureFixture({ seed: 'fix-swarm', swarmId: 'sw2', sessionId: 'session-w2', policyHash: PASSING.hash });
    rig.rules.set('worker', [catalogueReason('size.large')]);
    await rig.manager.submit(unit);
    await until(() => rig.store.get(unit.id)?.state === 'queued_for_budget', 'the changeset to wait');
    verdicts.set(COMMIT, PASSING.hash, verdict('red'));
    reviewInbox.onEvent({ ...changed(), swarmId: 'sw2' });
    expect((alerts(inbox)[0]?.payload as { canFix?: boolean } | undefined)?.canFix, 'a fix swarm does not offer a fix of itself').toBe(false);
  });

  it('posts the alert when a changeset comes to stand on a base whose job ended red earlier', async () => {
    const verdicts = new ScriptedVerdicts();
    verdicts.set(COMMIT, PASSING.hash, verdict('red'));
    const { inbox, until, rig } = setup(new FakeReviewBudget(0), verdicts);
    const unit = captureFixture({ seed: 'late', policyHash: PASSING.hash });
    rig.rules.set('worker', [catalogueReason('size.large')]);
    await rig.manager.submit(unit);
    await until(() => alerts(inbox).length === 1, 'the alert from the change of the changeset');
    expect(alerts(inbox)[0]?.payload, 'the job of the verdict is in the payload').toMatchObject({ jobId: 'bjob_1', state: 'red' });
  });

  describe('the base without tests', () => {
    it('posts an info alert when the newest job ended with fewer tests than the policy asks for, and ends it when a job ends with enough', async () => {
      const verdicts = new ScriptedVerdicts();
      const { inbox, reviewInbox, folder } = await waiting(verdicts);
      verdicts.set(COMMIT, PASSING.hash, verdict('green', { baseline: baseline('no_tests', { executed: 0 }) }));
      reviewInbox.onEvent(changed('green'));
      const [alert] = alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN);
      expect(alert, 'an info alert of the app in the folder of the swarm, with a key of its own').toMatchObject({ kind: 'alert', urgency: 'normal', textAuthor: 'app', source: 'app', folderId: folder.id, dedupeKey: `review:base_no_tests:sw1:${COMMIT}:${PASSING.hash}` });
      expect(alert!.message, 'the text of the record').toBe('The check runs no tests on the base commit: pnpm test. Changesets cannot be accepted at rung A.');
      expect(alert!.payload, 'the payload of a base alert').toEqual({ swarmId: 'sw1', baseCommit: COMMIT, policyHash: PASSING.hash, jobId: 'bjob_1', state: 'green', failing: null, canFix: true });
      expect(alerts(inbox).length, 'a base that passes is no red base').toBe(0);
      verdicts.set(COMMIT, PASSING.hash, verdict('green', { baseline: baseline('clean', { executed: 4 }) }));
      reviewInbox.onEvent(changed('green'));
      expect([alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length, alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN, ['done'])[0]?.resolution], 'a job with enough tests resolves it').toEqual([0, 'superseded']);
    });

    it('also posts for a job that ended red with no tests, next to the alert of the red base', async () => {
      const verdicts = new ScriptedVerdicts();
      const { inbox, reviewInbox } = await waiting(verdicts);
      verdicts.set(COMMIT, PASSING.hash, verdict('red', { baseline: baseline('no_tests', { executed: 0 }) }));
      reviewInbox.onEvent(changed());
      expect([alerts(inbox).length, alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length], 'both alerts, each with its own origin').toEqual([1, 1]);
    });

    it('ends the alert when the newest job ended red with tests that fail on the base', async () => {
      const verdicts = new ScriptedVerdicts();
      const { inbox, reviewInbox } = await waiting(verdicts);
      verdicts.set(COMMIT, PASSING.hash, verdict('green', { baseline: baseline('no_tests', { executed: 0 }) }));
      reviewInbox.onEvent(changed('green'));
      expect(alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length, 'the alert of the first job').toBe(1);
      verdicts.set(COMMIT, PASSING.hash, verdict('red', { baseline: baseline('red', { executed: 4, known: [KEYS[0]!] }) }));
      reviewInbox.onEvent(changed());
      expect([alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length, alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN, ['done'])[0]?.resolution], 'a job that ran tests resolves it').toEqual([0, 'superseded']);
    });

    it('keeps the alert while the newest result says nothing about the tests, and does not post for reports that are not parsed', async () => {
      const verdicts = new ScriptedVerdicts();
      const { inbox, reviewInbox } = await waiting(verdicts);
      verdicts.set(COMMIT, PASSING.hash, verdict('green', { baseline: baseline('no_tests', { executed: 0 }) }));
      reviewInbox.onEvent(changed('green'));
      for (const next of [verdict('not_run'), verdict('green', { baseline: baseline('unparsed', { executed: 0 }) }), verdict('green')]) {
        verdicts.set(COMMIT, PASSING.hash, next);
        reviewInbox.onEvent(changed('green'));
        expect(alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length, `the alert stays for ${next.state} with ${next.baseline?.state ?? 'no baseline'}`).toBe(1);
      }
    });

    it('does not post for a pair that no undecided changeset stands on, and ends the alert of a pair when the last changeset on it is decided', async () => {
      const verdicts = new ScriptedVerdicts();
      const { inbox, reviewInbox, unit, rig, until } = await waiting(verdicts);
      const other = sha1Of('other-base');
      verdicts.set(other, PASSING.hash, verdict('green', { baseline: baseline('no_tests', { commitId: other, executed: 0 }) }));
      reviewInbox.onEvent({ ...changed('green'), commitId: other });
      expect(alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN, ['new', 'seen', 'snoozed', 'done']).length, 'nothing stands on that pair, so no alert is posted, not even one that is resolved at once').toBe(0);
      verdicts.set(COMMIT, PASSING.hash, verdict('green', { baseline: baseline('no_tests', { executed: 0 }) }));
      reviewInbox.onEvent(changed('green'));
      expect(alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length, 'one alert for the base of the changeset').toBe(1);
      await rig.manager.reject({ changesetId: unit.id, expectedHash: rig.store.get(unit.id)!.contentHash, reason: 'no' }, UI);
      await until(() => alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN).length === 0, 'the alert to end');
      expect(alerts(inbox, BASE_NO_TESTS_ALERT_ORIGIN, ['done'])[0], 'resolved when nothing stands on the base').toMatchObject({ state: 'done', resolution: 'superseded' });
    });
  });
});

describe('the message of a review item', () => {
  it('names the number of new failures that the evidence of a reason holds, and no test name', async () => {
    const { inbox, until, rig } = setup();
    rig.rules.set('worker', [catalogueReason('check.known_failures', { evidence: { newFailures: 2, knownFailures: 1, flakyFailures: 0, testName: 'SECRET NAME' } })]);
    const unit = captureFixture({ seed: 'new-failures', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => open(inbox).length === 1, 'the item');
    expect(open(inbox)[0]!.message, 'the id with its count').toContain('check.known_failures (2 new failures)');
    expect(open(inbox)[0]!.message, 'no name from the tests').not.toContain('SECRET NAME');
  });

  it('says one new failure in the singular, and leaves the count out when the evidence has none or zero', async () => {
    const { inbox, until, rig } = setup();
    rig.rules.set('worker', [catalogueReason('check.known_failures', { evidence: { newFailures: 1 } }), catalogueReason('size.large', { evidence: { newFailures: 0 } }), catalogueReason('file.binary', { subject: 'a.png' })]);
    const unit = captureFixture({ seed: 'one-failure', policyHash: NO_CHECK.hash });
    await rig.manager.submit(unit);
    await until(() => open(inbox).length === 1, 'the item');
    expect(open(inbox)[0]!.message, 'the singular for one').toContain('check.known_failures (1 new failure)');
    expect(open(inbox)[0]!.message, 'no count for a zero or a missing count').toMatch(/size\.large(,|$)/);
  });
});

describe('describeRepoChange', () => {
  const reason = (id: string, evidence: Record<string, unknown>) => ({ id, evidence }) as never;

  it('names the armed categories and the first moved refs, and cleans names from the repository', () => {
    const text = describeRepoChange([
      reason('repo.armed', { changed: ['config', 'hooks'] }),
      reason('repo.ref_moved', { changes: [{ ref: 'refs/heads/main', change: 'moved' }, { ref: 'refs/heads/we\nird', change: 'created' }, { ref: 'refs/tags/a', change: 'deleted' }, { ref: 'refs/heads/more', change: 'moved' }] }),
    ]);
    expect(text, 'categories, three refs and the rest counted as more, on one line').toBe('configuration changed (config, hooks); refs/heads/main moved, refs/heads/we ird created, refs/tags/a deleted and more');
  });

  it('names the first files that changed, those that a checkout changed and the file to remove', () => {
    const files = ['.husky/pre-commit', '.husky/pre\npush', 'a', 'b'];
    expect(describeRepoChange([reason('repo.armed', { changed: ['hooks'], files })]), 'changed hooks').toBe('configuration changed (hooks: .husky/pre-commit, .husky/pre push, a and more)');
    expect(describeRepoChange([reason('repo.ref_moved', { changes: [{ ref: 'refs/heads/main', change: 'moved' }], files: files.slice(0, 1) })]), 'a moved branch').toBe('refs/heads/main moved; the checkout changed .husky/pre-commit');
    expect(describeRepoChange([reason('repo.armed', { changed: ['commondir'], files: ['/repo/.git/commondir'] })]), 'another repository').toBe('Git reads another repository through /repo/.git/commondir; remove this file');
  });

  it('names the files that new commits change once, and why the app cannot read the repository', () => {
    expect(describeRepoChange([reason('repo.ref_moved', { changes: [{ ref: 'refs/tags/v9', change: 'created' }], committed: ['.husky/pre-commit'], files: ['.husky/pre-commit', '.husky/pre-push'] })])).toBe('refs/tags/v9 created; new commits change .husky/pre-commit; the checkout changed .husky/pre-push');
    expect(describeRepoChange([reason('repo.armed', { changed: ['config'], files: ['.git/config'], unreadable: 'bad config\nline 3' })])).toBe('configuration changed (config: .git/config); the app cannot read the repository: bad config line 3');
  });

  it('says that a user-level Claude file changed and that reviewers stay stopped until the accept', () => {
    const text = describeRepoChange([reason('reviewer.user_config_changed', { changed: 'a user-level Claude file', content: 'abc' })]);
    expect(text, 'the card names the cause of the stopped reviewers').toBe('a user-level Claude file changed, so reviewers stay stopped until you accept');
  });

  it('says that the change could not be read when no reason names one', () => {
    expect(describeRepoChange([]), 'nothing to name').toBe('what changed could not be read');
  });
});

it('names processing failures separately from capture failures', () => {
  const { inbox, reviewInbox } = setup();
  reviewInbox.pipelineFailed('sw1', 'worker', 'check storage full');
  expect(inbox.list({ kinds: ['failure'] }).map((item) => item.message), 'the alert identifies the failed stage').toEqual(['Review processing failed for worker: check storage full']);
});

it('posts failures of a removed folder at the top and continues with later swarms', () => {
  const { tree, folder, inbox, reviewInbox, rig } = setup();
  const second = tree.createFolder({ title: 'second', titleSource: 'user' });
  rig.facts.addSwarm('sw2', { folderId: second.id });
  tree.remove(folder.id);
  reviewInbox.pipelineFailed('sw1', 'a', 'first');
  reviewInbox.pipelineFailed('sw2', 'b', 'second');
  reviewInbox.captureFailed('sw2', 'c', 'third');
  reviewInbox.captureFailed('sw2', 'd', 'fourth');
  expect(inbox.list({}).filter(item => item.origin === 'review:pipeline').map(item => [item.dedupeKey, item.folderId]).sort(), 'both processing failures reach their available destinations').toEqual([
    ['review:pipeline:sw1:a', null], ['review:pipeline:sw2:b', second.id],
  ]);
});

it('posts at the top whatever words the inbox refuses the folder with', () => {
  const { inbox, reviewInbox } = setup();
  const post = inbox.post.bind(inbox);
  vi.spyOn(inbox, 'post').mockImplementation((input) => {
    if (input.folderId !== null) throw new InboxError('invalid', 'the folder went away');
    return post(input);
  });
  reviewInbox.captureFailed('sw1', 'a', 'first');
  expect(inbox.list({}).map((item) => [item.dedupeKey, item.folderId]), 'the alert has its place').toEqual([['review:capture:sw1:a', null]]);
});

it('retries each pending processing failure independently', () => {
  const { inbox, reviewInbox } = setup();
  const post = inbox.post.bind(inbox);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const spy = vi.spyOn(inbox, 'post').mockImplementation(input => {
    if (input.dedupeKey === 'review:pipeline:sw1:a') throw new Error('one item refused');
    return post(input);
  });
  try {
    reviewInbox.pipelineFailed('sw1', 'a', 'first');
    reviewInbox.pipelineFailed('sw1', 'b', 'second');
    expect(inbox.list({}).map(item => item.dedupeKey), 'a refused item does not block the next item').toEqual(['review:pipeline:sw1:b']);
    spy.mockRestore();
    reviewInbox.captureFailed('sw1', 'c', 'third');
    expect(inbox.list({}).filter(item => item.origin === 'review:pipeline'), 'the retained item is retried once').toHaveLength(2);
  } finally { spy.mockRestore(); warn.mockRestore(); }
});
