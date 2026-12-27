import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { expect, it, vi, onTestFinished } from 'vitest';
import type { Git } from './git';
import { SwarmWorkspaces } from './SwarmWorkspaces';

it('ignores empty and missing own patches and keeps separate copies of every conflict', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-archives-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const git = { addWorktree: vi.fn(async (_repo: string, path: string) => { mkdirSync(path, { recursive: true }); }), applyPatch: vi.fn(async () => false), patchPaths: vi.fn(async () => ['file']), recordedDirectory: vi.fn(async () => undefined) };
  const workspaces = new SwarmWorkspaces({ git: git as unknown as Git, dataRoot: join(root, 'data'), worktreeBase: join(root, 'wt'), appRoot: join(root, 'app') });
  const ownPatch = join(root, 'own.patch');
  const request = { swarmId: 'abc', name: 'reader', workspace: 'readonly' as const, repoPath: '/repo', baseCommit: 'base', ownPatch };
  writeFileSync(ownPatch, 'first');
  const first = await workspaces.prepare(request);
  writeFileSync(ownPatch, 'second');
  const second = await workspaces.prepare(request);
  expect(second.archivedPatch, 'each archive has a distinct path').not.toBe(first.archivedPatch);
  expect(first.archivedPatch, 'agent patch names cannot collide with archives').not.toBe(workspaces.patchPath('abc', 'reader-earlier'));
  writeFileSync(ownPatch, '');
  const empty = await workspaces.prepare(request);
  expect(empty.archivedPatch, 'empty patch is not a conflict').toBeUndefined();
  expect(git.applyPatch, 'empty patch is never passed to git').toHaveBeenCalledTimes(2);
  expect(readFileSync(join(first.inputsDir, basename(first.archivedPatch!)), 'utf8'), 'first input copy survives later runs').toBe('first');
  expect(readFileSync(join(second.inputsDir, basename(second.archivedPatch!)), 'utf8'), 'second input copy names its archive').toBe('second');
  rmSync(ownPatch);
  expect((await workspaces.prepare(request)).archivedPatch, 'missing patch does not block the next start').toBeUndefined();
});

it('keeps the archive of an agent beside the patch of a dependency whose name looks like it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swarm-archives-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const git = { addWorktree: vi.fn(async (_repo: string, path: string) => { mkdirSync(path, { recursive: true }); }), applyPatch: vi.fn(async () => false), patchPaths: vi.fn(async () => ['file']), recordedDirectory: vi.fn(async () => undefined), commitAll: vi.fn(async () => 'base') };
  const workspaces = new SwarmWorkspaces({ git: git as unknown as Git, dataRoot: join(root, 'data'), worktreeBase: join(root, 'wt'), appRoot: join(root, 'app') });
  mkdirSync(workspaces.swarmDir('abc'), { recursive: true });
  const dependencies = ['reader-earlier', 'reader-earlier-patch'];
  for (const name of dependencies) writeFileSync(workspaces.patchPath('abc', name), `work of ${name}`);
  const ownPatch = workspaces.patchPath('abc', 'reader');
  writeFileSync(ownPatch, 'own earlier changes');
  const { inputsDir, archivedPatch } = await workspaces.prepare({ swarmId: 'abc', name: 'reader', workspace: 'readonly', repoPath: '/repo', baseCommit: 'base', ownPatch }, dependencies.map((agent) => ({ agent, patchFile: workspaces.patchPath('abc', agent) })));
  for (const name of dependencies) expect(readFileSync(join(inputsDir, `${name}.patch`), 'utf8'), 'the conflict names a file with the work of the dependency').toBe(`work of ${name}`);
  expect(readFileSync(join(inputsDir, basename(archivedPatch!)), 'utf8'), 'the archive has a file of its own').toBe('own earlier changes');
});
