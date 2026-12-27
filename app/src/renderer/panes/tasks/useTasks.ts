import { useCallback, useEffect, useRef, useState } from 'react';
import type { Schedule, Task } from '../../../core/inbox/types';
import { api } from '../../api';
import { ALL_STATES } from './taskModel';

export interface TasksData {
  readonly tasks: readonly Task[];
  /** Reminders of their own; the due reminder of a task is shown as the task's due chip. */
  readonly reminders: readonly Schedule[];
  readonly loaded: boolean;
  /** The text of the last failure of a load or a change. */
  readonly error: string | undefined;
  readonly clearError: () => void;
  /** Runs a command and reads the lists again; resolves with the failure text, or `undefined` on success. */
  readonly change: (commandId: string, input: Record<string, unknown>) => Promise<string | undefined>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The tasks and reminders of a folder (every folder without one), read again after each change this pane makes and on
 * `tasks.changed` and `inbox.item_changed` (a reminder that fired moves its next due time). Waits while `ready` is false.
 */
export function useTasks(ready: boolean, folderId: string | undefined): TasksData {
  const [tasks, setTasks] = useState<readonly Task[]>([]);
  const [reminders, setReminders] = useState<readonly Schedule[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Number of the newest request; an older response is dropped, and so is any response after unmount. */
  const latest = useRef(0);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    const scope = folderId === undefined ? {} : { folderId };
    try {
      const [taskResult, reminderResult] = await Promise.all([
        api().invoke<{ tasks: Task[] }>('task_list', { ...scope, states: ALL_STATES }),
        api().invoke<{ reminders: Schedule[] }>('reminder_list', scope),
      ]);
      if (mine !== latest.current) return;
      if (!taskResult.ok) setError(taskResult.error.message);
      else if (!reminderResult.ok) setError(reminderResult.error.message);
      else {
        setTasks(taskResult.value.tasks);
        setReminders(reminderResult.value.reminders.filter((reminder) => reminder.taskId === undefined && reminder.kind === 'reminder'));
        setLoaded(true);
      }
    } catch (failure) {
      if (mine === latest.current) setError(messageOf(failure));
    }
  }, [folderId]);

  const refresh = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(), 30);
  }, [load]);

  useEffect(() => {
    if (!ready) return;
    void load();
    const off = api().subscribe((event) => {
      if (event.type === 'tasks.changed' || event.type === 'inbox.item_changed') refresh();
    });
    return () => {
      generation.current += 1;
      latest.current += 1;
      clearTimeout(timer.current);
      off();
    };
  }, [ready, load, refresh]);

  const change = useCallback(
    async (commandId: string, input: Record<string, unknown>): Promise<string | undefined> => {
      const mine = generation.current;
      try {
        const result = await api().invoke(commandId, input);
        if (!result.ok) return result.error.message;
        if (mine === generation.current) void load();
        return undefined;
      } catch (failure) {
        return messageOf(failure);
      }
    },
    [load],
  );

  return { tasks, reminders, loaded, error, clearError: () => setError(undefined), change };
}
