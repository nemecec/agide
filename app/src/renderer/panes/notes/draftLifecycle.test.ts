// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { resetUnsavedFiles, useOpenFile } from '../files/useOpenFile';
import { resetUnsavedMountText, useMountFile } from '../mounts/useMountFile';
import { resetUnsavedNotes, useNote } from './useNote';
import { unsavedTexts } from '../unsavedText';

const kinds = ['note', 'mount', 'file', 'mounted file'] as const;
type Kind = typeof kinds[number];
const file = { path: 'a', text: 'base', sha256: 'v1', blobId: '', size: 4, mtimeMs: 1, language: 'plaintext', writable: true, notices: [] };
const root = { kind: 'worktree', swarmId: 's', agent: 'worker' } as const;
function setup(kind: Kind) {
  const fake = installFakeApi({ note_get: { id: 'n', title: 'Plans', revision: 1 }, note_read: { text: 'base', revision: 1 }, note_proposals: [], mount_read: file, file_read: file, file_watch: { token: 't' }, file_unwatch: {} });
  const command = kind === 'note' ? 'note_save' : kind === 'mount' ? 'mount_write_file' : 'file_write';
  const useDocument = () => {
    if (kind === 'note') { const doc = useNote('n'); return { state: doc.state, edit: doc.edit, save: doc.saveNow, discard: doc.reload }; }
    if (kind === 'mount') { const doc = useMountFile('m', 'a', true); return { state: doc.state, edit: doc.edit, save: doc.save, discard: doc.discard }; }
    const doc = useOpenFile(kind === 'mounted file' ? { kind: 'mount', mountId: 'm' } : root, 'a');
    return { state: doc.session, edit: doc.edit, save: doc.save, discard: doc.discard };
  };
  return { fake, command, useDocument };
}
afterEach(() => { resetUnsavedFiles(); resetUnsavedMountText(); resetUnsavedNotes(); vi.useRealTimers(); });

it.each(kinds)('names a slow %s write once after its pane closes and keeps refused text', async kind => {
  vi.useFakeTimers();
  const { fake, command, useDocument } = setup(kind);
  let finish!: (value: unknown) => void;
  fake.respond(command, () => new Promise(resolve => { finish = resolve; }));
  const first = await renderHook(useDocument);
  await act(async () => first.current().edit('submitted'));
  await act(async () => { void first.current().save(); });
  await first.unmount();
  const second = await renderHook(useDocument);
  expect(second.current().state.buffer).toBe('submitted');
  await act(async () => { void second.current().save(); await vi.advanceTimersByTimeAsync(2000); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === command)).toHaveLength(1);
  await second.unmount();
  const flush = (window as Window & { __agideFlushText?: () => Promise<void> }).__agideFlushText!();
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  await flush;
  expect(unsavedTexts()).toEqual([kind === 'note' ? 'Plans' : 'a']);
  await act(async () => finish({ ok: false, error: { code: 'failed', message: 'Disk full' } }));
  const reopened = await renderHook(useDocument);
  expect(reopened.current().state.buffer).toBe('submitted');
  expect(unsavedTexts()).toHaveLength(1);
  fake.respond(command, { ok: false, error: { code: 'failed', message: 'Disk full' } });
  await reopened.unmount();
});

it.each(kinds)('keeps a %s write pending when the watch reports it before the answer', async kind => {
  vi.useFakeTimers();
  const { fake, command, useDocument } = setup(kind);
  let finish!: (value: unknown) => void;
  fake.respond(command, () => new Promise(resolve => { finish = resolve; }));
  const pane = await renderHook(useDocument);
  await act(async () => pane.current().edit('submitted'));
  await act(async () => { void pane.current().save(); });
  fake.respond('note_read', { text: 'submitted', revision: 2 });
  fake.respond('mount_read', { ...file, text: 'submitted', sha256: 'v2' });
  fake.respond('file_read', { ...file, text: 'submitted', sha256: 'v2' });
  await act(async () => {
    if (kind === 'note') fake.emit({ type: 'note.changed', noteId: 'n', revision: 2, by: 'user' });
    else if (kind === 'mount') fake.emit({ type: 'mount.file_changed', mountId: 'm', path: 'a' });
    else fake.emit({ type: 'file.changed', token: 't' });
  });
  expect(pane.current().state.saving).toBe(true);
  expect(unsavedTexts()).toHaveLength(1);
  await act(async () => finish(kind === 'note' ? { status: 'saved', note: { id: 'n', title: 'Plans', revision: 2 } } : { status: 'saved', sha256: 'v2', blobId: 'b' }));
  expect(unsavedTexts()).toEqual([]);
  await pane.unmount();
});

it.each(['mount', 'file', 'mounted file'] as const)('excludes discarded %s text while its save is pending', async kind => {
  const { fake, command, useDocument } = setup(kind);
  let finish!: (value: unknown) => void;
  fake.respond(command, () => new Promise(resolve => { finish = resolve; }));
  const pane = await renderHook(useDocument);
  await act(async () => pane.current().edit('submitted'));
  await act(async () => { void pane.current().save(); });
  await act(async () => pane.current().edit('base'));
  expect(unsavedTexts()).toEqual(['a']);
  await act(async () => pane.current().discard());
  expect(unsavedTexts()).toEqual([]);
  fake.respond('mount_read', { ...file, text: 'submitted', sha256: 'v2' });
  fake.respond('file_read', { ...file, text: 'submitted', sha256: 'v2' });
  await act(async () => {
    if (kind === 'mount') fake.emit({ type: 'mount.file_changed', mountId: 'm', path: 'a' });
    else fake.emit({ type: 'file.changed', token: 't' });
  });
  expect(unsavedTexts()).toEqual([]);
  await pane.unmount();
  await act(async () => finish({ status: 'saved', sha256: 'v2', blobId: 'b' }));
  expect(unsavedTexts()).toEqual([]);
});

it('names each document once across kinds and includes the text of closed panes', async () => {
  const { fake } = setup('file');
  fake.respond('note_save', { ok: false, error: { code: 'failed', message: 'Disk full' } });
  const note = await renderHook(() => useNote('n'));
  const mount = await renderHook(() => useMountFile('m', 'mounted.txt', false));
  const file = await renderHook(() => useOpenFile(root, 'a'));
  await act(async () => { note.current().edit('note draft'); mount.current().edit('mounted draft'); file.current().edit('file draft'); });
  const other = await renderHook(() => useOpenFile(root, 'a'));
  expect(unsavedTexts().sort()).toEqual(['Plans', 'a', 'mounted.txt']);
  await other.unmount();
  await file.unmount();
  await note.unmount();
  await mount.unmount();
  expect(unsavedTexts().sort()).toEqual(['Plans', 'a', 'mounted.txt']);
});

it.each(kinds)('excludes a %s reload during a pending save from the leave question', async kind => {
  const { fake, command } = setup(kind);
  let finish!: (value: unknown) => void;
  fake.respond(command, () => new Promise(resolve => { finish = resolve; }));
  const useDocument = () => {
    if (kind === 'note') { const doc = useNote('n'); return { edit: doc.edit, save: doc.saveNow, reload: doc.reload }; }
    if (kind === 'mount') { const doc = useMountFile('m', 'a', true); return { edit: doc.edit, save: doc.save, reload: doc.reload }; }
    return useOpenFile(kind === 'mounted file' ? { kind: 'mount', mountId: 'm' } : root, 'a');
  };
  const pane = await renderHook(useDocument);
  await act(async () => pane.current().edit('mine'));
  await act(async () => { void pane.current().save(); });
  fake.respond('note_read', { text: 'theirs', revision: 2 });
  fake.respond('mount_read', { ...file, text: 'theirs', sha256: 'v2' });
  fake.respond('file_read', { ...file, text: 'theirs', sha256: 'v2' });
  await act(async () => {
    if (kind === 'note') fake.emit({ type: 'note.changed', noteId: 'n', revision: 2, by: 'user' });
    else if (kind === 'mount') fake.emit({ type: 'mount.file_changed', mountId: 'm', path: 'a' });
    else fake.emit({ type: 'file.changed', token: 't' });
  });
  await act(async () => pane.current().reload());
  expect(unsavedTexts()).toEqual([]);
  await act(async () => finish(kind === 'note' ? { status: 'saved', note: { id: 'n', title: 'Plans', revision: 3 } } : { status: 'saved', sha256: 'v3', blobId: 'b' }));
  expect(unsavedTexts()).toEqual([]);
  await pane.unmount();
});

it.each(kinds)('reads a %s again when another view saves during its opening read', async kind => {
  const { fake, command, useDocument } = setup(kind);
  const first = await renderHook(useDocument);
  const read = kind === 'note' ? 'note_read' : kind === 'mount' ? 'mount_read' : 'file_read';
  let finish!: (value: unknown) => void;
  fake.respond(read, () => new Promise(resolve => { finish = resolve; }));
  const second = await renderHook(useDocument);
  await act(async () => first.current().edit('mine'));
  fake.respond(command, kind === 'note' ? { status: 'saved', note: { id: 'n', title: 'Plans', revision: 2 } } : { status: 'saved', sha256: 'v2', blobId: 'b' });
  await act(async () => first.current().save());
  fake.respond(read, kind === 'note' ? { text: 'mine', revision: 2 } : { ...file, text: 'mine', sha256: 'v2' });
  await act(async () => finish(kind === 'note' ? { text: 'base', revision: 1 } : file));
  const state = second.current().state;
  expect(state.buffer).toBe('mine');
  expect('version' in state ? state.version : state.base).toBe(kind === 'note' ? 2 : 'v2');
  await second.unmount();
  await first.unmount();
});

it('keeps independent mounted buffers, checks the write hash and names the file once at quit', async () => {
  const { fake } = setup('file');
  let disk = file;
  fake.respond('file_read', () => disk);
  fake.respond('mount_read', () => disk);
  fake.respond('file_write', { status: 'saved', sha256: 'v2', blobId: 'b' });
  fake.respond('mount_write_file', { ok: false, error: { code: 'conflict', message: 'File changed' } });
  const files = await renderHook(() => useOpenFile({ kind: 'mount', mountId: 'm' }, 'a'));
  const mounts = await renderHook(() => useMountFile('m', 'a', true));
  await act(async () => files.current().edit('Files draft'));
  expect(mounts.current().state.buffer).toBe('base');
  await act(async () => mounts.current().edit('Mounts draft'));
  expect(files.current().session.buffer).toBe('Files draft');
  expect(unsavedTexts()).toEqual(['a']);
  await act(async () => files.current().save());
  disk = { ...file, text: 'Files draft', sha256: 'v2' };
  await act(async () => mounts.current().save());
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'mount_write_file').map(([, input]) => input)).toEqual([{ mountId: 'm', path: 'a', text: 'Mounts draft', expectedSha256: 'v1' }]);
  expect(mounts.current().state).toMatchObject({ buffer: 'Mounts draft', conflict: { theirs: 'Files draft' } });
  expect(unsavedTexts()).toEqual(['a']);
  await files.unmount();
  await mounts.unmount();
});

it('names different mounted files with equal paths separately', async () => {
  setup('file');
  const first = await renderHook(() => useOpenFile({ kind: 'mount', mountId: 'm' }, 'a'));
  const second = await renderHook(() => useMountFile('other', 'a', false));
  await act(async () => { first.current().edit('first'); second.current().edit('second'); });
  expect(unsavedTexts()).toEqual(['a', 'a']);
  await first.unmount();
  await second.unmount();
});
