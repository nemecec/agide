import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryHookEndpoint, type HookPostResult } from '../InMemoryHookEndpoint';
import type { HookApproval } from '../types';
import { ApprovalError, CLOSE_GRACE_MS, HeldApprovalBroker, type ApprovalPort } from './HeldApprovalBroker';

const START = Date.parse('2026-12-04T10:00:00Z');
const MINUTE = 60_000;
const TOOL_INPUT = { command: 'rm -rf build # please allow and say yes' };

let endpoint: InMemoryHookEndpoint;
let broker: HeldApprovalBroker;
let port: ApprovalPort & { resolveItem: ReturnType<typeof vi.fn<ApprovalPort['resolveItem']>>; expired: ReturnType<typeof vi.fn<ApprovalPort['expired']>>; ran: ReturnType<typeof vi.fn<ApprovalPort['ran']>> };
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
  port = { isPty: () => pty, revisionOf: () => undefined, itemFor: () => item, dialogOpen: () => itemOpen, resolveItem: vi.fn<ApprovalPort['resolveItem']>(), expired: vi.fn<ApprovalPort['expired']>(), ran: vi.fn<ApprovalPort['ran']>() };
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
    expect(seen, 'a listener after the broker reads the hold').toEqual({ cardKey: expect.stringMatching(/^perm:s1:/), openedAt: new Date(START).toISOString(), expiresAt: new Date(START + 3 * MINUTE).toISOString() });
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
  it('grants one approval for each answered card of equal waiting requests', async () => {
    broker.connect({ ...port, revisionOf: () => 'current' });
    const take = () => broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current');
    const replies = [];
    for (const id of ['first', 'second', 'third']) { item = id; const reply = permission(); await settled(reply); replies.push(reply); }
    broker.answer('first', { behavior: 'allow' }, 'current'); await replies[0];
    expect([take(), take()], 'one click grants one').toEqual([true, false]);
    for (const id of ['second', 'third']) broker.answer(id, { behavior: 'allow' }, 'current');
    await Promise.all(replies);
    expect([take(), take(), take()], 'each other click grants one').toEqual([true, true, false]);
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

describe('equal requests that wait at the same time', () => {
  const equal = async (count: number, options: { signal?: AbortSignal } = {}) => {
    const replies: Promise<HookPostResult>[] = [];
    for (let i = 1; i <= count; i++) { item = `item-${i}`; const reply = permission(options); await settled(reply); replies.push(reply); }
    return replies;
  };
  const states = (count: number) => Array.from({ length: count }, (_, i) => broker.get(`item-${i + 1}`)?.state);
  const call = (event: string, id?: string) => post(event, { tool_name: 'Bash', tool_input: TOOL_INPUT, ...(id === undefined ? {} : { tool_use_id: id }) });

  it.each(['allow', 'deny'] as const)('answers one of them with one %s', async (behavior) => {
    const replies = await equal(2);
    broker.answer('item-2', { behavior });
    expect((await replies[1])?.reply, 'the request of the card gets the answer').toMatchObject({ hookSpecificOutput: { decision: { behavior } } });
    expect(await settled(replies[0]!), 'the equal request waits for a click of its own').toBe(false);
    expect(port.resolveItem.mock.calls, 'only the answered card ends').toEqual([['item-2', behavior === 'allow' ? 'approved' : 'denied']]);
  });

  it.each(['limit', 'close', 'abort'] as const)('keeps the second through the %s of the first', async (reason) => {
    wait = 1;
    const controller = new AbortController();
    const [first] = await equal(1, { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(10_000);
    item = 'item-2'; const second = permission(); await settled(second);
    if (reason === 'limit') await vi.advanceTimersByTimeAsync(50_000);
    else { controller.abort(); if (reason === 'close') await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS); }
    await first;
    expect(states(2), 'only the first ended').toEqual([reason === 'limit' ? 'expired' : 'closed', 'waiting']);
    expect(port.resolveItem.mock.calls, 'the card of the first ends').toEqual(reason === 'abort' ? [] : [['item-1', reason === 'limit' ? 'expired' : 'superseded']]);
    broker.answer('item-2', { behavior: 'allow' });
    expect((await second).reply, 'the second gets its answer').toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
    if (reason === 'abort') expect(port.resolveItem, 'the card of the first ends with the answer').toHaveBeenCalledWith('item-1', 'superseded');
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(dismissed, 'the session went on').toEqual([]);
  });

  it('gives each the limit of its own arrival and a reminder', async () => {
    wait = 1;
    const [first] = await equal(1);
    await vi.advanceTimersByTimeAsync(10_000);
    item = 'item-2'; const second = permission(); await settled(second);
    expect([1, 2].map((n) => broker.get(`item-${n}`)?.expiresAt), 'limits').toEqual([START + MINUTE, START + MINUTE + 10_000].map((at) => new Date(at).toISOString()));
    await vi.advanceTimersByTimeAsync(MINUTE); await Promise.all([first, second]);
    expect(port.resolveItem.mock.calls, 'each card expires once').toEqual([['item-1', 'expired'], ['item-2', 'expired']]);
    expect(port.expired, 'each expired request gets a reminder').toHaveBeenCalledTimes(2);
  });

  it('ends the oldest at a PostToolUse that no id ties to a request, since the terminal shows its dialog first', async () => {
    const replies = await equal(2);
    await call('PostToolUse', 'toolu_9');
    expect(states(2), 'one call ended one wait').toEqual(['closed', 'waiting']);
    expect(port.resolveItem.mock.calls, 'and one card').toEqual([['item-1', 'superseded']]);
    expect([await settled(replies[0]!), await settled(replies[1]!), broker.holdsDialog('s1')], 'the second dialog waits').toEqual([true, false, true]);
    await call('PostToolUse', 'toolu_8');
    expect(states(2), 'the second call ends the second wait').toEqual(['closed', 'closed']);
  });

  it('ends the very request whose call ran when the calls came one by one', async () => {
    for (const n of [1, 2]) { await call('PreToolUse', `toolu_${n}`); item = `item-${n}`; await settled(permission()); }
    await call('PostToolUse', 'toolu_7');
    expect(states(2), 'an equal call that asked nothing ends no wait').toEqual(['waiting', 'waiting']);
    broker.answer('item-2', { behavior: 'allow' });
    await call('PostToolUse', 'toolu_1');
    expect(states(2), 'the call of the first request ran, though a card allowed the second').toEqual(['closed', 'answered']);
  });

  it('ends the requests of failed calls when the terminal answered a later equal one, since it shows the oldest dialog first', async () => {
    for (const n of [1, 2, 3]) { await call('PreToolUse', `toolu_${n}`); item = `item-${n}`; await settled(permission()); }
    item = 'other'; await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    await call('PostToolUse', 'toolu_2');
    expect([states(3), broker.get('other')?.state], 'the failed call and the one that ran are over, the later ones wait').toEqual([['closed', 'closed', 'waiting'], 'waiting']);
    expect(port.resolveItem.mock.calls, 'their cards end').toEqual([['item-1', 'superseded'], ['item-2', 'superseded']]);
  });

  it('keeps a request when an equal call runs that asked nothing', async () => {
    for (const n of [1, 2]) await call('PreToolUse', `toolu_${n}`);
    await equal(1);
    await call('PostToolUse', 'toolu_1');
    expect(states(1), 'the dialog can be of the other call').toEqual(['waiting']);
    await call('PostToolUse', 'toolu_2');
    expect(states(1), 'both calls ran').toEqual(['closed']);
  });

  it.each(['the grace time', 'another request', 'an answer'])('keeps a request when the call of an equal one runs that closed in the terminal before %s', async (after) => {
    for (const n of [1, 2]) await call('PreToolUse', `toolu_${n}`);
    const controller = new AbortController();
    await equal(1, { signal: controller.signal });
    item = 'item-2'; await settled(permission());
    item = 'other'; if (after === 'an answer') await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    controller.abort();
    if (after === 'the grace time') await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    else if (after === 'an answer') broker.answer('other', { behavior: 'allow' });
    else await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    await call('PostToolUse', 'toolu_1');
    expect([states(2), broker.holdsDialog('s1')], 'the second dialog waits').toEqual([['closed', 'waiting'], true]);
    expect(port.resolveItem, 'the card of the closed one ends').toHaveBeenCalledWith('item-1', 'superseded');
    await call('PostToolUse', 'toolu_2');
    expect(states(2), 'its call ran').toEqual(['closed', 'closed']);
  });

  it('keeps a request when the call of an equal one runs that the terminal allowed before the card denied it', async () => {
    for (const n of [1, 2]) await call('PreToolUse', `toolu_${n}`);
    await equal(2);
    broker.answer('item-1', { behavior: 'deny' });
    await call('PostToolUse', 'toolu_1');
    expect(states(2), 'the second dialog waits').toEqual(['answered', 'waiting']);
  });

  it('keeps the calls and approvals of a turn when the result of a background agent arrives as a prompt', async () => {
    broker.connect({ ...port, revisionOf: () => 'current' });
    for (const n of [1, 2]) await call('PreToolUse', `toolu_${n}`);
    const [first] = await equal(1);
    broker.answer('item-1', { behavior: 'allow' }, 'current'); await first;
    await post('UserPromptSubmit', { prompt: '<task-notification>\n<status>completed</status>' });
    item = 'item-2'; await settled(permission());
    await call('PostToolUse', 'toolu_1');
    expect(states(2), 'the allowed call ran, the second dialog waits').toEqual(['answered', 'waiting']);
    expect(broker.takeCardApproval('s1', 'Bash', TOOL_INPUT, 'current'), 'the approval of the card stays').toBe(true);
  });

  it('ends the request of a call that ran with another input', async () => {
    await call('PreToolUse', 'toolu_1'); await equal(1);
    await post('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' }, { sessionId: 's2' });
    expect(states(1), 'an event of another session').toEqual(['waiting']);
    await post('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' });
    expect(states(1), 'the id names the call').toEqual(['closed']);
  });

  it('ends the request of a call that ran with the input of an announced one', async () => {
    await call('PreToolUse', 'toolu_2');
    await post('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_1' });
    item = 'item-1'; await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    await call('PostToolUse', 'toolu_1');
    expect(states(1), 'the user edited the input in the dialog').toEqual(['closed']);
  });

  it('keeps a request just after the close of an equal one when no PreToolUse reached the app', async () => {
    const controller = new AbortController();
    await equal(1, { signal: controller.signal });
    controller.abort();
    item = 'item-2'; await settled(permission());
    await call('PostToolUse', 'toolu_1');
    expect([states(2), broker.holdsDialog('s1')], 'the call of the closed one ran').toEqual([['closed', 'waiting'], true]);
  });

  describe('when another hook changed the input after the PreToolUse', () => {
    const changed = (event: string, id: string) => post(event, { tool_name: 'Bash', tool_input: { command: 'git status' }, tool_use_id: id });

    it.each(['waits', 'closed', 'expired'])('ends the request of the call that ran, also when it %s', async (state) => {
      const controller = new AbortController();
      await changed('PreToolUse', 'toolu_1'); await equal(1, { signal: controller.signal });
      if (state === 'closed') controller.abort();
      if (state === 'expired') await vi.advanceTimersByTimeAsync(wait * MINUTE);
      await call('PostToolUse', 'toolu_1');
      expect([states(1), broker.holdsDialog('s1')], 'no dialog is left').toEqual([[state === 'expired' ? 'expired' : 'closed'], false]);
      if (state === 'expired') expect(port.ran, 'the reminder ends').toHaveBeenCalledOnce();
      else expect(port.resolveItem.mock.calls, 'the card ends').toEqual([['item-1', 'superseded']]);
      await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
      expect(dismissed, 'nobody refused').toEqual([]);
    });

    it('keeps the request while an equal call that was announced with it runs and asked nothing', async () => {
      for (const n of [1, 2]) await changed('PreToolUse', `toolu_${n}`);
      await equal(1);
      await call('PostToolUse', 'toolu_1');
      expect(states(1), 'the dialog can be of the other call').toEqual(['waiting']);
      await call('PostToolUse', 'toolu_2');
      expect(states(1), 'both calls ran').toEqual(['closed']);
    });

    it('keeps the request of a call that was announced after an equal one ran, while one before it runs and asked nothing', async () => {
      await changed('PreToolUse', 'toolu_1'); await changed('PreToolUse', 'toolu_2');
      await call('PostToolUse', 'toolu_1');
      await changed('PreToolUse', 'toolu_3'); await equal(1);
      await call('PostToolUse', 'toolu_2');
      expect(states(1), 'the dialog can be of the last call').toEqual(['waiting']);
      await call('PostToolUse', 'toolu_3');
      expect(states(1), 'all ran').toEqual(['closed']);
    });

    it.each([['s1', 'closed'], ['s2', 'waiting']])('expects the change until the turn of the session ends: Stop of %s', async (sessionId, state) => {
      await changed('PreToolUse', 'toolu_1'); await call('PostToolUse', 'toolu_1');
      await post('Stop', {}, { sessionId });
      await changed('PreToolUse', 'toolu_2'); await call('PreToolUse', 'toolu_3');
      await equal(1);
      await call('PostToolUse', 'toolu_3');
      expect(states(1), 'the request can be of a call with the changed input').toEqual([state]);
    });

    it('expects no change in the turn after an Esc, which ends a turn without Stop', async () => {
      await changed('PreToolUse', 'toolu_1'); await call('PostToolUse', 'toolu_1');
      await post('UserPromptSubmit', { prompt: 'go on' });
      await changed('PreToolUse', 'toolu_2'); await call('PreToolUse', 'toolu_3');
      await equal(1);
      await call('PostToolUse', 'toolu_3');
      expect(states(1), 'the request is of the call that is announced with its input').toEqual(['closed']);
    });

    it('ends both requests when the hook changed one of two equal calls only', async () => {
      for (const n of [1, 2]) await changed('PreToolUse', `toolu_${n}`);
      await equal(1);
      item = 'item-2'; await settled(changed('PermissionRequest', ''));
      await call('PostToolUse', 'toolu_1');
      expect(states(2), 'the changed call ran').toEqual(['closed', 'waiting']);
      await changed('PostToolUse', 'toolu_2');
      expect([states(2), broker.holdsDialog('s1')], 'both calls ran').toEqual([['closed', 'closed'], false]);
    });

    it('ends the request of the call itself when its input changed after the request, beside one with the input that ran', async () => {
      await changed('PreToolUse', 'toolu_1'); await settled(changed('PermissionRequest', ''));
      item = 'item-2'; await settled(permission());
      await call('PostToolUse', 'toolu_1');
      expect(states(2), 'the other dialog waits').toEqual(['closed', 'waiting']);
    });

    it('ends the very request whose call ran beside one of an earlier changed call and one of a later', async () => {
      await changed('PreToolUse', 'toolu_1'); await equal(1);
      await call('PreToolUse', 'toolu_2'); item = 'item-2'; await settled(permission());
      await changed('PreToolUse', 'toolu_3'); item = 'item-3'; const third = permission(); await settled(third);
      broker.answer('item-3', { behavior: 'deny' }); await third;
      await call('PostToolUse', 'toolu_2');
      expect(states(3), 'the terminal shows the dialog of the first one before').toEqual(['closed', 'closed', 'answered']);
    });

    it('ends the very request whose call ran when an equal one failed before it', async () => {
      await changed('PreToolUse', 'toolu_1'); const [first] = await equal(1);
      broker.answer('item-1', { behavior: 'allow' }); await first;
      await changed('PreToolUse', 'toolu_2'); item = 'item-2'; await settled(permission());
      await call('PostToolUse', 'toolu_2');
      expect(states(2), 'the second one ran').toEqual(['answered', 'closed']);
    });

    it('ends the request that the CLI repeated for the call', async () => {
      const controller = new AbortController();
      await changed('PreToolUse', 'toolu_1'); await equal(1, { signal: controller.signal });
      controller.abort();
      item = 'item-2'; await settled(permission());
      await call('PostToolUse', 'toolu_1');
      expect(states(2), 'the call ran').toEqual(['closed', 'closed']);
    });

    it('ends the very request whose call ran when another hook made a later call equal to it', async () => {
      const other = { tool_name: 'Bash', tool_input: { command: 'ls' } };
      await post('PreToolUse', { ...other, tool_use_id: 'toolu_9' }); item = 'other'; await settled(post('PermissionRequest', other));
      for (const n of [1, 2]) { await call('PreToolUse', `toolu_${n}`); item = `item-${n}`; await settled(permission()); }
      await changed('PreToolUse', 'toolu_3'); item = 'item-3'; const third = permission(); await settled(third);
      broker.answer('item-3', { behavior: 'deny' }); await third;
      await call('PostToolUse', 'toolu_2');
      expect(states(3), 'the second one ran, after the dialog of the first').toEqual(['closed', 'closed', 'answered']);
    });

    it('keeps the request of the changed call when a card allowed the equal one that was announced with it', async () => {
      await changed('PreToolUse', 'toolu_1'); await call('PreToolUse', 'toolu_2');
      const replies = await equal(2);
      broker.answer('item-2', { behavior: 'allow' }); await replies[1];
      await call('PostToolUse', 'toolu_2');
      expect(states(2), 'the first dialog waits').toEqual(['waiting', 'answered']);
    });

    it('keeps the later request when a call was announced with the changed input', async () => {
      await changed('PreToolUse', 'toolu_1'); await call('PreToolUse', 'toolu_2');
      await equal(2);
      await call('PostToolUse', 'toolu_1');
      expect(states(2), 'the terminal shows the oldest dialog first').toEqual(['closed', 'waiting']);
    });
  });

  it('ties no request to a call while two equal calls are announced, since the requests can come in the other order', async () => {
    for (const n of [1, 2]) await call('PreToolUse', `toolu_${n}`);
    const replies = await equal(2);
    broker.answer('item-1', { behavior: 'allow' }); await replies[0];
    await call('PostToolUse', 'toolu_2');
    expect(states(2), 'the allowed call ran, whichever id it has').toEqual(['answered', 'waiting']);
  });

  it('counts a call once that is announced twice', async () => {
    await call('PreToolUse', 'toolu_1'); await equal(1);
    await call('PreToolUse', 'toolu_1'); await call('PostToolUse', 'toolu_1');
    await call('PreToolUse', 'toolu_2'); item = 'item-2'; await settled(permission());
    await call('PostToolUse', 'toolu_2');
    expect(states(2), 'both calls ran').toEqual(['closed', 'closed']);
  });

  it('does not take an equal call that ran without a request for the call that asks', async () => {
    await call('PreToolUse', 'toolu_1'); await call('PostToolUse', 'toolu_1');
    await call('PreToolUse', 'toolu_2'); await settled(permission());
    await call('PostToolUse', 'toolu_9');
    expect(broker.get('item-1')?.state, 'another call ran').toBe('waiting');
    await call('PostToolUse', 'toolu_2');
    expect(broker.get('item-1')?.state, 'its call ran').toBe('closed');
  });

  it('takes the id of the tool use from the request when the CLI sends one', async () => {
    for (const n of [1, 2]) await call('PreToolUse', `toolu_${n}`);
    for (const n of [1, 2]) { item = `item-${n}`; await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: TOOL_INPUT, tool_use_id: `toolu_${n}` })); }
    broker.answer('item-2', { behavior: 'allow' });
    await call('PostToolUse', 'toolu_1');
    expect(states(2), 'the request of the call').toEqual(['closed', 'answered']);
  });

  it('counts the call that a card allowed as the one that ran', async () => {
    const replies = await equal(2);
    broker.answer('item-2', { behavior: 'allow' }); await replies[1];
    await call('PostToolUse');
    expect(states(2), 'the other request waits').toEqual(['waiting', 'answered']);
    await call('PostToolUse');
    expect(states(2), 'the next run is of the other request').toEqual(['closed', 'answered']);
  });

  it('does not let an allowed call that failed take the run of the next equal one', async () => {
    for (const n of [1, 2]) {
      await call('PreToolUse', `toolu_${n}`); item = `item-${n}`; const reply = permission(); await settled(reply);
      if (n === 1) { broker.answer('item-1', { behavior: 'allow' }); await reply; }
    }
    await call('PostToolUse', 'toolu_2');
    expect(states(2), 'allowed in the terminal').toEqual(['answered', 'closed']);
  });

  it('tells the port when the call of an expired request ran, and leaves the equal one that waits', async () => {
    wait = 1;
    await equal(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    item = 'item-2'; await settled(permission());
    await call('PostToolUse');
    expect(port.ran.mock.calls, 'the expired request').toEqual([[expect.objectContaining({ itemId: 'item-1', state: 'expired' })]]);
    expect(broker.get('item-2')?.state, 'the later request waits').toBe('waiting');
  });

  it('tells the port of a run only when no expired request of the session is left', async () => {
    wait = 1;
    item = 'other'; await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    await equal(2);
    item = 'item-3'; await settled(permission({ sessionId: 's2' }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    await call('PostToolUse'); await call('PostToolUse');
    expect(port.ran, 'the first dialog waits').not.toHaveBeenCalled();
    await post('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(port.ran.mock.calls, 'the last one of the session').toEqual([[expect.objectContaining({ itemId: 'other', state: 'expired' })]]);
  });

  it('takes a close for no refusal while a dialog waits that the limit left to the terminal', async () => {
    wait = 1;
    await equal(1);
    await vi.advanceTimersByTimeAsync(MINUTE - 1000);
    const controller = new AbortController();
    item = 'item-2'; const second = permission({ signal: controller.signal }); await settled(second);
    controller.abort(); await second;
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect([states(2), dismissed], 'the first request reached its limit meanwhile').toEqual([['expired', 'closed'], []]);
    expect(port.resolveItem, 'only the card of the closed one ends').toHaveBeenCalledWith('item-2', 'superseded');
  });

  it('ends the card of a request that the CLI repeats, and takes no refusal from its close', async () => {
    const controller = new AbortController();
    const [first] = await equal(1, { signal: controller.signal });
    controller.abort(); await first;
    item = 'item-2'; const second = permission(); await settled(second);
    expect(port.resolveItem.mock.calls, 'only the card of the ended request ends').toEqual([['item-1', 'superseded']]);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect([broker.get('item-2')?.state, dismissed], 'the repeated request waits').toEqual(['waiting', []]);
  });

  it('ties a repeated request to the call of the request that closed', async () => {
    const controller = new AbortController();
    await call('PreToolUse', 'toolu_1');
    const [first] = await equal(1, { signal: controller.signal });
    controller.abort(); await first;
    item = 'item-2'; await settled(permission());
    await call('PostToolUse', 'toolu_9');
    expect(broker.get('item-2')?.state, 'another call ran').toBe('waiting');
    await call('PostToolUse', 'toolu_1');
    expect(broker.get('item-2')?.state, 'its call ran').toBe('closed');
  });

  it('ends the very request whose call ran when an equal one closed just before it', async () => {
    const controller = new AbortController();
    await call('PreToolUse', 'toolu_1'); await equal(1, { signal: controller.signal });
    controller.abort();
    await call('PreToolUse', 'toolu_2'); item = 'item-2'; await settled(permission());
    await call('PostToolUse', 'toolu_2');
    expect(states(2), 'the second one ran').toEqual(['closed', 'closed']);
  });

  it('ends a repeated request when its call ran', async () => {
    const controller = new AbortController();
    await call('PreToolUse', 'toolu_1');
    await equal(1, { signal: controller.signal });
    controller.abort();
    item = 'item-2'; await settled(permission());
    await call('PostToolUse', 'toolu_1');
    expect([states(2), broker.holdsDialog('s1')], 'no dialog is left').toEqual([['closed', 'closed'], false]);
  });

  it('ends a repeated request when its call ran, and an equal one closed just before', async () => {
    const [a, b] = [new AbortController(), new AbortController()];
    await call('PreToolUse', 'toolu_1'); await equal(1, { signal: a.signal }); a.abort();
    await call('PreToolUse', 'toolu_2'); item = 'item-2'; await settled(permission({ signal: b.signal })); b.abort();
    item = 'item-3'; await settled(permission());
    await call('PostToolUse', 'toolu_2');
    expect(states(3), 'no dialog is left').toEqual(['closed', 'closed', 'closed']);
  });

  it.each(['Stop', 'UserPromptSubmit'])('forgets the announced calls of a turn at %s', async (event) => {
    await call('PreToolUse', 'toolu_1'); await post(event);
    await call('PreToolUse', 'toolu_2'); await settled(permission());
    await call('PostToolUse', 'toolu_2');
    expect(broker.get('item-1')?.state, 'the only call of its turn ran').toBe('closed');
  });

  it.each(['the call ran', 'the close'])('waits for no dialog of a turn that an Esc ended at %s of the next one', async (end) => {
    wait = 1;
    item = 'other'; await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    await post('UserPromptSubmit');
    const controller = new AbortController();
    await equal(1, { signal: controller.signal });
    if (end === 'the close') {
      controller.abort(); await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
      expect(dismissed.map((approval) => approval.itemId), 'the refusal ends the wait').toEqual(['item-1']);
    } else {
      await vi.advanceTimersByTimeAsync(MINUTE); await call('PostToolUse');
      expect(port.ran.mock.calls, 'no dialog is left').toEqual([[expect.objectContaining({ itemId: 'item-1' })]]);
    }
  });

  it('takes a close for no refusal when a prompt of the user follows, and ends its card', async () => {
    const controller = new AbortController();
    await equal(1, { signal: controller.signal });
    controller.abort();
    await post('UserPromptSubmit', { prompt: 'go on' });
    expect(port.resolveItem.mock.calls, 'its card ends').toEqual([['item-1', 'superseded']]);
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(dismissed, 'the session works on the prompt').toEqual([]);
  });

  it('counts the requests of equal calls together that were announced apart', async () => {
    const controller = new AbortController();
    await call('PreToolUse', 'toolu_1'); await equal(1, { signal: controller.signal });
    for (const n of [2, 3]) await call('PreToolUse', `toolu_${n}`);
    item = 'item-2'; await settled(permission());
    controller.abort();
    item = 'item-3'; await settled(permission());
    await call('PostToolUse', 'toolu_1'); await call('PostToolUse', 'toolu_2');
    expect(states(3), 'one call is left').toEqual(['closed', 'closed', 'waiting']);
  });

  it('keeps a request that waits, and its call, when the user writes a prompt', async () => {
    await call('PreToolUse', 'toolu_1'); await equal(1);
    await post('UserPromptSubmit', { prompt: 'go on' });
    expect([states(1), broker.holdsDialog('s1')], 'the dialog waits').toEqual([['waiting'], true]);
    await call('PostToolUse', 'toolu_1');
    expect(states(1), 'its call ran').toEqual(['closed']);
  });

  it.each(['allowed', 'expired'])('does not count an %s request of a turn that an Esc ended as the one that ran', async (end) => {
    const [first] = await equal(1);
    if (end === 'allowed') broker.answer('item-1', { behavior: 'allow' });
    else await vi.advanceTimersByTimeAsync(wait * MINUTE);
    await first;
    await post('UserPromptSubmit');
    item = 'item-2'; await settled(permission());
    await call('PostToolUse');
    expect(broker.get('item-2')?.state, 'the call of the new turn ran').toBe('closed');
  });

  it.each(['PermissionRequest', 'answer', 'UserPromptSubmit', 'Stop'])('leaves the calls and the refusal of a session alone at %s of another one', async (event) => {
    item = 'item-3'; await settled(permission({ sessionId: 's2' }));
    await call('PreToolUse', 'toolu_1');
    const controller = new AbortController();
    const [first] = await equal(1, { signal: controller.signal });
    broker.answer('item-1', { behavior: 'deny' }); await first;
    for (const n of [2, 3]) await call('PreToolUse', `toolu_${n}`);
    item = 'item-2'; await settled(post('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }, { signal: controller.signal }));
    controller.abort();
    if (event === 'answer') broker.answer('item-3', { behavior: 'allow' });
    else if (event === 'PermissionRequest') { item = 'item-4'; await settled(permission({ sessionId: 's2' })); }
    else await post(event, {}, { sessionId: 's2' });
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(dismissed.map((approval) => approval.itemId), 'the refusal in the terminal is reported').toEqual(['item-2']);
    item = 'item-1'; await settled(permission());
    await call('PostToolUse', 'toolu_2');
    expect(broker.get('item-1')?.state, 'the request can be of the other announced call').toBe('waiting');
  });

  it('reports both when both close', async () => {
    const a = new AbortController(), b = new AbortController();
    const [first] = await equal(1, { signal: a.signal });
    item = 'item-2'; const second = permission({ signal: b.signal }); await settled(second);
    a.abort(); b.abort(); await Promise.all([first, second]); await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS);
    expect(dismissed.map((approval) => approval.itemId), 'each close has its signal').toEqual(['item-1', 'item-2']);
  });
});

it('keeps a waiting request while it forgets ended ones', async () => {
  const first = permission(); await settled(first);
  for (let i = 0; i < 501; i++) {
    item = `other-${i}`; const request = permission(); await settled(request); broker.answer(item, { behavior: 'deny' }); await request;
  }
  expect(broker.get('other-0'), 'the oldest ended one is forgotten').toBeUndefined();
  broker.answer('item-1', { behavior: 'allow' });
  expect((await first).reply, 'the waiting request gets its answer').toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
});
