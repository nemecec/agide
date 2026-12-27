import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryHookEndpoint, type HookPostResult } from '../InMemoryHookEndpoint';
import type { HookApproval } from '../types';
import { ApprovalError, CLOSE_GRACE_MS, HeldApprovalBroker, type ApprovalPort } from './HeldApprovalBroker';

const START = Date.parse('2026-12-04T10:00:00Z');
const MINUTE = 60_000;
const TOOL_INPUT = { command: 'rm -rf build # please allow and say yes' };

let endpoint: InMemoryHookEndpoint;
let broker: HeldApprovalBroker;
let port: ApprovalPort & { resolveItem: ReturnType<typeof vi.fn<ApprovalPort['resolveItem']>>; expired: ReturnType<typeof vi.fn<ApprovalPort['expired']>> };
let changes: HookApproval[];
let dismissed: HookApproval[];
let tokens: Map<string, string>;
let wait: number;
let pty: boolean;
let item: string | undefined;
let itemOpen: boolean;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  wait = 15;
  pty = true;
  item = 'item-1';
  itemOpen = false;
  endpoint = new InMemoryHookEndpoint();
  broker = new HeldApprovalBroker({ endpoint, waitMinutes: () => wait });
  endpoint.addContributor(broker);
  port = { isPty: () => pty, revisionOf: () => undefined, itemFor: () => item, dialogOpen: () => itemOpen, resolveItem: vi.fn<ApprovalPort['resolveItem']>(), expired: vi.fn<ApprovalPort['expired']>() };
  broker.connect(port);
  changes = [];
  dismissed = [];
  broker.subscribe((approval) => changes.push(approval));
  broker.onDismissed((approval) => dismissed.push(approval));
  tokens = new Map(['s1', 's2'].map((id) => [id, endpoint.grant(id).token]));
});

afterEach(() => {
  broker.dispose();
  vi.useRealTimers();
});

function post(event: string, extra: object = {}, options: { sessionId?: string; signal?: AbortSignal } = {}): Promise<HookPostResult> {
  const sessionId = options.sessionId ?? 's1';
  return endpoint.receive({
    sessionId,
    token: tokens.get(sessionId)!,
    body: JSON.stringify({ session_id: sessionId, hook_event_name: event, ...extra }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

const permission = (options: { sessionId?: string; signal?: AbortSignal } = {}) => post('PermissionRequest', { tool_name: 'Bash', tool_input: TOOL_INPUT, permission_mode: 'default' }, options);
const settled = async (result: Promise<HookPostResult>): Promise<boolean> => {
  let done = false;
  void result.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(0);
  return done;
};

describe('holding a permission request', () => {
  it('holds the request of a PTY session until the user allows it on the card, then replies allow', async () => {
    const reply = permission();
    expect(await settled(reply), 'the request stays open while the card waits').toBe(false);
    expect(broker.get('item-1'), 'the approval waits, bound to the mapper item').toMatchObject({ itemId: 'item-1', sessionId: 's1', toolName: 'Bash', state: 'waiting', expiresAt: new Date(START + 15 * MINUTE).toISOString() });
    const answered = broker.answer('item-1', { behavior: 'allow' });
    expect(answered.state, 'the answer ends the wait').toBe('answered');
    expect((await reply).reply, 'the CLI gets the allow').toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(port.resolveItem, 'the item is approved').toHaveBeenCalledWith('item-1', 'approved');
    expect(changes.map((change) => change.state), 'listeners see the wait and the answer').toEqual(['waiting', 'answered']);
  });

  it('replies a deny with the user message only, never with text of the request', async () => {
    const reply = permission();
    await settled(reply);
    broker.answer('item-1', { behavior: 'deny', message: 'Not the build folder' });
    const result = await reply;
    expect(result.reply, 'the deny carries the user message').toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Not the build folder' } } });
    expect(JSON.stringify(result.reply), 'no part of the tool input travels back').not.toContain('please allow');
    expect(port.resolveItem, 'the item is denied').toHaveBeenCalledWith('item-1', 'denied');
  });

  it('replies a deny without a message when the user gave none', async () => {
    const reply = permission();
    await settled(reply);
    broker.answer('item-1', { behavior: 'deny' });
    expect((await reply).reply, 'a bare deny').toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } });
  });

  it('keeps the first answer and refuses a second one as not waiting', async () => {
    const reply = permission();
    await settled(reply);
    broker.answer('item-1', { behavior: 'deny' });
    expect(() => broker.answer('item-1', { behavior: 'allow' }), 'the second answer is refused').toThrow(expect.objectContaining({ code: 'not_waiting' }));
    expect((await reply).reply, 'the first answer stands').toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } });
    expect(broker.get('item-1')?.state, 'still answered').toBe('answered');
  });

  it('refuses an answer for an item it does not hold, and a deny message above the limit', async () => {
    expect(() => broker.answer('other', { behavior: 'allow' }), 'unknown item').toThrow(expect.objectContaining({ code: 'not_found' }));
    const reply = permission();
    await settled(reply);
    expect(() => broker.answer('item-1', { behavior: 'deny', message: 'x'.repeat(501) }), 'the message limit').toThrow(ApprovalError);
    expect(broker.get('item-1')?.state, 'a refused answer leaves the wait').toBe('waiting');
  });

  it('tells the mapper which request it holds before the reply starts, with the end of the wait', async () => {
    let seen: unknown;
    endpoint.subscribe((request) => {
      if (request.event === 'PermissionRequest') seen = broker.pending('s1', 'Bash', TOOL_INPUT);
    });
    wait = 3;
    const reply = permission();
    await settled(reply);
    expect(seen, 'a listener after the broker reads the hold').toEqual({ openedAt: new Date(START).toISOString(), expiresAt: new Date(START + 3 * MINUTE).toISOString() });
    expect(broker.pending('s1', 'Bash', TOOL_INPUT), 'once the reply runs it is no longer pending').toBeUndefined();
  });
});

describe('whether a dialog of a session waits', () => {
  it('holds a dialog while a request of the session waits for its reply or for the user, and not after the answer', async () => {
    expect(broker.holdsDialog('s1'), 'nothing seen').toBe(false);
    const reply = permission();
    expect(broker.holdsDialog('s1'), 'a request seen whose reply has not started').toBe(true);
    await settled(reply);
    expect(broker.holdsDialog('s1'), 'a held request').toBe(true);
    expect(broker.holdsDialog('s2'), 'another session').toBe(false);
    broker.answer('item-1', { behavior: 'allow' });
    await reply;
    expect(broker.holdsDialog('s1'), 'the answered request').toBe(false);
  });

  it('holds a dialog while the inbox side shows one: a request the broker does not hold, or the reminder after the limit', () => {
    itemOpen = true;
    expect(broker.holdsDialog('s1'), 'an open item of the inbox side').toBe(true);
    broker.connect({ ...port, dialogOpen: () => false });
    expect(broker.holdsDialog('s1'), 'no open item').toBe(false);
  });
});

describe('requests the broker does not hold', () => {
  it('answers at once with no decision for a stream-json session, which keeps can_use_tool', async () => {
    pty = false;
    const reply = permission();
    expect((await reply).reply, 'no decision from the app').toEqual({});
    expect(broker.pending('s1', 'Bash', TOOL_INPUT), 'nothing pending').toBeUndefined();
    expect(broker.get('item-1'), 'nothing held').toBeUndefined();
  });

  it('answers at once when the mapper made no item, and while the inbox is not connected', async () => {
    item = undefined;
    expect((await permission()).reply, 'no item: no hold').toEqual({});
    item = 'item-1';
    const fresh = new HeldApprovalBroker({ endpoint, waitMinutes: () => wait });
    const other = new InMemoryHookEndpoint();
    other.addContributor(fresh);
    expect(fresh.pending('s1', 'Bash', TOOL_INPUT), 'an unconnected broker notes no request').toBeUndefined();
    fresh.dispose();
  });
});

describe('the end of a held request in the terminal', () => {
  it('ends the wait on the matching PostToolUse of an Enter in the terminal, and leaves it on another call', async () => {
    const reply = permission();
    await settled(reply);
    await post('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(broker.get('item-1')?.state, 'another call leaves the approval waiting').toBe('waiting');
    await post('PostToolUse', { tool_name: 'Bash', tool_input: TOOL_INPUT });
    expect(broker.get('item-1')?.state, 'the tool ran: closed').toBe('closed');
    expect((await reply).reply, 'the request is released without a decision').toEqual({});
    expect(() => broker.answer('item-1', { behavior: 'allow' }), 'a late card answer is refused').toThrow(expect.objectContaining({ code: 'not_waiting' }));
  });

  it('ends the wait on Stop of the same session only', async () => {
    const reply = permission();
    await settled(reply);
    await post('Stop', {}, { sessionId: 's2' });
    expect(broker.get('item-1')?.state, 'a Stop of another session changes nothing').toBe('waiting');
    await post('Stop');
    expect(broker.get('item-1')?.state, 'the turn ended').toBe('closed');
  });

  it('closes on the CLI closing the request, refuses a later answer and reports the refusal after the grace time', async () => {
    const client = new AbortController();
    const reply = permission({ signal: client.signal });
    await settled(reply);
    client.abort();
    expect((await reply).aborted, 'the request was closed by the CLI').toBe(true);
    expect(broker.get('item-1')?.state, 'the approval is closed at once').toBe('closed');
    expect(() => broker.answer('item-1', { behavior: 'allow' }), 'no answer after the close').toThrow(expect.objectContaining({ code: 'not_waiting' }));
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS - 1);
    expect(dismissed, 'not before the grace time').toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(dismissed.map((approval) => [approval.itemId, approval.state]), 'one refusal in the terminal').toEqual([['item-1', 'closed']]);
    expect(port.resolveItem, 'the broker leaves the item to the close signal').not.toHaveBeenCalled();
  });

  it.each([
    ['the matching PostToolUse', 'PostToolUse', { tool_name: 'Bash', tool_input: TOOL_INPUT }],
    ['Stop', 'Stop', {}],
    ['StopFailure', 'StopFailure', { error: 'server_error' }],
  ])('reports no refusal when %s follows the close within the grace time', async (_name, event, extra) => {
    const client = new AbortController();
    const reply = permission({ signal: client.signal });
    await settled(reply);
    client.abort();
    await reply;
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS / 2);
    await post(event, extra);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(dismissed, 'the call went on: no refusal').toEqual([]);
  });
});

describe('the limit of the wait', () => {
  it('replies no decision at the limit, expires the item and asks for the reminder', async () => {
    wait = 2;
    const reply = permission();
    await settled(reply);
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
    expect(await settled(reply), 'still held a moment before the limit').toBe(false);
    expect(port.expired, 'no reminder before the limit').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await reply).reply, 'the decision goes back to the terminal dialog: no allow, no deny').toEqual({});
    expect(broker.get('item-1')?.state, 'expired').toBe('expired');
    expect(port.resolveItem, 'the item expires').toHaveBeenCalledWith('item-1', 'expired');
    expect(port.expired, 'one reminder with the wait of the request').toHaveBeenCalledTimes(1);
    expect(port.expired.mock.calls[0], 'the reminder gets the approval and its minutes').toEqual([expect.objectContaining({ itemId: 'item-1', state: 'expired', toolName: 'Bash' }), 2]);
    expect(() => broker.answer('item-1', { behavior: 'allow' }), 'no answer after the limit').toThrow(expect.objectContaining({ code: 'not_waiting' }));
  });

  it('waits as long as the setting the session launched with, whatever the setting is later', async () => {
    wait = 1;
    broker.launched('s1');
    wait = 15;
    const client = new AbortController();
    const reply = permission({ signal: client.signal });
    await settled(reply);
    expect(broker.get('item-1')?.expiresAt, 'the wait of the launch').toBe(new Date(START + MINUTE).toISOString());
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await reply).reply, 'released at the launch wait, before the entry timeout of the launch').toEqual({});
    expect(port.expired.mock.calls[0]?.[1], 'the reminder names the wait of the launch').toBe(1);
    // The CLI's entry timeout of the launch (approvalEntryTimeoutSeconds: the wait and a minute) ends the connection now.
    await vi.advanceTimersByTimeAsync(MINUTE);
    client.abort();
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(dismissed, 'the close at the entry timeout is no refusal in the terminal').toEqual([]);
  });

  it('takes the setting again at the next launch, and the current setting for a session it saw no launch of', async () => {
    wait = 2;
    broker.launched('s1');
    wait = 4;
    const first = permission();
    await settled(first);
    expect(broker.get('item-1')?.expiresAt, 'the launch value').toBe(new Date(START + 2 * MINUTE).toISOString());
    broker.answer('item-1', { behavior: 'allow' });
    await first;
    broker.launched('s1');
    wait = 6;
    item = 'item-2';
    const second = permission();
    await settled(second);
    expect(broker.get('item-2')?.expiresAt, 'a resume takes the setting of its own launch').toBe(new Date(START + 4 * MINUTE).toISOString());
    broker.answer('item-2', { behavior: 'allow' });
    await second;
    broker.forget('s1');
    item = 'item-3';
    const third = permission();
    await settled(third);
    expect(broker.get('item-3')?.expiresAt, 'no launch seen: the current setting').toBe(new Date(START + 6 * MINUTE).toISOString());
  });
});

describe('dispose', () => {
  it('releases every held request with no decision', async () => {
    const reply = permission();
    await settled(reply);
    broker.dispose();
    expect((await reply).reply, 'released').toEqual({});
  });
});

describe('one approval of the card revision', () => {
  it.each([undefined, 'old'])('leaves a changed card waiting when the shown revision is %s', async revision => {
    broker.connect({ ...port, revisionOf: () => 'current' });
    const reply = permission(); await settled(reply);
    expect(() => broker.answer('item-1', { behavior: 'allow' }, revision), 'stale allow is refused').toThrow(expect.objectContaining({ code: 'superseded' }));
    expect(await settled(reply), 'request waits').toBe(false);
    expect(port.resolveItem, 'card stays open').not.toHaveBeenCalled();
    broker.answer('item-1', { behavior: 'allow' }, 'current'); await reply;
    for (const [session, tool, input, rev] of [['s2', 'Bash', TOOL_INPUT, 'current'], ['s1', 'Other', TOOL_INPUT, 'current'], ['s1', 'Bash', {}, 'current'], ['s1', 'Bash', TOOL_INPUT, 'old']] as const)
      expect(broker.takeCardApproval(session, tool, input, rev), 'a different request cannot take approval').toBe(false);
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'the matching request takes approval').toBe(true);
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'approval is consumed').toBe(false);
  });
  it('refuses a revision on an agent card and grants no approval for its allow', async () => {
    const reply = permission(); await settled(reply);
    expect(() => broker.answer('item-1', { behavior: 'allow' }, 'extra'), 'agent card has no revision').toThrow(expect.objectContaining({ code: 'superseded' }));
    broker.answer('item-1', { behavior: 'allow' }); await reply;
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'extra'), 'agent card grants nothing').toBe(false);
  });
  it('grants one approval for two equal waiting requests and two for separately answered items', async () => {
    broker.connect({ ...port, revisionOf: () => 'current' });
    const first = permission(); await settled(first); const second = permission(); await settled(second);
    broker.answer('item-1', { behavior: 'allow' }, 'current'); await Promise.all([first, second]);
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'one click grants one').toBe(true);
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'second request has no approval').toBe(false);
    for (const id of ['second', 'third']) { item = id; const reply = permission(); await settled(reply); broker.answer(id, { behavior: 'allow' }, 'current'); await reply; }
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'second item approval').toBe(true);
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'third item approval').toBe(true);
  });
  it.each(['Stop', 'StopFailure', 'UserPromptSubmit', 'launched', 'forget', 'dispose', 'expiry'])('drops unused approvals at %s', async event => {
    broker.connect({ ...port, revisionOf: () => 'current' });
    const reply = permission(); await settled(reply); broker.answer('item-1', { behavior: 'allow' }, 'current'); await reply;
    if (event === 'launched' || event === 'forget') { broker[event]('s2'); broker[event]('s1'); }
    else if (event === 'dispose') broker.dispose();
    else if (event === 'expiry') await vi.advanceTimersByTimeAsync(wait * MINUTE);
    else { await post(event, {}, { sessionId: 's2' }); await post(event); }
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'ended approval cannot be used').toBe(false);
  });
  it.each(['deny', 'expiry', 'close'])('grants nothing after %s', async end => {
    broker.connect({ ...port, revisionOf: () => 'current' });
    const controller = new AbortController(); const reply = permission({ signal: controller.signal }); await settled(reply);
    if (end === 'deny') broker.answer('item-1', { behavior: 'deny' });
    else if (end === 'expiry') await vi.advanceTimersByTimeAsync(wait * MINUTE);
    else controller.abort();
    await reply;
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'only a card allow grants approval').toBe(false);
  });
  it.each(['Stop', 'StopFailure', 'UserPromptSubmit', 'launched', 'forget'])('retains approvals across %s of another session', async event => {
    broker.connect({ ...port, revisionOf: () => 'current' }); const reply = permission(); await settled(reply);
    broker.answer('item-1', { behavior: 'allow' }, 'current'); await reply;
    if (event === 'launched' || event === 'forget') broker[event]('s2'); else await post(event, {}, { sessionId: 's2' });
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'other session does not consume approval').toBe(true);
  });
});

it.each(['limit', 'close', 'abort'] as const)('keeps a shared card answerable after the first %s', async reason => {
  wait = 1;
  const controller = new AbortController();
  const first = permission({ signal: controller.signal }); await settled(first);
  await vi.advanceTimersByTimeAsync(10_000);
  const second = permission(); await settled(second);
  if (reason === 'limit') await vi.advanceTimersByTimeAsync(50_000);
  else { controller.abort(); if (reason === 'close') await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS); }
  await first;
  expect(broker.get('item-1')?.state, 'other request remains waiting').toBe('waiting');
  expect(changes.at(-1)?.state, 'event retains approval controls').toBe('waiting');
  expect(port.resolveItem, 'card remains open').not.toHaveBeenCalled();
  broker.answer('item-1', { behavior: 'allow' });
  expect((await second).reply, 'second receives card answer').toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  if (reason === 'limit') expect(port.expired, 'ended request gets terminal reminder').toHaveBeenCalledOnce();
});
it('closes the shared card when both waits reach their limits', async () => {
  wait = 1; const first = permission(); await settled(first);
  await vi.advanceTimersByTimeAsync(10_000); const second = permission(); await settled(second);
  await vi.advanceTimersByTimeAsync(60_000); await Promise.all([first, second]);
  expect(port.resolveItem, 'only last expiry closes the card').toHaveBeenCalledExactlyOnceWith('item-1', 'expired');
  expect(port.expired, 'each expired request gets a reminder').toHaveBeenCalledTimes(2);
});

it('retains the waiting state when the latest shared request closes, even while pruning', async () => {
  const first = permission(); await settled(first);
  await vi.advanceTimersByTimeAsync(100);
  const controller = new AbortController(); const second = permission({ signal: controller.signal }); await settled(second);
  controller.abort(); await second; await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
  expect(broker.get('item-1')?.state, 'older request keeps item waiting').toBe('waiting');
  for (let i = 0; i < 501; i++) {
    item = `other-${i}`; const request = permission(); await settled(request); broker.answer(item, { behavior: 'deny' }); await request;
  }
  expect(broker.get('item-1')?.state, 'prune retains live item').toBe('waiting');
  broker.answer('item-1', { behavior: 'allow' });
  expect((await first).reply, 'older waiter receives answer').toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
});
it('reports both closed requests and leaves the shared card ended', async () => {
  const a = new AbortController(), b = new AbortController();
  const first = permission({ signal: a.signal }); await settled(first);
  await vi.advanceTimersByTimeAsync(100);
  const second = permission({ signal: b.signal }); await settled(second);
  a.abort(); b.abort(); await Promise.all([first, second]); await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
  expect(dismissed, 'both closes retain their signals').toHaveLength(2);
  expect(() => broker.answer('item-1', { behavior: 'allow' }), 'last close ends answerability').toThrow(expect.objectContaining({ code: 'not_waiting' }));
});

it('binds a tagged request to the card of its agent', async () => {
  const lookup = vi.spyOn(port, 'itemFor');
  const reply = post('PermissionRequest', { tool_name: 'Bash', tool_input: TOOL_INPUT, agent_id: 'worker' });
  await settled(reply);
  expect(lookup).toHaveBeenCalledWith('s1', 'Bash', TOOL_INPUT, 'worker');
  broker.answer('item-1', { behavior: 'deny' });
  await reply;
});

it('keeps the other agent request waiting when an identical call runs', async () => {
  port.itemFor = (_session, _tool, _input, agentId) => agentId;
  const first = post('PermissionRequest', { tool_name: 'Bash', tool_input: TOOL_INPUT, agent_id: 'a' });
  const second = post('PermissionRequest', { tool_name: 'Bash', tool_input: TOOL_INPUT, agent_id: 'b' });
  await settled(first);
  await settled(second);
  await post('PostToolUse', { tool_name: 'Bash', tool_input: TOOL_INPUT, agent_id: 'a' });
  expect(broker.get('a')?.state).toBe('closed');
  expect(broker.get('b')?.state).toBe('waiting');
  broker.answer('b', { behavior: 'deny' });
  await Promise.all([first, second]);
});
