import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileWatches } from './FileWatches';
import { NodeDirectoryWatcher } from './NodeDirectoryWatcher';

/** A temporary directory on the real disk and the platform's watcher: the events themselves are what the fake watchers cannot show. */

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'file-watch-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'a.ts'), 'one\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Repeats the change until the watch reports it: a watch that has just started on macOS may miss a change made at once. */
const changeUntilSeen = async (change: () => void, seen: () => boolean, ms = 8_000): Promise<boolean> => {
  const end = Date.now() + ms;
  while (!seen() && Date.now() < end) {
    change();
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return seen();
};

describe('NodeDirectoryWatcher with the file system', () => {
  it('reports a write, and an atomic save by rename, to the watch of the file', async () => {
    const changed: string[] = [];
    const watches = new FileWatches({ watcher: new NodeDirectoryWatcher(), onChange: (token) => changed.push(token), debounceMs: 20 });
    watches.start('a', () => Promise.resolve({ directory: join(dir, 'src'), name: 'a.ts' }));
    await watches.ready('a');
    expect(await changeUntilSeen(() => appendFileSync(join(dir, 'src', 'a.ts'), 'two\n'), () => changed.length > 0), 'an append is seen').toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    changed.length = 0;
    const atomicSave = (): void => {
      writeFileSync(join(dir, 'src', 'a.ts.tmp'), 'three\n');
      renameSync(join(dir, 'src', 'a.ts.tmp'), join(dir, 'src', 'a.ts'));
    };
    expect(await changeUntilSeen(atomicSave, () => changed.length > 0), 'an atomic save is seen after the rename replaced the file').toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 150));
    changed.length = 0;
    expect(await changeUntilSeen(() => appendFileSync(join(dir, 'src', 'a.ts'), 'four\n'), () => changed.length > 0), 'the watch still works after the atomic save').toBe(true);
    watches.dispose();
  });

  it('survives the removal of the watched directory and closes without throwing', async () => {
    const watcher = new NodeDirectoryWatcher();
    const heard: (string | null)[] = [];
    const watch = watcher.watch(join(dir, 'src'), (name) => heard.push(name));
    rmSync(join(dir, 'src'), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => watch.close(), 'closing a watch whose directory is gone').not.toThrow();
  });

  it('refuses a directory that does not exist when the watch is asked for', () => {
    expect(() => new NodeDirectoryWatcher().watch(join(dir, 'missing'), () => undefined), 'no such directory').toThrow();
  });
});
