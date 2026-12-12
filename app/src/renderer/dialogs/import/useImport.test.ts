// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ImportCandidate } from '../../../core/import/types';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { useImport } from './useImport';

afterEach(() => vi.useRealTimers());

const scan = { isCurrent: () => true, sourceIds: ['source', 's'], first: vi.fn(), removeMissing: vi.fn() };

function useTestForm(target: Parameters<typeof useImport>[0], queued: Parameters<typeof useImport>[1], fail: Parameters<typeof useImport>[2]) {
  const [selected, setSelected] = useState<ImportCandidate[]>([]);
  return useImport(target, queued, fail, { ...scan, selected, setSelected, historyReady: true });
}

it('uses a fresh running warning to disable continuing the same session and enqueues only ids', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({
    import_preview: { warnings: [{ kind: 'may_be_running', sessionId: 'item', detail: 'The transcript changed.' }] },
    import_run: { importIds: ['job'] },
  });
  const queued = vi.fn();
  const fail = vi.fn();
  const target = { id: 'target', name: 'Work', own: true, colour: '' };
  const hook = await renderHook(() => useTestForm(target, queued, fail));
  try {
    await act(async () => {
      hook.current().setSelected([{ sourceId: 'source', sessionId: 'item', maybeRunning: false, imports: [], title: 'Private', cwd: '/fixture', cwdExists: true, sizeBytes: 1 } as unknown as ImportCandidate]);
      hook.current().setSame(true);
    });
    expect(hook.current().enabled, 'preview has not finished').toBe(false);
    await act(async () => vi.runAllTimersAsync());
    expect(hook.current().allowSame, 'preview found fresh activity').toBe(false);
    await act(async () => { await hook.current().submit(); });
    expect(fake.invoke).toHaveBeenCalledWith('import_run', { targetProfileId: 'target', mode: 'fork',
      newFolderTitle: 'Imported', items: [{ sessionId: 'item', sourceId: 'source' }] });
    expect(queued).toHaveBeenCalledWith(['job'], [expect.objectContaining({ title: 'Private' })]);
  } finally { await hook.unmount(); }
});

it('excludes unavailable candidates from preview and enqueue', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ import_preview: { warnings: [] }, import_run: { importIds: ['job'] } });
  const target = { id: 'target', name: 'Work', own: true, colour: '' };
  const fail = vi.fn();
  const hook = await renderHook(() => useTestForm(target, vi.fn(), fail));
  try {
    const row = { sourceId: 's', cwdExists: true, sizeBytes: 1, imports: [] };
    await act(async () => hook.current().setSelected([
      { ...row, sessionId: 'ready' }, { ...row, sessionId: 'gone', cwdExists: false }, { ...row, sessionId: 'empty', sizeBytes: 0 },
    ] as unknown as ImportCandidate[]));
    await act(async () => vi.runAllTimersAsync());
    await act(async () => hook.current().submit());
    for (const id of ['import_preview', 'import_run']) expect(fake.invoke.mock.calls.find(call => call[0] === id)?.[1].items)
      .toEqual([{ sourceId: 's', sessionId: 'ready' }]);
  } finally { await hook.unmount(); }
});

it('rechecks history before sending a later batch from the same press', async () => {
  vi.useFakeTimers();
  let finish!: (reply: unknown) => void;
  const run = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ importIds: ['later'] });
  const fake = installFakeApi({ import_preview: { warnings: [] }, import_run: run });
  const target = { id: 'target', name: 'Work', own: true, colour: '' };
  const initial = Array.from({ length: 2001 }, (_, i) => ({
    sourceId: 'source', sessionId: String(i), cwdExists: true, sizeBytes: 1, imports: [],
  } as unknown as ImportCandidate));
  const fail = vi.fn();
  const hook = await renderHook((historyReady: boolean) => {
    const [selected, setSelected] = useState(initial);
    return useImport(target, vi.fn(), fail, { ...scan, selected, setSelected, historyReady });
  }, true);
  try {
    await act(async () => vi.runAllTimersAsync());
    let press!: Promise<void>;
    await act(async () => { press = hook.current().submit(); });
    await hook.rerender(false);
    await act(async () => { finish({ importIds: ['first'] }); await press; });
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'import_run')).toHaveLength(1);
    expect(hook.current().selected.map(row => row.sessionId)).toEqual(['2000']);
  } finally { await hook.unmount(); }
});
