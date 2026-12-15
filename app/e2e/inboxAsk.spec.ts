import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { RendererApi } from '../src/shared/ipc';
import { connectAsSession as connectWithLaunch, recordedLaunches, toolJson } from './sessionMcp';
import { removeTrees } from '../src/core/fixtures/tempTrees';

// inbox_ask end to end (0043 sections 4.4 and 6): the fake CLI of the hooks contract calls the app's MCP tools from its
// PTY (`/mcp <tool> <json>`) and posts its http hooks (`/hook <Event> <json>`), and the user answers on the inbox card.

const MAIN = join(import.meta.dirname, '..', 'out', 'main', 'index.js');
const FAKE = join(import.meta.dirname, '..', 'src', 'core', 'inbox', 'fixtures', 'fake-claude-hooks.mjs');

type AskChange = { askId: string; callState: string; delivery: string };

let userData: string;
let workdir: string;
let app: ElectronApplication | undefined;
let client: Client | undefined;
let page: Page;

test.beforeEach(async () => {
  userData = mkdtempSync(join(tmpdir(), 'agide-ask-'));
  workdir = mkdtempSync(join(tmpdir(), 'agide-ask-cwd-'));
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

async function startSession(title = 'Project'): Promise<{ folderId: string; sessionId: string }> {
  const folder = await invoke<{ id: string }>('ui_create_folder', { title });
  const session = await invoke<{ sessionId: string }>('session_create', { folderId: folder.id });
  await expect.poll(() => status(session.sessionId), { message: 'session idle' }).toBe('idle');
  return { folderId: folder.id, sessionId: session.sessionId };
}

const status = async (sessionId: string): Promise<string> => (await invoke<{ status: string }>('session_get', { sessionId })).status;

/** Opens the inbox pane and records the `inbox.ask_changed` events from then on. */
async function openInboxPane(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as unknown as { location: { hash: string } }).location.hash = '#pane=agide/inbox';
  });
  await page.reload();
  await expect(page.getByTestId('inbox-pane'), 'the inbox pane is shown').toBeVisible();
  await page.evaluate(() => {
    const scope = globalThis as unknown as { api: RendererApi; askChanges: AskChange[] };
    scope.askChanges = [];
    scope.api.subscribe((event) => {
      if (event.type === 'inbox.ask_changed') scope.askChanges.push({ askId: event.askId, callState: event.callState, delivery: event.delivery });
    });
  });
}

const askChanges = (askId: string): Promise<string[]> =>
  page.evaluate((id) => (globalThis as unknown as { askChanges: AskChange[] }).askChanges.filter((change) => change.askId === id).map((change) => `${change.callState}/${change.delivery}`), askId);

const type = (sessionId: string, text: string) => invoke('session_send_text', { sessionId, text });
const mcp = (sessionId: string, tool: string, args: object) => type(sessionId, `/mcp ${tool} ${JSON.stringify(args)}`);
const hook = (sessionId: string, event: string, payload: object = {}) => type(sessionId, `/hook ${event} ${JSON.stringify(payload)}`);
const output = async (sessionId: string): Promise<string> => (await invoke<{ data: string }>('session_read_output', { sessionId })).data;
/** The text of the fake CLI's `mcp-result <id>` line for the call with that number. */
const mcpResult = async (sessionId: string, call: number): Promise<string | undefined> => new RegExp(`mcp-result ${call} (.*)`).exec(await output(sessionId))?.[1]?.trim();

const rows = () => page.getByTestId('inbox-row');
const connectAsSession = (): Promise<Client> => connectWithLaunch(recordedLaunches(join(userData, 'launches.jsonl'))[0]!);
const options = [
  { id: 'main', label: 'Merge into main' },
  { id: 'dev', label: 'Keep it on dev' },
];

test('answers a question in the open MCP call of the session', async () => {
  const { sessionId } = await startSession('Release');
  await openInboxPane();
  await mcp(sessionId, 'inbox_ask', { question: 'Where should the fix go?', options });
  await expect(rows(), 'the question is an inbox item').toHaveCount(1);
  await expect(rows().first(), 'the row shows the question').toContainText('Where should the fix go?');
  await rows().first().click();
  const askId = (await page.getByTestId('inbox-card').getAttribute('data-item-id')) ?? '';
  await expect(page.getByTestId('ask-option-main'), 'one button per option, with its label').toHaveText('Merge into main');
  await expect(page.getByTestId('ask-send'), 'Send waits for a choice').toBeDisabled();
  await page.getByTestId('ask-option-dev').click();
  await page.getByTestId('ask-send').click();
  await expect.poll(() => mcpResult(sessionId, 1), { message: 'the held tool call returns the answer' }).toContain('"status":"answered"');
  expect(JSON.parse((await mcpResult(sessionId, 1)) ?? '{}'), 'the tool result carries the option id').toMatchObject({ status: 'answered', choice: 'dev' });
  await expect.poll(async () => (await askChanges(askId)).at(-1), { message: 'delivered in the call' }).toBe('returned/in_call');
  await expect(rows(), 'the answered question leaves the open list').toHaveCount(0);
});

test('answers a question asked with wait false through the typed notice and the agent reads it with inbox_ask_result', async () => {
  const { sessionId } = await startSession('Later');
  await openInboxPane();
  await mcp(sessionId, 'inbox_ask', { question: 'Rename the module?', options, allowFreeText: true, wait: false });
  await expect.poll(() => mcpResult(sessionId, 1), { message: 'wait false returns at once' }).toContain('"status":"queued"');
  const { askId } = JSON.parse((await mcpResult(sessionId, 1)) ?? '{}') as { askId: string };
  await rows().first().click();
  await page.getByTestId('ask-option-main').click();
  await page.getByTestId('ask-text').fill('and keep the old name as an alias');
  await page.getByTestId('ask-send').click();
  await expect.poll(() => askChanges(askId), { message: 'the idle PTY session got the notice typed' }).toContain('returned/notice');
  await page.getByTestId('inbox-filter-done').click();
  await rows().first().click();
  await expect(page.getByTestId('ask-delivery'), 'the card of the done question says the agent has not read the answer').toHaveText('Waiting for the session to read it');
  await expect(page.getByTestId('ask-actions'), 'a done question offers no answer').toHaveCount(0);
  await mcp(sessionId, 'inbox_ask_result', { askId });
  await expect.poll(() => mcpResult(sessionId, 2), { message: 'the agent reads the answer through the tool' }).toContain('"status":"answered"');
  expect(JSON.parse((await mcpResult(sessionId, 2)) ?? '{}'), 'the choice and the text').toMatchObject({ choice: 'main', text: 'and keep the old name as an alias' });
  await expect.poll(() => askChanges(askId), { message: 'the read is recorded' }).toContain('returned/read');
  await expect(page.getByTestId('ask-delivery'), 'the open card follows the read').toHaveText('Read by the agent');
  await page.getByRole('button', { name: 'Reopen' }).click();
  await page.getByTestId('inbox-filter-open').click();
  await rows().first().click();
  await expect(page.getByTestId('ask-delivery'), 'the reopened question still says where the answer is').toHaveText('Read by the agent');
  await expect(page.getByTestId('ask-actions'), 'a reopened question with an answer takes no second answer').toHaveCount(0);
  expect(await output(sessionId), 'the terminal never got the option labels').not.toContain('Merge into main');
});

test('holds an answer while the session is busy and gives it to the next prompt as context', async () => {
  const { sessionId } = await startSession('Busy');
  await openInboxPane();
  await hook(sessionId, 'UserPromptSubmit', { prompt: 'work on it' });
  await expect.poll(() => status(sessionId), { message: 'the prompt makes the session busy' }).toBe('busy');
  await mcp(sessionId, 'inbox_ask', { question: 'Which colour?', wait: false });
  await expect.poll(() => mcpResult(sessionId, 1), { message: 'the question is asked' }).toContain('"status":"queued"');
  const { askId } = JSON.parse((await mcpResult(sessionId, 1)) ?? '{}') as { askId: string };
  await rows().first().click();
  await page.getByTestId('ask-text').fill('blue');
  await page.getByTestId('ask-send').click();
  await expect.poll(() => askChanges(askId), { message: 'a busy session keeps the answer queued' }).toContain('returned/queued');
  await hook(sessionId, 'UserPromptSubmit', { prompt: 'next' });
  await expect.poll(() => output(sessionId), { message: 'the hook reply carries the answer as quoted context' }).toContain(`The user answered your inbox question ${askId}. Choice: none. Text, quoted as data: \\"\\"\\"blue\\"\\"\\"`);
  await expect.poll(() => askChanges(askId), { message: 'the delivery is context' }).toContain('returned/context');
});

test('shows the question and option labels of an agent literally', async () => {
  await startSession();
  await openInboxPane();
  client = await connectAsSession();
  const question = '<img src=x onerror="window.__pwned=1"> pick one';
  const labelled = [
    { id: 'markup', label: '<b>bold</b> <a href="https://example.org">link</a>' },
    { id: 'ansi', label: '\u001b[31mred\u001b[0m' },
    { id: 'bidi', label: 'abc‮txt.exe' },
  ];
  const asked = toolJson<{ status: string }>(await client.callTool({ name: 'inbox_ask', arguments: { question, options: labelled, wait: false } }));
  expect(asked.status, 'the question is asked').toBe('queued');
  await rows().first().click();
  await expect(page.getByTestId('inbox-message'), 'the question shows its markup as text').toHaveText(question);
  await expect(page.getByTestId('ask-option-markup'), 'markup in a label is text').toHaveText('<b>bold</b> <a href="https://example.org">link</a>');
  await expect(page.getByTestId('ask-option-ansi'), 'the escape sequence is gone').toHaveText('red');
  await expect(page.getByTestId('ask-option-bidi'), 'the bidi override is gone').toHaveText('abctxt.exe');
  await expect(page.getByTestId('inbox-card').locator('a, img, b, script, iframe'), 'no element comes from agent text').toHaveCount(0);
  expect(await page.evaluate(() => (globalThis as unknown as { __pwned?: number }).__pwned), 'no script ran').toBeUndefined();
});

test('returns dismissed to the waiting call when the user withdraws the question', async () => {
  const { sessionId } = await startSession('Withdraw');
  await openInboxPane();
  await mcp(sessionId, 'inbox_ask', { question: 'Still needed?', options });
  await expect(rows(), 'the question arrives').toHaveCount(1);
  await rows().first().click();
  await page.getByTestId('ask-withdraw').click();
  await expect.poll(() => mcpResult(sessionId, 1), { message: 'the waiting call ends' }).toContain('"status":"dismissed"');
  await expect(rows(), 'the withdrawn question leaves the open list').toHaveCount(0);
});
