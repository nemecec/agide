import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileTreeHash, folderTreeHash } from '../treeHash';
import { hashStoredFolder, lockFolder, readRegularFile, removeTree } from './storeFiles';

/**
 * A test can make the next directory listing fail with an error of its own, and make an open file report another size than it has,
 * to see how many bytes a read asks for.
 */
const faults = vi.hoisted(() => ({
  readdir: undefined as Error | undefined,
  reportedSize: undefined as number | undefined,
  piece: undefined as number | undefined,
  asked: 0,
  unbounded: 0,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = (async (...args: Parameters<typeof original.readdir>) => {
    if (faults.readdir !== undefined) throw faults.readdir;
    return original.readdir(...args);
  }) as typeof original.readdir;
  const open = (async (...args: Parameters<typeof original.open>) => {
    const handle = await original.open(...args);
    if (faults.reportedSize === undefined) return handle;
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'stat') {
          return async () => {
            const stat = await target.stat();
            return { isFile: () => stat.isFile(), size: faults.reportedSize, dev: stat.dev, ino: stat.ino };
          };
        }
        if (key === 'read') {
          return (...readArgs: unknown[]) => {
            if (faults.piece !== undefined) readArgs[2] = Math.min(readArgs[2] as number, faults.piece);
            faults.asked += readArgs[2] as number;
            return (target.read as (...args: unknown[]) => unknown)(...readArgs);
          };
        }
        if (key === 'readFile') {
          return (...readArgs: unknown[]) => {
            faults.unbounded += 1;
            return (target.readFile as (...args: unknown[]) => unknown)(...readArgs);
          };
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof original.open;
  return { ...original, readdir, open };
});

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agide-ext-files-'));
});
afterEach(async () => {
  faults.readdir = undefined;
  faults.reportedSize = undefined;
  faults.piece = undefined;
  faults.asked = 0;
  faults.unbounded = 0;
  await removeTree(base);
});

const put = (relative: string, text: string): void => {
  const path = join(base, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};
const modeOf = (relative: string): number => lstatSync(join(base, relative)).mode & 0o777;
const rootOf = (text: string): Buffer => fileTreeHash(Buffer.from(text));
const LIMITS = { maxFiles: 10, maxBytes: 1000 };

describe('readRegularFile', () => {
  it('reads a regular file up to the limit, an empty file included, and refuses a file one byte over it', async () => {
    put('a.js', 'twelve bytes');
    put('empty.js', '');
    expect((await readRegularFile(join(base, 'a.js'), 12))?.toString(), 'a file of exactly the limit').toBe('twelve bytes');
    expect((await readRegularFile(join(base, 'empty.js'), 0))?.length, 'an empty file with no room').toBe(0);
    expect(await readRegularFile(join(base, 'a.js'), 11), 'one byte over').toBeUndefined();
  });

  it('answers undefined for a directory and for a FIFO, and does not follow a link', async () => {
    put('real.js', 'x');
    mkdirSync(join(base, 'dir'));
    execFileSync('/usr/bin/mkfifo', [join(base, 'pipe')]);
    symlinkSync(join(base, 'real.js'), join(base, 'link.js'));
    expect(await readRegularFile(join(base, 'dir'), 100), 'a directory').toBeUndefined();
    expect(await readRegularFile(join(base, 'pipe'), 100), 'a FIFO that nothing writes to').toBeUndefined();
    await expect(readRegularFile(join(base, 'link.js'), 100), 'a link is refused with an error and not read').rejects.toThrow();
  });

  it('answers undefined for a file that is not the one expected, by its inode and by its device, and reads the one that is', async () => {
    put('a.js', 'abc');
    const { dev, ino } = statSync(join(base, 'a.js'));
    expect((await readRegularFile(join(base, 'a.js'), 100, { dev, ino }))?.toString(), 'the file that was looked at').toBe('abc');
    expect(await readRegularFile(join(base, 'a.js'), 100, { dev, ino: ino + 1 }), 'another inode').toBeUndefined();
    expect(await readRegularFile(join(base, 'a.js'), 100, { dev: dev + 1, ino }), 'another device').toBeUndefined();
  });

  it('asks for at most one byte more than the size the open file reports, and refuses a file that has more', async () => {
    put('big.js', 'x'.repeat(500));
    faults.reportedSize = 0;
    expect(await readRegularFile(join(base, 'big.js'), 100), 'a file that reports no size and has bytes').toBeUndefined();
    expect(faults.asked, 'the read asks for one byte at most, whatever the file holds').toBeLessThanOrEqual(1);
    expect(faults.unbounded, 'and never reads the file without a bound').toBe(0);
    faults.reportedSize = 40;
    faults.asked = 0;
    expect(await readRegularFile(join(base, 'big.js'), 100), 'a file that has more than it reported').toBeUndefined();
    expect(faults.asked, 'at most the reported size and one byte').toBeLessThanOrEqual(41);
    expect(faults.unbounded, 'never reads without a bound').toBe(0);
  });

  it('reads a file that the system hands out in pieces until it has all of it', async () => {
    put('pieces.js', 'twelve bytes');
    faults.reportedSize = 12;
    faults.piece = 5;
    expect((await readRegularFile(join(base, 'pieces.js'), 100))?.toString(), 'the whole file').toBe('twelve bytes');
  });

  it('refuses a file that holds fewer bytes than its size said, and accepts one of exactly that size', async () => {
    put('small.js', 'x'.repeat(10));
    faults.reportedSize = 20;
    expect(await readRegularFile(join(base, 'small.js'), 100), 'a file that is smaller than it reported').toBeUndefined();
    faults.reportedSize = 10;
    expect((await readRegularFile(join(base, 'small.js'), 100))?.length, 'a file of the size it reported').toBe(10);
  });
});

describe('lockFolder and removeTree', () => {
  it('makes files read-only (0444) and directories 0555, the folder itself included', async () => {
    put('v/a.js', 'a');
    put('v/sub/deep/b.js', 'b');
    await lockFolder(join(base, 'v'));
    expect(modeOf('v/a.js'), 'a file').toBe(0o444);
    expect(modeOf('v/sub/deep/b.js'), 'a nested file').toBe(0o444);
    expect(modeOf('v/sub/deep'), 'a nested directory').toBe(0o555);
    expect(modeOf('v/sub'), 'a directory').toBe(0o555);
    expect(modeOf('v'), 'the folder').toBe(0o555);
  });

  it('removes a locked folder, a link without following it, and a path that is not there', async () => {
    put('v/a.js', 'a');
    put('v/sub/b.js', 'b');
    put('outside/keep.txt', 'keep');
    symlinkSync(join(base, 'outside'), join(base, 'v', 'sub', 'link'));
    await lockFolder(join(base, 'v'));
    await removeTree(join(base, 'v'));
    expect(existsSync(join(base, 'v')), 'the folder is gone').toBe(false);
    expect(readFileSync(join(base, 'outside', 'keep.txt'), 'utf8'), 'what the link pointed at is untouched').toBe('keep');
    await expect(removeTree(join(base, 'never-there')), 'a missing path').resolves.toBeUndefined();
  });

  it('removes a link that is the path itself and leaves its target', async () => {
    put('outside/keep.txt', 'keep');
    symlinkSync(join(base, 'outside'), join(base, 'link'));
    await removeTree(join(base, 'link'));
    expect(existsSync(join(base, 'link')), 'the link is gone').toBe(false);
    expect(existsSync(join(base, 'outside', 'keep.txt')), 'the target stays').toBe(true);
  });

  it('passes on an error other than a missing path', async () => {
    put('locked/x.js', 'x');
    chmodSync(join(base, 'locked'), 0o000);
    try {
      await expect(removeTree(join(base, 'locked', 'x.js')), 'a path that cannot be looked at').rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(join(base, 'locked'), 0o700);
    }
  });

  it('removes a file that is read-only', async () => {
    put('a.js', 'a');
    chmodSync(join(base, 'a.js'), 0o444);
    await removeTree(join(base, 'a.js'));
    expect(existsSync(join(base, 'a.js')), 'the file is gone').toBe(false);
  });
});

describe('hashStoredFolder', () => {
  it('is the tree hash of the files, whatever order they were written in', async () => {
    put('v/b.js', 'b');
    put('v/a/c.js', 'c');
    put('v/a.js', 'a');
    const expected = folderTreeHash([
      { path: 'a.js', root: rootOf('a') },
      { path: 'b.js', root: rootOf('b') },
      { path: 'a/c.js', root: rootOf('c') },
    ]);
    expect(await hashStoredFolder(join(base, 'v'), LIMITS), 'the hash').toBe(expected);
  });

  it('counts a source map or a fingerprint that was added later, since the record covers every file of the folder', async () => {
    put('v/a.js', 'a');
    const before = await hashStoredFolder(join(base, 'v'), LIMITS);
    put('v/a.js.map', '{}');
    expect(await hashStoredFolder(join(base, 'v'), LIMITS), 'a source map changes the hash').not.toBe(before);
  });

  it('changes with a file\'s content, a file\'s name and an added file, and not with an added empty directory', async () => {
    put('v/a.js', 'a');
    const original = await hashStoredFolder(join(base, 'v'), LIMITS);
    writeFileSync(join(base, 'v', 'a.js'), 'changed');
    expect(await hashStoredFolder(join(base, 'v'), LIMITS), 'content').not.toBe(original);
    writeFileSync(join(base, 'v', 'a.js'), 'a');
    mkdirSync(join(base, 'v', 'empty'));
    expect(await hashStoredFolder(join(base, 'v'), LIMITS), 'an empty directory holds no file').toBe(original);
  });

  it('is undefined for a folder that is missing, a folder that is a link, and a file in place of the folder', async () => {
    put('real/a.js', 'a');
    symlinkSync(join(base, 'real'), join(base, 'link'));
    expect(await hashStoredFolder(join(base, 'nothing'), LIMITS), 'missing').toBeUndefined();
    expect(await hashStoredFolder(join(base, 'link'), LIMITS), 'a link to a folder').toBeUndefined();
    expect(await hashStoredFolder(join(base, 'real', 'a.js'), LIMITS), 'a file').toBeUndefined();
  });

  it('is undefined for a folder that holds a link, a link to a file, a FIFO or a file whose name has a control character', async () => {
    put('outside.txt', 'x');
    put('l/a.js', 'a');
    symlinkSync(join(base, 'outside.txt'), join(base, 'l', 'link.js'));
    expect(await hashStoredFolder(join(base, 'l'), LIMITS), 'a link to a file').toBeUndefined();
    put('d/a.js', 'a');
    symlinkSync(join(base, 'l'), join(base, 'd', 'dirlink'));
    expect(await hashStoredFolder(join(base, 'd'), LIMITS), 'a link to a directory').toBeUndefined();
    put('f/a.js', 'a');
    execFileSync('/usr/bin/mkfifo', [join(base, 'f', 'pipe')]);
    expect(await hashStoredFolder(join(base, 'f'), LIMITS), 'a FIFO').toBeUndefined();
    put('c/a.js', 'a');
    writeFileSync(join(base, 'c', 'line\nbreak.js'), 'x');
    expect(await hashStoredFolder(join(base, 'c'), LIMITS), 'a control character in a name').toBeUndefined();
  });

  it('lets an error that is neither a system error nor a refusal pass, since that is a fault of the program and not a folder that fails to match', async () => {
    put('v/a.js', 'a');
    faults.readdir = new Error('not a system error');
    await expect(hashStoredFolder(join(base, 'v'), LIMITS), 'the error').rejects.toThrow('not a system error');
  });

  it('is undefined for more files or more bytes than the limits and for a tree that is too deep', async () => {
    for (let index = 0; index <= LIMITS.maxFiles; index += 1) put(`many/f${index}.js`, 'x');
    expect(await hashStoredFolder(join(base, 'many'), LIMITS), 'one file more than the limit').toBeUndefined();
    put('big/a.js', 'x'.repeat(LIMITS.maxBytes + 1));
    expect(await hashStoredFolder(join(base, 'big'), LIMITS), 'one byte more than the limit').toBeUndefined();
    put(`deep/${Array.from({ length: 40 }, () => 'd').join('/')}/a.js`, 'x');
    expect(await hashStoredFolder(join(base, 'deep'), { maxFiles: 100, maxBytes: 1000 }), 'a tree of forty levels').toBeUndefined();
  });

  it('accepts exactly the limits', async () => {
    for (let index = 0; index < LIMITS.maxFiles; index += 1) put(`ok/f${index}.js`, 'x'.repeat(100));
    expect(await hashStoredFolder(join(base, 'ok'), LIMITS), 'ten files of a hundred bytes').toMatch(/^[0-9a-f]{64}$/);
  });

  it('is undefined for a file that cannot be read', async () => {
    put('v/a.js', 'a');
    chmodSync(join(base, 'v', 'a.js'), 0o000);
    expect(await hashStoredFolder(join(base, 'v'), LIMITS), 'a file with no read permission').toBeUndefined();
    chmodSync(join(base, 'v', 'a.js'), 0o644);
    expect(statSync(join(base, 'v', 'a.js')).isFile(), 'the file is there').toBe(true);
  });
});
