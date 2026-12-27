import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { SwarmId } from '../types';
import { hold, probe, settled, swarmOf, UI, type ManagerProbe } from './managerProbe';

const impl = { name: 'impl', prompt: '/text one', workspace: 'worktree', owns: ['a/**'] };
const long = { name: 'long', prompt: '/tool Read {}\n/text two', workspace: 'worktree', owns: ['b/**'] };
const review = { name: 'review', prompt: '/text looks good', role: 'reviewer', stage: 1, workspace: 'readonly' };

const files = async (p: ManagerProbe, id: SwarmId, name: string, manager = p.manager) => (await manager.results(id, { agent: name }, UI)).agents[0]!.numstat.map((row) => row.path);
const previews = (p: ManagerProbe) => p.plain.prepare.mock.calls.filter(([request]) => request.name === 'review').map(([, inputs = []]) => inputs.map((input) => input.agent));
const ended = (manager: ManagerProbe['manager'], id: SwarmId, state = 'done') => vi.waitFor(() => expect(manager.status(id, UI).state, 'the swarm ends').toBe(state));
const allow = (p: ManagerProbe, id: SwarmId, name: string) =>
  p.manager.answerApproval(id, name, p.manager.status(id, UI).agents.find((agent) => agent.name === name)!.openApprovals[0]!.requestId, 'allow');

it('tells the user, the caller and the next agent about changes it could not read', async () => {
  const p = probe();
  p.plain.collect.mockRejectedValueOnce(new Error('git took too long'));
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl, review]) }, UI);
  await ended(p.manager, swarmId);
  expect((await p.manager.results(swarmId, { agent: 'impl' }, UI)).agents[0], 'the result has the reason').toMatchObject({ state: 'done', numstat: [], collectError: 'git took too long' });
  expect(p.manager.status(swarmId, UI).warnings, 'the swarm has a warning').toContain('the changes of impl could not be collected: git took too long');
  expect(readFileSync(join(String(p.meta('review')['inputsDir']), 'inputs.md'), 'utf8'), 'the next agent reads that the changes are missing').toContain('could not collect the changes of this agent');
});

it('hands no changes of an earlier run on when the collection of the later one fails, and all of them after the next', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl, long, review]) }, UI);
  await settled();
  expect(await files(p, swarmId, 'impl'), 'the changes of the first run').toEqual(['src/impl.ts']);
  p.plain.collect.mockRejectedValueOnce(new Error('git took too long'));
  await p.manager.send(swarmId, { agent: 'impl', message: '/text corrected' }, UI);
  await settled();
  expect(await files(p, swarmId, 'impl'), 'no changes stand for the second run').toEqual([]);
  expect(p.row('impl').patch_path, 'and no patch').toBeNull();
  allow(p, swarmId, 'long');
  await ended(p.manager, swarmId);
  expect(previews(p), 'the checkout of the reviewer holds the other agent alone').toEqual([['long']]);
  await p.manager.send(swarmId, { agent: 'impl', message: '/text again' }, UI);
  await ended(p.manager, swarmId);
  expect((await p.manager.results(swarmId, { agent: 'impl' }, UI)).agents[0], 'the third run has its changes and no error').not.toHaveProperty('collectError');
  expect(await files(p, swarmId, 'impl'), 'the changes of the third run').toEqual(['src/impl.ts']);
  expect(p.manager.status(swarmId, UI).warnings.filter((warning) => warning.includes('could not be collected')), 'the warning has gone').toEqual([]);
});

it('repeats after a restart a collection that a crash cut off, and the next agent waits for it', async () => {
  const p = probe(), lost = hold(), again = hold();
  p.plain.collect.mockImplementationOnce(async () => (await lost.arrive(), Promise.reject(new Error('gone'))));
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl, long, review]) }, UI);
  await lost.reached;
  await p.crash();
  const collect = p.plain.collect.getMockImplementation()!;
  p.plain.collect.mockImplementationOnce(async (...args) => (await again.arrive(), collect(...args)));
  const next = p.next();
  await again.reached;
  const resumed = next.send(swarmId, { message: '/text second' }, UI);
  await settled();
  expect(previews(p), 'the reviewer waits for the repeated collection').toEqual([]);
  again.release();
  await resumed;
  await ended(next, swarmId);
  expect(previews(p), 'the reviewer gets the changes of both').toEqual([['impl', 'long']]);
  lost.release();
});

it('repeats the last collection of a swarm that ended just before a crash, once', async () => {
  const p = probe(), lost = hold();
  p.plain.collect.mockImplementationOnce(async () => (await lost.arrive(), Promise.reject(new Error('gone'))));
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl]) }, UI);
  await lost.reached;
  await p.crash();
  expect(await files(p, swarmId, 'impl', p.next()), 'the changes are there after the restart').toEqual(['src/impl.ts']);
  await p.crash();
  expect(await files(p, swarmId, 'impl', p.next()), 'they stay').toEqual(['src/impl.ts']);
  expect(p.plain.collect, 'the cut off collection and one repeat').toHaveBeenCalledTimes(2);
  lost.release();
});

it('repeats the collection of a second run that ended while the first was collected', async () => {
  const p = probe(), first = hold(), second = hold();
  const collect = p.plain.collect.getMockImplementation()!;
  p.plain.collect.mockImplementationOnce(async (...args) => (await first.arrive(), collect(...args)));
  p.plain.collect.mockImplementationOnce(async () => (await second.arrive(), Promise.reject(new Error('gone'))));
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl]) }, UI);
  await first.reached;
  await p.manager.send(swarmId, { agent: 'impl', message: '/text two' }, UI);
  await ended(p.manager, swarmId);
  first.release();
  await second.reached;
  await p.crash();
  await files(p, swarmId, 'impl', p.next());
  expect(p.plain.collect, 'both collections and the repeat of the second').toHaveBeenCalledTimes(3);
  second.release();
});

it('says after a restart that a workspace has gone with its changes', async () => {
  const p = probe(), lost = hold();
  p.plain.collect.mockImplementationOnce(async () => (await lost.arrive(), Promise.reject(new Error('gone'))));
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl]) }, UI);
  await lost.reached;
  await p.crash();
  rmSync(p.row('impl').cwd!, { recursive: true });
  expect((await p.next().results(swarmId, {}, UI)).agents[0]!.collectError, 'the reason').toBe('the workspace is gone');
  lost.release();
});

it('keeps the changes of the last run when no process starts after it', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl]) }, UI);
  await ended(p.manager, swarmId);
  expect(await files(p, swarmId, 'impl'), 'the changes of the run').toEqual(['src/impl.ts']);
  rmSync(p.row('impl').cwd!, { recursive: true });
  await p.manager.send(swarmId, { agent: 'impl', message: '/text more' }, UI);
  await ended(p.manager, swarmId, 'failed');
  expect(p.view(swarmId), 'the agent cannot go on without its worktree').toEqual({ impl: 'failed spawn' });
  expect(await files(p, swarmId, 'impl'), 'the changes of the run stay').toEqual(['src/impl.ts']);
});

it('reads a row without a count of runs: an ended agent is collected, an open one is not', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl, long]) }, UI);
  await settled();
  await p.crash();
  p.plain.collect.mockClear();
  p.db.exec("UPDATE swarm_agents SET result_meta = json_remove(result_meta, '$.runs', '$.collectedRuns')");
  const next = p.next();
  await settled();
  expect(p.plain.collect, 'nothing is collected at the start of the app').not.toHaveBeenCalled();
  await next.stop(swarmId, {}, UI);
  await next.results(swarmId, {}, UI);
  expect(p.plain.collect.mock.calls.map(([, name]) => name), 'the open agent is collected when it ends').toEqual(['long']);
});

it('shows the conflict of the last merge preview only', async () => {
  const p = probe({ retryDelayMs: 1_000 });
  const prepare = p.plain.prepare.getMockImplementation()!;
  let made = 0;
  p.plain.prepare.mockImplementation(async (...args) => ({ ...(await prepare(...args)), conflicts: args[0].name === 'review' && (made += 1) < 3 ? [{ agent: 'impl', files: [`src/${made}.ts`] }] : [] }));
  const launch = p.runtime.launch.bind(p.runtime);
  vi.spyOn(p.runtime, 'launch').mockImplementation((spec) => (spec.title === 'review' && made === 1 ? Promise.reject(new Error('no such program')) : launch(spec)));
  const { swarmId } = await p.manager.start({ definition: swarmOf([impl, review]) }, UI);
  await settled();
  const conflicts = () => p.manager.status(swarmId, UI).warnings.filter((warning) => warning.includes('conflict'));
  expect(conflicts(), 'the first preview has a conflict').toEqual(['merge preview conflict for review: impl: src/1.ts']);
  p.clock.advance(1_000);
  await ended(p.manager, swarmId);
  expect(conflicts(), 'the second takes its place').toEqual(['merge preview conflict for review: impl: src/2.ts']);
  await vi.waitFor(() => expect(p.plain.removeReadonly, 'the second preview has gone').toHaveBeenCalledTimes(2));
  await p.manager.send(swarmId, { agent: 'review', message: '/text again' }, UI);
  await ended(p.manager, swarmId);
  expect(conflicts(), 'the third has none').toEqual([]);
  expect((await p.manager.results(swarmId, { agent: 'review' }, UI)).agents[0], 'nor has the result').not.toHaveProperty('conflict');
});

it('covers with a collection the start that failed after its agent was stopped', async () => {
  const p = probe(), step = hold();
  vi.spyOn(p.runtime, 'launch').mockImplementationOnce(async () => (await step.arrive(), Promise.reject(new Error('no process'))));
  const starting = p.manager.start({ definition: swarmOf([{ ...review, stage: 0 }]) }, UI);
  await step.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  await p.manager.stop(id, {}, UI);
  step.release();
  await starting;
  await settled();
  expect(p.meta('review')['collectedRuns'], 'the row counts the start as collected').toBe(p.meta('review')['runs']);
  await p.crash();
  const next = p.next();
  await settled();
  expect(next.status(id, UI).warnings.filter((warning) => warning.includes('could not be collected')), 'the next run of the app looks for no workspace that has gone').toEqual([]);
});

it('keeps the workspace of a readonly agent until the collection of its last run has read it', async () => {
  const p = probe(), step = hold();
  const { swarmId } = await p.manager.start({ definition: swarmOf([long, { ...review, stage: 0 }]) }, UI);
  await settled();
  const collect = p.plain.collect.getMockImplementation()!;
  p.plain.collect.mockImplementation(async (...args) => (args[1] === 'review' ? (await step.arrive(), collect(...args)) : collect(...args)));
  await p.manager.send(swarmId, { agent: 'review', message: '/text second' }, UI);
  await step.reached;
  allow(p, swarmId, 'long');
  await ended(p.manager, swarmId);
  await settled();
  expect(p.plain.removeReadonly, 'the second collection still reads the workspace').not.toHaveBeenCalled();
  step.release();
  await vi.waitFor(() => expect(p.plain.removeReadonly, 'then the workspace goes').toHaveBeenCalledOnce());
});
