import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_TEXT_PREFIX } from '../../session/agentText';
import type { SwarmDefinitionInput } from '../definition';
import { heldTurn } from '../fixtures/heldTurn';
import type { InMemoryAgentRuntime } from '../runtime/InMemoryAgentRuntime';
import { RuntimeError } from '../runtime/types';
import type { AgentRunState, SwarmCaller, SwarmManager, SwarmStatus } from '../types';

/**
 * What the suite gets per test. The runtime is the in-memory one, so agent prompts use the step language of
 * `runtime/fakeScript.ts`. `addFolder` registers a caller's folder in the folder scope the manager checks.
 */
export interface ManagerHarness {
  readonly manager: SwarmManager;
  readonly runtime: InMemoryAgentRuntime;
  addFolder(id: string, parentId?: string | null): void;
  setCap(cap: number): void;
  close(): Promise<void>;
}

const UI: SwarmCaller = { kind: 'ui' };

/** A definition of scratch agents (no repository needed). */
export function scratchSwarm(agents: SwarmDefinitionInput['agents'], extra: Partial<SwarmDefinitionInput> = {}): SwarmDefinitionInput {
  return { version: 1, goal: 'contract swarm', budget: { usdTotal: 2 }, ...extra, agents: agents.map((agent) => ({ workspace: 'scratch', ...agent })) };
}

/** Behaviour every `SwarmManager` shows (0037 sections 1, 3, 7 to 9). */
export function describeSwarmManagerContract(name: string, setup: () => Promise<ManagerHarness>, options: { readonly pending?: string } = {}): void {
  const suite = options.pending === undefined ? describe : describe.skip;
  suite(`${name} (SwarmManager contract)${options.pending === undefined ? '' : ` [pending ${options.pending}]`}`, () => {
    let h: ManagerHarness;
    beforeEach(async () => {
      h = await setup();
    });
    afterEach(async () => {
      await h.manager.shutdown();
      await h.close();
    });

    const until = async (swarmId: string, check: (status: SwarmStatus) => boolean, what: string): Promise<SwarmStatus> => {
      const deadline = Date.now() + 3_000;
      for (;;) {
        const status = h.manager.status(swarmId, UI);
        if (check(status)) return status;
        if (Date.now() > deadline)
          throw new Error(`timed out waiting for ${what}; states ${JSON.stringify(status.agents.map((agent) => [agent.name, agent.state, agent.reason]))}, swarm ${status.state}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    const stateOf = (status: SwarmStatus, agent: string): AgentRunState | undefined => status.agents.find((entry) => entry.name === agent)?.state;

    it('runs a one-agent swarm to done with the tier of its role and the swarm mode', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'solo', role: 'mechanical', prompt: '/text finished' }]) }, UI);
      const status = await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      expect(status.agents[0], 'agent').toMatchObject({ state: 'done', tier: 'small', model: 'haiku', effort: 'low', permissionMode: 'auto', turns: 1 });
      expect(h.runtime.isLive(status.agents[0]!.sessionId!), 'the process ended after a successful turn').toBe(false);
      const results = await h.manager.results(started.swarmId, {}, UI);
      expect(results.agents[0]?.text, 'result text').toBe('finished');
    });

    it('refuses an invalid definition with the field named', async () => {
      await expect(
        h.manager.start({ definition: { ...scratchSwarm([{ name: 'a', prompt: 'x' }]), permissionMode: 'bypassPermissions' } }, UI),
        'bypass is not in the schema',
      ).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringContaining('permissionMode') });
      await expect(
        h.manager.start(
          {
            definition: scratchSwarm([
              { name: 'a', prompt: 'x', dependsOn: ['b'] },
              { name: 'b', prompt: 'y', dependsOn: ['a'] },
            ]),
          },
          UI,
        ),
        'a cycle',
      ).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringContaining('cycle') });
      await expect(h.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: 'x', workspace: 'worktree' }]) }, UI), 'a worktree without repository').rejects.toMatchObject({
        code: 'invalid_input',
      });
    });

    it('starts a later stage only after the earlier stage is done', async () => {
      const held = heldTurn();
      const started = await h.manager.start(
        {
          definition: scratchSwarm([
            { name: 'impl', prompt: `${held.step}\n/text impl` },
            { name: 'review', role: 'reviewer', stage: 1, prompt: '/text ok' },
          ]),
        },
        UI,
      );
      const early = h.manager.status(started.swarmId, UI);
      expect(
        early.agents.map((agent) => [agent.name, agent.state, agent.queuedFor]),
        'review waits',
      ).toEqual([
        ['impl', 'running', undefined],
        ['review', 'queued', 'dependencies'],
      ]);
      held.release();
      await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      const launches = h.runtime.launches.map((spec) => spec.title);
      expect(launches, 'launch order').toEqual(['impl', 'review']);
    });

    it('queues agents at the cap and gives freed slots to the oldest swarm first', async () => {
      h.setCap(1);
      const held = heldTurn();
      const first = await h.manager.start(
        {
          definition: scratchSwarm([
            { name: 'a1', prompt: `${held.step}\n/text a1` },
            { name: 'a2', prompt: '/text a2' },
          ]),
        },
        UI,
      );
      // A later start time, so the order cannot come from a tie.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await h.manager.start({ definition: scratchSwarm([{ name: 'b1', prompt: '/text b1' }]) }, UI);
      expect(stateOf(h.manager.status(first.swarmId, UI), 'a2'), 'a2 waits for a slot').toBe('queued');
      expect(h.manager.status(first.swarmId, UI).agents[1]?.queuedFor, 'queued for the slot').toBe('slot');
      expect(stateOf(h.manager.status(second.swarmId, UI), 'b1'), 'the newer swarm waits too').toBe('queued');
      held.release();
      await until(second.swarmId, (s) => s.state === 'done', 'second swarm done');
      expect(
        h.runtime.launches.map((spec) => spec.title),
        'oldest swarm first',
      ).toEqual(['a1', 'a2', 'b1']);
    });

    it('fails the dependents of a failed agent under stop-dependents and lets independent agents finish', async () => {
      const started = await h.manager.start(
        {
          definition: scratchSwarm([
            { name: 'broken', prompt: '/fail api_error' },
            { name: 'free', prompt: '/text fine' },
            { name: 'after', dependsOn: ['broken'], prompt: '/text never' },
          ]),
        },
        UI,
      );
      const status = await until(started.swarmId, (s) => s.state === 'failed', 'swarm failed');
      expect(
        status.agents.map((agent) => [agent.name, agent.state, agent.reason]),
        'states',
      ).toEqual([
        ['broken', 'failed', 'error-result'],
        ['free', 'done', undefined],
        ['after', 'failed', 'dependency'],
      ]);
      expect(status.agents[2]?.sessionId, 'a dependency failure never launches').toBeUndefined();
    });

    it('stops every agent under stop-swarm when one fails', async () => {
      const started = await h.manager.start(
        {
          definition: scratchSwarm(
            [
              { name: 'broken', prompt: '/fail api_error' },
              { name: 'slow', prompt: '/sleep 5000' },
            ],
            { failurePolicy: 'stop-swarm' },
          ),
        },
        UI,
      );
      const status = await until(started.swarmId, (s) => s.state === 'stopped' && s.agents.every((agent) => agent.state !== 'running'), 'swarm stopped');
      expect(status.stopReason, 'stopped by the policy').toBe('policy');
      expect(status.agents[1], 'the running agent').toMatchObject({ state: 'stopped', reason: 'policy' });
    });

    it('shows an open approval, holds the agent waiting and runs the call after an allow', async () => {
      const denials: number[] = [];
      h.runtime.subscribe((event) => {
        if (event.type === 'result') denials.push(event.result.permissionDenials.length);
      });
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'writer', prompt: '/tool Write {"file_path":"a.txt","content":"x"}\n/text wrote' }]) }, UI);
      const waiting = await until(started.swarmId, (s) => stateOf(s, 'writer') === 'waiting', 'agent waiting');
      const approval = waiting.agents[0]!.openApprovals[0]!;
      expect(approval.request, 'the raw request').toMatchObject({ tool_name: 'Write', input: { file_path: 'a.txt' } });
      h.manager.answerApproval(started.swarmId, 'writer', approval.requestId, 'allow');
      const done = await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      expect(done.agents[0]?.openApprovals, 'no open approval').toEqual([]);
      expect(denials, 'the call was allowed, not denied').toEqual([0]);
    });

    it('denies a call when the user denies it', async () => {
      const denials: number[] = [];
      h.runtime.subscribe((event) => {
        if (event.type === 'result') denials.push(event.result.permissionDenials.length);
      });
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'writer', prompt: '/tool Bash {"command":"rm -rf build"}\n/text gave up' }]) }, UI);
      const waiting = await until(started.swarmId, (s) => stateOf(s, 'writer') === 'waiting', 'agent waiting');
      h.manager.answerApproval(started.swarmId, 'writer', waiting.agents[0]!.openApprovals[0]!.requestId, 'deny');
      await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      expect(denials, 'one denied call in the result').toEqual([1]);
    });

    it('supersedes an open approval when the agent is interrupted, and refuses a late answer', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'writer', prompt: '/tool Write {"file_path":"a.txt","content":"x"}' }]) }, UI);
      const waiting = await until(started.swarmId, (s) => stateOf(s, 'writer') === 'waiting', 'agent waiting');
      const { requestId } = waiting.agents[0]!.openApprovals[0]!;
      await h.manager.interrupt(started.swarmId, { agent: 'writer' }, UI);
      const interrupted = await until(started.swarmId, (s) => s.agents[0]!.openApprovals.length === 0, 'approval superseded');
      expect(interrupted.agents[0], 'interrupted by the user').toMatchObject({ state: 'interrupted', interruptedBy: 'user' });
      expect(() => h.manager.answerApproval(started.swarmId, 'writer', requestId, 'allow'), 'a late answer').toThrow(expect.objectContaining({ code: 'not_found' }));
    });

    it('pauses a swarm with an interrupt and continues it with a message to the group', async () => {
      const started = await h.manager.start(
        {
          definition: scratchSwarm([
            { name: 'long', prompt: '/sleep 5000' },
            { name: 'next', stage: 1, prompt: '/text next' },
          ]),
        },
        UI,
      );
      await until(started.swarmId, (s) => stateOf(s, 'long') === 'running', 'running');
      await h.manager.interrupt(started.swarmId, {}, UI);
      const paused = h.manager.status(started.swarmId, UI);
      expect(paused.state, 'paused').toBe('paused');
      expect(paused.agents[0], 'interrupted by the pause').toMatchObject({ state: 'interrupted', interruptedBy: 'pause' });
      await h.manager.send(started.swarmId, { message: '/text resumed' }, UI);
      const done = await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      expect(
        done.agents.map((agent) => agent.state),
        'both done',
      ).toEqual(['done', 'done']);
    });

    it('steers one agent with now, interrupting its turn', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'one', prompt: '/sleep 5000' }]) }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'one') === 'running', 'running');
      await h.manager.send(started.swarmId, { agent: 'one', message: '/text steered', now: true }, UI);
      await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      expect((await h.manager.results(started.swarmId, { agent: 'one' }, UI)).agents[0]?.text, 'the steered turn ended it').toBe('steered');
    });

    it('resumes a finished agent when it gets a message', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'one', prompt: '/text first' }]) }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'one') === 'done', 'done');
      await h.manager.send(started.swarmId, { agent: 'one', message: '/text again' }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'one') === 'done' && h.runtime.launches.length === 2, 'done again');
      const sessionIds = new Set(h.runtime.launches.map((spec) => spec.sessionId));
      expect(sessionIds.size, 'the same session is resumed').toBe(1);
      expect(h.runtime.launches[1]?.firstMessage, 'with the message').toContain('/text again');
    });

    it('starts every text of an agent caller to an agent with the agent prefix, names the sender after it and leaves the text of the user as it is', async () => {
      h.addFolder('p');
      const owner: SwarmCaller = { kind: 'session', sessionId: 'owner', folderId: 'p', depth: 0, permissionMode: 'auto' };
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'live', prompt: '/sleep 5000' }, { name: 'done', prompt: '/text first' }]) }, owner);
      await until(started.swarmId, (s) => stateOf(s, 'live') === 'running' && stateOf(s, 'done') === 'done', 'one running, one done');
      const sent: string[] = [];
      const send = h.runtime.send.bind(h.runtime);
      h.runtime.send = (sessionId, text, options) => {
        sent.push(text);
        send(sessionId, text, options);
      };
      await h.manager.send(started.swarmId, { agent: 'live', message: 'from the agent' }, owner);
      await h.manager.send(started.swarmId, { agent: 'live', message: 'from the user' }, UI);
      expect(sent, 'the agent text after the prefix and the sender, the user text as it is').toEqual([`${AGENT_TEXT_PREFIX}owner:\nfrom the agent`, 'from the user']);
      await h.manager.send(started.swarmId, { agent: 'done', message: '/text again' }, owner);
      await until(started.swarmId, (s) => h.runtime.launches.length === 3, 'the finished agent resumed');
      expect(h.runtime.launches[2]?.firstMessage, 'the first message of a resume starts with the prefix too').toBe(`${AGENT_TEXT_PREFIX}owner:\n/text again`);
    });

    it('starts the default text that an agent caller sends to continue a paused swarm with the agent prefix too', async () => {
      h.addFolder('p');
      const owner: SwarmCaller = { kind: 'session', sessionId: 'owner', folderId: 'p', depth: 0, permissionMode: 'auto' };
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'long', prompt: '/sleep 5000' }]) }, owner);
      await until(started.swarmId, (s) => stateOf(s, 'long') === 'running', 'running');
      await h.manager.interrupt(started.swarmId, {}, owner);
      const sent: string[] = [];
      const send = h.runtime.send.bind(h.runtime);
      h.runtime.send = (sessionId, text, options) => {
        sent.push(text);
        send(sessionId, text, options);
      };
      await h.manager.send(started.swarmId, {}, owner);
      await until(started.swarmId, (s) => stateOf(s, 'long') === 'done', 'the continued turn done');
      const texts = [...sent, ...h.runtime.launches.slice(1).map((spec) => spec.firstMessage)];
      expect(texts, 'the default text of the group resume reaches the agent behind the prefix, whether the process lives on or the agent is resumed').toEqual([`${AGENT_TEXT_PREFIX}owner:\nContinue where you stopped.`]);
    });

    it('tells a fresh agent that the task sessions it starts report to it, and leaves the message of a continued agent as it is', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'one', prompt: '/text first' }]) }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'one') === 'done', 'done');
      const line = 'Task sessions that you start with task_start report their progress to you as messages. Read them with message_read and answer with replyTo.';
      expect(h.runtime.launches[0]?.firstMessage, 'the fresh launch: the prompt, then the line').toBe(`/text first\n\n${line}`);
      await h.manager.send(started.swarmId, { agent: 'one', message: '/text again' }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'one') === 'done' && h.runtime.launches.length === 2, 'done again');
      expect(h.runtime.launches[1]?.firstMessage, 'the continued agent gets the message alone').toBe('/text again');
    });

    it('ends the first message of a fresh agent with a dependency with the line, after what the manager adds for the dependency', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/text a' }, { name: 'b', dependsOn: ['a'], prompt: '/text b' }]) }, UI);
      await until(started.swarmId, (s) => s.state === 'done', 'swarm done');
      const line = 'Task sessions that you start with task_start report their progress to you as messages. Read them with message_read and answer with replyTo.';
      const message = h.runtime.launches.find((spec) => spec.title === 'b')?.firstMessage ?? '';
      expect(message.startsWith('/text b'), 'the prompt first').toBe(true);
      expect(message.endsWith(`\n\n${line}`), 'the line last').toBe(true);
    });

    it('stops one agent and the whole swarm', async () => {
      const started = await h.manager.start(
        {
          definition: scratchSwarm(
            [
              { name: 'a', prompt: '/sleep 5000' },
              { name: 'b', prompt: '/sleep 5000' },
              { name: 'c', stage: 1, prompt: '/text c' },
            ],
            { failurePolicy: 'continue' },
          ),
        },
        UI,
      );
      await until(started.swarmId, (s) => stateOf(s, 'b') === 'running', 'running');
      await h.manager.stop(started.swarmId, { agent: 'a' }, UI);
      expect(h.manager.status(started.swarmId, UI).agents[0], 'a').toMatchObject({ state: 'stopped', reason: 'user' });
      await h.manager.stop(started.swarmId, {}, UI);
      const status = await until(started.swarmId, (s) => s.agents.every((agent) => agent.state === 'stopped'), 'all stopped');
      expect(status.state, 'swarm stopped').toBe('stopped');
      expect(status.agents[2]?.sessionId, 'the queued agent never launched').toBeUndefined();
    });

    it('scopes sessions: a session sees swarms in its folder and steers only swarms it started', async () => {
      h.addFolder('project-a');
      h.addFolder('project-b');
      const session = (sessionId: string, folderId: string): SwarmCaller => ({ kind: 'session', sessionId, folderId, depth: 0, permissionMode: 'auto' });
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'w', prompt: '/sleep 5000' }]) }, session('s-a', 'project-a'));
      expect(h.manager.list({}, session('s-b', 'project-b')), 'another folder sees nothing').toEqual([]);
      expect(() => h.manager.status(started.swarmId, session('s-b', 'project-b')), 'status from another folder').toThrow(expect.objectContaining({ code: 'not_found' }));
      expect(
        h.manager.list({}, session('s-a2', 'project-a')).map((s) => s.id),
        'same folder sees it',
      ).toEqual([started.swarmId]);
      await expect(h.manager.stop(started.swarmId, {}, session('s-a2', 'project-a')), 'another session may not stop it').rejects.toMatchObject({ code: 'out_of_scope' });
      await expect(
        h.manager.start({ definition: scratchSwarm([{ name: 'w', prompt: 'x' }]), parentFolderId: 'project-b' }, session('s-a', 'project-a')),
        'a parent outside the scope',
      ).rejects.toMatchObject({ code: 'out_of_scope' });
    });

    it('refuses starts beyond the spawn depth, from agents without mayStartSwarms, and bypass from a session', async () => {
      h.addFolder('p');
      const definition = scratchSwarm([{ name: 'w', prompt: 'x' }]);
      await expect(
        h.manager.start({ definition }, { kind: 'session', sessionId: 's', folderId: 'p', depth: 1, permissionMode: 'auto' }),
        'depth 1 at the default limit',
      ).rejects.toMatchObject({ code: 'limit_reached' });
      await expect(
        h.manager.start({ definition }, { kind: 'session', sessionId: 's', folderId: 'p', depth: 0, permissionMode: 'auto', swarmAgent: { swarmId: 'x', mayStartSwarms: false } }),
        'a swarm agent without mayStartSwarms',
      ).rejects.toMatchObject({ code: 'refused' });
      await expect(
        h.manager.start({ definition, bypass: true }, { kind: 'session', sessionId: 's', folderId: 'p', depth: 0, permissionMode: 'auto' }),
        'bypass from a session',
      ).rejects.toMatchObject({ code: 'refused' });
    });

    it('limits the swarms one session keeps running or paused', async () => {
      h.addFolder('p');
      const caller: SwarmCaller = { kind: 'session', sessionId: 's', folderId: 'p', depth: 0, permissionMode: 'auto' };
      const long = scratchSwarm([{ name: 'w', prompt: '/sleep 5000' }]);
      await h.manager.start({ definition: long }, caller);
      await h.manager.start({ definition: long }, caller);
      await expect(h.manager.start({ definition: long }, caller), 'a third active swarm at the default of two').rejects.toMatchObject({ code: 'limit_reached' });
      expect(await h.manager.start({ definition: long }, { ...caller, sessionId: 's2' }), 'another session is not limited by it').toMatchObject({ swarmId: expect.any(String) });
    });

    it('lets a swarm agent see its own swarm and swarms it started, and steer only the latter', async () => {
      h.addFolder('p');
      const own = await h.manager.start({ definition: scratchSwarm([{ name: 'w', prompt: '/sleep 5000' }]), parentFolderId: 'p' }, UI);
      const other = await h.manager.start({ definition: scratchSwarm([{ name: 'x', prompt: '/sleep 5000' }]), parentFolderId: 'p' }, UI);
      const agentSession = h.manager.status(own.swarmId, UI).agents[0]!.sessionId!;
      const agent: SwarmCaller = {
        kind: 'session',
        sessionId: agentSession,
        folderId: own.folderId,
        depth: 1,
        permissionMode: 'auto',
        swarmAgent: { swarmId: own.swarmId, mayStartSwarms: false },
      };
      expect(
        h.manager.list({}, agent).map((s) => s.id),
        'only its own swarm',
      ).toEqual([own.swarmId]);
      expect(() => h.manager.status(other.swarmId, agent), 'a sibling swarm in the same folder').toThrow(expect.objectContaining({ code: 'not_found' }));
      await expect(h.manager.stop(own.swarmId, {}, agent), 'its own swarm').rejects.toMatchObject({ code: 'out_of_scope' });
      await expect(h.manager.send(own.swarmId, { agent: 'w', message: 'hi' }, agent), 'a sibling agent').rejects.toMatchObject({ code: 'out_of_scope' });
    });

    it('ends an agent whose CLI reports a looser or unknown mode with mode-mismatch and keeps a stricter one with a warning', async () => {
      const reported: Record<string, string> = { loose: 'bypassPermissions', unknown: 'some-new-mode', strict: 'default' };
      h.runtime.reportMode = (spec) => reported[spec.title] ?? spec.permissionMode;
      const started = await h.manager.start(
        {
          definition: scratchSwarm([
            { name: 'loose', prompt: '/sleep 5000' },
            { name: 'unknown', prompt: '/sleep 5000' },
            { name: 'strict', prompt: '/text fine' },
          ]),
        },
        UI,
      );
      const status = await until(started.swarmId, (s) => s.state === 'failed', 'swarm failed');
      expect(
        status.agents.map((agent) => [agent.name, agent.state, agent.reason]),
        'states',
      ).toEqual([
        ['loose', 'failed', 'mode-mismatch'],
        ['unknown', 'failed', 'mode-mismatch'],
        ['strict', 'done', undefined],
      ]);
      expect(status.warnings.join(' '), 'the stricter mode is reported').toContain('strict');
    });

    it('runs agents in the strictest of the agent, swarm and caller modes and caps tiers at maxTier', async () => {
      h.addFolder('p');
      const started = await h.manager.start(
        { definition: scratchSwarm([{ name: 'w', tier: 'strong', permissionMode: 'acceptEdits', prompt: '/sleep 5000' }], { maxTier: 'mid' }) },
        { kind: 'session', sessionId: 's', folderId: 'p', depth: 0, permissionMode: 'default' },
      );
      expect(started.warnings.join(' '), 'the cap is reported').toContain('w');
      const agent = h.manager.status(started.swarmId, UI).agents[0]!;
      expect(agent, 'agent').toMatchObject({ permissionMode: 'default', tier: 'mid', model: 'sonnet' });
      expect(h.runtime.launches[0], 'launch').toMatchObject({ permissionMode: 'default', model: 'sonnet' });
    });

    it('passes on an error of the runtime other than a closed input, and leaves the agent running', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: '/sleep 5000' }]) }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'a') === 'running', 'running');
      h.runtime.send = () => {
        throw new RuntimeError('timeout', 'the runtime failed');
      };
      await expect(h.manager.send(started.swarmId, { agent: 'a', message: 'hello' }, UI), 'the error of the runtime reaches the caller').rejects.toMatchObject({ code: 'timeout' });
      expect(stateOf(h.manager.status(started.swarmId, UI), 'a'), 'the agent stays running').toBe('running');
    });

    describe('a message that meets the end of an agent', () => {
      const MESSAGE = '/text answer to the user';
      const SECOND_MESSAGE = '/text a second answer';
      const TOOL = '/tool Bash {"command":"true"}';
      /** The first turn waits for an approval, so the test decides when the turn ends. Afterwards the process closes its input by itself or because the manager ends it. */
      const PROMPTS = { 'the manager ends the process after the turn': `${TOOL}\n/text first`, 'the process ends by itself': `${TOOL}\n/exit 0` } as const;
      type Closer = keyof typeof PROMPTS;
      type Step = 'turn ends' | 'message' | 'exit';
      const ORDERS: readonly { readonly closer: Closer; readonly steps: readonly Step[] }[] = [
        { closer: 'the manager ends the process after the turn', steps: ['message', 'turn ends', 'exit'] },
        { closer: 'the manager ends the process after the turn', steps: ['turn ends', 'message', 'exit'] },
        { closer: 'the manager ends the process after the turn', steps: ['turn ends', 'exit', 'message'] },
        { closer: 'the process ends by itself', steps: ['turn ends', 'message', 'exit'] },
        { closer: 'the process ends by itself', steps: ['turn ends', 'exit', 'message'] },
      ];

      /** Holds the exits of the runtime for one test and releases them at its end, so the shutdown of the manager does not wait for them. */
      const withHeldExits = async (body: () => Promise<void>): Promise<void> => {
        h.runtime.holdExits = true;
        try {
          await body();
        } finally {
          h.runtime.holdExits = false;
          for (const id of h.runtime.heldExits()) h.runtime.finishExit(id);
        }
      };
      const waitUntil = async (check: () => boolean, what: string): Promise<void> => {
        const deadline = Date.now() + 3_000;
        while (!check()) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
          await new Promise((resolve) => setTimeout(resolve, 2));
        }
      };
      /** The result of `work`, or an error when it has not settled after a few seconds: a stop waits for the exit of a process that the test holds. */
      const settles = async <T>(work: Promise<T>, what: string): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 3_000);
        });
        try {
          return await Promise.race([work, late]);
        } finally {
          clearTimeout(timer);
        }
      };
      /** Ends every process that waits for its exit until `finished` holds. */
      const finishExits = async (swarmId: string, finished: (status: SwarmStatus) => boolean): Promise<SwarmStatus> => {
        let status = h.manager.status(swarmId, UI);
        await waitUntil(() => {
          for (const id of h.runtime.heldExits()) h.runtime.finishExit(id);
          status = h.manager.status(swarmId, UI);
          return finished(status);
        }, 'the swarm to finish');
        return status;
      };
      /** Records the texts the runtime takes and the starts of a process while an earlier process of the session lives or `cap` processes live. */
      const watchRuntime = (cap: number) => {
        const sent: string[] = [];
        const send = h.runtime.send.bind(h.runtime);
        h.runtime.send = (sessionId, text, options) => {
          send(sessionId, text, options);
          sent.push(text);
        };
        const startedWhileLive: string[] = [];
        const startedAtCap: string[] = [];
        for (const method of ['launch', 'resume'] as const) {
          const original = h.runtime[method].bind(h.runtime);
          h.runtime[method] = (spec) => {
            if (h.runtime.isLive(spec.sessionId)) startedWhileLive.push(spec.sessionId);
            const live = new Set(h.runtime.launches.map((launch) => launch.sessionId));
            if ([...live].filter((id) => h.runtime.isLive(id)).length >= cap) startedAtCap.push(spec.title);
            return original(spec);
          };
        }
        return { sent, startedWhileLive, startedAtCap };
      };
      const deliveries = (sent: readonly string[], text: string): number => sent.filter((entry) => entry === text).length + h.runtime.launches.filter((spec) => spec.firstMessage === text).length;
      /** Starts the agents, lets the first turn of `a` end and waits until its process has closed its input and keeps its exit pending. */
      const openWindow = async (agents: SwarmDefinitionInput['agents']): Promise<{ swarmId: string; sessionId: string }> => {
        const started = await h.manager.start({ definition: scratchSwarm(agents) }, UI);
        const waiting = await until(started.swarmId, (s) => stateOf(s, 'a') === 'waiting', 'the first turn of a to wait for its approval');
        const first = waiting.agents.find((agent) => agent.name === 'a')!;
        h.manager.answerApproval(started.swarmId, 'a', first.openApprovals[0]!.requestId, 'allow');
        await waitUntil(() => h.runtime.heldExits().includes(first.sessionId!), 'the process of a to close its input');
        return { swarmId: started.swarmId, sessionId: first.sessionId! };
      };
      /** Stopping an agent that has ended waits for the turn of the scheduler, so a resume that an exit triggers has started by then. */
      const afterScheduling = (swarmId: string): Promise<void> => settles(h.manager.stop(swarmId, { agent: 'a' }, UI), 'the scheduler');

      for (const { closer, steps } of ORDERS) {
        it(`delivers the message once and runs one process at a time when ${closer}: ${steps.join(', then ')}`, () =>
          withHeldExits(async () => {
            const watched = watchRuntime(Infinity);
            const started = await h.manager.start({ definition: scratchSwarm([{ name: 'a', prompt: PROMPTS[closer] }]) }, UI);
            const waiting = await until(started.swarmId, (s) => stateOf(s, 'a') === 'waiting', 'the first turn waits for its approval');
            const sessionId = waiting.agents[0]!.sessionId!;
            const requestId = waiting.agents[0]!.openApprovals[0]!.requestId;
            for (const step of steps) {
              if (step === 'message') await h.manager.send(started.swarmId, { agent: 'a', message: MESSAGE }, UI);
              else if (step === 'turn ends') {
                h.manager.answerApproval(started.swarmId, 'a', requestId, 'allow');
                await waitUntil(() => h.runtime.heldExits().includes(sessionId), 'the process to close its input');
              } else h.runtime.finishExit(sessionId);
            }
            const done = await finishExits(started.swarmId, (status) => status.state === 'done');
            expect(deliveries(watched.sent, MESSAGE), 'the message reached the agent once, in a live turn or as the first message of the resumed process').toBe(1);
            expect(watched.startedWhileLive, 'no process started for an agent whose earlier process lived').toEqual([]);
            expect(done.agents[0], 'the agent ended as done, not as failed by the exit it had been given').toMatchObject({ state: 'done' });
            expect(done.agents[0]?.reason, 'no failure reason').toBeUndefined();
            expect(h.runtime.launches.length, 'a message in a live turn needs no second process, any other message resumes the agent').toBe(steps[0] === 'message' ? 1 : 2);
          }));
      }

      it('refuses a second message while the first waits for the exit, and delivers the first once', () =>
        withHeldExits(async () => {
          const watched = watchRuntime(Infinity);
          const { swarmId } = await openWindow([{ name: 'a', prompt: PROMPTS['the manager ends the process after the turn'] }]);
          await h.manager.send(swarmId, { agent: 'a', message: MESSAGE }, UI);
          await expect(h.manager.send(swarmId, { agent: 'a', message: SECOND_MESSAGE }, UI), 'a second message would replace the first').rejects.toMatchObject({ code: 'refused' });
          expect(stateOf(h.manager.status(swarmId, UI), 'a'), 'the refusal leaves the agent queued with the first message').toBe('queued');
          await finishExits(swarmId, (status) => status.state === 'done');
          expect(deliveries(watched.sent, MESSAGE), 'the first message reached the agent once').toBe(1);
          expect(deliveries(watched.sent, SECOND_MESSAGE), 'the refused message reached nobody').toBe(0);
          expect(watched.startedWhileLive, 'no process started for an agent whose earlier process lived').toEqual([]);
        }));

      it('refuses a second message to an agent that waits for a free slot after its old process has exited, and delivers the first once', () =>
        withHeldExits(async () => {
          h.setCap(1);
          const watched = watchRuntime(1);
          const earlier = '/text b again';
          const started = await h.manager.start(
            {
              definition: scratchSwarm([
                { name: 'b', prompt: '/text b' },
                { name: 'a', prompt: PROMPTS['the manager ends the process after the turn'] },
              ]),
            },
            UI,
          );
          const { swarmId } = started;
          await waitUntil(() => h.runtime.heldExits().length === 1, 'the process of b to close its input');
          h.runtime.finishExit(h.runtime.heldExits()[0]!);
          const waiting = await until(swarmId, (s) => stateOf(s, 'a') === 'waiting', 'the first turn of a to wait for its approval');
          const first = waiting.agents.find((agent) => agent.name === 'a')!;
          await h.manager.send(swarmId, { agent: 'b', message: earlier }, UI);
          h.manager.answerApproval(swarmId, 'a', first.openApprovals[0]!.requestId, 'allow');
          await waitUntil(() => h.runtime.heldExits().includes(first.sessionId!), 'the process of a to close its input');
          await h.manager.send(swarmId, { agent: 'a', message: MESSAGE }, UI);
          h.runtime.finishExit(first.sessionId!);
          await waitUntil(() => h.runtime.launches.length >= 3, 'the resume of b, which is ahead of a in the queue');
          expect(h.runtime.launches[2], 'b took the freed slot').toMatchObject({ title: 'b', firstMessage: earlier });
          expect(stateOf(h.manager.status(swarmId, UI), 'a'), 'a waits for a slot with its message, and its old process has exited').toBe('queued');
          expect(h.runtime.isLive(first.sessionId!), 'no process of a lives').toBe(false);
          await expect(h.manager.send(swarmId, { agent: 'a', message: SECOND_MESSAGE }, UI), 'a second message would replace the first').rejects.toMatchObject({ code: 'refused' });
          await expect(h.manager.send(swarmId, {}, UI), 'a message to the whole swarm is not refused because of one agent').resolves.toBeUndefined();
          await finishExits(swarmId, (status) => status.state === 'done');
          expect(deliveries(watched.sent, MESSAGE), 'the first message reached the agent once').toBe(1);
          expect(deliveries(watched.sent, SECOND_MESSAGE), 'the refused message reached nobody').toBe(0);
          expect(watched.startedAtCap, 'no process started while the cap is full').toEqual([]);
        }));

      it('refuses a second message to an ended agent that waits for a free slot, and delivers the first once', async () => {
        h.setCap(2);
        const watched = watchRuntime(2);
        const started = await h.manager.start(
          {
            definition: scratchSwarm([
              { name: 'a', prompt: '/text a' },
              { name: 'c', prompt: TOOL },
            ]),
          },
          UI,
        );
        const waiting = await until(started.swarmId, (s) => stateOf(s, 'a') === 'done' && stateOf(s, 'c') === 'waiting', 'a done and c waiting for its approval');
        h.setCap(1);
        await h.manager.send(started.swarmId, { agent: 'a', message: MESSAGE }, UI);
        expect(stateOf(h.manager.status(started.swarmId, UI), 'a'), 'the cap is full: a waits for a slot').toBe('queued');
        await expect(h.manager.send(started.swarmId, { agent: 'a', message: SECOND_MESSAGE }, UI), 'a second message would replace the first').rejects.toMatchObject({ code: 'refused' });
        h.manager.answerApproval(started.swarmId, 'c', waiting.agents.find((agent) => agent.name === 'c')!.openApprovals[0]!.requestId, 'allow');
        await until(started.swarmId, (s) => s.state === 'done', 'the swarm to finish');
        expect(deliveries(watched.sent, MESSAGE), 'the first message reached the agent once').toBe(1);
        expect(deliveries(watched.sent, SECOND_MESSAGE), 'the refused message reached nobody').toBe(0);
      });

      it('stops the agent that waits for the exit with a message: the process is told to stop, the agent ends stopped and no resume starts', () =>
        withHeldExits(async () => {
          const watched = watchRuntime(Infinity);
          const { swarmId, sessionId } = await openWindow([{ name: 'a', prompt: PROMPTS['the manager ends the process after the turn'] }]);
          await h.manager.send(swarmId, { agent: 'a', message: MESSAGE }, UI);
          const stopping = h.manager.stop(swarmId, { agent: 'a' }, UI);
          await waitUntil(() => h.runtime.stops.length > 0, 'the runtime to be told to stop the process');
          expect(h.runtime.stops, 'the process of the agent is stopped, so that it escalates when it does not exit').toEqual([sessionId]);
          h.runtime.finishExit(sessionId);
          await settles(stopping, 'the stop of the agent');
          await afterScheduling(swarmId);
          expect(h.manager.status(swarmId, UI).agents[0], 'the stop holds after the exit').toMatchObject({ state: 'stopped', reason: 'user' });
          expect(h.runtime.launches.length, 'the message resumed nothing').toBe(1);
          expect(deliveries(watched.sent, MESSAGE), 'the message reached nobody').toBe(0);
        }));

      it('stops the swarm while an agent waits for the exit with a message: the process is told to stop, the agent ends stopped and no resume starts', () =>
        withHeldExits(async () => {
          const { swarmId, sessionId } = await openWindow([{ name: 'a', prompt: PROMPTS['the manager ends the process after the turn'] }]);
          await h.manager.send(swarmId, { agent: 'a', message: MESSAGE }, UI);
          const stopping = h.manager.stop(swarmId, {}, UI);
          await waitUntil(() => h.runtime.stops.length > 0, 'the runtime to be told to stop the process');
          expect(h.runtime.stops, 'the process of the agent is stopped, so that it escalates when it does not exit').toEqual([sessionId]);
          h.runtime.finishExit(sessionId);
          await settles(stopping, 'the stop of the swarm');
          await afterScheduling(swarmId);
          const status = h.manager.status(swarmId, UI);
          expect(status.agents[0], 'the stop holds after the exit').toMatchObject({ state: 'stopped', reason: 'user' });
          expect(status.state, 'the swarm is stopped').toBe('stopped');
          expect(h.runtime.launches.length, 'the message resumed nothing').toBe(1);
        }));

      it('starts no other agent beside the process of a stopped agent before that process has exited', () =>
        withHeldExits(async () => {
          h.setCap(1);
          const watched = watchRuntime(1);
          const { swarmId, sessionId } = await openWindow([
            { name: 'a', prompt: PROMPTS['the manager ends the process after the turn'] },
            { name: 'b', prompt: '/text b' },
          ]);
          await h.manager.send(swarmId, { agent: 'a', message: MESSAGE }, UI);
          const stopping = h.manager.stop(swarmId, { agent: 'a' }, UI);
          await waitUntil(() => h.runtime.stops.length > 0, 'the runtime to be told to stop the process');
          await settles(h.manager.send(swarmId, {}, UI), 'the scheduler');
          expect(h.runtime.launches.map((spec) => spec.title), 'b waits while the process of a lives').toEqual(['a']);
          h.runtime.finishExit(sessionId);
          await settles(stopping, 'the stop of the agent');
          await waitUntil(() => h.runtime.launches.length >= 2, 'b to start after the exit');
          const done = await finishExits(swarmId, (status) => stateOf(status, 'b') === 'done');
          expect(
            done.agents.map((agent) => [agent.name, agent.state]),
            'a stopped, b ran after it',
          ).toEqual([
            ['a', 'stopped'],
            ['b', 'done'],
          ]);
          expect(h.runtime.launches.map((spec) => spec.title), 'the message resumed nothing').toEqual(['a', 'b']);
          expect(watched.startedAtCap, 'no process started while the cap is full').toEqual([]);
          expect(watched.startedWhileLive, 'no process started for an agent whose earlier process lived').toEqual([]);
        }));

      it('keeps the slot of the cap for the agent that waits for the exit, so no other agent starts beside its old process', () =>
        withHeldExits(async () => {
          h.setCap(1);
          const watched = watchRuntime(1);
          const { swarmId, sessionId } = await openWindow([
            { name: 'a', prompt: PROMPTS['the manager ends the process after the turn'] },
            { name: 'b', prompt: '/text b' },
          ]);
          await h.manager.send(swarmId, { agent: 'a', message: MESSAGE }, UI);
          const waiting = h.manager.status(swarmId, UI);
          expect(
            waiting.agents.map((agent) => [agent.name, agent.state]),
            'a waits for its exit, b waits for the slot',
          ).toEqual([
            ['a', 'queued'],
            ['b', 'queued'],
          ]);
          expect(h.runtime.launches.map((spec) => spec.title), 'b did not start beside the old process of a').toEqual(['a']);
          h.runtime.finishExit(sessionId);
          await waitUntil(() => h.runtime.launches.length >= 2, 'a process to start after the exit');
          expect(
            h.runtime.launches.map((spec) => [spec.title, spec.firstMessage]),
            'the exit frees the slot for a, which is ahead of b in the queue',
          ).toEqual([
            ['a', expect.any(String)],
            ['a', MESSAGE],
          ]);
          await finishExits(swarmId, (status) => status.state === 'done');
          expect(
            h.runtime.launches.map((spec) => spec.title),
            'b starts after the resumed run of a',
          ).toEqual(['a', 'a', 'b']);
          expect(watched.startedAtCap, 'no process started while the cap is full').toEqual([]);
        }));
    });

    it('interrupts running agents and pauses swarms on shutdown', async () => {
      const started = await h.manager.start({ definition: scratchSwarm([{ name: 'w', prompt: '/sleep 5000' }]) }, UI);
      await until(started.swarmId, (s) => stateOf(s, 'w') === 'running', 'running');
      await h.manager.shutdown();
      const status = h.manager.status(started.swarmId, UI);
      expect(status.state, 'paused').toBe('paused');
      expect(status.agents[0], 'interrupted by quit').toMatchObject({ state: 'interrupted', interruptedBy: 'quit' });
      expect(h.runtime.isLive(status.agents[0]!.sessionId!), 'no live process').toBe(false);
    });
  });
}
