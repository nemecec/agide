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
  port = { isPty: () => true, revisionOf: () => undefined, itemFor: () => 'card', resolveItem: vi.fn(), expired: vi.fn(), dialogOpen: () => false };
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
  broker.connect({ ...port, itemFor: (_session, tool) => tool });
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
  expect(port.resolveItem, 'the closed request leaves no card').toHaveBeenCalledExactlyOnceWith('Read', 'superseded');
  second.abort();
  await vi.advanceTimersByTimeAsync(2000);
  expect(dismissed, 'the last request of the session ends the wait').toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: 'Write' }));
});

it('answers every connection joined to the same approval card', async () => {
  broker.connect(port);
  const replies = [request(), request()].map((req) => { observe(req); return broker.reply(req); });
  const results: unknown[] = [];
  for (const reply of replies) void reply?.then((value) => results.push(value));
  broker.answer('card', { behavior: 'deny' });
  await Promise.resolve();
  expect(results).toEqual(Array.from({ length: 2 }, () => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny' } } })));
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

it.each([0, 1])('keeps the shared card answerable when connection %s closes', async (index) => {
  broker.connect(port);
  const events: string[] = [];
  broker.subscribe((approval) => events.push(approval.state));
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const controllers = [new AbortController(), new AbortController()];
  const replies = controllers.map((controller) => { const req = request(controller.signal); observe(req); return broker.reply(req); });
  controllers[index]!.abort();
  await expect(replies[index]).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(2000);
  expect(broker.get('card')?.state).toBe('waiting');
  expect(events).not.toContain('closed');
  expect(dismissed).not.toHaveBeenCalled();
  expect(port.resolveItem).not.toHaveBeenCalled();
  broker.answer('card', { behavior: 'allow' });
  await expect(replies[1 - index]).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  expect(events.at(-1)).toBe('answered');
  expect(broker.get('card')?.state).toBe('answered');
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
  expect(dismissed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ itemId: 'card', state: 'closed' }));
  await expect(Promise.all(replies)).resolves.toEqual([undefined, undefined]);
});

it('keeps an answered replacement card when an earlier close grace expires', async () => {
  broker.connect(port);
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const controller = new AbortController();
  const first = request(controller.signal); observe(first); const firstReply = broker.reply(first);
  controller.abort();
  const second = request(); observe(second); const secondReply = broker.reply(second);
  broker.answer('card', { behavior: 'allow' });
  await vi.advanceTimersByTimeAsync(2000);
  expect(dismissed).not.toHaveBeenCalled();
  await expect(firstReply).resolves.toBeUndefined();
  await expect(secondReply).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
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

it('answers only unexpired connections on a shared card after sleep', async () => {
  broker.connect(port);
  const first = request(); observe(first); const firstReply = broker.reply(first);
  vi.setSystemTime(new Date(Date.now() + 10_000));
  const second = request(); observe(second); const secondReply = broker.reply(second);
  vi.setSystemTime(new Date(Date.now() + 50_000));
  broker.answer('card', { behavior: 'allow' });
  await expect(firstReply).resolves.toEqual({});
  await expect(secondReply).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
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

it('gives one approval for a shared app card when the time of one request passed during a sleep', async () => {
  broker.connect({ ...port, revisionOf: () => 'shown' });
  const first = request(); observe(first); const firstReply = broker.reply(first);
  vi.setSystemTime(new Date(Date.now() + 10_000));
  const second = request(); observe(second); const secondReply = broker.reply(second);
  vi.setSystemTime(new Date(Date.now() + 50_000));
  broker.answer('card', { behavior: 'allow' }, 'shown');
  await expect(firstReply).resolves.toEqual({});
  await expect(secondReply).resolves.toMatchObject({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
  expect(port.resolveItem).toHaveBeenCalledExactlyOnceWith('card', 'approved');
  const take = (): boolean => broker.takeCardApproval('session', 'Read', { path: 'report.txt' }, 'shown');
  expect([take(), take()]).toEqual([true, false]);
});
