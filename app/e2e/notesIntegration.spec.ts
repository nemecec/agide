import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { connectAsSession, recordedLaunches, toolJson } from './sessionMcp';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * Notes in the real app (0044 section 4.15): the real module graph with the real access broker, hidden windows and the fake
 * CLI. An agent's call goes through the app MCP server as the launched session's would. The session row counts the notes that
 * link its leaf, and the card of an allowed removal of notes lists the copies and restores one.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'session', 'fixtures', 'fake-claude.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;
let client: Client | undefined;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-notes-int-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-notes-int-cwd-'));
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

async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = await page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value as T;
}

async function startSession(): Promise<{ folderId: string; sessionId: string; leafId: string }> {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title: 'Project' });
  const session = await invoke<{ sessionId: string; leafId: string }>('session_create', { folderId: folder.id, title: 'Worker' });
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId: session.sessionId })).status, { message: 'the session is idle' }).toBe('idle');
  return { folderId: folder.id, sessionId: session.sessionId, leafId: session.leafId };
}

test('counts the notes that link a session on its row and lists them in a popover', async () => {
  const started = await startSession();
  const folderRow = page.getByRole('treeitem', { name: 'Project', exact: true });
  if ((await folderRow.getAttribute('aria-expanded')) !== 'true') await folderRow.dblclick();
  const row = page.getByRole('treeitem', { name: /Worker/ });
  await expect(row, 'the session row is in the tree').toBeVisible();
  await expect(row.getByTestId('session-note-count'), 'no note links the session yet').toHaveCount(0);
  await invoke('note_create', { folderId: started.folderId, title: 'Plan', body: `# Plan\n\nSee [the worker](agide:node/${started.leafId}).\n` });
  await expect(row.getByTestId('session-note-count'), 'the new note is counted').toHaveText('1');
  await row.getByTestId('session-note-count').click();
  await expect(page.getByTestId('note-backlink'), 'the popover lists the note').toHaveText('Plan');
});

test('lists the copies of an agent\'s allowed removal on its card and restores one', async () => {
  const started = await startSession();
  const doomed = await invoke<{ id: string }>('ui_create_folder', { title: 'Doomed', parentId: started.folderId });
  await invoke('note_create', { folderId: doomed.id, title: 'Draft', body: '# Draft\n\nkeep me\n' });
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
  client = await connectAsSession(recordedLaunches(join(userData, 'launches.jsonl'))[0]!);
  const removal = client.callTool({ name: 'ui_remove_node', arguments: { nodeId: doomed.id } });
  await expect(page.getByTestId('inbox-row'), 'the removal waits on a card').toHaveCount(1);
  await page.getByTestId('inbox-row').first().click();
  await expect(page.getByTestId('restore-notes'), 'no copy before the removal ran').toHaveCount(0);
  await page.getByTestId('access-allow-once').click();
  expect(toolJson<{ removedIds: string[] }>(await removal).removedIds, 'the call removed the folder').toContain(doomed.id);
  await page.getByTestId('inbox-filter-done').click();
  await page.getByTestId('inbox-row').first().click();
  await expect(page.getByTestId('restore-note'), 'the card of the allowed removal lists the copy').toContainText('Draft');
  await page.getByTestId('restore-note-button').click();
  await expect(page.getByTestId('restore-note-done'), 'the row says where the note went').toContainText('nearest folder above');
});
