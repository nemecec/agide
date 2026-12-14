import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { FakeSessionService } from '../session/FakeSessionService';
import { MemorySessionRefsStore, scanTranscriptForRefs } from './index';
import { SessionRefsTailer, type ScanRefs } from './tailer';

const turn = (text: string) => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';

async function rig(customScan?: ScanRefs, withoutTranscript = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'reference-tail-'));
  const sessions = new FakeSessionService();
  const session = await sessions.create({ id: 'local', folderId: 'work', cwd: root });
  const path = join(root, session.id + '.jsonl');
  const store = new MemorySessionRefsStore();
  const scan: ScanRefs = async (id, file, context, signal) => {
    await scanTranscriptForRefs({ sessionId: id, path: file, store, signal, projectKeys: context.jiraProjectKeys });
  };
  let tick!: () => void;
  const cancel = vi.fn();
  const tailer = new SessionRefsTailer({
    sessions, pathOf: () => (withoutTranscript ? undefined : path), contextOf: () => ({ jiraProjectKeys: [], startedByTask: false }),
    scan: customScan ?? scan, deleteSession: id => store.deleteSession(id),
    every: callback => { tick = callback; return cancel; },
  });
  onTestFinished(async () => { await tailer.dispose(); rmSync(root, { recursive: true, force: true }); });
  return { path, root, sessions, store, tick, tailer, cancel };
}

it('coalesces clock ticks while a scan runs and scans again at exit', async () => {
  const release = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const scan = vi.fn(async () => { peak = Math.max(peak, ++active); await release.promise; active--; });
  const f = await rig(scan);
  try {
    f.tick();
    await Promise.resolve();
    f.tick();
    f.tick();
    await f.sessions.stop('local');
    release.resolve();
    await f.tailer.idle();
    expect(peak).toBe(1);
    expect(scan).toHaveBeenCalledTimes(2);
    f.tick();
    await f.tailer.idle();
    expect(scan).toHaveBeenCalledTimes(2);
  } finally { release.resolve(); }
});

it('resumes at the saved offset and rereads a shorter transcript', async () => {
  const f = await rig();
  const prior = turn('DEMO-1');
  writeFileSync(f.path, prior + turn('DEMO-2'));
  f.store.setOffset('local', { path: f.path, offset: Buffer.byteLength(prior), mtimeMs: 0 });
  f.tick();
  await f.tailer.idle();
  expect(f.store.labelsOf('local').map(label => label.refKey)).toEqual(['DEMO-2']);
  writeFileSync(f.path, turn('DEMO-3'));
  await f.sessions.stop('local');
  await f.tailer.idle();
  expect(f.store.labelsOf('local').map(label => label.refKey)).toEqual(['DEMO-3']);
});

it('skips missing files and links quietly', async () => {
  const f = await rig();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    f.tick();
    await f.tailer.idle();
    const other = join(f.root, 'outside');
    writeFileSync(other, turn('DEMO-1'));
    symlinkSync(other, f.path);
    f.tick();
    await f.tailer.idle();
    expect(f.store.hasScanned('local')).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally { warn.mockRestore(); }
});

it('aborts the active scan and drops a queued final read when the profile closes', async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const scan: ScanRefs = vi.fn(async (_id, _path, _context, signal) => { entered.resolve(signal); await release.promise; });
  const f = await rig(scan);
  f.tick();
  const signal = await entered.promise;
  await f.sessions.stop('local');
  const closing = f.tailer.dispose();
  try { expect(signal.aborted).toBe(true); } finally { release.resolve(); await closing; }
  expect(scan).toHaveBeenCalledOnce();
  expect(f.cancel).toHaveBeenCalled();
});

it('waits for the running scan before the final pass even when another turn is available', async () => {
  vi.useFakeTimers({ toFake: ['setImmediate', 'clearImmediate'] });
  const release = Promise.withResolvers<void>();
  const scan = vi.fn(() => release.promise);
  const f = await rig(scan);
  try {
    f.tick();
    await Promise.resolve();
    await f.sessions.stop('local');
    await vi.runAllTimersAsync();
    expect(scan).toHaveBeenCalledOnce();
    release.resolve();
    await vi.runAllTimersAsync();
    await f.tailer.idle();
    expect(scan).toHaveBeenCalledTimes(2);
  } finally { release.resolve(); vi.useRealTimers(); }
});

it('reads a transcript at once for a catch-up, without waiting for a tick', async () => {
  const f = await rig();
  writeFileSync(f.path, turn('DEMO-1'));
  await f.tailer.catchUp('local');
  expect(f.store.labelsOf('local').map(label => label.refKey), 'the labels of the text written before the call').toEqual(['DEMO-1']);
  writeFileSync(f.path, turn('DEMO-1') + turn('DEMO-2'));
  await f.tailer.catchUp('local');
  expect(f.store.labelsOf('local').map(label => label.refKey), 'the next catch-up reads on from the stored offset').toEqual(['DEMO-1', 'DEMO-2']);
});

it('runs the catch-up scan after the scan that runs and returns when it ended', async () => {
  const release = Promise.withResolvers<void>();
  const log: string[] = [];
  let calls = 0;
  const scan: ScanRefs = vi.fn(async () => {
    const n = ++calls;
    log.push('start ' + n);
    if (n === 1) await release.promise;
    log.push('end ' + n);
  });
  const f = await rig(scan);
  f.tick();
  await Promise.resolve();
  let caught = false;
  const catching = f.tailer.catchUp('local').then(() => { caught = true; });
  await Promise.resolve();
  expect(caught, 'the catch-up waits for the running scan').toBe(false);
  expect(log, 'the running scan has not ended and no second scan started').toEqual(['start 1']);
  release.resolve();
  await catching;
  expect(log, 'one more scan ran after the first and ended before the catch-up returned').toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
});

it('returns after the time it is given when the scan does not end', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const never = Promise.withResolvers<void>();
  const scan: ScanRefs = vi.fn(() => never.promise);
  const f = await rig(scan);
  try {
    let caught = false;
    const catching = f.tailer.catchUp('local', 50).then(() => { caught = true; });
    await vi.advanceTimersByTimeAsync(49);
    expect(caught, 'the catch-up waits before the time is up').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await catching;
    expect(caught, 'the catch-up returns when the time is up').toBe(true);
    expect(vi.getTimerCount(), 'the timer of the catch-up is gone once it returned').toBe(0);
  } finally { never.resolve(); vi.useRealTimers(); }
});

it('gives up on a scan that does not end after three seconds when no time is given', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const never = Promise.withResolvers<void>();
  const f = await rig(vi.fn(() => never.promise));
  try {
    let caught = false;
    const catching = f.tailer.catchUp('local').then(() => { caught = true; });
    await vi.advanceTimersByTimeAsync(2999);
    expect(caught, 'the catch-up waits just before three seconds').toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await catching;
    expect(caught, 'returned after three seconds').toBe(true);
  } finally { never.resolve(); vi.useRealTimers(); }
});

it('clears its timer when the scan ends first', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = await rig(vi.fn(async () => {}));
  try {
    await f.tailer.catchUp('local', 60_000);
    expect(vi.getTimerCount(), 'no timer is left behind').toBe(0);
  } finally { vi.useRealTimers(); }
});

it('does nothing for a catch-up of a session without a transcript or that is not known, and never rejects', async () => {
  const scan = vi.fn(async () => {});
  const f = await rig(scan, true);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await f.tailer.catchUp('local');
    await f.tailer.catchUp('unknown');
    expect(scan, 'no scan without a transcript path and none for an unknown session').not.toHaveBeenCalled();
    expect(warn, 'an unknown session is left alone without a failed scan').not.toHaveBeenCalled();
    const failing = await rig(vi.fn(async () => { throw new Error('read failed'); }));
    await expect(failing.tailer.catchUp('local'), 'a failed scan is not an error of the caller').resolves.toBeUndefined();
    expect(warn, 'the failure is logged without details').toHaveBeenCalledWith('Session reference scan failed.');
  } finally { warn.mockRestore(); }
});
