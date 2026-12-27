import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import type { ReviewerEvent } from '../types';
import type { ReviewerCheckouts } from './checkout';
import { REVIEW_PROMPT_VERSION } from './prompt';
import { StreamReviewerRuntime } from './StreamReviewerRuntime';
import { runRequest } from './reviewerRuntimeContract';

/** In-memory runtime that reads the steps a test sets instead of the prompt the runner sends. Its `init` lists no MCP tool. */
class StepAgents extends InMemoryAgentRuntime {
  steps = '/text ok';
  override async launch(spec: Parameters<InMemoryAgentRuntime['launch']>[0]): Promise<void> {
    return super.launch({ ...spec, firstMessage: this.steps });
  }
}

let root: string;
let disposed: string[];
let checkouts: ReviewerCheckouts;
let events: ReviewerEvent[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stream-reviewer-unit-'));
  disposed = [];
  events = [];
  checkouts = {
    prepare: async (request) => {
      const cwd = join(root, request.runId, 'tree');
      const inputsDir = join(root, request.runId, 'inputs');
      mkdirSync(cwd, { recursive: true });
      mkdirSync(inputsDir, { recursive: true });
      return { cwd, inputsDir, dispose: async () => void disposed.push(request.runId) };
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const endedOf = async (runId: string) => {
  await vi.waitFor(() => expect(events.some((event) => event.type === 'ended' && event.runId === runId), `run ${runId} ended`).toBe(true));
  return events.find((event): event is Extract<ReviewerEvent, { type: 'ended' }> => event.type === 'ended' && event.runId === runId)!;
};

describe('stream reviewer runtime', () => {
  it('launches in the checkout with the prompt as first message, the inputs directory and the tier table model', async () => {
    const agents = new StepAgents();
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts, tiers: { strong: { model: 'haiku', effort: 'low' }, mid: { model: 'haiku', effort: 'low' }, small: { model: 'haiku', effort: 'low' } } });
    runner.subscribe((event) => events.push(event));
    const request = runRequest({ task: 'TASKTEXT' });
    await runner.start(request);
    await endedOf(request.runId);
    const spec = agents.launches[0]!;
    expect(spec.cwd, 'the working directory is the read-only checkout').toBe(join(root, request.runId, 'tree'));
    expect(spec.addDirs, 'the inputs directory is added').toEqual([join(root, request.runId, 'inputs')]);
    expect(spec.model, 'the model comes from the tier table').toBe('haiku');
    expect(spec.denyRules, 'write and web tools are denied').toEqual(expect.arrayContaining(['Edit(**)', 'Write(**)', 'NotebookEdit(**)', 'WebFetch']));
    expect(spec.connectors, 'no connectors').toBe(false);
    expect(startedPromptVersion(events), 'the started event carries the prompt version').toBe(REVIEW_PROMPT_VERSION);
    await runner.dispose();
  });

  it('disposes the checkout when the run ends', async () => {
    const agents = new StepAgents();
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts });
    runner.subscribe((event) => events.push(event));
    const request = runRequest();
    await runner.start(request);
    await endedOf(request.runId);
    expect(disposed, 'the checkout of the run was removed').toEqual([request.runId]);
    await runner.dispose();
  });

  it('launches nothing for a run cancelled while its checkout was being prepared', async () => {
    const agents = new StepAgents();
    const launch = vi.spyOn(agents, 'launch');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: ReviewerCheckouts = { prepare: async (request) => (await gate, checkouts.prepare(request)) };
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts: slow });
    runner.subscribe((event) => events.push(event));
    const request = runRequest();
    const started = runner.start(request);
    await runner.cancel(request.runId, 'superseded');
    release();
    await started;
    expect({ launches: launch.mock.calls.length, failure: (await endedOf(request.runId)).failure }, 'no process, ended with the cancel').toEqual({ launches: 0, failure: 'superseded' });
    expect(disposed, 'the checkout was removed').toEqual([request.runId]);
    await runner.dispose();
  });

  it('ends a run as spawn and throws when the checkout cannot be made', async () => {
    const runner = new StreamReviewerRuntime({ runtime: new StepAgents(), checkouts: { prepare: async () => Promise.reject(new Error('no worktree')) } });
    runner.subscribe((event) => events.push(event));
    const request = runRequest();
    await expect(runner.start(request), 'the start fails').rejects.toThrow('no worktree');
    expect((await endedOf(request.runId)).failure, 'the run ended as a spawn failure').toBe('spawn');
  });

  it('stops a run at once as spawn when init does not list the report tool and the runner requires it', async () => {
    const agents = new StepAgents();
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts, requireReportToolListed: true });
    runner.subscribe((event) => events.push(event));
    agents.steps = '/sleep 5000';
    const request = runRequest();
    await runner.start(request);
    expect((await endedOf(request.runId)).failure, 'the app server did not connect, so the run is a spawn failure').toBe('spawn');
    await runner.dispose();
  });

  it('interrupts and stops a run that passes its timeout and reports it as a timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const agents = new StepAgents();
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts });
    runner.subscribe((event) => events.push(event));
    agents.steps = '/sleep 600000';
    const request = runRequest({ timeoutMinutes: 2 });
    await runner.start(request);
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1);
    vi.useRealTimers();
    const ended = await endedOf(request.runId);
    expect(ended.failure, 'the timeout is the failure').toBe('timeout');
    expect(agents.isLive(request.sessionId), 'the process is gone').toBe(false);
  });

  it('stops a live run and removes its checkout when the runner is disposed, without reporting an end', async () => {
    const agents = new StepAgents();
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts });
    runner.subscribe((event) => events.push(event));
    agents.steps = '/sleep 600000';
    const request = runRequest();
    await runner.start(request);
    await runner.dispose();
    expect(events.filter((event) => event.type === 'ended'), 'the manager records the end of a quit itself').toEqual([]);
    expect(disposed, 'the checkout of the live run was removed').toEqual([request.runId]);
    expect(agents.isLive(request.sessionId), 'the process is gone').toBe(false);
  });

  it('ends a cancel after the end of the run is reported and its checkout is removed, so a quit that follows loses neither', async () => {
    const agents = new StepAgents();
    const removing = Promise.withResolvers<void>();
    const slow: ReviewerCheckouts = { prepare: async (request) => ({ ...(await checkouts.prepare(request)), dispose: async () => (await removing.promise, void disposed.push(request.runId)) }) };
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts: slow });
    runner.subscribe((event) => events.push(event));
    agents.steps = '/sleep 600000';
    const request = runRequest();
    await runner.start(request);
    let returned = false;
    const cancelled = runner.cancel(request.runId, 'app-exit').then(() => (returned = true));
    await vi.waitFor(() => expect(agents.isLive(request.sessionId), 'the process is gone').toBe(false));
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned, 'the cancel waits for the removal').toBe(false);
    removing.resolve();
    await cancelled;
    expect(disposed, 'the checkout is removed').toEqual([request.runId]);
    expect(events.at(-1), 'the end has the result of the interrupted turn').toMatchObject({ type: 'ended', runId: request.runId, failure: 'app-exit', result: { isError: true } });
    await runner.dispose();
  });

  it('ends a run as spawn and removes its checkout when the launch cannot be composed', async () => {
    const runner = new StreamReviewerRuntime({
      runtime: new StepAgents(),
      checkouts,
      tiers: () => {
        throw new Error('no tier table');
      },
    });
    runner.subscribe((event) => events.push(event));
    const request = runRequest();
    await expect(runner.start(request), 'the start fails').rejects.toThrow('no tier table');
    expect((await endedOf(request.runId)).failure, 'the run ended as a spawn failure').toBe('spawn');
    expect(disposed, 'the checkout is removed').toEqual([request.runId]);
  });

  describe('a run that hangs', () => {
    const GRACE_MS = 1_000;
    const ends = () => events.filter((event) => event.type === 'ended');
    const past = (ms: number) => vi.advanceTimersByTimeAsync(ms + 1);
    let agents: StepAgents;
    let hang: PromiseWithResolvers<void>;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      agents = new StepAgents();
      hang = Promise.withResolvers();
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const runnerOver = (prepared: ReviewerCheckouts): StreamReviewerRuntime => {
      const runner = new StreamReviewerRuntime({ runtime: agents, checkouts: prepared, graceMs: GRACE_MS });
      runner.subscribe((event) => events.push(event));
      return runner;
    };

    it('while its checkout is made is over after the time limit, and starts no process when the checkout is there', async () => {
      const runner = runnerOver({ prepare: async (request) => (await hang.promise, checkouts.prepare(request)) });
      const request = runRequest({ timeoutMinutes: 2 });
      const started = runner.start(request);
      await past(2 * 60_000);
      expect(ends(), 'the grace period runs').toEqual([]);
      await past(GRACE_MS);
      await started;
      expect(ends(), 'the time limit ends it at no cost').toMatchObject([{ runId: request.runId, failure: 'timeout', costUsd: 0 }]);
      hang.resolve();
      await vi.waitFor(() => expect(disposed, 'the late checkout is removed').toEqual([request.runId]));
      expect([agents.launches.length, ends().length], 'no process and no second end').toEqual([0, 1]);
    });

    it('while its process starts is over after the time limit, and a late process is stopped and its checkout removed', async () => {
      const launch = agents.launch.bind(agents);
      vi.spyOn(agents, 'launch').mockImplementation(async (spec) => (await hang.promise, launch(spec)));
      agents.steps = '/sleep 600000';
      const runner = runnerOver(checkouts);
      const request = runRequest({ timeoutMinutes: 2 });
      const started = runner.start(request);
      await past(2 * 60_000);
      await past(GRACE_MS);
      await started;
      expect(ends(), 'the time limit ends it at no cost').toMatchObject([{ failure: 'timeout', costUsd: 0 }]);
      hang.resolve();
      await vi.waitFor(() => expect(disposed, 'the checkout is removed').toEqual([request.runId]));
      expect([agents.stops, agents.isLive(request.sessionId), ends().length], 'the late process is stopped, without a second end').toEqual([[request.sessionId], false, 1]);
    });

    it('because its process does not stop is over after the grace period and charged its reservation', async () => {
      agents.holdExits = true;
      vi.spyOn(agents, 'interrupt').mockImplementation(async () => hang.promise);
      agents.steps = '/sleep 600000';
      const runner = runnerOver(checkouts);
      const request = runRequest({ reservationUsd: 0.7 });
      await runner.start(request);
      const cancelled = runner.cancel(request.runId, 'user');
      await past(GRACE_MS);
      await cancelled;
      expect(ends(), 'the process may have spent the reservation').toMatchObject([{ failure: 'user', costUsd: 0.7 }]);
      expect(disposed, 'the checkout stays while the process is there').toEqual([]);
      hang.resolve();
      await vi.waitFor(() => expect(agents.heldExits()).toEqual([request.sessionId]));
      agents.finishExit(request.sessionId);
      await vi.waitFor(() => expect(disposed, 'and goes with it').toEqual([request.runId]));
      expect(ends().length, 'no second end').toBe(1);
    });

    it('because the removal of its checkout does not end is over after the grace period, with the cost of its result', async () => {
      const runner = runnerOver({ prepare: async (request) => ({ ...(await checkouts.prepare(request)), dispose: () => hang.promise }) });
      agents.steps = '/cost 0.3\n/text done';
      const request = runRequest();
      await runner.start(request);
      await vi.waitFor(() => expect(agents.isLive(request.sessionId)).toBe(false));
      expect(ends(), 'the removal goes on').toEqual([]);
      await past(GRACE_MS);
      expect(ends(), 'the run ended by itself').toMatchObject([{ costUsd: 0.3, result: { isError: false } }]);
      expect(ends()[0], 'and did not fail').not.toHaveProperty('failure');
    });

    it('holds the quit for the grace period only', async () => {
      agents.steps = '/sleep 600000';
      vi.spyOn(agents, 'stop').mockImplementation(async () => hang.promise);
      const runner = runnerOver(checkouts);
      await runner.start(runRequest());
      let ended = false;
      const disposing = runner.dispose().then(() => (ended = true));
      await past(GRACE_MS);
      expect(ended, 'the runner is disposed').toBe(true);
      await disposing;
    });
  });

  it('removes the checkout at the quit also when the process cannot be stopped', async () => {
    const agents = new StepAgents();
    agents.steps = '/sleep 600000';
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts });
    const request = runRequest();
    await runner.start(request);
    vi.spyOn(agents, 'stop').mockRejectedValueOnce(new Error('stop failed'));
    await runner.dispose();
    expect(disposed, 'the checkout is removed').toEqual([request.runId]);
    await agents.dispose();
  });

  it('keeps the first failure when a cancel follows a failed result', async () => {
    const agents = new StepAgents();
    const runner = new StreamReviewerRuntime({ runtime: agents, checkouts });
    runner.subscribe((event) => events.push(event));
    agents.steps = '/fail budget_exhausted';
    const request = runRequest();
    await runner.start(request);
    expect((await endedOf(request.runId)).failure, 'a budget result is a budget failure').toBe('budget');
    await runner.cancel(request.runId, 'user');
    await runner.dispose();
  });
});

function startedPromptVersion(list: readonly ReviewerEvent[]): string | undefined {
  const started = list.find((event): event is Extract<ReviewerEvent, { type: 'started' }> => event.type === 'started');
  return started?.promptVersion;
}
