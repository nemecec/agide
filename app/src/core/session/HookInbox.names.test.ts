import { existsSync, mkdirSync, openSync, constants, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { SessionWatcher } from '../usage/SessionWatcher';
import { HookInbox } from './HookInbox';

const state = vi.hoisted(() => ({ reads: 0, failAt: 0 }));
vi.mock('../claudefs/directories', async importOriginal => {
  const original = await importOriginal<typeof import('../claudefs/directories')>();
  return { ...original, openDirectory: (path: string) => {
    mkdirSync(path, { recursive: true });
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
    return { fd, get path() {
      if (++state.reads === state.failAt) throw new Error('Directory unavailable.');
      return path;
    } };
  } };
});
afterEach(() => { state.failAt = 0; removeTempDirs(); });

it('keeps a hook when a directory check fails during its read', () => {
  const dir = join(tempDir('inbox-names'), 'events');
  const seen: unknown[] = [];
  const inbox = new HookInbox(dir, record => seen.push(record));
  try {
    writeFileSync(join(dir, 'record.json'), '{"read":true}');
    state.reads = 0;
    state.failAt = 4;
    inbox.drain();
    expect(existsSync(join(dir, 'record.json'))).toBe(true);
    expect(seen).toEqual([]);
    state.failAt = 0;
    inbox.drain();
    expect(seen).toEqual([{ read: true }]);
  } finally { inbox.stop(); }
});

it('checks the held directory before removing a stale temporary file', () => {
  const dir = join(tempDir('inbox-names'), 'events');
  const inbox = new HookInbox(dir, () => {});
  try {
    const watcher = new SessionWatcher({ sessionId: 's', eventsDir: dir, now: () => Date.now(), onFacts: () => {} });
    writeFileSync(join(dir, 'tmp-old'), 'keep');
    utimesSync(join(dir, 'tmp-old'), 0, 0);
    state.reads = 0;
    // The status open uses a path; the sweep then enters the held directory.
    state.failAt = 3;
    watcher.poll();
    expect(existsSync(join(dir, 'tmp-old'))).toBe(true);
  } finally { state.failAt = 0; inbox.stop(); }
});
