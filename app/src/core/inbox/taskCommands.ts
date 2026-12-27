import { ASSISTANT_TOO } from '../commands/types';
import { sealedFolderOf } from '../tree/sealed';
import { TreeSealedError } from '../tree/types';
import { z } from 'zod';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { requireInScope } from '../commands/scope';
import { CommandError, type Caller } from '../commands/types';
import type { NodeId, TreeService } from '../tree/types';
import { httpUrl } from './urlSchema';
import { TaskError, type ReminderPatch, type TaskListEvent, type TaskPatch, type TaskService } from './taskService';

export interface TaskCommandDeps {
  readonly tasks: TaskService;
  readonly tree: TreeService;
  readonly onScheduleChanged?: () => void;
  /** Where `tasks.changed` goes after each change, so open task panes read their list again. */
  readonly events?: { emit(event: TaskListEvent): void };
}

/** Reminders that may exist in the folder of an agent and below it when the agent creates one; more are refused. */
export const AGENT_SCHEDULE_LIMIT = 20;

const folderId = z.string().min(1).nullable().optional().describe('Folder id; an agent defaults to its own folder, the user to the top level');
const state = z.enum(['open', 'in_progress', 'blocked', 'done', 'cancelled']);

function guarded<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof TaskError) throw new CommandError(error.code === 'not_found' ? 'not_found' : error.code === 'conflict' ? 'refused' : 'invalid_input', error.message);
    throw error;
  }
}

const folderFor = (caller: Caller, requested: NodeId | null | undefined): NodeId | null => (requested === undefined ? (caller.kind === 'mcp' ? caller.folderId : null) : requested);

/** `task_*` and `reminder_*` commands. Agents act inside their own folder. */
export function registerTaskCommands(registry: CommandRegistry, { tasks, tree, onScheduleChanged, events }: TaskCommandDeps): () => void {
  const scoped = (caller: Caller, id: NodeId | null, object?: string): void => requireInScope(tree, caller, id, object);
  const taskInScope = (caller: Caller, id: string) => {
    const task = tasks.getTask(id);
    if (!task) throw new CommandError('not_found', `no task ${id}`);
    scoped(caller, task.folderId, `task ${id}`);
    return task;
  };
  const scheduleInScope = (caller: Caller, id: string) => {
    const schedule = tasks.getSchedule(id);
    if (!schedule) throw new CommandError('not_found', `no reminder ${id}`);
    scoped(caller, schedule.folderId, `reminder ${id}`);
    return schedule;
  };
  const ownScheduleInScope = (caller: Caller, id: string) => {
    const schedule = scheduleInScope(caller, id);
    if (schedule.taskId !== undefined) throw new CommandError('invalid_input', "this reminder belongs to a task; change the task's due time instead");
    if (schedule.kind !== 'reminder') throw new CommandError('invalid_input', 'only reminders can be changed here');
    return schedule;
  };
  const changed = (...folders: (NodeId | null)[]): void => {
    for (const folder of new Set(folders)) events?.emit({ type: 'tasks.changed', folderId: folder });
  };
  const off = [
    registry.register({
      id: 'task_create',
      title: 'New task',
      description: 'Creates a task in a folder. A due time (an ISO instant) gives it a reminder that fires into the user\'s inbox. Returns the task.',
      input: z
        .object({
          title: z.string().min(1).max(200),
          notes: z.string().max(8000).optional(),
          folderId,
          linkNodeId: z.string().min(1).optional(),
          externalUrl: httpUrl.optional().describe('A ticket or pull request the task refers to'),
          dueAt: z.string().min(1).optional(),
        })
        .strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: (input, { caller }) => {
        const where = folderFor(caller, input.folderId);
        scoped(caller, where);
        if (input.linkNodeId !== undefined) scoped(caller, input.linkNodeId);
        const task = guarded(() =>
          tasks.createTask({
            folderId: where,
            title: input.title,
            ...(input.notes === undefined ? {} : { notes: input.notes }),
            ...(input.linkNodeId === undefined ? {} : { linkNodeId: input.linkNodeId }),
            ...(input.externalUrl === undefined ? {} : { externalUrl: input.externalUrl }),
            ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
            owner: caller.kind === 'mcp' ? { kind: 'agent', sessionId: caller.sessionId } : { kind: 'user' },
          }),
        );
        onScheduleChanged?.();
        changed(where);
        return task;
      },
    }),
    registry.register({
      id: 'task_list',
      title: 'List tasks',
      description: 'Lists tasks in a folder and below, in order. Default: open, in progress and blocked.',
      input: z.object({ folderId, states: z.array(state).optional() }).strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: (input, { caller }) => {
        const where = input.folderId === undefined && caller.kind === 'ui' ? undefined : folderFor(caller, input.folderId);
        if (where !== undefined) scoped(caller, where);
        return { tasks: tasks.listTasks({ ...(where === undefined ? {} : { folderId: where }), states: input.states ?? ['open', 'in_progress', 'blocked'] }) };
      },
    }),
    registry.register({
      id: 'task_update',
      title: 'Update a task',
      description: 'Changes the title, notes, state, due time or link of a task. A null due time removes the reminder. Done and cancelled tasks lose their reminder.',
      input: z
        .object({
          taskId: z.string().min(1),
          title: z.string().min(1).max(200).optional(),
          notes: z.string().max(8000).nullable().optional(),
          expectedNotes: z.string().max(8000).nullable().optional(),
          state: state.optional(),
          dueAt: z.string().min(1).nullable().optional(),
          externalUrl: httpUrl.nullable().optional(),
        })
        .strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: ({ taskId, ...patch }, { caller }) => {
        const before = taskInScope(caller, taskId);
        const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as TaskPatch;
        const task = guarded(() => tasks.updateTask(taskId, defined));
        onScheduleChanged?.();
        changed(before.folderId);
        return task;
      },
    }),
    registry.register({
      id: 'reminder_create',
      title: 'New reminder',
      description:
        'Creates a reminder that fires into the user\'s inbox. dtstart is local wall time in tzid (an IANA zone, default the system zone), like 2026-11-17T09:00. rrule is optional: FREQ DAILY, WEEKLY, MONTHLY or YEARLY with INTERVAL, BYDAY, BYMONTHDAY, BYHOUR, BYMINUTE, COUNT or UNTIL (UTC). catchUp says what happens to occurrences missed while the app was closed.',
      input: z
        .object({
          title: z.string().min(1).max(140),
          details: z.string().max(8000).optional(),
          folderId,
          linkNodeId: z.string().min(1).optional(),
          dtstart: z.string().min(1),
          tzid: z.string().min(1).max(64).optional(),
          rrule: z.string().min(1).max(200).optional(),
          catchUp: z.enum(['latest', 'each', 'none']).optional(),
        })
        .strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: (input, { caller }) => {
        const where = folderFor(caller, input.folderId);
        scoped(caller, where);
        if (input.linkNodeId !== undefined) scoped(caller, input.linkNodeId);
        if (caller.kind === 'mcp' && tasks.listSchedules({ folderId: caller.folderId }).length >= AGENT_SCHEDULE_LIMIT) {
          throw new CommandError('failed', `your folder already has ${AGENT_SCHEDULE_LIMIT} reminders; delete one with reminder_delete first`);
        }
        const schedule = guarded(() =>
          tasks.createReminder({
            folderId: where,
            title: input.title,
            dtstart: input.dtstart,
            ...(input.details === undefined ? {} : { details: input.details }),
            ...(input.linkNodeId === undefined ? {} : { linkNodeId: input.linkNodeId }),
            ...(input.tzid === undefined ? {} : { tzid: input.tzid }),
            ...(input.rrule === undefined ? {} : { rrule: input.rrule }),
            ...(input.catchUp === undefined ? {} : { catchUp: input.catchUp }),
          }),
        );
        onScheduleChanged?.();
        changed(where);
        return schedule;
      },
    }),
    registry.register({
      id: 'reminder_list',
      title: 'List reminders',
      description: 'Lists reminders in a folder and below, with their next due time.',
      input: z.object({ folderId }).strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: (input, { caller }) => {
        const where = input.folderId === undefined && caller.kind === 'ui' ? undefined : folderFor(caller, input.folderId);
        if (where !== undefined) scoped(caller, where);
        return { reminders: tasks.listSchedules(where === undefined ? {} : { folderId: where }) };
      },
    }),
    registry.register({
      id: 'reminder_delete',
      title: 'Delete a reminder',
      description: "Deletes a reminder and its schedule. The due reminder of a task goes with the task; change the task's due time instead.",
      input: z.object({ reminderId: z.string().min(1) }).strict(),
      ui: {},
      mcp: true,
      run: ({ reminderId }, { caller }) => {
        const schedule = ownScheduleInScope(caller, reminderId);
        guarded(() => tasks.deleteSchedule(reminderId));
        onScheduleChanged?.();
        changed(schedule.folderId);
        return { deleted: true };
      },
    }),
    registry.register({
      id: 'task_delete',
      title: 'Delete a task',
      description: 'Deletes a task and its due reminder. An agent deletes only tasks it created itself.',
      input: z.object({ taskId: z.string().min(1) }).strict(),
      ui: {},
      mcp: true,
      run: ({ taskId }, { caller }) => {
        const task = taskInScope(caller, taskId);
        if (caller.kind === 'mcp' && !(task.owner.kind === 'agent' && task.owner.sessionId === caller.sessionId)) {
          throw new CommandError('refused', 'an agent deletes only tasks it created itself; ask the user to delete this one');
        }
        guarded(() => tasks.deleteTask(taskId));
        onScheduleChanged?.();
        changed(task.folderId);
        return { deleted: true };
      },
    }),
    registry.register({
      id: 'task_move',
      title: 'Move a task',
      description: 'Places a task before another task of the list, or at the end, optionally in another folder. Positions are renumbered.',
      input: z
        .object({
          taskId: z.string().min(1),
          folderId: z.string().min(1).nullable().optional().describe('Folder to move the task into; when omitted the task stays in its folder'),
          beforeTaskId: z.string().min(1).optional().describe('The task to place it before, in the target folder; when omitted the task goes to the end'),
        })
        .strict(),
      ui: {},
      mcp: true,
      run: ({ taskId, folderId: to, beforeTaskId }, { caller }) => {
        const task = taskInScope(caller, taskId);
        if (to !== undefined) scoped(caller, to);
        if (beforeTaskId !== undefined) taskInScope(caller, beforeTaskId);
        const sealed = to === undefined || to === null ? undefined : sealedFolderOf(tree, to);
        if (sealed !== undefined && (task.folderId === null || sealedFolderOf(tree, task.folderId) !== sealed)) {
          throw new CommandError('refused', new TreeSealedError().message);
        }
        const moved = guarded(() => tasks.moveTask(taskId, { ...(to === undefined ? {} : { folderId: to }), ...(beforeTaskId === undefined ? {} : { beforeTaskId }) }));
        changed(task.folderId, moved.folderId);
        return moved;
      },
    }),
    registry.register({
      id: 'reminder_update',
      title: 'Update a reminder',
      description: 'Changes the title, details, start, zone, repeat rule or catch-up of a reminder; its next due time is computed again.',
      input: z
        .object({
          reminderId: z.string().min(1),
          title: z.string().min(1).max(140).optional(),
          details: z.string().max(8000).nullable().optional(),
          dtstart: z.string().min(1).optional(),
          tzid: z.string().min(1).max(64).optional(),
          rrule: z.string().min(1).max(200).nullable().optional(),
          catchUp: z.enum(['latest', 'each', 'none']).optional(),
        })
        .strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: ({ reminderId, ...patch }, { caller }) => {
        const schedule = scheduleInScope(caller, reminderId);
        const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) as ReminderPatch;
        const updated = guarded(() => tasks.updateReminder(reminderId, defined));
        onScheduleChanged?.();
        changed(schedule.folderId);
        return updated;
      },
    }),
    registry.register({
      id: 'reminder_set_enabled',
      title: 'Enable or disable a reminder',
      description: "A disabled reminder keeps its schedule and does not fire. The due reminder of a task is not switched here; change the task's due time instead.",
      input: z.object({ reminderId: z.string().min(1), enabled: z.boolean() }).strict(),
      ui: {},
      mcp: true,
      toolSets: ASSISTANT_TOO,
      run: ({ reminderId, enabled }, { caller }) => {
        const schedule = ownScheduleInScope(caller, reminderId);
        const updated = guarded(() => tasks.setScheduleEnabled(reminderId, enabled));
        onScheduleChanged?.();
        changed(schedule.folderId);
        return updated;
      },
    }),
  ];
  return () => off.forEach((unregister) => unregister());
}
