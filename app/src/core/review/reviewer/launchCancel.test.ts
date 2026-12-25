import { expect, it, vi } from 'vitest';
import { InMemoryAgentRuntime } from '../../swarm/runtime/InMemoryAgentRuntime';
import type { ReviewerEvent } from '../types';
import { StreamReviewerRuntime } from './StreamReviewerRuntime';
import { runRequest } from './reviewerRuntimeContract';

it.each([false, true])('stops a process cancelled during launch and preserves it when stop fails (%s)', async (stopFails) => {
  const agents = new InMemoryAgentRuntime();
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const launch = agents.launch.bind(agents);
  vi.spyOn(agents, 'launch').mockImplementation(async (spec) => {
    entered();
    await gate;
    await launch({ ...spec, firstMessage: '/sleep 600000' });
  });
  const stop = vi.spyOn(agents, 'stop');
  const disposed = vi.fn(async () => undefined);
  const runtime = new StreamReviewerRuntime({ runtime: agents, checkouts: { prepare: async () => ({ cwd: '/checkout', inputsDir: '/inputs', dispose: disposed }) } });
  const events: ReviewerEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  const request = runRequest();
  try {
    const started = runtime.start(request);
    await waiting;
    await runtime.cancel(request.runId, 'user');
    expect(stop).not.toHaveBeenCalled();
    if (stopFails) stop.mockRejectedValueOnce(new Error('stop failed'));
    release();
    if (stopFails) {
      await expect(started).rejects.toThrow('stop failed');
      expect(disposed).not.toHaveBeenCalled();
      expect(events.filter((event) => event.type === 'ended')).toEqual([]);
      expect(agents.isLive(request.sessionId)).toBe(true);
      await runtime.cancel(request.runId, 'user');
    } else await started;
    expect(agents.isLive(request.sessionId)).toBe(false);
    expect(stop).toHaveBeenCalledWith(request.sessionId);
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'ended', failure: 'user' })));
    expect(disposed).toHaveBeenCalled();
  } finally {
    release();
    await runtime.dispose();
    await agents.dispose();
  }
});
