import { installFakeApi } from '../../testing/fakeApi';
import { resetUnsavedFiles, useOpenFile } from '../files/useOpenFile';
// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { renderHook, type HookRender } from '../../testing/render';
import { installMountServer, type MountServer } from './mountFake.setup';
import { resetUnsavedMountText, useMountFile, type MountFile } from './useMountFile';

let hook: HookRender<MountFile> | undefined;
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  resetUnsavedMountText();
  resetUnsavedFiles();
});

it('finishes a refused save when disk already holds the submitted text and permits the next save', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  hook = await renderHook(() => useMountFile('m1', 'a.txt', true));
  await act(async () => hook!.current().edit('same'));
  server.files['a.txt'] = 'same';
  await act(async () => hook!.current().save());
  expect(hook.current().state.saving).toBe(false);
  await act(async () => hook!.current().edit('next'));
  await act(async () => hook!.current().save());
  expect(server.files['a.txt']).toBe('next');
});

it('keeps later typing when a refused save finds its submitted text on disk', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  hook = await renderHook(() => useMountFile('m1', 'a.txt', true));
  let finish!: (value: unknown) => void;
  server.fake.respond('mount_write_file', () => new Promise((resolve) => { finish = resolve; }));
  await act(async () => hook!.current().edit('submitted'));
  await act(async () => { void hook!.current().save(); });
  await act(async () => hook!.current().edit('later'));
  server.files['a.txt'] = 'submitted';
  await act(async () => finish({ ok: false, error: { code: 'conflict', message: 'changed' } }));
  expect(hook.current().state).toMatchObject({ buffer: 'later', base: 'submitted', saving: false });
  expect(hook.current().state.conflict).toBeUndefined();
});

it.each([
  ['nothing more was typed', undefined, { buffer: 'theirs', base: 'theirs' }],
  ['more was typed', 'mine and more', { buffer: 'mine and more', conflict: { theirs: 'theirs' } }],
] as const)('keeps no text that a save in flight stored when %s', async (_name, more, expected) => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  hook = await renderHook(() => useMountFile('m1', 'a.txt', true));
  let finish!: (value: unknown) => void;
  server.fake.respond('mount_write_file', () => new Promise((resolve) => { finish = resolve; }));
  await act(async () => hook!.current().edit('mine'));
  await act(async () => { void hook!.current().save(); });
  if (more !== undefined) await act(async () => hook!.current().edit(more));
  await hook.unmount();
  await act(async () => finish({ path: 'a.txt', sha256: 'sha of mine' }));
  server.files['a.txt'] = 'theirs';
  hook = await renderHook(() => useMountFile('m1', 'a.txt', true));
  expect(hook.current().state).toMatchObject(expected);
  if (more === undefined) expect(hook.current().state.conflict).toBeUndefined();
  else expect(hook.current().state.base).toBe('mine');
});

/** A pane on the file; the mount is read-write while `writable` holds. */
const pane = (): Promise<HookRender<MountFile>> => renderHook((props: { writable: boolean }) => useMountFile('m1', 'a.txt', props.writable), { writable: true });
const FULL = { ok: false, error: { code: 'failed', message: 'The disk is full' } };
/** Writes that wait: each ends with the answer that it is given, or stores its text. */
const heldWrites = (server: MountServer): ((answer?: unknown) => void)[] => {
  const waiting: ((answer?: unknown) => void)[] = [];
  server.fake.respond('mount_write_file', (input: unknown) => new Promise((resolve) => {
    const { path, text } = input as { path: string; text: string };
    waiting.push((answer) => {
      if (answer === undefined) server.files[path] = text;
      resolve(answer ?? { sha256: `sha of ${text}` });
    });
  }));
  return waiting;
};
/** Typing in one editor reaches each open pane, as the panes share the model of the file. */
const typeIn = (panes: readonly HookRender<MountFile>[], text: string) => act(async () => panes.forEach((each) => each.current().edit(text)));

it.each(['the mount is read-only', 'its write fails late'])('opens on the saved text after another pane closed on an older one that it could not store: %s', async (reason) => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  hook = await pane();
  const other = await pane();
  await typeIn([hook, other], 'mine');
  const writes = heldWrites(server);
  if (reason === 'the mount is read-only') await other.rerender({ writable: false });
  await other.unmount();
  await typeIn([hook], 'mine and more');
  await act(async () => writes.shift()?.(FULL));
  await act(async () => void hook!.current().save());
  await act(async () => writes.shift()!());
  expect(server.files['a.txt']).toBe('mine and more');
  await hook.unmount();
  hook = await pane();
  expect(hook.current().state).toMatchObject({ buffer: 'mine and more', base: 'mine and more' });
  expect(hook.current().state.conflict).toBeUndefined();
});

it('keeps the text in each of two panes that are mounted again under the conflict banner', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  const before = [await pane(), await pane()];
  await typeIn(before, 'mine');
  await act(async () => server.changeFile('a.txt', 'theirs'));
  for (const each of before) await each.unmount();
  hook = await pane();
  const other = await pane();
  for (const each of [hook, other]) expect(each.current().state).toMatchObject({ buffer: 'mine', conflict: { theirs: 'theirs' } });
  await other.unmount();
  expect(server.files['a.txt'], 'closing stores nothing over the other text').toBe('theirs');
});

it('keeps no text that another pane stored on its way out', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  const panes = [await pane(), await pane()];
  await typeIn(panes, 'mine');
  const writes = heldWrites(server);
  for (const each of panes) await each.unmount();
  await act(async () => writes[1]!(FULL));
  await act(async () => writes[0]!());
  server.files['a.txt'] = 'theirs';
  hook = await pane();
  expect(hook.current().state).toMatchObject({ buffer: 'theirs', base: 'theirs' });
  expect(hook.current().state.conflict).toBeUndefined();
});

it('keeps the newest typing when another pane, whose editor is hidden, takes a change of the file last', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  const panes = [await pane(), await pane()];
  await typeIn(panes, 'mine');
  await typeIn([panes[0]!], 'mine and more');
  await act(async () => server.changeFile('a.txt', 'theirs'));
  for (const each of panes) await each.unmount();
  hook = await pane();
  expect(hook.current().state).toMatchObject({ buffer: 'mine and more', conflict: { theirs: 'theirs' } });
});

it('shows the kept text with the reason when the file is gone', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  hook = await pane();
  await typeIn([hook], 'mine');
  delete server.files['a.txt'];
  await hook.unmount();
  hook = await pane();
  expect(hook.current().state).toMatchObject({ status: 'ready', buffer: 'mine', base: 'base', message: 'missing' });
  expect(hook.current().refusal).toBeUndefined();
  await act(async () => server.changeFile('a.txt', 'theirs'));
  expect(hook.current().state).toMatchObject({ buffer: 'mine', conflict: { theirs: 'theirs' } });
});

it('asks in a pane that shows the changed file when another one brings kept text into the shared editor', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  const [first, second] = [await pane(), await pane()];
  await typeIn([first], 'mine');
  await act(async () => server.changeFile('a.txt', 'theirs'));
  await first.unmount();
  expect(second.current().state).toMatchObject({ buffer: 'theirs', base: 'theirs' });
  hook = await pane();
  await typeIn([second], hook.current().state.buffer);
  for (const each of [hook, second]) expect(each.current().state).toMatchObject({ buffer: 'mine', base: 'base', conflict: { theirs: 'theirs' } });
  await second.unmount();
  expect(server.files['a.txt'], 'closing stores nothing over the other text').toBe('theirs');
});

it('exposes a retained mounted draft when file metadata cannot be read', async () => {
  const fake = installFakeApi({ file_watch: { token: 't' }, file_unwatch: {}, file_read: { text: 'base', sha256: 'v1', notices: [], writable: true } });
  const first = await renderHook(() => useOpenFile({ kind: 'mount', mountId: 'm' }, 'a.txt'));
  await act(async () => first.current().edit('draft'));
  await first.unmount();
  fake.respond('file_read', { ok: false, error: { code: 'failed', message: 'Cannot read' } });
  const reopened = await renderHook(() => useOpenFile({ kind: 'mount', mountId: 'm' }, 'a.txt'));
  expect(reopened.current().session.file, 'the pane can render the retained draft without fresh metadata').toBeDefined();
  expect(reopened.current().session.buffer, 'the pane keeps the retained text').toBe('draft');
  await reopened.unmount();
});


it('Keep mine sends the write before the pane closes', async () => {
  const server = installMountServer({ mount: { mode: 'read_write' }, files: { 'a.txt': 'base' } });
  hook = await pane();
  await typeIn([hook], 'mine');
  await act(async () => server.changeFile('a.txt', 'theirs'));
  expect(hook.current().state.conflict).toBeDefined();
  const version = hook.current().state.conflict!.version;
  const writes = heldWrites(server);
  await act(async () => hook!.current().keepMine());
  expect(server.calls('mount_write_file')).toEqual([{ mountId: 'm1', path: 'a.txt', text: 'mine', expectedSha256: version }]);
  expect(writes).toHaveLength(1);
  await act(async () => writes[0]!());
  expect(server.files['a.txt']).toBe('mine');
});
