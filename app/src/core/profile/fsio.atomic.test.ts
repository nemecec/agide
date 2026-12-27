import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
const fault = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, writeSync: (fd: number, data: string) => fs.writeSync(fd, data.slice(0, 4)), writeFileSync: (fd: number | string, data: string) => {
    if (fault.fail && typeof fd === 'number') { fs.writeSync(fd, data.slice(0, 4)); throw Error('ENOSPC'); }
    fs.writeFileSync(fd, data);
  } };
});
import { writeFileAtomic } from './fsio';
const roots: string[] = [];
afterEach(() => { fault.fail = false; for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it.each([false, true])('publishes complete bytes or preserves the target (failure %s)', fail => {
  const root = mkdtempSync(join(tmpdir(), 'profile-write-')); roots.push(root); const path = join(root, 'settings');
  writeFileSync(path, 'old'); fault.fail = fail;
  if (fail) expect(() => writeFileAtomic(path, 'complete text'), 'write failure propagates').toThrow('ENOSPC');
  else writeFileAtomic(path, 'complete text');
  expect(readFileSync(path, 'utf8'), 'target has complete bytes').toBe(fail ? 'old' : 'complete text');
  expect(readdirSync(root), 'no temporary file survives').toEqual(['settings']);
});
