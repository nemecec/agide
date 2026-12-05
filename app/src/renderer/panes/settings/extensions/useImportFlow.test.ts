// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, renderHook, type HookRender } from '../../../testing/render';
import { BITWARDEN, installBackend, pendingRow, row, status, TREE_PENDING, type Backend } from '../../../testing/extensions/testBackend';
import { useImportFlow, type ImportFlow } from './useImportFlow';

let hook: HookRender<ImportFlow> | undefined;
const callsOf = (backend: Backend, command: string): unknown[] => backend.fake.invoke.mock.calls.filter((call) => call[0] === command);
const approvals = (backend: Backend): unknown[] => callsOf(backend, 'browser_extension_approve');
const nothing = (): void => undefined;
const current = (): ImportFlow => hook!.current();
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
});

describe('the steps of an import', () => {
  it('sends one approval while an approval runs, however often Import is pressed', async () => {
    const backend = installBackend();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    backend.fake.respond('browser_extension_approve', async () => {
      await held;
      return { version: pendingRow() };
    });
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    await act(async () => current().review(pendingRow()));
    await act(async () => current().approve([]));
    await act(async () => current().approve([]));
    release();
    await flush();
    expect(approvals(backend), 'one approval').toHaveLength(1);
    expect(hook.current().state, 'closed after the approval').toBeUndefined();
  });

  it('tells the caller which extension was approved once the approval worked, and not when it failed', async () => {
    const backend = installBackend({ statuses: [status({ approved: null, pending: pendingRow() })] });
    const approved = vi.fn();
    hook = await renderHook(() => useImportFlow(async () => undefined, approved, nothing));
    await act(async () => current().review(pendingRow()));
    backend.failNext('browser_extension_approve', 'failed', 'The installer could not write the version.', 'unavailable');
    await act(async () => current().approve([]));
    expect(approved, 'a failed approval is not reported').not.toHaveBeenCalled();
    await act(async () => current().approve([]));
    expect(approved.mock.calls, 'the extension of the approved version, once').toEqual([[BITWARDEN]]);
  });

  it('approves nothing, and does not fail, when no review is open', async () => {
    const backend = installBackend();
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    const flow = hook.current();
    await act(async () => expect(() => flow.approve([]), 'pressing Import without a review is ignored').not.toThrow());
    expect(approvals(backend), 'no call').toEqual([]);
  });
});

describe('a failed approval', () => {
  it('keeps the review open with the reason, so Import can be pressed again, when the failure is not a conflict', async () => {
    const backend = installBackend({ statuses: [status({ approved: null, pending: pendingRow() })] });
    const conflicts = vi.fn();
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, conflicts));
    await act(async () => current().review(pendingRow()));
    backend.failNext('browser_extension_approve', 'failed', 'The installer could not write the version.', 'unavailable');
    await act(async () => current().approve([]));
    expect(hook.current().state, 'the review stays, with the reason of the failure').toMatchObject({ phase: 'review', busy: false, failure: 'The installer cannot do this now.' });
    expect(conflicts, 'a failure that is not a conflict is no conflict').not.toHaveBeenCalled();
  });

  const SHOWN = 'c'.repeat(64);
  const discards = (backend: Backend): unknown[] => callsOf(backend, 'browser_extension_discard').map((call) => (call as unknown[])[1]);

  it('closes the review and tells the caller after a conflict, since the tree hash it holds no longer matches', async () => {
    const backend = installBackend({ statuses: [status({ approved: null, pending: pendingRow() })] });
    const conflicts = vi.fn();
    const approved = vi.fn();
    const refresh = vi.fn(async () => undefined);
    hook = await renderHook(() => useImportFlow(refresh, approved, conflicts));
    await act(async () => current().review(pendingRow()));
    refresh.mockClear();
    backend.failNext('browser_extension_approve', 'failed', 'The version changed since it was shown; look at it again.', 'conflict');
    await act(async () => current().approve([]));
    expect(hook.current().state, 'no review of a copy that changed').toBeUndefined();
    expect(conflicts.mock.calls, 'the caller hears the words').toEqual([['The extension changed while the Dialog was open. Scan again.']]);
    expect(refresh, 'the state is read again').toHaveBeenCalledTimes(1);
    expect(approved, 'nothing was approved').not.toHaveBeenCalled();
  });

  it('discards the copy that the review showed, with the tree hash it showed, after a conflict', async () => {
    const shown = pendingRow({ treeHash: SHOWN, version: '2026.11.0' });
    const backend = installBackend({ statuses: [status({ approved: null, pending: shown })] });
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    await act(async () => current().review(shown));
    backend.failNext('browser_extension_approve', 'failed', 'The files of this version changed on disk since they were imported; discard it and import it again.', 'conflict');
    await act(async () => current().approve([]));
    expect(discards(backend), 'the row of the review, by id, version and tree hash').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: SHOWN }]);
    expect(backend.statuses[0]?.pending, 'the row is gone from the store, so the next import records a fresh one').toBeNull();
  });

  it('sends the discard before it reads the state and tells the caller, and keeps the review busy until the discard ends', async () => {
    const shown = pendingRow({ treeHash: SHOWN });
    const backend = installBackend({ statuses: [status({ approved: null, pending: shown })] });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    backend.fake.respond('browser_extension_discard', async (input: unknown) => {
      await gate;
      return backend.invoke('browser_extension_discard', input);
    });
    const seen: string[] = [];
    const refresh = vi.fn(async () => void seen.push(`refresh after ${discards(backend).length} discard`));
    const conflicts = vi.fn(() => void seen.push(`notice after ${discards(backend).length} discard`));
    hook = await renderHook(() => useImportFlow(refresh, nothing, conflicts));
    await act(async () => current().review(shown));
    refresh.mockClear();
    backend.failNext('browser_extension_approve', 'failed', 'It changed', 'conflict');
    await act(async () => current().approve([]));
    expect(hook.current().state, 'the review waits for the discard').toMatchObject({ phase: 'review', busy: true });
    expect([refresh.mock.calls.length, conflicts.mock.calls.length], 'nothing is read or shown before the discard ends').toEqual([0, 0]);
    release();
    await flush();
    expect(seen, 'the discard is sent first').toEqual(['refresh after 1 discard', 'notice after 1 discard']);
    expect(hook.current().state, 'closed once the discard ended').toBeUndefined();
  });

  it.each([
    ['the store has no such row', 'not_found', 'No such version is recorded.', undefined],
    ['the store refuses the row', 'failed', 'An approved version is rolled back or removed, not discarded.', 'conflict'],
    ['the installer is unavailable', 'failed', 'The installer is busy.', 'unavailable'],
  ] as const)('still closes the review, reads the state and tells the caller when %s', async (_name, code, message, reason) => {
    const backend = installBackend({ statuses: [status({ approved: null, pending: pendingRow() })] });
    const conflicts = vi.fn();
    const refresh = vi.fn(async () => undefined);
    hook = await renderHook(() => useImportFlow(refresh, nothing, conflicts));
    await act(async () => current().review(pendingRow()));
    refresh.mockClear();
    backend.failNext('browser_extension_approve', 'failed', 'It changed', 'conflict');
    backend.failNext('browser_extension_discard', code, message, reason);
    await act(async () => current().approve([]));
    expect(discards(backend), 'the discard was sent').toHaveLength(1);
    expect(hook.current().state, 'closed').toBeUndefined();
    expect(refresh, 'the state is read').toHaveBeenCalledTimes(1);
    expect(conflicts.mock.calls, 'the notice is not hidden by the refusal').toEqual([['The extension changed while the Dialog was open. Scan again.']]);
  });

  it('discards the copy that the review showed and leaves the copy that replaced it', async () => {
    const backend = installBackend({ statuses: [status({ approved: null, pending: pendingRow() })] });
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    await act(async () => current().review(pendingRow({ treeHash: SHOWN })));
    await act(async () => current().approve([]));
    expect(discards(backend), 'the shown tree hash').toEqual([{ extensionId: BITWARDEN, version: '2026.11.0', treeHash: SHOWN }]);
    expect(backend.statuses[0]?.pending?.treeHash, 'the copy the store holds stays').toBe(TREE_PENDING);
  });

  it('sends no discard after a failure that is not a conflict', async () => {
    const backend = installBackend({ statuses: [status({ approved: null, pending: pendingRow() })] });
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    await act(async () => current().review(pendingRow()));
    backend.failNext('browser_extension_approve', 'failed', 'The installer could not write the version.', 'unavailable');
    await act(async () => current().approve([]));
    expect(discards(backend), 'the review stays open and the copy stays').toEqual([]);
  });
});

describe('closing a review', () => {
  it.each(['pending', 'refused'] as const)('discards a copy that is %s', async (state) => {
    const backend = installBackend({ statuses: [status({ pending: pendingRow() })] });
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    await act(async () => current().review(pendingRow({ state })));
    await act(async () => current().close());
    expect(callsOf(backend, 'browser_extension_discard'), 'the copy is discarded').toHaveLength(1);
    expect(hook.current().state, 'the Dialog is closed').toBeUndefined();
  });

  it.each(['approved', 'previous'] as const)('sends no discard for a row that is %s, which the store refuses', async (state) => {
    const backend = installBackend({ statuses: [status()] });
    hook = await renderHook(() => useImportFlow(async () => undefined, nothing, nothing));
    await act(async () => current().review(row({ state })));
    await act(async () => current().close());
    expect(callsOf(backend, 'browser_extension_discard'), 'no call').toEqual([]);
    expect(hook.current().state, 'the Dialog is closed').toBeUndefined();
  });
});
