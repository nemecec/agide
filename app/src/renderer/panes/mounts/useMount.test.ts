// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import { renderHook } from '../../testing/render';
import { installMountServer, makeMount } from './mountFake.setup';
import { useMount } from './useMount';

it('keeps the newest settings when an earlier read answers late', async () => {
  const server = installMountServer();
  const hook = await renderHook(() => useMount('m1'));
  const answers: ((value: unknown) => void)[] = [];
  server.fake.respond('mount_get', () => new Promise((resolve) => answers.push(resolve)));
  await act(async () => {
    server.fake.emit({ type: 'mount.settings_changed', mountId: 'm1' });
    server.fake.emit({ type: 'mount.settings_changed', mountId: 'm1' });
  });
  await act(async () => answers[1]!(makeMount({ mode: 'read_write' })));
  await act(async () => answers[0]!(makeMount({ mode: 'read' })));
  expect(hook.current()?.mode).toBe('read_write');
  await hook.unmount();
});
