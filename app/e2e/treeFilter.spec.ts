import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { fakeGhEnvironment } from './fakeTools';
import { importFixture } from './importFixture';
import { flag, recordedLaunches } from './sessionMcp';

const jira = 'ABC-' + 123;
const pr = 'acme/web#42';
const mentioned = jira + ' · mentioned';
const review = 'PR ' + pr + ' · review';
const referenceField = 'Ticket or pull request';

let fixture: ReturnType<typeof importFixture>;
let app: ElectronApplication | undefined;
let page: Page;
const leafIds = new Map<string, string>();

const tree = () => page.getByRole('tree', { name: 'Task tree' });
const item = (name: string) => tree().getByRole('treeitem', { name, exact: true });
const textFilter = () => page.getByRole('textbox', { name: 'Filter', exact: true });
const refFilter = () => page.getByRole('textbox', { name: referenceField, exact: true });

async function invoke<T>(id: string, input: unknown): Promise<T> {
  const result = await page.evaluate(([command, payload]) =>
    (globalThis as unknown as { api: RendererApi }).api.invoke<T>(command, payload), [id, input] as const);
  if (!result.ok) throw new Error(id + ': ' + result.error.message);
  return result.value;
}

async function expectWholeTree() {
  for (const folder of ['Alpha', 'Beta']) await expect(item(folder)).toHaveAttribute('aria-expanded', 'true');
  for (const title of ['Fix login', 'Review upload', 'Plain chat']) await expect(item(title)).toBeVisible();
}

test.beforeEach(async () => {
  leafIds.clear();
  fixture = importFixture();
  app = await electron.launch({
    args: [join(import.meta.dirname, '..', 'out', 'main', 'index.js'), '--profile=default'],
    env: {
      ...fakeGhEnvironment(fixture.root).env,
      HOME: fixture.home,
      AGIDE_ROOT: fixture.data,
      AGIDE_HIDDEN: '1',
      AGIDE_SESSION_CWD: fixture.cwd,
      AGIDE_CLAUDE_BIN: join(import.meta.dirname, 'fixtures', 'fake-claude-login.mjs'),
      FAKE_CLAUDE_RECORD: fixture.launchesFile,
    },
  });
  page = await app.firstWindow();
  await expect(tree()).toBeVisible();
  // The setup folder of a new profile comes when the checks of the tools end. The focus event for its first step waits until the window has asked for the setup status too.
  await expect(item('Set up Default')).toBeVisible();
  const sessionIds: string[] = [];
  for (const [folder, titles] of [['Alpha', ['Fix login', 'Plain chat']], ['Beta', ['Review upload']]] as const) {
    const { id } = await invoke<{ id: string }>('ui_create_folder', { title: folder });
    for (const title of titles) {
      const { sessionId, leafId } = await invoke<{ sessionId: string; leafId: string }>('session_create', { folderId: id, cwd: fixture.cwd });
      sessionIds.push(sessionId);
      leafIds.set(title, leafId);
      await invoke('ui_rename_node', { nodeId: leafId, title });
    }
    if (await item(folder).getAttribute('aria-expanded') === 'false') await item(folder).dblclick();
  }
  await expect.poll(() => recordedLaunches(fixture.launchesFile).map(launch => flag(launch.args, '--session-id')),
    { message: 'The fake Claude CLI started each fixture session' }).toEqual(expect.arrayContaining(sessionIds));
  await expectWholeTree();
});

test.afterEach(async () => {
  try { await app?.close(); }
  finally {
    app = undefined;
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

async function openLabels(title: string) {
  await item(title).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Labels…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Labels', exact: true });
  await expect(dialog.getByText(title, { exact: true })).toBeVisible();
  return dialog;
}

async function addLabel(title: string, ref: string, relation: 'mentioned' | 'review', chip: string) {
  const dialog = await openLabels(title);
  await dialog.getByRole('textbox', { name: referenceField }).fill(ref);
  await dialog.getByRole('combobox', { name: 'Relation' }).click();
  const options = page.getByRole('listbox');
  await expect(options).toBeVisible();
  if (ref === jira) await expect(options.getByRole('option', { name: 'review', exact: true })).toHaveCount(0);
  await options.getByRole('option', { name: relation, exact: true }).click();
  await dialog.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(dialog.getByRole('listitem').getByText(chip + ' · added by you', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(item(title).getByText(chip, { exact: true })).toBeVisible();
}

async function expectOnly(folder: string, title: string) {
  await expect.poll(() => tree().getByRole('treeitem').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label'))),
    { message: 'The tree shows only the folder and its matching session' }).toEqual([folder, title]);
}

test('adds a Jira mention and a pull request review from the session menus', async () => {
  await addLabel('Fix login', jira, 'mentioned', mentioned);
  await addLabel('Review upload', pr, 'review', review);
});

test('Escape restores the open folders and the selected session after a title search', async () => {
  await item('Fix login').click();
  await expect(item('Fix login')).toHaveAttribute('aria-selected', 'true');
  const before = await tree().getByRole('treeitem').count();
  await textFilter().fill('upload');
  await expectOnly('Beta', 'Review upload');
  await textFilter().press('Escape');
  await expect(textFilter()).toHaveValue('');
  await expectWholeTree();
  await expect(tree().getByRole('treeitem')).toHaveCount(before);
  await expect(item('Fix login')).toHaveAttribute('aria-selected', 'true');
});

test('a title typed before the clicked session opens goes to the filter', async () => {
  // The request of the click waits until the filter has the keyboard, as on a slow machine.
  await page.evaluate(() => {
    const scope = globalThis as unknown as { api: RendererApi; __agideApi: RendererApi; sendClick: () => void };
    const { api } = scope;
    const sent = new Promise<void>((resolve) => { scope.sendClick = resolve; });
    scope.__agideApi = {
      ...api,
      invoke: async <O>(id: string, input?: unknown, requestId?: string) => {
        if (id === 'ui_focus_node') await sent;
        return api.invoke<O>(id, input, requestId);
      },
    };
  });
  await item('Fix login').click();
  await textFilter().focus();
  await page.evaluate(() => (globalThis as unknown as { sendClick: () => void }).sendClick());
  await expect(page.getByTestId('terminal-host').locator('.xterm-rows')).toContainText('fake-claude ready');
  await expect(textFilter()).toBeFocused();
  await page.keyboard.insertText('upload');
  await expectOnly('Beta', 'Review upload');
  await expect(textFilter()).toHaveValue('upload');
});

test('two quick clicks in the tree select the last row and leave a title search in place', async () => {
  await page.evaluate(() => {
    const scope = globalThis as unknown as { api: RendererApi; focused: string[] };
    scope.focused = [];
    scope.api.subscribe((event) => {
      if (event.type === 'ui.focus_node') scope.focused.push(event.nodeId);
    });
  });
  // Both clicks happen in one task, so the second request is sent before the focus event of the first one comes back.
  await tree().getByRole('treeitem').evaluateAll((rows, titles) => {
    for (const title of titles) rows.find(row => row.getAttribute('aria-label') === title)!.click();
  }, ['Plain chat', 'Fix login']);
  await textFilter().fill('upload');
  await expectOnly('Beta', 'Review upload');
  await expect(textFilter()).toHaveValue('upload');
  await textFilter().press('Escape');
  await expectWholeTree();
  await expect(item('Fix login')).toHaveAttribute('aria-selected', 'true');
  await expect(item('Plain chat')).toHaveAttribute('aria-selected', 'false');
  expect(await page.evaluate(() => (globalThis as unknown as { focused: string[] }).focused),
    'the two focus events follow the click order').toEqual([leafIds.get('Plain chat'), leafIds.get('Fix login')]);
});

test('filters by reference and relation and explains an invalid reference', async () => {
  await addLabel('Fix login', jira, 'mentioned', mentioned);
  await addLabel('Review upload', pr, 'review', review);
  const relations = page.getByRole('group', { name: 'Relation', exact: true });
  const reviewButton = relations.getByRole('button', { name: 'review', exact: true });
  await refFilter().fill(jira);
  await expect(reviewButton).toBeDisabled();
  await expectOnly('Alpha', 'Fix login');
  await refFilter().fill(pr);
  await expectOnly('Beta', 'Review upload');
  await reviewButton.click();
  await expect(reviewButton).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Filtering…', { exact: true })).toHaveCount(0);
  await expectOnly('Beta', 'Review upload');
  await textFilter().fill('login');
  await expect(tree().getByRole('treeitem')).toHaveCount(0);
  await textFilter().press('Escape');
  await expect(refFilter()).toHaveValue(pr);
  await expect(reviewButton).toHaveAttribute('aria-pressed', 'true');
  await expectOnly('Beta', 'Review upload');
  await textFilter().fill('upload');
  await refFilter().press('Escape');
  await expect(refFilter()).toHaveValue('');
  await expect(textFilter()).toHaveValue('upload');
  await expect(reviewButton).toHaveAttribute('aria-pressed', 'true');
  await expectOnly('Beta', 'Review upload');
  await textFilter().press('Escape');
  await relations.getByRole('button', { name: 'created', exact: true }).click();
  await expect(tree().getByRole('treeitem')).toHaveCount(0);
  await refFilter().fill('not a ref');
  await expect(refFilter()).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('Enter a Jira key or a pull request.', { exact: true })).toBeVisible();
  await relations.getByRole('button', { name: 'any', exact: true }).click();
  await expect(tree().getByRole('treeitem')).toHaveCount(0);
  await refFilter().fill('');
  await expectWholeTree();
});

test('removing a mention removes the chip and its reference match', async () => {
  await addLabel('Fix login', jira, 'mentioned', mentioned);
  const dialog = await openLabels('Fix login');
  await dialog.getByRole('button', { name: 'Remove ' + mentioned, exact: true }).click();
  await expect(dialog.getByRole('listitem')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(item('Fix login')).toBeVisible();
  await expect(item('Fix login').getByText(mentioned, { exact: true })).toHaveCount(0);
  await refFilter().fill(jira);
  await expect(tree().getByRole('treeitem')).toHaveCount(0);
});

test('creating a folder from the filtered tree clears the filter and shows the new folder', async () => {
  await textFilter().fill('upload');
  await expectOnly('Beta', 'Review upload');
  await item('Beta').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
  await expect(textFilter()).toHaveValue('');
  const rename = tree().getByRole('textbox', { name: 'Rename', exact: true });
  await rename.fill('Follow up');
  await rename.press('Enter');
  await expect(item('Follow up')).toBeVisible();
  await expectWholeTree();
});
