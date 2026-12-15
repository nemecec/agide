import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { AccessTestHook } from '../src/core/access/accessTestHook';
import type { MessageRecord } from '../src/core/coord/types';
import type { TaskStartResult } from '../src/core/tasks/types';
import type { RendererApi } from '../src/shared/ipc';
import { connectAsSession, recordedLaunches, toolJson } from './sessionMcp';

/**
 * A swarm agent's message to a task session it started (0051 section 9.2), in the real app with hidden windows. The agent session
 * starts the task session with `task_start` over MCP, so the app knows who started it. The test raises the request that
 * `message_send` files under the setting `ask`, through the test hook of the access module (`__agideAccess`), which passes the call
 * to the real `message.reach` action of the coordination module. The broker, the inbox card, the message store and the setting
 * `coord.swarmMayMessageStartedTasks` are the real ones.
 */

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'session', 'fixtures', 'fake-claude.mjs');
const SENDER = 'Planner';
const MESSAGE_ID = 'msg_00000000-0000-4000-8000-000000000001';
const SUBJECT = 'Plan \u202Egnp.exe <i>zebra</i>';
const BODY = '<b>Quartz</b> <img src="x" onerror="alert(1)"> and <script>1</script>';
const CARD_SUBJECT = 'Plan \\u{202E}gnp.exe <i>zebra</i>';

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let client: Client | undefined;
let page: Page;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-reach-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-reach-cwd-'));
  app = await electron.launch({
    args: [MAIN],
    env: {
      ...process.env,
      AGIDE_HIDDEN: '1',
      AGIDE_USER_DATA: userData,
      AGIDE_CLAUDE_BIN: FAKE,
      AGIDE_SESSION_CWD: workdir,
      AGIDE_TASK_BASE: join(userData, 'agide'),
      CLAUDE_CONFIG_DIR: join(userData, 'claude-config'),
      FAKE_CLAUDE_RECORD: join(userData, 'launches.jsonl'),
    },
  });
  page = await app.firstWindow();
  await expect(page.getByRole('tree', { name: 'Task tree' }), 'the window rendered').toBeVisible();
});

test.afterEach(async () => {
  try {
    await client?.close();
    await app?.close();
  } finally {
    client = undefined;
    app = undefined;
    rmSync(userData, { recursive: true, force: true });
    rmSync(workdir, { recursive: true, force: true });
  }
});

async function call<T = unknown>(id: string, input: unknown = {}): Promise<{ ok: true; value: T } | { ok: false; error: { code: string; message: string } }> {
  return page.evaluate(([commandId, args]) => (globalThis as unknown as { api: RendererApi }).api.invoke(commandId as string, args), [id, input] as const) as Promise<{ ok: true; value: T } | { ok: false; error: { code: string; message: string } }>;
}

async function invoke<T = unknown>(id: string, input: unknown = {}): Promise<T> {
  const result = await call<T>(id, input);
  if (!result.ok) throw new Error(`${id}: ${result.error.message}`);
  return result.value;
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

interface Pair {
  readonly folderId: string;
  readonly sessionId: string;
  readonly taskSessionId: string;
  readonly taskLeafId: string;
}

/** A session that starts a task session through `task_start`, which makes it the session that started it. */
async function startPair(): Promise<Pair> {
  const launches = join(userData, 'launches.jsonl');
  const folder = await invoke<{ id: string }>('ui_create_folder', { title: 'Swarm' });
  const sender = await invoke<{ sessionId: string }>('session_create', { folderId: folder.id, title: SENDER });
  await expect.poll(async () => (await invoke<{ status: string }>('session_get', { sessionId: sender.sessionId })).status, { message: 'the sender is idle' }).toBe('idle');
  await expect.poll(() => recordedLaunches(launches).length, { message: 'the sender launched' }).toBeGreaterThan(0);
  client = await connectAsSession(recordedLaunches(launches)[0]!);
  const task = toolJson<TaskStartResult>(await client.callTool({ name: 'task_start', arguments: { source: 'Review the build' } }));
  return { folderId: folder.id, sessionId: sender.sessionId, taskSessionId: task.sessionId, taskLeafId: task.leafId };
}

const askToMessage = (pair: Pair): Promise<number> =>
  hook('raise', {
    sessionId: pair.sessionId,
    folderId: pair.folderId,
    action: 'message.reach',
    target: { kind: 'session', id: pair.taskSessionId, nodeId: pair.taskLeafId },
    input: { messageId: MESSAGE_ID, subject: SUBJECT, body: BODY },
  });

const callOf = async (index: number): Promise<{ done: boolean; value?: unknown }> => hook('call', index);
const messagesOf = async (): Promise<MessageRecord[]> => (await invoke<{ messages: MessageRecord[] }>('message_list', {})).messages;
const requestRows = () => page.getByTestId('inbox-row').filter({ hasText: 'asks to message a task session it started' });

async function showInbox(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
}

async function openCard(): Promise<void> {
  await expect(requestRows(), 'the request is an item in the list').toHaveCount(1);
  await requestRows().first().click();
  await expect(page.getByTestId('access-request'), 'the card shows the access request').toBeVisible();
}

test('shows the message in a frame as plain text under a label of the app, and delivers it with Allow once', async () => {
  const pair = await startPair();
  const index = await askToMessage(pair);
  await showInbox();
  await openCard();

  await expect(page.getByTestId('access-request'), 'the card is of the message action').toHaveAttribute('data-action', 'message.reach');
  await expect(page.getByTestId('access-title'), 'the title line is app text').toHaveText('The agent asks to message a task session it started.');
  const frame = page.getByTestId('access-message');
  await expect(frame, 'the message sits in a labelled group').toHaveAttribute('aria-label', 'Message');
  await expect(page.getByTestId('access-message-label'), 'the label is the app’s own text').toHaveText('Message');
  await expect(frame.getByTestId('access-message-label'), 'the label stays outside the frame').toHaveCount(0);
  await expect(frame.getByTestId('access-message-from'), 'the sender').toHaveText(`From: ${SENDER}`);
  await expect(frame.getByTestId('access-message-subject'), 'the subject shows the markup as text and the override as an escape').toHaveText(`Subject: ${CARD_SUBJECT}`);
  await expect(frame.getByTestId('access-message-body'), 'the body shows the markup as text').toHaveText(BODY);
  await expect(frame.locator('b, i, img, script'), 'no element comes from the agent’s text').toHaveCount(0);
  const inside = (await frame.textContent()) ?? '';
  const outside = ((await page.getByTestId('access-request').textContent()) ?? '').replace(inside, '');
  expect(outside, 'the body is only inside the frame').not.toContain('Quartz');
  expect(outside, 'the subject is only inside the frame').not.toContain('zebra');
  expect(await messagesOf(), 'nothing is delivered while the card is open').toEqual([]);

  await page.getByTestId('access-allow-once').click();
  await expect.poll(() => callOf(index), { message: 'the waiting call returns that the message is delivered' }).toMatchObject({ done: true, value: { messageId: MESSAGE_ID, outcome: 'delivered' } });
  await expect(requestRows(), 'the answered item leaves the open list').toHaveCount(0);
  expect((await messagesOf()).map((message) => [message.messageId, message.fromSessionId, message.body]), 'the message is stored for the task session').toEqual([[MESSAGE_ID, pair.sessionId, BODY]]);
});

test('delivers nothing when the card is denied', async () => {
  const pair = await startPair();
  const index = await askToMessage(pair);
  await showInbox();
  await openCard();
  await page.getByTestId('access-deny').click();
  await expect.poll(() => callOf(index), { message: 'the waiting call returns the denial' }).toMatchObject({ done: true, value: { access: 'denied', reason: 'user' } });
  await expect(requestRows(), 'the denied item leaves the open list').toHaveCount(0);
  expect(await messagesOf(), 'no message is delivered').toEqual([]);
});

test('takes the card away and delivers nothing when the user sets the setting to never while it waits', async () => {
  const pair = await startPair();
  const index = await askToMessage(pair);
  await showInbox();
  await openCard();
  const requestId = (await invoke<{ items: { id: string; origin: string }[] }>('inbox_list', { states: ['new', 'seen', 'snoozed'] })).items.find((item) => item.origin === 'access:request')?.id ?? '';

  await invoke('coord_settings_set', { swarmMayMessageStartedTasks: 'never' });
  await expect(requestRows(), 'the card goes with the setting').toHaveCount(0);
  await expect(page.getByTestId('access-request'), 'its detail is gone').toHaveCount(0);
  await expect.poll(() => callOf(index), { message: 'the waiting call returns the answer of a withdrawn request' }).toMatchObject({ done: true, value: { access: 'denied', requestId, reason: 'stale' } });
  const late = await call('access_decide', { requestId, decision: 'once' });
  expect(late, 'a late Allow is refused as a second decision on an ended request').toMatchObject({ ok: false, error: { code: 'failed', message: 'the request is decided already' } });
  expect(await messagesOf(), 'no message is delivered').toEqual([]);
});
