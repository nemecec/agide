import { useEffect, useState, type KeyboardEvent } from 'react';
import type { Task } from '../../../core/inbox/types';
import { Checkbox } from '../../ui/Checkbox';
import { Chip } from '../../ui/Chip';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS, INBOX_KIND_ICONS, REVIEW_ICONS, SURFACE_ICONS, TONE_ICONS } from '../../ui/icons';
import { Tooltip } from '../../ui/Tooltip';
import { TaskNoteLinks } from './TaskNoteLinks';
import { dueChip } from './taskModel';

export interface TaskRowProps {
  readonly task: Task;
  readonly nowMs: number;
  /** The title of the task's folder, shown when the list spans several folders. */
  readonly folder: string | undefined;
  readonly tabStop: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onFocused: () => void;
  readonly onToggle: () => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onMove: (direction: -1 | 1) => void;
  readonly onShowLink: () => void;
}

/** Moves focus to the next or previous task row of the list that holds `row`. */
function focusNeighbour(row: HTMLElement, step: number): void {
  const rows = [...(row.closest('[data-testid="tasks-list"]')?.querySelectorAll<HTMLElement>('[data-testid="task-row"]') ?? [])];
  rows[rows.indexOf(row) + step]?.focus();
}

/**
 * One task: a checkbox for done, the title (a button that opens the dialog), the due chip, the agent mark, a link to the linked item and
 * the row's actions. Keys on the row: Enter edits, Space toggles done, Delete asks, Alt+Up and Alt+Down move, Up and Down go to the
 * neighbour. The title is a React text node: task text comes from agents as well as from the user.
 */
export function TaskRow({ task, nowMs, folder, tabStop, canMoveUp, canMoveDown, onFocused, onToggle, onEdit, onDelete, onMove, onShowLink }: TaskRowProps) {
  const chip = dueChip(task, nowMs);
  const finished = task.state === 'done' || task.state === 'cancelled';
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) onMove(event.key === 'ArrowUp' ? -1 : 1);
    else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') focusNeighbour(event.currentTarget, event.key === 'ArrowUp' ? -1 : 1);
    else if (event.key === 'Enter') onEdit();
    else if (event.key === ' ') onToggle();
    else if (event.key === 'Delete' || event.key === 'Backspace') onDelete();
    else return;
    event.preventDefault();
  };
  return (
    <li
      className="task-row"
      data-testid="task-row"
      data-task-id={task.id}
      data-state={task.state}
      data-owner={task.owner.kind}
      tabIndex={tabStop ? 0 : -1}
      aria-label={task.title}
      onFocus={(event) => {
        if (event.target === event.currentTarget) onFocused();
      }}
      onKeyDown={onKeyDown}
    >
      <Checkbox
        checked={task.state === 'done'}
        onCheckedChange={onToggle}
        disabled={task.state === 'cancelled'}
        label={<span className="tasks-sr-only">Done: {task.title}</span>}
        data-testid="task-done"
      />
      <button type="button" className="task-title" data-testid="task-title" data-finished={finished || undefined} onClick={onEdit}>
        {task.title}
      </button>
      <span className="task-meta">
        {folder !== undefined && (
          <span className="task-folder" data-testid="task-folder">
            {folder}
          </span>
        )}
        {task.owner.kind === 'agent' && (
          <Tooltip content="Created by an agent">
            <span className="task-owner" data-testid="task-owner" role="img" aria-label="Created by an agent">
              <Icon icon={SURFACE_ICONS.agent.icon} size="sm" />
            </span>
          </Tooltip>
        )}
        {chip !== undefined && <Chip tone={chip.tone} icon={chip.overdue ? TONE_ICONS.warning.icon : INBOX_KIND_ICONS.reminder.icon} label={chip.label} data-testid="task-due" data-overdue={chip.overdue} />}
        <TaskNoteLinks task={task} />
      </span>
      <span className="task-actions">
        {task.linkNodeId !== undefined && <IconButton label="Show the linked item" icon={ACTION_ICONS['open-in-chrome'].icon} size="sm" data-testid="task-link" onClick={onShowLink} />}
        <IconButton label="Move up" icon={REVIEW_ICONS['previous-hunk'].icon} size="sm" shortcut="Alt+Up" disabled={!canMoveUp} data-testid="task-up" onClick={() => onMove(-1)} />
        <IconButton label="Move down" icon={REVIEW_ICONS['next-hunk'].icon} size="sm" shortcut="Alt+Down" disabled={!canMoveDown} data-testid="task-down" onClick={() => onMove(1)} />
        <IconButton label="Edit task" icon={ACTION_ICONS.rename.icon} size="sm" data-testid="task-edit" onClick={onEdit} />
        <IconButton label="Delete task" icon={ACTION_ICONS.remove.icon} size="sm" variant="danger-quiet" data-testid="task-delete" onClick={onDelete} />
      </span>
    </li>
  );
}

/** The current time, read again every `everyMs`, so the due chips turn to overdue without a reload. */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
