// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { importLogInput } from '../../../core/import/schemas';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';

const key = 'import.jobIds';
const stored = () => JSON.parse(sessionStorage.getItem(key)!) as string[];
const status = (importId: string, state: string, time = 0) => ({
  importId, state, requestedAt: new Date(time).toISOString(), targetProfile: 'own', newSessionId: 'child',
});
async function open(ids: string[], lookup: (ids: string[]) => unknown) {
  sessionStorage.setItem(key, JSON.stringify(ids));
  vi.resetModules();
  const { useTrackedJobs } = await import('./trackedJobs');
  const { useHistory } = await import('./useHistory');
  const fail = vi.fn();
  const changed = vi.fn();
  installFakeApi({ import_log: (input: unknown) => {
    const { importIds } = importLogInput.parse(input);
    return importIds ? lookup(importIds) : { rows: [] };
  } });
  const hook = await renderHook((revision: number) => useHistory(useTrackedJobs(), revision, fail, changed), 0);
  return { hook, fail };
}

afterEach(() => sessionStorage.clear());

it('restores a pending job beside malformed ids', async () => {
  const valid = 'task:pending_1-2';
  const { hook, fail } = await open(['bad value', '', 'a'.repeat(129), valid], ids => ({ rows: ids.map(id => status(id, 'pending')) }));
  try {
    expect(hook.current().jobs.map(job => job.importId)).toEqual([valid]);
    expect(fail).not.toHaveBeenCalled();
    expect(stored()).toEqual([valid]);
  } finally { await hook.unmount(); }
});

it('retains all active jobs and the newest finished jobs across lookup batches', async () => {
  const ids = Array.from({ length: 4002 }, (_, i) => String(i));
  const { hook } = await open(ids, batch => ({ rows: batch.map(id =>
    status(id, id === '0' ? 'pending' : id === '1' ? 'running' : 'imported', Number(id))) }));
  try {
    expect(stored()).toContain('0');
    expect(stored()).toContain('1');
    expect(stored().filter(id => Number(id) >= 2)).toEqual(ids.slice(-200).reverse());
    expect(hook.current().jobs).toHaveLength(202);
  } finally { await hook.unmount(); }
});

it('prunes an absent finished job only after a successful lookup', async () => {
  const reply = vi.fn().mockReturnValueOnce({ rows: [status('finished', 'imported')] })
    .mockReturnValueOnce({ ok: false, error: { code: 'failed', message: 'Lookup failed.' } }).mockReturnValue({ rows: [] });
  const { hook, fail } = await open(['finished'], reply);
  try {
    await hook.rerender(1);
    expect(fail).toHaveBeenCalled();
    expect(stored()).toEqual(['finished']);
    await hook.rerender(2);
    expect(stored()).toEqual([]);
    expect(hook.current().jobs).toEqual([]);
    reply.mockClear();
    await act(async () => hook.rerender(3));
    expect(reply).not.toHaveBeenCalled();
  } finally { await hook.unmount(); }
});
