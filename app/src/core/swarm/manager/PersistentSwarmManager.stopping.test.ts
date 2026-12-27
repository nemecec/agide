import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAgentRuntime } from '../runtime/InMemoryAgentRuntime';
import { RuntimeError, type AgentLaunchSpec } from '../runtime/types';
import type { SwarmCaller } from '../types';
import { scratchSwarm } from './swarmManagerContract';
import { createRig, type ManagerRig } from './testRig';

const UI: SwarmCaller = { kind: 'ui' };

let rig: ManagerRig;
afterEach(async () => {
  await rig?.close();
  vi.restoreAllMocks();
});

/** A runtime whose launch waits until the test opens the gate, as a slow provider start does. */
class GatedRuntime extends InMemoryAgentRuntime {
  open: () => void = () => undefined;
  /** Resolves when a launch waits at the gate. */
  reached: () => void = () => undefined;
  readonly waiting = new Promise<void>((resolve) => (this.reached = resolve));
  private readonly gate = new Promise<void>((resolve) => (this.open = resolve));

  override async launch(spec: AgentLaunchSpec): Promise<void> {
    this.reached();
    await this.gate;
    await super.launch(spec);
  }
}

/** A runtime whose held start is cancelled by the test, as the session service cancels a start when the app quits. */
class CancelledStartRuntime extends InMemoryAgentRuntime {
  hold = true;
  /** The held start has a process that has written nothing yet; ending it fails the start. */
  silentProcess = false;
  cancel: () => void = () => undefined;
  reached: () => void = () => undefined;
  readonly waiting = new Promise<void>((resolve) => (this.reached = resolve));
  private readonly cancelled = new Promise<never>((_, reject) => (this.cancel = () => reject(new RuntimeError('spawn', 'session was closed'))));

  private async unlessHeld(spec: AgentLaunchSpec, go: () => Promise<void>): Promise<void> {
    if (!this.hold) return go();
    this.held = spec.sessionId;
    this.reached();
    await this.cancelled;
  }

  private held: string | undefined;
  private readonly silent = (sessionId: string): boolean => this.silentProcess && this.held === sessionId;

  override launch(spec: AgentLaunchSpec): Promise<void> {
    return this.unlessHeld(spec, () => super.launch(spec));
  }

  override resume(spec: AgentLaunchSpec): Promise<void> {
    return this.unlessHeld(spec, () => super.resume(spec));
  }

  override isLive(sessionId: string): boolean {
    return this.silent(sessionId) || super.isLive(sessionId);
  }

  override async interrupt(sessionId: string): Promise<void> {
    if (!this.silent(sessionId)) await super.interrupt(sessionId);
  }

  override async stop(sessionId: string): Promise<void> {
    if (!this.silent(sessionId)) return super.stop(sessionId);
    this.held = undefined;
    this.cancel();
  }
}

/** A runtime whose stop of one session takes a while, so the agent is still ending when the test acts. */
class SlowStopRuntime extends InMemoryAgentRuntime {
  release: () => void = () => undefined;
  private readonly slow = new Promise<void>((resolve) => (this.release = resolve));
  slowSession: string | undefined;

  override async stop(sessionId: string): Promise<void> {
    if (sessionId === this.slowSession) await this.slow;
    await super.stop(sessionId);
  }
}

const stateOf = (name: string, swarmId: string) => {
  const agent = rig.manager.status(swarmId, UI).agents.find((entry) => entry.name === name)!;
  return [agent.state, agent.reason];
};

describe('a stop that a message overtakes', () => {
  it('ends the agent as stopped by the user and never retries it, and refuses the message', async () => {
    rig = createRig({ overrides: { retryDelayMs: 30_000 } });
    const swarm = await rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/sleep 5000' }]) }, UI);
    const stopping = rig.manager.stop(swarm.swarmId, { agent: 'a' }, UI);
    await expect(rig.manager.send(swarm.swarmId, { agent: 'a', message: 'go on' }, UI), 'a message to an agent that is being stopped').rejects.toMatchObject({ code: 'refused' });
    await stopping;
    expect(stateOf('a', swarm.swarmId), 'the stop held').toEqual(['stopped', 'user']);
  });

  it('keeps the budget ending of an agent when a message arrives while it is ending', async () => {
    rig = createRig({ overrides: { retryDelayMs: 30_000 } });
    const script = `${Array.from({ length: 90 }, () => '/text step').join('\n')}\n/sleep 60000`;
    const swarm = await rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: script }], { budget: { usdTotal: 5, usdPerAgent: 0.05 } }) }, UI);
    const deadline = Date.now() + 4_000;
    while (stateOf('a', swarm.swarmId)[0] === 'running' && Date.now() < deadline) {
      await rig.manager.send(swarm.swarmId, { agent: 'a', message: 'more' }, UI).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(stateOf('a', swarm.swarmId), 'the agent ended at its budget and was not relabelled or retried').toEqual(['failed', 'agent-budget']);
  });
});

describe('a group resume while one agent is being stopped', () => {
  it('resumes the other agents and does not fail on the one that is ending', async () => {
    const runtime = new SlowStopRuntime();
    rig = createRig({ overrides: { runtime, retryDelayMs: 30_000 } });
    const swarm = await rig.manager.start(
      {
        definition: scratchSwarm([
          { name: 'a', prompt: '/sleep 5000' },
          { name: 'b', prompt: '/sleep 5000' },
        ]),
      },
      UI,
    );
    await rig.manager.interrupt(swarm.swarmId, {}, UI);
    const states = () => rig.manager.status(swarm.swarmId, UI).agents.map((agent) => agent.state);
    expect(states(), 'both agents are interrupted by the pause').toEqual(['interrupted', 'interrupted']);
    runtime.slowSession = rig.manager.status(swarm.swarmId, UI).agents[0]!.sessionId;
    const stopping = rig.manager.stop(swarm.swarmId, { agent: 'a' }, UI);
    await expect(rig.manager.send(swarm.swarmId, {}, UI), 'the group resume passes the agent that is ending').resolves.toBeUndefined();
    runtime.release();
    await stopping;
    expect(stateOf('a', swarm.swarmId), 'the stop held').toEqual(['stopped', 'user']);
    expect(stateOf('b', swarm.swarmId)[0], 'the other agent was resumed').not.toBe('interrupted');
  });
});

describe('a stop during the start of a process', () => {
  it('ends the process that starts afterwards and keeps the agent stopped', async () => {
    const runtime = new GatedRuntime();
    rig = createRig({ overrides: { runtime } });
    const starting = rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/sleep 5000' }]) }, UI);
    await runtime.waiting;
    const swarmId = rig.manager.list({}, UI)[0]!.id;
    const stopping = rig.manager.stop(swarmId, { agent: 'a' }, UI);
    runtime.open();
    await Promise.all([starting, stopping]);
    const sessionId = rig.manager.status(swarmId, UI).agents[0]!.sessionId!;
    expect(runtime.isLive(sessionId), 'no process is left').toBe(false);
    expect(stateOf('a', swarmId), 'the agent stays stopped, not failed by the exit of the late process').toEqual(['stopped', 'user']);
    await runtime.dispose();
  });

  it('leaves the agent interrupted and the process ended when the app closes during the start', async () => {
    const runtime = new GatedRuntime();
    rig = createRig({ overrides: { runtime } });
    const starting = rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/sleep 5000' }]) }, UI);
    await runtime.waiting;
    const swarmId = rig.manager.list({}, UI)[0]!.id;
    await rig.manager.shutdown();
    runtime.open();
    await starting;
    const sessionId = rig.manager.status(swarmId, UI).agents[0]!.sessionId!;
    expect(runtime.isLive(sessionId), 'no process is left').toBe(false);
    expect(stateOf('a', swarmId)[0], 'the agent can be resumed later').toBe('interrupted');
    await runtime.dispose();
  });
});

describe('a quit that cancels the start of an agent', () => {
  const PAIR = [
    { name: 'a', prompt: 'one' },
    { name: 'b', prompt: 'two', dependsOn: ['a'] },
  ];
  const agentsOf = (manager: ManagerRig['manager'], swarmId: string) =>
    manager.status(swarmId, UI).agents.map((agent) => [agent.name, agent.state, agent.reason, agent.interruptedBy, agent.sessionId === undefined ? 'no session' : 'session']);
  const NEW = (name: string) => [name, 'queued', undefined, undefined, 'no session'];

  /** Closes the app while the start of `a` is held, cancels the start, and gives the swarm as the next app start shows it. */
  const quit = async (runtime: CancelledStartRuntime, starting: Promise<unknown>) => {
    await runtime.waiting;
    const swarmId = rig.manager.list({}, UI)[0]!.id;
    await rig.manager.shutdown();
    runtime.cancel();
    await starting;
    expect(rig.inbox.list({}).filter((item) => item.kind === 'failure'), 'no failure is reported').toEqual([]);
    const next = rig.restart();
    expect(agentsOf(next, swarmId), 'the stored agents are those the quit left').toEqual(agentsOf(rig.manager, swarmId));
    return { next, swarmId, status: next.status(swarmId, UI) };
  };

  for (const failurePolicy of ['stop-dependents', 'stop-swarm', 'continue'] as const) {
    it(`leaves a new agent and the one that depends on it queued without a session under ${failurePolicy}, and both run after a resume`, async () => {
      const runtime = new CancelledStartRuntime();
      rig = createRig({ overrides: { runtime } });
      const { next, swarmId, status } = await quit(runtime, rig.manager.start({ definition: scratchSwarm(PAIR, { failurePolicy }) }, UI));
      expect(status.state, 'the swarm waits for its resume').toBe('paused');
      expect(agentsOf(next, swarmId), 'both agents wait for their first start').toEqual([NEW('a'), NEW('b')]);
      expect(rig.manager.status(swarmId, UI).agents[0]!.spend.reservedUsd, 'the reservation is released').toBe(0);
      runtime.hold = false;
      await next.send(swarmId, {}, UI);
      await vi.waitFor(() => expect(next.status(swarmId, UI).state, 'the resumed swarm ends').toBe('done'));
      expect(runtime.launches.map((spec) => spec.firstMessage.split('\n')[0]), 'each agent starts with its own prompt').toEqual(['one', 'two']);
    });
  }

  it('leaves an agent that ran before interrupted by the quit, with its session', async () => {
    const runtime = new CancelledStartRuntime();
    runtime.hold = false;
    rig = createRig({ overrides: { runtime } });
    const swarm = await rig.manager.start({ definition: scratchSwarm(PAIR, { failurePolicy: 'stop-swarm' }) }, UI);
    await vi.waitFor(() => expect(rig.manager.status(swarm.swarmId, UI).state, 'the first run ends').toBe('done'));
    const session = rig.manager.status(swarm.swarmId, UI).agents[0]!.sessionId;
    runtime.hold = true;
    const { status } = await quit(runtime, rig.manager.send(swarm.swarmId, { agent: 'a', message: 'more' }, UI));
    expect(status.state, 'the swarm waits for its resume').toBe('paused');
    expect(status.agents[0], 'the agent resumes its session later').toMatchObject({ state: 'interrupted', interruptedBy: 'quit', sessionId: session });
    expect(status.agents[1]!.state, 'the finished agent stays finished').toBe('done');
  });

  it('keeps waiting text exactly once when quit cancels a resumed start', async () => {
    const runtime = new CancelledStartRuntime();
    runtime.hold = false;
    rig = createRig({ overrides: { runtime } });
    const swarm = await rig.manager.start({ definition: scratchSwarm([PAIR[0]!]) }, UI);
    await vi.waitFor(() => expect(rig.manager.status(swarm.swarmId, UI).state).toBe('done'));
    runtime.hold = true;
    const starting = rig.manager.send(swarm.swarmId, { agent: 'a', message: 'waiting text' }, UI);
    const { next, swarmId } = await quit(runtime, starting);
    runtime.hold = false;
    await next.send(swarmId, {}, UI);
    await vi.waitFor(() => expect(next.status(swarmId, UI).state).toBe('done'));
    expect(runtime.launches.at(-1)?.firstMessage, 'the resumed process receives the waiting text once').toContain('waiting text');
    expect(runtime.launches.at(-1)?.firstMessage.split('waiting text'), 'no duplicate in the message').toHaveLength(2);
    expect(next.status(swarmId, UI).agents[0]!.spend.reservedUsd, 'the ledger is released').toBe(0);
  });

  it('leaves a new agent queued without a session when its process had written nothing', async () => {
    const runtime = new CancelledStartRuntime();
    runtime.silentProcess = true;
    rig = createRig({ overrides: { runtime } });
    const { next, swarmId, status } = await quit(runtime, rig.manager.start({ definition: scratchSwarm([PAIR[0]!]) }, UI));
    expect(status.state, 'the swarm waits for its resume').toBe('paused');
    expect(agentsOf(next, swarmId), 'the agent waits for its first start').toEqual([NEW('a')]);
  });

  for (const ran of [false, true]) {
    it(`leaves ${ran ? 'an agent that ran before interrupted' : 'a new agent queued'} when the app closes before the runtime is asked`, async () => {
      const runtime = new CancelledStartRuntime();
      runtime.hold = false;
      rig = createRig({ overrides: { runtime } });
      const definition = scratchSwarm([PAIR[0]!]);
      const swarm = ran ? await rig.manager.start({ definition }, UI) : undefined;
      if (swarm !== undefined) await vi.waitFor(() => expect(rig.manager.status(swarm.swarmId, UI).state, 'the first run ends').toBe('done'));
      const launches = runtime.launches.length;
      let closing: Promise<void> | undefined;
      // The state change comes before the workspace of the agent is prepared.
      rig.manager.subscribe((event) => {
        if (event.type === 'swarm.agent_changed' && event.state === 'running') closing ??= rig.manager.shutdown();
      });
      await (swarm === undefined ? rig.manager.start({ definition }, UI) : rig.manager.send(swarm.swarmId, { agent: 'a', message: 'more' }, UI));
      await closing;
      expect(runtime.launches, 'no process starts').toHaveLength(launches);
      const agent = rig.restart().status(rig.manager.list({}, UI)[0]!.id, UI).agents[0]!;
      expect([agent.state, agent.interruptedBy, agent.sessionId !== undefined], 'the stored agent').toEqual(ran ? ['interrupted', 'quit', true] : ['queued', undefined, false]);
    });
  }

  it('keeps an agent stopped that the user stopped before the quit cancelled its start', async () => {
    const runtime = new CancelledStartRuntime();
    rig = createRig({ overrides: { runtime } });
    const starting = rig.manager.start({ definition: scratchSwarm(PAIR, { failurePolicy: 'continue' }) }, UI);
    await runtime.waiting;
    const stopping = rig.manager.stop(rig.manager.list({}, UI)[0]!.id, { agent: 'a' }, UI);
    const { status } = await quit(runtime, Promise.all([starting, stopping]));
    expect([status.agents[0]!.state, status.agents[0]!.reason], 'the stop held').toEqual(['stopped', 'user']);
  });
});

describe('an agent that ends in a later swarm while the quit ends the first one', () => {
  /** Two running swarms. `quit` starts a shutdown that waits for the interrupt of the first swarm until the function that it returns is called. */
  const twoSwarms = async () => {
    rig = createRig();
    const { runtime, manager, root } = rig;
    const first = await manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/sleep 60000' }]) }, UI);
    const { swarmId } = await manager.start({ definition: scratchSwarm([{ name: 'b', prompt: `/until ${join(root, 'go')}` }, { name: 'c', prompt: '/sleep 60000' }]) }, UI);
    const [held, session] = [first.swarmId, swarmId].map((id) => manager.status(id, UI).agents[0]!.sessionId!);
    const interrupt = runtime.interrupt.bind(runtime);
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    runtime.interrupt = async (sessionId) => {
      if (sessionId === held) await released;
      await interrupt(sessionId);
    };
    const quit = () => {
      const closing = manager.shutdown();
      return async () => {
        release();
        await closing;
      };
    };
    return { swarmId, session: session!, quit };
  };
  /** The agents that a group resume after the restart starts. */
  const resumed = async (swarmId: string) => {
    const next = rig.restart();
    const launches = rig.runtime.launches.length;
    await next.send(swarmId, {}, UI);
    return rig.runtime.launches.slice(launches).map((spec) => spec.title);
  };

  it('keeps the agent stopped that the user stopped before the quit', async () => {
    const { swarmId, session, quit } = await twoSwarms();
    rig.runtime.holdExits = true;
    const stopping = rig.manager.stop(swarmId, { agent: 'b' }, UI);
    await vi.waitFor(() => expect(rig.runtime.heldExits(), 'the stopped process is ending').toEqual([session]));
    const finish = quit();
    rig.runtime.holdExits = false;
    rig.runtime.finishExit(session);
    await stopping;
    await finish();
    expect(stateOf('b', swarmId), 'the stop held').toEqual(['stopped', 'user']);
    expect(await resumed(swarmId), 'the group resume starts the interrupted agent alone').toEqual(['c']);
  });

  it('keeps the agent done that finishes its task during the quit', async () => {
    const { swarmId, session, quit } = await twoSwarms();
    const finish = quit();
    writeFileSync(join(rig.root, 'go'), '');
    await vi.waitFor(() => expect(rig.runtime.isLive(session), 'the process has ended').toBe(false));
    await finish();
    expect(stateOf('b', swarmId), 'the finished work counts').toEqual(['done', undefined]);
    expect(await resumed(swarmId), 'the group resume starts the interrupted agent alone').toEqual(['c']);
  });
});

describe('an error that the retry has overcome', () => {
  it.each(['agent-budget', 'mode-mismatch'] as const)('does not explain a later end by the app: %s', async (reason) => {
    rig = createRig({ timers: 'manual', overrides: { retryDelayMs: 30_000 } });
    const { runtime } = rig;
    const { swarmId } = await rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/fail api_error' }], { budget: { usdTotal: 5, usdPerAgent: 0.05 } }) }, UI);
    await vi.waitFor(() => expect(stateOf('a', swarmId)[0], 'the agent waits for its retry').toBe('queued'));
    expect(rig.manager.reviewInputs(swarmId)?.agents.get('a')?.errors, 'the first process ended with an error').toBe(1);
    if (reason === 'mode-mismatch') runtime.reportMode = () => 'bypassPermissions';
    const resume = runtime.resume.bind(runtime);
    runtime.resume = (spec) => resume({ ...spec, firstMessage: `${'/text step\n'.repeat(90)}/sleep 60000` });
    rig.clock.advance(30_000);
    await vi.waitFor(() => expect(stateOf('a', swarmId), 'the app ends the second process').toEqual(['failed', reason]));
    expect(rig.inbox.list({ kinds: ['failure'] }).map((item) => [item.message, item.details]), 'the item has no text of the first process').toEqual([[`a failed: ${reason}`, undefined]]);
    expect(rig.manager.reviewInputs(swarmId)?.agents.get('a')?.errors, 'the review counts no error').toBe(0);
  });
});

describe('a warning whose cause comes back', () => {
  it('is listed once, however often the swarm ends', async () => {
    rig = createRig();
    const { workspaces } = rig;
    // A readonly agent without a repository on disk: its directory is a plain one and each collection finds a change.
    vi.spyOn(workspaces, 'resolveRepository').mockResolvedValue({ root: rig.root, commit: 'c'.repeat(40) });
    vi.spyOn(workspaces, 'trackedFiles').mockResolvedValue([]);
    vi.spyOn(workspaces, 'prepare').mockResolvedValue({ kind: 'readonly', cwd: rig.root, base: 'c'.repeat(40), inputsDir: rig.root, conflicts: [] });
    const collect = vi.spyOn(workspaces, 'collect').mockResolvedValue({ patch: '', patchFile: '', notCollected: [], commits: [], numstat: [{ path: 'a.txt', added: 1, removed: 0 }] } as unknown as Awaited<ReturnType<typeof workspaces.collect>>);
    vi.spyOn(workspaces, 'removeReadonly').mockRejectedValue(new Error('the directory is in use'));
    const definition = { ...scratchSwarm([{ name: 'look', prompt: 'one', workspace: 'readonly' }]), repository: { path: rig.root } };
    const { swarmId } = await rig.manager.start({ definition }, UI);
    for (const ends of [1, 2, 3]) {
      if (ends > 1) await rig.manager.send(swarmId, { agent: 'look', message: 'again' }, UI);
      await vi.waitFor(() => expect(collect, 'the work of the agent is collected at each end').toHaveBeenCalledTimes(ends));
      await vi.waitFor(() => expect(rig.manager.status(swarmId, UI).state, 'the swarm ends').toBe('done'));
    }
    const warnings = rig.manager.status(swarmId, UI).warnings.filter((warning) => warning.includes('changed files in a readonly workspace'));
    expect(warnings, 'the warnings about the change').toHaveLength(1);
    expect(rig.restart().status(swarmId, UI).warnings, 'the stored warnings are the shown ones').toEqual(rig.manager.status(swarmId, UI).warnings);
  });
});

describe('spawn depth', () => {
  it('puts the agents of a swarm the user starts at depth 1, so they cannot start swarms at the default limit', async () => {
    rig = createRig();
    const swarm = await rig.manager.start({ definition: scratchSwarm([{ name: 'o', prompt: '/sleep 5000', mayStartSwarms: true }]) }, UI);
    const agent = rig.manager.status(swarm.swarmId, UI).agents[0]!;
    const found = rig.manager.agentOf(agent.sessionId!)!;
    expect(found.depth, 'an agent of a user swarm sits one level below the user').toBe(1);
    await expect(
      rig.manager.start(
        { definition: scratchSwarm([{ name: 'x', prompt: 'x' }]) },
        { kind: 'session', sessionId: agent.sessionId!, folderId: 'p', depth: found.depth, permissionMode: 'auto', swarmAgent: { swarmId: swarm.swarmId, mayStartSwarms: true } },
      ),
      'a start from that agent at a limit of 1',
    ).rejects.toMatchObject({ code: 'limit_reached' });
  });
});

describe('an interrupt the runtime cannot complete', () => {
  it('fails the command and puts the agent back to running, since its turn goes on', async () => {
    rig = createRig();
    const interrupt = rig.runtime.interrupt.bind(rig.runtime);
    rig.runtime.interrupt = async () => {
      throw new RuntimeError('timeout', 'the turn did not end after the interrupt');
    };
    const swarm = await rig.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/sleep 5000' }]) }, UI);
    await expect(rig.manager.interrupt(swarm.swarmId, { agent: 'a' }, UI), 'the failure reaches the caller').rejects.toMatchObject({ code: 'timeout' });
    expect(stateOf('a', swarm.swarmId)[0], 'the agent is not shown as interrupted').toBe('running');
    rig.runtime.interrupt = interrupt;
  });
});
