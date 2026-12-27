import { appendFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { MemoryClaudeFs, nodeClaudeFs, type ClaudeFs } from './index';
import { IMPORT_COPY_MAX_BYTES } from '../import/types';
import { createNodeClaudeFs } from './nodeClaudeFs';

const growth = vi.hoisted(() => ({ afterOpen: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const file = await fs.open(...args);
    if (args[1] === 'wx') growth.afterOpen?.();
    return file;
  } };
});

interface Rig {
  growDuringCopy(path: string): void;
  fs: ClaudeFs;
  foreign: ClaudeFs;
  root: string;
  link(target: string, path: string): void;
}

export function describeClaudeFsContract(name: string, make: () => Rig): void {
  describe(name, () => {
    it('reads owned regular files within the range and the JSON cap', () => {
      const { fs, foreign, root } = make();
      const p = join(root, 'account.json');
      fs.writeNew(p, Buffer.from('{"a":1}'), 0o600);
      expect(Buffer.from(fs.readRange(p, 5, 50)!).toString()).toBe('1}');
      expect(fs.readRange(p, 20, 2)?.length).toBe(0);
      expect(fs.readJsonObjectNoFollow(p, 7)).toEqual({ kind: 'ok', value: { a: 1 } });
      expect(fs.readJsonObjectNoFollow(p, 6)).toEqual({ kind: 'unreadable' });
      expect(foreign.readRange(p, 0, 7)).toBeUndefined();
      expect(foreign.readJsonObjectNoFollow(p, 7)).toEqual({ kind: 'unreadable' });
      expect(fs.lstatFull(p)!.mode & 0o777).toBe(0o600);
    });

    it('reads a malformed byte only for a caller that asks for it', () => {
      const { fs, root } = make();
      const path = join(root, 'account.json');
      fs.writeNew(path, Buffer.from('{"a":"x\xff","b":1}', 'latin1'), 0o600);
      expect(fs.readJsonObjectNoFollow(path, 100), 'without the option').toEqual({ kind: 'unreadable' });
      expect(fs.readJsonObjectNoFollow(path, 100, { replaceMalformed: true }), 'with it').toEqual({ kind: 'ok', value: { a: 'x\uFFFD', b: 1 } });
    });

    it('refuses JSON that is not an object', () => {
      const { fs, root } = make();
      const path = join(root, 'account.json');
      for (const text of ['[]', 'null', '42']) {
        fs.writeReplace(path, Buffer.from(text), 0o600);
        expect(fs.readJsonObjectNoFollow(path, 100), text).toEqual({ kind: 'unreadable' });
      }
    });

    it('refuses JSON that grows past the cap between inspection and reading', () => {
      const { fs, root } = make();
      const path = join(root, 'account.json');
      fs.writeNew(path, Buffer.from('{}'), 0o600);
      const read = fs.readRange.bind(fs);
      const spy = vi.spyOn(fs, 'readRange').mockImplementationOnce((name, offset, length) => {
        fs.writeReplace(path, Buffer.from('{} '), 0o600);
        return read(name, offset, length);
      });
      try { expect(fs.readJsonObjectNoFollow(path, 2)).toEqual({ kind: 'unreadable' }); }
      finally { spy.mockRestore(); }
    });

    it('leaves a directory of another user as it is', () => {
      const { fs, foreign, root } = make();
      const path = join(root, 'private');
      fs.ensureDir(path);
      const before = fs.lstatFull(path);
      expect(() => foreign.ensureDir(path)).toThrow('Directory unavailable.');
      expect(fs.lstatFull(path), 'its mode and owner').toEqual(before);
    });

    it('refuses linked files and directories on read and copy routes', async () => {
      const { root, fs, link } = make();
      const dir = join(root, 'directory');
      fs.ensureDir(dir);
      fs.writeNew(join(dir, 'file'), Buffer.from('{}'), 0o600);
      link(dir, join(root, 'linked'));
      link(join(dir, 'file'), join(root, 'file-link'));
      expect(fs.readJsonObjectNoFollow(join(root, 'file-link'), 100)).toEqual({ kind: 'link' });
      for (const path of [join(root, 'file-link'), join(root, 'linked/file')]) {
        expect(fs.readRange(path, 0, 2)).toBeUndefined();
        await expect(fs.copyExclusive(path, join(root, 'copy'), 100)).rejects.toThrow();
      }
      expect([...fs.entriesNoFollow(join(root, 'linked'))]).toEqual([]);
      await expect(fs.copyExclusive(join(dir, 'file'), join(root, 'linked/copy'), 100)).rejects.toThrow();
      await expect(fs.replaceExclusive(join(dir, 'file'), join(root, 'file-link'), 100)).rejects.toThrow();
      expect(fs.lstat(join(root, 'file-link'))?.kind).toBe('symlink');
    });

    it('follows a link before resolving the next parent component', () => {
      const { fs, root, link } = make();
      fs.ensureDir(join(root, 'real/nested'));
      fs.ensureDir(join(root, 'real/project'));
      link('real/nested', join(root, 'alias'));
      const path = root + '/alias/../project';
      expect(fs.realpath(path)).toBe(join(root, 'real/project'));
      expect(fs.directoryExists(path)).toBe(true);
      link('absent', join(root, 'broken'));
      link('loop', join(root, 'loop'));
      for (const name of ['broken', 'loop']) {
        expect(fs.realpath(root + '/' + name + '/..')).toBeUndefined();
        expect(fs.directoryExists(join(root, name))).toBe(false);
      }
    });

    it.each(['copyExclusive', 'replaceExclusive'] as const)('checks bytes appended during %s', async method => {
      const { fs, root, growDuringCopy } = make();
      const src = join(root, 'src');
      const dst = join(root, 'dst');
      fs.writeNew(src, Buffer.from('123'), 0o600);
      const replace = method === 'replaceExclusive';
      if (replace) fs.writeNew(dst, Buffer.from('previous'), 0o600);
      growDuringCopy(src);
      await expect(fs[method](src, dst, 3)).rejects.toThrow('copy_failed');
      expect(fs.readFile(src)?.toString()).toBe('1234');
      expect(fs.readdir(root).sort()).toEqual(replace ? ['dst', 'src'] : ['src']);
      if (replace) expect(fs.readFile(dst)?.toString()).toBe('previous');
    });

    it('publishes a complete private copy and cleans up failed copies', async () => {
      const { root, fs } = make();
      const src = join(root, 'src');
      const dst = join(root, 'dst');
      fs.writeNew(src, Buffer.alloc(200_001, 3), 0o644);
      await expect(fs.copyExclusive(src, dst, 200_000)).rejects.toThrow();
      expect(fs.readdir(root)).toEqual(['src']);
      await fs.copyExclusive(src, dst, 200_001);
      expect(fs.lstat(dst)!.mode & 0o777).toBe(0o600);
      expect(fs.readFile(dst)).toEqual(fs.readFile(src));
      fs.writeReplace(src, Buffer.from('replacement'), 0o600);
      await expect(fs.copyExclusive(src, dst, 100)).rejects.toThrow();
      expect(fs.lstat(dst)?.size).toBe(200_001);
      expect(fs.readdir(root).sort()).toEqual(['dst', 'src']);
      await fs.replaceExclusive(src, dst, 100);
      expect(fs.readFile(dst)?.toString()).toBe('replacement');
    });
  });
}

describeClaudeFsContract('node Claude folders', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claudefs-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { fs: nodeClaudeFs, foreign: createNodeClaudeFs(() => -1), root, link: symlinkSync,
    growDuringCopy(path) {
      growth.afterOpen = () => appendFileSync(path, '4');
      onTestFinished(() => { growth.afterOpen = undefined; });
    } };
});

describeClaudeFsContract('memory Claude folders', () => {
  const fs = new MemoryClaudeFs();
  fs.ensureDir('/example');
  return { fs, root: '/example', foreign: fs.asUser(-1),
    growDuringCopy(path) {
      const read = fs.readRange.bind(fs);
      vi.spyOn(fs, 'readRange').mockImplementationOnce((from, offset, length) => {
        fs.writeReplace(path, Buffer.concat([fs.readFile(path)!, Buffer.from('4')]), 0o600);
        return read(from, offset, length);
      });
    }, link: (target, path) => fs.symlink(target, path) };
});

it('resolves relative paths through the working directory in memory', () => {
  const fs = new MemoryClaudeFs();
  expect(fs.realpath('.')).toBeUndefined();
  fs.ensureDir(process.cwd());
  expect(fs.realpath('.')).toBe(process.cwd());
});

it('refuses private directory creation through a linked component', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claudefs-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  nodeClaudeFs.ensureDir(join(root, 'outside'));
  symlinkSync(join(root, 'outside'), join(root, 'link'));
  expect(() => nodeClaudeFs.ensureDir(join(root, 'link/child'))).toThrow();
  expect(nodeClaudeFs.readdir(join(root, 'outside'))).toEqual([]);
});

it('rejects a sparse transcript one byte over the import copy cap before publishing a file', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claudefs-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'transcript');
  nodeClaudeFs.writeNew(path, Buffer.alloc(0), 0o600);
  truncateSync(path, IMPORT_COPY_MAX_BYTES + 1);
  await expect(nodeClaudeFs.copyExclusive(path, join(root, 'copy'), IMPORT_COPY_MAX_BYTES)).rejects.toThrow('copy_failed');
  expect(nodeClaudeFs.readdir(root)).toEqual(['transcript']);
});
