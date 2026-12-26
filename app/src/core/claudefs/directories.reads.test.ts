import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readRegularFile } from '../profile/fsio';
import { openChild, openDirectory, openIn } from './directories';

const volume = vi.hoisted(() => ({ named: false, beforeOpen: undefined as (() => void) | undefined }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs,
    // A volume whose directories have no path by their number: every such path is absent.
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      if (volume.named && /^\/(\.vol|proc\/self\/fd)\//.test(String(args[0]))) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      return fs.statSync(...args);
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const before = volume.beforeOpen;
      volume.beforeOpen = undefined;
      before?.();
      return fs.openSync(...args);
    },
  };
});

const roots: string[] = [];
const temp = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'directories-reads-')));
  roots.push(root);
  return root;
};
const descriptors = (): number => readdirSync('/dev/fd').length;
const text = (directory: { readonly path: string }, name: string): string => readFileSync(join(directory.path, name), 'utf8');
afterEach(() => {
  volume.named = false;
  volume.beforeOpen = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('follows links on the way to the root and none below it', () => {
  const root = temp();
  mkdirSync(join(root, 'disk', 'data', 'inner'), { recursive: true });
  writeFileSync(join(root, 'disk', 'data', 'inner', 'file'), 'text');
  symlinkSync(join(root, 'disk'), join(root, 'home'));
  symlinkSync(join(root, 'disk', 'data', 'inner'), join(root, 'disk', 'data', 'linked'));
  const data = join(root, 'home', 'data');
  const held = openDirectory(join(data, 'inner'), false, data);
  expect(text(held, 'file'), 'the directory below the linked home').toBe('text');
  closeSync(held.fd);
  const before = descriptors();
  expect(() => openDirectory(join(data, 'linked'), false, data), 'a link below the root').toThrow('Directory unavailable.');
  expect(() => openDirectory(join(data, 'linked', 'nested'), true, data), 'a link on the way below the root').toThrow('Directory unavailable.');
  expect(() => openDirectory(join(data, 'inner')), 'without a root').toThrow('Directory unavailable.');
  expect(() => openDirectory(join(root, 'disk'), false, data), 'a path outside the root').toThrow('Invalid directory.');
  expect(descriptors(), 'open descriptors after the refusals').toBe(before);
  expect(readdirSync(join(root, 'disk', 'data', 'inner')), 'nothing is created through the link').toEqual(['file']);
});

it('creates missing directories below a linked root for the user only', () => {
  const root = temp();
  mkdirSync(join(root, 'disk'));
  symlinkSync(join(root, 'disk'), join(root, 'home'));
  const data = join(root, 'home', 'app', 'data');
  closeSync(openDirectory(join(data, 'events', 's1'), true, data).fd);
  expect(lstatSync(join(root, 'disk', 'app', 'data', 'events', 's1')).mode & 0o777, 'mode of the created directory').toBe(0o700);
});

it('passes a directory that can be entered and not listed, and reads a file in it', () => {
  const root = temp();
  mkdirSync(join(root, 'closed', 'inner'), { recursive: true });
  writeFileSync(join(root, 'closed', 'file'), 'text');
  chmodSync(join(root, 'closed'), 0o311);
  try {
    const held = openDirectory(join(root, 'closed', 'inner'));
    expect(readdirSync(held.path), 'the listing below it').toEqual([]);
    closeSync(held.fd);
    expect(readRegularFile(join(root, 'closed', 'file'), 100)?.bytes.toString(), 'the file in it').toBe('text');
  } finally { chmodSync(join(root, 'closed'), 0o700); }
});

it('uses the name on a volume without paths by number and refuses it once it leads elsewhere', () => {
  volume.named = true;
  const root = temp();
  mkdirSync(join(root, 'held'));
  writeFileSync(join(root, 'held', 'file'), 'inside');
  const held = openDirectory(join(root, 'held'));
  expect(held.path, 'the name of the directory').toBe(join(root, 'held'));
  expect(readRegularFile(join(root, 'held', 'file'), 100)?.bytes.toString(), 'a file is read').toBe('inside');
  renameSync(join(root, 'held'), join(root, 'moved'));
  mkdirSync(join(root, 'held'));
  writeFileSync(join(root, 'held', 'file'), 'outside');
  expect(() => held.path, 'another directory with the name').toThrow('Directory unavailable.');
  expect(() => openIn(held, 'file', 0), 'an entry of the other directory').toThrow('Directory unavailable.');
  closeSync(held.fd);
});

it('drops what it opened when the name changed during the open', () => {
  volume.named = true;
  const root = temp();
  mkdirSync(join(root, 'held', 'child'), { recursive: true });
  mkdirSync(join(root, 'other', 'child'), { recursive: true });
  const held = openDirectory(join(root, 'held'));
  const before = descriptors();
  volume.beforeOpen = () => {
    renameSync(join(root, 'held'), join(root, 'moved'));
    renameSync(join(root, 'other'), join(root, 'held'));
  };
  expect(() => openChild(held, 'child'), 'the child of the directory that took the name').toThrow('Directory unavailable.');
  expect(descriptors(), 'open descriptors after the refusal').toBe(before);
  closeSync(held.fd);
});

it('leads to the directory after a rename where the volume has paths by number', () => {
  const root = temp();
  mkdirSync(join(root, 'held'));
  const held = openDirectory(join(root, 'held'));
  renameSync(join(root, 'held'), join(root, 'moved'));
  expect(statSync(held.path).ino, 'the renamed directory').toBe(statSync(join(root, 'moved')).ino);
  closeSync(held.fd);
});
