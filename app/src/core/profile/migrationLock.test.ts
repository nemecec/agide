import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
vi.mock('./registryStatus', () => ({ processLiveness: { isAlive: () => true } }));
const links = vi.hoisted(() => ({ unsupported: false, contents: [] as string[], step: undefined as ((op: string, path: string, after: boolean) => void) | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const tracked = new Proxy(fs, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function' || !String(key).endsWith('Sync')) return value;
      return (...args: unknown[]) => {
        links.step?.(String(key), String(args[0]), false);
        const result: unknown = Reflect.apply(value, target, args);
        links.step?.(String(key), String(args[0]), true);
        return result;
      };
    },
  });
  return { ...tracked, renameSync: (from: string, to: string) => {
    links.step?.('rename', from, false);
    fs.renameSync(from, to);
    links.step?.('rename', from, true);
  }, rmSync: (path: string, options?: import('node:fs').RmOptions) => {
    links.step?.('remove', path, false);
    fs.rmSync(path, options);
  }, linkSync: (source: string, target: string) => {
    links.contents.push(fs.readFileSync(source, 'utf8'));
    if (links.unsupported) throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
    links.step?.('link', target, false);
    fs.linkSync(source, target);
    links.step?.('link', target, true);
  } };
});
import { ensureProfilesRoot } from './migration';

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'migration-lock-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it('refuses an old lock with the pid of a living process', () => {
  const root = folder();
  const lock = join(root, 'migrate.lock');
  writeFileSync(lock, '12345');
  const old = new Date(Date.now() - 60_000); utimesSync(lock, old, old);
  expect(() => ensureProfilesRoot({ root, env: {}, isAlive: () => true, waitMs: 0 }), 'refusal names the lock').toThrow(lock);
  expect(readFileSync(lock, 'utf8'), 'foreign lock retained').toBe('12345');
});

it.each(['', '0', 'not-a-number'])('takes away a lock that got no pid, holding "%s"', content => {
  const root = folder();
  const lock = join(root, 'migrate.lock');
  writeFileSync(lock, content);
  const old = new Date(Date.now() - 1_100); utimesSync(lock, old, old);
  expect(ensureProfilesRoot({ root, env: {}, isAlive: () => true, waitMs: 0 }).status, 'the leftover of a process that ended holds no start').toBe('ready');
  expect(readdirSync(root).sort(), 'the lock is gone').toEqual(['migrate.guard.sqlite', 'profiles']);
});

it('excludes a second migration while the database writer lock is held', () => {
  const root = folder();
  const guard = new DatabaseSync(join(root, 'migrate.guard.sqlite'));
  try {
    guard.exec('BEGIN IMMEDIATE');
    expect(() => ensureProfilesRoot({ root, env: {}, waitMs: 1 }), 'second writer names the competing process').toThrow('the profile migration of another process did not finish');
  } finally { guard.close(); }
});

it('leaves its lock and its staging folder to an older build that migrates, and takes what that build made', () => {
  const root = folder();
  const lock = join(root, 'migrate.lock');
  const staging = join(root, 'profiles.migrating.4242');
  writeFileSync(join(root, 'app.db'), 'db');
  mkdirSync(join(staging, 'default', 'data'), { recursive: true });
  writeFileSync(lock, '4242');
  let looks = 0;
  const isAlive = (pid: number): boolean => {
    if (pid !== 4242) return false;
    expect(readFileSync(lock, 'utf8'), 'the lock is the one of the older build').toBe('4242');
    expect(existsSync(staging), 'the staging folder stays').toBe(true);
    if (++looks === 3) {
      renameSync(join(root, 'app.db'), join(staging, 'default', 'data', 'app.db'));
      writeFileSync(join(staging, 'default', 'older'), '');
      renameSync(staging, join(root, 'profiles'));
      rmSync(lock);
    }
    return true;
  };
  expect(ensureProfilesRoot({ root, env: {}, isAlive }).status, 'the start goes on after it').toBe('ready');
  expect(looks, 'it waited until the older build was done').toBe(3);
  expect(readdirSync(join(root, 'profiles', 'default')).sort(), 'no second migration ran').toEqual(['data', 'older']);
  expect(readdirSync(root).sort(), 'no lock and no staging folder is left').toEqual(['migrate.guard.sqlite', 'profiles']);
});

it('ends the wait for a fresh lock after the time that a migration gets', () => {
  const root = folder();
  writeFileSync(join(root, 'migrate.lock'), '4242');
  const isAlive = vi.fn(() => true);
  expect(() => ensureProfilesRoot({ root, env: {}, isAlive, waitMs: 100 }), 'live lock is not reclaimed').toThrow('migrate.lock');
  expect(isAlive.mock.calls.length, 'it waited for the process that can hold the lock').toBeGreaterThan(1);
});

it('empties a damaged guard in place', () => {
  const root = folder();
  const guard = join(root, 'migrate.guard.sqlite');
  writeFileSync(guard, 'x'.repeat(5_000), { mode: 0o644 });
  const { ino } = statSync(guard);
  expect(ensureProfilesRoot({ root, env: {} }).status, 'the start goes on').toBe('ready');
  const after = statSync(guard);
  expect([after.ino, after.size, after.mode & 0o777], 'the same empty file, for its owner only').toEqual([ino, 0, 0o600]);
});

it.each(['migrate.lock', 'migrate.guard.sqlite'])('writes nothing through a link at %s', name => {
  const root = folder();
  const target = join(folder(), 'mine.txt');
  writeFileSync(target, 'text of the user');
  symlinkSync(target, join(root, name));
  if (name === 'migrate.lock') ensureProfilesRoot({ root, env: {} });
  else expect(() => ensureProfilesRoot({ root, env: {} }), 'the reason names the guard').toThrow(/ELOOP.*migrate\.guard\.sqlite/);
  expect(readFileSync(target, 'utf8'), 'the target of the link stays').toBe('text of the user');
});

it.each(['own pid', 'directory', 'finished'])('cleans the %s lock', kind => {
  const root = folder();
  const lock = join(root, 'migrate.lock');
  if (kind === 'directory') mkdirSync(lock);
  else writeFileSync(lock, String(process.pid));
  if (kind === 'finished') {
    mkdirSync(join(root, 'profiles'));
    writeFileSync(join(root, 'migrate.guard.sqlite-journal'), 'interrupted');
    const old = new Date(Date.now() - 1_100); utimesSync(lock, old, old);
  }
  const start = Date.now();
  ensureProfilesRoot({ root, env: {}, waitMs: 3_000 });
  expect(Date.now() - start, 'the lock does not use up the wait').toBeLessThan(900);
  expect(existsSync(lock), 'legacy lock removed').toBe(false);
  expect(existsSync(join(root, 'migrate.guard.sqlite-journal')), 'guard journal removed').toBe(false);
});

it.each([false, true])('publishes the lock with its pid, with unsupported links=%s', unsupported => {
  const root = folder();
  links.unsupported = unsupported; links.contents.length = 0;
  try {
    expect(ensureProfilesRoot({ root, env: {} }).status, 'migration works on this volume').toBe('ready');
    if (!unsupported) expect(links.contents, 'pid is present before lock publication').toContain(String(process.pid));
    expect(readdirSync(root).sort(), 'temporary and legacy locks are removed').toEqual(['migrate.guard.sqlite', 'profiles']);
  } finally { links.unsupported = false; }
});
it('configures the guard busy wait before taking its writer lock', () => {
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
  try {
    ensureProfilesRoot({ root: folder(), env: {}, waitMs: 731 });
    const calls = exec.mock.calls.map(call => call[0]);
    expect(calls.indexOf('PRAGMA busy_timeout = 731'), 'guard uses requested wait').toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('PRAGMA busy_timeout = 731'), 'wait configured before BEGIN').toBeLessThan(calls.indexOf('BEGIN IMMEDIATE'));
  } finally { exec.mockRestore(); }
});

it('cleans a guard journal left after the migration lock was removed', () => {
  const root = folder();
  mkdirSync(join(root, 'profiles'));
  const journal = join(root, 'migrate.guard.sqlite-journal');
  writeFileSync(journal, 'interrupted');
  ensureProfilesRoot({ root, env: {} });
  expect(existsSync(journal), 'opening the guard recovers its leftover journal').toBe(false);
});

it('allows a fresh empty legacy lock time to receive its pid', () => {
  const root = folder();
  const lock = join(root, 'migrate.lock');
  writeFileSync(lock, '');
  let now = statSync(lock).mtimeMs;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now += 100);
  links.contents.length = 0;
  try {
    expect(ensureProfilesRoot({ root, env: {}, waitMs: 3_000 }).status, 'the start goes on after the grace time').toBe('ready');
    expect(links.contents.length, 'fresh empty lock waits before takeover').toBeGreaterThan(2);
  } finally { clock.mockRestore(); }
});


it.each([[false, false], [false, true], [true, false], [true, true]])('removes dead publication files on completed root=%s, linked=%s', (complete, linked) => {
  const root = folder();
  if (complete) mkdirSync(join(root, 'profiles'));
  writeFileSync(join(root, 'migrate.lock.4242'), '4242');
  if (linked) linkSync(join(root, 'migrate.lock.4242'), join(root, 'migrate.lock'));
  writeFileSync(join(root, 'migrate.lock.4243'), '4243');
  ensureProfilesRoot({ root, env: {}, isAlive: pid => pid === 4243 });
  expect(existsSync(join(root, 'migrate.lock.4242')), 'dead publication removed').toBe(false);
  expect(existsSync(join(root, 'migrate.lock.4243')), 'live publication retained').toBe(true);
});


// The legacy migration's sequence is copied from 58c4051: copy, write metadata,
// rename staging, then remove sources. No process or signal is needed to pause it.
it.each([false, true])('preserves legacy sources at every paused step without links=%s', unsupported => {
  for (let pause = 0; pause <= 8; pause++) {
    const root = folder();
    const stage = join(root, 'profiles.migrating.4242');
    const data = join(stage, 'default', 'data');
    const source = join(root, 'app.db');
    writeFileSync(source, 'whole database');
    const steps = [
      () => writeFileSync(join(root, 'migrate.lock'), '4242', { flag: 'wx' }),
      () => mkdirSync(data, { recursive: true }),
      () => writeFileSync(join(data, 'app.db'), readFileSync(source)),
      () => writeFileSync(join(stage, 'default', 'settings.json'), '{}'),
      () => writeFileSync(join(stage, 'default', 'profile.json'), '{}'),
      () => renameSync(stage, join(root, 'profiles')),
      () => rmSync(source),
      () => rmSync(join(root, 'migrate.lock')),
    ];
    for (const step of steps.slice(0, pause)) step();
    links.unsupported = unsupported;
    try {
      try { ensureProfilesRoot({ root, env: {}, pid: 999, isAlive: () => true, waitMs: 0 }); }
      catch (error) { expect(String(error), 'bounded refusal names the legacy lock').toContain('migrate.lock'); }
    } finally { links.unsupported = false; }
    // Legacy startup first checks profiles; a paused owner continues its own work.
    if (pause > 0) for (const step of steps.slice(pause)) step();
    const published = join(root, 'profiles', 'default', 'data', 'app.db');
    expect(readFileSync(existsSync(published) ? published : source, 'utf8'), `whole data after legacy step ${pause}`).toBe('whole database');
  }
});

it.each(['before', 'after'])('detaches a foreign staging tree when legacy publishes %s disposal rename', async timing => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = folder();
  const stage = join(root, 'profiles.migrating.4242');
  const source = join(root, 'app.db');
  const published = join(root, 'profiles');
  fs.mkdirSync(join(stage, 'default', 'data'), { recursive: true });
  fs.writeFileSync(source, 'whole database');
  fs.copyFileSync(source, join(stage, 'default', 'data', 'app.db'));
  const legacyPublish = () => {
    try { fs.renameSync(stage, published); }
    catch (error) {
      expect((error as NodeJS.ErrnoException).code, 'detached legacy staging cannot publish').toBe('ENOENT');
      return;
    }
    fs.rmSync(source);
  };
  let injected = false;
  links.step = (op, path, after) => {
    if (path !== stage || injected) return;
    if (op === 'remove') {
      // Recursive removal can yield after the database unlink and before the directory unlink.
      injected = true;
      fs.rmSync(join(stage, 'default', 'data', 'app.db'));
      legacyPublish();
    } else if (after === (timing === 'after')) {
      injected = true;
      legacyPublish();
    }
  };
  try { ensureProfilesRoot({ root, env: {}, isAlive: () => false }); }
  finally { links.step = undefined; }
  expect(injected, 'legacy publication interleaved at disposal').toBe(true);
  expect(fs.readFileSync(join(published, 'default', 'data', 'app.db'), 'utf8'), 'published database remains whole').toBe('whole database');
});


it('refuses a live lock that replaces a dead one during takeover', () => {
  const root = folder();
  const lock = join(root, 'migrate.lock');
  const source = join(root, 'app.db');
  writeFileSync(source, 'whole database');
  writeFileSync(lock, '4242');
  const isAlive = (pid: number) => {
    if (pid === 4242) { writeFileSync(lock, '4243'); return false; }
    return true;
  };
  expect(() => ensureProfilesRoot({ root, env: {}, isAlive, waitMs: 0 }), 'racing live holder produces a named refusal').toThrow(lock);
  expect(readFileSync(source, 'utf8'), 'source is untouched').toBe('whole database');
  expect(readFileSync(lock, 'utf8'), 'live lock is restored').toBe('4243');
});


it.each([false, true])('pauses the newer migration at each filesystem boundary with unsupported links=%s', async unsupported => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  // Every recorded before/after boundary is exercised, including the lock publication,
  // file copies, metadata writes, staging publication and source cleanup.
  for (let boundary = 0; ; boundary++) {
    const root = folder();
    const lock = join(root, 'migrate.lock');
    const stage = join(root, 'profiles.migrating.4242');
    const published = join(root, 'profiles');
    const files = ['app.db', 'app.db-wal', 'app.db-shm', 'session-events/event', 'Partitions/service/Cookies'];
    for (const name of files) {
      fs.mkdirSync(join(root, name, '..'), { recursive: true });
      fs.writeFileSync(join(root, name), name);
    }
    let steps = 0;
    let legacyRan = false;
    const legacy = () => {
      if (fs.existsSync(published)) return;
      try { fs.writeFileSync(lock, '4242', { flag: 'wx' }); }
      catch (error) {
        expect((error as NodeJS.ErrnoException).code, 'legacy waits for the filled live lock').toBe('EEXIST');
        expect(fs.readFileSync(lock, 'utf8'), 'new owner pid precedes publication').toBe('999');
        return;
      }
      legacyRan = true;
      const data = join(stage, 'default', 'data');
      fs.mkdirSync(data, { recursive: true });
      for (const name of files) fs.cpSync(join(root, name), join(data, name));
      fs.writeFileSync(join(stage, 'default', 'settings.json'), '{}');
      fs.writeFileSync(join(stage, 'default', 'profile.json'), '{}');
      fs.renameSync(stage, published);
      for (const name of files) fs.rmSync(join(root, name));
      fs.unlinkSync(lock);
    };
    links.step = () => { if (steps++ === boundary) legacy(); };
    links.unsupported = unsupported;
    try {
      try { ensureProfilesRoot({ root, env: {}, pid: 999, isAlive: () => true, waitMs: 0 }); }
      catch (error) { expect(String(error), 'unsafe start is refused with its lock path').toContain(lock); }
    } finally { links.step = undefined; links.unsupported = false; }
    const location = fs.existsSync(published) ? join(published, 'default', 'data') : root;
    for (const name of files) expect(fs.readFileSync(join(location, name), 'utf8'), `whole ${name} at boundary ${boundary}, legacy ran=${legacyRan}`).toBe(name);
    if (boundary >= steps) break;
    expect(boundary, 'finite filesystem schedule').toBeLessThan(200);
  }
});


it('opens published profiles without waiting for a live legacy lock and defers cleanup', () => {
  const root = folder();
  ensureProfilesRoot({ root, env: {} });
  const marker = join(root, 'profiles', 'default', 'migration-sources.json');
  writeFileSync(marker, JSON.stringify(['app.db']));
  writeFileSync(join(root, 'app.db'), 'source');
  writeFileSync(join(root, 'migrate.lock'), '4242');
  const start = Date.now();
  expect(ensureProfilesRoot({ root, env: {}, isAlive: () => true, waitMs: 2000 }), 'published profiles open').toEqual({ status: 'ready' });
  expect(Date.now() - start, 'a live legacy lock consumes no wait').toBeLessThan(900);
  expect(readFileSync(join(root, 'migrate.lock'), 'utf8'), 'foreign lock retained').toBe('4242');
  expect(existsSync(marker), 'cleanup marker retained').toBe(true);
  expect(existsSync(join(root, 'app.db')), 'sources retained until cleanup owns the lock').toBe(true);
  ensureProfilesRoot({ root, env: {}, isAlive: () => false });
  expect(existsSync(marker), 'later start completes cleanup').toBe(false);
  expect(existsSync(join(root, 'app.db')), 'later start removes sources').toBe(false);
});

it.each([false, true])('sweeps only migration staging names with published profiles: %s', published => {
  const root = folder();
  if (published) ensureProfilesRoot({ root, env: {} });
  const uuid = '01234567-89ab-4cde-8fab-0123456789ab';
  const removed = ['profiles.migrating', 'profiles.migrating.4242', `profiles.migrating.discard-${uuid}`, `profiles.migrating.4242.discard-${uuid}`];
  const retained = ['profiles.migrating.notes', 'profiles.migrating.4242.backup', 'profiles.migrating.4242.discard-dead', `profiles.migrating.x.discard-${uuid}`, `profiles.migrating.4242.discard-${uuid}.backup`];
  for (const name of [...removed, ...retained]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'data'), 'keep until discarded');
  }
  ensureProfilesRoot({ root, env: {} });
  for (const name of removed) expect(existsSync(join(root, name)), `staging removed: ${name}`).toBe(false);
  for (const name of retained) expect(readFileSync(join(root, name, 'data'), 'utf8'), `unrelated name retained: ${name}`).toBe('keep until discarded');
});


it('retries interrupted disposal without changing the detached name', () => {
  const root = folder();
  ensureProfilesRoot({ root, env: {} });
  const name = 'profiles.migrating.4242.discard-01234567-89ab-4cde-8fab-0123456789ab';
  const detached = join(root, name);
  mkdirSync(detached);
  writeFileSync(join(detached, 'data'), 'source');
  links.step = (op, path) => {
    if (op === 'remove' && path.includes('.discard-')) throw new Error('interrupted disposal');
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(ensureProfilesRoot({ root, env: {} }), 'published profiles open despite disposal failure').toEqual({ status: 'ready' });
    expect(warn, 'cleanup failure is logged with its path').toHaveBeenCalledWith('profile staging cleanup failed', detached, expect.any(Error));
    expect(existsSync(detached), 'detached name stays recognizable after another interruption').toBe(true);
  } finally { links.step = undefined; warn.mockRestore(); }
  ensureProfilesRoot({ root, env: {} });
  expect(readdirSync(root).filter(entry => entry.includes('migrating')), 'next start removes the interrupted disposal').toEqual([]);
});


it.each([false, true])('checks the milestone-one process only without profiles, published=%s', published => {
  const root = folder();
  if (published) ensureProfilesRoot({ root, env: {} });
  mkdirSync(join(root, 'profiles.migrating.4242'));
  symlinkSync('host-4243', join(root, 'SingletonLock'));
  const isAlive = vi.fn(() => true);
  expect(ensureProfilesRoot({ root, env: {}, isAlive }), 'published root opens despite a reused singleton pid').toEqual({ status: published ? 'ready' : 'busy' });
  expect(isAlive.mock.calls.length, 'only an unpublished root checks the singleton process').toBe(published ? 0 : 1);
});
