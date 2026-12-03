// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../testing/render';
import { SHOWN_IMMEDIATE_CHARS, SHOWN_PAUSE_MS, useShownText } from './useShownText';

afterEach(() => vi.useRealTimers());

describe('useShownText', () => {
  it('follows a short text at once', async () => {
    const view = await renderHook(useShownText, 'a');
    await view.rerender('ab');
    expect(view.current(), 'a short text needs no pause').toBe('ab');
  });

  it('shows a long text only after a pause in the typing, and parses nothing for the keys in between', async () => {
    vi.useFakeTimers();
    const long = 'x'.repeat(SHOWN_IMMEDIATE_CHARS + 1);
    const view = await renderHook(useShownText, 'start');
    await view.rerender(long);
    expect(view.current(), 'the long text is not shown yet').toBe('start');
    await act(async () => void (await vi.advanceTimersByTimeAsync(SHOWN_PAUSE_MS - 50)));
    await view.rerender(`${long}y`);
    await act(async () => void (await vi.advanceTimersByTimeAsync(SHOWN_PAUSE_MS - 50)));
    expect(view.current(), 'a new key restarts the pause').toBe('start');
    await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
    expect(view.current(), 'the last text shows after the pause').toBe(`${long}y`);
  });
});
