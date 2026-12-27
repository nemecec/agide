import { quickbarEnvironment } from './fixtures/quickbarEnvironment';
import { installFakeGh, samplePullRequest } from '../src/core/tasks/fixtures/fakeGh';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import { summaryArgs } from '../src/core/summary/summaryPrompt';
import type { TreeNode } from '../src/core/tree/types';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/*
 * The quick command bar end to end with hidden windows (0053 section 10). `AGIDE_CLAUDE_BIN` names the stand-in CLI of
 * `fixtures/fake-claude-quickbar.mjs`: it answers `auth status`, answers a print run from a table keyed by a phrase of the request and
 * writes each print run to `$HOME/quickbar-calls.jsonl`, and is a session of the terminal pane otherwise. `HOME` is a temporary folder.
 * Run after `pnpm build` with `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/quickbar.spec.ts`.
 * Probe P5 reads the keyboard owner through the focus and blur events of the contents: `webContents.isFocused()` is false for every
 * contents of a hidden window, and of a shown window that the harness does not make the active app.
 * The cases marked P2 test the default of the record, which refuses an answer in a code fence.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-claude-quickbar.mjs');

const KEY_PAGE = `<!doctype html><html><head><title>Key fixture</title></head><body><input id="field" aria-label="Field">
<script>window.__keys = []; addEventListener('keydown', (event) => window.__keys.push({ key: event.key, meta: event.metaKey, ctrl: event.ctrlKey, shift: event.shiftKey }), true);</script></body></html>`;

let gh: ReturnType<typeof installFakeGh>;
let root: string;
let home: string;
let app: ElectronApplication | undefined;
let page: Page;
let server: Server;
let origin: string;

test.beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agide-quickbar-'));
  gh = installFakeGh({ pr: samplePullRequest() });
  home = join(root, 'home');
  for (const dir of [home, join(root, 'data'), join(root, 'cwd')]) mkdirSync(dir);
  server = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(KEY_PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

test.afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } finally {
    removeTrees(root, gh.dir);
  }
});

async function launch(): Promise<void> {
  const env = { ...process.env };
  delete env['AGIDE_ASSISTANT'];
  app = await electron.launch({
    args: [MAIN],
    env: { ...quickbarEnvironment(env, gh), AGIDE_HIDDEN: '1', AGIDE_USER_DATA: join(root, 'data'), AGIDE_CLAUDE_BIN: FAKE, AGIDE_SESSION_CWD: join(root, 'cwd'), HOME: home, FAKE_CLAUDE_RECORD: join(root, 'launches.jsonl') },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
}

async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = (await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const)) as CommandResult<T>;
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
}

const bar = () => page.getByRole('dialog', { name: 'Quick command bar' });
const field = () => page.getByRole('textbox', { name: 'Command' });
const status = () => bar().getByRole('status');
const layoutSwitcher = () => page.getByTestId('layout-switcher');

/** The print runs the stand-in CLI recorded. */
function calls(): { args: string[]; input: string }[] {
  const file = join(home, 'quickbar-calls.jsonl');
  return existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { args: string[]; input: string })
    : [];
}

async function createFolder(title: string): Promise<string> {
  const folder = await invoke<TreeNode>('ui_create_folder', { title });
  await expect(page.getByRole('treeitem', { name: title, exact: true })).toBeVisible();
  return folder.id;
}

/** Presses Enter until the bar has run what it shows: an Enter within the guard time of a preview is ignored. The bar closes when it runs, and an Enter after that would act elsewhere. */
async function runPreview(done: () => Promise<void>): Promise<void> {
  await expect(async () => {
    if (await bar().isVisible()) await page.keyboard.press('Enter');
    await done();
  }, 'Enter runs the preview once the guard time has passed').toPass({ timeout: 10_000 });
}

/** Whether an accelerator of the menu is Cmd+T, whatever its spelling and case (P3 (a)). */
function claimsCmdT(accelerator: string): boolean {
  const parts = accelerator.toLowerCase().replace(/\s+/g, '').split('+');
  const key = parts.pop();
  const modifiers = new Set(parts.map((part) => (['cmdorctrl', 'commandorcontrol', 'command', 'cmd', 'meta', 'super'].includes(part) ? 'cmd' : part)));
  return key === 't' && modifiers.size === 1 && modifiers.has('cmd');
}

test('P3 (a): the check for a menu item that claims Cmd+T knows the spellings of the key', () => {
  for (const spelling of ['CmdOrCtrl+T', 'Command+T', 'Cmd+T', 'cmd+t', 'CommandOrControl+T', 'Meta+t', 'Super+T']) expect(claimsCmdT(spelling), spelling).toBe(true);
  for (const other of ['CmdOrCtrl+Shift+T', 'Ctrl+T', 'Alt+T', 'CmdOrCtrl+W', 'T']) expect(claimsCmdT(other), other).toBe(false);
});

test('P3 (a): no item of the application menu, submenus included, claims Cmd+T', async () => {
  await launch();
  const menu = await (app as ElectronApplication).evaluate(({ Menu }) => {
    const accelerators: string[] = [];
    const walk = (items: Electron.MenuItem[]): void => {
      for (const item of items) {
        if (item.accelerator) accelerators.push(String(item.accelerator));
        if (item.submenu) walk(item.submenu.items);
      }
    };
    const application = Menu.getApplicationMenu();
    if (application) walk(application.items);
    return { present: application !== null, accelerators };
  });
  test.info().annotations.push({ type: 'P3 (a)', description: menu.present ? `application menu with ${menu.accelerators.length} accelerators` : 'no application menu is set' });
  expect(menu.accelerators.filter(claimsCmdT), 'accelerators of the menu that read as Cmd+T').toEqual([]);
});

test('opens with Cmd+T while the tree has the keyboard, and Escape gives it back to the row', async () => {
  await launch();
  await createFolder('Work');
  const row = page.getByRole('treeitem', { name: 'Work', exact: true });
  await row.focus();
  await expect(row, 'the tree row has the keyboard').toBeFocused();
  await page.keyboard.press('Meta+t');
  await expect(bar(), 'the bar shows').toBeVisible();
  await expect(field(), 'the field has the keyboard').toBeFocused();
  await expect(status(), 'the hint of an app with model help').toContainText('Enter asks Claude Haiku.');
  await page.keyboard.press('Escape');
  await expect(bar(), 'Escape closes it').toBeHidden();
  await expect(row, 'the row has the keyboard again').toBeFocused();
});

test('P4: Cmd+T with a terminal focused opens the bar and the session receives no t', async () => {
  await launch();
  const folderId = await createFolder('Sessions');
  const { leafId } = await invoke<{ leafId: string }>('session_create', { folderId, title: 'Agent', cwd: join(root, 'cwd') });
  await invoke('ui_focus_node', { nodeId: leafId });
  const terminal = page.getByTestId('terminal-host');
  await expect(terminal.locator('.xterm-rows'), 'the fake session printed its prompt').toContainText('fake-claude ready');
  await terminal.click();
  await page.keyboard.press('Meta+t');
  await expect(bar(), 'the bar shows over the terminal').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar()).toBeHidden();
  await expect(terminal.locator('textarea.xterm-helper-textarea'), 'the terminal has the keyboard again').toBeFocused();
  await page.keyboard.type('hi');
  await page.keyboard.press('Enter');
  await expect(terminal.locator('.xterm-rows'), 'the session read the line it was typed').toContainText('echo: hi');
  await expect(terminal.locator('.xterm-rows'), 'the t of the chord never reached the session').not.toContainText('echo: thi');
});

test('the session that the bar opens to the side takes the keyboard from the terminal below', async () => {
  await launch();
  const folderId = await createFolder('Sessions');
  const { leafId } = await invoke<{ leafId: string }>('session_create', { folderId, title: 'Agent', cwd: join(root, 'cwd') });
  await invoke('layout_switch', { layoutId: 'pair' });
  await invoke('ui_focus_node', { nodeId: leafId });
  const terminal = (pane: string) => page.locator(`[data-instance-id=${pane}]`).getByRole('textbox', { name: 'Terminal input' });
  await expect(terminal('main'), 'the session has the keyboard').toBeFocused();
  await page.keyboard.press('Meta+t');
  await field().fill('Open to the side');
  await expect(status(), 'the preview names the session').toContainText('Open Agent to the side');
  await runPreview(async () => expect(bar(), 'the bar closed after the run').toBeHidden({ timeout: 400 }));
  await expect(terminal('side'), 'the pane beside has the keyboard').toBeFocused();
});

test('shows the local preview of a pull request link without a model run, and Enter opens New task with the source filled', async () => {
  await launch();
  const folderId = await createFolder('Work');
  await invoke('ui_focus_node', { nodeId: folderId });
  await page.keyboard.press('Meta+t');
  await field().fill('https://github.com/acme/widgets/pull/3');
  await expect(status(), 'the preview of the rule').toContainText('Start a task from pull request acme/widgets#3 (opens New task)');
  await expect(page.getByTestId('quickbar-origin'), 'the origin').toHaveText('Local');
  expect(calls(), 'no model run for a link').toEqual([]);
  await runPreview(async () => expect(page.getByTestId('new-task-dialog'), 'New task opened').toBeVisible({ timeout: 400 }));
  await expect(bar(), 'the bar closed first').toBeHidden();
  await expect(page.getByTestId('task-source'), 'the source is filled').toHaveValue('https://github.com/acme/widgets/pull/3');
  await expect(page.getByTestId('task-kind'), 'it is read as a pull request').toHaveText('Pull request');
  await expect(page.getByTestId('new-task-dialog'), 'the folder the tree had selected is the parent').toHaveAttribute('data-parent', folderId);
  expect(calls(), 'no model run').toEqual([]);
  expect(await invoke<{ sessions?: unknown[] } | unknown[]>('session_list', {}), 'opening the dialog started nothing').toEqual([]);
});

test('an Enter that is still held after the bar opened a dialog does not submit the dialog', async () => {
  await launch();
  const folderId = await createFolder('Work');
  await invoke('ui_focus_node', { nodeId: folderId });
  await page.keyboard.press('Meta+t');
  await field().fill('New Claude session');
  await expect(status(), 'the preview of the rule').toContainText('New Claude session in Work (opens the dialog)');
  // The preview is read for longer than the guard time of the bar before Enter runs it.
  await page.waitForTimeout(400);
  await page.keyboard.down('Enter');
  // The key is still down: Playwright sends the next keyDown with the repeat flag, as the keyboard does while a key is held.
  // The repeats follow the first press at once, so a slow machine cannot let the time limit of the swallowing pass before them.
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  const dialog = page.getByTestId('new-session-dialog');
  const title = page.getByRole('textbox', { name: 'Session title' });
  await expect(dialog, 'the dialog opened').toBeVisible();
  await expect(title, 'the dialog has the keyboard').toBeFocused();
  await page.waitForTimeout(300);
  expect(await invoke<unknown[]>('session_list', {}), 'the repeat of Enter started no session').toEqual([]);
  await expect(dialog, 'the dialog is still open').toBeVisible();
  await expect(title, 'the title keeps the default of the dialog').toHaveValue('Claude session');
  await page.keyboard.up('Enter');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await invoke<unknown[]>('session_list', {})).length, { message: 'a deliberate Enter after the release submits the dialog' }).toBe(1);
  await expect(dialog, 'the dialog closed').toBeHidden();
});

test('the keyboard returns to the tree row when the dialog that the bar opened closes', async () => {
  await launch();
  const folderId = await createFolder('Work');
  await invoke('ui_focus_node', { nodeId: folderId });
  const row = page.getByRole('treeitem', { name: 'Work', exact: true });
  await row.focus();
  await page.keyboard.press('Meta+t');
  await field().fill('New Claude session');
  await expect(status(), 'the preview of the rule').toContainText('New Claude session in Work (opens the dialog)');
  const dialog = page.getByTestId('new-session-dialog');
  await runPreview(async () => expect(dialog, 'the dialog opened').toBeVisible({ timeout: 400 }));
  await page.keyboard.press('Escape');
  await expect(dialog, 'Escape closes the dialog').toBeHidden();
  await expect(row, 'the row has the keyboard again').toBeFocused();
});

test('asks Claude Haiku on Enter for free text, shows the preview with its reason, and Enter switches the layout', async () => {
  await launch();
  await createFolder('Zebra Folder');
  await page.keyboard.press('Meta+t');
  await field().fill('switch to the pair layout');
  await expect(status(), 'the hint stays: no rule answers and nothing is sent while typing').toContainText('Enter asks Claude Haiku.');
  expect(calls(), 'nothing sent while typing').toEqual([]);
  await page.keyboard.press('Enter');
  await expect(status(), 'the preview of the model answer').toContainText('Switch to the Pair layout');
  await expect(page.getByTestId('quickbar-origin'), 'the origin').toHaveText('Haiku');
  await expect(status(), 'its reason').toContainText('The request asks for the Pair layout.');
  const [call, ...others] = calls();
  expect(others, 'one run').toEqual([]);
  expect(call?.args, 'the arguments of the summary run').toEqual(summaryArgs());
  expect(call?.input, 'the request is in the input').toContain('switch to the pair layout');
  expect(call?.input, 'no title of the tree is sent').not.toContain('Zebra Folder');
  await expect(layoutSwitcher(), 'the layout is the default one before Enter').not.toContainText('Pair');
  await runPreview(async () => expect(layoutSwitcher(), 'the layout switched').toContainText('Pair', { timeout: 400 }));
  await expect(bar(), 'the bar closed after the run').toBeHidden();
});

test('with model help off, Enter shows the message and writes no call', async () => {
  await launch();
  await invoke('quickbar_settings_set', { modelHelp: false });
  await page.keyboard.press('Meta+t');
  await expect(status(), 'the hint without the model').toHaveText('Pull request links, Jira keys and command names only.');
  await field().fill('switch to the pair layout');
  await page.keyboard.press('Enter');
  await expect(status(), 'the message').toContainText('Model help is off in the profile settings.');
  expect(calls(), 'no call').toEqual([]);
});

test('the switch of the settings turns model help off and the bar follows', async () => {
  await launch();
  await page.getByTestId('title-bar-settings').click();
  const toggle = page.getByTestId('quickbar-model-help');
  await expect(toggle, 'on for a profile without a settings file').toBeChecked();
  await toggle.click();
  await expect(toggle, 'off').not.toBeChecked();
  await page.getByRole('button', { name: 'Close' }).click();
  await page.keyboard.press('Meta+t');
  await expect(status(), 'the bar says that the model is off').toHaveText('Pull request links, Jira keys and command names only.');
});

for (const [name, phrase, message] of [
  ['an answer with a lead-in sentence', 'the lead-in case', 'Claude’s answer could not be read.'],
  ['an id that the bar does not run', 'the excluded case', 'The bar does not run Remove. Use its own menu.'],
  ['an id that the app does not have', 'the unknown case', 'Claude named a command this app does not have.'],
  ['P2: an answer in a code fence (the default refuses it)', 'the fenced case', 'Claude’s answer could not be read.'],
] as const) {
  test(`shows the message and runs nothing for ${name}`, async () => {
    await launch();
    await createFolder('Work');
    await page.keyboard.press('Meta+t');
    await field().fill(phrase);
    await page.keyboard.press('Enter');
    await expect(status(), 'the message').toContainText(message.replace('’', "'"));
    expect(calls(), 'one run').toHaveLength(1);
    await expect(layoutSwitcher(), 'no layout change').not.toContainText('Pair');
    await expect(page.getByTestId('quickbar-origin'), 'no preview').toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('treeitem', { name: 'Work', exact: true }), 'nothing removed').toBeVisible();
  });
}

test('draws the reason of the model as plain text', async () => {
  await launch();
  await page.keyboard.press('Meta+t');
  await field().fill('the markup case');
  await page.keyboard.press('Enter');
  await expect(status(), 'the reason shows as typed').toContainText('Use <b>pair</b> for <img src=x>.');
  await expect(status().locator('b, img'), 'no element came from the text').toHaveCount(0);
});

test('closes on Escape while the model run goes on, and a later answer opens nothing', async () => {
  await launch();
  await page.keyboard.press('Meta+t');
  await field().fill('switch to the pair layout');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  await expect(bar(), 'closed').toBeHidden();
  await page.keyboard.press('Meta+t');
  await expect(field(), 'a new opening starts empty').toHaveValue('');
  await expect(status(), 'and shows the hint, not the answer of the earlier request').toContainText('Enter asks Claude Haiku.');
});

test.describe('in a browser tab', () => {
  type PageKey = { key: string; meta: boolean; ctrl: boolean; shift: boolean };

  /** The width of each native view that is visible in the app window; a view that no pane shows sits in another window. */
  const placedWidths = (): Promise<number[]> =>
    (app as ElectronApplication).evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().startsWith('file:'));
      return (window?.contentView.children ?? []).filter((view) => view.getVisible()).map((view) => view.getBounds().width);
    });

  async function openTab(): Promise<string> {
    await launch();
    const folderId = await createFolder('Tabs');
    const { leafId } = await invoke<{ leafId: string }>('browser_new_tab', { folderId, url: `${origin}/keys` });
    await invoke('ui_focus_node', { nodeId: leafId });
    await expect
      .poll(() => (app as ElectronApplication).evaluate(({ webContents }, prefix) => webContents.getAllWebContents().some((contents) => contents.getURL().startsWith(prefix) && !contents.isLoading()), origin), { message: 'the tab loaded the fixture page' })
      .toBe(true);
    // The keyboard of a view that is not in the app window is no keyboard of that window: neither takes it from the other.
    await expect.poll(async () => (await placedWidths()).length, { message: 'the view of the tab is visible in the app window' }).toBe(1);
    // Records the focus and blur of the window's contents and the tab's contents: isFocused() is false for both in a window that is never shown, and in a shown window the harness does not make the app the active one.
    await (app as ElectronApplication).evaluate(({ BrowserWindow, webContents }, prefix) => {
      const log: string[] = [];
      (globalThis as unknown as { __focusLog: string[] }).__focusLog = log;
      const tab = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith(prefix));
      const window = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().startsWith('file:'));
      for (const event of ['focus', 'blur'] as const) {
        tab?.on(event as 'focus', () => log.push(`tab ${event}`));
        window?.webContents.on(event as 'focus', () => log.push(`window ${event}`));
      }
    }, origin);
    return leafId;
  }

  const focusLog = (): Promise<string[]> => (app as ElectronApplication).evaluate(() => (globalThis as unknown as { __focusLog: string[] }).__focusLog.slice());

  /** Focuses the contents of the tab and sends it a key through its input path, as a user's key goes in. */
  const sendToTab = (modifiers: string[]): Promise<void> =>
    (app as ElectronApplication).evaluate(
      ({ webContents }, [prefix, mods]) => {
        const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith(prefix as string));
        if (!contents) throw new Error('no tab contents');
        contents.focus();
        contents.sendInputEvent({ type: 'keyDown', keyCode: 't', modifiers: mods as ('meta' | 'shift' | 'control')[] });
      },
      [origin, modifiers] as const,
    );

  const pageKeys = (): Promise<PageKey[]> =>
    (app as ElectronApplication).evaluate(async ({ webContents }, prefix) => {
      const tab = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith(prefix));
      return ((await tab?.executeJavaScript('window.__keys')) ?? []) as { key: string; meta: boolean; ctrl: boolean; shift: boolean }[];
    }, origin);

  test('P5: Cmd+T in the tab opens the bar and the keyboard goes from the tab to the window (focus events), the page sees no t, and Escape gives the tab the keyboard back', async () => {
    await openTab();
    await sendToTab(['meta']);
    await expect(bar(), 'the bar shows').toBeVisible();
    await expect(field(), 'the field has the keyboard').toBeFocused();
    await expect.poll(focusLog, { message: 'the tab had the keyboard, then the window\'s contents took it' }).toEqual(['tab focus', 'tab blur', 'window focus']);
    expect(await pageKeys(), 'the page recorded no key').toEqual([]);
    await page.keyboard.press('Escape');
    await expect(bar(), 'closed').toBeHidden();
    await expect
      .poll(focusLog, { message: 'the host gave the keyboard back to the tab (browser_view_focus)' })
      .toEqual(['tab focus', 'tab blur', 'window focus', 'window blur', 'tab focus']);
  });

  test('the tab has the keyboard after the bar switched the layout, which rebuilds the pane of the tab', async () => {
    await openTab();
    const before = await placedWidths();
    await sendToTab(['meta']);
    await expect(field(), 'the field has the keyboard').toBeFocused();
    await field().fill('switch to the pair layout');
    await page.keyboard.press('Enter');
    await expect(status(), 'the preview of the model answer').toContainText('Switch to the Pair layout');
    await runPreview(async () => expect(layoutSwitcher(), 'the layout switched').toContainText('Pair', { timeout: 400 }));
    await expect
      .poll(async () => (await placedWidths()).filter((width) => !before.includes(width)).length, { message: 'the view of the tab is in the pane of the new layout, which is narrower' })
      .toBe(1);
    await expect.poll(async () => (await focusLog()).at(-1), { message: 'the tab has the keyboard in the new layout' }).toBe('tab focus');
  });

  for (const { title, clicks, end } of [
    { title: 'a tab that no slot shows has the keyboard once a slot shows it', clicks: false, end: ['window blur', 'tab focus'] },
    { title: 'a click in the window keeps the keyboard there when a slot shows the tab afterwards', clicks: true, end: [] },
  ])
    test(title, async () => {
      const leafId = await openTab();
      await (app as ElectronApplication).evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.getURL().startsWith('file:'))?.webContents.focus());
      await expect.poll(focusLog, { message: 'the contents of the window have the keyboard' }).toEqual(['window focus']);
      await invoke('browser_view_place', { leafId, bounds: { x: 0, y: 0, width: 0, height: 0 }, visible: false });
      await invoke('browser_view_focus', { leafId });
      if (clicks) await page.getByRole('textbox', { name: 'Filter', exact: true }).click();
      expect(await focusLog(), 'the window tells of no focus, because it has the keyboard already').toEqual(['window focus']);
      await invoke('browser_view_place', { leafId, bounds: { x: 300, y: 100, width: 400, height: 300 }, visible: true });
      expect(await placedWidths(), 'the view of the tab is in the slot').toEqual([400]);
      await expect.poll(focusLog, { message: 'who got the keyboard after the slot showed the tab' }).toEqual(['window focus', ...end]);
    });

  test('passes Cmd+Shift+T and Ctrl+T through to the page and opens no bar', async () => {
    await openTab();
    await sendToTab(['meta', 'shift']);
    await sendToTab(['control']);
    await expect.poll(async () => (await pageKeys()).length, { message: 'the page received both keys' }).toBe(2);
    const keys = await pageKeys();
    expect(keys[0], 'Cmd+Shift+T').toMatchObject({ meta: true, shift: true });
    expect(keys[1], 'Ctrl+T').toMatchObject({ ctrl: true });
    await expect(bar(), 'no bar').toBeHidden();
  });
});
