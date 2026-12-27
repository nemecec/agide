// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { FileRootRef, FileText } from '../../../core/files/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { resetUnsavedFiles, useOpenFile, type OpenFile } from './useOpenFile';

const ROOT: FileRootRef = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };
const fileOf = (text: string): FileText => ({ path: 'a.ts', text, sha256: `sha of ${text}`, blobId: `blob of ${text}`, size: text.length, mtimeMs: 1, language: 'typescript', writable: true, notices: [] });

/** Reads that wait for their answer, in the order in which they were asked. */
let reads: ((value: unknown) => void)[];
let fake: FakeApi;
let hook: HookRender<OpenFile> | undefined;
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  resetUnsavedFiles();
});

async function open(text?: string, responders: Record<string, unknown> = {}): Promise<OpenFile> {
  reads = [];
  fake = installFakeApi({
    file_watch: { token: 'fw_1' },
    file_unwatch: {},
    file_read: () => new Promise((resolve) => reads.push(resolve)),
    ...responders,
  });
  hook = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
  if (text !== undefined) await answer(0, text);
  return hook.current();
}
const answer = (read: number, text: string) => act(async () => reads[read]!(fileOf(text)));
const change = () => act(async () => fake.emit({ type: 'file.changed', token: 'fw_1' }));
const session = () => hook!.current().session;

it('shows the newest text when the reads of two changes answer in reverse order', async () => {
  await open('one');
  await change();
  await change();
  await answer(2, 'three');
  await answer(1, 'two');
  expect(session()).toMatchObject({ buffer: 'three', base: 'sha of three' });
  await answer(3, 'three');
  expect(session()).toMatchObject({ buffer: 'three', base: 'sha of three', conflict: false });
});

it('opens a file whose first read a change overtook', async () => {
  await open();
  await change();
  await answer(1, 'new');
  await answer(0, 'old');
  await answer(2, 'new');
  expect(session()).toMatchObject({ status: 'ready', buffer: 'new', base: 'sha of new' });
});

it('keeps the saved text when a read from before the save answers late', async () => {
  const { edit } = await open('one', { file_write: { status: 'saved', sha256: 'sha of mine', blobId: 'blob of mine' } });
  await change();
  await act(async () => edit('mine'));
  await act(async () => hook!.current().save());
  await answer(1, 'one');
  expect(session()).toMatchObject({ buffer: 'mine', base: 'sha of mine', conflict: false });
  await answer(2, 'mine');
  expect(session()).toMatchObject({ buffer: 'mine', base: 'sha of mine', conflict: false });
});

it('keeps text that is typed while Reload reads, and takes the disk text on the next Reload', async () => {
  const { edit } = await open('one');
  await act(async () => edit('mine'));
  await change();
  await answer(1, 'theirs');
  expect(session()).toMatchObject({ buffer: 'mine', conflict: true });
  await act(async () => void hook!.current().reload());
  await act(async () => edit('mine and more'));
  await answer(2, 'theirs');
  expect(session()).toMatchObject({ buffer: 'mine and more', conflict: true, disk: { text: 'theirs' } });
  await act(async () => void hook!.current().reload());
  await answer(3, 'theirs');
  expect(session()).toMatchObject({ buffer: 'theirs', base: 'sha of theirs', conflict: false });
});

it('drops the message of a refused save once the text is saved', async () => {
  const { edit } = await open('one', { file_write: { ok: false, error: { code: 'failed', message: 'The disk is full' } } });
  await act(async () => edit('mine'));
  await act(async () => hook!.current().save());
  expect(session().message).toBe('The disk is full');
  fake.respond('file_write', { status: 'saved', sha256: 'sha of mine', blobId: 'blob of mine' });
  await act(async () => hook!.current().save());
  expect(session().message).toBeUndefined();
  expect(session()).toMatchObject({ buffer: 'mine', base: 'sha of mine', saving: false });
});

it('ends the conflict when the text of the disk comes from "Reload" in another pane', async () => {
  const { edit } = await open('one');
  await act(async () => edit('mine'));
  await change();
  await answer(1, 'theirs');
  expect(session()).toMatchObject({ buffer: 'mine', conflict: true });
  await act(async () => hook!.current().edit('theirs'));
  expect(session()).toMatchObject({ buffer: 'theirs', base: 'sha of theirs', file: { text: 'theirs' }, conflict: false });
  expect(session().disk).toBeUndefined();
});

describe('unsaved text after the pane closed', () => {
  /** Closes the pane and opens the file again; the disk holds `text`, or the read fails without one. */
  const reopen = async (text?: string): Promise<void> => {
    await hook!.unmount();
    reads = [];
    hook = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
    if (text !== undefined) await answer(0, text);
    else await act(async () => reads[0]!({ ok: false, error: { code: 'not_found', message: 'The file is gone' } }));
  };

  it('stays when another pane with the same file has none', async () => {
    await open('one');
    const other = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
    await answer(1, 'one');
    await act(async () => hook!.current().edit('mine'));
    await act(async () => fake.emit({ type: 'file.root_state', root: ROOT, writable: true }));
    await reopen('one');
    expect(session()).toMatchObject({ buffer: 'mine', base: 'sha of one', conflict: false });
    await other.unmount();
  });

  it('ends when the user undoes it or reloads the file', async () => {
    await open('one');
    await act(async () => hook!.current().edit('mine'));
    await act(async () => hook!.current().edit('one'));
    await reopen('two');
    expect(session()).toMatchObject({ buffer: 'two', conflict: false });
    await act(async () => hook!.current().edit('mine'));
    await act(async () => void hook!.current().reload());
    await answer(1, 'two');
    await reopen('three');
    expect(session()).toMatchObject({ buffer: 'three', conflict: false });
  });

  it('ends when the user undoes it after it came back', async () => {
    await open('one');
    await act(async () => hook!.current().edit('mine'));
    await reopen('one');
    await act(async () => hook!.current().edit('one'));
    await reopen('two');
    expect(session()).toMatchObject({ buffer: 'two', conflict: false });
  });

  it('is the newest one when the save of a pane that closed fails late', async () => {
    let finish!: (value: unknown) => void;
    await open('one', { file_write: () => new Promise((resolve) => { finish = resolve; }) });
    const other = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
    await answer(1, 'one');
    await act(async () => hook!.current().edit('mine'));
    await act(async () => other.current().edit('mine'));
    await act(async () => void other.current().save());
    await other.unmount();
    await act(async () => hook!.current().edit('mine and more'));
    await act(async () => finish({ ok: false, error: { code: 'failed', message: 'The disk is full' } }));
    await reopen('one');
    expect(session()).toMatchObject({ buffer: 'mine and more', base: 'sha of one', conflict: false });
  });

  it('ends with a save that was in flight', async () => {
    let finish!: (value: unknown) => void;
    await open('one', { file_write: () => new Promise((resolve) => { finish = resolve; }) });
    await act(async () => hook!.current().edit('mine'));
    await act(async () => void hook!.current().save());
    await hook!.unmount();
    await act(async () => finish({ status: 'saved', sha256: 'sha of mine', blobId: 'blob of mine' }));
    await reopen('theirs');
    expect(session()).toMatchObject({ buffer: 'theirs', base: 'sha of theirs', conflict: false });
  });

  it('starts from the text that a save in flight stored', async () => {
    let finish!: (value: unknown) => void;
    await open('one', { file_write: () => new Promise((resolve) => { finish = resolve; }) });
    await act(async () => hook!.current().edit('mine'));
    await act(async () => void hook!.current().save());
    await act(async () => hook!.current().edit('mine and more'));
    await hook!.unmount();
    await act(async () => finish({ status: 'saved', sha256: 'sha of mine', blobId: 'blob of mine' }));
    await reopen('mine');
    expect(session()).toMatchObject({ buffer: 'mine and more', base: 'sha of mine', conflict: false });
  });

  it('shows with the reason when the file cannot be read again', async () => {
    await open('one');
    await act(async () => hook!.current().edit('mine'));
    await reopen();
    expect(session()).toMatchObject({ status: 'ready', buffer: 'mine', base: 'sha of one', message: 'The file is gone' });
    await reopen('one');
    expect(session()).toMatchObject({ buffer: 'mine', base: 'sha of one', conflict: false });
  });

  it('ends with a save of the same text in another pane', async () => {
    let finish!: (value: unknown) => void;
    await open('one', { file_write: () => new Promise((resolve) => { finish = resolve; }) });
    const other = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
    await answer(1, 'one');
    await act(async () => hook!.current().edit('mine'));
    await act(async () => void hook!.current().save());
    await act(async () => other.current().edit('mine'));
    await hook!.unmount();
    await other.unmount();
    await act(async () => finish({ status: 'saved', sha256: 'sha of mine', blobId: 'blob of mine' }));
    await reopen('theirs');
    expect(session()).toMatchObject({ buffer: 'theirs', base: 'sha of theirs', conflict: false });
  });

  it('ends when the last pane that shows it has undone it', async () => {
    await open('one');
    const other = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
    await answer(1, 'one');
    await act(async () => hook!.current().edit('mine'));
    await act(async () => other.current().edit('mine'));
    await other.unmount();
    await act(async () => hook!.current().edit('one'));
    await reopen('two');
    expect(session()).toMatchObject({ buffer: 'two', conflict: false });
  });

  it('is the text that was typed last when another pane, whose editor is hidden, reports a state after it', async () => {
    await open('one');
    const other = await renderHook(() => useOpenFile(ROOT, 'a.ts'));
    await answer(1, 'one');
    for (const each of [hook!, other]) await act(async () => each.current().edit('mine'));
    await act(async () => hook!.current().edit('mine and more'));
    await act(async () => fake.emit({ type: 'file.root_state', root: ROOT, writable: true }));
    await other.unmount();
    await reopen('one');
    expect(session()).toMatchObject({ buffer: 'mine and more', base: 'sha of one', conflict: false });
  });
});

it('keeps a write active when its watcher reports the submitted text', async () => {
  let finish!: (value: unknown) => void;
  const { edit } = await open('base', { file_write: () => new Promise(resolve => { finish = resolve; }) });
  await act(async () => edit('submitted'));
  await act(async () => { void hook!.current().save(); });
  await change();
  await answer(1, 'submitted');
  await act(async () => edit('later'));
  await act(async () => { void hook!.current().save(); });
  expect(fake.invoke.mock.calls.filter(([id]) => id === 'file_write')).toHaveLength(1);
  await act(async () => finish({ status: 'saved', sha256: 'sha of submitted', blobId: 'b' }));
  expect(session()).toMatchObject({ buffer: 'later', base: 'sha of submitted', saving: false });
});
