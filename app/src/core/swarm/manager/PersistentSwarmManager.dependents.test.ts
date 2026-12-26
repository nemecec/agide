import { expect, it, vi } from 'vitest';
import type { SwarmId } from '../types';
import { hold, probe, settled, swarmOf, UI, type ManagerProbe } from './managerProbe';

const impl = { name: 'impl', prompt: '/text one', workspace: 'worktree' };
const review = { name: 'review', prompt: '/text looks good', role: 'reviewer', stage: 1, workspace: 'readonly' };

/** The reviewer is taken out of its first start, then the agent it depends on runs again and fails. */
async function failedMeanwhile(p: ManagerProbe, failurePolicy: string, takeOut: 'interrupt' | 'stop', workspace = 'readonly'): Promise<SwarmId> {
  const step = hold();
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementation(async (...args) => {
    if (args[0].name === 'review' && p.plain.prepare.mock.calls.filter(([request]) => request.name === 'review').length === 1) await step.arrive();
    return prepare(...args);
  });
  const starting = p.manager.start({ definition: swarmOf([impl, { ...review, workspace, dependsOn: ['impl'] }], { failurePolicy }) }, UI);
  await step.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  const takingOut = p.manager[takeOut](id, { agent: 'review' }, UI);
  step.release();
  await Promise.all([starting, takingOut]);
  await p.manager.send(id, { agent: 'impl', message: '/fail api_error' }, UI);
  await vi.waitFor(() => expect(p.view(id)['impl'], 'the dependency fails').toContain('failed'));
  await settled();
  return id;
}

it('fails an agent that goes on after its dependency failed, when it never started', async () => {
  for (const takeOut of ['interrupt', 'stop'] as const) {
    const p = probe(), id = await failedMeanwhile(p, 'stop-dependents', takeOut);
    await p.manager.send(id, { agent: 'review', message: '/text go on' }, UI);
    expect(p.view(id)['review'], `after the ${takeOut} the agent does not wait for good`).toBe('failed dependency');
    expect(p.manager.status(id, UI).state, 'the swarm ends').toBe('failed');
    expect(p.starts('review'), 'no process starts').toEqual([]);
  }
});

it('fails it after a restart as well', async () => {
  const p = probe(), id = await failedMeanwhile(p, 'stop-dependents', 'interrupt');
  await p.crash();
  const next = p.next();
  await next.send(id, {}, UI);
  expect(p.view(id)['review'], 'the resume finds the failed dependency').toBe('failed dependency');
  expect(next.status(id, UI).state, 'the swarm ends').toBe('failed');
});

it('starts it when the swarm continues after a failure', async () => {
  const p = probe(), id = await failedMeanwhile(p, 'continue', 'interrupt');
  await p.manager.send(id, { agent: 'review', message: '/text go on' }, UI);
  await vi.waitFor(() => expect(p.view(id)['review'], 'the agent runs to its end').toBe('done'));
});

it('collects a cut start that ends through dependency failure', async () => {
  const p = probe(), id = await failedMeanwhile(p, 'stop-dependents', 'interrupt', 'worktree');
  await p.crash();
  p.db.exec("UPDATE swarm_agents SET result_meta = json_set(result_meta, '$.runs', 1) WHERE name = 'review'");
  const next = p.next();
  p.plain.collect.mockClear();
  await next.send(id, {}, UI);
  await next.results(id, {}, UI);
  expect(p.plain.collect.mock.calls.map(([, name]) => name), 'dependency failure collects the cut start').toContain('review');
  expect(p.meta('review').patchStored, 'cleanup has a stored patch').toBe(true);
});
