// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../testing/render';
import { hunkGeometry } from './diffModel';
import { hunkRecord } from './reviewFixtures';
import { useVisibleDwell, type VisibleDwellOptions } from './useVisibleDwell';
import { dwellRule } from './visibleDwell';

const settings = { dwellMs: 1_500, lineByLine: { perLineMs: 100, maxMs: 10_000 } };
// New lines 10 to 13: four lines, three of them changed.
const geometry = hunkGeometry(hunkRecord(0, 0, ' keep\n+a\n+b\n+c', { oldStart: 10, oldLines: 1, newStart: 10, newLines: 4 }));
const inView = (startLine: number, endLine: number) => ({ original: [], modified: [{ startLine, endLine }] });

const onSeen = vi.fn();
const options = (patch: Partial<VisibleDwellOptions> = {}): VisibleDwellOptions => ({
  enabled: true,
  targets: [{ key: 'h1', geometry, seen: false }],
  visible: inView(10, 13),
  sideBySide: true,
  rule: (changed) => dwellRule('C', settings, changed),
  onSeen,
  ...patch,
});
let focused = true;
let visibility: DocumentVisibilityState = 'visible';

beforeEach(() => {
  vi.useFakeTimers();
  focused = true;
  visibility = 'visible';
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  onSeen.mockReset();
});

const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

describe('useVisibleDwell', () => {
  it('reports a hunk once the visible share has held for the dwell time, and only then', async () => {
    const hook = await renderHook(useVisibleDwell, options());
    await tick(1_400);
    expect(onSeen, 'not yet').not.toHaveBeenCalled();
    await tick(200);
    expect(onSeen.mock.calls, 'after the dwell time').toEqual([['h1']]);
    await hook.unmount();
  });

  it('counts half of the hunk at rungs C and D, and none of it below that', async () => {
    const hook = await renderHook(useVisibleDwell, options({ visible: inView(10, 11) }));
    await tick(1_600);
    expect(onSeen, 'half of the lines in view').toHaveBeenCalledTimes(1);
    onSeen.mockReset();
    await hook.rerender(options({ targets: [{ key: 'h2', geometry, seen: false }], visible: inView(10, 10) }));
    await tick(5_000);
    expect(onSeen, 'a quarter of the lines is not enough').not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('asks for the whole hunk and the longer time at rung E', async () => {
    const rule = (changed: number) => dwellRule('E', settings, changed);
    const hook = await renderHook(useVisibleDwell, options({ rule, visible: inView(10, 12) }));
    await tick(10_000);
    expect(onSeen, 'three of four lines never counts at rung E').not.toHaveBeenCalled();
    await hook.rerender(options({ rule, visible: inView(10, 13) }));
    await tick(1_700);
    expect(onSeen, 'one and a half seconds plus a tenth for each of three changed lines is 1.8 seconds, so not yet').not.toHaveBeenCalled();
    await tick(200);
    expect(onSeen, 'after the longer time').toHaveBeenCalledTimes(1);
    await hook.unmount();
  });

  it('starts the count again when the hunk leaves the view and comes back', async () => {
    const hook = await renderHook(useVisibleDwell, options());
    await tick(1_000);
    await hook.rerender(options({ visible: inView(100, 120) }));
    await tick(1_000);
    await hook.rerender(options({ visible: inView(10, 13) }));
    await tick(1_000);
    expect(onSeen, 'the first thousand milliseconds were lost').not.toHaveBeenCalled();
    await tick(600);
    expect(onSeen, 'a whole dwell time in view again').toHaveBeenCalledTimes(1);
    await hook.unmount();
  });

  it('counts nothing without the focus or in a hidden document, and counts again when they come back', async () => {
    focused = false;
    const hook = await renderHook(useVisibleDwell, options());
    await tick(5_000);
    expect(onSeen, 'the window has no focus').not.toHaveBeenCalled();
    focused = true;
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await tick(1_600);
    expect(onSeen, 'the focus came back').toHaveBeenCalledTimes(1);
    onSeen.mockReset();
    await hook.rerender(options({ targets: [{ key: 'h2', geometry, seen: false }] }));
    await tick(1_000);
    visibility = 'hidden';
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    await tick(5_000);
    expect(onSeen, 'the document is hidden').not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('stops the count when the window loses the focus', async () => {
    const hook = await renderHook(useVisibleDwell, options());
    await tick(1_000);
    focused = false;
    await act(async () => void window.dispatchEvent(new Event('blur')));
    await tick(5_000);
    expect(onSeen, 'blur stops the timer').not.toHaveBeenCalled();
    await hook.unmount();
  });

  it('counts nothing while disabled, before the diff has a layout, or for a hunk that is already seen', async () => {
    const disabled = await renderHook(useVisibleDwell, options({ enabled: false }));
    await tick(5_000);
    await disabled.unmount();
    const unlaid = await renderHook(useVisibleDwell, options({ visible: undefined }));
    await tick(5_000);
    await unlaid.unmount();
    const seen = await renderHook(useVisibleDwell, options({ targets: [{ key: 'h1', geometry, seen: true }] }));
    await tick(5_000);
    await seen.unmount();
    expect(onSeen, 'none of the three reported').not.toHaveBeenCalled();
  });

  it('reports a hunk once, and again only after it was seen and then lapsed', async () => {
    const hook = await renderHook(useVisibleDwell, options());
    await tick(1_600);
    await hook.rerender(options({ visible: inView(10, 14) }));
    await tick(5_000);
    expect(onSeen, 'a new layout does not report it twice').toHaveBeenCalledTimes(1);
    await hook.rerender(options({ targets: [{ key: 'h1', geometry, seen: true }] }));
    await hook.rerender(options());
    await tick(1_600);
    expect(onSeen, 'its mark lapsed, so the count runs again').toHaveBeenCalledTimes(2);
    await hook.unmount();
  });

  it('cancels its timers when it unmounts', async () => {
    const hook = await renderHook(useVisibleDwell, options());
    await tick(500);
    await hook.unmount();
    await tick(5_000);
    expect(onSeen, 'an unmounted view reports nothing').not.toHaveBeenCalled();
  });
});
