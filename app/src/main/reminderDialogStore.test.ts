import { beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../core/commands/CommandRegistry';
import type { Caller, CommandResult } from '../core/commands/types';
import { SqliteInboxService } from '../core/inbox/SqliteInboxService';
import { SqliteTaskStore } from '../core/inbox/SqliteTaskStore';
import { registerTaskCommands } from '../core/inbox/taskCommands';
import type { Schedule } from '../core/inbox/types';
import { openStore } from '../core/store/index';
import { SqliteTreeService } from '../core/tree/SqliteTreeService';
import { checkForm, formFromSchedule, reminderUpdateInput, type ReminderForm } from '../renderer/panes/tasks/reminderModel';

/**
 * The reminder dialog against the real store and command: what `formFromSchedule`, `checkForm` and `reminderUpdateInput` send
 * through `reminder_update`, for reminders whose rule is stored with the `RRULE:` prefix. It sits in `main`, the layer that may
 * load both the renderer's model and the core store: core code imports no renderer code, and the web build has no `node:sqlite`.
 */

const ui: Caller = { kind: 'ui' };
const START = Date.parse('2026-11-17T12:00:00Z');
const HOUR = 3_600_000;

let registry: CommandRegistry;
let store: SqliteTaskStore;
let nowMs: number;

const ok = async <T>(id: string, input: unknown): Promise<T> => {
  const result = (await registry.invoke(id, input, ui)) as CommandResult<T>;
  if (!result.ok) throw new Error(`${id}: ${result.error.code}: ${result.error.message}`);
  return result.value;
};

/** Saves the dialog's form for a stored reminder as the pane does; throws when the dialog would refuse it. */
async function save(schedule: Schedule, edit: (form: ReminderForm) => ReminderForm): Promise<{ sent: Record<string, unknown>; saved: Schedule }> {
  const checked = checkForm(edit(formFromSchedule(schedule)), nowMs, schedule);
  if (!checked.ok) throw new Error(`the dialog refuses the form: ${checked.field}: ${checked.message}`);
  const sent = reminderUpdateInput(schedule.id, checked.values, schedule);
  return { sent, saved: await ok<Schedule>('reminder_update', sent) };
}

beforeEach(() => {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  new SqliteInboxService(db, tree);
  nowMs = START;
  store = new SqliteTaskStore(db, tree, { now: () => new Date(nowMs), defaultZone: 'Europe/Tallinn' });
  registry = new CommandRegistry();
  registerTaskCommands(registry, { tasks: store, tree, onScheduleChanged: () => undefined });
});

describe('the reminder dialog through reminder_update on the real store', () => {
  it('renames an enabled reminder whose prefixed rule has ended, and keeps the rule text and the enabled state', async () => {
    const created = await ok<Schedule>('reminder_create', { title: 'Once daily', dtstart: '2026-11-17T18:00', tzid: 'Europe/Tallinn', rrule: 'RRULE:FREQ=DAILY;COUNT=1' });
    nowMs = START + 72 * HOUR;
    const { sent, saved } = await save(created, (form) => ({ ...form, title: 'Renamed' }));
    expect(sent, 'start, zone and rule stay out of the update').not.toHaveProperty('rrule');
    expect(saved.title, 'the new title is stored').toBe('Renamed');
    expect(saved.rrule, 'the rule text keeps its prefix').toBe('RRULE:FREQ=DAILY;COUNT=1');
    expect(saved.enabled, 'the reminder stays enabled').toBe(true);
  });

  it('changes only the catch-up of a prefixed daily rule and leaves its next time as it was', async () => {
    const created = await ok<Schedule>('reminder_create', { title: 'Standup', dtstart: '2026-11-18T09:00', tzid: 'Europe/Tallinn', rrule: 'RRULE:FREQ=DAILY' });
    const { saved } = await save(created, (form) => ({ ...form, catchUp: form.catchUp === 'latest' ? 'each' : 'latest' }));
    expect(saved.catchUp, 'the catch-up changed').not.toBe(created.catchUp);
    expect(saved.nextDueAt, 'the next time is not computed again').toBe(created.nextDueAt);
    expect(saved.rrule, 'the rule text keeps its prefix').toBe('RRULE:FREQ=DAILY');
  });

  it('renames an enabled one-off reminder that has fired', async () => {
    const created = await ok<Schedule>('reminder_create', { title: 'Call', dtstart: '2026-11-17T18:00', tzid: 'Europe/Tallinn' });
    nowMs = START + 24 * HOUR;
    const { saved } = await save(created, (form) => ({ ...form, title: 'Call back' }));
    expect(saved.title, 'the new title is stored').toBe('Call back');
    expect(saved.dtstart, 'the start is unchanged').toBe(created.dtstart);
  });

  it('sends the whole timing when the zone changes, and the store computes the next time in the new zone', async () => {
    const created = await ok<Schedule>('reminder_create', { title: 'Standup', dtstart: '2026-11-18T09:00', tzid: 'Europe/Tallinn', rrule: 'RRULE:FREQ=DAILY' });
    const { sent, saved } = await save(created, (form) => ({ ...form, tzid: 'UTC' }));
    expect(sent, 'the update carries start, zone and rule').toMatchObject({ dtstart: '2026-11-18T09:00', tzid: 'UTC', rrule: 'FREQ=DAILY' });
    expect(saved.tzid, 'the zone is stored').toBe('UTC');
    expect(saved.nextDueAt, 'the next time is 09:00 in UTC').toBe('2026-11-18T09:00:00.000Z');
  });
});
