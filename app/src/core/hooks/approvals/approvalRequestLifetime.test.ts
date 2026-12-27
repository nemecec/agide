import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HookRequest } from '../types';
import { HeldApprovalBroker, type ApprovalPort } from './HeldApprovalBroker';

let broker: HeldApprovalBroker;
let listeners: Set<(request: HookRequest) => void>;
let port: ApprovalPort;
beforeEach(() => {
  vi.useFakeTimers();
  listeners = new Set();
  broker = new HeldApprovalBroker({ endpoint: { subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } }, waitMinutes: () => 1 });
  const cards = new Map<string, string>();
  const itemFor = (_session: string, cardKey: string): string => {
    if (!cards.has(cardKey)) cards.set(cardKey, cards.size === 0 ? 'card' : `card-${cards.size + 1}`);
    return cards.get(cardKey)!;
  };
  port = { isPty: () => true, revisionOf: () => undefined, itemFor, resolveItem: vi.fn(), expired: vi.fn(), ran: vi.fn(), dialogOpen: () => false };
});
afterEach(() => { broker.dispose(); vi.useRealTimers(); });
const request = (signal = new AbortController().signal): HookRequest => ({ sessionId: 'session', event: 'PermissionRequest', payload: { tool_name: 'Read', tool_input: { path: 'report.txt' } }, receivedAt: new Date().toISOString(), signal });
const observe = (req: HookRequest): void => { for (const listener of listeners) listener(req); };

it('does not hold a request whose connection ended before reply, and reports it as closed', () => {
  broker.connect(port);
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const controller = new AbortController();
  const req = request(controller.signal);
  observe(req);
  controller.abort();
  expect(broker.reply(req)).toBeUndefined();
  expect(broker.holdsDialog('session')).toBe(false);
  expect(() => broker.answer('card', { behavior: 'allow' })).toThrow(expect.objectContaining({ code: 'not_waiting' }));
  vi.advanceTimersByTime(2000);
  expect(dismissed, 'the card of the request does not stay open').toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: 'card', state: 'closed' }));
});

it('ends only the card of a closed request while another request of the session waits', async () => {
  broker.connect(port);
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const hold = (tool: string, sessionId = 'session'): AbortController => {
    const controller = new AbortController();
    const req = { ...request(controller.signal), sessionId, payload: { tool_name: tool, tool_input: {} } };
    observe(req);
    void broker.reply(req);
    return controller;
  };
  const [first, second] = [hold('Read'), hold('Write')];
  hold('Edit', 'other');
  first.abort();
  await vi.advanceTimersByTimeAsync(2000);
  expect(dismissed, 'the session goes on waiting').not.toHaveBeenCalled();
  expect(port.resolveItem, 'the closed request leaves no card').toHaveBeenCalledExactlyOnceWith('card', 'superseded');
  second.abort();
  await vi.advanceTimersByTimeAsync(2000);
  expect(dismissed, 'the last request of the session ends the wait').toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: 'card-2' }));
});

it('does not hold requests after its port disconnects', () => {
  broker.connect(port)();
  const req = request();
  observe(req);
  expect(broker.reply(req)).toBeUndefined();
  expect(broker.pending('session', 'Read', { path: 'report.txt' })).toBeUndefined();
});

it('keeps a replacement port connected when the previous port disconnects', async () => {
  const disconnect = broker.connect(port);
  broker.connect({ ...port, itemFor: () => 'replacement' });
  disconnect();
  const req = request();
  observe(req);
  const reply = broker.reply(req);
  expect(broker.get('replacement')?.state).toBe('waiting');
  broker.answer('replacement', { behavior: 'allow' });
  await expect(reply).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
});

it('observes no new permission requests after disposal', () => {
  broker.connect(port);
  broker.dispose();
  observe(request());
  expect(broker.pending('session', 'Read', { path: 'report.txt' })).toBeUndefined();
  expect(broker.holdsDialog('session')).toBe(false);
});

it.each([0, 1])('keeps the other of two equal requests answerable when connection %s closes', async (index) => {
  broker.connect(port);
  const events: [string, string][] = [];
  broker.subscribe((approval) => events.push([approval.itemId, approval.state]));
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const cards = ['card', 'card-2'] as const;
  const controllers = [new AbortController(), new AbortController()];
  const replies = controllers.map((controller) => { const req = request(controller.signal); observe(req); return broker.reply(req); });
  controllers[index]!.abort();
  await expect(replies[index]).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  const other = cards[1 - index]!;
  expect(broker.get(other)?.state).toBe('waiting');
  expect(dismissed).not.toHaveBeenCalled();
  expect(port.resolveItem).toHaveBeenCalledExactlyOnceWith(cards[index], 'superseded');
  broker.answer(other, { behavior: 'allow' });
  await expect(replies[1 - index]).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  expect(events.slice(2)).toEqual([[cards[index], 'closed'], [other, 'answered']]);
});

it.each([0, 1])('reports a dismissal once the last connection closes, starting with %s', async (index) => {
  broker.connect(port);
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const controllers = [new AbortController(), new AbortController()];
  const replies = controllers.map((controller) => { const req = request(controller.signal); observe(req); return broker.reply(req); });
  controllers[index]!.abort();
  await vi.advanceTimersByTimeAsync(3000);
  expect(dismissed).not.toHaveBeenCalled();
  controllers[1 - index]!.abort();
  await vi.advanceTimersByTimeAsync(2000);
  expect(dismissed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: ['card', 'card-2'][1 - index], state: 'closed' }));
  await expect(Promise.all(replies)).resolves.toEqual([undefined, undefined]);
});

it('refuses an observed request when disposal precedes reply', () => {
  broker.connect(port);
  const req = request(); observe(req);
  broker.dispose();
  expect(broker.reply(req)).toBeUndefined();
  expect(broker.pending('session', 'Read', { path: 'report.txt' })).toBeUndefined();
  expect(broker.holdsDialog('session')).toBe(false);
});

it('expires an answer at its wall clock deadline without waiting for its timer', async () => {
  broker.connect(port);
  const req = request(); observe(req);
  const reply = broker.reply(req);
  vi.setSystemTime(new Date(Date.now() + 60_000));
  expect(() => broker.answer('card', { behavior: 'allow' })).toThrow(expect.objectContaining({ code: 'not_waiting' }));
  await expect(reply).resolves.toEqual({});
  expect(port.resolveItem).toHaveBeenCalledExactlyOnceWith('card', 'expired');
});

it('answers only the request whose own time is left after a sleep, with one approval', async () => {
  broker.connect({ ...port, revisionOf: () => 'shown' });
  const first = request(); observe(first); const firstReply = broker.reply(first);
  vi.setSystemTime(new Date(Date.now() + 10_000));
  const second = request(); observe(second); const secondReply = broker.reply(second);
  vi.setSystemTime(new Date(Date.now() + 50_000));
  expect(() => broker.answer('card', { behavior: 'allow' }, 'shown')).toThrow(expect.objectContaining({ code: 'not_waiting' }));
  await expect(firstReply).resolves.toEqual({});
  broker.answer('card-2', { behavior: 'allow' }, 'shown');
  await expect(secondReply).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  const take = (): boolean => broker.takeCardApproval('session', 'Read', { path: 'report.txt' }, 'shown');
  expect([take(), take()]).toEqual([true, false]);
});

it('closes held requests when their session grant is forgotten', async () => {
  broker.connect(port);
  const req = request(); observe(req); const reply = broker.reply(req);
  broker.forget('another-session');
  expect(broker.get('card')?.state).toBe('waiting');
  broker.forget('session');
  expect(broker.get('card')?.state).toBe('closed');
  await expect(reply).resolves.toBeUndefined();
  expect(() => broker.answer('card', { behavior: 'allow' })).toThrow(expect.objectContaining({ code: 'not_waiting' }));
  expect(port.resolveItem).not.toHaveBeenCalled();
});

it('refuses reply when its session is forgotten after observation', () => {
  broker.connect(port);
  const req = request(); observe(req);
  broker.forget('session');
  expect(broker.reply(req)).toBeUndefined();
  expect(broker.pending('session', 'Read', { path: 'report.txt' })).toBeUndefined();
  expect(broker.holdsDialog('session')).toBe(false);
});

it.each(['forget', 'dispose'] as const)('takes no allow on an app card after %s ends its request', async (end) => {
  broker.connect({ ...port, revisionOf: () => 'shown' });
  const req = request(); observe(req); const reply = broker.reply(req);
  if (end === 'forget') broker.forget('session');
  else broker.dispose();
  await expect(reply).resolves.toBeUndefined();
  expect(() => broker.answer('card', { behavior: 'allow' }, 'shown')).toThrow(expect.objectContaining({ code: 'not_waiting' }));
  expect(broker.takeCardApproval('session', 'Read', { path: 'report.txt' }, 'shown')).toBe(false);
});
