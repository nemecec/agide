import { expect, it, vi } from 'vitest';
import { hold, probe, settled, swarmOf, UI } from './managerProbe';

const worker = (prompt = '/sleep 10000') => ({ name: 'a', prompt, workspace: 'worktree' });

it('holds back a new swarm until its review is prepared, also when another swarm schedules', async () => {
  const step = hold();
  let prepared = 0;
  const p = probe({ beforeFirstLaunch: async () => ((prepared += 1) === 2 ? step.arrive() : undefined) });
  const first = await p.manager.start({ definition: swarmOf([worker('/tool Read {}\n/text x')]) }, UI);
  const starting = p.manager.start({ definition: swarmOf([worker()]) }, UI);
  await step.reached;
  const second = p.manager.list({}, UI)[0]!.id;
  p.manager.answerApproval(first.swarmId, 'a', p.manager.status(first.swarmId, UI).agents[0]!.openApprovals[0]!.requestId, 'allow');
  await vi.waitFor(() => expect(p.manager.status(first.swarmId, UI).state, 'the first swarm has ended').toBe('done'));
  p.clock.advance(5_000);
  await settled();
  expect(p.view(second), 'the second swarm waits for the review').toEqual({ a: 'queued for slot' });
  expect(p.runtime.launches, 'only the first swarm has started a process').toHaveLength(1);
  step.release();
  await starting;
  expect(p.view(second), 'the agent starts after the preparation').toEqual({ a: 'running' });
});

it('waits for the same preparation after a pause and a resume of the swarm', async () => {
  const step = hold();
  const beforeFirstLaunch = vi.fn(() => step.arrive());
  const p = probe({ beforeFirstLaunch });
  const starting = p.manager.start({ definition: swarmOf([worker()]) }, UI);
  await step.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  await p.manager.interrupt(id, {}, UI);
  const resuming = p.manager.send(id, {}, UI);
  await settled();
  expect(p.runtime.launches, 'no process starts during the preparation').toHaveLength(0);
  step.release();
  await Promise.all([starting, resuming]);
  expect(p.view(id), 'the agent runs').toEqual({ a: 'running' });
  await p.manager.interrupt(id, {}, UI);
  await p.manager.send(id, {}, UI);
  expect(beforeFirstLaunch, 'the review prepares a swarm once').toHaveBeenCalledOnce();
});

it('prepares the review again after a crash that came before the first agent', async () => {
  const step = hold();
  const p = probe({ beforeFirstLaunch: () => step.arrive() });
  void p.manager.start({ definition: swarmOf([worker('/text x')]) }, UI);
  await step.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  await p.crash();
  const launches: number[] = [];
  const next = p.next({ beforeFirstLaunch: async () => { launches.push(p.runtime.launches.length); return ['a note of the review']; } });
  await next.send(id, {}, UI);
  await vi.waitFor(() => expect(next.status(id, UI).state, 'the swarm ends').toBe('done'));
  expect(launches, 'one preparation, before the first process').toEqual([0]);
  expect(next.status(id, UI).warnings, 'the note of the review is a warning').toContain('a note of the review');
  step.release();
});

it('prepares nothing after a restart when an agent has started before', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([worker()]) }, UI);
  await p.manager.shutdown();
  const beforeFirstLaunch = vi.fn(async () => undefined);
  await p.next({ beforeFirstLaunch }).send(swarmId, { message: '/sleep 10000' }, UI);
  expect(p.view(swarmId), 'the agent runs again').toEqual({ a: 'running' });
  expect(beforeFirstLaunch, 'a snapshot of the work of an agent is no baseline').not.toHaveBeenCalled();
});

it('starts nothing when the swarm is stopped during the preparation, and its removal waits for the review', async () => {
  const step = hold();
  const p = probe({ beforeFirstLaunch: () => step.arrive() });
  const starting = p.manager.start({ definition: swarmOf([worker()]) }, UI);
  await step.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  await p.manager.stop(id, {}, UI);
  const removing = p.manager.remove(id, {}, UI);
  await settled();
  expect(p.manager.list({}, UI), 'the review still reads the swarm').toHaveLength(1);
  step.release();
  await Promise.all([starting, removing]);
  p.clock.advance(5_000);
  await settled();
  expect(p.manager.list({}, UI), 'the swarm is gone').toEqual([]);
  expect(p.runtime.launches, 'no process started').toHaveLength(0);
});

it('starts the agents with a warning when the preparation fails', async () => {
  const p = probe({ beforeFirstLaunch: async () => { throw new Error('no policy'); } });
  const { swarmId, warnings } = await p.manager.start({ definition: swarmOf([worker()]) }, UI);
  expect(warnings, 'the failure is a warning').toContain('the review could not prepare: no policy');
  expect(p.view(swarmId), 'the agent runs').toEqual({ a: 'running' });
});

it('lists a stricter permission mode reported twice once', async () => {
  const p = probe();
  p.runtime.reportMode = () => 'plan';
  const { swarmId } = await p.manager.start({ definition: swarmOf([worker('/text x')]) }, UI);
  await settled();
  await p.manager.send(swarmId, { agent: 'a', message: '/text more' }, UI);
  await settled();
  expect(p.runtime.launches, 'both starts report their mode').toHaveLength(2);
  expect(p.manager.status(swarmId, UI).warnings.filter((warning) => warning.includes('stricter than')), 'the repeated stricter mode has one warning').toHaveLength(1);
});
