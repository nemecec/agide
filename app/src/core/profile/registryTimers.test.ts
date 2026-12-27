import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
const fault = vi.hoisted(() => ({ write: false, list: false, watched: () => {} }));
vi.mock('./registryStatus', () => ({ processLiveness: { isAlive: () => false, now: () => new Date() }, statusOf: () => ({ profileId: 'default', running: true }) }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs,
    watch: (_path: unknown, callback: () => void) => { fault.watched = callback; return { close() {}, on() {} }; },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => { if (fault.write) throw Error('full'); return fs.writeFileSync(...args); },
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => { if (fault.list) throw Error('unreadable'); return fs.readdirSync(...args); },
  };
});
import { FileProfileRegistry } from './FileProfileRegistry';
const roots: string[] = [];
afterEach(() => { fault.write = false; fault.list = false; vi.restoreAllMocks(); vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
it.each(['write', 'list'] as const)('contains registry %s failures and recovers', async kind => {
  vi.useFakeTimers(); const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = mkdtempSync(join(tmpdir(), 'registry-timer-')); roots.push(root);
  const registry = new FileProfileRegistry({ root, profileId: 'default', heartbeatMs: 10, pollMs: 10 });
  registry.publish({ unread: 2 }); registry.subscribe(() => {});
  try {
    fault[kind] = true; await vi.advanceTimersByTimeAsync(30);
    expect(report, 'failure streak is reported once').toHaveBeenCalledTimes(1);
    fault[kind] = false; await vi.advanceTimersByTimeAsync(20);
    expect(report, 'recovery is reported').toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(join(root, 'registry', 'default.json'), 'utf8')).unread, 'heartbeat writes valid bytes after recovery').toBe(2);
  } finally { registry.dispose(); }
});

it('contains errors from the directory watcher debounce and recovers', async () => {
  vi.useFakeTimers(); const report = vi.spyOn(console, 'error').mockImplementation(() => {});
  const root = mkdtempSync(join(tmpdir(), 'registry-watch-')); roots.push(root);
  const registry = new FileProfileRegistry({ root, profileId: 'default' });
  registry.subscribe(() => {});
  try {
    fault.list = true; fault.watched(); await vi.advanceTimersByTimeAsync(60);
    expect(report, 'debounced check reports its error').toHaveBeenCalledTimes(1);
    fault.list = false; fault.watched(); await vi.advanceTimersByTimeAsync(60);
    expect(report, 'debounced check reports recovery').toHaveBeenCalledTimes(2);
  } finally { registry.dispose(); }
});
