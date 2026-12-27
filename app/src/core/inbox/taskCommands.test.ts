import { beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import { inputJsonSchema } from '../commands/jsonSchema';
import type { Caller, CommandResult } from '../commands/types';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';
import { SqliteTaskStore } from './SqliteTaskStore';
import { AGENT_SCHEDULE_LIMIT, registerTaskCommands } from './taskCommands';
import type { Schedule, Task } from './types';
import type { TaskListEvent } from './taskService';

const ui: Caller = { kind: 'ui' };
const START = Date.parse('2026-11-17T12:00:00Z');

let registry: CommandRegistry;
let db: ReturnType<typeof openStore>;
let tree: SqliteTreeService;
let store: SqliteTaskStore;
let events: TaskListEvent[];
let scheduleChanges: number;
let folderA: string;
let folderA1: string;
let folderB: string;
let agent: Caller;
let neighbour: Caller;
let stranger: Caller;

const call = async <T = unknown>(id: string, input: unknown, caller: Caller): Promise<CommandResult<T>> => (await registry.invoke(id, input, caller)) as CommandResult<T>;
const ok = <T>(result: CommandResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
const errorOf = (result: CommandResult): string => (result.ok ? 'ok' : result.error.code);

beforeEach(() => {
  db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  // Its migration creates the tables that the schedules of a task refer to.
  new SqliteInboxService(db, tree);
  store = new SqliteTaskStore(db, tree, { now: () => new Date(START), defaultZone: 'Europe/Tallinn' });
  events = [];
  scheduleChanges = 0;
  registry = new CommandRegistry();
  registerTaskCommands(registry, { tasks: store, tree, events: { emit: (event) => events.push(event) }, onScheduleChanged: () => scheduleChanges++ });
  folderA = tree.createFolder({ titleSource: 'user', title: 'A' }).id;
  folderA1 = tree.createFolder({ titleSource: 'user', title: 'A1', parentId: folderA }).id;
  folderB = tree.createFolder({ titleSource: 'user', title: 'B' }).id;
  agent = { kind: 'mcp', sessionId: 'sa', folderId: folderA };
  neighbour = { kind: 'mcp', sessionId: 'sa2', folderId: folderA };
  stranger = { kind: 'mcp', sessionId: 'sb', folderId: folderB };
});

describe('task_delete', () => {
  it('lets an agent delete its own task and the due reminder of it', async () => {
    const task = ok<Task>(await call('task_create', { title: 'Mine', dueAt: new Date(START + 3_600_000).toISOString() }, agent));
    expect(store.listSchedules(), 'the due reminder exists').toHaveLength(1);
    expect(ok(await call('task_delete', { taskId: task.id }, agent)), 'deleted').toEqual({ deleted: true });
    expect(store.getTask(task.id), 'the task is gone').toBeUndefined();
    expect(store.listSchedules(), 'its reminder is gone').toEqual([]);
  });

  it('refuses an agent that deletes the task of the user or of another session, in its folder or out of it', async () => {
    const users = ok<Task>(await call('task_create', { title: 'Users', folderId: folderA }, ui));
    const others = ok<Task>(await call('task_create', { title: 'Others' }, neighbour));
    const foreign = ok<Task>(await call('task_create', { title: 'Foreign' }, stranger));
    expect(errorOf(await call('task_delete', { taskId: users.id }, agent)), "the user's task").toBe('refused');
    expect(errorOf(await call('task_delete', { taskId: others.id }, agent)), "another session's task in the same folder").toBe('refused');
    expect(errorOf(await call('task_delete', { taskId: foreign.id }, agent)), 'a task outside the folder').toBe('out_of_scope');
    expect(errorOf(await call('task_delete', { taskId: 'nope' }, agent)), 'an unknown task').toBe('not_found');
    expect([users.id, others.id, foreign.id].map((id) => store.getTask(id)?.title), 'every task is still there').toEqual(['Users', 'Others', 'Foreign']);
  });

  it('lets an agent delete its own task after it moved the task into a subfolder', async () => {
    const mine = ok<Task>(await call('task_create', { title: 'Mine' }, agent));
    ok(await call('task_move', { taskId: mine.id, folderId: folderA1 }, agent));
    expect(errorOf(await call('task_delete', { taskId: mine.id }, agent)), 'inside the subtree, still owned').toBe('ok');
  });

  it('lets the user delete any task', async () => {
    const task = ok<Task>(await call('task_create', { title: 'Agent task' }, agent));
    expect(errorOf(await call('task_delete', { taskId: task.id }, ui)), 'the user deletes').toBe('ok');
    expect(errorOf(await call('task_delete', { taskId: task.id }, ui)), 'a second delete').toBe('not_found');
  });
});

describe('task_move', () => {
  const titles = (folderId: string | null): string[] => store.listTasks({ folderId }).map((task) => task.title);

  it('reorders within a folder and moves between folders of the scope for an agent', async () => {
    const a = ok<Task>(await call('task_create', { title: 'a' }, agent));
    const b = ok<Task>(await call('task_create', { title: 'b' }, agent));
    ok(await call('task_move', { taskId: b.id, beforeTaskId: a.id }, agent));
    expect(titles(folderA), 'b before a').toEqual(['b', 'a']);
    const moved = ok<Task>(await call('task_move', { taskId: a.id, folderId: folderA1 }, agent));
    expect(moved.folderId, 'a moved into the subfolder').toBe(folderA1);
    expect(store.getTask(b.id), 'b stays in A at the first place').toMatchObject({ folderId: folderA, position: 0 });
    expect(titles(folderA1), 'A1 holds a').toEqual(['a']);
  });

  it('may move the task of the user inside the scope', async () => {
    const users = ok<Task>(await call('task_create', { title: 'Users', folderId: folderA }, ui));
    const second = ok<Task>(await call('task_create', { title: 'Second', folderId: folderA }, ui));
    ok(await call('task_move', { taskId: second.id, beforeTaskId: users.id }, agent));
    expect(titles(folderA), 'the agent reordered the list').toEqual(['Second', 'Users']);
  });

  it('refuses an agent that moves a task out of its folder, into the top level, or from another folder', async () => {
    const mine = ok<Task>(await call('task_create', { title: 'Mine' }, agent));
    const foreign = ok<Task>(await call('task_create', { title: 'Foreign' }, stranger));
    expect(errorOf(await call('task_move', { taskId: mine.id, folderId: folderB }, agent)), 'target folder outside the scope').toBe('out_of_scope');
    expect(errorOf(await call('task_move', { taskId: mine.id, folderId: null }, agent)), 'the top level').toBe('out_of_scope');
    expect(errorOf(await call('task_move', { taskId: foreign.id }, agent)), 'a task outside the scope').toBe('out_of_scope');
    expect(errorOf(await call('task_move', { taskId: foreign.id, folderId: folderA }, agent)), 'pulling a foreign task in').toBe('out_of_scope');
    expect(errorOf(await call('task_move', { taskId: mine.id, beforeTaskId: foreign.id }, agent)), 'naming a foreign task as the place').toBe('out_of_scope');
    expect(store.getTask(mine.id)?.folderId, 'the task stayed').toBe(folderA);
    expect(store.getTask(foreign.id)?.folderId, 'the foreign task stayed').toBe(folderB);
  });

  it('keeps the task in its own folder when no folder is given, also for an agent whose folder is an ancestor', async () => {
    const deep = ok<Task>(await call('task_create', { title: 'Deep', folderId: folderA1 }, ui));
    ok(await call('task_move', { taskId: deep.id }, agent));
    expect(store.getTask(deep.id)?.folderId, 'not pulled into the folder of the agent').toBe(folderA1);
  });

  it('lets the user move to the top level and answers store errors as commands errors', async () => {
    const task = ok<Task>(await call('task_create', { title: 'T', folderId: folderA }, ui));
    expect(ok<Task>(await call('task_move', { taskId: task.id, folderId: null }, ui)).folderId, 'top level').toBeNull();
    expect(errorOf(await call('task_move', { taskId: task.id, beforeTaskId: 'nope' }, ui)), 'unknown place').toBe('not_found');
    expect(errorOf(await call('task_move', { taskId: task.id, folderId: 'nope' }, ui)), 'unknown folder').toBe('invalid_input');
  });
});

describe('reminder_update and reminder_set_enabled', () => {
  const reminder = async (caller: Caller = ui, folderId: string = folderA) =>
    ok<Schedule>(await call('reminder_create', { title: 'Standup', dtstart: '2026-11-18T09:00', rrule: 'FREQ=DAILY', folderId }, caller));

  it('changes a reminder, computes next_due_at again and asks the scheduler to look again', async () => {
    const created = await reminder();
    const before = scheduleChanges;
    const updated = ok<Schedule>(await call('reminder_update', { reminderId: created.id, dtstart: '2026-11-19T10:00', tzid: 'UTC', rrule: null }, ui));
    expect(updated.nextDueAt, 'one-off at 10:00 UTC').toBe('2026-11-19T10:00:00.000Z');
    expect(scheduleChanges, 'the scheduler is told').toBe(before + 1);
  });

  it('answers a bad rule with invalid_input and the text of the rule error', async () => {
    const created = await reminder();
    const result = await call('reminder_update', { reminderId: created.id, rrule: 'FREQ=DAILY;BYHOUR=25' }, ui);
    expect(errorOf(result), 'invalid input').toBe('invalid_input');
    expect(result.ok ? '' : result.error.message, 'the message names the field').toContain('BYHOUR');
    expect(errorOf(await call('reminder_update', { reminderId: 'nope', title: 'x' }, ui)), 'unknown reminder').toBe('not_found');
  });

  it('keeps an agent to the folder of the reminder', async () => {
    const own = await reminder(agent);
    const foreign = await reminder(stranger, folderB);
    expect(errorOf(await call('reminder_update', { reminderId: own.id, title: 'Renamed' }, agent)), 'own folder').toBe('ok');
    expect(errorOf(await call('reminder_update', { reminderId: foreign.id, title: 'Renamed' }, agent)), 'another folder').toBe('out_of_scope');
    expect(errorOf(await call('reminder_set_enabled', { reminderId: foreign.id, enabled: false }, agent)), 'disable in another folder').toBe('out_of_scope');
    expect(store.getSchedule(foreign.id), 'the foreign reminder is unchanged').toMatchObject({ title: 'Standup', enabled: true });
  });

  it('disables and enables a reminder', async () => {
    const created = await reminder();
    const off = ok<Schedule>(await call('reminder_set_enabled', { reminderId: created.id, enabled: false }, ui));
    expect(off.enabled, 'disabled').toBe(false);
    const on = ok<Schedule>(await call('reminder_set_enabled', { reminderId: created.id, enabled: true }, ui));
    expect(on.enabled, 'enabled').toBe(true);
    expect(errorOf(await call('reminder_set_enabled', { reminderId: 'nope', enabled: true }, ui)), 'unknown').toBe('not_found');
  });

  it('refuses a task due reminder and says why', async () => {
    const task = ok<Task>(await call('task_create', { title: 'T', folderId: folderA, dueAt: new Date(START + 3_600_000).toISOString() }, ui));
    const owned = store.listSchedules().find((schedule) => schedule.taskId === task.id)!;
    const result = await call('reminder_update', { reminderId: owned.id, title: 'x' }, ui);
    expect(errorOf(result), 'invalid input').toBe('invalid_input');
    expect(result.ok ? '' : result.error.message, 'the message points at the task').toContain('task');
  });

  it('keeps the due reminder of a task: neither the user nor an agent switches it off or deletes it', async () => {
    const task = ok<Task>(await call('task_create', { title: 'T', folderId: folderA, dueAt: new Date(START + 3_600_000).toISOString() }, ui));
    const owned = store.listSchedules().find((schedule) => schedule.taskId === task.id)!;
    for (const [who, caller] of [['the user', ui], ['an agent', agent]] as const) {
      const off = await call('reminder_set_enabled', { reminderId: owned.id, enabled: false }, caller);
      expect(errorOf(off), `${who} switches the due reminder off`).toBe('invalid_input');
      expect(off.ok ? '' : off.error.message, `the message for ${who} points at the task`).toContain('task');
      expect(errorOf(await call('reminder_delete', { reminderId: owned.id }, caller)), `${who} deletes the due reminder`).toBe('invalid_input');
    }
    await call('task_update', { taskId: task.id, title: 'T2' }, ui);
    expect(store.getSchedule(owned.id)?.enabled, 'the due reminder is still on').toBe(true);
    expect(store.dueSchedules('2999-01-01T00:00:00.000Z').map((schedule) => schedule.id), 'and it is still due').toEqual([owned.id]);
  });

  it('refuses to switch off, enable or delete a schedule that is not a reminder, for the user and for an agent', async () => {
    const now = new Date(START).toISOString();
    db.prepare(
      `INSERT INTO schedules (id, kind, folder_id, title, dtstart, tzid, prompt, next_due_at, created_at, updated_at)
       VALUES ('run1', 'agent_run', ?, 'Nightly run', '2026-11-18T09:00', 'UTC', 'do it', ?, ?, ?)`,
    ).run(folderA, now, now, now);
    for (const [who, caller] of [['the user', ui], ['an agent', agent]] as const) {
      expect(errorOf(await call('reminder_set_enabled', { reminderId: 'run1', enabled: false }, caller)), `${who} switches the run schedule off`).toBe('invalid_input');
      expect(errorOf(await call('reminder_set_enabled', { reminderId: 'run1', enabled: true }, caller)), `${who} enables the run schedule`).toBe('invalid_input');
      expect(errorOf(await call('reminder_delete', { reminderId: 'run1' }, caller)), `${who} deletes the run schedule`).toBe('invalid_input');
    }
    expect(store.getSchedule('run1'), 'the run schedule is still there and on').toMatchObject({ kind: 'agent_run', enabled: true });
  });

  it('still caps the reminders of an agent per folder when it creates one', async () => {
    for (let i = 0; i < AGENT_SCHEDULE_LIMIT; i++) ok(await call('reminder_create', { title: `r${i}`, dtstart: '2026-12-01T09:00' }, agent));
    expect(errorOf(await call('reminder_create', { title: 'one more', dtstart: '2026-12-01T09:00' }, agent)), 'the limit holds').toBe('failed');
  });
});

describe('tasks.changed', () => {
  it('names the folder of each change: create, update, delete, move between folders and reminders', async () => {
    const task = ok<Task>(await call('task_create', { title: 'T', folderId: folderA }, ui));
    expect(events.at(-1), 'create').toEqual({ type: 'tasks.changed', folderId: folderA });
    await call('task_update', { taskId: task.id, state: 'done' }, ui);
    expect(events.at(-1), 'update').toEqual({ type: 'tasks.changed', folderId: folderA });
    events.length = 0;
    await call('task_move', { taskId: task.id, folderId: folderB }, ui);
    expect(events.map((event) => event.folderId).sort(), 'move announces both folders').toEqual([folderA, folderB].sort());
    events.length = 0;
    await call('task_delete', { taskId: task.id }, ui);
    expect(events, 'delete names the folder the task was in').toEqual([{ type: 'tasks.changed', folderId: folderB }]);
    events.length = 0;
    const created = ok<Schedule>(await call('reminder_create', { title: 'R', dtstart: '2026-12-01T09:00', folderId: folderA }, ui));
    await call('reminder_update', { reminderId: created.id, title: 'R2' }, ui);
    await call('reminder_set_enabled', { reminderId: created.id, enabled: false }, ui);
    await call('reminder_delete', { reminderId: created.id }, ui);
    expect(events.map((event) => event.folderId), 'every reminder change names its folder').toEqual([folderA, folderA, folderA, folderA]);
  });

  it('is silent when a change fails', async () => {
    await call('task_delete', { taskId: 'nope' }, ui);
    await call('task_move', { taskId: 'nope' }, ui);
    expect(events, 'no event for a refused change').toEqual([]);
  });
});

describe('tool schemas', () => {
  it('lists the new commands as tools, with the move folder described as optional', () => {
    const tools = new Map(registry.list({ mcp: true }).map((command) => [command.id, inputJsonSchema(command)]));
    for (const id of ['task_delete', 'task_move', 'reminder_update', 'reminder_set_enabled']) expect(tools.has(id), `${id} is a tool`).toBe(true);
    const move = tools.get('task_move') as { properties: Record<string, { description?: string }> };
    expect(move.properties['folderId']?.description, 'the move says what an omitted folder means').toContain('stays');
  });
});

it('refuses task moves into a sealed subtree and preserves tasks and reminders', async () => {
  const task = ok<Task>(await call('task_create', { title: 'Mine', dueAt: new Date(START + 3_600_000).toISOString() }, agent));
  const nested = tree.createFolder({ title: 'Nested', titleSource: 'app', parentId: folderB });
  const leaf = tree.createLeaf({ title: 'Leaf', titleSource: 'app', parentId: nested.id, surfaceType: 'note', surfaceId: 'note' });
  tree.seal(folderB, 'assistant');
  const snapshot = () => ({ task: store.getTask(task.id), tasks: store.listTasks({}), reminders: store.listSchedules() });
  const before = snapshot();
  for (const folderId of [folderB, nested.id, leaf.id]) {
    for (const caller of [ui, agent]) {
      expect(errorOf(await call('task_move', { taskId: task.id, folderId }, caller))).toBe(caller.kind === 'ui' ? 'refused' : 'out_of_scope');
      expect(snapshot()).toEqual(before);
    }
  }
  expect(errorOf(await call('task_move', { taskId: task.id, folderId: folderB }, agent))).toBe('out_of_scope');
});

it('allows a task move within and out of a sealed folder', async () => {
  const task = ok<Task>(await call('task_create', { title: 'Inside', folderId: folderB }, ui));
  const nested = tree.createFolder({ title: 'Nested', titleSource: 'app', parentId: folderB });
  tree.seal(folderB, 'assistant');
  expect((await call('task_move', { taskId: task.id, folderId: nested.id }, ui)).ok).toBe(true);
  expect((await call('task_move', { taskId: task.id, folderId: folderA }, ui)).ok).toBe(true);
});

it('classifies the expected task notes as text in the schema field table', async () => {
  const { FIELD_CLASSES } = await import('../../main/modules/foreignFieldClasses');
  const { unclassified } = await import('../../main/modules/foreignFieldSchema');
  expect(unclassified(inputJsonSchema(registry.get('task_update')!), FIELD_CLASSES['task_update']!)).toEqual([]);
  expect(FIELD_CLASSES['task_update']?.['expectedNotes']).toBe('text');
});
