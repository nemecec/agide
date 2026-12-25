import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { profilePaths } from '../src/core/profile/index';
import type { SetupStatus } from '../src/core/setup/types';
import type { RendererApi } from '../src/shared/ipc';
import { fakeGhEnvironment } from './fakeTools';
import { removeTrees } from '../src/core/fixtures/tempTrees';

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE_CLAUDE = join(import.meta.dirname, 'fixtures', 'fake-claude-login.mjs');

const STEP_TITLES = ['Sign in to Claude', 'Set the git identity', 'Copy settings from a Claude folder', 'Sign in to GitHub', 'Choose an ssh key'];

let root: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let ghCalls: string;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agide-setup-e2e-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-setup-cwd-'));
  const tools = fakeGhEnvironment(root);
  ghCalls = tools.record;
  app = await electron.launch({
    args: [MAIN, '--profile=default'],
    env: { ...tools.env, AGIDE_HIDDEN: '1', AGIDE_ROOT: root, AGIDE_CLAUDE_BIN: FAKE_CLAUDE, AGIDE_SESSION_CWD: workdir, FAKE_CLAUDE_RECORD: join(root, 'launches.jsonl') },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  // The setup focuses its login step when its checks have run; a click on another step before that would lose the focus to it.
  await expect(leaf('Sign in to Claude'), 'the login leaf is focused first').toHaveAttribute('aria-selected', 'true');
});

test.afterEach(async () => {
  try {
    await app?.close().catch(() => undefined);
    app = undefined;
  } finally {
    removeTrees(root, workdir);
  }
});

async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value as T;
}

const status = (): Promise<SetupStatus> => invoke<SetupStatus>('setup_status');
const stepState = async (id: string): Promise<string | undefined> => (await status()).steps.find((step) => step.id === id)?.state;
const leaf = (title: string) => page.getByRole('treeitem', { name: title, exact: true });

/** The reminders the inbox holds for the setup, by their message. */
async function openReminders(): Promise<string[]> {
  const listed = await invoke<{ items: { message: string; origin: string; kind: string; state: string }[] }>('inbox_list', { kinds: ['reminder'], states: ['new', 'seen', 'snoozed'] });
  return listed.items.filter((item) => item.origin === 'setup').map((item) => item.message);
}

async function showInbox(): Promise<void> {
  await page.getByTestId('title-bar-inbox').click();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
}

test('a new isolated profile shows the setup folder, its leaves and its reminders, and focuses the login leaf', async () => {
  await expect(page.getByRole('treeitem', { name: 'Set up Default', exact: true }), 'the setup folder is at the top of the tree').toBeVisible();
  for (const title of STEP_TITLES) await expect(leaf(title), `leaf ${title}`).toBeVisible();
  await expect(leaf('Sign in to Claude'), 'the login leaf is focused first').toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('setup-view'), 'the step view of the login leaf').toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sign in to Claude' }), 'its title').toBeVisible();
  await expect(page.getByTestId('setup-state'), 'it is open').toHaveText('Open');

  expect((await openReminders()).sort(), 'a reminder for each step').toEqual([...STEP_TITLES].sort());
  await showInbox();
  await expect(page.getByTestId('inbox-row'), 'the reminders are rows of the inbox pane').toHaveCount(STEP_TITLES.length);
  for (const title of STEP_TITLES) await expect(page.getByTestId('inbox-pane').getByText(title, { exact: true }).first(), `row ${title}`).toBeVisible();

  await expect(page.getByTestId('title-bar-unread'), 'reminders are low urgency and leave the unread badge at zero').toHaveCount(0);
  expect(await app!.evaluate(({ app: electronApp }) => electronApp.getBadgeCount()), 'and the dock badge').toBe(0);
  expect(ghCalls && existsSync(ghCalls), 'the start check ran the stand-in gh and never the real one').toBe(true);
});

async function finishLogin(): Promise<void> {
  const sessions = await invoke<{ id: string }[]>('session_list');
  const sessionId = sessions[0]!.id;
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId })).status, { message: 'the login session is ready for input' }).toBe('idle');
  await invoke('session_send_text', { sessionId, text: '/login' });
  await expect.poll(() => existsSync(join(profilePaths(root, 'default').claude, 'fake-signed-in')), { message: 'the fake CLI wrote its credential' }).toBe(true);
  await expect.poll(() => stepState('login'), { message: 'the app sees the login by itself', timeout: 20_000 }).toBe('done');
  expect(await openReminders(), 'the login reminder is resolved').not.toContain('Sign in to Claude');
}

test('the sign-in shows its terminal in the window, and a finished login turns the step done and resolves its reminder', async () => {
  await page.getByTestId('setup-login-start').click();
  await expect(page.getByRole('treeitem', { name: 'Claude login', exact: true }), 'the login session is a leaf of the setup folder').toBeVisible();
  await expect(page.getByTestId('terminal-pane'), 'the terminal is on screen, not behind a popover').toBeVisible();

  await finishLogin();
  await leaf('Sign in to Claude').click();
  await expect(page.getByTestId('setup-state'), 'the leaf shows Done').toHaveText('Done');
  await expect(page.getByTestId('setup-view'), 'the view says to close the terminal').toContainText('Signed in. You can close the terminal.');
  await expect(leaf('Sign in to Claude').getByTestId('setup-done-mark'), 'the tree leaf carries the done mark').toBeVisible();
});

test('in the Pair layout the terminal opens beside the step view', async () => {
  await invoke('layout_switch', { layoutId: 'pair' });
  await page.getByTestId('setup-login-start').click();
  await expect(page.getByTestId('terminal-pane'), 'the terminal shows in the side pane').toBeVisible();
  await expect(page.getByTestId('setup-login-running'), 'the step view stays on screen and points at the terminal').toContainText('Sign in in the terminal next to this view');
  await finishLogin();
  await expect(page.getByTestId('setup-state'), 'the step view turns done by itself').toHaveText('Done');
  await expect(page.getByTestId('setup-view'), 'and says to close the terminal').toContainText('You can close the terminal');
});

test('Open on a setup reminder in the inbox focuses its leaf, and brings the step view back when the terminal holds the main area', async () => {
  await showInbox();
  await page.getByTestId('inbox-row').filter({ hasText: 'Set the git identity' }).click();
  await page.getByTestId('inbox-open-reminder').click();
  await expect(leaf('Set the git identity'), 'the leaf of the reminder is selected').toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('setup-view').getByRole('heading', { name: 'Set the git identity' }), 'its step view shows').toBeVisible();

  // The Session layout has no side host: the login terminal takes the main area and hides the step view.
  await leaf('Sign in to Claude').click();
  await page.getByTestId('setup-login-start').click();
  await expect(page.getByTestId('terminal-pane'), 'the terminal holds the main area').toBeVisible();
  await expect(page.getByTestId('setup-view'), 'the step view is out of sight').toHaveCount(0);

  await showInbox();
  await page.getByTestId('inbox-row').filter({ hasText: 'Sign in to Claude' }).click();
  await page.getByTestId('inbox-open-reminder').click();
  await expect(leaf('Sign in to Claude'), 'the login leaf is selected again').toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('setup-view').getByRole('heading', { name: 'Sign in to Claude' }), 'the step view is back').toBeVisible();
});

test('a dismissed reminder keeps its leaf, and the leaf shows the step as skipped', async () => {
  await showInbox();
  const row = page.getByTestId('inbox-row').filter({ hasText: 'Choose an ssh key' });
  await row.click();
  await page.getByTestId('inbox-done').click();
  await expect(page.getByTestId('inbox-row').filter({ hasText: 'Choose an ssh key' }), 'the reminder leaves the open list').toHaveCount(0);
  await expect(leaf('Choose an ssh key'), 'the leaf stays in the tree').toBeVisible();
  expect(await stepState('ssh'), 'the step is skipped').toBe('skipped');
  await leaf('Choose an ssh key').click();
  await page.getByRole('tab', { name: 'Surface host' }).click();
  await expect(page.getByTestId('setup-state'), 'the view shows Skipped').toHaveText('Skipped');
  await expect(page.getByTestId('setup-skip'), 'a skipped step has nothing left to skip').toHaveCount(0);
});

test('Skip this step dismisses the reminder and the app menu command recreates what was removed', async () => {
  await leaf('Choose an ssh key').click();
  await expect(page.getByRole('heading', { name: 'Choose an ssh key' }), 'the view of the step shows: every step has a skip button').toBeVisible();
  await page.getByTestId('setup-skip').click();
  await expect(page.getByTestId('setup-state'), 'the step is skipped').toHaveText('Skipped');
  expect(await openReminders(), 'the reminder is gone').not.toContain('Choose an ssh key');

  await invoke('ui_remove_node', { nodeId: (await status()).steps.find((step) => step.id === 'git')!.leafId });
  await expect(leaf('Set the git identity'), 'the leaf is removed').toHaveCount(0);
  expect(await openReminders(), 'removing a leaf dismisses its reminder').not.toContain('Set the git identity');

  await invoke('setup_open');
  await expect(leaf('Set the git identity'), 'the leaf is back').toBeVisible();
  await expect(leaf('Choose an ssh key'), 'the skipped step has its leaf').toBeVisible();
  expect((await openReminders()).sort(), 'the reminders of every step that is not done are back').toEqual([...STEP_TITLES].sort());
  await expect(page.getByTestId('title-bar-unread'), 'the badge stays at zero').toHaveCount(0);
});

test('the git step is done with the keyboard alone: fields by Tab, Enter saves, and the reminder resolves', async () => {
  await leaf('Set the git identity').click();
  const name = page.getByLabel('Name', { exact: true });
  await name.focus();
  await page.keyboard.type('Ada Lovelace');
  await page.keyboard.press('Tab');
  await expect(page.getByLabel('E-mail', { exact: true }), 'Tab goes on to the e-mail field').toBeFocused();
  await page.keyboard.type('ada@example.test');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('setup-state'), 'Enter saved the identity').toHaveText('Done');
  await expect(page.getByTestId('setup-view').locator('form'), 'a done step has no form').toHaveCount(0);
  expect(await stepState('git'), 'the status follows').toBe('done');
  expect(await openReminders(), 'the reminder is resolved').not.toContain('Set the git identity');
});

test('the controls of a step show a focus ring', async () => {
  await page.getByTestId('setup-login-start').focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => {
    const element = (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement as { tagName: string; textContent: string };
    const style = (globalThis as unknown as { getComputedStyle(node: unknown): { outlineStyle: string; outlineWidth: string } }).getComputedStyle(element);
    return { tag: element.tagName, text: element.textContent, style: style.outlineStyle, width: style.outlineWidth };
  });
  expect(ring.text, 'the sign-in button has the focus').toBe('Sign in');
  expect(ring.style, 'a visible outline').not.toBe('none');
  expect(parseFloat(ring.width), 'with a width').toBeGreaterThan(0);
});

/** With AGIDE_SHOTS set to a directory, the test writes a picture of the window for a look by eye. */
async function shot(name: string): Promise<void> {
  const directory = process.env['AGIDE_SHOTS'];
  if (directory) await page.screenshot({ path: join(directory, `${name}.png`) });
}

test('every step opens its own view with its title, its state and its controls', async () => {
  const views: { title: string; control: string }[] = [
    { title: 'Sign in to Claude', control: 'setup-login-start' },
    { title: 'Set the git identity', control: 'setup-git-form' },
    { title: 'Copy settings from a Claude folder', control: 'setup-copy-form' },
    { title: 'Sign in to GitHub', control: 'setup-github-terminal' },
    { title: 'Choose an ssh key', control: 'setup-ssh-form' },
  ];
  for (const view of views) {
    await leaf(view.title).click();
    await expect(page.getByRole('heading', { name: view.title }), `the view of ${view.title}`).toBeVisible();
    await expect(page.getByTestId(view.control), `${view.title} has its control`).toBeVisible();
    await expect(page.getByTestId('setup-state'), `${view.title} is open`).toHaveText('Open');
    await shot(`setup-${view.control}`);
  }
});

test('the profile folder of the isolated default profile holds its own Claude folder', async () => {
  const paths = profilePaths(root, 'default');
  expect(existsSync(paths.claude), 'the default profile owns a Claude folder').toBe(true);
});
