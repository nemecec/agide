// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { renderHook } from '../../testing/render';
import { applyGithubProgress, applySetupStatus, refreshSetup, resetSetupStore, startSetup, useGithubProgress, useSetupStatus } from './setupStore';
import { setupStatus } from './setupFake.setup';

function pendingStatus() {
  let resolve!: (status: ReturnType<typeof setupStatus>) => void;
  const promise = new Promise<ReturnType<typeof setupStatus>>((release) => { resolve = release; });
  return { promise, resolve };
}

beforeEach(() => resetSetupStore());
afterEach(() => {
  resetSetupStore();
  document.body.innerHTML = '';
});

describe('setup store', () => {
  it('reads the status once for the window, however often it is started or used', async () => {
    const fake = installFakeApi({ setup_status: setupStatus() });
    startSetup();
    startSetup();
    const hook = await renderHook(useSetupStatus);
    await hook.rerender();
    expect(fake.invoke.mock.calls.filter((call) => call[0] === 'setup_status'), 'one read').toHaveLength(1);
    expect(hook.current()?.needed, 'the status arrived').toBe(true);
    await hook.unmount();
  });

  it('starts the read by itself when a view is the first user of the status', async () => {
    const fake = installFakeApi({ setup_status: setupStatus() });
    const hook = await renderHook(useSetupStatus);
    expect(fake.invoke, 'the read started').toHaveBeenCalledWith('setup_status', {});
    expect(hook.current()?.steps.length, 'the steps are there').toBeGreaterThan(0);
    await hook.unmount();
  });

  it('follows setup.changed and keeps the progress of the GitHub sign-in from its events', async () => {
    const fake = installFakeApi({ setup_status: setupStatus() });
    const status = await renderHook(useSetupStatus);
    const github = await renderHook(useGithubProgress);
    expect(github.current(), 'no sign-in yet').toBeUndefined();
    await act(async () => fake.emit({ type: 'setup.changed', status: setupStatus({ git: { state: 'done' } }) }));
    expect(status.current()?.steps.find((step) => step.id === 'git')?.state, 'git turned done').toBe('done');
    await act(async () => fake.emit({ type: 'setup.github_login', state: 'waiting', code: 'ABCD-1234', url: 'https://github.com/login/device' }));
    expect(github.current(), 'the progress without the event type').toEqual({ state: 'waiting', code: 'ABCD-1234', url: 'https://github.com/login/device' });
    await status.unmount();
    await github.unmount();
  });

  it('keeps nothing when the read fails and takes the answers of commands', async () => {
    installFakeApi({ setup_status: { ok: false, error: { code: 'failed', message: 'no' } } });
    expect(await refreshSetup(), 'failed read').toBeUndefined();
    const status = await renderHook(useSetupStatus);
    const github = await renderHook(useGithubProgress);
    await act(async () => {
      applySetupStatus(setupStatus());
      applyGithubProgress({ state: 'cancelled' });
    });
    expect(status.current()?.needed, 'the status of a command').toBe(true);
    expect(github.current()?.state, 'the progress of a command').toBe('cancelled');
    await status.unmount();
    await github.unmount();
  });
});

describe('setup status response order', () => {
  it.each(['event', 'command'] as const)('keeps a newer %s status when an earlier read finishes', async (source) => {
    const pending = pendingStatus();
    const fake = installFakeApi({ setup_status: () => pending.promise });
    const hook = await renderHook(useSetupStatus);
    const latest = setupStatus({ git: { state: 'done' } });
    await act(async () => {
      if (source === 'event') fake.emit({ type: 'setup.changed', status: latest });
      else applySetupStatus(latest);
      pending.resolve(setupStatus());
      await pending.promise;
    });
    expect(hook.current()).toEqual(latest);
    await hook.unmount();
  });

  it('keeps the result of the latest refresh when reads finish in reverse order', async () => {
    const fake = installFakeApi({ setup_status: setupStatus() });
    const hook = await renderHook(useSetupStatus);
    const earlier = pendingStatus();
    const later = pendingStatus();
    fake.respond('setup_status', () => earlier.promise);
    const first = refreshSetup();
    fake.respond('setup_status', () => later.promise);
    const second = refreshSetup();
    const latest = setupStatus({ git: { state: 'done' } });
    await act(async () => {
      later.resolve(latest);
      await second;
      earlier.resolve(setupStatus());
      await first;
    });
    expect(hook.current()).toEqual(latest);
    await hook.unmount();
  });
});

it('keeps a pending status read when only GitHub progress changes', async () => {
  const pending = pendingStatus();
  const fake = installFakeApi({ setup_status: () => pending.promise });
  const hook = await renderHook(useSetupStatus);
  const latest = setupStatus({ git: { state: 'done' } });
  await act(async () => {
    fake.emit({ type: 'setup.github_login', state: 'cancelled' });
    pending.resolve(latest);
    await pending.promise;
  });
  expect(hook.current()).toEqual(latest);
  await hook.unmount();
});
