// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { renderHook, type HookRender } from '../../testing/render';
import { installMountServer } from './mountFake.setup';
import { resetUnsavedMountText, useMountFile, type MountFile } from './useMountFile';

let hook: HookRender<MountFile> | undefined;
afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  resetUnsavedMountText();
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
