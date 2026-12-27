import { expect, it, vi } from 'vitest';
vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
import { createProfileLauncher } from './profileLauncher';
it('reports an early unsuccessful child exit once', () => {
  const listeners = new Map<string, (...args: any[]) => void>();
  const failure = vi.fn();
  const open = createProfileLauncher({ ownId: 'default', focusOwnWindow() {}, executable: '/app', appArgs: [], env: {}, onFailure: failure, spawn: () => ({ unref() {}, on(event, listener) { listeners.set(event, listener); } }) });
  open('work');
  listeners.get('exit')?.(1, null);
  listeners.get('error')?.(new Error('duplicate'));
  listeners.get('exit')?.(2, null);
  expect(failure, 'calling window receives early failure').toHaveBeenCalledOnce();
  expect(failure.mock.calls[0]?.[1].message, 'failure includes executable and status').toMatch(/\/app.*1/);
});

import { REPORTED_START_FAILURE } from './startFailureCode';
it.each(['reported', 'late', 'error', 'throw'])('handles a %s child failure', kind => {
  const listeners = new Map<string, (...args: any[]) => void>();
  const failure = vi.fn();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    const open = createProfileLauncher({ ownId: 'default', focusOwnWindow() {}, executable: '/app', appArgs: [], env: {}, onFailure: failure, spawn: () => {
      if (kind === 'throw') throw new Error('spawn failed');
      return { unref() {}, on(event, listener) { listeners.set(event, listener); } };
    } });
    open('work');
    if (kind === 'late') clock.mockReturnValue(10_000);
    if (kind === 'error') listeners.get('error')?.(new Error('spawn failed'));
    else listeners.get('exit')?.(kind === 'reported' ? REPORTED_START_FAILURE : 1, null);
    expect(failure.mock.calls.length, 'only unreported startup errors notify the caller').toBe(['error', 'throw'].includes(kind) ? 1 : 0);
  } finally { clock.mockRestore(); }
});
