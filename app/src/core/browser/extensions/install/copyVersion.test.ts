import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionError } from '../types';
import { fileTreeHash } from '../treeHash';
import { copyVersionFolder } from './copyVersion';
import { MAX_FOLDER_DEPTH, removeTree } from './storeFiles';
import { MAX_VERIFIED_CONTENTS_BYTES } from './verifiedContents';

/**
 * A test can change the folder while the walk runs, at the point between two of its steps that it names, without any timing: before
 * a directory is listed, before a path is looked at, before a file is opened, and in what the look at a path or at an open file
 * answers.
 */
const hooks = vi.hoisted(() => ({
  beforeReaddir: undefined as ((path: string) => void) | undefined,
  beforeLstat: undefined as ((path: string, call: number) => void) | undefined,
  beforeOpen: undefined as ((path: string) => void) | undefined,
  lstat: undefined as ((path: string, stat: Stats, call: number) => Stats) | undefined,
  handleStat: undefined as ((path: string, stat: Stats) => Stats) | undefined,
  lstatCalls: new Map<string, number>(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = (async (...args: Parameters<typeof original.readdir>) => {
    hooks.beforeReaddir?.(String(args[0]));
    return original.readdir(...args);
  }) as typeof original.readdir;
  const lstat = (async (...args: Parameters<typeof original.lstat>) => {
    const path = String(args[0]);
    const call = (hooks.lstatCalls.get(path) ?? 0) + 1;
    hooks.lstatCalls.set(path, call);
    hooks.beforeLstat?.(path, call);
    const stat = (await original.lstat(...args)) as Stats;
    return hooks.lstat === undefined ? stat : hooks.lstat(path, stat, call);
  }) as typeof original.lstat;
  const open = (async (...args: Parameters<typeof original.open>) => {
    const path = String(args[0]);
    hooks.beforeOpen?.(path);
    const handle = await original.open(...args);
    if (hooks.handleStat === undefined) return handle;
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'stat') return async () => hooks.handleStat!(path, await target.stat());
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof original.open;
  return { ...original, readdir, lstat, open };
});

let base: string;
let source: string;
let staging: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'agide-ext-copy-'));
  source = join(base, 'source');
  staging = join(base, 'staging');
  mkdirSync(source);
  mkdirSync(staging, { mode: 0o700 });
});
afterEach(async () => {
  hooks.beforeReaddir = undefined;
  hooks.beforeLstat = undefined;
  hooks.beforeOpen = undefined;
  hooks.lstat = undefined;
  hooks.handleStat = undefined;
  hooks.lstatCalls.clear();
  await removeTree(base);
});

const put = (relative: string, data: string | Buffer): void => {
  const path = join(source, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, data);
};
const LIMITS = { maxFiles: 10, maxBytes: 1000 };
const copy = (limits = LIMITS) => copyVersionFolder(source, staging, limits);
const filesIn = (directory: string, prefix = ''): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesIn(join(directory, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`])).sort();

async function refusal(run: () => Promise<unknown>): Promise<ExtensionError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ExtensionError) return error;
    throw error;
  }
  throw new Error('expected the copy to be refused');
}

describe('copyVersionFolder: what is copied', () => {
  it('writes every regular file into the staging folder with its bytes and reports the bytes, the roots and the size', async () => {
    put('manifest.json', '{"a":1}');
    put('sub/deep/x.js', 'x');
    const copied = await copy();
    expect(filesIn(staging), 'the files of the staging folder').toEqual(['manifest.json', 'sub/deep/x.js']);
    expect(readFileSync(join(staging, 'sub/deep/x.js'), 'utf8'), 'a nested file').toBe('x');
    expect([...copied.files.keys()].sort(), 'the paths').toEqual(['manifest.json', 'sub/deep/x.js']);
    expect(copied.files.get('manifest.json')?.toString('utf8'), 'the bytes of a file').toBe('{"a":1}');
    expect(copied.roots.get('sub/deep/x.js')?.equals(fileTreeHash(Buffer.from('x'))), 'the root of a file').toBe(true);
    expect(copied.bytes, 'the size of the copied files').toBe('{"a":1}'.length + 1);
  });

  it('writes files with mode 0444 and leaves the directories writable until the folder is locked', async () => {
    put('a/b.js', 'b');
    await copy();
    expect(lstatSync(join(staging, 'a/b.js')).mode & 0o777, 'a file').toBe(0o444);
    expect(lstatSync(join(staging, 'a')).mode & 0o700, 'a directory is its owner\'s').toBe(0o700);
  });

  it('leaves out source maps, the _metadata folder and a manifest.fingerprint at the top, and copies the same name in a subfolder', async () => {
    put('a.js', 'a');
    put('a.js.map', '{}');
    put('sub/b.css.map', '{}');
    put('_metadata/computed_hashes.json', '{}');
    put('manifest.fingerprint', '1.x');
    put('sub/manifest.fingerprint', 'kept');
    const copied = await copy();
    expect(filesIn(staging), 'the folder of the copy').toEqual(['a.js', 'sub/manifest.fingerprint']);
    expect([...copied.files.keys()].sort(), 'the files that the checks see').toEqual(['a.js', 'sub/manifest.fingerprint']);
  });

  it('copies a file whose name is the fingerprint\'s in another letter case, since only the exact name is left out', async () => {
    put('a.js', 'a');
    put('Manifest.Fingerprint', 'kept');
    await copy();
    expect(filesIn(staging), 'a name that is not exactly manifest.fingerprint is copied').toEqual(['Manifest.Fingerprint', 'a.js']);
  });

  it('does not read a file it leaves out', async () => {
    put('a.js', 'a');
    put('a.js.map', '{}');
    put('manifest.fingerprint', '1.x');
    chmodSync(join(source, 'a.js.map'), 0o000);
    chmodSync(join(source, 'manifest.fingerprint'), 0o000);
    await expect(copy(), 'files that cannot be read and are left out').resolves.toBeDefined();
  });

  it('returns the bytes of _metadata/verified_contents.json without copying it, and nothing when there is none', async () => {
    put('a.js', 'a');
    expect((await copy()).verifiedContents, 'no record of the files').toBeUndefined();
    await removeTree(staging);
    mkdirSync(staging, { mode: 0o700 });
    put('_metadata/verified_contents.json', '[1]');
    const copied = await copy();
    expect(copied.verifiedContents?.toString('utf8'), 'the record').toBe('[1]');
    expect(filesIn(staging), 'it is not part of the copy').toEqual(['a.js']);
    expect(copied.bytes, 'and not counted').toBe(1);
  });

  it('refuses a record of the files that is larger than the limit for such a file', async () => {
    put('a.js', 'a');
    put('_metadata/verified_contents.json', Buffer.alloc(MAX_VERIFIED_CONTENTS_BYTES + 1));
    const error = await refusal(() => copy({ maxFiles: 10, maxBytes: 100 * 1024 * 1024 }));
    expect([error.code, error.reason], 'refused as too large').toEqual(['refused', 'too_large']);
  });

  it('accepts a record of the files of exactly the limit', async () => {
    put('_metadata/verified_contents.json', Buffer.alloc(MAX_VERIFIED_CONTENTS_BYTES));
    const copied = await copy({ maxFiles: 10, maxBytes: 100 * 1024 * 1024 });
    expect(copied.verifiedContents?.length, 'the record at the limit').toBe(MAX_VERIFIED_CONTENTS_BYTES);
  });
});

describe('copyVersionFolder: what it refuses', () => {
  const makeFifo = (path: string): void => void execFileSync('/usr/bin/mkfifo', [path]);

  it('refuses a link to a file, a link to a directory, a dangling link and a link that points out of the folder', async () => {
    put('a.js', 'a');
    put('../outside.txt', 'outside');
    const cases: [string, string, () => void][] = [
      ['a link to a file', 'link.js', () => symlinkSync(join(base, 'outside.txt'), join(source, 'link.js'))],
      ['a link to a directory', 'dirlink', () => symlinkSync(base, join(source, 'dirlink'))],
      ['a dangling link', 'dangling', () => symlinkSync(join(base, 'gone'), join(source, 'dangling'))],
      ['a relative link out of the folder', 'rel', () => symlinkSync('../../outside', join(source, 'rel'))],
    ];
    for (const [what, name, make] of cases) {
      make();
      const error = await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS));
      expect([error.code, error.reason], what).toEqual(['refused', 'not_regular']);
      await removeTree(join(source, name));
    }
  });

  it('refuses a FIFO, a hard link is a regular file, and the same holds in a subfolder and in _metadata', async () => {
    put('a.js', 'a');
    makeFifo(join(source, 'pipe'));
    expect((await refusal(() => copy())).reason, 'a FIFO at the top').toBe('not_regular');
    await removeTree(join(source, 'pipe'));
    mkdirSync(join(source, 'sub'));
    makeFifo(join(source, 'sub', 'pipe'));
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'a FIFO in a subfolder').toBe('not_regular');
    await removeTree(join(source, 'sub'));
    mkdirSync(join(source, '_metadata'));
    symlinkSync(join(source, 'a.js'), join(source, '_metadata', 'computed_hashes.json'));
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'a link in _metadata, which is read and not copied').toBe('not_regular');
    await removeTree(join(source, '_metadata'));
    linkSync(join(source, 'a.js'), join(source, 'hard.js'));
    expect(await copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS), 'a hard link is a file of its own').toBeDefined();
  });

  it('refuses a link or a FIFO among files that are left out of the copy, since the folder is read before anything is left out', async () => {
    put('a.js', 'a');
    symlinkSync(join(source, 'a.js'), join(source, 'a.js.map'));
    expect((await refusal(() => copy())).reason, 'a link named like a source map').toBe('not_regular');
  });

  it('refuses more files than the limit and counts only the files it copies', async () => {
    for (let index = 0; index < LIMITS.maxFiles; index += 1) put(`f${index}.js`, 'x');
    put('x.js.map', '{}');
    put('_metadata/computed_hashes.json', '{}');
    put('manifest.fingerprint', '1.x');
    expect(await copy(), 'the limit itself, with the files that are left out').toBeDefined();
    await removeTree(staging);
    mkdirSync(staging, { mode: 0o700 });
    put('one-more.js', 'x');
    const error = await refusal(() => copy());
    expect([error.code, error.reason], 'one file more').toEqual(['refused', 'too_large']);
  });

  it('refuses more bytes than the limit before it reads the file that passes it', async () => {
    put('a.js', 'a'.repeat(LIMITS.maxBytes));
    expect(await copy(), 'exactly the limit').toBeDefined();
    await removeTree(staging);
    mkdirSync(staging, { mode: 0o700 });
    put('b.js', 'b');
    expect((await refusal(() => copy())).reason, 'one byte more').toBe('too_large');
  });

  it('refuses a folder with so many files that are left out that walking it would be the cost', async () => {
    for (let index = 0; index <= LIMITS.maxFiles * 4; index += 1) put(`m${index}.js.map`, 'x');
    expect((await refusal(() => copy())).reason, 'many source maps').toBe('too_large');
  });

  it('refuses a folder that is deeper than a folder of an extension is', async () => {
    put(`${Array.from({ length: MAX_FOLDER_DEPTH + 2 }, () => 'd').join('/')}/a.js`, 'x');
    expect((await refusal(() => copy({ maxFiles: 100, maxBytes: 1000 }))).reason, 'a deep tree').toBe('path');
  });

  it('refuses a name with a control character, which two folders could share a tree hash through', async () => {
    put('line\nbreak.js', 'x');
    expect((await refusal(() => copy())).reason, 'a newline in a name').toBe('path');
  });

  it('refuses two files that the staging folder reads as one, by creating each with O_EXCL', async () => {
    put('a.js', 'a');
    writeFileSync(join(staging, 'a.js'), 'already there');
    expect((await refusal(() => copy())).reason, 'a name that is taken').toBe('path');
    expect(readFileSync(join(staging, 'a.js'), 'utf8'), 'the file that was there is not overwritten').toBe('already there');
  });

  it('refuses a file that cannot be read, with its path in the message', async () => {
    put('a.js', 'a');
    chmodSync(join(source, 'a.js'), 0o000);
    const error = await refusal(() => copy());
    expect([error.code, error.reason], 'refused as unreadable').toEqual(['refused', 'unreadable']);
    expect(error.message, 'names the file').toContain('a.js');
  });

  it('passes on the system error when the staging folder cannot be written to, since that is not a fault of the extension', async () => {
    put('a.js', 'a');
    chmodSync(staging, 0o500);
    try {
      await expect(copy(), 'the error of the system').rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      chmodSync(staging, 0o700);
    }
  });

  it('names the file that is refused', async () => {
    put('ok.js', 'a');
    symlinkSync(join(base, 'gone'), join(source, 'bad-link'));
    expect((await refusal(() => copy())).message, 'the message').toContain('bad-link');
  });

  it('copies nothing outside the staging folder even when a name looks like a path', async () => {
    put('a..b/c.js', 'x');
    await copy();
    expect(existsSync(join(base, 'c.js')), 'nothing next to the staging folder').toBe(false);
    expect(filesIn(staging), 'inside it').toEqual(['a..b/c.js']);
  });
});

describe('copyVersionFolder: a folder that changes while the walk runs', () => {
  const makeFifo = (path: string): void => void execFileSync('/usr/bin/mkfifo', [path]);
  const once = (run: (path: string) => void, target: string): ((path: string) => void) => {
    let done = false;
    return (path) => {
      if (done || path !== target) return;
      done = true;
      run(path);
    };
  };
  const proxied = (stat: Stats, change: Record<string, unknown>): Stats => new Proxy(stat, { get: (target, key) => (key in change ? change[key as string] : Reflect.get(target, key, target)) });

  it('refuses a folder that became a link to another folder after the walk looked at it, and names no file of the other folder', async () => {
    put('a.js', 'a');
    put('sub/inside.js', 'inside');
    put('../elsewhere/secret-name.js', 'outside');
    const sub = join(source, 'sub');
    hooks.beforeReaddir = once(() => {
      renameSync(sub, join(base, 'moved'));
      symlinkSync(join(base, 'elsewhere'), sub);
    }, sub);
    const error = await refusal(() => copy());
    expect([error.code, error.reason], 'refused as changed').toEqual(['refused', 'changed']);
    expect(error.message, 'names the folder').toContain('sub');
    expect(error.message, 'discloses nothing of the other folder').not.toContain('secret-name');
    expect(filesIn(staging), 'copies nothing from the other folder').not.toContain('sub/secret-name.js');
  });

  it('refuses a folder that was replaced by another folder after the walk looked at it', async () => {
    put('sub/inside.js', 'inside');
    const sub = join(source, 'sub');
    hooks.beforeReaddir = once(() => {
      renameSync(sub, join(base, 'moved'));
      mkdirSync(sub);
      writeFileSync(join(sub, 'planted.js'), 'planted');
    }, sub);
    const error = await refusal(() => copy());
    expect([error.code, error.reason], 'refused as changed').toEqual(['refused', 'changed']);
    expect(filesIn(staging), 'nothing of the planted folder is copied').toEqual([]);
  });

  it('refuses the version folder itself when it became a link or another folder after the walk looked at it', async () => {
    put('a.js', 'a');
    put('../elsewhere/b.js', 'b');
    hooks.beforeReaddir = once(() => {
      renameSync(source, join(base, 'moved'));
      symlinkSync(join(base, 'elsewhere'), source);
    }, source);
    expect((await refusal(() => copy())).reason, 'the version folder became a link').toBe('changed');
  });

  it('refuses when the look after the listing says the same inode on another device, or says a link that has the same device and inode', async () => {
    put('sub/a.js', 'a');
    const sub = join(source, 'sub');
    hooks.lstat = (path, stat, call) => (path === sub && call === 2 ? proxied(stat, { dev: stat.dev + 1 }) : stat);
    expect((await refusal(() => copy())).reason, 'another device').toBe('changed');
    hooks.lstatCalls.clear();
    hooks.lstat = (path, stat, call) => (path === sub && call === 2 ? proxied(stat, { isDirectory: () => false }) : stat);
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'no longer a directory').toBe('changed');
    hooks.lstatCalls.clear();
    hooks.lstat = (path, stat, call) => (path === sub && call === 2 ? proxied(stat, { ino: stat.ino + 1 }) : stat);
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'another inode').toBe('changed');
  });

  it('copies a folder that did not change, with each folder looked at once more after its listing and after each file of it was read', async () => {
    put('sub/a.js', 'a');
    put('b.js', 'b');
    const copied = await copy();
    expect([...copied.files.keys()].sort(), 'the files').toEqual(['b.js', 'sub/a.js']);
    expect(hooks.lstatCalls.get(join(source, 'sub')), 'the subfolder is looked at when it is found, after it is listed and after its file was read').toBe(3);
    expect(hooks.lstatCalls.get(source), 'the version folder is looked at before the walk, after it is listed and after its file was read').toBe(3);
  });

  describe('a folder that is swapped for a link between the walk\'s look at a file and the read of it', () => {
    const swapForLink = (folder: string, elsewhere: string): void => {
      renameSync(folder, join(base, 'moved'));
      symlinkSync(elsewhere, folder);
    };

    it('refuses the copy of a file that the link led to, and copies nothing of the other folder', async () => {
      put('sub/a.js', 'inside');
      put('../elsewhere/a.js', 'foreign bytes');
      const sub = join(source, 'sub');
      // The swap comes after the walk listed the folder and looked at it again, and before the look at the file.
      hooks.beforeLstat = once(() => swapForLink(sub, join(base, 'elsewhere')), join(sub, 'a.js'));
      const error = await refusal(() => copy());
      expect([error.code, error.reason], 'refused as changed').toEqual(['refused', 'changed']);
      expect(error.message, 'names the folder').toContain('sub');
      expect(filesIn(staging), 'nothing is written to the staging folder').toEqual([]);
    });

    it('refuses the same swap for the folder that holds the record of the files', async () => {
      put('_metadata/verified_contents.json', '[1]');
      put('../elsewhere/verified_contents.json', '[2]');
      const metadata = join(source, '_metadata');
      hooks.beforeLstat = once(() => swapForLink(metadata, join(base, 'elsewhere')), join(metadata, 'verified_contents.json'));
      expect((await refusal(() => copy())).reason, 'refused as changed').toBe('changed');
    });

    it('refuses the same swap for the version folder itself', async () => {
      put('a.js', 'inside');
      put('../elsewhere/a.js', 'foreign bytes');
      hooks.beforeLstat = once(() => swapForLink(source, join(base, 'elsewhere')), join(source, 'a.js'));
      const error = await refusal(() => copy());
      expect([error.reason, error.message], 'refused as changed, naming the version folder').toEqual(['changed', '"." changed while the folder was read.']);
      expect(filesIn(staging), 'nothing is written to the staging folder').toEqual([]);
    });

    it('refuses a folder that is gone after a file of it was read', async () => {
      put('sub/a.js', 'inside');
      const sub = join(source, 'sub');
      hooks.beforeLstat = (path, call) => {
        if (path === sub && call === 3) renameSync(sub, join(base, 'moved'));
      };
      expect((await refusal(() => copy())).reason, 'refused as changed').toBe('changed');
    });
  });

  describe('a refusal for an entry that is not there when the walk looks at it', () => {
    it('says that the folder changed and names the folder, not an entry that a swapped folder listed', async () => {
      put('sub/real.js', 'real');
      put('../elsewhere/outside-only-name.js', 'outside');
      const sub = join(source, 'sub');
      const moved = join(base, 'moved');
      // The folder is a link while it is listed and is itself again at the look after the listing, so only the names are not its own.
      hooks.beforeReaddir = once(() => {
        renameSync(sub, moved);
        symlinkSync(join(base, 'elsewhere'), sub);
      }, sub);
      hooks.beforeLstat = (path, call) => {
        if (path !== sub || call !== 2) return;
        unlinkSync(sub);
        renameSync(moved, sub);
      };
      const error = await refusal(() => copy());
      expect([error.reason, error.message], 'refused as changed, naming the folder').toEqual(['changed', '"sub" changed while the folder was read.']);
      expect(error.message, 'no name of the other folder').not.toContain('outside-only-name');
    });

    it('says the same when the entry is there for the look at it and gone at the open, and names no entry of the other folder', async () => {
      put('sub/real.js', 'real');
      put('../elsewhere/outside-only-name.js', 'outside');
      const sub = join(source, 'sub');
      const moved = join(base, 'moved');
      const outsideEntry = join(sub, 'outside-only-name.js');
      const toLink = (): void => {
        renameSync(sub, moved);
        symlinkSync(join(base, 'elsewhere'), sub);
      };
      const back = (): void => {
        unlinkSync(sub);
        renameSync(moved, sub);
      };
      // The folder is a link while it is listed and at the look at the entry, and itself at the look after the listing and at the open.
      hooks.beforeReaddir = once(toLink, sub);
      hooks.beforeLstat = (path, call) => {
        if (path === sub && call === 2) back();
        if (path === outsideEntry) toLink();
      };
      hooks.beforeOpen = once(back, outsideEntry);
      const error = await refusal(() => copy());
      expect([error.reason, error.message], 'refused as changed, naming the folder').toEqual(['changed', '"sub" changed while the folder was read.']);
      expect(error.message, 'no name of the other folder').not.toContain('outside-only-name');
      expect(filesIn(staging), 'nothing of the other folder is written').toEqual([]);
    });

    it('says the same for a folder that is replaced by a file between the look at an entry and the open of it', async () => {
      put('sub/a.js', 'a');
      const sub = join(source, 'sub');
      hooks.beforeOpen = once(() => {
        renameSync(sub, join(base, 'moved'));
        writeFileSync(sub, 'a file now');
      }, join(sub, 'a.js'));
      const error = await refusal(() => copy());
      expect([error.reason, error.message], 'refused as changed, naming the folder').toEqual(['changed', '"sub" changed while the folder was read.']);
    });

    it('says the same when the folder was replaced by a file, which no path leads through', async () => {
      put('sub/a.js', 'a');
      const sub = join(source, 'sub');
      hooks.beforeLstat = once(() => {
        renameSync(sub, join(base, 'moved'));
        writeFileSync(sub, 'a file now');
      }, join(sub, 'a.js'));
      const error = await refusal(() => copy());
      expect([error.reason, error.message], 'refused as changed, naming the folder').toEqual(['changed', '"sub" changed while the folder was read.']);
    });

    it('names the folder for any other failure of the look at an entry, with the name of the system error', async () => {
      put('sub/a.js', 'a');
      chmodSync(join(source, 'sub'), 0o444);
      const error = await refusal(() => copy());
      expect([error.reason, error.message], 'refused as unreadable, naming the folder').toEqual(['unreadable', '"sub" could not be read (EACCES).']);
    });
  });

  it('refuses a file that was replaced by another regular file after the walk looked at it, and copies nothing of the new one', async () => {
    put('a.js', 'original');
    const file = join(source, 'a.js');
    hooks.beforeOpen = once(() => {
      writeFileSync(join(base, 'swap.js'), 'swapped!');
      renameSync(join(base, 'swap.js'), file);
    }, file);
    const error = await refusal(() => copy());
    expect([error.code, error.reason], 'refused').toEqual(['refused', 'not_regular']);
    expect(error.message, 'says the file changed').toContain('changed while it was read');
    expect(filesIn(staging), 'nothing is copied').toEqual([]);
  });

  it('refuses a file that was replaced by a link after the walk looked at it, without following the link', async () => {
    put('a.js', 'original');
    put('../elsewhere/target.js', 'foreign bytes');
    const file = join(source, 'a.js');
    hooks.beforeOpen = once(() => {
      unlinkSync(file);
      symlinkSync(join(base, 'elsewhere', 'target.js'), file);
    }, file);
    const error = await refusal(() => copy());
    expect([error.reason, error.message], 'refused as not a regular file').toEqual(['not_regular', '"a.js" is not a regular file.']);
    expect(filesIn(staging), 'nothing is copied').toEqual([]);
  });

  it('refuses a file whose open handle reports another device than the walk saw, and the record of the files likewise', async () => {
    put('a.js', 'a');
    hooks.handleStat = (path, stat) => (path === join(source, 'a.js') ? proxied(stat, { dev: stat.dev + 1 }) : stat);
    expect((await refusal(() => copy())).reason, 'another device for a file').toBe('not_regular');
    hooks.handleStat = (path, stat) => (path.endsWith('verified_contents.json') ? proxied(stat, { ino: stat.ino + 1 }) : stat);
    put('_metadata/verified_contents.json', '[1]');
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'another inode for the record').toBe('not_regular');
  });

  it('refuses a record of the files that was replaced by another file after the walk looked at it', async () => {
    put('_metadata/verified_contents.json', '[1]');
    const file = join(source, '_metadata', 'verified_contents.json');
    hooks.beforeOpen = once(() => {
      writeFileSync(join(base, 'swap.json'), '[2]');
      renameSync(join(base, 'swap.json'), file);
    }, file);
    expect((await refusal(() => copy())).reason, 'refused').toBe('not_regular');
  });

  it('refuses a version folder that is a link, and one that is a file, before it lists anything', async () => {
    put('../elsewhere/b.js', 'b');
    const link = join(base, 'link');
    symlinkSync(join(base, 'elsewhere'), link);
    expect((await refusal(() => copyVersionFolder(link, staging, LIMITS))).reason, 'a link').toBe('not_regular');
    writeFileSync(join(base, 'file'), 'x');
    expect((await refusal(() => copyVersionFolder(join(base, 'file'), staging, LIMITS))).reason, 'a file').toBe('not_regular');
  });

  it('refuses a FIFO named like a source map and a FIFO in _metadata, which the copy would leave out, and a FIFO named as the record of the files', async () => {
    put('a.js', 'a');
    makeFifo(join(source, 'x.js.map'));
    expect((await refusal(() => copy())).reason, 'a FIFO named like a source map').toBe('not_regular');
    await removeTree(join(source, 'x.js.map'));
    mkdirSync(join(source, '_metadata'));
    makeFifo(join(source, '_metadata', 'computed_hashes.json'));
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'a FIFO in _metadata').toBe('not_regular');
    await removeTree(join(source, '_metadata', 'computed_hashes.json'));
    makeFifo(join(source, '_metadata', 'verified_contents.json'));
    expect((await refusal(() => copyVersionFolder(source, mkdtempSync(join(base, 's-')), LIMITS))).reason, 'a FIFO that is the record of the files').toBe('not_regular');
  }, 10_000);
});
