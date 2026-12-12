import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { FileProfileStore } from '../src/core/profile/index';
import type { ImportCandidate } from '../src/core/import/types';
import type { RendererApi } from '../src/shared/ipc';
import { fakeGhEnvironment } from './fakeTools';
import { recordedLaunches } from './sessionMcp';
import { importFixture } from './importFixture';

let fixture: ReturnType<typeof importFixture>;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(async () => {
  fixture = importFixture();
  app = await electron.launch({
    args: [join(import.meta.dirname, '..', 'out', 'main', 'index.js'), '--profile=default'],
    env: { ...fakeGhEnvironment(fixture.root).env, HOME: fixture.home, AGIDE_ROOT: fixture.data, AGIDE_HIDDEN: '1',
      FAKE_CLAUDE_RECORD: fixture.launchesFile, AGIDE_SESSION_CWD: fixture.cwd,
      AGIDE_CLAUDE_BIN: join(import.meta.dirname, 'fixtures', 'fake-claude-login.mjs') },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' })).toBeVisible();
});

test.afterEach(async () => {
  try { await app?.close(); }
  finally { app = undefined; rmSync(fixture.root, { recursive: true, force: true }); }
});

async function openDialog() {
  await page.getByRole('treeitem').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Import sessions…' }).click();
  return page.getByRole('dialog', { name: 'Import sessions' });
}

test('filters sources and imports a resumable fork, then forgets its history', async () => {
  fixture.setTargetLogin();
  const dialog = await openDialog();
  const row = dialog.getByRole('checkbox', { name: fixture.title, exact: true });
  const archived = dialog.getByRole('checkbox', { name: 'Archived desktop', exact: true });
  const sources = dialog.getByRole('region', { name: 'Sources' }).getByRole('checkbox');
  await expect.poll(() => sources.count()).toBe(3);
  for (const source of await sources.all()) await expect(source).toBeChecked();
  const secondary = dialog.getByRole('checkbox', { name: /secondary/ });
  await secondary.click();
  await expect(dialog.getByRole('checkbox', { name: 'Plan changes' })).toHaveCount(0);
  await secondary.click();
  await expect(dialog.getByRole('checkbox', { name: 'Plan changes' })).toBeVisible();
  await expect(archived).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: 'Hide archived desktop sessions' }).click();
  await expect(archived).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: 'Empty desktop' })).toBeDisabled();
  const search = dialog.getByLabel('Search titles');
  await search.fill('rEvIeW');
  await search.press('Enter');
  await expect(archived).toHaveCount(0);
  await expect(row).toBeVisible();
  await dialog.getByRole('button', { name: 'Select shown' }).click();
  await expect(row).toBeChecked();
  await dialog.getByText('Import mode', { exact: true }).click();
  await expect(dialog.getByRole('checkbox', { name: 'Continue the same session' })).toBeDisabled();
  const warnings = dialog.getByRole('region', { name: 'Preview warnings' });
  await expect(warnings).toContainText('two minutes');
  await expect(warnings).toContainText('The source folder is signed in as ' + fixture.email);
  await expect(warnings).toContainText('The target is signed in as ' + fixture.login);
  await dialog.getByRole('button', { name: 'Import 1 session', exact: true }).click();
  await expect(dialog.getByRole('region', { name: 'Import jobs' })).toContainText('imported');
  await expect(row).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: 'Hide sessions already imported' }).click();
  await expect(row).toBeVisible();
  await expect(dialog.getByText('Import history (1)')).toBeVisible();
  await row.check();
  await dialog.getByRole('button', { name: 'Import 1 session', exact: true }).click();
  await expect(dialog.getByText('1 of these has an earlier import. Import again?')).toBeVisible();
  await dialog.getByRole('button', { name: 'Clear selection' }).click();
  await dialog.getByText('Imported before', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Forget' }).click();
  await expect(dialog.getByRole('button', { name: 'Forget' })).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: 'Hide sessions already imported' }).click();
  await expect(row).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText(fixture.email)).toHaveCount(0);
  const folder = page.getByRole('treeitem', { name: 'Imported', exact: true });
  if (await folder.getAttribute('data-expanded') === 'false') await folder.dblclick();
  await expect(page.getByRole('treeitem', { name: fixture.title, exact: true })).toBeVisible();
  const sessions = await page.evaluate(() => (globalThis as unknown as { api: RendererApi }).api.invoke<{ id: string; title: string; status: string }[]>('session_list', {}));
  const child = sessions.ok && sessions.value.find(s => s.title === fixture.title);
  expect(child).toMatchObject({ status: 'exited' });
  if (!child) throw new Error('The imported session is missing.');
  expect(child.id).not.toBe(fixture.id);
  await page.getByRole('treeitem', { name: fixture.title, exact: true }).click();
  await expect(page.getByTestId('terminal-status')).toHaveAttribute('data-status', 'exited');
  await page.getByRole('button', { name: 'Resume', exact: true }).click();
  const forkArgs = ['--resume', fixture.id, '--fork-session', '--session-id', child.id];
  await expect.poll(() => recordedLaunches(fixture.launchesFile).some(({ args }) => {
    const start = args.indexOf('--resume');
    return start >= 0 && forkArgs.every((arg, i) => args[start + i] === arg);
  })).toBe(true);
  await expect(page.getByTestId('terminal-status')).toHaveAttribute('data-status', 'idle');
});

test('adds a place through the directory picker, disables it and removes it', async () => {
  const dialog = await openDialog();
  await dialog.getByRole('button', { name: 'Places…' }).click();
  await app!.evaluate((_electron, path) => (globalThis as unknown as { __agideDialogs: { answers: string[] } }).__agideDialogs.answers.push(path), fixture.extra);
  await dialog.getByRole('button', { name: 'Add folder…' }).click();
  const added = dialog.getByRole('checkbox', { name: 'Added place' });
  await expect(added).toBeVisible();
  const place = dialog.getByRole('group', { name: 'Places' }).getByRole('checkbox', { name: /extra/ });
  await place.click();
  await expect(added).toHaveCount(0);
  await place.click();
  await expect(added).toBeVisible();
  await dialog.getByRole('group', { name: 'Places' }).locator('.import-line').filter({ hasText: fixture.extra }).getByRole('button', { name: 'Remove' }).click();
  await expect(place).toHaveCount(0);
  await expect(added).toHaveCount(0);
});

test('cancels a scan before its first page arrives', async () => {
  type ScanHooks = { waiting?: boolean; beforeCandidateScan?: (signal?: AbortSignal) => Promise<void> };
  await app!.evaluate(() => {
    const hooks = (globalThis as unknown as { __agideTestHooks: ScanHooks }).__agideTestHooks;
    hooks.beforeCandidateScan = async signal => {
      delete hooks.beforeCandidateScan;
      hooks.waiting = true;
      if (signal && !signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    };
  });
  await page.evaluate(() => {
    const host = globalThis as unknown as { api: RendererApi; __agideApi: RendererApi; scanError?: string };
    host.__agideApi = { ...host.api, async invoke<T>(id: string, input?: unknown, requestId?: string) {
      const result = await host.api.invoke<T>(id, input, requestId);
      if (id === 'import_candidates' && !result.ok) host.scanError = result.error.message;
      return result;
    } };
  });
  const dialog = await openDialog();
  await expect.poll(() => app!.evaluate(() => (globalThis as unknown as { __agideTestHooks: ScanHooks }).__agideTestHooks.waiting)).toBe(true);
  await dialog.getByRole('button', { name: 'Cancel scan' }).click();
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { scanError?: string }).scanError)).toBe('Import cancelled.');
  await expect(dialog.getByText('Scan cancelled.', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: fixture.title, exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Scan again' }).click();
  await expect(dialog.getByRole('checkbox', { name: fixture.title, exact: true })).toBeVisible();
});

test('refuses an unavailable target in the select and at enqueue', async () => {
  const store = new FileProfileStore({ root: fixture.data, ownerId: 'default' });
  const other = store.create({ name: 'Remote', colour: store.get('default')!.colour, settings: { isolation: { provider: 'ssh' } } });
  const dialog = await openDialog();
  await dialog.getByRole('combobox', { name: 'Import into profile' }).click();
  await expect(page.getByRole('option', { name: /Remote.*ssh/ })).toBeDisabled();
  await page.keyboard.press('Escape');
  const refused = await page.evaluate(async ({ id, targetProfileId }) => {
    const api = (globalThis as unknown as { api: RendererApi }).api;
    const sources = await api.invoke<{ sources: { sourceId: string }[] }>('import_sources', {});
    if (!sources.ok) throw new Error('Could not read the sources.');
    const candidates = await api.invoke<{ items: ImportCandidate[] }>('import_candidates', {
      sourceIds: sources.value.sources.map(s => s.sourceId), hideImported: true, hideArchived: true,
    });
    const row = candidates.ok && candidates.value.items.find(r => r.sessionId === id);
    if (!row) throw new Error('The fixture session is missing.');
    return api.invoke('import_run', { targetProfileId, mode: 'fork', items: [{ sessionId: id, sourceId: row.sourceId }] });
  }, { id: fixture.id, targetProfileId: other.id });
  expect(refused).toMatchObject({ ok: false, error: { message: 'unavailable_target' } });
});

test('offers a new folder for another profile and keeps its external-source job out of local history', async () => {
  const store = new FileProfileStore({ root: fixture.data, ownerId: 'default' });
  store.create({ name: 'Other', colour: store.get('default')!.colour });
  const dialog = await openDialog();
  await dialog.getByRole('combobox', { name: 'Import into profile' }).click();
  await page.getByRole('option', { name: 'Other', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Open profile Other' })).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Put into folder' }).click();
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.getByRole('option', { name: 'New folder…' }).click();
  const candidate = dialog.getByRole('checkbox', { name: fixture.title, exact: true });
  await candidate.check();
  await dialog.getByRole('button', { name: 'Import 1 session', exact: true }).click();
  await expect(dialog.getByRole('region', { name: 'Import jobs' })).toBeVisible();
  await expect(candidate).toHaveCount(0);
  await dialog.getByText('Imported before', { exact: true }).click();
  await expect(dialog.getByText('No imports on this page.')).toBeVisible();
});
