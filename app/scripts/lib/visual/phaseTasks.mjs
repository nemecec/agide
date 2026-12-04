// The tasks phase of `pnpm visual-check` (0043 section 4.9): the tasks pane empty, with tasks of several folders in their groups (due
// chips before and after the time, the agent mark, the folder under a task), the Done filter, the task dialog, the delete question, the
// reminder list, the reminder dialog with a preset and its preview, with a custom rule error shown as text, and at a narrow width, and
// a task whose text holds markup and escape sequences. Owner: 0043 w-tasks-ui.
import { callTool, connectAsSession } from './mcp.mjs';
import { closeApp, createFolder, DEFAULT_SIZE, invoke, NARROW_SIZE, resize, shoot, sleep, startApp, startSession, value, writeLayout } from './harness.mjs';

const HOUR = 3_600_000;
const FAR_START = '2999-01-07T09:00';

export async function phaseTasks(context) {
  const instance = await startApp(context, { name: 'tasks' });
  const { page } = instance;
  const id = (testId) => page.getByTestId(testId);
  const row = (title) => page.getByTestId('task-row').filter({ hasText: title });
  const choose = async (testId, label) => {
    await id(testId).click();
    await page.getByRole('option', { name: label, exact: true }).click();
  };
  try {
    writeLayout(instance, 'tasks', { panes: { tasks: 'agide/tasks' }, tabs: ['tasks', 'main', 'inbox'], active: 'tasks' });
    await sleep(500);
    await invoke(instance, 'layout_switch', { layoutId: 'tasks' });
    await id('tasks-pane').waitFor({ timeout: 15_000 });
    await shoot(context, instance, '15-tasks-empty');

    const billing = await createFolder(instance, 'Billing');
    const portal = await createFolder(instance, 'Portal');
    const sessionId = await startSession(instance, billing, 'Invoice job');
    const task = (input) => value(instance, 'task_create', input);
    await task({ title: 'Write the migration for the invoice table', folderId: billing, dueAt: new Date(Date.now() + 26 * HOUR).toISOString(), notes: 'Two pages, with the rollback.' });
    await task({ title: 'Review the pull request of the retry policy', folderId: billing, externalUrl: 'https://example.invalid/pull/7' });
    await task({ title: 'Answer the question about the export format', folderId: portal, dueAt: new Date(Date.now() - 3 * HOUR).toISOString() });
    const doing = await task({ title: 'Check the upload job on staging', folderId: portal });
    await value(instance, 'task_update', { taskId: doing.id, state: 'in_progress' });
    const blocked = await task({ title: 'Switch the portal to the new API', folderId: portal });
    await value(instance, 'task_update', { taskId: blocked.id, state: 'blocked' });
    const done = await task({ title: 'Ship the first version of the report', folderId: billing });
    await value(instance, 'task_update', { taskId: done.id, state: 'done' });
    const dropped = await task({ title: 'Try the old export again', folderId: portal });
    await value(instance, 'task_update', { taskId: dropped.id, state: 'cancelled' });
    const agent = await connectAsSession(instance, sessionId);
    await callTool(agent, 'task_create', { title: 'Follow up on the failing nightly run' });
    await value(instance, 'reminder_create', { title: 'Weekly review of the open tasks', dtstart: FAR_START, tzid: 'UTC', rrule: 'FREQ=WEEKLY;BYDAY=MO', folderId: billing });
    await value(instance, 'reminder_create', { title: 'Renew the certificate', dtstart: '2999-03-01T08:30', tzid: 'Europe/Tallinn', folderId: portal, details: 'Before the old one expires.' });
    await value(instance, 'reminder_create', { title: 'Daily standup', dtstart: FAR_START, tzid: 'UTC', rrule: 'FREQ=DAILY;BYHOUR=9,17', folderId: billing });
    // Changes made outside the pane reach it through tasks.changed once the inbox module passes the event bus; the reload does not depend on that.
    await page.reload();
    await id('tasks-pane').waitFor({ timeout: 15_000 });
    await row('Write the migration').waitFor();
    await shoot(context, instance, '15-tasks-list');

    await row('Review the pull request').getByTestId('task-down').click();
    await sleep(600);
    await shoot(context, instance, '15-tasks-reordered');

    await row('Write the migration').focus();
    await shoot(context, instance, '15-tasks-row-focus');

    await row('Write the migration').getByTestId('task-edit').click();
    await id('task-dialog').waitFor();
    await sleep(400);
    await shoot(context, instance, '15-task-dialog-edit');
    await id('task-url-input').fill('javascript:alert(1)');
    await id('task-save').click();
    await sleep(300);
    await shoot(context, instance, '15-task-dialog-error');
    await id('task-cancel').click();

    await id('task-new').click();
    await id('task-dialog').waitFor();
    await shoot(context, instance, '15-task-dialog-new');
    await id('task-cancel').click();

    await row('Answer the question').getByTestId('task-delete').click();
    await id('confirm-delete').waitFor();
    await shoot(context, instance, '15-task-delete-question');
    await id('confirm-cancel').click();

    await id('tasks-filter-done').click();
    await sleep(400);
    await shoot(context, instance, '15-tasks-done-filter');
    await id('tasks-filter-open').click();

    await id('reminder-new').click();
    await id('reminder-dialog').waitFor();
    await id('reminder-title-input').fill('Review the invoices');
    await id('reminder-start-input').fill(FAR_START);
    await choose('reminder-zone-input', 'UTC');
    await choose('reminder-repeat-input', 'Every weekday');
    await sleep(300);
    await shoot(context, instance, '15-reminder-dialog-preset');
    await choose('reminder-repeat-input', 'Custom rule');
    await id('reminder-rule-input').fill('FREQ=HOURLY');
    await sleep(300);
    await shoot(context, instance, '15-reminder-dialog-rule-error');
    await id('reminder-rule-input').fill('FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9,15');
    await sleep(300);
    await shoot(context, instance, '15-reminder-dialog-custom-ok');
    await id('reminder-cancel').click();

    await id('tasks-reminders').scrollIntoViewIfNeeded();
    await page.getByTestId('reminder-row').filter({ hasText: 'Weekly review' }).getByTestId('reminder-enabled').click();
    await sleep(500);
    await shoot(context, instance, '15-reminders-disabled-one');

    await resize(instance, NARROW_SIZE);
    await sleep(500);
    await shoot(context, instance, '15-tasks-narrow-900');
    await resize(instance, DEFAULT_SIZE);

    await callTool(agent, 'task_create', { title: '<img src=x onerror="window.__ran=1"> <b>bold</b> \u001b[31mred\u001b[0m ‮reversed', notes: '<script>window.__ran=1</script>' });
    await page.reload();
    await id('tasks-pane').waitFor({ timeout: 15_000 });
    await row('<img src=x').scrollIntoViewIfNeeded();
    const ran = await page.evaluate(() => globalThis.__ran);
    if (ran !== undefined) context.run.note('tasks: markup in a task title ran code');
    await shoot(context, instance, '15-tasks-hostile-text');
  } finally {
    await closeApp(instance);
  }
}
