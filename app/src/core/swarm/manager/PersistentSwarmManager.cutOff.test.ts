import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { SwarmId } from '../types';
import { RuntimeError } from '../runtime/types';
import { hold, probe, settled, swarmOf, UI, type ManagerProbe } from './managerProbe';

const agent = (workspace: string) => ({ name: 'a', prompt: '/text x', workspace });

/** Holds the first preparation after the directory is made: git works on it when the app ends. */
function holdPreparation(p: ManagerProbe) {
  const step = hold();
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args);
    await step.arrive();
    return prepared;
  });
  return step;
}

const end = (p: ManagerProbe, how: string) => (how === 'quit' ? p.manager.shutdown() : p.crash());

async function resume(p: ManagerProbe, id: SwarmId) {
  const next = p.next();
  expect(p.view(id), 'the agent waits for a start of its own').toEqual({ a: 'queued for pause' });
  await next.send(id, {}, UI);
  await vi.waitFor(() => expect(p.view(id), 'the agent ends after Resume').toEqual({ a: 'done' }));
  return next;
}

for (const how of ['crash', 'quit'])
  for (const workspace of ['scratch', 'worktree', 'readonly'])
    it(`starts an agent afresh when a ${how} cut off the making of its ${workspace} workspace`, async () => {
      const p = probe();
      const step = holdPreparation(p);
      void p.manager.start({ definition: swarmOf([agent(workspace)]) }, UI);
      await step.reached;
      const id = p.manager.list({}, UI)[0]!.id;
      await end(p, how);
      expect(p.row('a'), 'the row claims no session, no start and no directory').toMatchObject({ state: 'queued', session_id: null, started_at: null, interrupted_by: null, cwd: null });
      await resume(p, id);
      expect(p.starts('a'), 'one process, with the prompt').toEqual(['/text x']);
      const left = p.plain.removePlanned.mock.calls.map(([, , planned]) => planned);
      expect(left, 'the directory of the cut off start is removed').toEqual(workspace === 'scratch' ? [] : [expect.objectContaining({ path: expect.stringMatching(/a-1$/) })]);
      expect(p.meta('a'), 'nothing is planned any more').not.toHaveProperty('planned');
      step.release();
    });

for (const how of ['crash', 'quit'])
  it(`starts an agent afresh in the same worktree when a ${how} came before the first output of its process`, async () => {
    const p = probe();
    const step = hold();
    vi.spyOn(p.runtime, 'launch').mockImplementationOnce(() => step.arrive());
    void p.manager.start({ definition: swarmOf([agent('worktree')]) }, UI);
    await step.reached;
    const id = p.manager.list({}, UI)[0]!.id;
    const { cwd, branch } = p.row('a');
    expect(cwd, 'the directory is in the row before the process starts').not.toBeNull();
    await end(p, how);
    await resume(p, id);
    expect(p.row('a'), 'the agent worked in the same worktree').toMatchObject({ cwd, branch });
    expect(p.plain.prepare, 'one worktree was made').toHaveBeenCalledOnce();
    expect(p.starts('a'), 'one process, with the prompt').toEqual(['/text x']);
    step.release();
  });

it('gives the text that waited for the cut off start to the fresh one', async () => {
  const p = probe();
  const step = holdPreparation(p);
  void p.manager.start({ definition: swarmOf([agent('worktree')]) }, UI);
  await step.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  void p.manager.send(id, { agent: 'a', message: '/text y' }, UI);
  await settled();
  await p.crash();
  const next = await resume(p, id);
  expect(p.starts('a'), 'the process starts with the prompt').toEqual(['/text x']);
  expect((await next.results(id, {}, UI)).agents[0]!.text, 'and answers the text after it').toBe('y');
  step.release();
});

it('uses the workspace again when the first launch fails', async () => {
  const p = probe({ retryDelayMs: 1_000 });
  vi.spyOn(p.runtime, 'launch').mockRejectedValueOnce(new RuntimeError('spawn', 'no such program'));
  const { swarmId } = await p.manager.start({ definition: swarmOf([agent('worktree')]) }, UI);
  p.clock.advance(1_000);
  await vi.waitFor(() => expect(p.view(swarmId), 'the retry ends').toEqual({ a: 'done' }));
  expect(p.plain.prepare, 'one worktree was made').toHaveBeenCalledOnce();
});

it('removes what a failed preparation left, at the retry and with the swarm', async () => {
  const p = probe({ retryDelayMs: 1_000 });
  let tries = 0;
  p.plain.prepare.mockImplementation(async (_request, _previews, planned) => {
    const path = join(p.root, `try-${++tries}`);
    planned!({ path });
    mkdirSync(path);
    throw new Error('the disk is full');
  });
  const { swarmId } = await p.manager.start({ definition: swarmOf([agent('worktree')]) }, UI);
  p.clock.advance(1_000);
  await vi.waitFor(() => expect(p.view(swarmId), 'both tries fail').toEqual({ a: 'failed spawn' }));
  const removed = () => p.plain.removePlanned.mock.calls.map(([repo, base, planned]) => [repo, base, planned.path]);
  expect(removed(), 'the retry removes the directory of the first try').toEqual([['/repo', 'abc', join(p.root, 'try-1')]]);
  await settled();
  await p.manager.remove(swarmId, {}, UI);
  expect(removed().slice(1), 'the removal of the swarm takes the second').toEqual([['/repo', 'abc', join(p.root, 'try-2')]]);
});

it('keeps a failed planned cleanup in the row and removal report', async () => {
  const p = probe();
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementationOnce(async (...args) => { await prepare(...args); throw new Error('preparation failed'); });
  const { swarmId } = await p.manager.start({ definition: swarmOf([agent('readonly')]) }, UI);
  await settled();
  const planned = p.meta('a').planned as { path: string };
  p.plain.removePlanned.mockRejectedValue(new Error('directory in use'));
  expect(await p.manager.removalPlan(swarmId), 'the plan includes incomplete preparation').toContainEqual(expect.objectContaining({ path: planned.path }));
  expect(await p.manager.remove(swarmId, {}, UI), 'failed removal names the retained directory').toMatchObject({ removed: false, worktrees: [{ path: planned.path, removed: false }] });
  expect(p.meta('a').planned, 'the row retains the plan for another attempt').toEqual(planned);

});

it('rebuilds an incomplete preview at the same path on a resumed session', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([agent('readonly')]) }, UI);
  await settled();
  const cwd = p.row('a').cwd!;
  let attempts = 0;
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementation(async (...args) => {
    attempts += 1;
    if (attempts === 1) { args[2]!({ path: cwd }); mkdirSync(cwd); throw new Error('preparation cut off'); }
    return prepare(...args);
  });
  await p.manager.send(swarmId, { agent: 'a', message: '/text retry' }, UI);
  await settled();
  expect(existsSync(cwd), 'incomplete preparation stays tracked until retry').toBe(true);
  await p.manager.send(swarmId, { agent: 'a', message: '/text retry again' }, UI);
  await settled();
  expect(attempts, 'the existing incomplete directory needs preparation').toBe(2);
  expect(p.meta('a'), 'successful preparation clears the plan').not.toHaveProperty('planned');
});

it('retains the plan when cleanup fails during an automatic retry', async () => {
  const p = probe({ retryDelayMs: 1000 });
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementationOnce(async (...args) => { await prepare(...args); throw new Error('preparation failed'); });
  const { swarmId } = await p.manager.start({ definition: swarmOf([agent('readonly')]) }, UI);
  const planned = p.meta('a').planned;
  p.plain.removePlanned.mockRejectedValue(new Error('directory in use'));
  p.clock.advance(1000);
  await settled();
  expect(p.meta('a').planned, 'retry keeps the failed cleanup path').toEqual(planned);
  expect(p.plain.prepare, 'retry does not replace an uncleared plan').toHaveBeenCalledOnce();
  expect(p.view(swarmId), 'failed cleanup ends the retry').toEqual({ a: 'failed spawn' });
});

it('stores the cleared plan before replacement preparation starts', async () => {
  const p = probe({ retryDelayMs: 1000 }), step = hold();
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementationOnce(async (...args) => { await prepare(...args); throw new Error('incomplete'); });
  await p.manager.start({ definition: swarmOf([agent('readonly')]) }, UI);
  await settled();
  p.plain.prepare.mockImplementationOnce(async (...args) => { await step.arrive(); return prepare(...args); });
  p.clock.advance(1000);
  await step.reached;
  try {
    expect(p.meta('a'), 'the durable row clears the removed path before further work').not.toHaveProperty('planned');
  } finally {
    step.release();
    await settled();
  }
});
