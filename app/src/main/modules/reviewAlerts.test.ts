import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { tempDir, removeTempDirs } from '../../core/fixtures/tempTrees';
import { InMemoryInboxService } from '../../core/inbox/InMemoryInboxService';
import { repoDifferenceHash } from '../../core/review/capture/GitCaptureService';
import { catalogueReason } from '../../core/review/fakes/fakes';
import { captureFixture, policySnapshot } from '../../core/review/fakes/fixtures';
import { repositoryAlertKey } from '../../core/review/manager/ReviewInbox';
import { ReviewError, type CaptureResult, type CaptureService, type Reason } from '../../core/review/index';
import { sqliteHarness } from '../../core/review/store/sqliteHarness';
import type { Database } from '../../core/store/index';
import { SwarmError } from '../../core/swarm/index';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { init } from './review';

const POLICY = policySnapshot();
const subject = { kind: 'swarm-agent', swarmId: 'sw1', agent: 'worker' } as const;
const moved = (tip: string): Reason => ({ ...catalogueReason('repo.ref_moved'), evidence: { changes: [{ ref: 'refs/heads/main', change: 'moved', new: tip }] } });
const armed: Reason = { ...catalogueReason('repo.armed'), evidence: { changed: ['hooks'] } };

let db: Database;
let inbox: InMemoryInboxService;
let commands: CommandRegistry;
let module: ReturnType<typeof init>;
/** What the comparison of the repository finds. */
let found: readonly Reason[];
let compareRepo: ReturnType<typeof vi.fn<() => Promise<readonly Reason[]>>>;

/** The review module on a store in memory, without the services that start processes. */
beforeEach(() => {
  ({ db } = sqliteHarness());
  const tree = new InMemoryTreeService();
  // Each change has a time of its own, since the newest item is the one that counts.
  let time = Date.now();
  inbox = new InMemoryInboxService(tree, { now: () => new Date((time += 1)) });
  const off = (): (() => void) => () => undefined;
  const manager = { subscribe: off, agentOf: () => undefined, reviewInputs: () => undefined, list: () => [], status: () => { throw new SwarmError('not_found', 'no swarm'); } };
  const deps = { tree, inbox, sessions: {}, mcp: {}, profile: { id: 'default', settings: () => ({}) }, swarm: { manager, setMergeHandler: off, setBeforeFirstLaunch: off } } as unknown as Parameters<typeof init>[1];
  commands = new CommandRegistry();
  module = init({ events: createAppEventBus(), commands, db, dataDir: tempDir('review-alerts') }, deps, { connectPipeline: false });
  module.service.store.putPolicy(POLICY);
  found = [];
  const acceptRepoChange = async (_swarmId: string, expected: string): Promise<void> => {
    if (repoDifferenceHash(found) !== expected) throw new ReviewError('refused', 'the repository changed again since the alert; look at the new change first');
    found = [];
  };
  compareRepo = vi.fn(async () => found);
  const capture = { compareRepo, resumePending: async () => undefined, acceptRepoChange } as unknown as CaptureService;
  module.service.connect({ capture });
});
afterEach(async () => {
  await module.dispose?.();
  db.close();
  removeTempDirs();
});

const ended = (reasons: readonly Reason[]): CaptureResult => ({ kind: 'no-change', subject, reasons });
const failed = (reasons: readonly Reason[]): CaptureResult => ({ kind: 'failed', subject, error: 'git could not run', reasons });
const ingest = async (...results: CaptureResult[]): Promise<void> => module.service.ingest(results);
const alerts = () => inbox.list({ kinds: ['alert'] });
const failures = () => inbox.list({ kinds: ['failure'] });
const open = () => alerts().filter((item) => item.state !== 'done');
const accept = (expectedHash: string) => commands.invoke('review_accept_repo_change', { swarmId: 'sw1', expectedHash }, { kind: 'ui' });

describe('the alert about a changed repository', () => {
  it('comes for a capture without a change as for a captured one', async () => {
    found = [moved('one')];
    await ingest(ended(found));
    expect(alerts().map((item) => [item.dedupeKey, item.message.includes('refs/heads/main moved'), item.payload]), 'the alert names the branch and carries the hash that an accept needs').toEqual([
      [repositoryAlertKey('sw1'), true, { swarmId: 'sw1', repoDifferenceHash: repoDifferenceHash(found) }],
    ]);
    const [first] = alerts();
    inbox.resolve(first!.id, 'dismissed');
    found = [moved('two')];
    await ingest({ kind: 'captured', changeset: captureFixture({ seed: 'moved', policyHash: POLICY.hash, reasons: found }) });
    expect(alerts().filter((item) => item.state !== 'done').map((item) => item.payload), 'the same alert for a captured change').toEqual([{ swarmId: 'sw1', repoDifferenceHash: repoDifferenceHash(found) }]);
  });

  it('does not come for an accepted change or a reason of another kind', async () => {
    await ingest(ended([]), ended([{ ...moved('one'), evidence: { accepted: true } }, { ...armed, evidence: { accepted: true } }, catalogueReason('policy.base_differs')]));
    expect(alerts()).toEqual([]);
  });

  it('comes once for a state of the branches, open or dismissed, and again for another state', async () => {
    found = [moved('one')];
    await ingest(ended(found), ended(found));
    expect(alerts().map((item) => item.occurrences), 'the alert is open').toEqual([1]);
    inbox.resolve(alerts()[0]!.id, 'dismissed');
    await ingest(ended(found), failed(found));
    expect(alerts().map((item) => item.state), 'the user dismissed the alert').toEqual(['done']);
    found = [moved('two')];
    await ingest(ended(found));
    expect(alerts().filter((item) => item.state !== 'done').map((item) => item.payload), 'the branch moved again').toEqual([{ swarmId: 'sw1', repoDifferenceHash: repoDifferenceHash(found) }]);
  });

  it('is not held back by the alert of another swarm', async () => {
    found = [moved('one')];
    await ingest(ended(found), { ...ended(found), subject: { ...subject, swarmId: 'sw2' } } as CaptureResult);
    expect(alerts().map((item) => item.dedupeKey).sort()).toEqual([repositoryAlertKey('sw1'), repositoryAlertKey('sw2')]);
  });

  it('comes each time that a changed configuration stops a capture, also after the user dismissed it, and stands for the failure', async () => {
    found = [armed];
    await ingest(failed(found));
    inbox.resolve(alerts()[0]!.id, 'dismissed');
    await ingest(failed(found));
    expect(alerts().map((item) => item.state).sort(), 'a dismissed alert and an open one').toEqual(['done', 'new']);
    expect(failures(), 'no item for the failure beside it').toEqual([]);
  });

  it('posts the capture failure when the repository alert cannot be stored', async () => {
    found = [armed];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const post = vi.spyOn(inbox, 'post').mockImplementationOnce(() => { throw new Error('inbox write failed'); });
    try {
      await ingest(failed(found));
      expect(alerts()).toEqual([]);
      expect(failures().map((item) => item.message)).toEqual(['Agide could not capture the work of worker: git could not run']);
    } finally {
      post.mockRestore();
      warn.mockRestore();
    }
  });

  it('comes again when a moved branch refuses a merge, also after the user dismissed or snoozed it', async () => {
    found = [moved('one')];
    await ingest(ended(found));
    vi.spyOn(module.service.facts, 'swarm').mockReturnValue({ goal: 'goal', defaultTarget: 'main', agents: [] } as never);
    const afterMerge = async (): Promise<unknown[]> => {
      await expect(module.service.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: true }, { kind: 'ui' }), 'the moved branch closes the merge').rejects.toMatchObject({ code: 'refused' });
      await new Promise((resolve) => setImmediate(resolve));
      return open().map((item) => [item.state, item.occurrences]);
    };
    expect(await afterMerge(), 'an open alert is not posted again').toEqual([['new', 1]]);
    inbox.resolve(open()[0]!.id, 'dismissed');
    expect(await afterMerge(), 'a dismissed alert').toEqual([['new', 1]]);
    inbox.snooze(open()[0]!.id, new Date(Date.now() + 3_600_000).toISOString());
    expect(await afterMerge(), 'a snoozed alert').toEqual([['new', 2]]);
  });

  it('of a refused merge shows what the merge found, without another comparison that the quit would wait for', async () => {
    vi.spyOn(module.service.facts, 'swarm').mockReturnValue({ goal: 'goal', defaultTarget: 'main', agents: [] } as never);
    compareRepo.mockResolvedValueOnce([armed]).mockReturnValue(new Promise(() => undefined));
    await expect(module.service.manager.merge({ swarmId: 'sw1', exclude: [], dryRun: false }, { kind: 'ui' }), 'the changed configuration closes the merge').rejects.toMatchObject({ code: 'refused' });
    expect(open().map((item) => item.payload), 'the alert carries the hash of that change').toEqual([{ swarmId: 'sw1', repoDifferenceHash: repoDifferenceHash([armed]) }]);
    await module.dispose?.();
  });

  it.each(['dismissed', 'snoozed'] as const)('ends when the repository is as before and the user %s it, and comes for the same change again', async (how) => {
    found = [moved('one')];
    await ingest(ended(found));
    if (how === 'dismissed') inbox.resolve(open()[0]!.id, 'dismissed');
    else inbox.snooze(open()[0]!.id, new Date(Date.now() + 3_600_000).toISOString());
    found = [];
    await ingest(ended([]));
    expect(alerts().map((item) => [item.state, item.resolution]), 'the branch is back').toEqual([['done', 'superseded']]);
    found = [moved('one')];
    await ingest(ended(found));
    expect(open().length, 'the same move later').toBe(1);
  });

  it.each(['new', 'seen'] as const)('stays in state %s when the change is gone, says so once, and shows the same change again', async (state) => {
    found = [armed];
    await ingest(failed(found));
    if (state === 'seen') inbox.markSeen(open()[0]!.id);
    found = [];
    await ingest(ended([]), ended([]));
    expect(open().map((item) => [item.message, item.payload, item.occurrences]), 'the hook ran and put the old one back').toEqual([
      ["The repository of sw1 looks as before at the last comparison. It had changed outside the agents' worktrees: configuration changed (hooks)", { swarmId: 'sw1' }, 2],
    ]);
    found = [armed];
    await ingest(failed(found));
    expect(open().map((item) => [item.message, item.payload]), 'the same change').toEqual([["The repository of sw1 changed outside the agents' worktrees: configuration changed (hooks)", { swarmId: 'sw1', repoDifferenceHash: repoDifferenceHash(found) }]]);
    found = [];
    await ingest(ended([]));
    inbox.resolve(open()[0]!.id, 'dismissed');
    await ingest(ended([]));
    expect([alerts().length, alerts()[0]?.resolution], 'the user dismisses the alert').toEqual([1, 'superseded']);
  });

  it('comes also when the changeset of the same capture cannot be stored, and the captures after it are handled', async () => {
    found = [moved('one')];
    const changeset = { ...captureFixture({ seed: 'broken', policyHash: POLICY.hash }), reasons: found };
    vi.spyOn(module.service.manager, 'submit').mockRejectedValueOnce(new Error('the disk is full'));
    await expect(ingest({ kind: 'captured', changeset }, { kind: 'failed', subject: { ...subject, swarmId: 'sw2' }, error: 'git could not run' }), 'the caller learns of the failure').rejects.toThrow('the disk is full');
    expect([alerts().map((item) => item.dedupeKey), failures().map((item) => item.message)]).toEqual([[repositoryAlertKey('sw1')], ['Agide could not capture the work of worker: git could not run', 'Agide could not capture the work of worker: the changeset could not be stored: the disk is full']]);
  });

  it('waits for no comparison before the changeset is stored, and comes while a merge holds the changeset', async () => {
    found = [moved('one')];
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    module.service.connect({ capture: { compareRepo: async () => (await held, found), resumePending: async () => undefined } as unknown as CaptureService });
    const changeset = { ...captureFixture({ seed: 'stored-first', policyHash: POLICY.hash }), reasons: found };
    const first = ingest({ kind: 'captured', changeset });
    await vi.waitFor(() => expect(module.service.store.get(changeset.id), 'the changeset is stored while the comparison runs').toBeDefined());
    expect(alerts()).toEqual([]);
    answer();
    await first;
    expect(open().length, 'the alert').toBe(1);
    inbox.resolve(open()[0]!.id, 'dismissed');
    found = [moved('two')];
    let release!: () => void;
    vi.spyOn(module.service.manager, 'submit').mockReturnValueOnce(new Promise<void>((resolve) => (release = resolve)) as never);
    const second = ingest({ kind: 'captured', changeset: { ...changeset, reasons: found } });
    await vi.waitFor(() => expect(open().length, 'the alert before the changeset').toBe(1));
    release();
    await second;
  });

  it('is replaced by a failure item when the change that stopped the capture is gone', async () => {
    await ingest(failed([armed]));
    expect([alerts().length, failures().length], 'nothing is left to accept, and the work is not captured').toEqual([0, 1]);
  });

  it.each([['a moved branch', moved('one'), armed], ['a changed configuration', armed, moved('one')]])('comes beside a failure item when it shows %s and the capture found another change', async (_name, shown, captured) => {
    found = [shown];
    await ingest(failed([captured]));
    expect([alerts().length, failures().map((item) => item.message)], 'the alert does not say why the work is not captured').toEqual([1, ['Agide could not capture the work of worker: git could not run']]);
  });

  it('is accepted for the change that it shows, and says so when that change is gone or another', async () => {
    found = [moved('one')];
    await ingest(ended(found));
    const shown = repoDifferenceHash(found);
    found = [moved('two')];
    expect(await accept(shown), 'another change').toMatchObject({ ok: false, error: { code: 'refused', message: expect.stringContaining('changed again since the alert: refs/heads/main moved') } });
    found = [];
    expect(await accept(shown), 'no change').toMatchObject({ ok: false, error: { code: 'refused', message: 'the change that the alert showed is gone, so nothing is left to accept' } });
    expect(open().map((item) => item.payload), 'the alert offers no accept').toEqual([{ swarmId: 'sw1' }]);
    found = [moved('three')];
    await ingest(ended(found));
    expect(await accept(repoDifferenceHash(found)), 'the change of the alert').toMatchObject({ ok: true });
    expect(alerts()[0], 'the alert is done').toMatchObject({ state: 'done', resolution: 'approved' });
  });

  it('reports the changed repository when an accept fails and its alert cannot be stored', async () => {
    found = [moved('one')];
    await ingest(ended(found));
    const shown = repoDifferenceHash(found);
    found = [moved('two')];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const post = vi.spyOn(inbox, 'post').mockImplementationOnce(() => { throw new Error('inbox write failed'); });
    try {
      expect(await accept(shown)).toMatchObject({ ok: false, error: { code: 'refused', message: 'the repository changed again since the alert: refs/heads/main moved; the alert could not be stored' } });
    } finally {
      post.mockRestore();
      warn.mockRestore();
    }
  });

  it('comes beside the item of a capture that failed for another reason', async () => {
    found = [moved('one')];
    await ingest(failed(found));
    expect([alerts().length, failures().map((item) => item.message)]).toEqual([1, ['Agide could not capture the work of worker: git could not run']]);
  });
});

describe('a capture without new work', () => {
  it('handles a pending capture after one that cannot be stored', async () => {
    const first = captureFixture({ seed: 'pending-first', policyHash: POLICY.hash });
    const second = captureFixture({ seed: 'pending-second', policyHash: POLICY.hash });
    const submit = vi.spyOn(module.service.manager, 'submit').mockRejectedValueOnce(new Error('the disk is full')).mockResolvedValue(undefined as never);
    const told = vi.spyOn(module.service.manager, 'noNewCapture').mockResolvedValue(undefined as never);
    module.service.connect({ capture: {
      compareRepo: async () => [],
      resumePending: async (store: (result: CaptureResult) => Promise<void>) => {
        await store({ kind: 'captured', changeset: first });
        await store({ kind: 'captured', changeset: second });
      },
    } as unknown as CaptureService });
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit).toHaveBeenLastCalledWith(second);
    expect(told).toHaveBeenCalledWith(first.subject.swarmId, first.subject.agent, 'the changeset could not be stored: the disk is full');
    expect(failures()[0]?.message).toContain('the changeset could not be stored');
  });

  it('is told to the changeset that the user sent back, also for a capture that a restart resumes', async () => {
    const told = vi.spyOn(module.service.manager, 'noNewCapture').mockResolvedValue(undefined as never);
    module.service.connect({ capture: { compareRepo: async () => found, resumePending: async (store: (result: CaptureResult) => Promise<void>) => store(ended([])) } as unknown as CaptureService });
    await vi.waitFor(() => expect(told.mock.calls, 'the swarm, the agent and why').toEqual([['sw1', 'worker', 'the agent ended without changing its work tree']]));
  });
});
