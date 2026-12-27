import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { tempDir, removeTempDirs } from '../fixtures/tempTrees';
import { writeFileAtomic } from './fsio';
import { ensureProfilesRoot } from './migration';
import { profilePaths, rootPaths } from './paths';
import { FileProfileStore } from './FileProfileStore';

const fault = vi.hoisted(() => ({ short: false, writes: 0, failWrite: 0, failCopy: '', failRename: false, zero: false }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs,
    writeSync: (fd: number, data: string | Buffer, offset?: number, length?: number) => {
      fault.writes++;
      if (fault.failWrite === fault.writes) throw new Error('disk full');
      if (fault.zero) return 0;
      const bytes = typeof data === 'string' ? Buffer.from(data) : data.subarray(offset ?? 0, (offset ?? 0) + (length ?? data.length));
      return fs.writeSync(fd, fault.short ? bytes.subarray(0, 3) : bytes);
    },
    cpSync: (source: string, target: string, options?: Parameters<typeof fs.cpSync>[2]) => {
      if (source.endsWith(fault.failCopy) && fault.failCopy) throw new Error('source unreadable');
      return fs.cpSync(source, target, options);
    },
    renameSync: (source: string, target: string) => {
      if (fault.failRename && target.endsWith('/profiles')) throw new Error('rename refused');
      return fs.renameSync(source, target);
    },
  };
});
afterEach(() => {
  Object.assign(fault, { short: false, writes: 0, failWrite: 0, failCopy: '', failRename: false, zero: false });
  removeTempDirs();
});

it('writes all UTF-8 bytes before replacing settings after short writes', () => {
  const root = tempDir('profile-write');
  const path = join(root, 'settings.json');
  const content = '{"name":"界é and more"}\n';
  fault.short = true;
  writeFileAtomic(path, content);
  expect(readFileSync(path, 'utf8'), 'complete bytes survive partial writes through a multibyte character').toBe(content);
  expect(readdirSync(root), 'no temporary file remains').toEqual(['settings.json']);
});

it.each(['disk full', 'no progress'])('keeps the previous file when a write makes %s', kind => {
  const root = tempDir('profile-write');
  const path = join(root, 'settings.json');
  writeFileSync(path, 'previous');
  fault.short = true;
  fault.failWrite = kind === 'disk full' ? 2 : 0;
  fault.zero = kind === 'no progress';
  expect(() => writeFileAtomic(path, 'replacement'), 'incomplete write is reported').toThrow();
  expect(readFileSync(path, 'utf8'), 'previous settings survive').toBe('previous');
  expect(readdirSync(root), 'failed temporary write is removed').toEqual(['settings.json']);
});

it.each(['copy', 'settings', 'rename'])('keeps migration sources and permits a retry after a failed %s', stage => {
  const root = tempDir('profile-recovery');
  const paths = rootPaths(root);
  writeFileSync(join(root, 'app.db'), 'database');
  writeFileSync(join(root, 'app.db-wal'), 'transactions');
  fault.failCopy = stage === 'copy' ? 'app.db-wal' : '';
  fault.failWrite = stage === 'settings' ? 1 : 0;
  fault.failRename = stage === 'rename';
  expect(() => ensureProfilesRoot({ root, env: {}, isAlive: () => false }), 'failed migration reports its error').toThrow();
  expect(existsSync(paths.profiles), 'incomplete profile is not published').toBe(false);
  expect(readFileSync(join(root, 'app.db'), 'utf8'), 'source database survives').toBe('database');
  expect(readFileSync(join(root, 'app.db-wal'), 'utf8'), 'source transactions survive').toBe('transactions');
  expect(existsSync(paths.migrateLock), 'failed attempt releases its lock').toBe(false);
  Object.assign(fault, { failCopy: '', failWrite: 0, failRename: false });
  expect(ensureProfilesRoot({ root, env: {}, isAlive: () => false }), 'retry finishes').toEqual({ status: 'ready' });
  const data = profilePaths(root, 'default').data;
  expect(readFileSync(join(data, 'app.db'), 'utf8'), 'retry retains the database').toBe('database');
  expect(readFileSync(join(data, 'app.db-wal'), 'utf8'), 'retry retains pending transactions').toBe('transactions');
  expect(new FileProfileStore({ root, ownerId: 'default' }).get('default')?.id, 'retry publishes a readable definition').toBe('default');
  expect(existsSync(join(root, 'app.db')), 'sources removed only after publication').toBe(false);
});

it.each(['file', 'dangling link'])('refuses a migration target that is a %s without touching source data', kind => {
  const root = tempDir('profile-target');
  const target = rootPaths(root).profiles;
  writeFileSync(join(root, 'app.db'), 'database');
  if (kind === 'file') writeFileSync(target, 'occupied');
  else symlinkSync(join(root, 'other'), target);
  expect(() => ensureProfilesRoot({ root, env: {}, isAlive: () => false }), 'invalid target cannot report ready').toThrow('profiles');
  expect(readFileSync(join(root, 'app.db'), 'utf8'), 'source data stays in place').toBe('database');
});

it('starts with a profiles folder that the user keeps behind a link', () => {
  const root = tempDir('profile-link');
  const other = tempDir('profile-disk');
  mkdirSync(join(other, 'profiles'));
  symlinkSync(join(other, 'profiles'), rootPaths(root).profiles);
  expect(ensureProfilesRoot({ root, env: {}, isAlive: () => false }), 'the linked folder is in use').toEqual({ status: 'ready' });
});

it('keeps published profile settings readable when their replacement fails', () => {
  const root = tempDir('profile-settings');
  const store = new FileProfileStore({ root, ownerId: 'default' });
  store.create({ id: 'default', name: 'Default', colour: '#336699' });
  const before = store.readSettings('default');
  fault.short = true;
  fault.failWrite = fault.writes + 2;
  expect(() => store.updateSettings('default', { showBadge: false }), 'failed update is reported').toThrow('disk full');
  expect(store.readSettings('default'), 'previous settings remain readable').toEqual(before);
});
