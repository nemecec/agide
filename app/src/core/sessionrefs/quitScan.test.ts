import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { MemorySessionRefsStore } from './MemorySessionRefsStore';
import { drainOnQuit, QUIT_SCAN_MS } from './quitScan';
import { REF_SCAN_TURN_BYTES } from './tailerTurns';

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ref-quit-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const store = new MemorySessionRefsStore();
  const scan = (id: string) => ({ sessionId: id, path: join(root, id), anchor: root });
  return { root, store, scan };
}

it('shares the quit byte budget across sessions and checks each directory', async () => {
  const { root, store, scan } = fixture();
  const slice = 1024 * 1024;
  const bytes = ' '.repeat(slice - 1) + '\n';
  const first = scan('first');
  const second = scan('second');
  const third = scan('third');
  for (const { path } of [first, second, third]) writeFileSync(path, bytes);
  symlinkSync(root, join(root, 'alias'));
  const linked = { ...scan('linked'), path: join(root, 'alias', 'third') };
  await drainOnQuit(undefined, store, [linked]);
  await drainOnQuit(undefined, store, [first, second, third]);
  expect(store.hasScanned('linked')).toBe(false);
  expect(store.offsetOf('first')?.offset).toBe(slice);
  expect(store.offsetOf('second')?.offset).toBe(slice);
  expect(store.offsetOf('third')?.offset ?? 0).toBeLessThanOrEqual(REF_SCAN_TURN_BYTES - 2 * slice);
});

it('ends disposal at the deadline while the reader is starting', async () => {
  const { store, scan } = fixture();
  const entry = scan('one');
  writeFileSync(entry.path, '{}\n');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const done = drainOnQuit(undefined, store, [entry]);
    vi.advanceTimersByTime(QUIT_SCAN_MS);
    await done;
    expect(store.hasScanned('one')).toBe(false);
  } finally { vi.useRealTimers(); }
});
