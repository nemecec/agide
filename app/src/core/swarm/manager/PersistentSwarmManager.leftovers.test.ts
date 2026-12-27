import { existsSync, mkdirSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SwarmEntry } from './entries';
import { hold, probe, settled, swarmOf, UI } from './managerProbe';
import { SwarmStore } from './SwarmStore';

const reader = (prompt = '/text x') => ({ name: 'a', prompt, workspace: 'readonly' });

it('removes the directory of a readonly agent after a restart when a crash came before its removal', async () => {
  const p = probe(), lost = hold();
  p.plain.collect.mockImplementationOnce(async () => (await lost.arrive(), Promise.reject(new Error('gone'))));
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await lost.reached;
  await p.crash();
  const { cwd } = p.row('a');
  const next = p.next();
  await vi.waitFor(() => expect(existsSync(cwd!), 'the directory has gone').toBe(false));
  expect((await next.results(swarmId, {}, UI)).agents[0]!.numstat, 'its changes were read before').toHaveLength(1);
  expect(p.view(swarmId), 'the agent stays done').toEqual({ a: 'done' });
  await p.crash();
  p.plain.removeReadonly.mockClear();
  p.next();
  await settled();
  expect(p.plain.removeReadonly, 'a start of the app leaves a finished swarm alone').not.toHaveBeenCalled();
  lost.release();
});

it('keeps a readonly directory whose changes it could not read until the swarm is removed', async () => {
  const p = probe();
  p.plain.collect.mockRejectedValueOnce(new Error('git took too long'));
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await vi.waitFor(() => expect(p.manager.status(swarmId, UI).state, 'the swarm ends').toBe('done'));
  await settled();
  const { cwd } = p.row('a');
  expect(existsSync(cwd!), 'the directory with the changes stays').toBe(true);
  p.plain.removeReadonly.mockRejectedValueOnce(new Error('the directory is in use'));
  expect(await p.manager.remove(swarmId, {}, UI), 'the user hears why the swarm stays').toMatchObject({ removed: false, worktrees: [{ agent: 'a', path: cwd, removed: false, note: 'kept: the directory is in use' }] });
  expect(p.row('a').cwd, 'the row still names the directory').toBe(cwd);
  expect(await p.manager.remove(swarmId, {}, UI), 'the second try removes the swarm').toMatchObject({ removed: true, worktrees: [{ agent: 'a', removed: true }] });
  expect(existsSync(cwd!), 'and the directory').toBe(false);
});

it('ends after a restart the agents of a swarm whose stop a crash cut off', async () => {
  const p = probe();
  const worker = { name: 'b', prompt: '/sleep 10000', workspace: 'worktree' };
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader('/sleep 10000'), worker, { name: 'c', prompt: '/sleep 1', workspace: 'scratch', stage: 1, dependsOn: ['a'] }]) }, UI);
  vi.spyOn(p.runtime, 'stop').mockImplementation(() => new Promise(() => undefined));
  void p.manager.stop(swarmId, {}, UI);
  vi.mocked(p.runtime.stop).mockRestore();
  expect(p.row('a').state, 'the stop has not reached the agent').toBe('running');
  await p.crash();
  const next = p.next();
  expect(p.view(swarmId), 'every agent ends for the reason of the swarm').toEqual({ a: 'stopped user', b: 'stopped user', c: 'stopped user' });
  expect((await next.results(swarmId, { agent: 'b' }, UI)).agents[0]!.numstat, 'the changes of a stopped agent are there').toHaveLength(1);
  const { cwd } = p.row('a');
  await vi.waitFor(() => expect(existsSync(cwd!), 'the readonly directory goes').toBe(false));
  await next.send(swarmId, { message: '/text more' }, UI);
  expect(p.runtime.launches, 'a resume starts no stopped agent').toHaveLength(2);
  expect(await next.remove(swarmId, {}, UI), 'the swarm can be removed').toMatchObject({ removed: true });
});

it('drops the text that waited in a swarm whose stop a crash cut off', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader('/sleep 10000')]) }, UI);
  await p.manager.interrupt(swarmId, {}, UI);
  await p.manager.send(swarmId, { agent: 'a', message: '/text before the stop' }, UI);
  p.db.exec("UPDATE swarms SET state = 'stopped', stop_reason = 'user', ended_at = updated_at");
  await p.crash();
  const next = p.next();
  expect(p.view(swarmId), 'the stop goes on').toEqual({ a: 'stopped user' });
  await next.send(swarmId, { agent: 'a', message: '/text after it' }, UI);
  await vi.waitFor(() => expect(p.view(swarmId), 'the agent answers').toEqual({ a: 'done' }));
  expect(p.starts('a').at(-1), 'the process gets the later text alone').toBe('/text after it');
});

it('ends a swarm after a restart when a crash came after its last agent', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await vi.waitFor(() => expect(p.manager.status(swarmId, UI).state, 'the swarm ends').toBe('done'));
  await p.crash();
  p.db.exec("UPDATE swarms SET state = 'running', ended_at = NULL");
  expect(p.next().status(swarmId, UI).state, 'no agent is left to resume').toBe('done');
});

for (const legacy of [false, true])
  it(`retries collection on recovery and keeps unreadable readonly work (legacy=${legacy})`, async () => {
    const p = probe();
    p.plain.collect.mockRejectedValue(new Error('cannot read changes'));
    const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
    await settled();
    const cwd = p.row('a').cwd!;
    await p.crash();
    if (legacy) p.db.exec("UPDATE swarm_agents SET result_meta = '{}'");
    p.plain.collect.mockClear();
    const next = p.next();
    await settled();
    expect(p.plain.collect, 'recovery retries unknown or failed collection').toHaveBeenCalledOnce();
    expect(existsSync(cwd), 'failed collection preserves the directory').toBe(true);
    expect(await next.removalPlan(swarmId), 'the removal plan names unsaved work').toContainEqual(expect.objectContaining({ path: cwd, state: 'changes' }));
    expect(await next.remove(swarmId, {}, UI), 'unconfirmed removal keeps unsaved work').toMatchObject({ removed: false, worktrees: [{ path: cwd, removed: false, note: 'kept: cannot read changes' }] });
    expect(existsSync(cwd), 'removal preserves the directory').toBe(true);
    expect(await next.remove(swarmId, { discardUncollected: [cwd] }, UI), 'explicit confirmation names the discarded directory').toMatchObject({ removed: true, worktrees: [{ path: cwd, removed: true, note: 'discarded with confirmation: no stored patch' }] });
    expect(p.plain.removeReadonly, 'the removal does not read the directory first').toHaveBeenCalledExactlyOnceWith('/repo', cwd, 'abc', true);
  });

it('collects an unknown legacy readonly result before cleanup', async () => {
  const p = probe();
  p.plain.collect.mockRejectedValueOnce(new Error('cut off'));
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await settled();
  const cwd = p.row('a').cwd!;
  await p.crash();
  p.db.exec("UPDATE swarm_agents SET result_meta = '{}'");
  p.plain.collect.mockClear();
  const next = p.next();
  await next.results(swarmId, {}, UI);
  await settled();
  expect(p.plain.collect, 'legacy work is collected').toHaveBeenCalledOnce();
  expect(p.meta('a').patchStored, 'the patch is stored before removal').toBe(true);
  expect(existsSync(cwd), 'collected directory can be removed').toBe(false);
});

for (const readable of [true, false])
  it(`removes incomplete readonly preparation without collecting it (readable=${readable})`, async () => {
    const p = probe();
    const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
    await settled();
    const cwd = p.row('a').cwd!;
    p.plain.prepare.mockImplementationOnce(async (_request, _previews, planned) => {
      planned!({ path: cwd });
      mkdirSync(cwd);
      throw new Error('incomplete preparation');
    });
    await p.manager.send(swarmId, { agent: 'a', message: '/text more' }, UI);
    await settled();
    p.plain.collect.mockClear();
    if (!readable) p.plain.collect.mockRejectedValue(new Error('no .git'));
    expect(await p.manager.remove(swarmId, {}, UI), 'incomplete preparation can be removed immediately').toMatchObject({ removed: true });
    expect(p.plain.collect, 'incomplete preparation cannot replace the stored result').not.toHaveBeenCalled();
    expect(existsSync(cwd), 'the planned directory is removed').toBe(false);
  });

it('keeps unsaved readonly work when confirmation names a different path', async () => {
  const p = probe();
  p.plain.collect.mockRejectedValue(new Error('cannot read changes'));
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await settled();
  const cwd = p.row('a').cwd!;
  expect(await p.manager.remove(swarmId, { discardUncollected: [`${cwd}-other`] }, UI), 'confirmation applies only to its named directory').toMatchObject({ removed: false });
  expect(existsSync(cwd), 'unconfirmed changes stay on disk').toBe(true);
});

it('lists an unreadable editing worktree as changed in the removal plan', async () => {
  const p = probe();
  const { swarmId } = await p.manager.start({ definition: swarmOf([{ ...reader(), workspace: 'worktree' }]) }, UI);
  await settled();
  Object.assign(p.plain, { hasChanges: vi.fn().mockRejectedValue(new Error('cannot inspect')) });
  expect(await p.manager.removalPlan(swarmId), 'inspection failure preserves the directory in the plan').toContainEqual(expect.objectContaining({ path: p.row('a').cwd, state: 'changes' }));
});

for (const legacy of [false, true])
  it(`retries an editing collection once per app start (legacy=${legacy})`, async () => {
    const p = probe();
    p.plain.collect.mockRejectedValue(new Error('unreadable'));
    const { swarmId } = await p.manager.start({ definition: swarmOf([{ ...reader(), workspace: 'worktree' }]) }, UI);
    await settled();
    await p.crash();
    if (legacy) p.db.exec("UPDATE swarm_agents SET result_meta = '{}'");
    p.plain.collect.mockClear();
    const next = p.next();
    await next.results(swarmId, {}, UI);
    await settled();
    expect(p.plain.collect, 'recovery attempts the retained editing directory once').toHaveBeenCalledOnce();
    expect(p.meta('a').collectError, 'the failed attempt is stored').toBe('unreadable');
  });

for (const fails of [true, false])
it(`bounds quit while recovery collection is waiting (fails=${fails})`, async () => {
  const p = probe(), step = hold();
  p.plain.collect.mockRejectedValue(new Error('unreadable'));
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await settled();
  await p.crash();
  p.plain.collect.mockImplementationOnce(async () => {
    await step.arrive();
    if (fails) throw new Error('late failure');
    return { commits: [], numstat: [], patch: '', patchFile: '', notCollected: [] };
  });
  const next = p.next();
  await step.reached;
  let ended = false;
  const quitting = next.shutdown().then(() => { ended = true; });
  await settled();
  p.clock.advance(3000);
  await settled();
  try {
    expect(ended, 'quit finishes within its wait limit while git is pending').toBe(true);
    expect(next.status(swarmId, UI).state, 'the ended swarm remains ended').toBe('done');
  } finally {
    step.release();
    await quitting;
    await settled();
  }
  expect(p.meta('a').collectError, 'late completion cannot write after shutdown').toBe('unreadable');
  expect(p.plain.removeReadonly, 'cleanup cannot remove a workspace after shutdown').not.toHaveBeenCalled();
});

it('keeps the workspace when finalization is aborted during its fallback collection', async () => {
  const p = probe(), step = hold();
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await settled();
  const manager = p.manager as unknown as { swarms: Map<string, SwarmEntry>; finalize(swarm: SwarmEntry, signal: AbortSignal, earlier: Promise<void> | undefined): Promise<void> };
  const swarm = manager.swarms.get(swarmId)!;
  const agent = swarm.agents[0]!;
  mkdirSync(agent.cwd!);
  agent.meta.patchStored = false;
  p.plain.removeReadonly.mockClear();
  const collect = p.plain.collect.getMockImplementation()!;
  p.plain.collect.mockImplementationOnce(async (...args) => { await step.arrive(); return collect(...args); });
  const resumed = new AbortController();
  const finalizing = manager.finalize(swarm, resumed.signal, undefined);
  await step.reached;
  resumed.abort();
  step.release();
  await finalizing;
  expect(p.plain.removeReadonly, 'a resume during collection prevents the following removal').not.toHaveBeenCalled();
  expect(existsSync(agent.cwd!), 'the resumed agent retains its workspace').toBe(true);
});

for (const exitAt of ['before quit', 'interrupt', 'stop'] as const)
  it(`retains late collection for recovery when the last successful agent exits at ${exitAt}`, async () => {
    const p = probe(), collection = hold(), recovered = hold();
    p.runtime.holdExits = true;
    const collect = p.plain.collect.getMockImplementation()!;
    p.plain.collect.mockImplementationOnce(async (...args) => { await collection.arrive(); return collect(...args); });
    const { swarmId } = await p.manager.start({ definition: swarmOf([{ name: 'scratch', prompt: '/text scratch', workspace: 'scratch' }, { ...reader(), stage: 1 }]) }, UI);
    await vi.waitFor(() => expect(p.runtime.heldExits(), 'scratch agent reports success').toHaveLength(1));
    p.runtime.finishExit(p.row('scratch').session_id!);
    await vi.waitFor(() => expect(p.runtime.heldExits(), 'success closes input before quit').toHaveLength(1));
    const sessionId = p.row('a').session_id!;
    const cwd = p.row('a').cwd!;
    const inputs = String(p.meta('a')['inputsDir']);
    if (exitAt === 'before quit') p.runtime.finishExit(sessionId);
    else {
      const original = p.runtime[exitAt].bind(p.runtime);
      vi.spyOn(p.runtime, exitAt).mockImplementation(async (id) => {
        p.runtime.finishExit(id);
        if (exitAt === 'stop') await original(id);
      });
    }
    const quitting = p.manager.shutdown();
    await collection.reached;
    await settled();
    p.clock.advance(3000);
    await quitting;
    const row = p.row('a');
    expect(row.state, 'the successful exit is stored during quit').toBe('done');
    collection.release();
    await settled();
    expect(p.row('a'), 'late collection does not update the stored row').toEqual(row);
    expect(p.plain.removeReadonly, 'closed finalization starts no readonly removal').not.toHaveBeenCalled();
    expect(p.plain.removeScratchAndInputs, 'closed finalization starts no scratch or inputs removal').not.toHaveBeenCalled();
    expect(existsSync(cwd), 'recovery can find the readonly directory').toBe(true);
    expect(existsSync(inputs), 'inputs remain available').toBe(true);
    expect(existsSync(p.row('scratch').cwd!), 'scratch directory remains available').toBe(true);
    p.plain.collect.mockImplementationOnce(async (...args) => { await recovered.arrive(); return collect(...args); });
    const next = p.next();
    await recovered.reached;
    expect(existsSync(cwd), 'recovery waits for the repeated collection before removal').toBe(true);
    recovered.release();
    await vi.waitFor(() => expect(existsSync(cwd), 'recovery removes the collected directory').toBe(false));
    expect(p.meta('a').patchStored, 'recovery stores the successful collection').toBe(true);
    expect((await next.results(swarmId, { agent: 'a' }, UI)).agents[0]!.numstat, 'recovered changes are visible').toHaveLength(1);
  });

for (const closeAt of ['during fallback', 'before finalization'] as const)
  it(`keeps a directory when quit occurs ${closeAt} with a separate cleanup signal`, async () => {
    const p = probe(), collection = hold();
    const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
    await settled();
    const manager = p.manager as unknown as { swarms: Map<string, SwarmEntry>; finalize(swarm: SwarmEntry, signal: AbortSignal, earlier: Promise<void> | undefined): Promise<void> };
    const swarm = manager.swarms.get(swarmId)!;
    const agent = swarm.agents[0]!;
    mkdirSync(agent.cwd!);
    agent.meta.patchStored = false;
    p.plain.removeReadonly.mockClear();
    const collect = p.plain.collect.getMockImplementation()!;
    p.plain.collect.mockImplementationOnce(async (...args) => { await collection.arrive(); return collect(...args); });
    if (closeAt === 'before finalization') await p.manager.shutdown();
    const finalizing = manager.finalize(swarm, new AbortController().signal, undefined);
    await collection.reached;
    if (closeAt === 'during fallback') {
      const quitting = p.manager.shutdown();
      await settled();
      p.clock.advance(3000);
      await quitting;
    }
    collection.release();
    await finalizing;
    expect(p.plain.removeReadonly, 'closed fallback starts no removal').not.toHaveBeenCalled();
    expect(existsSync(agent.cwd!), 'late fallback leaves the directory for recovery').toBe(true);
    const next = p.next();
    await next.results(swarmId, {}, UI);
    await vi.waitFor(() => expect(existsSync(agent.cwd!), 'recovery collects and removes the retained directory').toBe(false));
    expect(p.meta('a').patchStored, 'recovery persists collection before removal').toBe(true);
  });

it.each(['succeeds', 'fails'])('a clean-up that %s after the quit writes nothing to the store', async (end) => {
  const p = probe(), removal = hold();
  p.plain.removeReadonly.mockImplementationOnce(async () => { await removal.arrive(); if (end === 'fails') throw new Error('cannot remove'); });
  await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await removal.reached;
  const quitting = p.manager.shutdown();
  await settled();
  p.clock.advance(3000);
  await quitting;
  const save = vi.spyOn(SwarmStore.prototype, 'saveSwarm');
  onTestFinished(() => save.mockRestore());
  removal.release();
  await settled();
  expect(save, 'the database can be closed by then').not.toHaveBeenCalled();
});

it('lets an existing removal finish across quit without starting the next removal', async () => {
  const p = probe(), removal = hold();
  const remove = p.plain.removeReadonly.getMockImplementation()!;
  p.plain.removeReadonly.mockImplementationOnce(async (...args) => { await removal.arrive(); return remove(...args); });
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader(), { ...reader(), name: 'b' }]) }, UI);
  await removal.reached;
  const quitting = p.manager.shutdown();
  await settled();
  p.clock.advance(3000);
  await quitting;
  removal.release();
  await settled();
  expect(p.plain.removeReadonly, 'quit starts no further removal').toHaveBeenCalledOnce();
  expect(existsSync(p.row('a').cwd!), 'the removal already running finishes').toBe(false);
  expect(existsSync(p.row('b').cwd!), 'the next directory stays for recovery').toBe(true);
  const next = p.next();
  await next.results(swarmId, {}, UI);
  await vi.waitFor(() => expect(existsSync(p.row('b').cwd!), 'recovery removes the remaining collected directory').toBe(false));
});

it('keeps uncollected nested work with its warning and removes both after a clean collection', async () => {
  const p = probe();
  p.plain.collect.mockResolvedValue({ commits: [], numstat: [], patch: '', patchFile: '', notCollected: ['nested'] });
  const { swarmId } = await p.manager.start({ definition: swarmOf([reader()]) }, UI);
  await settled();
  const cwd = p.row('a').cwd!;
  for (const message of ['/text again', '/text check']) {
    await p.manager.send(swarmId, { agent: 'a', message }, UI);
    await settled();
    expect(existsSync(cwd), 'nested work keeps its directory').toBe(true);
    const warnings = p.manager.status(swarmId, UI).warnings.filter(warning => warning.includes('nested repository'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(JSON.stringify(cwd));
    expect(p.plain.removeReadonly).not.toHaveBeenCalled();
  }
  p.plain.collect.mockResolvedValue({ commits: [], numstat: [], patch: '', patchFile: '', notCollected: [] });
  await p.manager.send(swarmId, { agent: 'a', message: '/text clean' }, UI);
  await settled();
  expect(existsSync(cwd), 'a clean collection permits removal').toBe(false);
  expect(p.manager.status(swarmId, UI).warnings.filter(warning => warning.includes('nested repository'))).toEqual([]);
});
