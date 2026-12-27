import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { VIEW_DELAY_MS } from '../src/core/inbox/ViewTracker';
import type { RendererApi } from '../src/shared/ipc';
import { holdMainTimers } from './mainTimers';
import { connectAsSession as connectWithLaunch, recordedLaunches } from './sessionMcp';
import { removeTrees } from '../src/core/fixtures/tempTrees';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'inbox', 'fixtures', 'fake-claude-hooks.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let client: Client | undefined;
let page: Page;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-inbox-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-inbox-cwd-'));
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

async function openInboxPane(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
}

const connectAsSession = (): Promise<Client> => connectWithLaunch(recordedLaunches(join(userData, 'launches.jsonl'))[0]!);

const hook = (sessionId: string, event: string, payload: object = {}) => invoke('session_send_text', { sessionId, text: `/hook ${event} ${JSON.stringify(payload)}` });
const rows = () => page.getByTestId('inbox-row');
const unread = () => page.getByTestId('inbox-unread');

test('shows an item that an agent posts over MCP and updates the unread count', async () => {
  const { folderId, sessionId } = await startSession('Billing');
  await invoke('inbox_set_project_summary', { folderId, summary: 'Rewrite of the invoice job' });
  await invoke('inbox_set_session_summary', { sessionId, summary: 'Fixing the retry loop', model: 'haiku' });
  await openInboxPane();
  await expect(unread(), 'nothing waits at first').toHaveText('No unread items');

  expect(existsSync(join(userData, 'launches.jsonl')), 'the fake claude recorded its launch').toBe(true);
  client = await connectAsSession();
  const long = 'Step one done. '.repeat(40);
  const result = await client.callTool({ name: 'inbox_post', arguments: { message: 'Invoice job fixed', details: long } });
  expect(result.isError, 'inbox_post succeeds').toBeFalsy();

  await expect(rows(), 'the item appears in the list').toHaveCount(1);
  await expect(rows().first(), 'the row shows the message').toContainText('Invoice job fixed');
  await expect(rows().first(), 'the row names the project and the session').toContainText('Billing / Claude session');
  await expect(unread(), 'the unread count rises').toHaveText('1 unread');

  await rows().first().click();
  const card = page.getByTestId('inbox-card');
  await expect(page.getByTestId('inbox-message'), 'the card shows the short message').toHaveText('Invoice job fixed');
  await expect(page.getByTestId('inbox-project-name'), 'project name from the folder node').toHaveText('Billing');
  await expect(page.getByTestId('inbox-project-summary'), 'project summary from the folder node').toHaveText('Rewrite of the invoice job');
  await expect(page.getByTestId('inbox-session-name'), 'session name').toHaveText('Claude session');
  await expect(page.getByTestId('inbox-session-summary'), 'a stored session summary shows on the session row in the tree, not in the card').toHaveCount(0);

  await expect(page.getByTestId('inbox-details'), 'long details start collapsed').toHaveAttribute('data-expanded', 'false');
  await page.getByTestId('inbox-expand').click();
  await expect(page.getByTestId('inbox-details'), 'details expand in place').toHaveAttribute('data-expanded', 'true');
  await expect(page.getByTestId('inbox-details'), 'the full text is shown').toContainText('Step one done.');

  await expect(unread(), 'showing the card for a second marks the item seen').toHaveText('No unread items', { timeout: 5000 });
  await page.getByTestId('inbox-mark-unread').click();
  await expect(unread(), 'mark unread raises the count again').toHaveText('1 unread');

  await page.getByTestId('inbox-done').click();
  await expect(rows(), 'a done item leaves the open list').toHaveCount(0);
  await expect(card, 'its card closes with it').toHaveCount(0);
  await page.getByTestId('inbox-filter-done').click();
  await expect(rows(), 'it shows under Done').toHaveCount(1);
  await rows().first().click();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await page.getByTestId('inbox-filter-open').click();
  await expect(rows(), 'a reopened item is open again').toHaveCount(1);
});

test('shows an approval item from a hook event of the fake claude with the raw request, and clears it when the tool runs', async () => {
  const { sessionId } = await startSession();
  await openInboxPane();
  const request = { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'run the suite' } };
  await hook(sessionId, 'PermissionRequest', request);
  await expect(rows(), 'the hook produces an item').toHaveCount(1);
  await expect(rows().first(), 'row text').toContainText('Wants to run Bash: npm test');
  await expect(rows().first(), 'row kind').toHaveAttribute('data-kind', 'approval');
  await rows().first().click();
  await expect(page.getByTestId('inbox-raw'), 'the raw request is shown, not a summary').toContainText('"command": "npm test"');

  await hook(sessionId, 'PostToolUse', request);
  await expect(rows(), 'the matching PostToolUse resolves the approval').toHaveCount(0);
  await page.getByTestId('inbox-filter-done').click();
  await expect(rows(), 'the resolved item is under Done').toHaveCount(1);
});

test('keeps the item of a removed folder and marks that its folder is gone', async () => {
  type Listed = { items: { folderId: string | null; folderRemoved: boolean }[] };
  const every = { states: ['new', 'seen', 'snoozed', 'done'] };
  const { folderId, sessionId } = await startSession('Short lived');
  await hook(sessionId, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
  await expect.poll(async () => (await invoke<Listed>('inbox_list', every)).items.length, { message: 'the hook produces an item' }).toBe(1);
  expect((await invoke<Listed>('inbox_list', every)).items[0]?.folderId, 'the item belongs to the folder').toBe(folderId);

  await invoke('ui_remove_node', { nodeId: folderId });

  const { items } = await invoke<Listed>('inbox_list', every);
  expect(items.length, 'the item outlives its folder').toBe(1);
  expect(items[0]?.folderRemoved, 'the item is marked as left by a removed folder').toBe(true);
  expect(items[0]?.folderId, 'the item moved to the top level').toBeNull();
});

test('notifies only after the permission prompt signal and records the notification text', async () => {
  const { sessionId } = await startSession('Ops');
  await hook(sessionId, 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'notes.txt' } });
  await openInboxPane();
  await expect(rows(), 'approval item').toHaveCount(1);
  const recorded = () => app!.evaluate(() => (globalThis as unknown as Record<string, { title: string; body: string }[]>)['__agideNotifications'] ?? []);
  expect(await recorded(), 'no notification while the user may still answer at once').toEqual([]);
  await hook(sessionId, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  await expect.poll(recorded, { message: 'the prompt signal notifies' }).toEqual([{ title: 'Default - Ops', body: 'Wants to run Write: notes.txt' }]);
  await expect.poll(() => app!.evaluate(({ app: electronApp }) => electronApp.getBadgeCount()), { message: 'the dock badge shows the unread count' }).toBe(1);
});

test('peeks at the linked session read only, and viewing it resolves its status item', async () => {
  const { sessionId } = await startSession();
  await openInboxPane();
  await hook(sessionId, 'Stop', { last_assistant_message: 'Should I continue with the migration?' });
  await expect(rows(), 'a stop item that asks a question').toHaveCount(1);
  await rows().first().click();
  // The card goes with its item once the session counts as viewed, so that moment waits until the card has been seen.
  const viewing = await holdMainTimers(app!, VIEW_DELAY_MS, VIEW_DELAY_MS);
  await page.getByTestId('inbox-peek-open').click();
  const peek = page.getByTestId('inbox-peek');
  await expect(peek, 'the peek opens beside the card').toBeVisible();
  await expect(page.getByTestId('inbox-card'), 'the card stays visible').toBeVisible();
  await expect(peek.locator('.xterm-rows'), 'the peek shows the session output').toContainText('fake-claude-hooks ready');
  await expect(page.getByTestId('inbox-peek-status'), 'the session status shows').toHaveAttribute('data-status', 'idle');
  await expect(page.getByTestId('inbox-peek-host').locator('textarea.xterm-helper-textarea'), 'the peek takes no keyboard input').toHaveAttribute('tabindex', '-1');
  await expect.poll(viewing.delays, { message: 'the session counts as viewed after two seconds in view' }).toEqual([2000]);
  await expect(rows(), 'the status item is open until then').toHaveCount(1);
  await viewing.run();
  await expect(rows(), 'two seconds in view resolve the status item').toHaveCount(0);
  await page.getByTestId('inbox-peek-back').click();
  await expect(peek, 'Back to message closes the peek').toHaveCount(0);
});

test('shows agent text literally: no markup, no links, no escape sequences', async () => {
  await startSession();
  await openInboxPane();
  client = await connectAsSession();
  const details = 'See [the report](https://example.org/r) <a href="https://example.org">link</a> <script>window.__pwned = 1</script>\u001b[31mred\u001b[0m';
  await client.callTool({ name: 'inbox_post', arguments: { message: '<img src=x onerror="window.__pwned=1"> done', details } });
  await expect(rows(), 'item arrives').toHaveCount(1);
  await expect(rows().first(), 'row shows the markup as text').toContainText('<img src=x onerror="window.__pwned=1"> done');
  await rows().first().click();
  await expect(page.getByTestId('inbox-details'), 'details show the markup and the Markdown link as text').toContainText('[the report](https://example.org/r) <a href="https://example.org">link</a>');
  await expect(page.getByTestId('inbox-details'), 'the escape sequence is gone').not.toContainText('\u001b');
  await expect(page.getByTestId('inbox-card').locator('a, img, script, iframe'), 'no element comes from agent text').toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as unknown as { __pwned?: number }).__pwned), 'no script ran').toBeUndefined();
});

/** The window without the standalone pane: the tree, the main surface and the inbox as a tab beside it. */
const shownInbox = () => page.locator('[data-testid="inbox-pane"]:visible');
const viewTab = (name: string) => shownInbox().getByRole('tab', { name, exact: true });

test('saves a view from the filter, switches between views, and deletes it', async () => {
  await startSession('Billing');
  await openInboxPane();
  client = await connectAsSession();
  await client.callTool({ name: 'inbox_post', arguments: { message: 'Build is green' } });
  await client.callTool({ name: 'inbox_post', arguments: { message: 'Deploy failed', kind: 'failure' } });
  await expect(rows(), 'both items are listed in All').toHaveCount(2);
  await expect(page.getByRole('tab'), 'only the built-in views exist at first').toHaveText(['All', 'Needs me', 'Done']);

  await page.getByTestId('inbox-view-menu').click();
  await expect(page.getByRole('menuitem', { name: 'Edit this view…' }), 'a built-in view cannot be edited').toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Save view…', exact: true }).click();
  await page.getByTestId('inbox-view-name').fill('Failures');
  await page.getByTestId('inbox-view-kind-failure').click();
  await page.getByTestId('inbox-view-save').click();
  await expect(page.getByTestId('inbox-view-dialog'), 'the dialog closes after the save').toHaveCount(0);
  await expect(viewTab('Failures'), 'the saved view is a tab and is selected').toHaveAttribute('aria-selected', 'true');
  await expect(rows(), 'the view lists failures only').toHaveCount(1);
  await expect(rows().first(), 'the failure shows').toContainText('Deploy failed');

  await page.getByTestId('inbox-filter-open').click();
  await expect(rows(), 'All lists both items again').toHaveCount(2);

  await invoke('inbox_view_save', { id: 'by-command', name: 'Green builds', folderId: null, filter: { text: 'GREEN' }, sort: 'time', position: 9 });
  await expect(viewTab('Green builds'), 'a view saved through the command appears without a reload').toBeVisible();
  await viewTab('Green builds').click();
  await expect(rows(), 'the text filter ignores case').toHaveCount(1);
  await expect(rows().first(), 'the matching item shows').toContainText('Build is green');

  await viewTab('Failures').click();
  await page.getByTestId('inbox-view-menu').click();
  await page.getByRole('menuitem', { name: 'Delete this view', exact: true }).click();
  await expect(viewTab('Failures'), 'the deleted view is gone').toHaveCount(0);
  await expect(viewTab('All'), 'the pane returns to All').toHaveAttribute('aria-selected', 'true');
  await expect(rows(), 'All lists both items').toHaveCount(2);
  const views = await invoke<{ id: string; builtin: boolean }[]>('inbox_views_list');
  expect(views.filter((view) => !view.builtin).map((view) => view.id), 'only the other saved view is stored').toEqual(['by-command']);
});

test('opens the inbox of one folder from the folder menu and shows that folder only', async () => {
  const billing = await startSession('Billing');
  const ops = await startSession('Ops');
  await hook(billing.sessionId, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm test' } });
  await hook(ops.sessionId, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls /srv' } });
  await expect.poll(async () => (await invoke<{ items: unknown[] }>('inbox_list', {})).items.length, { message: 'both hooks produced an item' }).toBe(2);
  await expect(shownInbox(), 'the inbox tab is behind the main surface at first').toHaveCount(0);

  const openFromMenu = async (): Promise<void> => {
    await page.getByRole('treeitem', { name: 'Billing', exact: true }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open inbox for this folder', exact: true }).click();
  };
  await openFromMenu();
  const scoped = shownInbox().filter({ has: page.getByTestId('inbox-scope') });
  await expect(scoped, 'a scoped pane is shown').toHaveCount(1);
  await expect(scoped.getByTestId('inbox-scope'), 'the pane names its folder').toHaveText('Billing');
  await expect(scoped.getByTestId('inbox-row'), 'the folder has one item').toHaveCount(1);
  await expect(scoped.getByTestId('inbox-row').first(), 'the item of the folder').toContainText('npm test');

  await page.locator('[data-pane-tab="inbox"]').click();
  const whole = shownInbox().filter({ hasNot: page.getByTestId('inbox-scope') });
  await expect(whole.getByTestId('inbox-row'), 'the unscoped inbox lists both folders').toHaveCount(2);
  const frontInbox = async () => JSON.stringify((await invoke<{ layout: { arrangement: unknown } }>('layout_get')).layout.arrangement).includes('"active":"inbox"');
  await expect.poll(frontInbox, { message: 'the layout holds the tab that the user brought to the front' }).toBe(true);

  await openFromMenu();
  await expect(scoped, 'a second request brings the pane to the front').toHaveCount(1);
  await expect(page.locator('[data-pane-tab]', { hasText: 'Inbox: Billing' }), 'the second request reuses the pane of the folder').toHaveCount(1);
});

test('opens the item of a notification when the notification is clicked', async () => {
  const { sessionId } = await startSession('Ops');
  await hook(sessionId, 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'notes.txt' } });
  await hook(sessionId, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  const click = () => app!.evaluate(() => (globalThis as unknown as Record<string, { onClick?: () => void }[]>)['__agideNotifications']?.[0]?.onClick?.());
  await expect.poll(() => app!.evaluate(() => ((globalThis as unknown as Record<string, unknown[]>)['__agideNotifications'] ?? []).length), { message: 'the prompt signal notifies' }).toBe(1);
  await expect(shownInbox(), 'the inbox tab is behind the main surface').toHaveCount(0);

  await click();
  await expect(shownInbox(), 'the inbox tab comes to the front').toHaveCount(1);
  await expect(page.getByTestId('inbox-card'), 'the card of the notified item shows').toBeVisible();
  await expect(page.getByTestId('inbox-message'), 'it is the item of the notification').toHaveText('Wants to run Write: notes.txt');
});

interface ArrangementNode {
  split?: string;
  children?: ArrangementNode[];
  tabs?: { panes: string[]; active?: string };
}

/** Removes every inbox pane from the layout, as a user does who closed the inbox tab. */
async function closeInboxPanes(): Promise<void> {
  const view = await invoke<{ layoutId: string; revision: number; layout: { instances: Record<string, { type: string }>; arrangement: ArrangementNode } }>('layout_get');
  const inboxIds = Object.keys(view.layout.instances).filter((id) => view.layout.instances[id]?.type === 'agide/inbox');
  const patch: object[] = [];
  const walk = (node: ArrangementNode, path: string): void => {
    if (node.children !== undefined) node.children.forEach((child, index) => walk(child, `${path}/children/${index}`));
    else if (node.tabs?.panes.some((id) => inboxIds.includes(id))) {
      const panes = node.tabs.panes.filter((id) => !inboxIds.includes(id));
      patch.push({ op: 'replace', path: `${path}/tabs`, value: { panes, active: panes[0] } });
    }
  };
  walk(view.layout.arrangement, '/arrangement');
  for (const id of inboxIds) patch.push({ op: 'remove', path: `/instances/${id}` });
  await invoke('layout_apply', { layoutId: view.layoutId, expectedRevision: view.revision, patch });
}

test('adds an inbox pane on All when a notification is clicked in a layout without one', async () => {
  const { sessionId } = await startSession('Ops');
  await closeInboxPanes();
  await expect(page.locator('[data-pane-tab^="inbox"]'), 'the layout has no inbox tab').toHaveCount(0);
  await hook(sessionId, 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'notes.txt' } });
  await hook(sessionId, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  await expect.poll(() => app!.evaluate(() => ((globalThis as unknown as Record<string, unknown[]>)['__agideNotifications'] ?? []).length), { message: 'the prompt signal notifies' }).toBe(1);

  await app!.evaluate(() => (globalThis as unknown as Record<string, { onClick?: () => void }[]>)['__agideNotifications']?.[0]?.onClick?.());
  await expect(shownInbox(), 'a new inbox pane is shown').toHaveCount(1);
  await expect(shownInbox().getByTestId('inbox-scope'), 'the new pane has no folder scope').toHaveCount(0);
  await expect(page.getByTestId('inbox-message'), 'the card of the notified item shows').toHaveText('Wants to run Write: notes.txt');
});

test('adds an inbox pane on All when the only inbox pane is scoped to another folder', async () => {
  await startSession('Billing');
  const ops = await startSession('Ops');
  await closeInboxPanes();
  await page.getByRole('treeitem', { name: 'Billing', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open inbox for this folder', exact: true }).click();
  await expect(page.locator('[data-pane-tab]', { hasText: 'Inbox: Billing' }), 'the folder pane is the only inbox tab').toHaveCount(1);
  await hook(ops.sessionId, 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'notes.txt' } });
  await hook(ops.sessionId, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
  await expect.poll(() => app!.evaluate(() => ((globalThis as unknown as Record<string, unknown[]>)['__agideNotifications'] ?? []).length), { message: 'the prompt signal notifies' }).toBe(1);

  await app!.evaluate(() => (globalThis as unknown as Record<string, { onClick?: () => void }[]>)['__agideNotifications']?.[0]?.onClick?.());
  await expect(shownInbox().filter({ hasNot: page.getByTestId('inbox-scope') }), 'a pane without a folder scope is shown').toHaveCount(1);
  await expect(page.getByTestId('inbox-message'), 'the card of the notified item shows').toHaveText('Wants to run Write: notes.txt');
});

test('renames the tab of a folder inbox when the folder is renamed', async () => {
  const billing = await startSession('Billing');
  await page.evaluate(() => {
    const scope = globalThis as unknown as { api: RendererApi; __agideApi?: RendererApi; savedArrangementRevision?: number };
    const bridge = scope.api;
    scope.__agideApi = {
      ...bridge,
      invoke: async <T>(id: string, input?: unknown, requestId?: string) => {
        const result = await bridge.invoke<T>(id, input, requestId);
        const patch = (input as { patch?: { path: string }[] } | undefined)?.patch;
        if (id === 'layout_apply' && result.ok && patch?.some((operation) => operation.path === '/arrangement')) {
          scope.savedArrangementRevision = Math.max(scope.savedArrangementRevision ?? 0, (result.value as { revision: number }).revision);
        }
        return result;
      },
    };
  });
  await page.getByRole('treeitem', { name: 'Billing', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open inbox for this folder', exact: true }).click();
  const inboxTab = page.locator('[data-pane-tab]', { hasText: 'Inbox: Billing' });
  await expect(inboxTab, 'the tab names the folder').toHaveCount(1);
  const inboxId = await inboxTab.getAttribute('data-pane-tab');
  if (inboxId === null) throw new Error('The folder inbox tab has no pane id');

  const revisionOf = async () => (await invoke<{ revision: number }>('layout_get')).revision;
  const savedActiveTab = async (id: string): Promise<void> => {
    await expect.poll(async () => {
      const view = await invoke<{ revision: number; layout: { arrangement: ArrangementNode } }>('layout_get');
      const active = (node: ArrangementNode): boolean => node.tabs?.active === id || (node.children?.some(active) ?? false);
      const acknowledged = await page.evaluate(() => (globalThis as unknown as { savedArrangementRevision?: number }).savedArrangementRevision);
      return active(view.layout.arrangement) && acknowledged === view.revision;
    }, { message: 'the active tab is saved and its arrangement save is acknowledged' }).toBe(true);
    await expect(page.locator('.layout-host'), 'the renderer has read the saved arrangement').toHaveAttribute('data-revision', String(await revisionOf()));
  };

  // Saving each selection makes the baseline include the dock's arrangement of the folder tab.
  await page.locator('[data-pane-tab="main"]').click();
  await savedActiveTab('main');
  await inboxTab.click();
  await savedActiveTab(inboxId);
  const before = await revisionOf();
  await invoke('ui_rename_node', { nodeId: billing.folderId, title: 'Invoices' });
  await expect(page.locator('[data-pane-tab]', { hasText: 'Inbox: Invoices' }), 'the tab follows the rename').toHaveCount(1);
  await expect(page.locator('[data-pane-tab]', { hasText: 'Inbox: Billing' }), 'the old name is gone').toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Inbox: Invoices', exact: true }), 'the accessible name of the dock tab follows the rename').toHaveCount(1);
  await expect(shownInbox().getByTestId('inbox-scope'), 'the scope name follows the rename').toHaveText('Invoices');
  expect(await revisionOf(), 'the rename writes nothing to the layout').toBe(before);
});
