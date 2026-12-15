import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { accessDismissTitle, CALL_ENDED_HINT } from '../src/core/access/accessCard';
import type { AccessTestHook, RaiseInput } from '../src/core/access/accessTestHook';
import type { FakeAccessLog, FakeAccessOptions } from '../src/core/access/fakeAccessAction';
import { ACCESS_ITEM_ORIGIN, accessNoticeLine, type AccessAction, type AccessDetail, type AccessGrant, type AccessRequestRecord } from '../src/core/access/types';
import type { RendererApi } from '../src/shared/ipc';
import { removeTrees } from '../src/core/fixtures/tempTrees';

/**
 * Access requests from the card (0043 sections 4.9 and 4.10) in the real app with hidden windows. The owners of notes and mounts
 * are replaced by a fake action through the test hook of the access module (`__agideAccess`, hidden runs only); a test raises
 * the request as an agent's tool call would and reads what the call returned. The broker, the inbox item, the card, the grants
 * chip and the notice planner are the real ones. The fake CLI echoes every line typed into it, so a typed notice shows in its terminal.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'session', 'fixtures', 'fake-claude.mjs');

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-access-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-access-cwd-'));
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

/** Calls the access test hook in the main process. */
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

const fake = (action: AccessAction, options: FakeAccessOptions = {}) => hook('fake', action, options);
const log = async (action: AccessAction): Promise<FakeAccessLog> => (await hook('log', action)) ?? { performed: [], always: [], ended: [] };

interface Started {
  readonly folderId: string;
  readonly sessionId: string;
  readonly leafId: string;
}

async function startSession(title = 'Project'): Promise<Started> {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title });
  const session = await invoke<{ sessionId: string; leafId: string }>('session_create', { folderId: folder.id });
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId: session.sessionId })).status, { message: 'the session is idle' }).toBe('idle');
  return { folderId: folder.id, sessionId: session.sessionId, leafId: session.leafId };
}

const raise = (started: Started, action: AccessAction, options: Partial<RaiseInput> = {}): Promise<number> =>
  hook('raise', { sessionId: started.sessionId, folderId: started.folderId, action, target: { kind: action.startsWith('note') ? 'note' : 'mount', id: `${action}-target`, nodeId: started.leafId }, input: { path: 'a.md' }, ...options });

const callOf = async (index: number): Promise<{ done: boolean; value?: unknown }> => hook('call', index);

async function showInbox(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
}

async function openCard(): Promise<void> {
  await expect(page.getByTestId('inbox-row'), 'the request is an item in the list').toHaveCount(1);
  await page.getByTestId('inbox-row').first().click();
  await expect(page.getByTestId('access-request'), 'the card shows the access request').toBeVisible();
}

/** Leaves the inbox and shows the terminal of the session. */
async function showSession(started: Started): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '';
  });
  await page.reload();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered again').toBeVisible();
  await invoke('ui_focus_node', { nodeId: started.leafId });
  await expect(page.getByTestId('terminal-pane'), 'the session shows its terminal').toBeVisible();
}

const requestOf = async (): Promise<{ record: AccessRequestRecord; detail: AccessDetail }> => {
  const { items } = await invoke<{ items: { id: string; origin: string }[] }>('inbox_list', { states: ['new', 'seen', 'snoozed', 'done'] });
  return invoke('access_request_get', { requestId: items.find((item) => item.origin === ACCESS_ITEM_ORIGIN)?.id });
};

test('shows the request as app text with the detail as plain text, and answers the waiting call with Allow once', async () => {
  const started = await startSession();
  await fake('note.change', { detail: { targetTitle: 'Plan ‮gnp.exe <b>bold</b>', path: 'notes/\u0007plan.md', diff: { before: 'keep\nold <i>line</i>', after: 'keep\nnew line', revision: 3 } } });
  const index = await raise(started, 'note.change');
  await showInbox();
  await openCard();

  await expect(page.getByTestId('inbox-message'), 'the message is app text with the session title and no target').toHaveText('Claude session asks to change a note');
  await expect(page.getByTestId('access-title'), 'the title line is app text').toHaveText('The agent asks to change this note.');
  await expect(page.getByTestId('access-target'), 'the bidi override shows as an escape and the markup as text').toHaveText('Plan \\u{202E}gnp.exe <b>bold</b>');
  await expect(page.getByTestId('access-target').locator('b'), 'no element comes from agent text').toHaveCount(0);
  await expect(page.getByTestId('access-path'), 'a control character shows as an escape').toHaveText('notes/\\u{0007}plan.md');
  await expect(page.getByTestId('access-diff').locator('[data-line="removed"]'), 'the removed line').toHaveText('- old <i>line</i>');
  await expect(page.getByTestId('access-diff').locator('[data-line="added"]'), 'the added line').toHaveText('+ new line');
  await expect(page.getByTestId('access-diff').locator('i'), 'no element in the diff').toHaveCount(0);
  await expect(page.getByTestId('inbox-answer-note'), 'no notice that the card cannot answer: this card answers').toHaveCount(0);
  await expect(page.getByTestId('inbox-answer-in-session'), 'no button that sends the user to the session to answer').toHaveCount(0);
  await expect(page.getByTestId('inbox-done'), 'the dismiss button says that it denies').toHaveText('Dismiss and deny');
  await expect(page.getByTestId('inbox-done'), 'its title says what a dismissal does').toHaveAttribute('title', accessDismissTitle({ action: 'note.change' }));

  await page.getByTestId('access-allow-once').click();
  await expect.poll(() => callOf(index), { message: 'the waiting call returns the result of the action' }).toMatchObject({ done: true, value: { fake: 'note.change' } });
  expect((await log('note.change')).performed.length, 'the action ran once').toBe(1);
  await expect(page.getByTestId('inbox-row'), 'the answered item leaves the open list').toHaveCount(0);
});

test('gives a session grant from the card, shows it in the session bar and revokes it there', async () => {
  const started = await startSession();
  await fake('note.read', { detail: { targetTitle: 'Plan' } });
  const index = await raise(started, 'note.read');
  await showInbox();
  await openCard();
  await expect(page.getByTestId('access-session-hint'), 'the card says what the session scope lets the session do').toContainText('Later reads of this note');
  await page.getByTestId('access-allow-session').click();
  await expect.poll(() => callOf(index), { message: 'the read ran in the call' }).toMatchObject({ done: true, value: { fake: 'note.read' } });
  expect((await invoke<AccessGrant[]>('access_grants_list', { sessionId: started.sessionId })).map((grant) => [grant.action, grant.effect]), 'the session holds a grant').toEqual([['note.read', 'allow']]);

  await showSession(started);
  const chip = page.getByTestId('access-grants-chip');
  await expect(chip, 'the session bar shows the grant').toHaveText('Access: 1');
  await chip.click();
  await expect(page.getByTestId('access-grant'), 'the popover lists the grant').toHaveCount(1);
  await page.getByTestId('access-grant-revoke').click();
  await expect(chip, 'the chip goes with the last grant').toHaveCount(0);
  expect(await invoke<AccessGrant[]>('access_grants_list', { sessionId: started.sessionId }), 'no grant is left').toEqual([]);
});

test('changes the target setting with Allow always and adds no grant', async () => {
  const started = await startSession();
  await fake('note.read', { detail: { targetTitle: 'Plan' } });
  const index = await raise(started, 'note.read');
  await showInbox();
  await openCard();
  await expect(page.getByTestId('access-allow-always'), 'the button names the target kind').toHaveText('Allow always for this note');
  await expect(page.getByTestId('access-always-hint'), 'the hint names the setting').toContainText('on demand');
  await page.getByTestId('access-allow-always').click();
  await expect.poll(() => callOf(index), { message: 'the read ran in the call' }).toMatchObject({ done: true, value: { fake: 'note.read' } });
  expect((await log('note.read')).always, 'the owner was asked to change the setting of the target').toEqual(['note.read-target']);
  expect(await invoke<AccessGrant[]>('access_grants_list', {}), 'always is not a grant').toEqual([]);
});

test('denies with the user\'s message, and dismissing a card denies without one', async () => {
  const started = await startSession();
  await fake('note.change', { detail: { targetTitle: 'Plan' } });
  const index = await raise(started, 'note.change');
  await showInbox();
  await openCard();
  await page.getByRole('button', { name: 'Message with a denial' }).click();
  await page.getByTestId('access-deny-message').fill('Not this note');
  await page.getByTestId('access-deny').click();
  await expect.poll(() => callOf(index), { message: 'the call returns the denial' }).toMatchObject({ done: true, value: { access: 'denied', reason: 'user', message: 'Not this note' } });
  expect((await log('note.change')).ended.length, 'the owner heard of the end').toBe(1);
  await expect(page.getByTestId('inbox-row'), 'the denied request leaves the open items, so the next row is the new request').toHaveCount(0);

  const second = await raise(started, 'note.change');
  await openCard();
  await page.getByTestId('inbox-done').click();
  await expect.poll(() => callOf(second), { message: 'a dismissed card denies without a message' }).toEqual({ done: true, value: { access: 'denied', requestId: expect.any(String), reason: 'user' } });
});

test('runs a change allowed after the call ended and types the notice of the decision into the idle session', async () => {
  const started = await startSession();
  await fake('note.change', { detail: { targetTitle: 'Plan', diff: { before: 'a', after: 'b', revision: 1 } } });
  const index = await raise(started, 'note.change', { cancelled: true });
  await expect.poll(() => callOf(index), { message: 'the cancelled call returned pending' }).toMatchObject({ done: true, value: { access: 'pending' } });
  await showInbox();
  await openCard();
  await expect(page.getByTestId('access-call'), 'the card says the agent is told later').toHaveText(CALL_ENDED_HINT);
  await page.getByTestId('access-allow-once').click();
  await expect.poll(async () => (await log('note.change')).performed.length, { message: 'the change ran at the decision' }).toBe(1);
  await expect.poll(async () => (await requestOf()).record.delivery, { message: 'the notice was typed into the idle PTY session' }).toBe('notice');
  const { record } = await requestOf();
  expect(record, 'the request is allowed and its call stays closed').toMatchObject({ state: 'allowed', scope: 'once', performed: true, callState: 'closed' });

  await showSession(started);
  // xterm breaks a long line over rows; the comparison ignores white space.
  const echoed = `echo: ${accessNoticeLine(record.requestId)}`.replace(/\s+/g, '');
  await expect
    .poll(async () => (await page.getByTestId('terminal-host').locator('.xterm-rows').innerText()).replace(/\s+/g, ''), { message: 'the fake CLI echoes the typed notice line, which holds the request id only' })
    .toContain(echoed);
});
