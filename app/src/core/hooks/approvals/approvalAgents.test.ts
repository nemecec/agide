import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HookItemMapper } from '../../inbox/HookItemMapper';
import { InMemoryInboxService } from '../../inbox/InMemoryInboxService';
import type { SessionInfo } from '../../session/types';
import { InMemoryTreeService } from '../../tree/InMemoryTreeService';
import type { HookEventName, HookRequest } from '../types';
import { approvalPort } from './approvalPort';
import { HeldApprovalBroker } from './HeldApprovalBroker';
import { TerminalDialogReminders } from './terminalDialogReminder';

const OPEN = ['new', 'seen', 'snoozed'] as const;
const LONG = 'worker'.repeat(50);
let inbox: InMemoryInboxService;
let broker: HeldApprovalBroker;
let mapper: HookItemMapper;
let hear: (request: HookRequest) => void;

beforeEach(() => {
  vi.useFakeTimers();
  const tree = new InMemoryTreeService();
  inbox = new InMemoryInboxService(tree);
  const sessions = { get: (id: string) => ({ id, launchPath: 'pty', title: 'A session' }) as SessionInfo };
  const reminders = new TerminalDialogReminders({ inbox, tree, sessions });
  broker = new HeldApprovalBroker({ endpoint: { subscribe: (listener) => { hear = listener; return () => undefined; } }, waitMinutes: () => 15 });
  mapper = new HookItemMapper({ inbox, tree, sessions, now: () => new Date(), isInView: () => false, notifyNow: () => undefined, approvals: broker, reminders });
  broker.connect(approvalPort({ inbox, sessions, reminders }));
});
afterEach(() => { broker.dispose(); vi.useRealTimers(); });

const request = (event: HookEventName, agent: string | undefined, callId?: string, command = 'git push'): HookRequest => ({
  sessionId: 's',
  event,
  payload: { tool_name: 'Bash', tool_input: { command }, ...(agent === undefined ? {} : { agent_id: agent }), ...(callId === undefined ? {} : { tool_use_id: callId }) },
  receivedAt: new Date().toISOString(),
  signal: new AbortController().signal,
});
/** What the endpoint does with a post: the broker and the mapper hear it, then the broker replies. */
const post = (event: HookEventName, agent: string | undefined, callId?: string): ReturnType<HeldApprovalBroker['reply']> => {
  const sent = request(event, agent, callId);
  hear(sent);
  mapper.handle('s', event, sent.payload);
  return broker.reply(sent);
};
const cards = (): (string | undefined)[] => inbox.list({ sessionId: 's', states: OPEN, kinds: ['approval'] }).map((item) => (item.payload as { agentId?: string }).agentId).sort();
const cardOf = (agent: string | undefined): string => inbox.list({ sessionId: 's', states: OPEN, kinds: ['approval'] }).find((item) => (item.payload as { agentId?: string }).agentId === agent)!.id;

it.each([['a', 'b'], ['b', undefined], [LONG, `${LONG}2`]])('a card answers the agent that it names when the requests of %s and %s arrive at once', async (first, second) => {
  const asks = [request('PermissionRequest', first), request('PermissionRequest', second)];
  for (const ask of asks) hear(ask);
  for (const ask of asks) mapper.handle('s', 'PermissionRequest', ask.payload);
  const replies = asks.map((ask) => broker.reply(ask));
  expect(cards(), 'a card for each of the two').toHaveLength(2);
  broker.answer(cardOf(first), { behavior: 'allow' });
  await expect(replies[0], 'the request of the agent on the card').resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  expect(cards(), 'the other request waits').toEqual([second]);
});

const PAIRS = [['a', 'b'], ['b', 'a'], ['a', undefined], [undefined, 'a']] as const;
it.each(PAIRS.flatMap((pair) => [...pair].flatMap((runs) => [true, false].map((announced) => [...pair, runs, announced] as const))))(
  'requests of %s and %s: the run of %s ends the card of that agent alone, with its calls announced: %s',
  (first, second, runs, announced) => {
    if (announced) for (const agent of ['a', 'b', undefined]) post('PreToolUse', agent, `call-${agent}`);
    for (const agent of [first, second]) void post('PermissionRequest', agent);
    post('PostToolUse', runs, `call-${runs}`);
    expect(cards(), 'the agent whose call did not run waits').toEqual([first, second].filter((agent) => agent !== runs));
    expect(broker.get(cardOf(runs === first ? second : first))?.state, 'its request can be answered').toBe('waiting');
  },
);

it('the run of an agent that did not ask ends no card', () => {
  for (const agent of ['a', 'b']) post('PreToolUse', agent, `call-${agent}`);
  void post('PermissionRequest', 'a');
  post('PostToolUse', 'b', 'call-b');
  post('PostToolUse', undefined);
  expect(cards(), 'the agent that asked waits').toEqual(['a']);
});

it('counts the calls of all agents together while no request of the session names its agent', () => {
  for (const agent of ['a', 'b']) post('PreToolUse', agent, `call-${agent}`);
  for (let asked = 0; asked < 2; asked += 1) void post('PermissionRequest', undefined);
  post('PostToolUse', 'b', 'call-b');
  expect(cards(), 'one call is left, and one card').toHaveLength(1);
  post('PostToolUse', 'a', 'call-a');
  expect(cards(), 'no call is left').toEqual([]);
});

it('learns anew with each process of a session whether its requests name the agent', () => {
  void post('PermissionRequest', 'a');
  broker.forget('s');
  broker.launched('s');
  for (const item of inbox.list({ sessionId: 's', states: OPEN })) inbox.resolve(item.id, 'superseded');
  post('PreToolUse', 'a', 'call-a');
  void post('PermissionRequest', undefined);
  post('PostToolUse', 'a', 'call-a');
  expect(cards(), 'the only request is of the call that ran').toEqual([]);
});

/** A request of the agent whose client can close it, as the CLI does at an Esc. */
const ask = (agent: string, command?: string): AbortController => {
  const client = new AbortController();
  const sent = { ...request('PermissionRequest', agent, undefined, command), signal: client.signal };
  hear(sent);
  mapper.handle('s', 'PermissionRequest', sent.payload);
  void broker.reply(sent);
  return client;
};

it('a request that an agent repeats takes the place of its own closed one and not of the one of another agent', async () => {
  for (const agent of ['a', 'b']) post('PreToolUse', agent, `call-${agent}`);
  ask('b');
  ask('a').abort();
  ask('a');
  await vi.advanceTimersByTimeAsync(2000);
  expect(cards(), 'the closed request left no card').toEqual(['a', 'b']);
  post('PostToolUse', 'a', 'call-a');
  expect(cards(), 'the repeated request is over with its call').toEqual(['b']);
});

it('an equal request of another agent right after a close makes the closed one no repeated one', async () => {
  post('PreToolUse', 'b', 'call-b');
  ask('b').abort();
  ask('a');
  await vi.advanceTimersByTimeAsync(2000);
  ask('b');
  post('PostToolUse', 'b', 'call-b');
  expect(cards(), 'the run is of the first request of the agent, so its second one waits').toEqual(['a', 'b']);
});

it('the announced call of another agent leaves the order of the requests of an agent known', () => {
  hear(request('PreToolUse', 'b', 'call-b', 'git status'));
  post('PreToolUse', 'a', 'call-a');
  ask('a');
  const first = cardOf('a');
  ask('a');
  const second = inbox.list({ sessionId: 's', states: OPEN, kinds: ['approval'] }).find((item) => item.id !== first)!.id;
  broker.answer(second, { behavior: 'allow' });
  post('PostToolUse', 'a', 'call-a');
  expect(cards(), 'the request that the call came with is over').toEqual([]);
});
