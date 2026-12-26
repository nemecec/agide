// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { openLaunchesOf, useOpenLaunches } from './openLaunches';
const item = (id: string, patch: Partial<ItemRow> = {}): ItemRow => ({ id, folderId: 'f', folderRemoved: false, kind: 'approval', state: 'new', urgency: 'normal', source: 'hook', origin: 'hook:PermissionRequest', sessionId: 's', message: 'Launch', textAuthor: 'app', payload: { classId: 'assistant.launch', hold: { expiresAt: 'later' } }, occurrences: 1, createdAt: '', updatedAt: id, ...patch });
let hook: HookRender<readonly ItemRow[]> | undefined;
afterEach(async () => { await hook?.unmount(); hook = undefined; vi.useRealTimers(); });
it('keeps waiting launches of this session including snoozed ones, newest first', () => {
  const rows = [item('1'), item('2', { state: 'snoozed' }), item('3', { sessionId: 'other' }), item('4', { state: 'done' }), item('5', { payload: { classId: 'assistant.launch' } }), item('6', { payload: { classId: 'build.run', hold: { expiresAt: 'later' } } })];
  expect(openLaunchesOf(rows, 's').map(row => row.id), 'only this session launches').toEqual(['2', '1']);
});
it('coalesces events, drops old answers and keeps the last list on failure', async () => {
  vi.useFakeTimers(); let first!: (value: unknown) => void;
  const fake = installFakeApi({ inbox_list: () => new Promise(resolve => { first = resolve; }) });
  hook = await renderHook(() => useOpenLaunches('s'));
  expect(fake.invoke, 'session filters before the limit').toHaveBeenCalledWith('inbox_list', { kinds: ['approval'], sources: ['hook'], sessionId: 's', limit: 200 });
  fake.respond('inbox_list', { items: [item('2')] });
  await act(async () => { fake.emit({ type: 'inbox.item_changed', item: item('1'), change: 'updated' }); fake.emit({ type: 'inbox.item_changed', item: item('2'), change: 'updated' }); await vi.advanceTimersByTimeAsync(30); });
  expect(fake.invoke.mock.calls.length, 'events share one read').toBe(2);
  await act(async () => first({ items: [item('1')] }));
  expect(hook.current().map(row => row.id), 'old response ignored').toEqual(['2']);
  fake.respond('inbox_list', { ok: false, error: { code: 'failed', message: 'read failed' } });
  await act(async () => { fake.emit({ type: 'inbox.item_changed', item: item('2'), change: 'updated' }); await vi.advanceTimersByTimeAsync(30); });
  expect(hook.current().map(row => row.id), 'failure keeps link').toEqual(['2']);
  fake.respond('inbox_list', undefined);
  await act(async () => { fake.emit({ type: 'inbox.item_changed', item: item('2'), change: 'updated' }); await vi.advanceTimersByTimeAsync(30); });
  expect(hook.current(), 'unknown response clears list').toEqual([]);
  await act(async () => fake.emit({ type: 'inbox.item_changed', item: item('2'), change: 'updated' }));
  await hook.unmount(); hook = undefined;
  const count = fake.invoke.mock.calls.length;
  await vi.advanceTimersByTimeAsync(30);
  expect(fake.invoke.mock.calls.length, 'unmount cancels read').toBe(count);
  expect(fake.subscriberCount(), 'subscription removed').toBe(0);
});
it('ignores a response received after unmount', async () => {
  let resolve!: (value: unknown) => void;
  installFakeApi({ inbox_list: () => new Promise(done => { resolve = done; }) });
  hook = await renderHook(() => useOpenLaunches('s'));
  const current = hook.current;
  await hook.unmount(); hook = undefined;
  await act(async () => resolve({ items: [item('1')] }));
  expect(current(), 'no post-unmount state change').toEqual([]);
});
