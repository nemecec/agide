import { beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { Caller, CommandResult } from '../commands/types';
import { openStore } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { SqliteInboxService } from './SqliteInboxService';
import { SqliteTaskStore } from './SqliteTaskStore';
import { AGENT_SCHEDULE_LIMIT, registerTaskCommands } from './taskCommands';
import type { Schedule, Task } from './types';

/** What an agent may see and change of the tasks and reminders of other folders. Every text of the other folders holds `SECRET`. */

const ui: Caller = { kind: 'ui' };
const MARK = 'SECRET';
const START = Date.parse('2026-11-17T12:00:00Z');
const DTSTART = '2026-12-01T09:00';

let registry: CommandRegistry;
let tree: SqliteTreeService;
let store: SqliteTaskStore;
let above: string;
let mine: string;
let below: string;
let other: string;
let agent: Caller & { kind: 'mcp' };
/** A task and a reminder in the folder above, in the folder next to it and at the top level. */
let foreign: { readonly task: Task; readonly reminder: Schedule }[];

const call = async <T = unknown>(id: string, input: unknown, caller: Caller = agent): Promise<CommandResult<T>> => (await registry.invoke(id, input, caller)) as CommandResult<T>;
const ok = <T>(result: CommandResult<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};
const everything = () => JSON.stringify([store.listTasks(), store.listSchedules()]);
const reminder = (folderId: string, title: string, caller: Caller = agent) => call<Schedule>('reminder_create', { title, dtstart: DTSTART, folderId }, caller);

beforeEach(() => {
  const db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  // Its migration creates the tables that the schedules of a task refer to.
  new SqliteInboxService(db, tree);
  store = new SqliteTaskStore(db, tree, { now: () => new Date(START), defaultZone: 'Europe/Tallinn' });
  registry = new CommandRegistry();
  registerTaskCommands(registry, { tasks: store, tree });
  above = tree.createFolder({ titleSource: 'user', title: `${MARK} above` }).id;
  mine = tree.createFolder({ titleSource: 'user', title: 'Mine', parentId: above }).id;
  below = tree.createFolder({ titleSource: 'user', title: 'Below', parentId: mine }).id;
  other = tree.createFolder({ titleSource: 'user', title: `${MARK} other`, parentId: above }).id;
  agent = { kind: 'mcp', sessionId: 'me', folderId: mine };
  foreign = [above, other, null].map((folderId) => ({
    task: store.createTask({ folderId, title: `${MARK} task`, owner: { kind: 'agent', sessionId: 'me' } }),
    reminder: store.createReminder({ folderId, title: `${MARK} reminder`, dtstart: DTSTART }),
  }));
});

describe('a task or reminder of another folder', () => {
  it('is refused as outside by every command that takes its id, with a text that names no folder but the own one, and stays as it is', async () => {
    const before = everything();
    for (const { task, reminder: schedule } of foreign) {
      const calls: [string, Record<string, unknown>][] = [
        ['task_update', { taskId: task.id, title: 'x' }],
        ['task_delete', { taskId: task.id }],
        ['task_move', { taskId: task.id, folderId: mine }],
        ['reminder_update', { reminderId: schedule.id, title: 'x' }],
        ['reminder_delete', { reminderId: schedule.id }],
        ['reminder_set_enabled', { reminderId: schedule.id, enabled: false }],
      ];
      for (const [id, input] of calls) {
        const named = 'taskId' in input ? `task ${task.id}` : `reminder ${schedule.id}`;
        expect(await call(id, input), `${id} in ${task.folderId}`).toEqual({ ok: false, error: { code: 'out_of_scope', message: `${named} is not in your folder ${mine}` } });
      }
    }
    expect(everything(), 'nothing changed').toBe(before);
  });

  it('is not found under an unknown id', async () => {
    for (const [id, input] of [['task_update', { taskId: 'nope' }], ['task_delete', { taskId: 'nope' }], ['task_move', { taskId: 'nope' }], ['reminder_update', { reminderId: 'nope' }], ['reminder_delete', { reminderId: 'nope' }], ['reminder_set_enabled', { reminderId: 'nope', enabled: true }]] as const) {
      expect(await call(id, input), id).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
  });

  it('is not named as the place of a moved task', async () => {
    const own = ok<Task>(await call('task_create', { title: 'own' }));
    for (const { task } of foreign) {
      expect(await call('task_move', { taskId: own.id, beforeTaskId: task.id }), 'before a task outside').toMatchObject({ ok: false, error: { code: 'out_of_scope', message: `task ${task.id} is not in your folder ${mine}` } });
    }
  });
});

describe('the lists of an agent', () => {
  it('hold the tasks and reminders of its folder and below, without a folder and with its own', async () => {
    ok(await call('task_create', { title: 'own' }));
    ok(await call('task_create', { title: 'deep', folderId: below }));
    ok(await reminder(mine, 'own'));
    ok(await reminder(below, 'deep'));
    for (const input of [{}, { folderId: mine }]) {
      expect(ok<{ tasks: Task[] }>(await call('task_list', input)).tasks.map((task) => task.title).sort(), `task_list ${JSON.stringify(input)}`).toEqual(['deep', 'own']);
      expect(ok<{ reminders: Schedule[] }>(await call('reminder_list', input)).reminders.map((entry) => entry.title).sort(), `reminder_list ${JSON.stringify(input)}`).toEqual(['deep', 'own']);
    }
    expect(ok<{ tasks: Task[] }>(await call('task_list', { folderId: below, states: ['open', 'in_progress', 'blocked', 'done', 'cancelled'] })).tasks.map((task) => task.title), 'a folder below').toEqual(['deep']);
  });

  it('refuse the folder above, a folder next to it, the top level and an unknown folder', async () => {
    for (const id of ['task_list', 'reminder_list']) {
      for (const [folderId, code] of [[above, 'out_of_scope'], [other, 'out_of_scope'], [null, 'out_of_scope'], ['nope', 'not_found']] as const) {
        const result = await call(id, { folderId });
        expect(result, `${id} with ${folderId}`).toMatchObject({ ok: false, error: { code } });
        expect(JSON.stringify(result), 'no text of another folder').not.toContain(MARK);
      }
    }
  });

  it('give the user every folder without a folder, and the top level alone with null', async () => {
    expect(ok<{ tasks: Task[] }>(await call('task_list', {}, ui)).tasks, 'every task').toHaveLength(3);
    expect(ok<{ reminders: Schedule[] }>(await call('reminder_list', {}, ui)).reminders, 'every reminder').toHaveLength(3);
    expect(ok<{ tasks: Task[] }>(await call('task_list', { folderId: null }, ui)).tasks.map((task) => task.folderId), 'the tasks of the top level').toEqual([null]);
    expect(ok<{ reminders: Schedule[] }>(await call('reminder_list', { folderId: null }, ui)).reminders.map((entry) => entry.folderId), 'the reminders of the top level').toEqual([null]);
  });
});

describe('a task or reminder that an agent creates', () => {
  const inputs = { task_create: { title: 'new' }, reminder_create: { title: 'new', dtstart: DTSTART } } as const;

  it('goes into its own folder when it names none', async () => {
    expect(ok<Task>(await call('task_create', inputs.task_create)), 'the task').toMatchObject({ folderId: mine, owner: { kind: 'agent', sessionId: 'me' } });
    expect(ok<Schedule>(await call('reminder_create', inputs.reminder_create)).folderId, 'the reminder').toBe(mine);
  });

  it('is refused in a folder outside, at the top level and in an unknown folder', async () => {
    const before = everything();
    for (const [id, input] of Object.entries(inputs)) {
      for (const [folderId, code] of [[above, 'out_of_scope'], [other, 'out_of_scope'], [null, 'out_of_scope'], ['nope', 'not_found']] as const) {
        expect(await call(id, { ...input, folderId }), `${id} in ${folderId}`).toMatchObject({ ok: false, error: { code } });
      }
    }
    expect(everything(), 'nothing was created').toBe(before);
  });

  it('links to a node of its own folder only', async () => {
    const before = everything();
    for (const [id, input] of Object.entries(inputs)) {
      for (const [linkNodeId, code] of [[above, 'out_of_scope'], [other, 'out_of_scope'], ['nope', 'not_found']] as const) {
        expect(await call(id, { ...input, linkNodeId }), `${id} with a link to ${linkNodeId}`).toMatchObject({ ok: false, error: { code } });
      }
    }
    expect(everything(), 'nothing was created').toBe(before);
    expect(ok<Task>(await call('task_create', { ...inputs.task_create, linkNodeId: below })).linkNodeId, 'a link to a folder below').toBe(below);
    expect(ok<Schedule>(await call('reminder_create', { ...inputs.reminder_create, linkNodeId: below })).linkNodeId, 'and of a reminder').toBe(below);
  });
});

describe('the reminder limit of an agent', () => {
  it('counts the reminders of its whole folder, so a folder below gives no more', async () => {
    for (let index = 0; index < AGENT_SCHEDULE_LIMIT; index += 1) ok(await reminder(index % 2 === 0 ? mine : below, `r${index}`));
    const fresh = tree.createFolder({ titleSource: 'user', title: 'Fresh', parentId: mine }).id;
    for (const folderId of [mine, below, fresh]) expect(await reminder(folderId, 'one more'), `in ${folderId}`).toMatchObject({ ok: false, error: { code: 'failed' } });
    expect(await reminder(fresh, 'of the user', ui), 'the user has no limit').toMatchObject({ ok: true });
  });

  it('does not count the reminders of other folders', async () => {
    for (let index = 0; index < AGENT_SCHEDULE_LIMIT; index += 1) ok(await reminder(other, `${MARK} ${index}`, ui));
    expect(await reminder(mine, 'mine'), 'its own folder is empty').toMatchObject({ ok: true });
  });
});

describe('a task that the user moves out of the folder', () => {
  it('is outside for the agent that created it, with its due reminder', async () => {
    const task = ok<Task>(await call('task_create', { title: 'own', dueAt: new Date(START + 3_600_000).toISOString() }));
    ok(await call('task_move', { taskId: task.id, folderId: other }, ui));
    expect(await call('task_update', { taskId: task.id, state: 'done' }), 'an update').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
    expect(await call('task_delete', { taskId: task.id }), 'a delete of its own task').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
    expect(ok<{ tasks: Task[] }>(await call('task_list', {})).tasks, 'not listed').toEqual([]);
    expect(ok<{ reminders: Schedule[] }>(await call('reminder_list', {})).reminders, 'nor its reminder').toEqual([]);
  });

  it('is outside when its folder moves away', async () => {
    const task = ok<Task>(await call('task_create', { title: 'deep', folderId: below }));
    tree.move(below, { parentId: other });
    expect(await call('task_update', { taskId: task.id, state: 'done' }), 'an update').toMatchObject({ ok: false, error: { code: 'out_of_scope' } });
    expect(ok<{ tasks: Task[] }>(await call('task_list', {})).tasks, 'not listed').toEqual([]);
  });
});
