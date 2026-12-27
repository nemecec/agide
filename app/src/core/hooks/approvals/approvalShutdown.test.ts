import { afterEach, expect, it, vi } from 'vitest';
import type { HookRequest } from '../types';
import { CLOSE_GRACE_MS, HeldApprovalBroker } from './HeldApprovalBroker';

const brokers: HeldApprovalBroker[] = [];
afterEach(() => {
  for (const broker of brokers) broker.dispose();
  brokers.length = 0;
  vi.useRealTimers();
});

it('refuses a card answer after disposal releases its request', async () => {
  vi.useFakeTimers();
  let observe: (request: HookRequest) => void = () => undefined;
  const broker = new HeldApprovalBroker({ endpoint: { subscribe: (listener) => { observe = listener; return () => undefined; } }, waitMinutes: () => 1 });
  brokers.push(broker);
  const resolveItem = vi.fn();
  broker.connect({ isPty: () => true, revisionOf: () => undefined, itemFor: () => 'card', resolveItem, expired: vi.fn(), ran: vi.fn(), dialogOpen: () => false });
  const request: HookRequest = { sessionId: 'session', event: 'PermissionRequest', payload: { tool_name: 'Read', tool_input: { path: 'report.txt' } }, receivedAt: new Date().toISOString(), signal: new AbortController().signal };
  observe(request);
  const reply = broker.reply(request);
  broker.dispose();
  await expect(reply).resolves.toBeUndefined();
  expect(() => broker.answer('card', { behavior: 'allow' })).toThrow(expect.objectContaining({ code: 'not_waiting' }));
  expect(resolveItem).not.toHaveBeenCalled();
  expect(broker.get('card')?.state).toBe('closed');
});

it('reports no dismissal for a connection that closes after disposal', () => {
  vi.useFakeTimers();
  let observe: (request: HookRequest) => void = () => undefined;
  const broker = new HeldApprovalBroker({ endpoint: { subscribe: (listener) => { observe = listener; return () => undefined; } }, waitMinutes: () => 1 });
  brokers.push(broker);
  broker.connect({ isPty: () => true, revisionOf: () => undefined, itemFor: () => 'card', resolveItem: vi.fn(), expired: vi.fn(), ran: vi.fn(), dialogOpen: () => false });
  const dismissed = vi.fn();
  broker.onDismissed(dismissed);
  const client = new AbortController();
  const request: HookRequest = { sessionId: 'session', event: 'PermissionRequest', payload: { tool_name: 'Read', tool_input: { path: 'report.txt' } }, receivedAt: new Date().toISOString(), signal: client.signal };
  observe(request);
  void broker.reply(request);
  broker.dispose();
  client.abort();
  vi.advanceTimersByTime(CLOSE_GRACE_MS);
  expect(dismissed).not.toHaveBeenCalled();
});
