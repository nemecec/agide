// @vitest-environment jsdom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { useScan } from './useScan';

it('coalesces search edits and cancels unsent scans when the dialog closes', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ import_sources: { sources: [{ sourceId: 's' }] }, import_candidates: { items: [] } });
  const fail = vi.fn();
  const hook = await renderHook(() => useScan(0, fail));
  try {
    const setQuery = (query: string) => act(async () => hook.current().setFilters({ ...hook.current().filters, query }));
    await setQuery('a');
    await setQuery('abc');
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'import_candidates')).toHaveLength(1);
    await act(async () => vi.runAllTimersAsync());
    expect(fake.invoke).toHaveBeenLastCalledWith('import_candidates', { sourceIds: ['s'], query: 'abc', hideImported: true, hideArchived: true }, expect.any(String));
    await setQuery('after');
  } finally {
    await hook.unmount();
    await vi.runAllTimersAsync();
    vi.useRealTimers();
  }
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'import_candidates')).toHaveLength(2);
});

it.each(['close', 'cancel', 'replace'] as const)('cancels the active candidate request on %s', async action => {
  const fake = installFakeApi({ import_sources: { sources: [{ sourceId: 's' }] }, import_candidates: () => new Promise(() => {}) });
  const cancel = vi.fn(async () => {});
  Object.assign(window.api, { cancel });
  const fail = vi.fn();
  const hook = await renderHook(() => useScan(0, fail));
  const request = fake.invoke.mock.calls.find(([id]) => id === 'import_candidates')?.[2];
  try {
    if (action === 'close') await hook.unmount();
    if (action === 'cancel') await act(async () => hook.current().cancel());
    if (action === 'replace') await act(async () => hook.current().first());
    expect(request, 'candidate request id').toEqual(expect.any(String));
    expect(cancel).toHaveBeenCalledExactlyOnceWith(request);
    expect(fail).not.toHaveBeenCalled();
  } finally {
    if (action !== 'close') await hook.unmount();
  }
});

it('stays on page one when jobs change during a debounced search', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ import_sources: { sources: [{ sourceId: 's' }] }, import_candidates: { items: [], next: 'more' } });
  const fail = vi.fn();
  const hook = await renderHook((revision: number) => useScan(revision, fail), 0);
  try {
    fake.invoke.mockClear();
    await act(async () => hook.current().setFilters({ ...hook.current().filters, query: 'topic' }));
    await hook.rerender(1);
    await act(async () => vi.runAllTimersAsync());
    const reads = fake.invoke.mock.calls.filter(([id]) => id === 'import_candidates');
    expect(reads.map(([, args]) => args.cursor)).toEqual([undefined]);
    expect(hook.current().pastFirst).toBe(false);
  } finally { await hook.unmount(); vi.useRealTimers(); }
});
