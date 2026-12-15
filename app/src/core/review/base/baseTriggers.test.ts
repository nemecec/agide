import { afterEach, describe, expect, it } from 'vitest';
import { removeTrees } from '../../fixtures/tempTrees';
import { createRig, makeRepo, type ManagerRig } from '../../swarm/manager/testRig';
import { ENDED_RUN_STATES, type SwarmCaller } from '../../swarm/types';
import { captureFixture, changesetRecord, policySnapshot, sha1Of } from '../fakes/fixtures';
import { InMemorySwarmFacts } from '../fakes/fakes';
import { reviewPolicySchema } from '../policy/schema';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import type { SessionId } from '../../session/types';
import { BaseReleases, hasWorkingAgent, mergeRequests, swarmStartRequest, userJobOpen } from './baseTriggers';
import type { BaseJobRecord, BaseVerdict } from './types';

const WITH_CHECK = policySnapshot(reviewPolicySchema.parse({ version: 1, check: { command: ['pnpm', 'test'] } }), 'triggers');
const NO_CHECK = policySnapshot(reviewPolicySchema.parse({ version: 1 }), 'triggers-none');

function facts(agents: { name: string; workspace?: 'worktree' | 'readonly'; state?: 'running' | 'waiting' | 'done' | 'failed' | 'stopped' | 'interrupted' | 'queued' }[]): InMemorySwarmFacts {
  const swarm = new InMemorySwarmFacts();
  swarm.addFolder('folder');
  swarm.addSwarm('sw1', { folderId: 'folder' });
  for (const agent of agents) swarm.addAgent('sw1', agent);
  return swarm;
}

describe('the job of the start of a swarm', () => {
  const view = (agents: Parameters<typeof facts>[0]) => facts(agents).swarm('sw1');

  it('asks for the base commit and the policy of the swarm, with the trigger swarm_start and the common directory of its snapshot', () => {
    expect(swarmStartRequest({ swarmId: 'sw1', view: view([{ name: 'worker' }]), commonDir: '/repo/.git', policy: WITH_CHECK }), 'the request').toEqual({
      swarmId: 'sw1',
      commonDir: '/repo/.git',
      commitId: sha1Of('base'),
      policyHash: WITH_CHECK.hash,
      policy: WITH_CHECK.effective,
      trigger: 'swarm_start',
    });
  });

  it('asks when one of several agents works in a worktree', () => {
    expect(swarmStartRequest({ swarmId: 'sw1', view: view([{ name: 'reader', workspace: 'readonly' }, { name: 'worker' }]), commonDir: '/repo/.git', policy: WITH_CHECK })?.trigger, 'one worktree agent is enough').toBe('swarm_start');
  });

  it.each([
    ['a swarm that does not exist', undefined, '/repo/.git', WITH_CHECK],
    ['a swarm without a worktree agent', view([{ name: 'reader', workspace: 'readonly' }]), '/repo/.git', WITH_CHECK],
    ['a swarm without a repository snapshot', view([{ name: 'worker' }]), undefined, WITH_CHECK],
    ['a policy without a check command', view([{ name: 'worker' }]), '/repo/.git', NO_CHECK],
  ])('asks for no job for %s', (_name, given, commonDir, policy) => {
    expect(swarmStartRequest({ swarmId: 'sw1', view: given, commonDir, policy }), 'no request').toBeUndefined();
  });

  it('asks for no job for a swarm without a repository', () => {
    const swarm = facts([{ name: 'worker' }]).swarm('sw1')!;
    expect(swarmStartRequest({ swarmId: 'sw1', view: { goal: swarm.goal, agents: swarm.agents }, commonDir: '/repo/.git', policy: WITH_CHECK }), 'no repository, no base').toBeUndefined();
  });
});

describe('the jobs of a merge', () => {
  function setup(state: Parameters<typeof facts>[0][number]['state']) {
    const store = new InMemoryChangesetStore();
    store.putPolicy(WITH_CHECK);
    store.putPolicy(NO_CHECK);
    const unit = changesetRecord({ ...captureFixture({ seed: 'merged', policyHash: WITH_CHECK.hash, agent: 'worker' }) });
    store.insert(unit.changeset, unit.files, unit.hunks);
    const swarm = facts([{ name: 'worker', ...(state === undefined ? {} : { state }) }]);
    return { store, unit, swarm };
  }
  const merged = (id: string) => [{ agent: 'worker', changesetId: id, commit: sha1Of('squash') }];

  it.each(['running', 'waiting'] as const)('asks for the merged checkpoint as the next base of an agent that is %s, with the policy of the changeset', (state) => {
    const { store, unit, swarm } = setup(state);
    expect(mergeRequests({ merged: merged(unit.changeset.id), store, facts: swarm }), 'one request for the checkpoint').toEqual([
      { swarmId: 'sw1', commonDir: unit.changeset.commonDir, commitId: unit.changeset.checkpointCommit, policyHash: WITH_CHECK.hash, policy: WITH_CHECK.effective, trigger: 'merge' },
    ]);
  });

  it.each(['done', 'failed', 'stopped', 'interrupted', 'queued'] as const)('asks for nothing for an agent that is %s', (state) => {
    const { store, unit, swarm } = setup(state);
    expect(mergeRequests({ merged: merged(unit.changeset.id), store, facts: swarm }), 'a capture asks when the agent works again').toEqual([]);
  });

  it('asks for nothing for a changeset that is gone, an agent that is gone, and a policy that is gone or has no check command', () => {
    const { store, unit, swarm } = setup('running');
    expect(mergeRequests({ merged: merged('cs_0000000000000000'), store, facts: swarm }), 'no changeset').toEqual([]);
    expect(mergeRequests({ merged: merged(unit.changeset.id), store, facts: facts([{ name: 'someone-else', state: 'running' }]) }), 'no such agent in the swarm').toEqual([]);
    expect(mergeRequests({ merged: merged(unit.changeset.id), store, facts: new InMemorySwarmFacts() }), 'no such swarm').toEqual([]);
    const lonely = new InMemoryChangesetStore();
    lonely.putPolicy(WITH_CHECK);
    const other = changesetRecord({ ...captureFixture({ seed: 'no-policy', policyHash: WITH_CHECK.hash, agent: 'worker' }) });
    lonely.insert(other.changeset, other.files, other.hunks);
    expect(mergeRequests({ merged: merged(other.changeset.id), store: { get: (id) => lonely.get(id), policy: () => undefined }, facts: swarm }), 'no stored policy').toEqual([]);
    const plain = new InMemoryChangesetStore();
    plain.putPolicy(NO_CHECK);
    const unchecked = changesetRecord({ ...captureFixture({ seed: 'no-check', policyHash: NO_CHECK.hash, agent: 'worker' }) });
    plain.insert(unchecked.changeset, unchecked.files, unchecked.hunks);
    expect(mergeRequests({ merged: merged(unchecked.changeset.id), store: plain, facts: swarm }), 'a policy without a check command').toEqual([]);
  });

  it('asks once for each merged changeset', () => {
    const store = new InMemoryChangesetStore();
    store.putPolicy(WITH_CHECK);
    const ids = ['one', 'two'].map((name) => {
      const unit = changesetRecord({ ...captureFixture({ seed: name, policyHash: WITH_CHECK.hash, agent: name }) });
      store.insert(unit.changeset, unit.files, unit.hunks);
      return unit.changeset.id;
    });
    const swarm = facts([{ name: 'one', state: 'running' }, { name: 'two', state: 'waiting' }]);
    expect(mergeRequests({ merged: ids.map((id, index) => ({ agent: ['one', 'two'][index]!, changesetId: id, commit: sha1Of(id) })), store, facts: swarm }).map((request) => request.trigger), 'one request each').toEqual(['merge', 'merge']);
  });
});

describe('the worktree agents that hold the jobs of a swarm that ended', () => {
  it.each([
    ['queued', true],
    ['running', true],
    ['waiting', true],
    ['interrupted', true],
    ['done', false],
    ['failed', false],
    ['stopped', false],
  ] as const)('reads a worktree agent that is %s as %s', (state, working) => {
    expect(hasWorkingAgent([{ workspace: 'worktree', state }]), `a worktree agent that is ${state}`).toBe(working);
  });

  it('reads a swarm without an agent, and an agent that has no worktree, as no one at work', () => {
    expect([hasWorkingAgent(undefined), hasWorkingAgent([]), hasWorkingAgent([{ workspace: 'readonly', state: 'running' }])]).toEqual([false, false, false]);
  });
});

describe('the job that the user asked for with run base again', () => {
  const job = (patch: Partial<BaseJobRecord> = {}): BaseJobRecord => ({
    id: 'bjob_1',
    swarmId: 'sw1',
    commitId: 'c1',
    policyHash: 'p1',
    trigger: 'user',
    state: 'running',
    checkIds: [],
    requestedAt: '2026-12-15T09:00:00.000Z',
    endedAt: null,
    ...patch,
  });
  const pending = (open: BaseJobRecord): BaseVerdict => ({ state: 'pending', job: open, check: undefined, baseline: undefined });
  const none: BaseVerdict = { state: 'unknown', job: undefined, check: undefined, baseline: undefined };
  const verdicts = (byPair: Record<string, BaseVerdict>) => (commitId: string, policyHash: string): BaseVerdict => byPair[`${commitId}/${policyHash}`] ?? none;

  it('is open in the base of the swarm and in the base of one of its changesets', () => {
    const verdict = verdicts({ 'c1/p1': pending(job()), 'c2/p2': pending(job({ commitId: 'c2', policyHash: 'p2' })) });
    expect([userJobOpen('sw1', { commitId: 'c1', policyHash: 'p1' }, [], verdict), userJobOpen('sw1', undefined, [{ baseCommit: 'c2', policyHash: 'p2' }], verdict)], 'the base of the swarm, then the base of a changeset').toEqual([true, true]);
  });

  it('is not open for a job of another trigger, of another swarm, one that ended, or a pair without a job', () => {
    const own = { commitId: 'c1', policyHash: 'p1' };
    expect(
      [
        userJobOpen('sw1', own, [], verdicts({ 'c1/p1': pending(job({ trigger: 'swarm_start' })) })),
        userJobOpen('sw1', own, [], verdicts({ 'c1/p1': pending(job({ swarmId: 'sw2' })) })),
        userJobOpen('sw1', own, [], verdicts({ 'c1/p1': { state: 'green', job: job({ state: 'green', endedAt: '2026-12-15T09:01:00.000Z' }), check: undefined, baseline: undefined } })),
        userJobOpen('sw1', own, [{ baseCommit: 'c3', policyHash: 'p3' }], verdicts({})),
        userJobOpen('sw1', undefined, [], verdicts({})),
      ],
      'a job of the swarm start, a job that another swarm asked for, a job that ended, no job, no pair',
    ).toEqual([false, false, false, false, false]);
  });
});

describe('the release of the jobs of a swarm that ended', () => {
  function releases(options: { checking?: boolean; working?: boolean; capturing?: boolean; held?: boolean } = {}) {
    const released: string[] = [];
    let busy = options.checking ?? false;
    let working = options.working ?? false;
    let capturing = options.capturing ?? false;
    let held = options.held ?? false;
    const captures: { swarmId: string; done: () => void }[] = [];
    const subject = new BaseReleases({
      captures: (swarmId) => new Promise<void>((resolve) => captures.push({ swarmId, done: resolve })),
      working: () => working,
      capturing: () => capturing,
      held: () => held,
      checking: () => busy,
      release: (swarmId) => released.push(swarmId),
    });
    return {
      subject,
      released,
      captures,
      setChecking: (value: boolean) => (busy = value),
      setWorking: (value: boolean) => (working = value),
      setCapturing: (value: boolean) => (capturing = value),
      setHeld: (value: boolean) => (held = value),
    };
  }
  const ended = (state: 'done' | 'failed' | 'stopped' | 'running' | 'paused') => ({ type: 'swarm.changed', swarmId: 'sw1', state }) as const;
  const settle = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it.each(['done', 'failed', 'stopped'] as const)('lets go of the jobs once the captures of the swarm that is %s have ended and no changeset waits for its check', async (state) => {
    const { subject, released, captures } = releases();
    subject.onSwarm(ended(state));
    await settle();
    expect(released, 'the captures of the swarm run').toEqual([]);
    captures[0]!.done();
    await settle();
    expect(released, 'nothing waits for a check').toEqual(['sw1']);
  });

  it('keeps the jobs while a worktree agent of the swarm is working, and looks again after the capture of each agent that ends', async () => {
    const { subject, released, captures, setWorking } = releases({ working: true });
    subject.onSwarm(ended('stopped'));
    captures[0]!.done();
    await settle();
    expect(released, 'the stop ended the swarm, and its agent has not ended').toEqual([]);
    subject.onSwarm({ type: 'swarm.agent_changed', swarmId: 'sw1', agent: 'worker', state: 'running' });
    expect(captures.length, 'a running agent is no end').toBe(1);
    setWorking(false);
    subject.onSwarm({ type: 'swarm.agent_changed', swarmId: 'sw1', agent: 'worker', state: 'stopped' });
    expect(released, 'the capture of the agent is running').toEqual([]);
    captures[1]!.done();
    await settle();
    expect(released, 'the last agent ended and its capture is over').toEqual(['sw1']);
  });

  it('keeps the jobs while a capture of the swarm is in flight that the end of the swarm did not see, and lets go after the capture of the agent that ends next', async () => {
    const { subject, released, captures, setCapturing, setChecking } = releases({ capturing: true });
    subject.onSwarm(ended('stopped'));
    captures[0]!.done();
    await settle();
    expect(released, 'a capture started after the end of the swarm was seen, and its changeset is not stored').toEqual([]);
    subject.onSwarm({ type: 'swarm.agent_changed', swarmId: 'sw1', agent: 'worker', state: 'stopped' });
    setChecking(true);
    setCapturing(false);
    captures[1]!.done();
    await settle();
    expect(released, 'the capture stored a changeset that waits for its check').toEqual([]);
    setChecking(false);
    subject.onChangeset('sw1');
    expect(released, 'the check is over').toEqual(['sw1']);
  });

  it('keeps the jobs of a swarm that ended before the start while a capture of it is in flight', () => {
    const { subject, released, setCapturing } = releases({ capturing: true });
    subject.sweep(['sw1']);
    expect(released, 'a capture is in flight').toEqual([]);
    setCapturing(false);
    subject.onChangeset('sw1');
    expect(released, 'the capture is over').toEqual(['sw1']);
  });

  it('keeps the jobs of the swarm that ended while a job that the user asked for is open, at the end of the swarm and at the start', async () => {
    const { subject, released, captures, setHeld } = releases({ held: true });
    subject.onSwarm(ended('done'));
    captures[0]!.done();
    await settle();
    subject.sweep(['sw1']);
    expect(released, 'the job of the user runs to its end').toEqual([]);
    setHeld(false);
    subject.onChangeset('sw1');
    expect(released, 'without that job the swarm lets go').toEqual(['sw1']);
  });

  it('lets go of the jobs of a removed swarm also when a job that the user asked for is open', () => {
    const { subject, released } = releases({ held: true });
    subject.onSwarm({ type: 'swarm.removed', swarmId: 'sw1' });
    expect(released, 'a swarm that does not exist cannot run the job').toEqual(['sw1']);
  });

  it('keeps the jobs of the swarms that ended before the start while a changeset waits for its check, and lets go swarm by swarm', async () => {
    const { subject, released, setChecking } = releases({ checking: true });
    subject.sweep(['sw1', 'sw2']);
    expect(released, 'a changeset of the swarms waits for its check').toEqual([]);
    setChecking(false);
    subject.onChangeset('sw2');
    expect(released, 'the change of one swarm lets go of that swarm only').toEqual(['sw2']);
    subject.sweep(['sw1']);
    expect(released, 'the next pass releases the other').toEqual(['sw2', 'sw1']);
  });

  it('keeps the jobs of a swarm that ended before the start while a worktree agent of it is working', () => {
    const { subject, released, setWorking } = releases({ working: true });
    subject.sweep(['sw1']);
    expect(released, 'a working agent holds the jobs').toEqual([]);
    setWorking(false);
    subject.onChangeset('sw1');
    expect(released, 'the swarm lets go when no agent works').toEqual(['sw1']);
  });

  it('keeps the jobs while a changeset of the swarm waits for its check, and lets go when the next change finds none', async () => {
    const { subject, released, captures, setChecking } = releases({ checking: true });
    subject.onSwarm(ended('done'));
    captures[0]!.done();
    await settle();
    expect(released, 'a check may wait for a job').toEqual([]);
    subject.onChangeset('sw1');
    expect(released, 'a check waits').toEqual([]);
    setChecking(false);
    subject.onChangeset('sw1');
    expect(released, 'the last check is over').toEqual(['sw1']);
    subject.onChangeset('sw1');
    expect(released, 'the swarm lets go once').toEqual(['sw1']);
  });

  it('lets go of the jobs of a removed swarm at once, and of no swarm that lives', async () => {
    const { subject, released, captures } = releases();
    subject.onSwarm({ type: 'swarm.removed', swarmId: 'sw2' });
    expect(released, 'a removed swarm has no checks to wait for').toEqual(['sw2']);
    subject.onSwarm(ended('running'));
    subject.onSwarm(ended('paused'));
    subject.onSwarm({ type: 'swarm.agent_changed', swarmId: 'sw1', agent: 'worker', state: 'done' });
    subject.onChangeset('sw1');
    await settle();
    expect([released, captures.length], 'a running swarm, a paused swarm and the end of one agent release nothing').toEqual([['sw2'], 0]);
  });

  it('lets go once when a swarm that ended is removed, and a change after that releases nothing more', async () => {
    const { subject, released, captures, setChecking } = releases({ checking: true });
    subject.onSwarm(ended('done'));
    subject.onSwarm({ type: 'swarm.removed', swarmId: 'sw1' });
    captures[0]!.done();
    setChecking(false);
    await settle();
    subject.onChangeset('sw1');
    expect(released, 'the removal released the jobs; the end of the captures finds the swarm forgotten').toEqual(['sw1']);
  });
});

describe('the release of a stopped swarm, in the order of the swarm manager', () => {
  const UI: SwarmCaller = { kind: 'ui' };
  let rig: ManagerRig | undefined;
  let repoDir: string | undefined;
  afterEach(async () => {
    try {
      await rig?.close();
    } finally {
      removeTrees(repoDir);
      rig = undefined;
      repoDir = undefined;
    }
  });
  const until = async (done: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 5_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  /** The order of the module: the capture of an ended agent is registered, then the release is told. */
  async function harness(options: { readonly runtime?: InMemoryAgentRuntime } = {}) {
    const repo = makeRepo();
    repoDir = repo.dir;
    const swarms = createRig(options.runtime === undefined ? {} : { overrides: { runtime: options.runtime } });
    rig = swarms;
    const log: string[] = [];
    const captures = new Map<string, { done: () => void; work: Promise<void>; open: boolean }>();
    let checking = false;
    const releases = new BaseReleases({
      captures: (swarmId) => Promise.allSettled([...captures].filter(([key]) => key.startsWith(`${swarmId}/`)).map(([, capture]) => capture.work)),
      working: (swarmId) => hasWorkingAgent(swarms.manager.status(swarmId, UI).agents),
      capturing: (swarmId) => [...captures].some(([key, capture]) => key.startsWith(`${swarmId}/`) && capture.open),
      held: () => false,
      checking: () => checking,
      release: () => void log.push('release'),
    });
    swarms.manager.subscribe((event) => {
      if (event.type === 'swarm.changed') log.push(`swarm ${event.state}`);
      if (event.type === 'swarm.agent_changed' && ENDED_RUN_STATES.includes(event.state)) {
        log.push(`agent ${event.state}`);
        const capture = { done: () => undefined, work: Promise.resolve(), open: true };
        capture.work = new Promise<void>((resolve) => {
          capture.done = () => {
            capture.open = false;
            resolve();
          };
        });
        captures.set(`${event.swarmId}/${event.agent}`, capture);
      }
      releases.onSwarm(event);
    });
    const started = await swarms.manager.start({ definition: { version: 1, goal: 'g', repository: { path: repo.dir, base: 'main' }, budget: { usdTotal: 5, usdPerAgent: 1 }, agents: [{ name: 'one', prompt: '/sleep 5000\n/text done' }] } }, UI);
    await until(() => swarms.manager.status(started.swarmId, UI).agents[0]?.state === 'running', 'the agent to run');
    return {
      swarms,
      swarmId: started.swarmId,
      log,
      releases,
      capture: () => captures.get(`${started.swarmId}/one`),
      setChecking: (value: boolean) => (checking = value),
    };
  }

  it('lets go only after the agent that the stop ends has ended and its capture has been checked', async () => {
    const { swarms, swarmId, log, releases, capture, setChecking } = await harness();
    await swarms.manager.stop(swarmId, {}, UI);
    await until(() => capture() !== undefined, 'the capture of the stopped agent');
    expect(log, 'the stop ends the swarm before the agent, and nothing is released yet').toEqual(['swarm running', 'swarm stopped', 'agent stopped']);
    setChecking(true);
    capture()!.done();
    await new Promise((resolve) => setImmediate(resolve));
    expect(log, 'the capture stored a changeset that waits for its check').toEqual(['swarm running', 'swarm stopped', 'agent stopped']);
    setChecking(false);
    releases.onChangeset(swarmId);
    expect(log.at(-1), 'the check is over').toBe('release');
  });

  it('lets go only after the capture of an interrupted agent that the stop ended', async () => {
    const { swarms, swarmId, log, releases, capture, setChecking } = await harness();
    await swarms.manager.interrupt(swarmId, {}, UI);
    await until(() => swarms.manager.status(swarmId, UI).agents[0]?.state === 'interrupted', 'the agent to be interrupted');
    await swarms.manager.stop(swarmId, {}, UI);
    await until(() => capture() !== undefined, 'the capture of the stopped agent');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(log, 'the swarm stopped and its agent ended, and the capture is not stored yet').toEqual(['swarm running', 'swarm paused', 'swarm stopped', 'agent stopped']);
    setChecking(true);
    capture()!.done();
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.at(-1), 'the capture stored a changeset that waits for its check').toBe('agent stopped');
    setChecking(false);
    releases.onChangeset(swarmId);
    expect(log.at(-1), 'the check is over').toBe('release');
  });

  it('lets go only after the capture of an interrupted agent whose live process the stop reached, which ends it later', async () => {
    const slowStop = new SlowStopRuntime();
    try {
      const { swarms, swarmId, log, releases, capture, setChecking } = await harness({ runtime: slowStop });
      await swarms.manager.interrupt(swarmId, {}, UI);
      await until(() => swarms.manager.status(swarmId, UI).agents[0]?.state === 'interrupted', 'the agent to be interrupted');
      await swarms.manager.stop(swarmId, {}, UI);
      await until(() => capture() !== undefined, 'the capture of the stopped agent');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(log, 'the swarm stopped first and the process of its agent ended later; nothing is released').toEqual(['swarm running', 'swarm paused', 'swarm stopped', 'agent stopped']);
      setChecking(true);
      capture()!.done();
      await new Promise((resolve) => setImmediate(resolve));
      setChecking(false);
      releases.onChangeset(swarmId);
      expect(log.at(-1), 'the check is over').toBe('release');
    } finally {
      await slowStop.dispose();
    }
  });
});

/** A runtime whose stop reaches the process after a delay, as the stop of a live process does. */
class SlowStopRuntime extends InMemoryAgentRuntime {
  override async stop(sessionId: SessionId): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 30));
    await super.stop(sessionId);
  }
}
