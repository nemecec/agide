// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import type { Outcome } from './reviewApi';
import { useReviewQuery } from './useReviewQuery';

let hook: HookRender<ReturnType<typeof useReviewQuery<string>>> | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  vi.useRealTimers();
});
const deferred = () => {
  let resolve!: (value: Outcome<string>) => void;
  const promise = new Promise<Outcome<string>>((done) => { resolve = done; });
  return { promise, resolve };
};

describe('review query ownership', () => {
  it('keeps the newest refresh when an earlier reply arrives last', async () => {
    installFakeApi();
    const first = deferred();
    const second = deferred();
    const fetch = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    hook = await renderHook(() => useReviewQuery('changeset', fetch));
    let reload!: Promise<void>;
    await act(async () => { reload = hook!.current().reload(); });
    await act(async () => { second.resolve({ ok: true, value: 'current' }); await reload; });
    await act(async () => first.resolve({ ok: true, value: 'old' }));
    expect(hook.current()).toMatchObject({ status: 'ready', value: 'current' });
  });

  it('ignores a reply for a previous selection', async () => {
    installFakeApi();
    const first = deferred();
    hook = await renderHook((key: string) => useReviewQuery(key, () => key === 'first' ? first.promise : Promise.resolve({ ok: true, value: key })), 'first');
    await hook.rerender('second');
    await act(async () => first.resolve({ ok: false, failure: { code: 'failed', message: 'Previous selection failed' } }));
    expect(hook.current()).toMatchObject({ status: 'ready', value: 'second' });
  });

  it('replaces the value with the error of a failed reload, and with `keep` puts the error beside the value until a reload succeeds', async () => {
    installFakeApi();
    let answer: Outcome<string> = { ok: true, value: 'first' };
    const failed = { ok: false, failure: { code: 'failed', message: 'the database is busy' } } as const;
    const reload = async (next: Outcome<string>): Promise<void> => {
      answer = next;
      await act(async () => hook!.current().reload());
    };
    hook = await renderHook(() => useReviewQuery('changeset', async () => answer));
    await reload(failed);
    expect(hook.current()).toMatchObject({ status: 'error', message: 'the database is busy' });
    await hook.unmount();
    answer = failed;
    hook = await renderHook(() => useReviewQuery('changeset', async () => answer, { keep: true }));
    expect(hook.current(), 'nothing to keep').toMatchObject({ status: 'error' });
    await reload({ ok: true, value: 'first' });
    await reload(failed);
    expect(hook.current()).toMatchObject({ status: 'ready', value: 'first', failure: 'the database is busy' });
    await reload({ ok: true, value: 'second' });
    expect(hook.current()).toMatchObject({ status: 'ready', value: 'second' });
    expect(hook.current()).not.toHaveProperty('failure');
  });

  it('cancels a queued refresh and subscription when the view closes', async () => {
    const fake = installFakeApi();
    const fetch = vi.fn(async (): Promise<Outcome<string>> => ({ ok: true, value: 'loaded' }));
    hook = await renderHook(() => useReviewQuery('changeset', fetch));
    await act(async () => fake.emit({ type: 'review.changed' } as never));
    await hook.unmount();
    hook = undefined;
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(fake.subscriberCount()).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
