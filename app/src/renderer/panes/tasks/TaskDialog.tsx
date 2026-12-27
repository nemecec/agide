import { useState, type FormEvent } from 'react';
import type { Task } from '../../../core/inbox/types';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { TextArea, TextField } from '../../ui/Field';
import { Field } from '../../ui/Field';
import { Hint } from '../../ui/Hint';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { TaskNoteLinks } from './TaskNoteLinks';
import { blankTaskForm, checkTaskForm, formFromTask, STATE_LABELS, type TaskForm } from './taskForm';
import { ALL_STATES } from './taskModel';
import { useDialogAction } from './useDialogAction';

export interface TaskDialogProps {
  /** The task to change; absent for a new task. */
  readonly task: Task | undefined;
  /** Saves the form; resolves with the failure text, or `undefined` when the dialog may close. */
  readonly onSave: (form: TaskForm) => Promise<string | undefined>;
  readonly onOpenUrl: (url: string) => void;
  /** Whether the task's folder can hold a browser tab for its web address. */
  readonly canOpenUrl: boolean;
  readonly onClose: () => void;
}

/**
 * The dialog of a new or changed task: title, notes, due time (which gives the task a reminder), web address and, for a change, the
 * state. The web address shows as text; "Open" starts a browser tab for it, and nothing opens by itself.
 */
export function TaskDialog({ task, onSave, onOpenUrl, canOpenUrl, onClose }: TaskDialogProps) {
  const [form, setForm] = useState<TaskForm>(() => (task === undefined ? blankTaskForm : formFromTask(task)));
  const { running: saving, failure, clearFailure, run } = useDialogAction(onClose);
  const [touched, setTouched] = useState(false);
  const check = checkTaskForm(form);
  const shown = touched && !check.ok ? check : undefined;
  const set = (patch: Partial<TaskForm>): void => {
    setForm({ ...form, ...patch });
    clearFailure();
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setTouched(true);
    if (!check.ok || saving) return;
    await run(() => onSave(form));
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={task === undefined ? 'New task' : 'Edit task'}
      size={480}
      data-testid="task-dialog"
      onSubmit={(event) => void submit(event)}
      footer={
        <>
          <Button variant="quiet" onClick={onClose} data-testid="task-cancel">
            Cancel
          </Button>
          <Button variant="primary" type="submit" loading={saving} data-testid="task-save">
            {task === undefined ? 'Create task' : 'Save'}
          </Button>
        </>
      }
    >
      <fieldset disabled={saving} style={{ display: 'contents' }}>
        <TextField label="Title" value={form.title} onChange={(event) => set({ title: event.target.value })} error={shown?.field === 'title' ? shown.message : undefined} data-autofocus data-testid="task-title-input" />
        <TextArea label="Notes" rows={4} value={form.notes} onChange={(event) => set({ notes: event.target.value })} data-testid="task-notes-input" />
        <TextField
          label="Due"
          type="datetime-local"
          value={form.due}
          onChange={(event) => set({ due: event.target.value })}
          help="A due time gives the task a reminder in your inbox. Leave it empty for none."
          error={shown?.field === 'due' ? shown.message : undefined}
          data-testid="task-due-input"
        />
        <TextField
          label="Web address"
          value={form.externalUrl}
          onChange={(event) => set({ externalUrl: event.target.value })}
          placeholder="https://"
          mono
          error={shown?.field === 'url' ? shown.message : undefined}
          data-testid="task-url-input"
        />
        {task?.externalUrl !== undefined && form.externalUrl.trim() === task.externalUrl && (
          <div className="task-dialog-url">
            <span className="task-dialog-url-text" data-testid="task-url-text">
              {task.externalUrl}
            </span>
            {canOpenUrl ? (
              <Button size="sm" onClick={() => onOpenUrl(task.externalUrl as string)} data-testid="task-url-open">
                Open in a browser tab
              </Button>
            ) : (
              <Hint>Move the task into a folder to open its address in a tab.</Hint>
            )}
          </div>
        )}
        {task !== undefined && (
          <Field label="State">
            {(control) => <Select {...control} value={form.state} onValueChange={(value) => set({ state: value as TaskForm['state'] })} options={ALL_STATES.map((state) => ({ value: state, label: STATE_LABELS[state] }))} data-testid="task-state-input" />}
          </Field>
        )}
        {task !== undefined && <TaskNoteLinks task={task} />}
        {failure !== undefined && (
          <Notice tone="danger" data-testid="task-error">
            {failure}
          </Notice>
        )}
      </fieldset>
    </Dialog>
  );
}
