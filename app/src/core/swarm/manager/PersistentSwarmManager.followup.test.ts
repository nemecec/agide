import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
// These probes use only the in-memory runtime and fake workspaces.
vi.mock('node:child_process', () => ({ execFileSync: vi.fn(() => { throw new Error('process forbidden'); }), execFile: vi.fn(() => { throw new Error('process forbidden'); }) }));
import { hold, probe, settled, swarmOf, UI } from './managerProbe';

const agent = (workspace = 'scratch', prompt = '/sleep 10000') => ({ name: 'a', prompt, workspace });

for (const restart of ['quit', 'crash']) for (const order of ['text-before', 'text-after'])
  it(`continues a cut turn after ${restart}, ${order}`, async () => {
    const p = probe();
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent()]) }, UI);
    if (order === 'text-before') {
      await p.manager.interrupt(swarmId, {}, UI);
      await p.manager.send(swarmId, { agent: 'a', message: '/text mine' }, UI);
    }
    if (restart === 'quit') await p.manager.shutdown(); else await p.crash();
    const next = p.next();
    if (order === 'text-after') await next.send(swarmId, { agent: 'a', message: '/text mine' }, UI);
    const resume = vi.spyOn(p.runtime, 'resume');
    await next.send(swarmId, {}, UI);
    expect(resume.mock.calls[0]?.[0].firstMessage, 'waiting text precedes continuation').toMatch(/\/text mine\n\nContinue where you stopped\.$/);
  });

for (const order of ['pause-first', 'result-first', 'during-start'])
  it(`does not continue a completed turn: ${order}`, async () => {
    const p = probe(), step = hold();
    p.runtime.holdExits = true;
    if (order === 'during-start') {
      const launch = p.runtime.launch.bind(p.runtime);
      vi.spyOn(p.runtime, 'launch').mockImplementationOnce(async (spec) => { await launch(spec); await step.arrive(); });
    }
    const starting = p.manager.start({ definition: swarmOf([agent('scratch', '/tool Read {}\n/text answer')]) }, UI);
    if (order === 'during-start') await step.reached; else await starting;
    const id = p.manager.list({}, UI)[0]!.id;
    const request = p.manager.status(id, UI).agents[0]!.openApprovals[0]!;
    const finish = async () => { p.manager.answerApproval(id, 'a', request.requestId, 'allow'); await settled(); };
    const interrupt = hold();
    vi.spyOn(p.runtime, 'interrupt').mockImplementation(() => interrupt.arrive());
    if (order === 'result-first') await finish();
    const pausing = p.manager.interrupt(id, {}, UI);
    // A pause during a start interrupts the process when the start has returned.
    if (order !== 'during-start') await interrupt.reached;
    const sending = p.manager.send(id, { agent: 'a', message: '/text mine' }, UI);
    if (order !== 'result-first') await finish();
    interrupt.release();
    await pausing;
    step.release();
    await starting;
    await sending;
    p.runtime.finishExit(p.row('a').session_id!);
    p.runtime.holdExits = false;
    await settled();
    const resume = vi.spyOn(p.runtime, 'resume');
    const send = vi.spyOn(p.runtime, 'send');
    await p.manager.send(id, {}, UI);
    expect(resume.mock.calls[0]?.[0].firstMessage ?? send.mock.calls[0]?.[1], 'completed turn gets only the waiting text').toBe('/text mine');
  });

for (const workspace of ['scratch', 'worktree', 'readonly'])
  it(`resumes an ended ${workspace} agent with its stored work`, async () => {
    const p = probe();
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent(workspace, '/text first')]) }, UI);
    await settled();
    const cwd = p.row('a').cwd!;
    if (workspace !== 'readonly') writeFileSync(join(cwd, 'saved.txt'), 'first run');
    await p.manager.send(swarmId, { agent: 'a', message: '/text second' }, UI);
    await settled();
    if (workspace === 'readonly') {
      expect(p.plain.prepare.mock.calls[1]?.[0].ownPatch, 'replacement receives its earlier patch').toBe(p.plain.patchPath(swarmId, 'a'));
      expect(p.manager.status(swarmId, UI).warnings, 'stored readonly changes keep their warning').toContain('a changed files in a readonly workspace; the changes are in its stored patch');
    } else {
      expect(p.row('a').cwd, 'retained workspace is reused').toBe(cwd);
      expect(readFileSync(join(cwd, 'saved.txt'), 'utf8'), 'first run files survive the second run').toBe('first run');
      expect(p.plain.prepare, 'retained workspace needs no second preparation').toHaveBeenCalledOnce();
    }
  });

for (const order of ['stop', 'stop-message-error', 'remove'])
  it(`collects work from a late start: ${order}`, async () => {
    const p = probe(), step = hold();
    const launch = p.runtime.launch.bind(p.runtime);
    vi.spyOn(p.runtime, 'launch').mockImplementationOnce(async (spec) => { await step.arrive(); await launch(spec); });
    const starting = p.manager.start({ definition: swarmOf([agent('readonly', order === 'stop-message-error' ? '/fail failure' : '/sleep 10000')]) }, UI);
    await step.reached;
    const id = p.manager.list({}, UI)[0]!.id;
    const stopping = p.manager.stop(id, { agent: 'a' }, UI);
    await settled();
    const collections = p.plain.collect.mock.calls.length;
    expect(p.manager.slotsHeld(), 'pending runtime launch holds its slot').toBe(1);
    if (order === 'remove') await expect(p.manager.remove(id, {}, UI), 'removal waits for the pending process').rejects.toThrow('stop the swarm');
    const sending = order === 'stop-message-error' ? p.manager.send(id, { agent: 'a', message: '/text more' }, UI) : undefined;
    step.release();
    await starting;
    await stopping;
    await sending;
    await settled();
    expect(p.plain.collect.mock.calls.length, 'late process causes another collection').toBeGreaterThan(collections);
    expect(p.meta('a').collectedRuns, 'stored collection covers all runs').toBe(p.meta('a').runs);
    if (order === 'stop-message-error') expect(p.view(id), 'late error finishes the agent').toEqual({ a: 'failed error-result' });
    if (order === 'remove') expect((await p.manager.remove(id, {}, UI)).removed, 'removal follows collection and exit').toBe(true);
  });

it('lists scratch directories in the removal plan', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([agent('scratch', '/text done')]) }, UI);
  await settled();
  expect(await p.manager.removalPlan(swarmId), 'scratch directory is listed').toContainEqual(expect.objectContaining({ workspace: 'scratch', path: p.row('a').cwd }));
});

it('collects a late process after an earlier collection finishes during the stop', async () => {
  const p = probe(), start = hold(), collection = hold(), stopping = hold();
  const launch = p.runtime.launch.bind(p.runtime), stop = p.runtime.stop.bind(p.runtime);
  vi.spyOn(p.runtime, 'launch').mockImplementationOnce(async (spec) => { await start.arrive(); await launch(spec); });
  p.plain.collect.mockImplementationOnce(async () => { await collection.arrive(); return { patch: '', patchFile: '', commits: [], numstat: [], notCollected: [] }; });
  const starting = p.manager.start({ definition: swarmOf([agent('readonly')]) }, UI);
  await start.reached;
  const id = p.manager.list({}, UI)[0]!.id;
  const stopped = p.manager.stop(id, { agent: 'a' }, UI);
  await collection.reached;
  vi.spyOn(p.runtime, 'stop').mockImplementationOnce(async (session) => { await stopping.arrive(); await stop(session); });
  start.release();
  await stopping.reached;
  collection.release();
  await settled();
  stopping.release();
  await Promise.all([starting, stopped]);
  await settled();
  expect(p.plain.collect, 'late writes require a collection after the stop').toHaveBeenCalledTimes(2);
});

for (const archived of [false, true])
  it(`retains the readonly warning for saved work (archived=${archived})`, async () => {
    const p = probe();
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent('readonly', '/text first')]) }, UI);
    await settled();
    const archivedPatch = join(p.root, 'earlier.patch');
    if (archived) {
      writeFileSync(archivedPatch, 'earlier changes');
      const prepare = p.plain.prepare.getMockImplementation()!;
      p.plain.prepare.mockImplementationOnce(async (...args) => ({ ...await prepare(...args), archivedPatch }));
      p.plain.collect.mockResolvedValue({ patch: '', patchFile: '', commits: [], numstat: [], notCollected: [] });
    } else p.plain.collect.mockRejectedValue(new Error('disk error'));
    await p.manager.send(swarmId, { agent: 'a', message: '/text second' }, UI);
    await settled();
    expect(p.manager.status(swarmId, UI).warnings, 'saved changes keep their warning').toContain(`a changed files in a readonly workspace; the changes are in its stored patch${archived ? `; archived patches: ${archivedPatch}` : ''}`);
  });

for (const late of [false, true])
  it(`updates collection warnings within the quit deadline (late=${late})`, async () => {
    const p = probe(), step = hold();
    p.plain.collect.mockRejectedValue(new Error('unreadable'));
    const { swarmId } = await p.manager.start({ definition: swarmOf([agent('readonly', '/text first')]) }, UI);
    await settled();
    await p.crash();
    p.plain.collect.mockImplementationOnce(async () => { await step.arrive(); return { patch: '', patchFile: '', commits: [], numstat: [], notCollected: [] }; });
    const next = p.next();
    await step.reached;
    const quitting = next.shutdown();
    await settled();
    if (late) { p.clock.advance(3000); await quitting; }
    step.release();
    await quitting;
    await settled();
    expect(p.meta('a').collectError, 'only a collection within the quit deadline updates the row').toBe(late ? 'unreadable' : undefined);
    expect(next.status(swarmId, UI).warnings.some((text) => text.includes('could not be collected')), 'warning follows the stored collection').toBe(late);
  });

it('keeps a message received after the result during launch through an agent pause', async () => {
  const p = probe(), step = hold();
  p.runtime.holdExits = true;
  const launch = p.runtime.launch.bind(p.runtime);
  vi.spyOn(p.runtime, 'launch').mockImplementationOnce(async (spec) => { await launch(spec); await step.arrive(); });
  const starting = p.manager.start({ definition: swarmOf([agent('scratch', '/text first')]) }, UI);
  await step.reached;
  await settled();
  const id = p.manager.list({}, UI)[0]!.id;
  const sending = p.manager.send(id, { agent: 'a', message: '/text second' }, UI);
  await p.manager.interrupt(id, { agent: 'a' }, UI);
  step.release();
  await Promise.all([starting, sending]);
  p.runtime.finishExit(p.row('a').session_id!);
  p.runtime.holdExits = false;
  await settled();
  expect(p.row('a').state, 'the waiting message prevents a done ending').toBe('interrupted');
  const resume = vi.spyOn(p.runtime, 'resume');
  await p.manager.send(id, {}, UI);
  expect(resume.mock.calls[0]?.[0].firstMessage, 'resume delivers the waiting message').toBe('/text second');
});
