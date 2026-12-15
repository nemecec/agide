import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { AccessTestHook } from '../src/core/access/accessTestHook';
import { ACCESS_ITEM_ORIGIN } from '../src/core/access/types';
import type { Label } from '../src/core/import/types';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * A label that an agent proposes for its own session (0051 section 8.1), in the real app with hidden windows. The test raises the
 * request as the tool `session_label_add` does after it found no user text with the reference: through the test hook of the access
 * module (`__agideAccess`), which passes the call to the real `session.label` action of the module that owns the labels. The broker,
 * the inbox card, the label store and the chips of the tree row are the real ones.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'session', 'fixtures', 'fake-claude.mjs');
const FOLDER = 'Work';
const TITLE = 'Garden shed';
const FIRST = 'acme/web#42';
const SECOND = 'acme/web#43';
const chip = (key: string) => `PR ${key} · review`;

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;

interface Started {
  readonly folderId: string;
  readonly sessionId: string;
  readonly leafId: string;
}

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-label-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-label-cwd-'));
  app = await electron.launch({
    args: [MAIN],
    env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_CLAUDE_BIN: FAKE, AGIDE_SESSION_CWD: workdir, FAKE_CLAUDE_RECORD: join(userData, 'launches.jsonl') },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
});

test.afterEach(async () => {
  try {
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

function hook<K extends keyof AccessTestHook>(method: K, ...args: Parameters<AccessTestHook[K]>): Promise<ReturnType<AccessTestHook[K]>> {
  if (!app) throw new Error('the app is not running');
  return app.evaluate(
    (_electron, [name, params]) => {
      const target = (globalThis as unknown as Record<string, Record<string, (...values: unknown[]) => unknown>>)['__agideAccess'];
      if (target === undefined) throw new Error('no access test hook: the run is not hidden');
      return target[name as string]!(...(params as unknown[]));
    },
    [method, args] as const,
  ) as Promise<ReturnType<AccessTestHook[K]>>;
}

async function startSession(): Promise<Started> {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title: FOLDER });
  const session = await invoke<{ sessionId: string; leafId: string }>('session_create', { folderId: folder.id, title: TITLE });
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId: session.sessionId })).status, { message: 'the session is idle' }).toBe('idle');
  await showRow();
  return { folderId: folder.id, sessionId: session.sessionId, leafId: session.leafId };
}

const propose = (started: Started, ref: string): Promise<number> =>
  hook('raise', { sessionId: started.sessionId, folderId: started.folderId, action: 'session.label', target: { kind: 'session', id: started.sessionId, nodeId: started.leafId }, input: { ref, relation: 'review' } });

const callOf = (index: number) => hook('call', index);
const tree = () => page.getByRole('tree', { name: 'Task tree' });
const row = () => tree().getByRole('treeitem', { name: TITLE, exact: true });

async function showRow(): Promise<void> {
  const folder = tree().getByRole('treeitem', { name: FOLDER, exact: true });
  if (await folder.getAttribute('aria-expanded') === 'false') await folder.dblclick();
  await expect(row(), 'the session row is in the tree').toBeVisible();
}
const labelsOf = async (started: Started): Promise<Label[]> => (await invoke<{ labels: Label[] }>('session_labels_get', { sessionId: started.sessionId })).labels;

async function showInbox(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
}

async function openCard(): Promise<void> {
  await expect(page.getByTestId('inbox-row'), 'the proposal is an item in the list').toHaveCount(1);
  await page.getByTestId('inbox-row').first().click();
  await expect(page.getByTestId('access-request'), 'the card shows the access request').toBeVisible();
}

async function showTree(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '';
  });
  await page.reload();
  await expect(tree(), 'the window rendered again').toBeVisible();
  await showRow();
}

test('shows a proposed label as a card, adds it as the user with Allow once and shows the chip in the tree row', async () => {
  const started = await startSession();
  const index = await propose(started, FIRST);
  await showInbox();
  await openCard();

  await expect(page.getByTestId('inbox-message'), 'the item is app text').toHaveText(`${TITLE} proposes a label on its own session`);
  await expect(page.getByTestId('access-title'), 'the title line').toHaveText('The agent proposes a label on its own session.');
  await expect(page.getByTestId('access-label'), 'the reference and the relation').toHaveText(chip(FIRST));
  await expect(page.getByTestId('access-target'), 'the title of the session').toHaveText(TITLE);
  await expect(page.getByTestId('access-allow-once'), 'Allow once').toBeVisible();
  await expect(page.getByTestId('access-deny'), 'Deny').toBeVisible();
  await expect(page.getByTestId('access-allow-session'), 'no session scope').toHaveCount(0);
  await expect(page.getByTestId('access-allow-always'), 'no always scope').toHaveCount(0);
  await expect(page.getByTestId('access-open'), 'the link opens the session').toHaveText('Open session');
  expect(await labelsOf(started), 'no label while the request is open').toEqual([]);

  await page.getByTestId('access-allow-once').click();
  await expect.poll(() => callOf(index), { message: 'the waiting call returns the labels' }).toMatchObject({ done: true, value: { applied: true, labels: [{ refKey: FIRST, relation: 'review', addedBy: 'user' }] } });
  expect(await labelsOf(started), 'the label is the user\'s').toMatchObject([{ refKey: FIRST, relation: 'review', addedBy: 'user' }]);
  await showTree();
  await expect(row().getByText(chip(FIRST), { exact: true }), 'the chip is in the tree row').toBeVisible();
});

test('leaves no label when the card is denied', async () => {
  const started = await startSession();
  const index = await propose(started, FIRST);
  await showInbox();
  await openCard();
  await page.getByTestId('access-deny').click();
  await expect.poll(() => callOf(index), { message: 'the call returns the denial' }).toMatchObject({ done: true, value: { access: 'denied', reason: 'user' } });
  expect(await labelsOf(started), 'no label').toEqual([]);
  await showTree();
  await expect(row().getByText(chip(FIRST), { exact: true }), 'no chip').toHaveCount(0);
});

test('refreshes the tree row when the label is added while the tree is shown', async () => {
  const started = await startSession();
  const index = await propose(started, SECOND);
  const openRequest = async (): Promise<string | undefined> => {
    const { items } = await invoke<{ items: { id: string; origin: string }[] }>('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] });
    return items.find((item) => item.origin === ACCESS_ITEM_ORIGIN)?.id;
  };
  await expect.poll(openRequest, { message: 'the proposal is an item of the inbox' }).toBeDefined();
  await expect(row().getByText(chip(SECOND), { exact: true }), 'no chip before the decision').toHaveCount(0);
  await invoke('access_decide', { requestId: await openRequest(), decision: 'once' });
  await expect.poll(() => callOf(index), { message: 'the call returned' }).toMatchObject({ done: true, value: { applied: true } });
  await expect(row().getByText(chip(SECOND), { exact: true }), 'the change event brings the chip without a reload').toBeVisible();
});
