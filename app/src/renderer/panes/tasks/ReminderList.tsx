import type { Schedule } from '../../../core/inbox/types';
import { IconButton } from '../../ui/IconButton';
import { ACTION_ICONS } from '../../ui/icons';
import { Switch } from '../../ui/Switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../ui/Table';
import { formatInZone, repeatLabel } from './reminderModel';

export interface ReminderListProps {
  readonly reminders: readonly Schedule[];
  readonly onEdit: (reminder: Schedule) => void;
  readonly onDelete: (reminder: Schedule) => void;
  readonly onEnabled: (reminder: Schedule, enabled: boolean) => void;
}

/** The reminders of their own: title, next due time in the reminder's zone, repeat and an enabled switch. Texts are React text nodes. */
export function ReminderList({ reminders, onEdit, onDelete, onEnabled }: ReminderListProps) {
  return (
    <Table className="reminder-table" data-testid="reminder-list" aria-label="Reminders">
      <TableHead>
        <TableRow>
          <TableHeader>Title</TableHeader>
          <TableHeader>Next due</TableHeader>
          <TableHeader>Repeat</TableHeader>
          <TableHeader>Enabled</TableHeader>
          <TableHeader>
            <span className="tasks-sr-only">Actions</span>
          </TableHeader>
        </TableRow>
      </TableHead>
      <TableBody>
        {reminders.map((reminder) => (
          <TableRow key={reminder.id} data-testid="reminder-row" data-reminder-id={reminder.id} data-enabled={reminder.enabled}>
            <TableCell>
              <button type="button" className="task-title" data-testid="reminder-title" onClick={() => onEdit(reminder)}>
                {reminder.title}
              </button>
            </TableCell>
            <TableCell data-testid="reminder-next">{reminder.enabled && reminder.nextDueAt !== undefined ? formatInZone(Date.parse(reminder.nextDueAt), reminder.tzid) : 'None'}</TableCell>
            <TableCell data-testid="reminder-repeat">{repeatLabel(reminder)}</TableCell>
            <TableCell>
              <Switch checked={reminder.enabled} onCheckedChange={(enabled) => onEnabled(reminder, enabled)} label={<span className="tasks-sr-only">Enabled: {reminder.title}</span>} data-testid="reminder-enabled" />
            </TableCell>
            <TableCell>
              <span className="task-actions" data-shown>
                <IconButton label="Edit reminder" icon={ACTION_ICONS.rename.icon} size="sm" data-testid="reminder-edit" onClick={() => onEdit(reminder)} />
                <IconButton label="Delete reminder" icon={ACTION_ICONS.remove.icon} size="sm" variant="danger-quiet" data-testid="reminder-delete-row" onClick={() => onDelete(reminder)} />
              </span>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
