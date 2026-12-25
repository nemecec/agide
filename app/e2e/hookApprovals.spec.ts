import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { holdMainTimers } from './mainTimers';
import { removeTrees } from '../src/core/fixtures/tempTrees';

// Held permission requests end to end (0043 sections 4.2 and 4.3): the fake CLI of the hooks contract posts its http
// hooks (`/hook <Event> <json>`) and prints the reply of each (`hook-reply <Event> <status> <body>`); the user answers
// on the inbox card, in the terminal, or not at all.

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'inbox', 'fixtures', 'fake-claude-hooks.mjs');
const CALL = { tool_name: 'Bash', tool_input: { command: 'make release' }, permission_mode: 'default' };

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let page: Page;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-approvals-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-approvals-cwd-'));
  app = await electron.launch({
    args: [MAIN],
    env: { ...process.env, AGIDE_HIDDEN: '1', AGIDE_USER_DATA: userData, AGIDE_CLAUDE_BIN: FAKE, AGIDE_SESSION_CWD: workdir },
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

const status = async (sessionId: string): Promise<string> => (await invoke<{ status: string }>('session_get', { sessionId })).status;

/** Launches in the mode default, as the real-CLI case does: the profile's default mode is auto. */
async function startSession(title: string): Promise<string> {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title });
  const session = await invoke<{ sessionId: string }>('session_create', { folderId: folder.id, title, permissionMode: 'default' });
  await expect.poll(() => status(session.sessionId), { message: 'session idle' }).toBe('idle');
  return session.sessionId;
}

async function openInboxPane(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
}

const hook = (sessionId: string, event: string, payload: object = {}) => invoke('session_send_text', { sessionId, text: `/hook ${event} ${JSON.stringify(payload)}` });
const output = async (sessionId: string): Promise<string> => (await invoke<{ data: string }>('session_read_output', { sessionId })).data;
/** The body of the fake CLI's reply line for the permission request. */
const permissionReply = async (sessionId: string): Promise<string | undefined> => /hook-reply PermissionRequest 200 (.*)/.exec(await output(sessionId))?.[1]?.trim();
const rows = () => page.getByTestId('inbox-row');
const sessionLeaf = async (sessionId: string): Promise<string | undefined> =>
  (await invoke<{ nodes: { id: string; surfaceId?: string }[] }>('ui_list_tree', {})).nodes.find((node) => node.surfaceId === sessionId)?.id;

async function heldCard(sessionId: string): Promise<void> {
  await hook(sessionId, 'PermissionRequest', CALL);
  await expect(rows(), 'the request is an inbox item').toHaveCount(1);
  await rows().first().click();
  await expect(page.getByTestId('hook-approval-allow'), 'the card answers the held request').toBeVisible();
  expect(await permissionReply(sessionId), 'the request is still open').toBeUndefined();
}

test('allows a held request from the card', async () => {
  const sessionId = await startSession('Allow');
  await openInboxPane();
  await heldCard(sessionId);
  await expect(page.getByTestId('inbox-answer-note'), 'no note that the card cannot answer').toHaveCount(0);
  await page.getByTestId('hook-approval-allow').click();
  await expect.poll(() => permissionReply(sessionId), { message: 'the CLI gets the allow' }).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}');
  await expect(rows(), 'the answered item leaves the open list').toHaveCount(0);
});

test('denies a held request with a message from the card', async () => {
  const sessionId = await startSession('Deny');
  await openInboxPane();
  await heldCard(sessionId);
  await page.getByTestId('hook-approval-deny-disclosure').getByRole('button').first().click();
  await page.getByTestId('hook-approval-message').fill('Run the tests first');
  await page.getByTestId('hook-approval-deny').click();
  await expect.poll(() => permissionReply(sessionId), { message: 'the CLI gets the deny with the message' }).toBe('{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Run the tests first"}}}');
});

test('a terminal answer first leaves the card without buttons', async () => {
  const sessionId = await startSession('Terminal');
  await openInboxPane();
  await heldCard(sessionId);
  await hook(sessionId, 'PostToolUse', { ...CALL, tool_response: { stdout: 'ok' } });
  await expect.poll(() => permissionReply(sessionId), { message: 'the request is released without a decision' }).toBe('{}');
  await expect(page.getByTestId('hook-approval-allow'), 'no buttons once the tool ran').toHaveCount(0);
});

test('a held request left to expire posts the reminder, which opens the terminal and closes when the session goes on', async () => {
  await invoke('hooks_settings_set', { approvalWaitMinutes: 1 });
  const sessionId = await startSession('Expiry');
  await openInboxPane();
  const limit = await holdMainTimers(app!, 50_000, 60_000);
  await hook(sessionId, 'PermissionRequest', CALL);
  await expect.poll(limit.delays, { message: 'the request is held for the minute of the setting, less the time since it came' }).toHaveLength(1);
  await expect(rows(), 'the held request is an inbox item').toHaveCount(1);
  expect(await permissionReply(sessionId), 'the request is open until the limit').toBeUndefined();
  await limit.run();
  await expect.poll(() => permissionReply(sessionId), { message: 'at the limit the decision goes back to the terminal dialog' }).toBe('{}');
  const reminder = rows().filter({ hasText: 'a permission dialog waits in its terminal' });
  await expect(reminder, 'one reminder').toHaveCount(1);
  await reminder.first().click();
  await expect(page.getByTestId('inbox-message'), 'app text with the session title').toHaveText('Expiry: a permission dialog waits in its terminal');
  // The window shows the inbox pane alone; the focus request goes to the window that holds the tree and the session.
  await page.evaluate(() => {
    const scope = globalThis as unknown as { api: RendererApi; focused: string[] };
    scope.focused = [];
    scope.api.subscribe((event) => {
      if (event.type === 'ui.focus_node') scope.focused.push(event.nodeId);
    });
  });
  await page.getByTestId('terminal-dialog-open').click();
  const leafId = await sessionLeaf(sessionId);
  await expect.poll(() => page.evaluate(() => (globalThis as unknown as { focused: string[] }).focused), { message: "Open terminal focuses the session's leaf" }).toEqual([leafId]);
  await hook(sessionId, 'PostToolUse', { ...CALL, tool_response: { stdout: 'ok' } });
  await openInboxPane();
  await expect(page.getByTestId('inbox-empty'), 'the PostToolUse resolved the reminder: the list has loaded and is empty').toBeVisible();
});

test('the mode chip shows a looser reported mode and keeps it for the next launch on request', async () => {
  const sessionId = await startSession('Mode');
  await hook(sessionId, 'PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'a' }, permission_mode: 'acceptEdits' });
  await expect.poll(() => output(sessionId), { message: 'the app took in the hook with the looser mode' }).toContain('hook-reply PreToolUse 200');
  expect((await invoke<{ permissionMode: string }>('session_get', { sessionId })).permissionMode, 'a looser mode is never stored').toBe('default');
  await invoke('ui_focus_node', { nodeId: await sessionLeaf(sessionId) });
  await hook(sessionId, 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'a' }, permission_mode: 'auto' });
  const chip = page.getByTestId('mode-chip');
  await expect(chip, 'the chip warns about the report').toHaveText('Mode default, the session reports auto');
  await page.reload();
  await expect(chip, 'after a reload the chip takes the report from session_get').toHaveText('Mode default, the session reports auto');
  await chip.click();
  await page.getByTestId('mode-keep').click();
  await expect.poll(async () => (await invoke<{ permissionMode: string }>('session_get', { sessionId })).permissionMode, { message: 'kept by the user' }).toBe('auto');
});
