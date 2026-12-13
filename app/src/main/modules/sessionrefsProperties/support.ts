import { deepStrictEqual } from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import { afterEach, beforeEach, it, onTestFinished, vi } from 'vitest';
import { CommandRegistry } from '../../../core/commands';
import { createAppEventBus } from '../../../core/events';
import type { Label } from '../../../core/import/types';
import { projectFolderOf } from '../../../core/session/projectFolder';
import type { SessionService } from '../../../core/session/types';
import { openStore } from '../../../core/store';
import { InMemoryTreeService } from '../../../core/tree/InMemoryTreeService';
import * as profiles from '../profile';
import * as refs from '../sessionrefs';

export const stamp = '2026-03-01T10:00:00.000Z';
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(stamp));
});
afterEach(() => vi.useRealTimers());

type Property = (seeds: AsyncIterable<number>, signal: AbortSignal) => Promise<void>;

export function property(name: string, run: Property, examples: readonly [number, string][] = [], defaultRuns = 75) {
  const count = Number(process.env.AGIDE_REFS_PROPERTY_RUNS ?? defaultRuns);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Expected a positive property case count.');

  function chunk(title: string, first: number, last: number) {
    it(title, { timeout: 60_000 }, async ({ signal }) => {
      let work: Promise<void>;
      async function* seeds() {
        // Finish the active case before closing its database and restoring spies after a timeout.
        onTestFinished(async () => { await Promise.allSettled([work]); });
        for (let seed = first; seed <= last; seed++) {
          await scheduler.yield();
          signal.throwIfAborted();
          yield seed;
        }
      }
      work = run(seeds(), signal);
      await work;
    });
  }

  for (const [seed, example] of examples) chunk(example + ' (seed ' + seed + ')', seed, seed);
  const base = Number(process.env.AGIDE_REFS_PROPERTY_BASE ?? 0);
  if (!Number.isSafeInteger(base) || base < 0 || !Number.isSafeInteger(base + count)) throw new Error('Invalid seed range.');
  for (let first = base + 1; first <= base + count; first += 25) {
    const last = Math.min(first + 24, base + count);
    chunk(name + ' (seeds ' + first + '–' + last + ')', first, last);
  }
}

export function propertyCase(
  name: string,
  run: (seed: number, rand: (limit: number) => number, signal: AbortSignal) => Promise<void>,
  examples: readonly [number, string][] = [],
  defaultRuns = 75,
) {
  property(name, async (seeds, signal) => {
    for await (const seed of seeds) await run(seed, random(seed), signal);
  }, examples, defaultRuns);
}

export function random(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) % limit;
  };
}

export function check(name: string, seed: number, actual: unknown, expected: unknown, steps: () => string) {
  deepStrictEqual(actual, expected, name + ' at seed ' + seed + ' (' + steps() + ')');
}

export function scratch() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ref-property-'));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

export const user = (content: unknown) => ({ type: 'user', message: { content }, timestamp: stamp });
export const use = (id: string, name: string, input: unknown) => ({
  type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] }, timestamp: stamp,
});
export const result = (id: string, content: unknown) => user([{ type: 'tool_result', tool_use_id: id, content }]);
export const link = (n: number) => ({ type: 'pr-link', prRepository: 'sample/repo', prNumber: n, timestamp: stamp });
export const line = (record: unknown) => JSON.stringify(record) + '\n';
export const key = (n: number) => 'APP-' + n;
export const label = (n: number): Label => ({ refKind: 'jira', refKey: key(n), relation: 'mentioned',
  addedBy: 'scan', suppressed: false, inUserMessage: false, firstSeenAt: stamp });
export const ordered = (rows: Label[]) => rows.slice().sort((a, b) =>
  (a.refKey + a.relation).localeCompare(b.refKey + b.relation));

export async function moduleRig(root: string, signal?: AbortSignal) {
  const dbPath = join(root, 'profile.db');
  const db = openStore(':memory:');
  const ctx = { db, dataDir: root, events: createAppEventBus(), commands: new CommandRegistry() };
  const profile = await profiles.init(ctx);
  profile.service.store.updateSettings(profile.service.id, { claudeConfig: { mode: 'directory', path: root } });
  const dir = join(root, 'projects', projectFolderOf(root));
  mkdirSync(dir, { recursive: true });
  const file = (id: string) => join(dir, id + '.jsonl');
  onTestFinished(async () => { await profile.dispose?.(); db.close(); });
  function start(sessions: SessionService, database = db, nextTurn = async () => {}, task = false) {
    signal?.throwIfAborted();
    let tick: (() => void) | undefined;
    const handle = refs.init({ ...ctx, db: database }, { tree: new InMemoryTreeService(), sessions, profile: profile.service,
      startedByTask: () => task, nextTurn,
      every: cb => { tick = cb; return () => { tick = undefined; }; } });
    const abort = () => { void handle.dispose(); };
    signal?.addEventListener('abort', abort, { once: true });
    const dispose = () => {
      signal?.removeEventListener('abort', abort);
      return handle.dispose();
    };
    return { service: handle.service, dispose, stopPolling: handle.stopPolling, tick: () => { signal?.throwIfAborted(); tick?.(); }, hasTimer: () => !!tick };
  }
  return { db, dbPath, file, start, profile: profile.service };
}
