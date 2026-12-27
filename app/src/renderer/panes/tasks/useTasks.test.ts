// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { useTasks, type TasksData } from './useTasks';

let hook: HookRender<TasksData> | undefined;
afterEach(async () => { await hook?.unmount(); hook = undefined; });

it.each([false, true])('does not reload an old folder after a delayed mutation (closed: %s)', async (close) => {
  let finish!: () => void;
  const fake = installFakeApi({
    task_list: (input: unknown) => ({ tasks: [{ id: (input as { folderId: string }).folderId }] }),
    reminder_list: { reminders: [] },
    task_update: () => new Promise<void>((resolve) => { finish = resolve; }),
  });
  hook = await renderHook((folder: string) => useTasks(true, folder), 'a');
  await act(async () => { void hook!.current().change('task_update', { taskId: 'a' }); });
  if (close) { await hook.unmount(); hook = undefined; }
  else await hook.rerender('b');
  const before = fake.invoke.mock.calls.length;
  await act(async () => finish());
  expect(fake.invoke.mock.calls).toHaveLength(before);
  if (!close) expect(hook!.current().tasks.map((task) => task.id)).toEqual(['b']);
});
