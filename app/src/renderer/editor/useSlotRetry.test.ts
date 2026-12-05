// @vitest-environment jsdom
import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { renderHook } from '../testing/render';
import { useSlotRetry } from './useSlotRetry';

/** A registry with only the release listeners, and a way to free a slot. */
function registry() {
  const listeners = new Set<() => void>();
  return {
    onRelease: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    release: () => {
      for (const listener of listeners) listener();
    },
    listening: () => listeners.size,
  };
}

describe('useSlotRetry', () => {
  it('counts the freed slots while the editor waits', async () => {
    const models = registry();
    const hook = await renderHook(() => useSlotRetry(models, true));
    await act(async () => models.release());
    await act(async () => models.release());
    expect(hook.current(), 'one attempt for each freed slot').toBe(2);
    await hook.unmount();
    expect(models.listening(), 'the listener goes with the editor').toBe(0);
  });

  it('does not listen and does not count while the editor is not waiting', async () => {
    const models = registry();
    const hook = await renderHook(() => useSlotRetry(models, false));
    expect(models.listening(), 'an editor that has its model does not listen').toBe(0);
    await act(async () => models.release());
    expect(hook.current(), 'a freed slot asks for no new attempt').toBe(0);
    await hook.unmount();
  });
});
