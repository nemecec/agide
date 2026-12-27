import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';
import { SqliteTaskStore } from './SqliteTaskStore';
import { TaskError } from './taskService';

const START = Date.parse('2026-11-17T12:00:00Z');

let time: number;
let db: Database;
let tree: SqliteTreeService;
let store: SqliteTaskStore;
let folderA: string;
let folderB: string;

beforeEach(() => {
  time = START;
  db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  // Its migration creates the tables that the schedules of a task refer to.
  new SqliteInboxService(db, tree);
  store = new SqliteTaskStore(db, tree, { now: () => new Date(time), defaultZone: 'Europe/Tallinn' });
  folderA = tree.createFolder({ titleSource: 'user', title: 'A' }).id;
  folderB = tree.createFolder({ titleSource: 'user', title: 'B' }).id;
});

const codeOf = (work: () => unknown): string => {
  try {
    work();
    return 'no error';
  } catch (error) {
    return error instanceof TaskError ? error.code : `not a TaskError: ${String(error)}`;
  }
};

const titles = (folderId: string | null): string[] => store.listTasks({ folderId }).map((task) => task.title);
const positions = (folderId: string | null): number[] => store.listTasks({ folderId }).map((task) => task.position);

describe('deleteTask', () => {
  it('removes the task and its due reminder and leaves the other tasks and reminders', () => {
    const due = new Date(START + 3_600_000).toISOString();
    const gone = store.createTask({ folderId: folderA, title: 'Gone', dueAt: due });
    const kept = store.createTask({ folderId: folderA, title: 'Kept', dueAt: due });
    const own = store.createReminder({ folderId: folderA, title: 'Own reminder', dtstart: '2026-11-18T09:00' });
    expect(store.listSchedules(), 'two due reminders and one reminder before the delete').toHaveLength(3);

    store.deleteTask(gone.id);

    expect(store.getTask(gone.id), 'the task is gone').toBeUndefined();
    expect(store.getTask(kept.id)?.title, 'the other task stays').toBe('Kept');
    expect(store.listSchedules().map((schedule) => schedule.title).sort(), 'only the due reminder of the deleted task goes').toEqual(['Kept', 'Own reminder']);
    expect(store.getSchedule(own.id), 'a reminder of its own stays').toBeDefined();
  });

  it('answers not_found for an unknown task and changes nothing', () => {
    store.createTask({ folderId: folderA, title: 'One' });
    expect(codeOf(() => store.deleteTask('nope')), 'unknown id').toBe('not_found');
    expect(titles(folderA), 'the list is unchanged').toEqual(['One']);
  });
});

describe('the reminder of a task', () => {
  it('refuses a due time after the year 9999, on a new task and on a change, and stores nothing', () => {
    for (const dueAt of ['20265-01-01', '+020265-01-01T09:00:00.000Z']) {
      expect(codeOf(() => store.createTask({ folderId: folderA, title: 'Far', dueAt })), dueAt).toBe('invalid');
    }
    expect(store.listTasks(), 'no task is left behind').toEqual([]);
    const task = store.createTask({ folderId: folderA, title: 'Near', dueAt: new Date(START + 3_600_000).toISOString() });
    expect(codeOf(() => store.updateTask(task.id, { dueAt: '20265-01-01' })), 'a change').toBe('invalid');
    expect(store.getTask(task.id), 'the task is unchanged').toEqual(task);
  });

  it('leaves a stored task with a due time after the year 9999 open to a rename, without a reminder', () => {
    const task = store.createTask({ folderId: folderA, title: 'Far' });
    db.prepare("UPDATE tasks SET due_at = '+020265-01-01T00:00:00.000Z' WHERE id = ?").run(task.id);
    expect(store.updateTask(task.id, { title: 'Renamed' }), 'renamed').toMatchObject({ title: 'Renamed', dueAt: '+020265-01-01T00:00:00.000Z' });
    expect(store.listSchedules(), 'no reminder').toEqual([]);
  });

  it('is stored together with the task or not at all, and the error names the cause', () => {
    const kept = store.createTask({ folderId: folderA, title: 'Kept' });
    db.exec("CREATE TRIGGER full BEFORE INSERT ON schedules BEGIN SELECT RAISE(ROLLBACK, 'disk is full'); END");
    const dueAt = new Date(START + 3_600_000).toISOString();
    expect(() => store.createTask({ folderId: folderA, title: 'Lost', dueAt }), 'a new task').toThrow('disk is full');
    expect(() => store.updateTask(kept.id, { title: 'Changed', dueAt }), 'an edit').toThrow('disk is full');
    expect(store.listTasks({ folderId: folderA }), 'the tasks of before').toEqual([kept]);
    db.exec('DROP TRIGGER full');
    db.exec("CREATE TRIGGER refused BEFORE INSERT ON schedules BEGIN SELECT RAISE(ABORT, 'refused'); END");
    expect(() => store.createTask({ folderId: folderA, title: 'Lost', dueAt }), 'a failure that leaves the transaction open').toThrow('refused');
    expect([store.listTasks({ folderId: folderA }), db.isTransaction], 'rolled back').toEqual([[kept], false]);
  });

  it('has the title of the task, cut to its limit at a whole character, also after a rename', () => {
    const dueAt = new Date(START + 3_600_000).toISOString();
    const task = store.createTask({ folderId: folderA, title: `a${'🚀'.repeat(90)}`, dueAt });
    const reminder = () => store.listSchedules().map((schedule) => schedule.title);
    expect(reminder(), 'the reminder of the new task').toEqual([`a${'🚀'.repeat(69)}`]);
    store.updateTask(task.id, { title: `b${'🚀'.repeat(90)}` });
    expect(reminder(), 'the reminder of the renamed task').toEqual([`b${'🚀'.repeat(69)}`]);
  });
});

describe('moveTask', () => {
  const make = (folderId: string | null, ...names: string[]) => names.map((title) => store.createTask({ folderId, title }));

  it('places a task before another one and renumbers the folder from 0', () => {
    const [a, , c, d] = make(folderA, 'a', 'b', 'c', 'd');
    const moved = store.moveTask(d!.id, { beforeTaskId: a!.id });
    expect(moved.position, 'the moved task takes the first place').toBe(0);
    expect(titles(folderA), 'order after moving d before a').toEqual(['d', 'a', 'b', 'c']);
    expect(positions(folderA), 'positions are dense').toEqual([0, 1, 2, 3]);
    store.moveTask(a!.id, { beforeTaskId: c!.id });
    expect(titles(folderA), 'a moves down before c').toEqual(['d', 'b', 'a', 'c']);
    expect(positions(folderA), 'positions stay dense').toEqual([0, 1, 2, 3]);
  });

  it('moves a task to the end when no task is named', () => {
    const [a] = make(folderA, 'a', 'b', 'c');
    store.moveTask(a!.id, {});
    expect(titles(folderA), 'a is last').toEqual(['b', 'c', 'a']);
    expect(positions(folderA), 'dense').toEqual([0, 1, 2]);
  });

  it('moves a task into another folder, renumbers both folders and takes its due reminder along', () => {
    const [a, b] = make(folderA, 'a', 'b');
    const [x, y] = make(folderB, 'x', 'y');
    const due = store.createTask({ folderId: folderA, title: 'due', dueAt: new Date(START + 3_600_000).toISOString() });

    const moved = store.moveTask(a!.id, { folderId: folderB, beforeTaskId: y!.id });
    expect(moved.folderId, 'the task now lives in B').toBe(folderB);
    expect(titles(folderB), 'inserted before y').toEqual(['x', 'a', 'y']);
    expect(positions(folderB), 'B is dense').toEqual([0, 1, 2]);
    expect(titles(folderA), 'A closes the gap').toEqual(['b', 'due']);
    expect(positions(folderA), 'A is dense').toEqual([0, 1]);

    store.moveTask(due.id, { folderId: folderB });
    expect(store.listSchedules({ folderId: folderB }).map((schedule) => schedule.title), 'the due reminder follows its task').toEqual(['due']);
    expect(store.listSchedules({ folderId: folderA }), 'no reminder is left in A').toEqual([]);
    expect([b!.id, x!.id].map((id) => store.getTask(id)?.folderId), 'other tasks keep their folders').toEqual([folderA, folderB]);
  });

  it('moves a task to the top level and back', () => {
    const [a] = make(folderA, 'a');
    make(null, 'top');
    expect(store.moveTask(a!.id, { folderId: null }).folderId, 'top level').toBeNull();
    expect(titles(null), 'at the end of the top level').toEqual(['top', 'a']);
    expect(store.moveTask(a!.id, { folderId: folderA }).folderId, 'back into A').toBe(folderA);
  });

  it('keeps the folder when only the position is given and does not touch the updated time of the others', () => {
    const [a, b] = make(folderA, 'a', 'b');
    time += 60_000;
    const before = store.getTask(b!.id)!.updatedAt;
    store.moveTask(a!.id, {});
    expect(store.getTask(b!.id)?.updatedAt, 'a neighbour only gets a new position').toBe(before);
    expect(store.getTask(a!.id)?.updatedAt, 'the moved task records the change').toBe(new Date(time).toISOString());
  });

  it('moves a done task like any other', () => {
    const [a, b] = make(folderA, 'a', 'b');
    store.updateTask(b!.id, { state: 'done' });
    store.moveTask(b!.id, { beforeTaskId: a!.id });
    expect(store.listTasks({ folderId: folderA }).map((task) => task.title), 'the done task leads').toEqual(['b', 'a']);
  });

  it('refuses a missing task, a missing folder, a task of another folder as the place and itself as the place, and changes nothing', () => {
    const [a, b] = make(folderA, 'a', 'b');
    const [x] = make(folderB, 'x');
    expect(codeOf(() => store.moveTask('nope', {})), 'unknown task').toBe('not_found');
    expect(codeOf(() => store.moveTask(a!.id, { beforeTaskId: 'nope' })), 'unknown place').toBe('not_found');
    expect(codeOf(() => store.moveTask(a!.id, { folderId: 'nope' })), 'unknown folder').toBe('invalid');
    expect(codeOf(() => store.moveTask(a!.id, { beforeTaskId: x!.id })), 'the place lies in another folder').toBe('invalid');
    expect(codeOf(() => store.moveTask(a!.id, { folderId: folderB, beforeTaskId: b!.id })), 'the place is not in the target folder').toBe('invalid');
    expect(codeOf(() => store.moveTask(a!.id, { beforeTaskId: a!.id })), 'itself').toBe('invalid');
    expect(titles(folderA), 'A is unchanged').toEqual(['a', 'b']);
    expect(titles(folderB), 'B is unchanged').toEqual(['x']);
  });
});

describe('a reminder whose time is after the year 9999 in UTC', () => {
  it('is refused on creation and on a change, and the last time of 9999 is taken', () => {
    const far = { dtstart: '9999-12-31T23:30', tzid: 'America/New_York' };
    expect(() => store.createReminder({ folderId: null, title: 'Far', ...far }), 'a new one').toThrow('the reminder time is after the year 9999');
    expect(() => store.createReminder({ folderId: null, title: 'Far', ...far, rrule: 'FREQ=DAILY' }), 'a repeat').toThrow('the rule has no occurrence from now on');
    const last = store.createReminder({ folderId: null, title: 'Last', dtstart: '9999-12-31T23:59', tzid: 'UTC' });
    expect(last.nextDueAt, 'in UTC').toBe('9999-12-31T23:59:00.000Z');
    expect(() => store.updateReminder(last.id, far), 'a change').toThrow('the reminder time is after the year 9999');
  });
});

describe('updateReminder', () => {
  const weekly = () => store.createReminder({ folderId: folderA, title: 'Standup', details: 'Bring notes', dtstart: '2026-11-18T09:00', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE' });

  it('computes next_due_at again from the new start, zone and rule', () => {
    const reminder = weekly();
    expect(reminder.nextDueAt, 'Wednesday 09:00 in Tallinn').toBe('2026-11-18T07:00:00.000Z');

    const moved = store.updateReminder(reminder.id, { dtstart: '2026-11-20T15:30', rrule: 'FREQ=DAILY' });
    expect(moved.nextDueAt, 'Friday 15:30 in Tallinn').toBe('2026-11-20T13:30:00.000Z');
    expect(moved.rrule, 'the rule is stored').toBe('FREQ=DAILY');

    const zoned = store.updateReminder(reminder.id, { tzid: 'UTC' });
    expect(zoned.nextDueAt, 'the same wall time in UTC').toBe('2026-11-20T15:30:00.000Z');
    expect(zoned.tzid, 'the zone is stored').toBe('UTC');
  });

  it('skips occurrences that are already past when the start lies in the past', () => {
    const reminder = weekly();
    time = Date.parse('2026-11-25T12:00:00Z');
    const updated = store.updateReminder(reminder.id, { dtstart: '2026-11-02T08:00', rrule: 'FREQ=WEEKLY;BYDAY=FR' });
    expect(updated.nextDueAt, 'the first Friday after the time of the call').toBe('2026-11-27T06:00:00.000Z');
  });

  it('removes the rule and details with null and turns the reminder into a one-off', () => {
    const reminder = weekly();
    const updated = store.updateReminder(reminder.id, { rrule: null, details: null, dtstart: '2026-11-19T10:00' });
    expect(updated.rrule, 'no rule').toBeUndefined();
    expect(updated.details, 'no details').toBeUndefined();
    expect(updated.nextDueAt, 'one occurrence at the new start').toBe('2026-11-19T08:00:00.000Z');
  });

  it('keeps next_due_at and last_due_at when only the title, details or catch-up change', () => {
    const reminder = weekly();
    db.prepare('UPDATE schedules SET last_due_at = ? WHERE id = ?').run('2026-11-16T07:00:00.000Z', reminder.id);
    time = Date.parse('2026-11-18T12:00:00Z');
    const updated = store.updateReminder(reminder.id, { title: 'Daily sync', details: 'New room', catchUp: 'each' });
    expect(updated.title, 'title').toBe('Daily sync');
    expect(updated.details, 'details').toBe('New room');
    expect(updated.catchUp, 'catch-up').toBe('each');
    expect(updated.nextDueAt, 'next_due_at stays, although its time has passed and the scheduler has not fired it yet').toBe(reminder.nextDueAt);
    expect(updated.lastDueAt, 'last_due_at stays').toBe('2026-11-16T07:00:00.000Z');
    expect(updated.updatedAt, 'the change is recorded').toBe(new Date(time).toISOString());
  });

  it('lets a reminder that has no occurrence left change its title', () => {
    const reminder = store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-18T09:00' });
    time = Date.parse('2026-11-19T00:00:00Z');
    db.prepare('UPDATE schedules SET next_due_at = NULL WHERE id = ?').run(reminder.id);
    expect(store.updateReminder(reminder.id, { title: 'Once, renamed' }).title, 'a title change needs no new occurrence').toBe('Once, renamed');
  });

  it('refuses a start in the past without a rule, a rule without a future occurrence, a bad rule, zone or start, and changes nothing', () => {
    const reminder = weekly();
    expect(codeOf(() => store.updateReminder(reminder.id, { dtstart: '2026-11-10T09:00', rrule: null })), 'one-off in the past').toBe('invalid');
    expect(codeOf(() => store.updateReminder(reminder.id, { rrule: 'FREQ=DAILY;COUNT=1', dtstart: '2026-11-10T09:00' })), 'no occurrence left').toBe('invalid');
    expect(codeOf(() => store.updateReminder(reminder.id, { rrule: 'FREQ=HOURLY' })), 'unsupported frequency').toBe('invalid');
    expect(codeOf(() => store.updateReminder(reminder.id, { tzid: 'Mars/Olympus' })), 'unknown zone').toBe('invalid');
    expect(codeOf(() => store.updateReminder(reminder.id, { dtstart: 'tomorrow' })), 'unreadable start').toBe('invalid');
    expect(codeOf(() => store.updateReminder(reminder.id, { title: '   ' })), 'empty title').toBe('invalid');
    expect(store.getSchedule(reminder.id), 'the stored reminder is unchanged').toEqual(reminder);
  });

  it('carries the message of the rule error so a form can show it', () => {
    const reminder = weekly();
    expect(() => store.updateReminder(reminder.id, { rrule: 'FREQ=DAILY;BYHOUR=25' })).toThrow('BYHOUR must list numbers from 0 to 23');
  });

  it('keeps a stored rule that a new reminder may not have, and names the problem when the rule is entered again', () => {
    const reminder = weekly();
    db.prepare("UPDATE schedules SET rrule = 'FREQ=DAILY;COUNT=5,9' WHERE id = ?").run(reminder.id);
    expect(store.updateReminder(reminder.id, { title: 'Renamed' }).title, 'a rename leaves the rule').toBe('Renamed');
    const moved = store.updateReminder(reminder.id, { dtstart: '2026-11-19T10:00' });
    expect([moved.rrule, moved.nextDueAt], 'a new start keeps the rule').toEqual(['FREQ=DAILY;COUNT=5,9', '2026-11-19T08:00:00.000Z']);
    db.prepare("UPDATE schedules SET rrule = 'RRULE:FREQ=DAILY;COUNT=5,9' WHERE id = ?").run(reminder.id);
    expect(store.updateReminder(reminder.id, { dtstart: '2026-11-20T10:00', rrule: 'FREQ=DAILY;COUNT=5,9' }).nextDueAt, 'the dialog sends the rule without its prefix').toBe('2026-11-20T08:00:00.000Z');
    expect(() => store.updateReminder(reminder.id, { rrule: 'FREQ=DAILY;COUNT=2,5' }), 'another list').toThrow('COUNT must be one number from 1 to 100000');
    expect(() => store.createReminder({ folderId: null, title: 'New', dtstart: '2026-11-18T09:00', rrule: 'FREQ=DAILY;UNTIL=20260230T090000Z' }), 'an end that is no date').toThrow('UNTIL 20260230T090000Z is a date or time that does not exist');
  });

  it('refuses the due reminder of a task and an unknown reminder', () => {
    const task = store.createTask({ folderId: folderA, title: 'Task', dueAt: new Date(START + 3_600_000).toISOString() });
    const owned = store.listSchedules().find((schedule) => schedule.taskId === task.id)!;
    expect(codeOf(() => store.updateReminder(owned.id, { title: 'Other' })), 'task reminder').toBe('invalid');
    expect(codeOf(() => store.updateReminder('nope', { title: 'Other' })), 'unknown').toBe('not_found');
    expect(store.getSchedule(owned.id)?.title, 'the task reminder keeps its title').toBe('Task');
  });

  it('refuses a schedule that is not a reminder', () => {
    const now = new Date(START).toISOString();
    db.prepare(
      `INSERT INTO schedules (id, kind, folder_id, title, dtstart, tzid, prompt, next_due_at, created_at, updated_at)
       VALUES ('run1', 'agent_run', ?, 'Nightly run', '2026-11-18T09:00', 'UTC', 'do it', ?, ?, ?)`,
    ).run(folderA, now, now, now);
    expect(codeOf(() => store.updateReminder('run1', { title: 'Renamed' })), 'an agent run schedule').toBe('invalid');
    expect(store.getSchedule('run1')?.title, 'the schedule keeps its title').toBe('Nightly run');
  });

  it('computes the next occurrence of a disabled reminder when it is enabled, not before', () => {
    const reminder = weekly();
    store.setScheduleEnabled(reminder.id, false);
    time = Date.parse('2026-11-30T12:00:00Z');
    const updated = store.updateReminder(reminder.id, { dtstart: '2026-11-02T08:00', rrule: 'FREQ=WEEKLY;BYDAY=TU' });
    expect(updated.enabled, 'still disabled').toBe(false);
    expect(store.dueSchedules('2027-01-01T00:00:00.000Z'), 'a disabled reminder is never due').toEqual([]);
    expect(store.setScheduleEnabled(reminder.id, true).nextDueAt, 'enabling picks the next Tuesday after now').toBe('2026-12-01T06:00:00.000Z');
  });

  it('lets a disabled reminder take a start in the past without an occurrence', () => {
    const reminder = weekly();
    store.setScheduleEnabled(reminder.id, false);
    const updated = store.updateReminder(reminder.id, { dtstart: '2026-11-10T09:00', rrule: null });
    expect(updated.nextDueAt, 'no occurrence to wait for').toBeUndefined();
    expect(updated.dtstart, 'the new start is stored').toBe('2026-11-10T09:00');
  });
});

describe('setScheduleEnabled', () => {
  it('stops and resumes a reminder: a disabled one is not due, an enabled one is due again at its next occurrence', () => {
    const reminder = store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-17T13:00', rrule: 'FREQ=DAILY' });
    const due = '2026-11-18T11:00:00.000Z';
    expect(store.dueSchedules(due).map((schedule) => schedule.id), 'due while enabled').toEqual([reminder.id]);

    expect(store.setScheduleEnabled(reminder.id, false).enabled, 'disabled').toBe(false);
    expect(store.dueSchedules(due), 'not due while disabled').toEqual([]);
    expect(store.earliestDue(), 'no earliest due time while disabled').toBeUndefined();

    time = Date.parse('2026-11-19T12:00:00Z');
    const resumed = store.setScheduleEnabled(reminder.id, true);
    expect(resumed.enabled, 'enabled again').toBe(true);
    expect(resumed.nextDueAt, 'the next occurrence after the time of enabling').toBe('2026-11-20T11:00:00.000Z');
  });

  it('answers not_found for an unknown reminder', () => {
    expect(codeOf(() => store.setScheduleEnabled('nope', true)), 'unknown reminder').toBe('not_found');
  });
});

it('refuses notes edited since the form opened even at the same timestamp', () => {
  const task = store.createTask({ folderId: folderA, title: 'Plan', notes: 'Original' });
  store.updateTask(task.id, { notes: 'Agent progress' });
  expect(() => store.updateTask(task.id, { notes: 'User draft', expectedNotes: 'Original' } as Parameters<typeof store.updateTask>[1]), 'the service protects newer notes').toThrow('notes changed');
  expect(store.getTask(task.id)?.notes, 'the agent text survives').toBe('Agent progress');
});

it.each(['update', 'move'])('preserves automatic rollback errors during task %s', (operation) => {
  const task = store.createTask({ folderId: folderA, title: 'work' });
  db.exec("CREATE TRIGGER fail_task BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ROLLBACK, 'disk full'); END");
  expect(() => operation === 'update' ? store.updateTask(task.id, { title: 'next' }) : store.moveTask(task.id, { folderId: folderB }), 'the storage error survives automatic rollback').toThrow('disk full');
});

it.each(['tasks', 'schedules'])('rolls back task creation when writing %s fails, then restarts', (table) => {
  db.exec(`CREATE TRIGGER reject_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(FAIL, 'injected'); END`);
  expect(() => store.createTask({ folderId: folderA, title: 'Due', dueAt: new Date(START + 60000).toISOString() }), 'the injected write fails').toThrow('injected');
  db.exec('DROP TRIGGER reject_write');
  const restarted = new SqliteTaskStore(db, tree);
  expect(restarted.listTasks(), 'no partial task survives restart').toEqual([]);
  expect(restarted.listSchedules(), 'no partial reminder survives restart').toEqual([]);
});

it('repairs missing due schedules at startup, retries failed recovery, and preserves completed schedules', () => {
  const dueAt = new Date(START - 60000).toISOString();
  const task = store.createTask({ folderId: folderA, title: 'Due', dueAt });
  db.prepare('DELETE FROM schedules WHERE task_id = ?').run(task.id);
  db.exec("CREATE TRIGGER reject_repair BEFORE INSERT ON schedules BEGIN SELECT RAISE(FAIL, 'injected'); END");
  expect(() => new SqliteTaskStore(db, tree), 'failed repair is reported').toThrow('injected');
  db.exec('DROP TRIGGER reject_repair');
  const repaired = new SqliteTaskStore(db, tree);
  expect(repaired.listSchedules().map(s => s.nextDueAt), 'past due time is preserved for catch-up').toEqual([dueAt]);
  db.prepare('UPDATE schedules SET next_due_at = NULL').run();
  const restarted = new SqliteTaskStore(db, tree);
  expect(restarted.listSchedules(), 'restart does not duplicate a fired schedule').toHaveLength(1);
  expect(restarted.listSchedules()[0]?.nextDueAt, 'fired schedule remains fired').toBeUndefined();
});

it('rolls back both task rows if commit fails and retries after restart', () => {
  const exec = db.exec.bind(db);
  const fault = vi.spyOn(db, 'exec').mockImplementation((sql) => {
    if (sql === 'COMMIT') throw new Error('injected commit');
    return exec(sql);
  });
  expect(() => store.createTask({ folderId: folderA, title: 'Due', dueAt: new Date(START + 60000).toISOString() }), 'commit fails').toThrow('injected commit');
  fault.mockRestore();
  const restarted = new SqliteTaskStore(db, tree);
  expect(restarted.listTasks(), 'failed commit leaves no task').toEqual([]);
  expect(restarted.listSchedules(), 'failed commit leaves no schedule').toEqual([]);
  restarted.createTask({ folderId: folderA, title: 'Due', dueAt: new Date(START + 60000).toISOString() });
  expect(restarted.listSchedules(), 'retry creates the schedule').toHaveLength(1);
});

describe('a store with rows that this build cannot read', () => {
  const open = () => new SqliteTaskStore(db, tree, { now: () => new Date(time), defaultZone: 'Europe/Tallinn' });
  const counted = () => (db.prepare('SELECT schedule_id AS id FROM schedule_checkpoints').all() as { id: string }[]).map((row) => row.id);
  const reminder = (title: string) => store.createReminder({ folderId: folderA, title, dtstart: '2026-11-18T09:00', rrule: 'FREQ=DAILY;COUNT=3' });
  const dueTask = (title: string) => store.createTask({ folderId: folderA, title, dueAt: new Date(START + 3_600_000).toISOString() });
  /** A schedule or a task without its reminder, with one value that no path of this build writes. Returns its id. */
  const damage = (kind: string): string => {
    if (kind === 'task due time') {
      const task = dueTask('Damaged');
      db.prepare('DELETE FROM schedules WHERE task_id = ?').run(task.id);
      db.prepare("UPDATE tasks SET due_at = 'soon' WHERE id = ?").run(task.id);
      return task.id;
    }
    const { id } = reminder('Damaged');
    if (kind === 'next due time') db.prepare("UPDATE schedules SET next_due_at = 'soon' WHERE id = ?").run(id);
    else db.prepare('UPDATE schedules SET rrule = ? WHERE id = ?').run(kind === 'frequency' ? 'FREQ=HOURLY' : 'FREQ=DAILY;COUNT=200000', id);
    return id;
  };
  const KINDS = ['frequency', 'count', 'next due time', 'task due time'];
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return () => warn.mockRestore();
  });

  it.each(KINDS)('opens beside a damaged %s, names the row and keeps it', (kind) => {
    const id = damage(kind);
    const stored = () => db.prepare(`SELECT * FROM ${kind === 'task due time' ? 'tasks' : 'schedules'} WHERE id = ?`).get(id);
    const before = stored();
    const opened = open();
    expect([opened.listTasks(), opened.listSchedules()], 'the row is left out').toEqual([[], []]);
    expect(warn.mock.calls.map((call: unknown[]) => call[1]), 'the log names the row').toEqual([id]);
    expect(stored(), 'the row stays for a repair').toEqual(before);
  });

  it('gives the good rows beside damaged ones their reminders and counts', () => {
    const before = [reminder('First').id, dueTask('Task one').id];
    const damaged = KINDS.map(damage);
    const after = [reminder('Last').id, dueTask('Task two').id];
    const tasks = [before[1], after[1]];
    // As in a database of a build that had no counts, with tasks whose reminder is missing.
    db.exec('DELETE FROM schedule_checkpoints; DELETE FROM schedules WHERE task_id IS NOT NULL');

    const opened = open();

    expect(warn.mock.calls.map((call: unknown[]) => call[1]).sort(), 'each damaged row is logged once').toEqual([...damaged].sort());
    const repaired = opened.listSchedules().filter((schedule) => schedule.taskId !== undefined);
    expect(repaired.map((schedule) => schedule.taskId).sort(), 'the good tasks have their reminders').toEqual([...tasks].sort());
    expect(counted().sort(), 'the good schedules have their counts').toEqual([before[0], after[0], ...repaired.map((schedule) => schedule.id)].sort());
  });
});
