import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTrees } from './tempTrees';
import { isAlive, makeWorkerDir, sweepDeadWorkerDirs } from './workerDirs';

/** Above the highest pid of Linux (2^22) and of macOS, so that no process has it. */
const UNUSED_PID = 2 ** 22 + 1;
const bases: string[] = [];
const scratch = (): string => {
  const base = mkdtempSync(join(tmpdir(), 'worker-dirs-'));
  bases.push(base);
  return base;
};
afterEach(() => removeTrees(...bases.splice(0)));

describe('makeWorkerDir', () => {
  it('names the directory with the pid of the run', () => {
    const parent = scratch();
    const dir = makeWorkerDir(parent, 4242);
    expect(basename(dir), 'the name carries the pid').toMatch(/^agide-test-worker-4242-[A-Za-z0-9]+$/);
    expect(existsSync(dir), 'the directory exists').toBe(true);
  });
});

describe('sweepDeadWorkerDirs', () => {
  it('removes the directory of a dead run and keeps the directory of a live run', () => {
    const parent = scratch();
    const dead = makeWorkerDir(parent, 4242);
    const live = makeWorkerDir(parent, 4343);
    const removed = sweepDeadWorkerDirs(parent, (pid) => pid === 4343);
    expect(removed, 'only the dead run is reported').toEqual([basename(dead)]);
    expect(existsSync(dead), 'the dead run left nothing').toBe(false);
    expect(existsSync(live), 'the live run keeps its directory').toBe(true);
  });

  it('treats the run that sweeps as alive', () => {
    const parent = scratch();
    const own = makeWorkerDir(parent);
    expect(sweepDeadWorkerDirs(parent), 'the own directory is not removed').toEqual([]);
    expect(existsSync(own), 'the own directory exists').toBe(true);
  });

  it('leaves names without a usable pid alone and never asks whether pid 0 or 1 lives', () => {
    const parent = scratch();
    const names = ['agide-test-worker-AbC123', 'agide-test-worker-0-abc', 'agide-test-worker-1-abc', 'agide-test-worker-12x-abc', 'other-4242-abc', 'not-agide-test-worker-4242-abc'];
    for (const name of names) mkdirSync(join(parent, name));
    const asked: number[] = [];
    const removed = sweepDeadWorkerDirs(parent, (pid) => {
      asked.push(pid);
      return false;
    });
    expect(removed, 'nothing is removed').toEqual([]);
    expect(asked, 'no pid is probed').toEqual([]);
    for (const name of names) expect(existsSync(join(parent, name)), `${name} stays`).toBe(true);
  });

  it('goes on with the next directory when one cannot be removed', () => {
    const parent = scratch();
    const stuck = makeWorkerDir(parent, 4242);
    const free = makeWorkerDir(parent, 4343);
    const remove = (path: string): void => {
      if (path.includes('-4242-')) throw new Error('busy');
      removeTrees(path);
    };
    expect(sweepDeadWorkerDirs(parent, () => false, remove), 'the removable directory is reported').toEqual([basename(free)]);
    expect(existsSync(stuck), 'the directory that cannot be removed stays').toBe(true);
    expect(existsSync(free), 'the next directory is removed').toBe(false);
  });

  it('reports a pid that is not alive on this machine as dead', () => {
    const parent = scratch();
    const dir = makeWorkerDir(parent, UNUSED_PID);
    expect(sweepDeadWorkerDirs(parent), 'the directory of an unused pid is removed').toEqual([basename(dir)]);
  });
});

describe('isAlive', () => {
  const failing = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  it('counts a process that the probe reaches as alive', () => {
    expect(isAlive(4242, () => true), 'the probe went through').toBe(true);
  });

  it('counts a process of another user as alive', () => {
    expect(isAlive(4242, failing('EPERM')), 'the probe is refused for lack of rights').toBe(true);
  });

  it('counts a process that does not exist as dead', () => {
    expect(isAlive(4242, failing('ESRCH')), 'no such process').toBe(false);
  });

  it('probes with signal 0 only', () => {
    const sent: unknown[][] = [];
    isAlive(4242, (...args) => sent.push(args));
    expect(sent, 'one probe of the pid with signal 0').toEqual([[4242, 0]]);
  });
});
