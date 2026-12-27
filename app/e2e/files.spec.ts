import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { attachFilesBackend, createFilesBackend, type FilesBackend } from './filesBackend';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * The file pane of 0047 in the app with hidden windows: the browser of a worktree root, a file opened into the editor, a save
 * with the hash check, the banner of a change on disk, and the read-only turn when the agent starts, with the save refused by
 * the service. The file service runs in the test process: the real Node service over the in-memory file system, reached by the
 * page through `window.__agideApi` (`filesBackend.ts`), so the real main process never sees these roots. The refusal of a save in
 * main for a real swarm and a real worktree agent is a case of i-editor's `editor.spec.ts`, as is the entry "Open files" of the
 * tree menu (the unit tests of `swarmMenu` cover its handler). The editor is Monaco, so text is typed with the keyboard and read
 * back from the backend's disk. Written with the build of w-files; it needs the editor of w-monaco to be built.
 */
const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'swarm', 'fixtures', 'fake-claude-stream.mjs');

const FILES = {
  'src/a.ts': 'export const a = 1;\n',
  'src/b.ts': 'export const b = 2;\n',
  'README.md': '# Title\n',
  '.env': 'KEY=1\n',
  '.git/config': '[core]\n',
  'data.bin': 'a\u0000b',
};

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let backend: FilesBackend | undefined;

function writeLayout(root: unknown): void {
  const pane = (type: string, config: object = {}) => ({ type, version: '^1', configVersion: 1, config });
  const document = {
    schemaVersion: 1,
    revision: 1,
    id: 'files-e2e',
    title: 'files-e2e',
    instances: { tree: pane('agide/tree'), files: pane('agide/file', { root }) },
    arrangement: { split: 'row', children: [{ size: 1, tabs: { panes: ['tree'], active: 'tree' } }, { size: 3, tabs: { panes: ['files'], active: 'files' } }] },
  };
  mkdirSync(join(userData, 'layouts'), { recursive: true });
  writeFileSync(join(userData, 'layouts', 'files-e2e.json'), JSON.stringify(document));
}

async function start(runState: 'done' | 'running' = 'done'): Promise<FilesBackend> {
  userData = mkdtempSync(join(tmpdir(), 'agide-files-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-files-cwd-'));
  app = await electron.launch({ args: [MAIN], env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_SESSION_CWD: workdir, AGIDE_CLAUDE_BIN: FAKE } });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
  backend = createFilesBackend({ files: FILES, runState });
  await attachFilesBackend(page, backend);
  writeLayout(backend.root);
  const switched = await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke('layout_switch', { layoutId: 'files-e2e' }));
  expect(switched, 'the app reads the layout file').toMatchObject({ ok: true });
  await expect(page.getByTestId('file-pane'), 'the file pane is shown').toBeVisible();
  return backend;
}

test.afterEach(async () => {
  try {
    backend?.close();
    backend = undefined;
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(userData, workdir);
  }
});

const id = (testId: string) => page.getByTestId(testId);
const entry = (path: string) => page.locator(`[data-testid="file-entry"][data-path="${path}"]`);

/** Types at the end of the open file; the editor is Monaco, which reads the keyboard. */
async function typeAtEnd(text: string): Promise<void> {
  await id('file-editor').locator('.monaco-editor').first().click();
  await page.keyboard.press('Meta+ArrowDown');
  await page.keyboard.type(text);
}

test('browses the worktree, hides dot files until the switch is on, and shows a file that is not text without an editor', async () => {
  await start();
  await expect(id('file-root'), 'the root is named by its agent').toHaveText('Worktree of worker');
  await expect(page.locator('[data-testid="file-entry"]'), 'directories first, no hidden file, no .git').toHaveText(['src', 'data.bin', 'README.md']);
  await id('file-show-hidden').click();
  await expect(entry('.env'), 'the hidden file appears with the switch on').toBeVisible();
  await expect(entry('.git'), 'the repository directory is never listed').toHaveCount(0);
  await entry('data.bin').click();
  await expect(id('file-unavailable'), 'a binary file gets the metadata view').toContainText('This file is not text');
  await expect(id('file-editor'), 'and no editor').toHaveCount(0);
});

test('opens a file, saves an edit with the hash check, and records the edit for the review', async () => {
  const files = await start();
  await entry('src').click();
  await entry('src/a.ts').click();
  await expect(id('file-open'), 'the file opens').toHaveAttribute('data-path', 'src/a.ts');
  await expect(id('file-dirty'), 'clean at the start').toHaveCount(0);
  await typeAtEnd('// edited\n');
  await expect(id('file-dirty'), 'the change is marked').toBeVisible();
  await id('file-save').click();
  await expect(id('file-dirty'), 'clean after the save').toHaveCount(0);
  expect(files.onDisk('src/a.ts'), 'the file holds the edit').toBe('export const a = 1;\n// edited\n');
  expect(files.userEdits().map((edit) => edit.path), 'the review sees one user edit').toEqual(['src/a.ts']);
});

test('shows the banner when the file changes on disk under unsaved edits, and Reload takes the disk text', async () => {
  const files = await start();
  await entry('src').click();
  await entry('src/a.ts').click();
  await expect(id('file-open')).toBeVisible();
  await typeAtEnd('// mine\n');
  files.changeOnDisk('src/a.ts', 'export const a = 99;\n');
  await expect(page.locator('[data-testid="file-banner"][data-kind="conflict"]'), 'the conflict banner').toBeVisible();
  await id('file-save').click();
  await expect(page.locator('[data-testid="file-banner"][data-kind="conflict"]'), 'a save with the old hash is a conflict, not an overwrite').toBeVisible();
  expect(files.onDisk('src/a.ts'), 'the other writer stays on disk').toBe('export const a = 99;\n');
  await page.getByTestId('file-banner').getByRole('button', { name: 'Reload' }).click();
  await expect(page.locator('[data-testid="file-banner"][data-kind="conflict"]'), 'the banner is gone after Reload').toHaveCount(0);
  await expect(id('file-dirty'), 'and the buffer is the disk text').toHaveCount(0);
});

test('turns read-only when the agent starts, keeps the unsaved edits, and the service refuses the save', async () => {
  const files = await start();
  await entry('src').click();
  await entry('src/a.ts').click();
  await expect(id('file-open')).toBeVisible();
  await typeAtEnd('// mine\n');
  files.setRunState('running');
  const banner = page.locator('[data-testid="file-banner"][data-kind="agent_working"]');
  await expect(banner, 'the banner of a changed buffer while the agent works').toContainText('save them after it stops');
  await expect(id('file-save'), 'no save while the agent works').toBeDisabled();
  const refused = await page.evaluate(
    (root) => (globalThis as unknown as { __agideApi: RendererApi }).__agideApi.invoke('file_write', { root, path: 'src/a.ts', text: 'late\n', expectedSha256: 'a'.repeat(64) }),
    files.root,
  );
  expect(refused, 'the service refuses a write whatever the pane shows').toMatchObject({ ok: false, error: { code: 'refused', details: { reason: 'agent_working' } } });
  expect(files.onDisk('src/a.ts'), 'the file is as the agent left it').toBe('export const a = 1;\n');
  files.setRunState('done');
  await expect(banner, 'the banner goes when the agent stops').toHaveCount(0);
  await expect(id('file-save'), 'the edits can be saved now').toBeEnabled();
});

test('opens read-only while the agent works and writable after it stops', async () => {
  const files = await start('running');
  await entry('src').click();
  await entry('src/a.ts').click();
  await expect(page.locator('[data-testid="file-banner"][data-kind="read_only"]'), 'read-only with its reason').toHaveAttribute('data-reason', 'agent_working');
  files.setRunState('done');
  await expect(page.locator('[data-testid="file-banner"]'), 'no banner after the agent stopped').toHaveCount(0);
});

test('keeps unsaved text when the layout changes around the pane, and when the pane leaves the layout and comes back', async () => {
  const files = await start();
  await entry('src').click();
  await entry('src/a.ts').click();
  await expect(id('file-open')).toBeVisible();
  await typeAtEnd('// mine\n');
  await expect(id('file-dirty')).toBeVisible();
  await id('file-open').evaluate((element) => element.setAttribute('data-before', ''));
  const change = (patch: readonly object[]) =>
    page.evaluate(async (operations) => {
      const { api } = globalThis as unknown as { api: RendererApi };
      const view = await api.invoke<{ layoutId: string; revision: number }>('layout_get', {});
      if (!view.ok) return view;
      return api.invoke('layout_apply', { layoutId: view.value.layoutId, expectedRevision: view.value.revision, patch: operations });
    }, patch);
  const place = (panes: readonly string[]) => ({ op: 'replace', path: '/arrangement/children/1/tabs', value: { panes, active: panes[0] } });
  const instance = (type: string, config: object) => ({ type, version: '^1', configVersion: 1, config });

  expect(await change([{ op: 'add', path: '/instances/tasks', value: instance('agide/tasks', {}) }, place(['files', 'tasks'])]), 'another pane joins the layout').toMatchObject({ ok: true });
  await expect(page.locator('[data-pane-tab="tasks"]'), 'the other pane shows its tab').toBeVisible();
  await expect(page.locator('[data-testid="file-open"][data-before]'), 'the file pane is the same one').toHaveCount(1);
  await expect(id('file-dirty'), 'with its unsaved text').toBeVisible();

  expect(await change([{ op: 'remove', path: '/instances/files' }, place(['tasks'])]), 'the file pane leaves the layout').toMatchObject({ ok: true });
  await expect(id('file-pane'), 'no file pane is shown').toHaveCount(0);
  expect(await change([{ op: 'add', path: '/instances/files', value: instance('agide/file', { root: files.root }) }, place(['files', 'tasks'])]), 'the file pane comes back').toMatchObject({ ok: true });
  await expect(id('file-open'), 'on the file that it showed').toHaveAttribute('data-path', 'src/a.ts');
  await expect(page.locator('[data-testid="file-open"][data-before]'), 'in a pane that is mounted again').toHaveCount(0);
  await expect(id('file-dirty'), 'the text is there and unsaved').toBeVisible();
  await id('file-save').click();
  await expect(id('file-dirty')).toHaveCount(0);
  expect(files.onDisk('src/a.ts')).toBe('export const a = 1;\n// mine\n');
});
