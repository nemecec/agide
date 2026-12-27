import type { Task, TaskState } from '../../../core/inbox/types';
import { isoToLocalInput, localInputToIso, systemZone } from './taskModel';

export const STATE_LABELS: Readonly<Record<TaskState, string>> = {
  open: 'Open',
  in_progress: 'In progress',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
};

/** The form of the task dialog. `due` is the value of a `datetime-local` input in the system zone; empty means no due time. */
export interface TaskForm {
  readonly title: string;
  readonly notes: string;
  readonly due: string;
  readonly externalUrl: string;
  readonly state: TaskState;
}

export const blankTaskForm: TaskForm = { title: '', notes: '', due: '', externalUrl: '', state: 'open' };

export const formFromTask = (task: Task, zone: string = systemZone()): TaskForm => ({
  title: task.title,
  notes: task.notes ?? '',
  due: task.dueAt === undefined ? '' : isoToLocalInput(task.dueAt, zone),
  externalUrl: task.externalUrl ?? '',
  state: task.state,
});

export type TaskFormField = 'title' | 'due' | 'url';

export type TaskFormCheck = { readonly ok: true } | { readonly ok: false; readonly field: TaskFormField; readonly message: string };

/** Checks what the dialog can check before the command does: a title, a due time that is a time, and a web address. */
export function checkTaskForm(form: TaskForm, zone: string = systemZone()): TaskFormCheck {
  const title = form.title.trim();
  if (title === '' || title.length > 200) return { ok: false, field: 'title', message: 'Enter a title of 1 to 200 characters' };
  if (form.due !== '' && localInputToIso(form.due, zone) === undefined) return { ok: false, field: 'due', message: 'Enter the due time as a date and a time' };
  const url = form.externalUrl.trim();
  if (url !== '') {
    try {
      if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('not a web address');
    } catch {
      return { ok: false, field: 'url', message: 'Enter a web address that starts with http:// or https://' };
    }
  }
  return { ok: true };
}

/** The input of `task_create` for a checked form. */
export function createInput(form: TaskForm, folderId: string | null, zone: string = systemZone()): Record<string, unknown> {
  const due = form.due === '' ? undefined : localInputToIso(form.due, zone);
  return {
    title: form.title.trim(),
    folderId,
    ...(form.notes.trim() === '' ? {} : { notes: form.notes }),
    ...(form.externalUrl.trim() === '' ? {} : { externalUrl: form.externalUrl.trim() }),
    ...(due === undefined ? {} : { dueAt: due }),
  };
}

/**
 * The input of `task_update` for a checked form: only the fields the user changed. An unchanged due time is not sent, because the
 * form shows the time to the minute and sending it again would replace the reminder of a task whose time has seconds.
 */
export function patchInput(task: Task, form: TaskForm, zone: string = systemZone()): Record<string, unknown> {
  const before = formFromTask(task, zone);
  const patch: Record<string, unknown> = { taskId: task.id };
  if (form.title.trim() !== before.title) patch['title'] = form.title.trim();
  if (form.notes !== before.notes) {
    patch['notes'] = form.notes.trim() === '' ? null : form.notes;
    patch['expectedNotes'] = task.notes ?? null;
  }
  if (form.due !== before.due) patch['dueAt'] = form.due === '' ? null : localInputToIso(form.due, zone);
  if (form.externalUrl.trim() !== before.externalUrl) patch['externalUrl'] = form.externalUrl.trim() === '' ? null : form.externalUrl.trim();
  if (form.state !== before.state) patch['state'] = form.state;
  return patch;
}
