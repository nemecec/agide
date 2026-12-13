// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { installFakeApi } from '../../../testing/fakeApi';
import { render } from '../../../testing/render';
import { TreeFilterBar } from './TreeFilterBar';
import { createTreeFilter } from './treeFilterStore';

it('debounces, retains settled rows, cancels by request id and reports a failed filter', async () => {
  vi.useFakeTimers();
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ session_refs_find: () => new Promise(answer => { resolve = answer; }) });
  const store = createTreeFilter();
  const off = store.mount();
  const view = await render(createElement(TreeFilterBar, { store }));
  const next = (ref: string) => act(async () => store.change({ ref }));
  try {
    await next('HTTPS://GitHub.com/Sample/Project/pull/5/');
    await act(async () => { vi.advanceTimersByTime(199); });
    expect(fake.invoke).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(fake.invoke).toHaveBeenCalledWith('session_refs_find', { ref: 'sample/project#5' }, expect.any(String));
    await act(async () => resolve({ leafIds: ['a'] }));
    await next('sample/project#6');
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(store.snapshot().leafIds).toEqual(['a']);
    expect(view.container.textContent).toContain('Filtering…');
    const obsolete = resolve;
    await next('sample/project#7');
    expect(window.api.cancel).toHaveBeenCalledWith(fake.invoke.mock.calls.at(-1)![2]);
    await act(async () => { vi.advanceTimersByTime(200); });
    await act(async () => resolve({ ok: false, error: { message: 'Unavailable' } }));
    await act(async () => obsolete({ leafIds: ['old'] }));
    expect(store.snapshot().leafIds).toBeNull();
    expect(view.container.textContent).toMatch(/Unavailable.*unfiltered/i);
    await next('   ');
    expect(store.snapshot().invalid, 'a nonempty reference must parse').toBe(true);
    await next('invalid');
    expect(view.container.textContent).toContain('Enter a Jira key or a pull request.');
    const sent = fake.invoke.mock.calls.length;
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(fake.invoke).toHaveBeenCalledTimes(sent);
    await act(async () => store.change({ relation: 'review' }));
    await next('TEST-' + 9);
    const review = [...view.container.querySelectorAll('button')].find(b => b.textContent === 'review')!;
    expect(review.disabled).toBe(true);
    expect(store.snapshot().relation).toBe('any');
    await act(async () => { view.container.querySelectorAll('input')[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(store.snapshot().active).toBe(false);
  } finally { off(); await view.unmount(); vi.useRealTimers(); }
});

it('ignores a late reply and releases the timer and subscription on unmount', async () => {
  vi.useFakeTimers();
  let resolve!: (value: unknown) => void;
  const fake = installFakeApi({ session_refs_find: () => new Promise(answer => { resolve = answer; }) });
  const filter = createTreeFilter();
  const off = filter.mount();
  const changed = vi.fn();
  const release = filter.subscribe(changed);
  try {
    filter.change({ text: 'sample' });
    vi.advanceTimersByTime(200);
    filter.change({ ref: 'sample/repo#2' });
    off();
    const before = filter.snapshot();
    changed.mockClear();
    resolve({ leafIds: ['late'] });
    fake.emit({ type: 'sessionrefs.changed', sessionId: 's' });
    await vi.advanceTimersByTimeAsync(500);
    expect(fake.subscriberCount(), 'F9 no subscription').toBe(0);
    expect(vi.getTimerCount(), 'F9 no timer').toBe(0);
    expect(fake.invoke, 'F9 no later request').toHaveBeenCalledTimes(1);
    expect(filter.snapshot(), 'F9 late reply leaves the retired store alone').toBe(before);
    expect(changed, 'F9 no late notification').not.toHaveBeenCalled();
  } finally { release(); vi.useRealTimers(); }
});

it.each(['text', 'ref'] as const)('Escape in the %s box clears only that field', async field => {
  vi.useFakeTimers();
  installFakeApi();
  const store = createTreeFilter();
  const off = store.mount();
  const view = await render(createElement(TreeFilterBar, { store }));
  try {
    const criteria = { text: 'Blue', ref: 'sample/repo#2', relation: 'review' } as const;
    await act(async () => store.change(criteria));
    const box = view.container.querySelectorAll('input')[field === 'text' ? 0 : 1]!;
    await act(async () => { box.focus(); box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(store.snapshot()).toMatchObject({ ...criteria, [field]: '' });
    expect(document.activeElement).toBe(box);
  } finally { off(); await view.unmount(); vi.useRealTimers(); }
});

it.each(['rejects', 'resolves'] as const)('keeps the retired store unchanged when a live search %s after unmount', async outcome => {
  vi.useFakeTimers();
  let finish!: () => void;
  const fake = installFakeApi({ session_refs_find: () => new Promise((resolve, reject) => {
    finish = outcome === 'rejects' ? () => reject(new Error('Search ended')) : () => resolve({ leafIds: ['b'] });
  }) });
  const filter = createTreeFilter();
  const off = filter.mount();
  const changed = vi.fn();
  const release = filter.subscribe(changed);
  try {
    filter.change({ text: 'Blue' });
    await vi.advanceTimersByTimeAsync(200);
    expect(fake.invoke).toHaveBeenCalledTimes(1);
    expect(window.api.cancel).not.toHaveBeenCalled();
    off();
    const retired = filter.snapshot();
    changed.mockClear();
    finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(filter.snapshot(), 'F9 retired snapshot').toBe(retired);
    expect(changed, 'F9 retired subscriber').not.toHaveBeenCalled();
    expect(fake.subscriberCount(), 'F9 event subscriptions').toBe(0);
    expect(window.api.cancel).toHaveBeenCalledWith(fake.invoke.mock.calls[0]![2]);
  } finally { release(); vi.useRealTimers(); }
});
