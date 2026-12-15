import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { attachNotesBackend, createNotesBackend, type NotesBackend } from './notesBackend';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The mount rows, the file view and the settings of 0044 in the app with hidden windows: a directory mounted from the folder's menu, its
 * rows drawn under the leaf, a file that another program adds, a Markdown file shown rendered and read-only, the read-write switch and
 * a save, a link out of the mount that is marked and does not open, the missing state and Re-link, the hidden files switch, a file that
 * does not open as text, a code file that goes to the file pane, and the watch tier line with its switch back to `live`. The mount
 * service runs in the test process over the in-memory file system and the page reaches it through `window.__agideApi`
 * (`notesBackend.ts`); the tree is the real one. Every click is a hit-tested click of the mouse; the keyboard only types. The
 * agent's `mount_read` and `mount_write` with their access cards run in i-notes' spec of the real app.
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');
const VAULT = '/home/ann/vault';

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: NotesBackend;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-mounts-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-mounts-cwd-'));
  backend = createNotesBackend();
  backend.fs.dir(VAULT);
  backend.fs.file(`${VAULT}/readme.md`, '# Read me\n\nsome text');
  backend.fs.dir(`${VAULT}/docs`);
  backend.fs.file(`${VAULT}/docs/a.md`, '# A');
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  await attachNotesBackend(page, backend);
});

test.afterEach(async () => {
  try {
    backend.close();
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(userData, workdir);
  }
});

const id = (testId: string): Locator => page.getByTestId(testId);
const item = (title: string): Locator => page.getByRole('treeitem', { name: title, exact: true });
const row = (path: string): Locator => page.locator(`[data-testid="mount-row"][data-path="${path}"]`);
const lines = (): Locator => page.locator('.monaco-editor .view-lines').first();

/** The mount "vault" in a new folder "Work", made through the dialog of the tree's menu. */
async function mounted(): Promise<string> {
  await page.getByTestId('tree-pane').click({ button: 'right', position: { x: 200, y: 400 } });
  await page.getByRole('menuitem', { name: 'New folder', exact: true }).click();
  const input = page.getByRole('textbox', { name: 'Rename' });
  await input.fill('Work');
  await input.press('Enter');
  backend.dialogs.state.answers.push(VAULT);
  await item('Work').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'New Mount', exact: true }).click();
  await expect(item('vault'), 'the mount is a leaf of the folder').toBeVisible();
  expect(backend.dialogs.state.calls.map((call) => call.dialog), 'one folder dialog opened').toEqual(['mount']);
  return backend.mounts.list({ folderId: null }, { kind: 'ui' })[0]!.id;
}

async function openSettings(): Promise<void> {
  await id('mount-settings').click();
  await expect(id('mount-settings-panel'), 'the settings popover opens').toBeVisible();
}

test('draws the rows of a mounted directory under its leaf, opens a directory, adds a file that another program creates and shows a Markdown file rendered and read-only', async () => {
  const mountId = await mounted();
  await expect(page.getByTestId('mount-row'), 'the folder first and then the file, hidden names left out').toHaveCount(2);
  await expect(row('docs'), 'the directory').toHaveAttribute('data-type', 'directory');
  await row('docs').click();
  await expect(row('docs/a.md'), 'a directory loads when it opens').toBeVisible();
  backend.writeMountFile(mountId, 'new.md', '# New');
  await expect(row('new.md'), 'a file that appears outside the app shows').toBeVisible();

  await row('readme.md').click();
  await expect(id('mount-file'), 'the file shows in the view of the leaf').toHaveAttribute('data-path', 'readme.md');
  await expect(id('note-preview').locator('h1'), 'rendered as Markdown').toHaveText('Read me');
  await expect(id('mount-file-readonly'), 'the mount is read-only').toBeVisible();
  await expect(id('mount-file-save'), 'there is nothing to save').toBeDisabled();
});

test('marks a link out of the mount and does not open it', async () => {
  backend.fs.dir('/home/ann/outside');
  backend.fs.file('/home/ann/outside/secret.md', 'secret');
  backend.fs.link(`${VAULT}/out.md`, '/home/ann/outside/secret.md');
  await mounted();
  await expect(row('out.md').getByTestId('mount-link-out'), 'the mark says that it points outside').toBeVisible();
  await row('out.md').click();
  await expect(id('mount-file'), 'nothing opened').toHaveCount(0);
  expect(backend.calls.filter((call) => call.command === 'mount_read'), 'the file behind the link was never read').toEqual([]);
});

test('lets the user switch a mount to read-write, edit a file and save it with the hash check', async () => {
  await mounted();
  await item('vault').click();
  await row('readme.md').click();
  await expect(id('mount-file')).toBeVisible();
  await openSettings();
  await id('mount-switch-write').click();
  await expect(item('vault').getByTestId('mount-chip-read-write'), 'the tree row shows the chip').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(id('mount-file-readonly'), 'the file is editable now').toHaveCount(0);
  await id('note-view-source').click();
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type('\nadded');
  await expect(id('mount-file-dirty'), 'the change is marked').toBeVisible();
  expect(backend.fs.read(`${VAULT}/readme.md`), 'nothing is saved by itself').toBe('# Read me\n\nsome text');
  await id('mount-file-save').click();
  await expect(id('mount-file-dirty'), 'clean after the save').toHaveCount(0);
  expect(backend.fs.read(`${VAULT}/readme.md`), 'the file holds the edit').toBe('# Read me\n\nsome text\nadded');
});

test('stores the edits of a read-write file when another file is picked', async () => {
  const mountId = await mounted();
  await item('vault').click();
  backend.mounts.setMode(mountId, 'read_write');
  await row('readme.md').click();
  await id('note-view-source').click();
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type(' mine');
  await expect(id('mount-file-dirty'), 'the change is marked').toBeVisible();
  await row('docs').click();
  await row('docs/a.md').click();
  await expect(id('mount-file-name'), 'the other file shows').toHaveText('docs/a.md');
  expect(backend.fs.read(`${VAULT}/readme.md`), 'the edits were stored when the file was left').toBe('# Read me\n\nsome text mine');
});

test('says that edits cannot be saved once the mount is read-only again, and keeps them in the editor', async () => {
  const mountId = await mounted();
  await item('vault').click();
  backend.mounts.setMode(mountId, 'read_write');
  await row('readme.md').click();
  await id('note-view-source').click();
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type(' mine');
  backend.mounts.setMode(mountId, 'read');
  await expect(id('mount-file-unsaved-readonly'), 'the notice about the changes that cannot be saved').toBeVisible();
  await expect(id('mount-file-save'), 'Save is off').toBeDisabled();
  await expect(lines(), 'the text stays').toContainText('some text mine');
  expect(backend.fs.read(`${VAULT}/readme.md`), 'nothing was written').toBe('# Read me\n\nsome text');
});

test('shows the conflict banner when the file changes on disk under unsaved edits', async () => {
  const mountId = await mounted();
  await item('vault').click();
  backend.mounts.setMode(mountId, 'read_write');
  await row('readme.md').click();
  await id('note-view-source').click();
  await page.locator('.monaco-editor').first().click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type(' mine');
  backend.writeMountFile(mountId, 'readme.md', '# Read me\n\nsome other text');
  await expect(id('note-conflict'), 'both sides changed the last line').toBeVisible();
  await id('note-conflict-reload').click();
  await expect(lines(), 'Reload takes the text on disk').toContainText('some other text');
});

test('shows a missing root with Re-link, and the rows again once the mount is re-linked', async () => {
  const mountId = await mounted();
  backend.fs.rename(VAULT, '/home/ann/moved');
  await backend.mounts.checkRoot(mountId);
  await expect(id('mount-state'), 'the root is missing').toContainText('Missing');
  await expect(item('vault').getByTestId('mount-chip-state'), 'the tree row says so').toHaveText('missing');
  await expect(page.getByTestId('mount-row'), 'no entries are shown').toHaveCount(0);
  backend.dialogs.state.answers.push('/home/ann/moved');
  await id('mount-relink').click();
  await expect(row('readme.md'), 'the entries are back').toBeVisible();
  await expect(id('mount-state'), 'the state row is gone').toHaveCount(0);
});

test('lists hidden names only while the switch is on', async () => {
  backend.fs.file(`${VAULT}/.env`, 'KEY=1');
  await mounted();
  await item('vault').click();
  await expect(row('readme.md')).toBeVisible();
  await expect(row('.env'), 'a hidden name is not listed').toHaveCount(0);
  await row('readme.md').click();
  await openSettings();
  await id('mount-switch-hidden').click();
  await expect(row('.env'), 'it is listed with the switch on').toBeVisible();
  await expect(row('.env'), 'and marked as hidden').toHaveAttribute('data-hidden', 'true');
});

test('shows the metadata of a file that does not open as text and asks Finder to show it', async () => {
  backend.fs.file(`${VAULT}/pic.png`, 'a\u0000b');
  await mounted();
  await row('pic.png').click();
  await expect(id('mount-meta'), 'the metadata view').toContainText('This file is not text');
  await expect(id('mount-meta-name')).toHaveText('pic.png');
  await id('mount-meta-reveal').click();
  await expect.poll(() => backend.dialogs.state.reveals, 'Finder was asked to show the file').toEqual([`${VAULT}/pic.png`]);
  expect(backend.dialogs.state.calls.filter((call) => call.dialog !== 'mount'), 'no program was started').toEqual([]);
});

test('sends a code file to the file pane', async () => {
  backend.fs.file(`${VAULT}/main.ts`, 'export const x = 1;\n');
  await mounted();
  await row('main.ts').click();
  await expect(id('file-pane'), 'the file pane opens next to the surface').toBeVisible();
});

test('says how fast a big mount updates and returns to the live tier when files are removed', async () => {
  for (let directory = 0; directory < 12; directory += 1) {
    backend.fs.dir(`${VAULT}/d${String(directory)}`);
    for (let file = 0; file < 100; file += 1) backend.fs.file(`${VAULT}/d${String(directory)}/f${String(file)}.txt`, 'x');
  }
  const mountId = await mounted();
  await item('vault').click();
  await backend.mounts.rescan(mountId);
  await row('readme.md').click();
  await openSettings();
  await expect(id('mount-tier-line'), 'more than a thousand entries: the relaxed tier').toContainText('updates every few seconds');
  await expect(id('mount-tier-line')).toContainText('1,2');
  for (let directory = 4; directory < 12; directory += 1) backend.fs.remove(`${VAULT}/d${String(directory)}`);
  await backend.mounts.rescan(mountId);
  await expect(id('mount-tier-line'), 'below nine tenths of the limit: live again').toContainText('updates within a moment');
});
