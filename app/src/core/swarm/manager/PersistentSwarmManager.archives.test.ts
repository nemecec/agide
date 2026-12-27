import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { expect, it, vi } from 'vitest';
import { probe, swarmOf, UI } from './managerProbe';

it('names archived patches in the warning and resume message and restores their input copies', async () => {
  const p = probe();
  const patch = join(p.root, 'reader-earlier.patch');
  writeFileSync(patch, 'earlier changes');
  const prepare = p.plain.prepare.getMockImplementation()!;
  p.plain.prepare.mockImplementation(async (...args) => ({ ...await prepare(...args), archivedPatch: patch }));
  const { swarmId } = await p.manager.start({ definition: swarmOf([{ name: 'reader', prompt: '/text done', workspace: 'readonly' }]) }, UI);
  await vi.waitFor(() => expect(p.manager.status(swarmId, UI).state, 'the first run ends').toBe('done'));
  expect(p.manager.status(swarmId, UI).warnings.join('\n'), 'warning names the retained archive').toContain(patch);
  p.plain.prepare.mockImplementation(prepare);
  await p.manager.send(swarmId, { agent: 'reader', message: '/text resumed' }, UI);
  await vi.waitFor(() => expect(p.runtime.launches, 'the next process starts').toHaveLength(2));
  const launch = p.runtime.launches[1]!;
  expect(launch.firstMessage, 'the resumed agent learns the archive name').toContain(patch);
  expect(readFileSync(join(launch.addDirs[0]!, basename(patch)), 'utf8'), 'replacement inputs hold the earlier bytes').toBe('earlier changes');
});

it('starts an agent whose archived patches are partly gone, and names the ones that are left', async () => {
  const p = probe();
  const patches = ['reader.earlier.patch', 'reader.earlier.patch-saved'].map((name) => join(p.root, name));
  for (const patch of patches) writeFileSync(patch, 'earlier changes');
  const prepare = p.plain.prepare.getMockImplementation()!;
  for (const archivedPatch of patches) p.plain.prepare.mockImplementationOnce(async (...args) => ({ ...await prepare(...args), archivedPatch }));
  const { swarmId } = await p.manager.start({ definition: swarmOf([{ name: 'reader', prompt: '/text done', workspace: 'readonly' }]) }, UI);
  const done = (runs: number) => vi.waitFor(() => { expect(p.runtime.launches, 'the process starts').toHaveLength(runs); expect(p.manager.status(swarmId, UI).state, 'the run ends').toBe('done'); });
  await done(1);
  await p.manager.send(swarmId, { agent: 'reader', message: '/text second' }, UI);
  await done(2);
  expect(p.meta('reader')['archivedPatches'], 'both archives are in the row').toEqual(patches);
  rmSync(patches[0]!);
  await p.manager.send(swarmId, { agent: 'reader', message: '/text third' }, UI);
  await done(3);
  const { firstMessage, addDirs } = p.runtime.launches[2]!;
  expect(firstMessage, 'the message names the archive that exists').toContain(`Archived patches: ${patches[1]}.`);
  expect(existsSync(join(addDirs[0]!, basename(patches[1]!))), 'its copy is in the inputs').toBe(true);
  expect(p.meta('reader')['archivedPatches'], 'the row forgets the archive that is gone').toEqual([patches[1]]);
  rmSync(patches[1]!);
  await p.manager.send(swarmId, { agent: 'reader', message: '/text fourth' }, UI);
  await done(4);
  expect(p.runtime.launches[3]!.firstMessage, 'nothing is archived').toBe('/text fourth');
});
