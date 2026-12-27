import { describe, expect, it, vi } from 'vitest';
import { RuntimeError } from '../runtime/types';
import { hold, probe, settled, swarmOf, UI } from './managerProbe';

const agent = (name = 'a', prompt = '/sleep 10000') => ({ name, prompt, workspace: 'scratch' });

describe('a slot that no swarm frees', () => {
  it.each(['another process ends', 'the cap is raised'] as const)('starts a queued agent when %s', async (how) => {
    const outside = { live: 1, cap: 1 };
    const p = probe({ cap: () => outside.cap, otherLive: () => outside.live });
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent()]) }, UI);
    p.clock.advance(60_000);
    await settled();
    expect(p.view(swarmId), 'the cap is full').toEqual({ a: 'queued for slot' });
    if (how === 'another process ends') outside.live = 0;
    else outside.cap = 2;
    p.clock.advance(1_000);
    await settled();
    expect(p.view(swarmId), 'the agent has the free slot').toEqual({ a: 'running' });
  });

  it('starts nothing in a paused swarm', async () => {
    const outside = { live: 4 };
    const p = probe({ otherLive: () => outside.live });
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent()]) }, UI);
    await p.manager.interrupt(swarmId, {}, UI);
    outside.live = 0;
    p.clock.advance(5_000);
    await settled();
    expect(p.view(swarmId), 'the agent waits for the resume').toEqual({ a: 'queued for pause' });
  });

  it('is left to the scheduler that runs', async () => {
    const step = hold(), cap = vi.fn(() => 4);
    const p = probe({ cap });
    p.plain.prepare.mockImplementationOnce(async () => {
      await step.arrive();
      return { kind: 'scratch', cwd: p.root, inputsDir: p.root, conflicts: [] };
    });
    const starting = p.manager.start({ definition: swarmOf([agent('a'), agent('b')]) }, UI);
    await step.reached;
    const asked = cap.mock.calls.length;
    p.clock.advance(60_000);
    await settled();
    expect(cap, 'no tick looks for a slot during a launch').toHaveBeenCalledTimes(asked);
    step.release();
    await starting;
    expect(p.starts('a'), 'one process for the first agent').toHaveLength(1);
    expect(p.starts('b'), 'one process for the second agent').toHaveLength(1);
  });

  it('starts no retry before its time', async () => {
    const p = probe({ retryDelayMs: 30_000 });
    vi.spyOn(p.runtime, 'launch').mockRejectedValueOnce(new RuntimeError('spawn', 'cannot start'));
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent()]) }, UI);
    p.clock.advance(29_000);
    await settled();
    expect(p.runtime.launches, 'the delay of the retry has not passed').toHaveLength(0);
    p.clock.advance(1_000);
    await settled();
    expect(p.view(swarmId), 'the retry runs').toEqual({ a: 'running' });
    expect(p.runtime.launches, 'the timer and the tick start it once').toHaveLength(1);
  });
});

it('counts an agent that was stopped during its start until its late process has exited', async () => {
  const p = probe(), step = hold(), launch = p.runtime.launch.bind(p.runtime);
  vi.spyOn(p.runtime, 'launch').mockImplementationOnce(async (spec) => {
    await step.arrive();
    await launch(spec);
  });
  const starting = p.manager.start({ definition: swarmOf([agent()]) }, UI);
  await step.reached;
  expect(p.manager.slotsHeld(), 'the start holds a slot').toBe(1);
  const id = p.manager.list({}, UI)[0]!.id;
  await p.manager.stop(id, {}, UI);
  expect(p.manager.slotsHeld(), 'the pending launch holds its slot').toBe(1);
  p.runtime.holdExits = true;
  step.release();
  await settled();
  expect(p.manager.slotsHeld(), 'the late process is on its way out').toBe(1);
  p.runtime.holdExits = false;
  for (const session of p.runtime.heldExits()) p.runtime.finishExit(session);
  await starting;
  expect(p.manager.slotsHeld(), 'the process has gone').toBe(0);
});
