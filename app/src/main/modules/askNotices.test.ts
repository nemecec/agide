import { beforeEach, onTestFinished, expect, it, vi } from 'vitest';
import { AssistantRegistry } from '../../core/assistant/index';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryHookEndpoint } from '../../core/hooks/index';
import { askNoticeLine } from '../../core/inbox/askTypes';
import type { InboxEvent } from '../../core/inbox/index';
import { typingRefusal } from '../../core/session/index';
import { FakePty, launchRig, SESSION_ID } from '../../core/session/launchTestKit';
import type { PtySessionServiceOptions } from '../../core/session/PtySessionService';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { SqliteInboxService } from '../../core/inbox/SqliteInboxService';
import { createNoticeDelivery, init } from './ask';

/** The notices of the ask module over the session service with a terminal that starts no process, while a permission dialog can show. */

const terminals: FakePty[] = [];
vi.mock('node-pty', () => ({
  spawn: () => {
    const terminal = new FakePty();
    terminals.push(terminal);
    return terminal;
  },
}));
beforeEach(() => { terminals.splice(0); vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); }); });
const pause = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const noAssistant = { isAssistantSession: (): boolean => false };
const LINE = 'Inbox answer ready for question r1. Read it with inbox_ask_result.';

/** An idle terminal session with the planner of the module; `dialog.open` stands for a permission dialog that the app holds. */
async function idleSession(options: Partial<PtySessionServiceOptions> = {}) {
  const rig = launchRig(terminals, { service: options });
  const { service } = rig;
  await service.resume(SESSION_ID);
  rig.hook('Stop');
  expect(service.get(SESSION_ID)?.status, 'the session').toBe('idle');
  const dialog = { open: false };
  const delivery = createNoticeDelivery(service, noAssistant, (id) => {
    const target = service.get(id);
    return target === undefined ? 'gone' : typingRefusal(target, { dialogOpen: dialog.open, subagentRunning: service.subagentRunning(id) });
  });
  const reported: string[] = [];
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const inbox = new SqliteInboxService(db, tree);
  const listeners = new Set<(event: InboxEvent) => void>();
  const handle = init({ events: createAppEventBus(), commands: new CommandRegistry(), db, dataDir: rig.dir } as never, {
    inbox: Object.assign(Object.create(inbox) as SqliteInboxService, { subscribe: (listener: (event: InboxEvent) => void) => (listeners.add(listener), () => listeners.delete(listener)) }),
    sessions: service,
    hooks: new InMemoryHookEndpoint(),
    delivery,
    tree,
    registry: new AssistantRegistry({ db, tree }),
  });
  const itemChanged = (sessionId?: string) => listeners.forEach((listener) => listener({ type: 'inbox.item_changed', item: { id: 'i1', ...(sessionId === undefined ? {} : { sessionId }) } } as unknown as InboxEvent));
  const enqueue = () => delivery.enqueue({ recordId: 'r1', sessionId: SESSION_ID, noticeLine: LINE, contextLine: 'c', onDelivered: (how) => reported.push(how) });
  const folderId = tree.createFolder({ titleSource: 'user', title: 'Folder' }).id;
  /** A question that waits for its answer without an open call. */
  const ask = async (): Promise<string> => (await handle.service.ask({ kind: 'mcp', sessionId: SESSION_ID, folderId }, { question: 'Which?', options: [{ id: 'a', label: 'A' }], wait: false, timeoutSeconds: 60 }, new AbortController().signal)).askId;
  const answer = (askId: string) => handle.service.answer(askId, { choice: 'a' });
  return { rig, handle, dialog, delivery, reported, itemChanged, enqueue, ask, answer, written: () => terminals[0]?.writes.join('') ?? '' };
}

it('types nothing while a subagent of an idle session runs, and types the notice when the last one stopped', async () => {
  const m = await idleSession();
  m.rig.hook('SubagentStart', { agent_id: 'a1' });
  expect(m.rig.service.subagentRunning(SESSION_ID), 'the subagent').toBe(true);
  m.enqueue();
  await pause(80);
  expect([m.written(), m.reported], 'nothing typed or reported').toEqual(['', []]);
  m.rig.hook('SubagentStop', { agent_id: 'a1' });
  await pause(2080);
  expect([m.written(), m.reported], 'the line and its Enter').toEqual([`${LINE}\r`, ['notice']]);
});

it('types nothing while a permission dialog is open, and types the notice when the item of the dialog is resolved', async () => {
  const m = await idleSession();
  const texts = vi.spyOn(m.rig.service, 'sendText');
  m.dialog.open = true;
  m.enqueue();
  await pause(80);
  expect([m.written(), texts.mock.calls], 'nothing typed, and no text on its way to the session').toEqual(['', []]);
  m.dialog.open = false;
  m.itemChanged();
  await pause(80);
  expect(m.written(), 'an item of no session').toBe('');
  m.itemChanged(SESSION_ID);
  await pause(80);
  expect([m.written(), m.reported], 'the line and its Enter').toEqual([`${LINE}\r`, ['notice']]);
});

it('gives a dialog that opens after the text no Enter, keeps the notice, and submits its line once when the dialog closed', async () => {
  const m = await idleSession();
  m.enqueue();
  await pause();
  expect(m.written(), 'the text').toBe(LINE);
  m.dialog.open = true;
  await pause(80);
  expect([m.written(), m.reported], 'the text without its Enter, not reported').toEqual([LINE, []]);
  expect(m.delivery.queuedFor(SESSION_ID).map((notice) => notice.recordId), 'the notice waits').toEqual(['r1']);
  m.dialog.open = false;
  m.itemChanged(SESSION_ID);
  await pause(80);
  expect([m.written(), m.reported], 'the line went in once').toEqual([`${LINE}\r`, ['notice']]);
});

it('takes a notice as context when a turn starts just after SubagentStop', async () => {
  const m = await idleSession();
  m.rig.hook('SubagentStart', { agent_id: 'a1' });
  m.enqueue();
  m.rig.hook('SubagentStop', { agent_id: 'a1' });
  await pause(1000);
  expect(m.written()).toBe('');
  m.rig.hook('UserPromptSubmit', { prompt: '<task-notification>done</task-notification>' });
  expect(m.delivery.takeContext(SESSION_ID)).toHaveLength(1);
  await pause(2000);
  expect(m.reported).toEqual(['context']);
  expect(m.written()).toBe('');
});

it('records a notice submitted by another text', async () => {
  const m = await idleSession();
  m.enqueue();
  await pause();
  m.dialog.open = true;
  await pause(80);
  m.dialog.open = false;
  const other = m.rig.service.sendText(SESSION_ID, 'other text', () => undefined);
  await pause(80);
  await other;
  expect(m.reported).toEqual(['notice']);
  expect(m.delivery.queuedFor(SESSION_ID)).toEqual([]);
});

it('delivers an answer given during a turn once: by its line at the idle, with no context and no line at the later idles', async () => {
  const m = await idleSession();
  m.rig.hook('UserPromptSubmit', { prompt: 'work' });
  const askId = await m.ask();
  m.answer(askId);
  m.rig.hook('Stop');
  await pause(80);
  expect(m.handle.service.get(askId)?.delivery, 'the line that ended after the idle').toBe('notice');
  for (let turn = 0; turn < 3; turn += 1) {
    m.rig.hook('UserPromptSubmit', { prompt: askNoticeLine(askId) });
    expect(m.delivery.takeContext(SESSION_ID), 'the context of the turn').toEqual([]);
    m.rig.hook('Stop');
    await pause(20_000);
  }
  expect(m.written(), 'one line and one Enter').toBe(`${askNoticeLine(askId)}\r`);
});

it('types an answer that comes while an earlier text is on its way once the CLI had its time to react to that text', async () => {
  const m = await idleSession({ submitDelayMs: 300, textSettleMs: 2_000 });
  const askId = await m.ask();
  void m.rig.service.sendText(SESSION_ID, '/status');
  await pause(1_000);
  m.answer(askId);
  await pause();
  expect([m.written(), m.handle.service.get(askId)?.delivery], 'the answer waits').toEqual(['/status\r', 'queued']);
  await pause(4_000);
  expect([m.written(), m.handle.service.get(askId)?.delivery], 'typed without another event').toEqual([`/status\r${askNoticeLine(askId)}\r`, 'notice']);
});

it.each([
  ['cleared the line', '\x15my own prompt\r', 'my own prompt'],
  ['corrected the line', '\x7f!\r', 'corrected!'],
])('types the later notices after the user %s and submitted a prompt', async (_what, keys, prompt) => {
  const m = await idleSession();
  m.enqueue();
  await pause();
  m.rig.service.write(SESSION_ID, 'h');
  await pause(80);
  m.rig.service.write(SESSION_ID, keys);
  m.rig.hook('UserPromptSubmit', { prompt });
  expect(m.delivery.takeContext(SESSION_ID).map((notice) => notice.recordId), 'the prompt of the user takes the notice').toEqual(['r1']);
  m.rig.hook('Stop');
  const askId = await m.ask();
  m.answer(askId);
  await pause(80);
  expect(m.handle.service.get(askId)?.delivery, 'the answer').toBe('notice');
  expect(m.written(), 'the line of the answer').toMatch(new RegExp(`${askId}[^\\r]*\\r$`));
});

it('delivers stream notices even when the terminal guard refuses', async () => {
  const m = await idleSession();
  const get = m.rig.service.get.bind(m.rig.service);
  vi.spyOn(m.rig.service, 'get').mockImplementation((id) => ({ ...get(id)!, launchPath: 'stream-json' }));
  const send = vi.spyOn(m.rig.service, 'sendText').mockResolvedValue({ sent: true });
  const delivery = createNoticeDelivery(m.rig.service, noAssistant, () => 'dialog');
  delivery.enqueue({ recordId: 'r', sessionId: SESSION_ID, noticeLine: LINE, contextLine: 'c', onDelivered: (how) => m.reported.push(how) });
  expect(send).toHaveBeenCalledWith(SESSION_ID, LINE);
  expect(m.reported).toEqual(['stdin']);
});

it.each(['timer', 'enqueue', 'item', 'idle', 'stop'] as const)('keeps the subagent deadline across a %s retry and offers context', async (path) => {
  const m = await idleSession();
  m.rig.hook('SubagentStart', { agent_id: 'a1' });
  m.enqueue();
  await pause(14_900);
  m.rig.hook('SubagentStop', { agent_id: 'a1' });
  await pause(100);
  if (path === 'enqueue') m.enqueue();
  if (path === 'item') m.itemChanged(SESSION_ID);
  if (path === 'idle') m.delivery.flush(SESSION_ID);
  if (path === 'stop') m.rig.hook('Stop');
  await pause(100);
  expect(m.written()).toBe('');
  m.rig.hook('UserPromptSubmit', { prompt: '<task-notification>done</task-notification>' });
  expect(m.delivery.takeContext(SESSION_ID)).toHaveLength(1);
  await pause(2_000);
  expect(m.reported).toEqual(['context']);
  expect(m.written()).toBe('');
});

it('returns a booking when the notice guard refuses between text and Enter', async () => {
  const m = await idleSession();
  let refusal: string | undefined;
  const ended = vi.fn();
  const reserve = vi.fn(() => ended);
  m.delivery.enqueue({ recordId: 'guarded', sessionId: SESSION_ID, noticeLine: LINE, contextLine: 'context', guard: () => refusal, reserve, onDelivered: (how) => m.reported.push(how) });
  await pause();
  expect(m.written(), 'guard initially permits the text').toBe(LINE);
  refusal = 'input';
  await pause(80);
  expect(m.written(), 'refusing guard prevents Enter').toBe(LINE);
  expect(m.reported, 'unsent line is not delivered').toEqual([]);
  expect(m.delivery.queuedFor(SESSION_ID).map(row => row.recordId), 'unsent notice stays queued').toEqual(['guarded']);
  expect(reserve, 'line books once').toHaveBeenCalledTimes(1);
  expect(ended, 'booking hears the refusal').toHaveBeenCalledWith({ sent: false, typed: true, reason: 'input' });
});
