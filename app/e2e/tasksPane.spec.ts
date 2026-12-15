import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { Schedule, Task } from '../src/core/inbox/types';
import type { RendererApi } from '../src/shared/ipc';
import { connectAsSession as connectWithLaunch, recordedLaunches, toolJson } from './sessionMcp';
import { removeTrees } from '../src/core/fixtures/tempTrees';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'inbox', 'fixtures', 'fake-claude-hooks.mjs');
const HOUR = 3_600_000;

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let client: Client | undefined;
let page: Page;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-tasks-pane-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-tasks-pane-cwd-'));
  app = await electron.launch({
    args: [MAIN],
    env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_CLAUDE_BIN: FAKE, AGIDE_SESSION_CWD: workdir, FAKE_CLAUDE_RECORD: join(userData, 'launches.jsonl') },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
});

test.afterEach(async () => {
  try {
    await client?.close();
    client = undefined;
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(userData, workdir);
  }
});

/** Runs a command as the user, through the same IPC the renderer uses. */
async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value as T;
}

async function startSession(title = 'Project'): Promise<{ folderId: string; sessionId: string }> {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title });
  const session = await invoke<{ sessionId: string }>('session_create', { folderId: folder.id });
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId: session.sessionId })).status, { message: 'session idle' }).toBe('idle');
  return { folderId: folder.id, sessionId: session.sessionId };
}

async function openTasksPane(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/tasks';
  });
  await page.reload();
  await expect(page.getByTestId('tasks-pane'), 'the tasks pane is shown').toBeVisible();
}

const rows = () => page.getByTestId('task-row');
const titles = () => page.getByTestId('task-title');
const tasksOf = async (): Promise<Task[]> => (await invoke<{ tasks: Task[] }>('task_list', { states: ['open', 'in_progress', 'blocked', 'done', 'cancelled'] })).tasks;
const remindersOf = async (): Promise<Schedule[]> => (await invoke<{ reminders: Schedule[] }>('reminder_list', {})).reminders;
const row = (title: string) => rows().filter({ hasText: title });

async function choose(testId: string, label: string): Promise<void> {
  await page.getByTestId(testId).click();
  await page.getByRole('option', { name: label, exact: true }).click();
}

async function newTask(title: string, due?: string): Promise<void> {
  await page.getByTestId('task-new').click();
  await page.getByTestId('task-title-input').fill(title);
  if (due !== undefined) await page.getByTestId('task-due-input').fill(due);
  await page.getByTestId('task-save').click();
  await expect(page.getByTestId('task-dialog'), 'the dialog closes after the save').toBeHidden();
}

test('creates tasks from the dialog, shows the due chip and the empty state, marks one done and finds it under Done', async () => {
  await openTasksPane();
  await expect(page.getByTestId('tasks-empty'), 'an empty list says so').toContainText('No open tasks');

  await newTask('Write the migration', '2999-01-07T09:00');
  await newTask('Review the pull request');
  await expect(titles(), 'tasks show in creation order').toHaveText(['Write the migration', 'Review the pull request']);
  const chip = row('Write the migration').getByTestId('task-due');
  await expect(chip, 'a future due time is a due chip').toHaveText(/^Due Jan 7, 2999, 09:00$/);
  await expect(chip, 'and not overdue').toHaveAttribute('data-overdue', 'false');
  await expect(row('Review the pull request').getByTestId('task-due'), 'no due time, no chip').toHaveCount(0);
  const stored = (await tasksOf()).find((task) => task.title === 'Write the migration');
  expect(stored?.dueAt, 'the due time was stored as an instant').toBeDefined();
  expect((await remindersOf()).some((reminder) => reminder.taskId === stored?.id), 'the due time gave the task a reminder').toBe(true);

  await row('Write the migration').getByTestId('task-done').click();
  await expect(titles(), 'a done task leaves the open list').toHaveText(['Review the pull request']);
  await page.getByTestId('tasks-filter-done').click();
  await expect(titles(), 'it shows under Done').toHaveText(['Write the migration']);
  await expect(page.getByTestId('tasks-section-done'), 'the Done group names its count').toContainText('Done (1)');
  expect((await remindersOf()).length, 'finishing the task removed its reminder').toBe(0);
  await row('Write the migration').getByTestId('task-done').click();
  await page.getByTestId('tasks-filter-open').click();
  await expect(titles(), 'unchecking brings it back').toHaveText(['Write the migration', 'Review the pull request']);
});

test('shows a due time that has passed as overdue', async () => {
  await invoke('task_create', { title: 'Late', dueAt: new Date(Date.now() - 2 * HOUR).toISOString() });
  await openTasksPane();
  const chip = row('Late').getByTestId('task-due');
  await expect(chip, 'a past due time is overdue').toHaveText(/^Overdue /);
  await expect(chip, 'and marked so').toHaveAttribute('data-overdue', 'true');
});

test('reorders tasks with the buttons and the keyboard, and keeps the order after a reload', async () => {
  for (const title of ['First', 'Second', 'Third']) await invoke('task_create', { title });
  await openTasksPane();
  await expect(row('First').getByTestId('task-up'), 'the first task cannot go up').toBeDisabled();
  await expect(row('Third').getByTestId('task-down'), 'the last task cannot go down').toBeDisabled();

  await row('Third').getByTestId('task-up').click();
  await expect(titles(), 'Third moved above Second').toHaveText(['First', 'Third', 'Second']);

  await row('First').focus();
  await page.keyboard.press('Alt+ArrowDown');
  await expect(titles(), 'Alt+Down moved First below Third').toHaveText(['Third', 'First', 'Second']);
  await expect(row('First'), 'focus stays on the moved task').toBeFocused();
  await page.keyboard.press('Alt+ArrowUp');
  await expect(titles(), 'Alt+Up moved it back').toHaveText(['First', 'Third', 'Second']);
  await page.keyboard.press('ArrowDown');
  await expect(row('Third'), 'Down moves focus to the next row').toBeFocused();

  expect((await tasksOf()).map((task) => task.title), 'the store holds the same order').toEqual(['First', 'Third', 'Second']);
  expect((await tasksOf()).map((task) => task.position), 'positions are dense').toEqual([0, 1, 2]);
  await page.reload();
  await expect(titles(), 'the order survives a reload').toHaveText(['First', 'Third', 'Second']);
});

test('edits a task from the dialog and keeps the reminder of an unchanged due time', async () => {
  const created = await invoke<Task>('task_create', { title: 'Plan', dueAt: new Date(Date.now() + 3 * HOUR + 30_000).toISOString() });
  const reminderBefore = (await remindersOf()).find((reminder) => reminder.taskId === created.id);
  await openTasksPane();
  await row('Plan').getByTestId('task-edit').click();
  await page.getByTestId('task-title-input').fill('Plan the week');
  await page.getByTestId('task-notes-input').fill('Two pages');
  await page.getByTestId('task-save').click();
  await expect(page.getByTestId('task-dialog'), 'saved').toBeHidden();
  await expect(titles(), 'the new title shows').toHaveText(['Plan the week']);
  const after = (await remindersOf()).find((reminder) => reminder.taskId === created.id);
  expect(after?.id, 'the reminder of the unchanged due time is the same one').toBe(reminderBefore?.id);
  expect(after?.nextDueAt, 'and fires at the same time').toBe(reminderBefore?.nextDueAt);
  expect((await tasksOf())[0]?.notes, 'notes saved').toBe('Two pages');
});

test('asks before it deletes a task and removes its due reminder with it', async () => {
  await invoke('task_create', { title: 'Doomed', dueAt: new Date(Date.now() + 5 * HOUR).toISOString() });
  await invoke('task_create', { title: 'Safe' });
  await openTasksPane();
  await row('Doomed').getByTestId('task-delete').click();
  await expect(page.getByTestId('confirm-delete-title'), 'the question names the task').toHaveText('Doomed');
  await page.getByTestId('confirm-cancel').click();
  await expect(titles(), 'cancel deletes nothing').toHaveText(['Doomed', 'Safe']);
  await expect(row('Doomed').getByTestId('task-delete'), 'focus returns to the button that opened the question').toBeFocused();

  await row('Doomed').focus();
  await page.keyboard.press('Delete');
  await page.getByTestId('confirm-delete-yes').click();
  await expect(titles(), 'the task is gone').toHaveText(['Safe']);
  expect(await remindersOf(), 'its due reminder is gone').toEqual([]);
});

test('creates a reminder from a preset and shows a custom rule error as text', async () => {
  await openTasksPane();
  await page.getByTestId('reminder-new').click();
  await page.getByTestId('reminder-title-input').fill('Weekly review');
  await page.getByTestId('reminder-start-input').fill('2999-01-07T09:00');
  await choose('reminder-zone-input', 'UTC');
  await choose('reminder-repeat-input', 'Every weekday');
  await expect(page.getByTestId('reminder-preview'), 'the preview shows the next two times').toHaveText('Next: Mon, Jan 7, 09:00, then Tue, Jan 8, 09:00');

  await choose('reminder-repeat-input', 'Custom rule');
  await page.getByTestId('reminder-rule-input').fill('FREQ=HOURLY');
  await expect(page.getByTestId('reminder-dialog'), 'the parser message shows as text').toContainText('FREQ must be DAILY, WEEKLY, MONTHLY or YEARLY');
  await expect(page.getByTestId('reminder-rule-input'), 'the field is marked invalid').toHaveAttribute('aria-invalid', 'true');
  await page.getByTestId('reminder-save').click();
  await expect(page.getByTestId('reminder-dialog'), 'a bad rule does not save').toBeVisible();
  expect(await remindersOf(), 'nothing was created').toEqual([]);

  await page.getByTestId('reminder-rule-input').fill('FREQ=WEEKLY;BYDAY=MO,WE');
  await expect(page.getByTestId('reminder-preview'), 'a good rule shows its preview').toHaveText('Next: Mon, Jan 7, 09:00, then Wed, Jan 9, 09:00');
  await page.getByTestId('reminder-save').click();
  await expect(page.getByTestId('reminder-dialog'), 'saved').toBeHidden();
  const reminder = page.getByTestId('reminder-row').filter({ hasText: 'Weekly review' });
  await expect(reminder.getByTestId('reminder-repeat'), 'the custom rule shows as stored').toHaveText('FREQ=WEEKLY;BYDAY=MO,WE');
  await expect(reminder.getByTestId('reminder-next'), 'the next due time shows in the reminder zone').toHaveText('Mon, Jan 7, 09:00');
  const [stored] = await remindersOf();
  expect({ tzid: stored?.tzid, rrule: stored?.rrule, nextDueAt: stored?.nextDueAt }, 'stored values').toEqual({ tzid: 'UTC', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE', nextDueAt: '2999-01-07T09:00:00.000Z' });
});

test('edits, disables, enables and deletes a reminder', async () => {
  const created = await invoke<Schedule>('reminder_create', { title: 'Standup', dtstart: '2999-01-07T09:00', tzid: 'UTC', rrule: 'FREQ=DAILY' });
  await openTasksPane();
  const reminder = page.getByTestId('reminder-row').filter({ hasText: 'Standup' });
  await expect(reminder.getByTestId('reminder-repeat'), 'a daily reminder shows its preset').toHaveText('Every day');

  await reminder.getByTestId('reminder-enabled').click();
  await expect(reminder.getByTestId('reminder-next'), 'a disabled reminder has no next time').toHaveText('None');
  expect((await remindersOf())[0]?.enabled, 'stored as disabled').toBe(false);
  await reminder.getByTestId('reminder-enabled').click();
  await expect(reminder.getByTestId('reminder-next'), 'enabled again').toHaveText('Mon, Jan 7, 09:00');

  await reminder.getByTestId('reminder-edit').click();
  await page.getByTestId('reminder-title-input').fill('Daily sync');
  await choose('reminder-repeat-input', 'Every week on the start day');
  await page.getByTestId('reminder-save').click();
  await expect(page.getByTestId('reminder-dialog'), 'saved').toBeHidden();
  const renamed = page.getByTestId('reminder-row').filter({ hasText: 'Daily sync' });
  await expect(renamed.getByTestId('reminder-repeat'), 'the new preset shows').toHaveText('Every week on the start day');
  expect((await remindersOf())[0]?.id, 'the same reminder was updated').toBe(created.id);

  await renamed.getByTestId('reminder-delete-row').click();
  await page.getByTestId('confirm-delete-yes').click();
  await expect(page.getByTestId('reminders-empty'), 'the list is empty again').toBeVisible();
});

test('shows task text that an agent wrote as text, marks the agent, and lets an agent delete only its own tasks', async () => {
  const { sessionId } = await startSession('Billing');
  await invoke('task_create', { title: 'Mine, made by the user', folderId: (await invoke<{ nodes: { id: string; title: string }[] }>('ui_list_tree')).nodes.find((node) => node.title === 'Billing')?.id });
  client = await connectWithLaunch(recordedLaunches(join(userData, 'launches.jsonl'))[0]!);
  const hostile = '<img src=x onerror="window.__ran=1"> <b>bold</b> \u001b[31mred\u001b[0m ‮reversed';
  const made = toolJson<Task>(await client.callTool({ name: 'task_create', arguments: { title: hostile, notes: '<script>window.__ran=1</script>' } }));
  expect(made.owner, 'the task belongs to the session').toEqual({ kind: 'agent', sessionId });
  await openTasksPane();

  const agentRow = rows().filter({ has: page.getByTestId('task-owner') });
  await expect(agentRow, 'one task carries the agent mark').toHaveCount(1);
  await expect(agentRow.getByTestId('task-title'), 'the markup shows as characters; control and bidirectional characters are gone').toHaveText('<img src=x onerror="window.__ran=1"> <b>bold</b> red reversed');
  expect(await page.locator('.tasks-pane img, .tasks-pane b, .tasks-pane script').count(), 'no element was made from the text').toBe(0);
  expect(await page.evaluate(() => (globalThis as unknown as { __ran?: number }).__ran), 'nothing ran').toBeUndefined();
  await agentRow.getByTestId('task-edit').click();
  await expect(page.getByTestId('task-notes-input'), 'notes show as text in the field').toHaveValue('<script>window.__ran=1</script>');
  await page.getByTestId('task-cancel').click();

  const users = (await tasksOf()).find((task) => task.title === 'Mine, made by the user');
  const refused = await client.callTool({ name: 'task_delete', arguments: { taskId: users?.id } });
  expect(refused.isError, 'an agent cannot delete the task of the user').toBe(true);
  expect(await tasksOf().then((all) => all.length), 'both tasks are still there').toBe(2);
  const deleted = await client.callTool({ name: 'task_delete', arguments: { taskId: made.id } });
  expect(deleted.isError, 'an agent deletes its own task').toBeFalsy();
  expect(await tasksOf().then((all) => all.map((task) => task.title)), 'only the task of the user is left').toEqual(['Mine, made by the user']);
});

test('opens the tasks of one folder from the folder menu of the tree', async () => {
  const billing = await invoke<{ id: string }>('ui_create_folder', { title: 'Billing' });
  const ops = await invoke<{ id: string }>('ui_create_folder', { title: 'Ops' });
  await invoke('task_create', { title: 'Send the invoices', folderId: billing.id });
  await invoke('task_create', { title: 'Rotate the keys', folderId: ops.id });
  await expect(page.getByTestId('tasks-pane'), 'no tasks pane at first').toHaveCount(0);

  await page.getByRole('treeitem', { name: 'Billing', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open tasks for this folder', exact: true }).click();
  const pane = page.getByTestId('tasks-pane');
  await expect(pane, 'the menu shows a tasks pane').toBeVisible();
  await expect(pane.getByTestId('task-title'), 'the pane lists the tasks of the folder only').toHaveText(['Send the invoices']);
});

test('shows a task that an agent creates while the pane is open without a reload', async () => {
  // Needs the integration of `tasks.changed`: the inbox module passes the event bus to registerTaskCommands.
  await startSession('Billing');
  await openTasksPane();
  await expect(page.getByTestId('tasks-empty'), 'nothing yet').toBeVisible();
  client = await connectWithLaunch(recordedLaunches(join(userData, 'launches.jsonl'))[0]!);
  await client.callTool({ name: 'task_create', arguments: { title: 'Made while you watched' } });
  await expect(titles(), 'the pane reads again on tasks.changed').toHaveText(['Made while you watched']);
});
