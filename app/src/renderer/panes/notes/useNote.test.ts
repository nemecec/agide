import { installFakeApi } from '../../testing/fakeApi';
// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush, renderHook, type HookRender } from '../../testing/render';
import { installNoteServer, makeNote } from './noteFake.setup';
import { resetUnsavedNotes, useNote, type NoteDocument } from './useNote';

const fileIn = (state: 'ok' | 'changed') => ({ path: '/notes/plan.md', sha256: 'sha', size: 4, mtimeMs: 1, state });

let hook: HookRender<NoteDocument> | undefined;
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  resetUnsavedNotes();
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

describe('edits that a closing pane could not store', () => {
  const close = async () => {
    await hook!.unmount();
    await flush();
  };
  const reopen = async () => {
    await close();
    hook = await renderHook(() => useNote('n1'));
  };

  it('come back with the conflict and are stored by "Keep mine"', async () => {
    const server = installNoteServer({ text: 'base' });
    hook = await renderHook(() => useNote('n1'));
    await act(async () => hook!.current().edit('mine'));
    await act(async () => server.change('theirs', 'agent'));
    await reopen();
    expect(server.text, 'closing stores nothing over the other text').toBe('theirs');
    expect(hook.current().state).toMatchObject({ buffer: 'mine', conflict: { theirs: 'theirs', version: 2 } });
    await act(async () => hook!.current().keepMine());
    expect(server.text).toBe('mine');
    await reopen();
    expect(hook.current().state, 'a stored text is not kept').toMatchObject({ buffer: 'mine', base: 'mine' });
    expect(hook.current().state.conflict).toBeUndefined();
  });

  it('merge with a change to other lines and are saved', async () => {
    vi.useFakeTimers();
    const server = installNoteServer({ text: 'one\ntwo\nthree' });
    hook = await renderHook(() => useNote('n1'));
    await act(async () => hook!.current().edit('ONE\ntwo\nthree'));
    server.text = 'one\ntwo\nTHREE';
    server.note = { ...server.note, revision: 2 };
    await reopen();
    expect(hook.current().state).toMatchObject({ buffer: 'ONE\ntwo\nTHREE', base: 'one\ntwo\nTHREE' });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(server.text).toBe('ONE\ntwo\nTHREE');
  });

  it('do not come back once the way out stored them', async () => {
    const server = installNoteServer({ text: 'base' });
    hook = await renderHook(() => useNote('n1'));
    await act(async () => hook!.current().edit('mine'));
    await close();
    expect(server.text).toBe('mine');
    server.change('theirs', 'agent');
    hook = await renderHook(() => useNote('n1'));
    expect(hook.current().state).toMatchObject({ buffer: 'theirs', base: 'theirs' });
    expect(hook.current().state.conflict).toBeUndefined();
  });

  it('come back when the file of the note is there again', async () => {
    const gone = { ok: false, error: { code: 'failed', message: 'the file of the note is missing' } };
    const server = installNoteServer({ text: 'base', note: { storage: 'file', file: fileIn('ok') } });
    const readNote = () => ({ text: server.text, revision: server.note.revision });
    hook = await renderHook(() => useNote('n1'));
    server.fake.respond('note_save', gone);
    server.fake.respond('note_read', gone);
    await act(async () => hook!.current().edit('mine'));
    await reopen();
    expect(hook.current().state).toMatchObject({ status: 'failed', message: 'the file of the note is missing' });
    server.fake.respond('note_read', readNote);
    await act(async () => server.fake.emit({ type: 'note.meta_changed', noteId: 'n1' }));
    await flush();
    expect(hook.current().state).toMatchObject({ status: 'ready', buffer: 'mine', base: 'base' });
  });

  it('shows the newest text when the note changes while a failed read is repeated', async () => {
    const server = installNoteServer({ text: 'one', responders: { note_read: { ok: false, error: { code: 'failed', message: 'the file of the note is missing' } } } });
    hook = await renderHook(() => useNote('n1'));
    let finish!: (value: unknown) => void;
    server.fake.respond('note_read', () => new Promise((resolve) => { finish = resolve; }));
    await act(async () => server.fake.emit({ type: 'note.file_state', noteId: 'n1', state: 'ok' }));
    const repeated = finish;
    await act(async () => server.change('two', 'disk'));
    await act(async () => repeated({ text: 'one', revision: 1 }));
    await act(async () => finish({ text: 'two', revision: 2 }));
    expect(hook.current().state).toMatchObject({ status: 'ready', buffer: 'two', version: 2 });
  });

  it('start from the text that a save in flight stored', async () => {
    const server = installNoteServer({ text: 'base' });
    hook = await renderHook(() => useNote('n1'));
    let release!: () => void;
    server.saveGate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => hook!.current().edit('first'));
    await act(async () => { void hook!.current().saveNow(); });
    await act(async () => hook!.current().edit('latest'));
    await hook.unmount();
    server.fake.respond('note_save', { ok: false, error: { code: 'refused', message: 'File is read-only' } });
    await act(async () => release());
    await flush();
    hook = await renderHook(() => useNote('n1'));
    expect(hook.current().state).toMatchObject({ buffer: 'latest', base: 'first', version: 2 });
    expect(hook.current().state.conflict).toBeUndefined();
  });

  it('come back in each of two panes, and "Keep mine" in one ends the conflict of both', async () => {
    const server = installNoteServer({ text: 'base' });
    const before = [await renderHook(() => useNote('n1')), await renderHook(() => useNote('n1'))];
    await act(async () => before.forEach((each) => each.current().edit('mine')));
    await act(async () => server.change('theirs', 'agent'));
    for (const each of before) await each.unmount();
    hook = await renderHook(() => useNote('n1'));
    const other = await renderHook(() => useNote('n1'));
    for (const each of [hook, other]) expect(each.current().state).toMatchObject({ buffer: 'mine', conflict: { theirs: 'theirs' } });
    await act(async () => hook!.current().keepMine());
    await flush();
    expect(server.text).toBe('mine');
    for (const each of [hook, other]) {
      expect(each.current().state).toMatchObject({ buffer: 'mine', base: 'mine', version: 3 });
      expect(each.current().state.conflict).toBeUndefined();
    }
    await other.unmount();
  });

  it('end when the way out finds them stored already', async () => {
    const server = installNoteServer({ text: 'base' });
    hook = await renderHook(() => useNote('n1'));
    await act(async () => hook!.current().edit('mine'));
    server.text = 'mine';
    server.note = { ...server.note, revision: 2 };
    await close();
    server.change('theirs', 'agent');
    hook = await renderHook(() => useNote('n1'));
    expect(hook.current().state).toMatchObject({ buffer: 'theirs', base: 'theirs' });
    expect(hook.current().state.conflict).toBeUndefined();
  });

  it('end when another pane stored the same text on its way out', async () => {
    const server = installNoteServer({ text: 'base' });
    const panes = [await renderHook(() => useNote('n1')), await renderHook(() => useNote('n1'))];
    await act(async () => panes.forEach((each) => each.current().edit('mine')));
    const saves: ((value: unknown) => void)[] = [];
    server.fake.respond('note_save', () => new Promise((resolve) => saves.push(resolve)));
    for (const each of panes) await each.unmount();
    await act(async () => saves[1]!({ ok: false, error: { code: 'failed', message: 'The disk is full' } }));
    await act(async () => saves[0]!({ status: 'saved', note: { ...server.note, revision: 2 } }));
    server.note = { ...server.note, revision: 2 };
    server.change('theirs', 'agent');
    hook = await renderHook(() => useNote('n1'));
    expect(hook.current().state).toMatchObject({ buffer: 'theirs', base: 'theirs' });
    expect(hook.current().state.conflict).toBeUndefined();
  });

  it('come back after another pane, which showed the stored text, stored its own', async () => {
    const server = installNoteServer({ text: 'base' });
    hook = await renderHook(() => useNote('n1'));
    const other = await renderHook(() => useNote('n1'));
    await act(async () => hook!.current().edit('mine'));
    await act(async () => server.change('theirs', 'agent'));
    await close();
    await act(async () => other.current().edit('theirs\nmore'));
    await act(async () => void other.current().saveNow());
    expect(server.text).toBe('theirs\nmore');
    await other.unmount();
    hook = await renderHook(() => useNote('n1'));
    expect(hook.current().state).toMatchObject({ buffer: 'mine', conflict: { theirs: 'theirs\nmore' } });
  });

  it('stay in conflict while the user types in two panes, until "Keep mine" in one of them', async () => {
    const server = installNoteServer({ text: 'base' });
    hook = await renderHook(() => useNote('n1'));
    const other = await renderHook(() => useNote('n1'));
    const type = (text: string) => act(async () => [other, hook!].forEach((each) => each.current().edit(text)));
    await type('mine');
    await act(async () => server.change('theirs', 'agent'));
    await type('mine and more');
    for (const each of [hook, other]) expect(each.current().state).toMatchObject({ buffer: 'mine and more', base: 'base', conflict: { theirs: 'theirs' } });
    let release!: () => void;
    server.saveGate = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => hook!.current().keepMine());
    await type('mine and still more');
    expect(hook.current().state, 'the question is answered').toMatchObject({ buffer: 'mine and still more', saving: true });
    expect(hook.current().state.conflict).toBeUndefined();
    await act(async () => release());
    await other.unmount();
  });
});

it('drains edits made during a slow save after closing', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ note_get: { id: 'n', revision: 1 }, note_read: { text: 'base', revision: 1 }, note_proposals: [] });
  let finish!: (value: unknown) => void;
  fake.respond('note_save', () => new Promise(resolve => { finish = resolve; }));
  const first = await renderHook(() => useNote('n'));
  await act(async () => first.current().edit('first'));
  await act(async () => { void first.current().saveNow(); });
  await act(async () => first.current().edit('second'));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await first.unmount();
  fake.respond('note_save', { status: 'saved', note: { id: 'n', revision: 3 } });
  await act(async () => finish({ status: 'saved', note: { id: 'n', revision: 2 } }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'note_save').map(([, input]) => input.text), 'the save drains the newer draft').toEqual(['first', 'second']);
  vi.useRealTimers();
});


it('schedules a merged draft retained after a closed save is refused', async () => {
  vi.useFakeTimers();
  const fake = installFakeApi({ note_get: { id: 'n', revision: 1 }, note_read: { text: 'a\nb\n', revision: 1 }, note_proposals: [] });
  let finish!: (value: unknown) => void;
  fake.respond('note_save', () => new Promise(resolve => { finish = resolve; }));
  const first = await renderHook(() => useNote('n'));
  await act(async () => first.current().edit('A\nb\n'));
  await first.unmount();
  fake.respond('note_read', { text: 'a\nB\n', revision: 2 });
  await act(async () => finish({ ok: false, error: { code: 'conflict', message: 'changed' } }));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'note_save')).toHaveLength(1);
  fake.respond('note_save', { status: 'saved', note: { id: 'n', revision: 3 } });
  const second = await renderHook(() => useNote('n'));
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'note_save').map(([, input]) => input)).toEqual([
      { noteId: 'n', text: 'A\nb\n', expectedRevision: 1 },
      { noteId: 'n', text: 'A\nB\n', expectedRevision: 2 },
    ]);
    expect(second.current().state).toMatchObject({ buffer: 'A\nB\n', base: 'A\nB\n', version: 3 });
  } finally { await second.unmount(); vi.useRealTimers(); }
});

