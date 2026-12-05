// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { flush, renderHook, type HookRender } from '../../../testing/render';
import { useApplyLock, type ApplyLock } from './useApplyLock';

let hook: HookRender<ApplyLock> | undefined;
const lock = (): ApplyLock => hook!.current();
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
});

/** A change that ends when `end` is called, with the result it was given. */
function change<T>(): { readonly run: () => Promise<T>; readonly end: (value: T) => void; readonly fail: (reason: Error) => void } {
  let end: (value: T) => void = () => undefined;
  let fail: (reason: Error) => void = () => undefined;
  const gate = new Promise<T>((resolve, reject) => {
    end = resolve;
    fail = reject;
  });
  return { run: () => gate, end, fail };
}

describe('the lock of an extension that is being changed', () => {
  it('is free until a change starts, held while it runs and free when it ends, and hands back the result', async () => {
    hook = await renderHook(useApplyLock);
    expect(lock().isApplying('a'), 'free at the start').toBe(false);
    const one = change<boolean>();
    let result: Promise<boolean> | undefined;
    await act(async () => void (result = lock().guard(['a'], one.run)));
    expect(lock().isApplying('a'), 'held while the change runs').toBe(true);
    one.end(true);
    await flush();
    expect(await result, 'the result of the change').toBe(true);
    expect(lock().isApplying('a'), 'free again').toBe(false);
  });

  it('holds only the extensions that the change names', async () => {
    hook = await renderHook(useApplyLock);
    const one = change<boolean>();
    await act(async () => void lock().guard(['a', 'b'], one.run));
    expect([lock().isApplying('a'), lock().isApplying('b'), lock().isApplying('c')], 'the two that were named').toEqual([true, true, false]);
    one.end(true);
    await flush();
    expect([lock().isApplying('a'), lock().isApplying('b')], 'both are free').toEqual([false, false]);
  });

  it('is free when the change fails, and the failure reaches the caller', async () => {
    hook = await renderHook(useApplyLock);
    const one = change<boolean>();
    let result: Promise<boolean> | undefined;
    await act(async () => void (result = lock().guard(['a'], one.run)));
    const failure = expect(result, 'the failure').rejects.toThrow('The command failed');
    one.fail(new Error('The command failed'));
    await flush();
    await failure;
    expect(lock().isApplying('a'), 'free after a failure').toBe(false);
  });

  it('stays held until the last of the overlapping changes ends, in either order', async () => {
    hook = await renderHook(useApplyLock);
    const first = change<boolean>();
    const second = change<boolean>();
    await act(async () => {
      void lock().guard(['a'], first.run);
      void lock().guard(['a', 'b'], second.run);
    });
    first.end(true);
    await flush();
    expect([lock().isApplying('a'), lock().isApplying('b')], 'the second change still holds a, and b').toEqual([true, true]);
    second.end(true);
    await flush();
    expect([lock().isApplying('a'), lock().isApplying('b')], 'free after the last one').toEqual([false, false]);
    const third = change<boolean>();
    const fourth = change<boolean>();
    await act(async () => {
      void lock().guard(['a'], third.run);
      void lock().guard(['a'], fourth.run);
    });
    fourth.end(true);
    await flush();
    expect(lock().isApplying('a'), 'the earlier one still holds it').toBe(true);
    third.end(true);
    await flush();
    expect(lock().isApplying('a'), 'free after the last one').toBe(false);
  });

  it('counts a change that names an extension twice as one hold for each name, and frees it again', async () => {
    hook = await renderHook(useApplyLock);
    const one = change<boolean>();
    await act(async () => void lock().guard(['a', 'a'], one.run));
    one.end(true);
    await flush();
    expect(lock().isApplying('a'), 'free').toBe(false);
  });
});
