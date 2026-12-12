import { afterEach, expect, it, vi } from 'vitest';
import { createPager, debouncePreview } from './requests';

afterEach(() => vi.useRealTimers());

it('requests the next cursor once and stops at the last page', async () => {
  const read = vi.fn().mockResolvedValueOnce({ items: ['a'], next: 'next' }).mockResolvedValueOnce({ items: ['b'] });
  const show = vi.fn();
  const pager = createPager(read, show);
  await Promise.all([pager.more(), pager.more()]);
  await pager.more();
  await pager.more();
  expect(read.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, 'next']);
  expect(show.mock.calls).toEqual([[{ items: ['a'], next: 'next' }], [{ items: ['b'] }]]);
});

it('cancels a pending page and discards its cursor', async () => {
  const read = vi.fn(async () => ({ items: ['late'], next: 'unused' }));
  const show = vi.fn();
  const pager = createPager(read, show);
  const pending = pager.more();
  pager.cancel();
  await pending;
  await pager.more();
  expect(show).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});

it('debounces preview and ignores an older reply after selection changes', async () => {
  vi.useFakeTimers();
  const read = vi.fn(async () => 'warning');
  const show = vi.fn();
  const cancel = debouncePreview(read, show, vi.fn());
  cancel();
  await vi.runAllTimersAsync();
  expect(read).not.toHaveBeenCalled();
  const stale = debouncePreview(read, show, vi.fn());
  vi.runAllTimers();
  stale();
  await Promise.resolve();
  expect(show).not.toHaveBeenCalled();
  debouncePreview(read, show, vi.fn());
  await vi.runAllTimersAsync();
  expect(show).toHaveBeenCalledExactlyOnceWith('warning');
});
