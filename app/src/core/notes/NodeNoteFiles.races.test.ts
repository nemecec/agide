import { mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { NodeNoteFiles } from './NodeNoteFiles';

let root: string;
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'note-save-race-'))); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const files = (beforeRename?: () => Promise<void>) => new NodeNoteFiles({ layout: () => ({ home: join(root, 'home'), protectedPaths: [], fileNoteDirs: [] }), ...(beforeRename === undefined ? {} : { beforeRename }) });

it.each(['edit', 'edit of the same size and time', 'delete', 'replace'] as const)('preserves an external %s during temporary-file preparation', async (kind) => {
  const path = join(root, 'note.md');
  await writeFile(path, 'original');
  await utimes(path, 1700000000, 1700000000);
  const initial = await files().read(path);
  if (!initial.ok) throw new Error('fixture read failed');
  const writer = files(async () => {
    if (kind === 'delete') await rm(path);
    else if (kind === 'edit') await writeFile(path, 'external');
    else if (kind === 'edit of the same size and time') { await writeFile(path, 'altered!'); await utimes(path, 1700000000, 1700000000); }
    else {
      await writeFile(join(root, 'replacement'), 'original');
      await utimes(join(root, 'replacement'), 1700000000, 1700000000);
      await rename(join(root, 'replacement'), path);
    }
  });
  expect(await writer.write(path, 'mine', { overwrite: true, expected: initial.stamp }), 'the external change is returned to the caller').toEqual({ ok: false, reason: kind === 'delete' ? 'missing' : 'conflict' });
  expect(await readdir(root), 'the temporary file is removed').toEqual(kind === 'delete' ? [] : ['note.md']);
  if (kind !== 'delete') expect(await readFile(path, 'utf8'), 'external contents survive').toBe(kind === 'edit' ? 'external' : kind === 'replace' ? 'original' : 'altered!');
});

it('serializes competing saves through canonical directory aliases', async () => {
  const path = join(root, 'note.md');
  await writeFile(path, 'original');
  await symlink(root, join(root, 'alias'));
  const initial = await files().read(path);
  if (!initial.ok) throw new Error('fixture read failed');
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let preparations = 0;
  const writer = files(async () => { preparations += 1; if (preparations === 1) { entered(); await gate; } });
  const first = writer.write(path, 'first', { overwrite: true, expected: initial.stamp });
  await ready;
  const second = writer.write(join(root, 'alias', 'note.md'), 'second', { overwrite: true, expected: initial.stamp });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const beforeRelease = preparations;
  release();
  const results = await Promise.all([first, second]);
  expect(beforeRelease, 'the competing save waits before preparing its temporary file').toBe(1);
  expect(results[0].ok, 'the first save succeeds').toBe(true);
  expect(results[1], 'the waiting save checks the updated contents').toEqual({ ok: false, reason: 'conflict' });
  expect(await readFile(path, 'utf8'), 'the successful save remains').toBe('first');
});
