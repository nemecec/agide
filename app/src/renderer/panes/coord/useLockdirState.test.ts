// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCKDIR_AVAILABLE, type LockdirState } from '../../../core/coord/lockdir/lockdirState';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { renderHook, type HookRender } from '../../testing/render';
import { useLockdirState } from './useLockdirState';

const SINCE = '2026-12-12T10:00:00.000Z';
const OPEN_FAILED: LockdirState = { available: false, since: SINCE, reason: 'open_failed', localLeases: false };

let fake: FakeApi;
let mounted: HookRender<LockdirState | undefined> | undefined;
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
});

const stateCalls = (): number => fake.invoke.mock.calls.filter(([command]) => command === 'coord_lockdir_state').length;
const emit = (event: Record<string, unknown>): Promise<void> => act(async () => fake.emit({ type: 'coord.lockdir_changed', ...event } as never));

async function mount(answer: unknown): Promise<void> {
  fake = installFakeApi({ coord_lockdir_state: answer });
  mounted = await renderHook(useLockdirState);
}

describe('useLockdirState', () => {
  it('reads the state once when the window starts, so a failed open at start shows without an event', async () => {
    await mount(OPEN_FAILED);
    expect(stateCalls(), 'one read').toBe(1);
    expect(mounted?.current(), 'the state of the answer').toEqual(OPEN_FAILED);
  });

  it('knows nothing until the answer arrives', async () => {
    fake = installFakeApi({ coord_lockdir_state: () => new Promise(() => undefined) });
    mounted = await renderHook(useLockdirState);
    expect(mounted.current(), 'unknown').toBeUndefined();
  });

  it('follows the event, from a state that is off to one that is on and back', async () => {
    await mount(OPEN_FAILED);
    await emit({ available: true, localLeases: true });
    expect(mounted?.current(), 'the locks came on with leases that stay local').toEqual({ available: true, localLeases: true });
    await emit({ available: false, since: SINCE, reason: 'degraded', localLeases: true });
    expect(mounted?.current(), 'a fault').toEqual({ available: false, since: SINCE, reason: 'degraded', localLeases: true });
    await emit({ ...LOCKDIR_AVAILABLE });
    expect(mounted?.current(), 'the state cleared').toEqual(LOCKDIR_AVAILABLE);
    expect(stateCalls(), 'the events needed no new read').toBe(1);
  });

  it('ignores an event that is not a state and keeps the state it had', async () => {
    await mount(OPEN_FAILED);
    const invalid: [string, Record<string, unknown>][] = [
      ['no localLeases', { available: true }],
      ['an unknown reason', { available: false, since: SINCE, reason: 'broken', localLeases: false }],
      ['off with no reason', { available: false, since: SINCE, localLeases: false }],
      ['a since that is no time', { available: false, since: 'soon', reason: 'overlap', localLeases: false }],
      ['an extra field', { available: true, localLeases: false, message: 'The open failed' }],
    ];
    for (const [name, event] of invalid) {
      await emit(event);
      expect(mounted?.current(), `the state stays after an event with ${name}`).toEqual(OPEN_FAILED);
    }
  });

  it('ignores an event of another kind', async () => {
    await mount(OPEN_FAILED);
    await act(async () => fake.emit({ type: 'coord.settings_changed', keys: ['waitSeconds'] } as never));
    expect(mounted?.current(), 'the state stays').toEqual(OPEN_FAILED);
  });

  it('leaves the state unknown when the command fails or answers something else, and follows the event', async () => {
    for (const answer of [{ ok: false, error: { code: 'failed', message: 'no' } }, { available: 'yes' }, 'off', null]) {
      await mount(answer);
      expect(mounted?.current(), `unknown after ${JSON.stringify(answer)}`).toBeUndefined();
      await emit({ available: true, localLeases: true });
      expect(mounted?.current(), 'the event gives a state').toEqual({ available: true, localLeases: true });
      await mounted?.unmount();
      mounted = undefined;
    }
  });

  it('does not throw into the render when the command rejects', async () => {
    await mount(() => Promise.reject(new Error('the call failed')));
    expect(mounted?.current(), 'unknown').toBeUndefined();
    await emit(OPEN_FAILED);
    expect(mounted?.current(), 'the event gives a state').toEqual(OPEN_FAILED);
  });

  it('keeps the state of an event that arrives before the answer to the first read', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fake = installFakeApi({ coord_lockdir_state: () => new Promise((resolve) => (answer = resolve)) });
    mounted = await renderHook(useLockdirState);
    await emit({ available: true, localLeases: false });
    await act(async () => answer(OPEN_FAILED));
    expect(mounted.current(), 'the older answer does not replace the event').toEqual(LOCKDIR_AVAILABLE);
  });

  it('takes the answer when only events that are not states arrived before it', async () => {
    let answer: (value: unknown) => void = () => undefined;
    fake = installFakeApi({ coord_lockdir_state: () => new Promise((resolve) => (answer = resolve)) });
    mounted = await renderHook(useLockdirState);
    await emit({ available: true });
    await act(async () => answer(OPEN_FAILED));
    expect(mounted.current(), 'the answer is the state').toEqual(OPEN_FAILED);
  });

  it('unsubscribes when it unmounts', async () => {
    await mount(OPEN_FAILED);
    expect(fake.subscriberCount(), 'subscribed').toBe(1);
    await mounted?.unmount();
    mounted = undefined;
    expect(fake.subscriberCount(), 'unsubscribed').toBe(0);
  });
});
