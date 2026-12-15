import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDirs, removeTrees, tempDir } from './tempTrees';

const bases: string[] = [];
const scratch = (): string => {
  const base = mkdtempSync(join(tmpdir(), 'temp-trees-'));
  bases.push(base);
  return base;
};
afterEach(() => removeTrees(...bases.splice(0)));

/** A tree like a Go module cache has: files and directories without a write bit. */
function readOnlyTree(root: string): string {
  mkdirSync(join(root, 'mod', 'inner'), { recursive: true });
  writeFileSync(join(root, 'mod', 'inner', 'f'), 'x');
  chmodSync(join(root, 'mod', 'inner', 'f'), 0o444);
  chmodSync(join(root, 'mod', 'inner'), 0o555);
  chmodSync(join(root, 'mod'), 0o555);
  return join(root, 'mod');
}

describe('removeTrees', () => {
  it('removes a tree whose directories have no write bit', () => {
    const tree = readOnlyTree(scratch());
    removeTrees(tree);
    expect(existsSync(tree), 'the read-only tree is gone').toBe(false);
  });

  it('leaves what a link points at alone', () => {
    const base = scratch();
    const outside = readOnlyTree(join(base, 'outside'));
    mkdirSync(join(base, 'tree'));
    symlinkSync(outside, join(base, 'tree', 'link'));
    removeTrees(join(base, 'tree'));
    expect([existsSync(join(base, 'tree')), existsSync(join(outside, 'inner', 'f')), lstatSync(outside).mode & 0o777], 'the tree is gone, the target keeps its files and its mode').toEqual([false, true, 0o555]);
  });

  it('takes a missing path and an undefined path as nothing to remove', () => {
    expect(() => removeTrees(join(scratch(), 'never-there'), undefined), 'a missing path and undefined are accepted').not.toThrow();
  });

  it('removes a link and leaves its target alone when the path ends in a slash', () => {
    const base = scratch();
    const target = join(base, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'kept'), 'x');
    symlinkSync(target, join(base, 'link'));
    removeTrees(`${join(base, 'link')}/`);
    expect([existsSync(join(target, 'kept')), lstatSync(join(base, 'link'), { throwIfNoEntry: false })], 'the target keeps its file and the link is gone').toEqual([true, undefined]);
  });

  it.skipIf(process.getuid?.() === 0)('tries every path and throws the failure of the one that stays', () => {
    const base = scratch();
    const locked = join(base, 'locked');
    mkdirSync(join(locked, 'stays'), { recursive: true });
    mkdirSync(join(base, 'other'));
    chmodSync(locked, 0o555);
    try {
      expect(() => removeTrees(join(locked, 'stays'), join(base, 'other')), 'the directory below a read-only parent cannot be unlinked').toThrow(/EACCES/);
      expect(existsSync(join(base, 'other')), 'the path after the failed one is removed').toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe('tempDir and removeTempDirs', () => {
  it('names the directory by its label and removes it, read-only content included, once', () => {
    const first = tempDir('temp-trees-first');
    const second = tempDir('temp-trees-second');
    readOnlyTree(first);
    expect([basename(first).startsWith('agide-temp-trees-first-'), existsSync(first), existsSync(second)], 'both exist and the first carries its label').toEqual([true, true, true]);
    removeTempDirs();
    expect([existsSync(first), existsSync(second)], 'both are removed').toEqual([false, false]);
    expect(() => removeTempDirs(), 'a second call has nothing to remove').not.toThrow();
  });
});
