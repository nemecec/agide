import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { DamagedRows } from '../store/DamagedRows';
import { migrate, type Database } from '../store/index';
import type { NodeId, TreeService } from '../tree/types';
import { TASKS_MODULE, taskMigrations } from './inboxMigrations';
import { bareRule, occurrences, parseRRule, parseStoredRRule, type RuleSpec } from './rrule';
import { TaskError, type NewReminder, type NewTask, type ReminderPatch, type TaskPatch, type TaskService } from './taskService';
import { cleanLine, cleanText, cutAtCharacter } from './text';
import type { Schedule, Task, TaskState } from './types';
import { formatWall, isValidZone, LAST_INSTANT, parseWall, utcToWall } from './zoned';

interface TaskRow {
  id: string;
  folder_id: string | null;
  link_node_id: string | null;
  title: string;
  notes: string | null;
  state: TaskState;
  owner: 'user' | 'agent';
  owner_session_id: string | null;
  external_url: string | null;
  due_at: string | null;
  position: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface ScheduleRow {
  id: string;
  kind: Schedule['kind'];
  folder_id: string | null;
  link_node_id: string | null;
  task_id: string | null;
  title: string;
  details: string | null;
  dtstart: string;
  tzid: string;
  rrule: string | null;
  catch_up: Schedule['catchUp'];
  prompt: string | null;
  approved_at: string | null;
  enabled: number;
  next_due_at: string | null;
  last_due_at: string | null;
  created_at: string;
  updated_at: string;
}

const instant = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const taskSchema = z.object({
  owner: z.enum(['user', 'agent']), owner_session_id: z.string().nullable(),
  state: z.enum(['open', 'in_progress', 'blocked', 'done', 'cancelled']),
  position: z.number().int(), created_at: instant, updated_at: instant,
  due_at: instant.nullable(), completed_at: instant.nullable(),
});
const scheduleSchema = z.object({
  kind: z.enum(['reminder', 'agent_run']), catch_up: z.enum(['latest', 'each', 'none']),
  enabled: z.union([z.literal(0), z.literal(1)]), dtstart: z.string(), tzid: z.string(), rrule: z.string().nullable(),
  approved_at: instant.nullable(), next_due_at: instant.nullable(), last_due_at: instant.nullable(),
  created_at: instant, updated_at: instant,
});
const toTask = (row: TaskRow): Task | undefined => {
  if (!taskSchema.safeParse(row).success || (row.owner === 'agent') !== (row.owner_session_id !== null)) return undefined;
  return {
    id: row.id,
    folderId: row.folder_id,
    ...(row.link_node_id === null ? {} : { linkNodeId: row.link_node_id }),
    title: row.title,
    ...(row.notes === null ? {} : { notes: row.notes }),
    state: row.state,
    owner: row.owner === 'agent' && row.owner_session_id !== null ? { kind: 'agent', sessionId: row.owner_session_id } : { kind: 'user' },
    ...(row.external_url === null ? {} : { externalUrl: row.external_url }),
    ...(row.due_at === null ? {} : { dueAt: row.due_at }),
    position: row.position,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
  };
};

const toSchedule = (row: ScheduleRow): Schedule | undefined => {
  try {
    if (!scheduleSchema.safeParse(row).success || !isValidZone(row.tzid)) throw new Error('invalid schedule');
    parseWall(row.dtstart);
    if (row.rrule !== null) parseStoredRRule(row.rrule);
  } catch {
    return undefined;
  }
  return {
    id: row.id,
    kind: row.kind,
    folderId: row.folder_id,
    ...(row.link_node_id === null ? {} : { linkNodeId: row.link_node_id }),
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    title: row.title,
    ...(row.details === null ? {} : { details: row.details }),
    dtstart: row.dtstart,
    tzid: row.tzid,
    ...(row.rrule === null ? {} : { rrule: row.rrule }),
    catchUp: row.catch_up,
    ...(row.prompt === null ? {} : { prompt: row.prompt }),
    ...(row.approved_at === null ? {} : { approvedAt: row.approved_at }),
    enabled: row.enabled === 1,
    ...(row.next_due_at === null ? {} : { nextDueAt: row.next_due_at }),
    ...(row.last_due_at === null ? {} : { lastDueAt: row.last_due_at }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
};

export interface SqliteTaskStoreOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Zone for reminders created from a task's due time and for reminders without one. */
  readonly defaultZone?: string;
}

/** The first occurrence strictly after the instant, or `undefined` when the schedule has none left. */
export function nextOccurrenceAfter(schedule: Pick<Schedule, 'dtstart' | 'tzid' | 'rrule'>, afterMs: number): number | undefined {
  for (const instant of occurrences(parseWall(schedule.dtstart), schedule.tzid, schedule.rrule === undefined ? undefined : parseStoredRRule(schedule.rrule), afterMs)) {
    if (instant > afterMs) return instant;
  }
  return undefined;
}

const noOccurrence = (rule: RuleSpec | undefined, dtstart: string): string =>
  rule ? 'the rule has no occurrence from now on' : `the reminder time is ${dtstart.startsWith('9999') ? 'after the year 9999' : 'in the past'}`;

/** Tasks and schedules in the app database. Reminders created here fire through the `Scheduler`. */
export class SqliteTaskStore implements TaskService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly defaultZone: string;
  private readonly damagedTasks = new DamagedRows('Ignoring invalid task');
  private readonly damagedSchedules = new DamagedRows('Ignoring invalid schedule');

  constructor(
    private readonly db: Database,
    private readonly tree: TreeService,
    options: SqliteTaskStoreOptions = {},
  ) {
    migrate(db, TASKS_MODULE, taskMigrations);
    db.exec(`CREATE TABLE IF NOT EXISTS schedule_checkpoints (
      schedule_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
      timing TEXT NOT NULL, next_due_at TEXT NOT NULL, consumed INTEGER NOT NULL
    )`);
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.defaultZone = options.defaultZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.transaction(() => {
      const missing = this.db.prepare("SELECT * FROM tasks WHERE due_at IS NOT NULL AND state NOT IN ('done', 'cancelled') AND NOT EXISTS (SELECT 1 FROM schedules WHERE task_id = tasks.id)").all() as unknown as TaskRow[];
      for (const row of missing) {
        const task = this.readTask(row);
        if (task !== undefined) this.attachReminder(task);
      }
    });
    for (const schedule of this.listSchedules()) if (schedule.nextDueAt !== undefined) this.consumedBefore(schedule);
  }

  createTask(input: NewTask): Task {
    const title = this.title(input.title, 200);
    this.requireNodes(input.folderId, input.linkNodeId);
    const owner = input.owner ?? { kind: 'user' as const };
    const time = this.now().toISOString();
    const position = (this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM tasks WHERE folder_id IS ?').get(input.folderId) as { p: number }).p;
    const id = this.newId();
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO tasks (id, folder_id, link_node_id, title, notes, owner, owner_session_id, external_url, due_at, position, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.folderId,
          input.linkNodeId ?? null,
          title,
          input.notes === undefined ? null : cleanText(input.notes),
          owner.kind,
          owner.kind === 'agent' ? owner.sessionId : null,
          input.externalUrl ?? null,
          this.instant(input.dueAt),
          position,
          time,
          time,
        );
      if (input.dueAt !== undefined) this.attachReminder(this.requireTask(id));
    });
    return this.requireTask(id);
  }

  getTask(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row && this.readTask(row);
  }

  listTasks(query: { folderId?: NodeId | null; states?: readonly TaskState[] } = {}): Task[] {
    const where: string[] = [];
    const args: string[] = [];
    if (query.folderId === null) where.push('folder_id IS NULL');
    else if (query.folderId !== undefined) {
      where.push('folder_id IN (WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT n.id FROM tree_nodes n JOIN d ON n.parent_id = d.id) SELECT id FROM d)');
      args.push(query.folderId);
    }
    if (query.states) {
      where.push(`state IN (${query.states.map(() => '?').join(', ') || 'NULL'})`);
      args.push(...query.states);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY position, created_at, rowid`;
    return (this.db.prepare(sql).all(...args) as unknown as TaskRow[]).map((row) => this.readTask(row)).filter((task) => task !== undefined);
  }

  updateTask(id: string, patch: TaskPatch): Task {
    const task = this.requireTask(id);
    if (patch.expectedNotes !== undefined && patch.expectedNotes !== (task.notes ?? null)) throw new TaskError('conflict', 'The task notes changed since you opened the form. Reopen the task to read the current notes before saving.');
    const time = this.now().toISOString();
    const state = patch.state ?? task.state;
    const finished = state === 'done' || state === 'cancelled';
    const dueAt = patch.dueAt === undefined ? (task.dueAt ?? null) : this.instant(patch.dueAt ?? undefined);
    this.transaction(() => this.writeTask(task, patch, state, finished, dueAt, time));
    return this.requireTask(id);
  }

  private writeTask(task: Task, patch: TaskPatch, state: TaskState, finished: boolean, dueAt: string | null, time: string): void {
    const id = task.id;
    this.db
      .prepare('UPDATE tasks SET title = ?, notes = ?, state = ?, external_url = ?, due_at = ?, completed_at = ?, updated_at = ? WHERE id = ?')
      .run(
        patch.title === undefined ? task.title : this.title(patch.title, 200),
        patch.notes === undefined ? (task.notes ?? null) : patch.notes === null ? null : cleanText(patch.notes),
        state,
        patch.externalUrl === undefined ? (task.externalUrl ?? null) : patch.externalUrl,
        dueAt,
        finished ? (task.completedAt ?? time) : null,
        time,
        id,
      );
    const updated = this.requireTask(id);
    // The reminder of a task holds nothing that the task does not hold, so an edit puts a readable one in the place of a damaged one.
    const reminders = this.db.prepare('SELECT * FROM schedules WHERE task_id = ?').all(id) as unknown as ScheduleRow[];
    const hasReminder = reminders.some((row) => this.readSchedule(row) !== undefined);
    if (finished || updated.dueAt === undefined) {
      this.db.prepare('DELETE FROM schedules WHERE task_id = ?').run(id);
    } else if (hasReminder && updated.dueAt === task.dueAt) {
      this.db.prepare('UPDATE schedules SET title = ?, updated_at = ? WHERE task_id = ?').run(cutAtCharacter(updated.title, 140), time, id);
    } else {
      this.db.prepare('DELETE FROM schedules WHERE task_id = ?').run(id);
      this.attachReminder(updated);
    }
  }

  createReminder(input: NewReminder): Schedule {
    const title = this.title(input.title, 140);
    this.requireNodes(input.folderId, input.linkNodeId);
    const tzid = input.tzid ?? this.defaultZone;
    const rule = this.timing(input.dtstart, tzid, input.rrule);
    const draft = { dtstart: input.dtstart, tzid, ...(input.rrule === undefined ? {} : { rrule: input.rrule }) };
    const next = nextOccurrenceAfter(draft, this.now().getTime() - 1);
    if (next === undefined) throw new TaskError('invalid', noOccurrence(rule, input.dtstart));
    return this.insertSchedule({ ...input, title, tzid, nextDueAt: new Date(next).toISOString(), taskId: undefined });
  }

  getSchedule(id: string): Schedule | undefined {
    const row = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
    return row && this.readSchedule(row);
  }

  listSchedules(query: { folderId?: NodeId | null } = {}): Schedule[] {
    const rows =
      query.folderId === undefined
        ? this.db.prepare('SELECT * FROM schedules ORDER BY next_due_at IS NULL, next_due_at, created_at').all()
        : this.db
            .prepare(
              `SELECT * FROM schedules WHERE folder_id ${query.folderId === null ? 'IS NULL' : `IN (WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT n.id FROM tree_nodes n JOIN d ON n.parent_id = d.id) SELECT id FROM d)`}
               ORDER BY next_due_at IS NULL, next_due_at, created_at`,
            )
            .all(...(query.folderId === null ? [] : [query.folderId]));
    return this.readSchedules(rows as unknown as ScheduleRow[]);
  }

  deleteTask(id: string): void {
    this.requireTask(id);
    this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  }

  moveTask(id: string, to: { folderId?: NodeId | null; beforeTaskId?: string }): Task {
    const task = this.requireTask(id);
    const target = to.folderId === undefined ? task.folderId : to.folderId;
    this.requireNodes(target);
    if (to.beforeTaskId === id) throw new TaskError('invalid', 'a task cannot be placed before itself');
    const before = to.beforeTaskId === undefined ? undefined : this.requireTask(to.beforeTaskId);
    if (before && before.folderId !== target) throw new TaskError('invalid', `task ${before.id} is not in the folder the task moves to`);
    const order = this.folderTaskIds(target).filter((other) => other !== id);
    order.splice(before ? order.indexOf(before.id) : order.length, 0, id);
    this.transaction(() => {
      this.db.prepare('UPDATE tasks SET folder_id = ?, updated_at = ? WHERE id = ?').run(target, this.now().toISOString(), id);
      this.db.prepare('UPDATE schedules SET folder_id = ? WHERE task_id = ?').run(target, id);
      this.writePositions(order);
      if (target !== task.folderId) this.writePositions(this.folderTaskIds(task.folderId));
    });
    return this.requireTask(id);
  }

  updateReminder(id: string, patch: ReminderPatch): Schedule {
    const schedule = this.requireSchedule(id);
    if (schedule.taskId !== undefined) throw new TaskError('invalid', "this reminder belongs to a task; change the task's due time instead");
    if (schedule.kind !== 'reminder') throw new TaskError('invalid', 'only reminders can be changed here');
    const title = patch.title === undefined ? schedule.title : this.title(patch.title, 140);
    const details = patch.details === undefined ? (schedule.details ?? null) : patch.details === null ? null : cleanText(patch.details);
    const dtstart = patch.dtstart ?? schedule.dtstart;
    const tzid = patch.tzid ?? schedule.tzid;
    const rrule = patch.rrule === undefined ? schedule.rrule : (patch.rrule ?? undefined);
    const rule = this.timing(dtstart, tzid, rrule, schedule.rrule);
    let next = schedule.nextDueAt ?? null;
    if (dtstart !== schedule.dtstart || tzid !== schedule.tzid || rrule !== schedule.rrule) {
      const found = nextOccurrenceAfter({ dtstart, tzid, ...(rrule === undefined ? {} : { rrule }) }, this.now().getTime() - 1);
      if (found === undefined && schedule.enabled) throw new TaskError('invalid', noOccurrence(rule, dtstart));
      next = found === undefined ? null : new Date(found).toISOString();
    }
    this.db
      .prepare('UPDATE schedules SET title = ?, details = ?, dtstart = ?, tzid = ?, rrule = ?, catch_up = ?, next_due_at = ?, updated_at = ? WHERE id = ?')
      .run(title, details, dtstart, tzid, rrule ?? null, patch.catchUp ?? schedule.catchUp, next, this.now().toISOString(), id);
    const result = this.requireSchedule(id);
    if (result.nextDueAt !== undefined) this.consumedBefore(result);
    return result;
  }

  setScheduleEnabled(id: string, enabled: boolean): Schedule {
    const schedule = this.requireSchedule(id);
    let next = schedule.nextDueAt ?? null;
    if (enabled && !schedule.enabled) {
      const found = nextOccurrenceAfter(schedule, this.now().getTime());
      next = found === undefined ? null : new Date(found).toISOString();
    }
    this.db.prepare('UPDATE schedules SET enabled = ?, next_due_at = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, next, this.now().toISOString(), id);
    const result = this.requireSchedule(id);
    if (result.nextDueAt !== undefined) this.consumedBefore(result);
    return result;
  }

  deleteSchedule(id: string): void {
    this.requireSchedule(id);
    this.db.prepare('DELETE FROM schedules WHERE id = ?').run(id);
  }

  /** Count before the continuation; a legacy schedule is counted once. */
  consumedBefore(schedule: Schedule): number {
    const timing = JSON.stringify([schedule.dtstart, schedule.tzid, schedule.rrule]);
    const saved = this.db.prepare('SELECT consumed FROM schedule_checkpoints WHERE schedule_id = ? AND timing = ? AND next_due_at = ?').get(schedule.id, timing, schedule.nextDueAt ?? '') as { consumed: number } | undefined;
    if (saved) return saved.consumed;
    let consumed = 0;
    if (schedule.rrule !== undefined && parseStoredRRule(schedule.rrule).count !== undefined) {
      for (const instant of occurrences(parseWall(schedule.dtstart), schedule.tzid, parseStoredRRule(schedule.rrule))) {
        if (instant >= Date.parse(schedule.nextDueAt ?? '')) break;
        consumed++;
      }
    }
    this.checkpoint(schedule, schedule.nextDueAt === undefined ? undefined : Date.parse(schedule.nextDueAt), consumed);
    return consumed;
  }

  checkpoint(schedule: Schedule, next: number | undefined, consumed: number): void {
    this.db.prepare('INSERT OR REPLACE INTO schedule_checkpoints (schedule_id, timing, next_due_at, consumed) VALUES (?, ?, ?, ?)').run(
      schedule.id, JSON.stringify([schedule.dtstart, schedule.tzid, schedule.rrule]), next === undefined ? '' : new Date(next).toISOString(), consumed,
    );
  }

  /** Enabled schedules whose next occurrence is at or before the instant. */
  dueSchedules(untilIso: string): Schedule[] {
    return this.readSchedules(this.db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_due_at <= ? ORDER BY next_due_at').all(untilIso) as unknown as ScheduleRow[]);
  }

  /** The earliest `next_due_at` of an enabled schedule, after the instant when one is given. */
  earliestDue(afterIso = ''): string | undefined {
    const rows = this.db.prepare('SELECT * FROM schedules WHERE enabled = 1 AND next_due_at > ? ORDER BY next_due_at').all(afterIso) as unknown as ScheduleRow[];
    for (const row of rows) {
      const schedule = this.readSchedule(row);
      if (schedule !== undefined) return schedule.nextDueAt;
    }
    return undefined;
  }

  /** Runs the work in one transaction. On a full disk or a read error SQLite ends it itself, and the caller gets that error. */
  private transaction(work: () => void): void {
    this.db.exec('BEGIN');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private readTask(row: TaskRow): Task | undefined {
    const task = toTask(row);
    if (task === undefined) this.damagedTasks.name(row.id);
    return task;
  }

  private readSchedule(row: ScheduleRow): Schedule | undefined {
    const schedule = toSchedule(row);
    if (schedule === undefined) this.damagedSchedules.name(row.id);
    return schedule;
  }

  private readSchedules(rows: readonly ScheduleRow[]): Schedule[] {
    return rows.map((row) => this.readSchedule(row)).filter((schedule) => schedule !== undefined);
  }

  private attachReminder(task: Task): void {
    if (task.dueAt === undefined) return;
    // Older versions stored due times after the year 9999, which no reminder can have.
    if (Date.parse(task.dueAt) > LAST_INSTANT) return;
    const due = Math.floor(Date.parse(task.dueAt) / 60_000) * 60_000;
    this.insertSchedule({
      folderId: task.folderId,
      title: cutAtCharacter(task.title, 140),
      tzid: 'UTC',
      dtstart: formatWall(utcToWall(due, 'UTC')),
      nextDueAt: new Date(due).toISOString(),
      taskId: task.id,
      ...(task.linkNodeId === undefined ? {} : { linkNodeId: task.linkNodeId }),
    });
  }

  private insertSchedule(input: NewReminder & { title: string; tzid: string; nextDueAt: string; taskId: string | undefined }): Schedule {
    const id = this.newId();
    const time = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO schedules (id, kind, folder_id, link_node_id, task_id, title, details, dtstart, tzid, rrule, catch_up, next_due_at, created_at, updated_at)
         VALUES (?, 'reminder', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.folderId,
        input.linkNodeId ?? null,
        input.taskId ?? null,
        input.title,
        input.details === undefined ? null : cleanText(input.details),
        input.dtstart,
        input.tzid,
        input.rrule ?? null,
        input.catchUp ?? 'latest',
        input.nextDueAt,
        time,
        time,
      );
    const result = this.requireSchedule(id);
    if (result.nextDueAt !== undefined) this.consumedBefore(result);
    return result;
  }

  /** Checks the start, zone and rule of a reminder and returns the parsed rule. A rule that stays as it is stored passes. Throws `TaskError` with the reason. */
  private timing(dtstart: string, tzid: string, rrule: string | undefined, stored?: string): RuleSpec | undefined {
    if (!isValidZone(tzid)) throw new TaskError('invalid', `${tzid} is not a time zone`);
    try {
      parseWall(dtstart);
      if (rrule === undefined) return undefined;
      return stored !== undefined && bareRule(rrule) === bareRule(stored) ? parseStoredRRule(rrule) : parseRRule(rrule);
    } catch (error) {
      throw new TaskError('invalid', error instanceof Error ? error.message : String(error));
    }
  }

  private folderTaskIds(folderId: NodeId | null): string[] {
    return (this.db.prepare('SELECT id FROM tasks WHERE folder_id IS ? ORDER BY position, created_at, rowid').all(folderId) as { id: string }[]).map((row) => row.id);
  }

  private writePositions(ids: readonly string[]): void {
    const write = this.db.prepare('UPDATE tasks SET position = ? WHERE id = ?');
    ids.forEach((taskId, position) => write.run(position, taskId));
  }

  private title(text: string, limit: number): string {
    const title = cleanLine(text);
    if (title.length === 0 || title.length > limit) throw new TaskError('invalid', `title must hold 1 to ${limit} characters`);
    return title;
  }

  private instant(value: string | undefined): string | null {
    if (value === undefined) return null;
    if (Number.isNaN(Date.parse(value))) throw new TaskError('invalid', `${value} is not a date`);
    const iso = new Date(value).toISOString();
    // Other years get a sign and six digits, which neither sort with the rest nor make a wall time.
    if (!/^\d{4}-/.test(iso)) throw new TaskError('invalid', `${value} is not a date of the years 0 to 9999`);
    return iso;
  }

  private requireNodes(...ids: (NodeId | null | undefined)[]): void {
    for (const id of ids) if (id !== null && id !== undefined && this.tree.get(id) === undefined) throw new TaskError('invalid', `no node ${id}`);
  }

  private requireTask(id: string): Task {
    const task = this.getTask(id);
    if (!task) throw new TaskError('not_found', `no task ${id}`);
    return task;
  }

  private requireSchedule(id: string): Schedule {
    const schedule = this.getSchedule(id);
    if (!schedule) throw new TaskError('not_found', `no reminder ${id}`);
    return schedule;
  }
}
