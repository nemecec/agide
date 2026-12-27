import { afterEach, expect, it, vi } from 'vitest';
import { createLeaveGuard } from './leaveGuard';
afterEach(() => vi.useRealTimers());
it('leaves without a dialog when the window has no drafts', async () => {
  const confirm = vi.fn();
  const leave = vi.fn();
  await createLeaveGuard(async () => [], confirm, leave)('quit');
  expect(confirm, 'clean windows need no question').not.toHaveBeenCalled();
  expect(leave, 'the requested action runs').toHaveBeenCalledWith('quit');
});
it('stays when the user keeps editing', async () => {
  const leave = vi.fn();
  await createLeaveGuard(async () => ['note'], async () => false, leave)('close');
  expect(leave, 'staying preserves the window').not.toHaveBeenCalled();
});
it('a quit supersedes a reload whose window never answers', async () => {
  vi.useFakeTimers();
  const leave = vi.fn();
  const confirm = vi.fn(async () => true);
  const guard = createLeaveGuard(() => new Promise(() => {}), confirm, leave);
  const reload = guard('reload');
  const quit = guard('quit');
  await vi.advanceTimersByTimeAsync(1500);
  await Promise.all([reload, quit]);
  expect(confirm, 'the timeout asks about the unavailable window').toHaveBeenCalledWith(undefined);
  expect(leave.mock.calls, 'the pending quit takes precedence').toEqual([['quit']]);
});
