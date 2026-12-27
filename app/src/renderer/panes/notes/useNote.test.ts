// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { flush, renderHook, type HookRender } from '../../testing/render';
import { installNoteServer, makeNote } from './noteFake.setup';
import { useNote, type NoteDocument } from './useNote';

const fileIn = (state: 'ok' | 'changed') => ({ path: '/notes/plan.md', sha256: 'sha', size: 4, mtimeMs: 1, state });

let hook: HookRender<NoteDocument> | undefined;
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  vi.useRealTimers();
});

it.each([false, true])('stores typing made during a slow save (closed: %s)', async (close) => {
  vi.useFakeTimers();
  const server = installNoteServer({ text: 'base' });
  hook = await renderHook(() => useNote('n1'));
  let release!: () => void;
  server.saveGate = new Promise<void>((resolve) => { release = resolve; });
  await act(async () => hook!.current().edit('first'));
  await act(async () => { void hook!.current().saveNow(); });
  await act(async () => hook!.current().edit('latest'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
  if (close) {
    await hook.unmount();
    hook = undefined;
  }
  await act(async () => release());
  await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
  await flush();
  expect(server.text).toBe('latest');
  expect(server.calls('note_save')).toEqual([
    { noteId: 'n1', text: 'first', expectedRevision: 1 },
    { noteId: 'n1', text: 'latest', expectedRevision: 2 },
  ]);
});

it('serializes save requests made before React renders', async () => {
  const server = installNoteServer({ text: 'base' });
  hook = await renderHook(() => useNote('n1'));
  await act(async () => hook!.current().edit('mine'));
  await act(async () => { await Promise.all([hook!.current().saveNow(), hook!.current().saveNow()]); });
  expect(server.calls('note_save')).toHaveLength(1);
});

it('shows a refusal when rereading finds no newer revision and keeps the draft', async () => {
  installNoteServer({ text: 'base', responders: { note_save: { ok: false, error: { code: 'refused', message: 'File is read-only' } } } });
  hook = await renderHook(() => useNote('n1'));
  await act(async () => hook!.current().edit('mine'));
  await act(async () => hook!.current().saveNow());
  expect(hook.current().state.buffer).toBe('mine');
  expect(hook.current().state.message).toBe('File is read-only');
  expect(hook.current().state.saving).toBe(false);
});

it('stops queued change reads when the pane closes', async () => {
  const server = installNoteServer({ text: 'base' });
  hook = await renderHook(() => useNote('n1'));
  let finish!: (value: unknown) => void;
  server.fake.respond('note_read', () => new Promise((resolve) => { finish = resolve; }));
  await act(async () => {
    server.change('one', 'agent');
    server.change('two', 'agent');
  });
  await hook.unmount();
  hook = undefined;
  const reads = server.calls('note_read').length;
  await act(async () => finish({ text: 'two', revision: 3 }));
  await flush();
  expect(server.calls('note_read')).toHaveLength(reads);
  expect(server.fake.subscriberCount()).toBe(0);
});

it('saves again after the note took a file that was written with the same text', async () => {
  vi.useFakeTimers();
  const server = installNoteServer({ text: 'base', note: { storage: 'file', file: fileIn('ok') } });
  hook = await renderHook(() => useNote('n1'));
  server.fake.respond('note_save', () => {
    server.note = { ...server.note, file: fileIn('changed') };
    return { status: 'conflict', current: server.note };
  });
  const stored: unknown[] = [];
  server.fake.respond('note_reload_from_disk', () => {
    server.note = { ...server.note, file: fileIn('ok') };
    server.fake.respond('note_save', (input: unknown) => {
      stored.push(input);
      return { status: 'saved', note: { ...server.note, revision: 2 } };
    });
    return server.note;
  });
  await act(async () => hook!.current().edit('mine'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(hook.current().state.message, 'nothing failed').toBeUndefined();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(stored).toEqual([{ noteId: 'n1', text: 'mine', expectedRevision: 1 }]);
  expect(hook.current().state).toMatchObject({ buffer: 'mine', base: 'mine', version: 2 });
});

it('does not repeat a save that a file note refuses while its file cannot be taken', async () => {
  vi.useFakeTimers();
  const note = { storage: 'file', file: fileIn('changed') } as const;
  const server = installNoteServer({ text: 'base', note, responders: {
    note_save: { ok: false, error: { code: 'refused', message: 'File is read-only' } },
    note_reload_from_disk: { ok: false, error: { code: 'failed', message: 'File is gone' } },
  } });
  hook = await renderHook(() => useNote('n1'));
  await act(async () => hook!.current().edit('mine'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(server.calls('note_save')).toHaveLength(1);
  expect(hook.current().state).toMatchObject({ buffer: 'mine', message: 'File is read-only' });
});

it('keeps the newest state of the note when an earlier read answers late', async () => {
  const server = installNoteServer({ text: 'base' });
  hook = await renderHook(() => useNote('n1'));
  const answers: ((value: unknown) => void)[] = [];
  server.fake.respond('note_get', () => new Promise((resolve) => answers.push(resolve)));
  await act(async () => {
    server.fake.emit({ type: 'note.meta_changed', noteId: 'n1' });
    server.fake.emit({ type: 'note.meta_changed', noteId: 'n1' });
  });
  await act(async () => answers[1]!(makeNote({ observe: 'off' })));
  await act(async () => answers[0]!(makeNote({ observe: 'on-demand' })));
  expect(hook.current().note?.observe).toBe('off');
});
