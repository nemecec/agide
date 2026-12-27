// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import type { FileRootRef, FileText } from '../../../core/files/types';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { useOpenFile, type OpenFile } from './useOpenFile';

const ROOT: FileRootRef = { kind: 'worktree', swarmId: 'sw1', agent: 'worker' };
const fileOf = (text: string): FileText => ({ path: 'a.ts', text, sha256: `sha of ${text}`, blobId: `blob of ${text}`, size: text.length, mtimeMs: 1, language: 'typescript', writable: true, notices: [] });

/** Reads that wait for their answer, in the order in which they were asked. */
let reads: ((value: unknown) => void)[];
let fake: FakeApi;
let hook: HookRender<OpenFile> | undefined;
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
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
