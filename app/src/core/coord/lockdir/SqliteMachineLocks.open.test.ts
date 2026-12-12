import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LockdirKit } from './lockdirTestKit';
import { LEDGER_FILE } from './SqliteMachineLocks';

/**
 * A failed open leaves nothing behind (0051 section 9.1): whichever step of the constructor fails (the ledger, the `lstat` of the
 * liveness file, the search for stray liveness files), every connection the open made is closed and its own liveness file is
 * gone, so a retry loop leaks no handle and no file. The file system and SQLite are wrapped to make a step fail and to see which
 * connections are open.
 */

const hooks = vi.hoisted(() => ({
  /** Throws for a path when it returns an error. */
  lstat: undefined as ((path: string) => Error | undefined) | undefined,
  /** Throws for a path when it returns an error. */
  chmod: undefined as ((path: string) => Error | undefined) | undefined,
  /** Replaces the listing of the lock directory. */
  readdir: undefined as ((names: string[]) => Iterable<string>) | undefined,
  /** Every connection made through `node:sqlite`, in order. */
  opened: [] as { readonly isOpen: boolean }[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: ((path: string, ...rest: unknown[]) => {
      const error = hooks.lstat?.(String(path));
      if (error !== undefined) throw error;
      return (actual.lstatSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.lstatSync,
    chmodSync: ((path: string, ...rest: unknown[]) => {
      const error = hooks.chmod?.(String(path));
      if (error !== undefined) throw error;
      return (actual.chmodSync as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.chmodSync,
    readdirSync: ((path: string, ...rest: unknown[]) => {
      const names = (actual.readdirSync as (...args: unknown[]) => string[])(path, ...rest);
      return hooks.readdir === undefined ? names : hooks.readdir(names);
    }) as typeof actual.readdirSync,
  };
});

vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>();
  class TrackedDatabase extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      super(...args);
      hooks.opened.push(this);
    }
  }
  return { ...actual, DatabaseSync: TrackedDatabase };
});

const kit = new LockdirKit();
afterEach(() => {
  hooks.lstat = undefined;
  hooks.chmod = undefined;
  hooks.readdir = undefined;
  kit.cleanUp();
  hooks.opened.length = 0;
});

/**
 * The first `lstat` of the file asks whether it exists, the second is the mode check of the liveness lock; the third is the
 * constructor's own, which fails.
 */
function refuseConstructorLstat(name: string): (path: string) => Error | undefined {
  let seen = 0;
  return (path) => (path.endsWith(name) && ++seen === 3 ? new Error('lstat refused') : undefined);
}

/** The liveness files of the directory, without the journals of the instances that hold them. */
const liveFiles = (directory: string): string[] => readdirSync(directory).filter((name) => name.startsWith('live-') && name.endsWith('.sqlite'));
/** Every file of an instance, its journal included. */
const filesOf = (directory: string, instanceId: string): string[] => readdirSync(directory).filter((name) => name.includes(instanceId));

/** Runs a failing open and answers the connections it made. */
function failingOpen(directory: string, instanceId: string, expected: RegExp): { readonly isOpen: boolean }[] {
  const before = hooks.opened.length;
  expect(() => kit.instance(directory, { profileId: 'work', instanceId }), 'the open fails').toThrow(expected);
  return hooks.opened.slice(before);
}

describe('a failed open of SqliteMachineLocks', () => {
  it('at the ledger leaves no open connection and no liveness file', () => {
    const directory = kit.directory();
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, LEDGER_FILE), 'a file in the place of the ledger that is not a database');
    const made = failingOpen(directory, 'ledger-instance', /not a database/);
    expect(made.length, 'the liveness file and the ledger were opened').toBeGreaterThanOrEqual(2);
    expect(made.filter((db) => db.isOpen), 'no connection left open').toEqual([]);
    expect(filesOf(directory, 'ledger-instance'), 'no liveness file left').toEqual([]);
  });

  it('at the mode of its liveness file leaves no open connection and no liveness file', () => {
    const directory = kit.directory();
    hooks.chmod = (path) => (path.endsWith('live-chmod-instance.sqlite') ? new Error('chmod refused') : undefined);
    const made = failingOpen(directory, 'chmod-instance', /chmod refused/);
    hooks.chmod = undefined;
    expect(made.length, 'the liveness file was opened').toBe(1);
    expect(made.filter((db) => db.isOpen), 'no connection left open').toEqual([]);
    expect(filesOf(directory, 'chmod-instance'), 'no liveness file left').toEqual([]);
  });

  it('at the mode of a liveness file that it cannot look at first leaves that file', () => {
    const directory = kit.directory();
    let seen = 0;
    hooks.lstat = (path) => {
      if (!path.endsWith('live-hidden-instance.sqlite') || ++seen !== 1) return undefined;
      return Object.assign(new Error('lstat refused'), { code: 'EACCES' });
    };
    hooks.chmod = (path) => (path.endsWith('live-hidden-instance.sqlite') ? new Error('chmod refused') : undefined);
    failingOpen(directory, 'hidden-instance', /chmod refused/);
    hooks.chmod = undefined;
    hooks.lstat = undefined;
    expect(filesOf(directory, 'hidden-instance'), 'a file that might not be its own stays').toEqual(['live-hidden-instance.sqlite']);
  });

  it('at the liveness lock of an id that a live instance holds leaves that instance its file', () => {
    const directory = kit.directory();
    kit.instance(directory, { profileId: 'home', instanceId: 'taken-instance' });
    failingOpen(directory, 'taken-instance', /locked/);
    expect(liveFiles(directory), 'the file of the live instance stays').toEqual(['live-taken-instance.sqlite']);
  });

  it('at the lstat of its liveness file leaves no open connection and no liveness file', () => {
    const directory = kit.directory();
    hooks.lstat = refuseConstructorLstat('live-lstat-instance.sqlite');
    const made = failingOpen(directory, 'lstat-instance', /lstat refused/);
    hooks.lstat = undefined;
    expect(made.length, 'the liveness file was opened').toBeGreaterThanOrEqual(1);
    expect(made.filter((db) => db.isOpen), 'no connection left open').toEqual([]);
    expect(filesOf(directory, 'lstat-instance'), 'no liveness file left').toEqual([]);
  });

  it('in the search for stray liveness files leaves no open connection, its probes included, and no liveness file', () => {
    const directory = kit.directory();
    kit.instance(directory, { profileId: 'home', instanceId: 'old-live-instance' });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(join(directory, 'live-old-live-instance.sqlite'), old, old);
    // The listing gives the old file of a live instance, which is probed, and then fails.
    hooks.readdir = (names) => ({
      *[Symbol.iterator]() {
        yield* names.filter((name) => name === 'live-old-live-instance.sqlite');
        throw new Error('the directory cannot be listed');
      },
    });
    const made = failingOpen(directory, 'stray-instance', /cannot be listed/);
    hooks.readdir = undefined;
    expect(made.length, 'the liveness file, the ledger and a probe were opened').toBeGreaterThanOrEqual(3);
    expect(made.filter((db) => db.isOpen), 'no connection left open').toEqual([]);
    expect(filesOf(directory, 'stray-instance'), 'no liveness file left').toEqual([]);
    expect(liveFiles(directory), 'the liveness file of the live instance stays').toEqual(['live-old-live-instance.sqlite']);
  });

  it('can be tried again and then opens', () => {
    const directory = kit.directory();
    hooks.lstat = refuseConstructorLstat('live-again-instance.sqlite');
    failingOpen(directory, 'again-instance', /lstat refused/);
    hooks.lstat = undefined;
    expect(() => kit.instance(directory, { profileId: 'work', instanceId: 'again-instance' }), 'the second open').not.toThrow();
    expect(liveFiles(directory), 'its liveness file').toEqual(['live-again-instance.sqlite']);
  });
});
