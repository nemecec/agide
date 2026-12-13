import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { FakeSessionService } from '../session/FakeSessionService';
import { MemorySessionRefsStore, scanTranscriptForRefs } from './index';
import { SessionRefsTailer, type ScanRefs } from './tailer';

const turn = (text: string) => JSON.stringify({ type: 'user', message: { content: text } }) + '\n';

async function rig(customScan?: ScanRefs) {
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
    sessions, pathOf: () => path, contextOf: () => ({ jiraProjectKeys: [], startedByTask: false }),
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
