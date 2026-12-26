// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuditEntry } from '../../../core/assistant/types';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { useAssistantActivity } from './useAssistantActivity';
let hook: HookRender<ReturnType<typeof useAssistantActivity>> | undefined;
afterEach(async () => { await hook?.unmount(); hook = undefined; vi.useRealTimers(); });
const rowsOf = (count: number): AuditEntry[] => Array.from({ length: count }, (_, n) => ({ auditId: String(n), at: '2026-12-01', sessionId: 's', command: 'assistant_organise', summary: String(n), outcome: 'ok' }));
function rig(count = 260) {
  let rows = rowsOf(count);
  const list = (input: unknown) => {
    const { before, limit } = input as { before?: string; limit: number };
    expect(limit, 'every request respects command maximum').toBeLessThanOrEqual(200);
    const start = before === undefined ? 0 : rows.findIndex(row => row.auditId === before) + 1;
    return rows.slice(start, start + limit);
  };
  const fake = installFakeApi({ assistant_audit_list: list });
  return { fake, list, get rows() { return rows; }, set rows(value: AuditEntry[]) { rows = value; } };
}
const event = async (fake: ReturnType<typeof installFakeApi>) => act(async () => { fake.emit({ type: 'assistant.audit_added', auditId: '250' }); await vi.advanceTimersByTimeAsync(50); });
it('loads older pages and refreshes changed rows beyond the command limit', async () => {
  vi.useFakeTimers();
  const r = rig(); hook = await renderHook(useAssistantActivity);
  expect(hook.current().rows.length, 'first page').toBe(50);
  expect(hook.current().more, 'full page may have older rows').toBe(true);
  for (let n = 0; n < 5; n++) await act(() => hook!.current().loadOlder());
  expect(hook.current().rows.length, 'all pages').toBe(260);
  expect(hook.current().more, 'short last page').toBe(false);
  expect(r.fake.invoke, 'older cursor').toHaveBeenCalledWith('assistant_audit_list', { before: '49', limit: 50 });
  r.rows = r.rows.map(row => row.auditId === '250' ? { ...row, undoneAt: 'today' } : row);
  r.fake.invoke.mockClear(); await event(r.fake);
  expect(hook.current().rows[250]?.undoneAt, 'deep undo is refreshed').toBe('today');
  expect(hook.current().rows.length, 'no lost or doubled rows').toBe(260);
  expect(r.fake.invoke.mock.calls, 'bounded refresh cursors').toEqual([['assistant_audit_list', { limit: 200 }], ['assistant_audit_list', { limit: 110, before: '199' }]]);
  r.rows = [{ ...r.rows[0]!, auditId: 'new' }, ...r.rows.map(row => row.auditId === '250' ? { ...row, outcome: 'failed' as const } : row)];
  await event(r.fake);
  expect(hook.current().rows[0]?.auditId, 'new top row').toBe('new');
  expect(hook.current().rows.find(row => row.auditId === '250')?.outcome, 'deep completed row').toBe('failed');
});
it('coalesces events and queues one refresh behind a running read', async () => {
  vi.useFakeTimers(); const r = rig(80); hook = await renderHook(useAssistantActivity);
  let resolve!: (value: AuditEntry[]) => void;
  r.fake.respond('assistant_audit_list', () => new Promise<AuditEntry[]>(done => { resolve = done; }));
  let running!: Promise<void>;
  await act(async () => { running = hook!.current().refresh(); });
  await act(async () => { r.fake.emit({ type: 'assistant.audit_added', auditId: '0' }); r.fake.emit({ type: 'assistant.audit_added', auditId: '1' }); await vi.advanceTimersByTimeAsync(50); });
  r.rows = r.rows.map(row => ({ ...row, outcome: 'failed' }));
  r.fake.respond('assistant_audit_list', r.list);
  await act(async () => { resolve(rowsOf(80)); await running; });
  expect(r.fake.invoke.mock.calls.length, 'mount, running and one queued refresh').toBe(3);
  expect(hook.current().rows[0]?.outcome, 'queued state wins').toBe('failed');
});
it('serializes older reads behind refresh and keeps rows after a failed later page', async () => {
  const r = rig(); hook = await renderHook(useAssistantActivity);
  for (let n = 0; n < 4; n++) await act(() => hook!.current().loadOlder());
  const held = hook.current().rows;
  r.fake.respond('assistant_audit_list', (input: unknown) => (input as { before?: string }).before === undefined ? r.list(input) : { ok: false, error: { code: 'failed', message: 'second page failed' } });
  await act(() => hook!.current().refresh());
  expect(hook.current().rows, 'partial refresh is not published').toBe(held);
  expect(hook.current().problem, 'failure visible').toBe('second page failed');
  r.fake.respond('assistant_audit_list', r.list);
  await act(async () => { await Promise.all([hook!.current().refresh(), hook!.current().loadOlder()]); });
  expect(hook.current().rows.length, 'older read uses refreshed boundary').toBe(260);
  expect(hook.current().problem, 'good read clears failure').toBeUndefined();
});
it('ends repeated pages and ignores queued reads and answers after unmount', async () => {
  const r = rig(); hook = await renderHook(useAssistantActivity);
  for (let n = 0; n < 4; n++) await act(() => hook!.current().loadOlder());
  r.fake.invoke.mockClear(); r.fake.respond('assistant_audit_list', rowsOf(200));
  await act(() => hook!.current().refresh());
  expect(r.fake.invoke.mock.calls.length, 'repeating page stops').toBe(2);
  let resolve!: (rows: AuditEntry[]) => void;
  r.fake.respond('assistant_audit_list', () => new Promise<AuditEntry[]>(done => { resolve = done; }));
  let pending!: Promise<void>;
  await act(async () => { pending = hook!.current().refresh(); });
  const queued = hook.current().loadOlder();
  const calls = r.fake.invoke.mock.calls.length;
  await hook.unmount(); hook = undefined;
  resolve([]); await pending; await queued;
  expect(r.fake.invoke.mock.calls.length, 'queued call never begins').toBe(calls);
  expect(r.fake.subscriberCount(), 'subscription removed').toBe(0);
});
it('treats a value of another form as an empty audit', async () => {
  installFakeApi(); hook = await renderHook(useAssistantActivity);
  expect(hook.current(), 'empty settled audit').toMatchObject({ rows: [], loaded: true, more: false });
});
it('cuts surplus refresh rows and appends older rows using the refreshed cursor', async () => {
  const r = rig(160); hook = await renderHook(useAssistantActivity);
  r.rows = [{ ...r.rows[0]!, auditId: 'new' }, ...r.rows];
  await act(async () => { await Promise.all([hook!.current().refresh(), hook!.current().loadOlder()]); });
  expect(hook.current().rows.length, 'new row, loaded boundary and older page').toBe(101);
  expect(hook.current().rows[0]?.auditId, 'new row preserved').toBe('new');
  expect(r.fake.invoke.mock.calls.at(-1), 'older reads after refreshed last row').toEqual(['assistant_audit_list', { before: '49', limit: 50 }]);
  expect(new Set(hook.current().rows.map(row => row.auditId)).size, 'unique row ids').toBe(101);
});
it('rereads to the end when the loaded boundary was removed and publishes a pending end', async () => {
  const r = rig(80); r.rows = r.rows.map(row => row.auditId === '20' ? { ...row, outcome: 'pending' } : row);
  hook = await renderHook(useAssistantActivity);
  r.rows = r.rows.filter(row => row.auditId !== '49').map(row => row.auditId === '20' ? { ...row, outcome: 'ok' } : row);
  await act(() => hook!.current().refresh());
  expect(hook.current().rows.length, 'missing boundary keeps complete read').toBe(79);
  expect(hook.current().rows.find(row => row.auditId === '20')?.outcome, 'pending operation ended').toBe('ok');
  expect(hook.current().more, 'audit end reached').toBe(false);
});
