import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
const race = vi.hoisted(() => ({ code: '' }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, renameSync: (...args: Parameters<typeof fs.renameSync>) => {
    if (race.code && String(args[0]).includes('.creating-')) throw Object.assign(Error('collision'), { code: race.code });
    return fs.renameSync(...args);
  } };
});
vi.mock('./registryStatus', () => ({ processLiveness: { isAlive: () => false } }));
import { FileProfileStore } from './FileProfileStore';
import { ensureProfilesRoot } from './migration';
const roots: string[] = [];
afterEach(() => { race.code = ""; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function root(): string { const value = mkdtempSync(join(tmpdir(), 'profile-atomic-')); roots.push(value); return value; }
it('keeps abandoned creation staging outside profile names', () => {
  const dir = root(); mkdirSync(join(dir, 'profiles', '.creating-4242-dead'), { recursive: true });
  const store = new FileProfileStore({ root: dir, ownerId: 'default' });
  const result = store.create({ name: 'Work', colour: '#123456' });
  expect(existsSync(join(dir, 'profiles', '.creating-4242-dead')), 'dead creation staging is removed').toBe(false);
  expect(result.id, 'staging does not reserve the profile name').toBe('work');
  expect(store.get('work'), 'the published profile has its definition').toEqual(result);
  expect(existsSync(join(dir, 'profiles', 'work', 'settings.json')), 'settings precede publication').toBe(true);
});
it('clears only migration staging names under the migration lock', () => {
  const dir = root(); mkdirSync(join(dir, 'profiles.migrating.4242')); mkdirSync(join(dir, 'profiles.migrating.keep'));
  ensureProfilesRoot({ root: dir, env: {}, isAlive: () => false });
  expect(readdirSync(dir), 'old staging is removed').not.toContain('profiles.migrating.4242');
  expect(readdirSync(dir), 'unrelated directories survive').toContain('profiles.migrating.keep');
});
it('finishes source cleanup after publication', () => {
  const dir = root(); mkdirSync(join(dir, 'profiles', 'default'), { recursive: true });
  writeFileSync(join(dir, 'profiles', 'default', 'migration-sources.json'), JSON.stringify(['app.db', 'Partitions']));
  writeFileSync(join(dir, 'app.db'), 'copied'); mkdirSync(join(dir, 'Partitions'));
  ensureProfilesRoot({ root: dir, env: {}, isAlive: () => false });
  expect(existsSync(join(dir, 'app.db')), 'copied database source is removed').toBe(false);
  expect(existsSync(join(dir, 'Partitions')), 'copied browser source is removed').toBe(false);
});

it.each(['ENOTEMPTY', 'EEXIST'])('classifies a concurrent explicit profile publication: %s', code => {
  const dir = root(); const store = new FileProfileStore({ root: dir, ownerId: 'default' });
  race.code = code;
  expect(() => store.create({ id: 'work', name: 'Work', colour: '#123456' }), 'concurrent publication has the public exists code').toThrow(expect.objectContaining({ code: 'exists' }));
  expect(readdirSync(join(dir, 'profiles')), 'failed publication removes its own staging').toEqual([]);
});
