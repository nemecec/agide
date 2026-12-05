import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivateDetails, BrowserActionApi, BrowserActionState } from '../extensionActionsApi';
import { ActionHub } from './actionHub';

const ID = 'abcdefghijklmnopabcdefghijklmnop';
const stateWith = (text: string): BrowserActionState => ({ actions: [{ id: ID, text, tabs: {} }] });

/**
 * The library's preload as far as the hub sees it: `getState` answers the state of the partition and, like the real
 * one, fires `update` with that state before the answer arrives; `push` is a change that main announces.
 */
function fakeApi(initial: Record<string, BrowserActionState>) {
  const states = { ...initial };
  const listeners = new Set<(state: BrowserActionState) => void>();
  const calls = { getState: [] as string[], addObserver: [] as string[], removeObserver: [] as string[], addListener: 0, removeListener: 0 };
  const api: BrowserActionApi = {
    async getState(partition) {
      calls.getState.push(partition);
      const state = states[partition] ?? { actions: [] };
      queueMicrotask(() => listeners.forEach((listener) => listener(state)));
      await Promise.resolve();
      return state;
    },
    activate: async (_partition: string, _details: ActivateDetails) => undefined,
    addObserver: (partition) => void calls.addObserver.push(partition),
    removeObserver: (partition) => void calls.removeObserver.push(partition),
    addEventListener: (_name, listener) => {
      calls.addListener += 1;
      listeners.add(listener);
    },
    removeEventListener: (_name, listener) => {
      calls.removeListener += 1;
      listeners.delete(listener);
    },
  };
  const push = (partition: string, state: BrowserActionState): void => {
    states[partition] = state;
    listeners.forEach((listener) => listener(state));
  };
  return { api, calls, push, listenerCount: () => listeners.size };
}

/**
 * A preload whose answers take time, with the `update` event that each read fires either just before its answer or a short
 * time after it, as the IPC order of the library allows. `announce` is a change that main announces.
 */
function timedApi(latency: Record<string, number>, echo: 'before the answer' | 'after the answer') {
  const listeners = new Set<(state: BrowserActionState) => void>();
  const calls: string[] = [];
  const fire = (partition: string): void => listeners.forEach((listener) => listener(stateWith(partition)));
  const api: BrowserActionApi = {
    async getState(partition) {
      calls.push(partition);
      await new Promise((resolve) => setTimeout(resolve, latency[partition]));
      if (echo === 'before the answer') fire(partition);
      else setTimeout(() => fire(partition), 10);
      return stateWith(partition);
    },
    activate: async (_partition: string, _details: ActivateDetails) => undefined,
    addObserver: () => undefined,
    removeObserver: () => undefined,
    addEventListener: (_name, listener) => void listeners.add(listener),
    removeEventListener: (_name, listener) => void listeners.delete(listener),
  };
  return { api, calls, announce: () => fire('persist:web') };
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-05T00:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the toolbar state hub', () => {
  it('observes a partition and reads its state when the first listener comes, and tells the listener when the state changes', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    const listener = vi.fn();
    hub.subscribe('persist:web', listener);
    await settle();
    expect(fake.calls.addObserver, 'main is asked to announce changes of the partition').toEqual(['persist:web']);
    expect(hub.snapshot('persist:web'), 'the state read at the start').toEqual(stateWith('1'));
    expect(listener, 'the listener heard of the first state').toHaveBeenCalledTimes(1);
  });

  it('shares one observer and one read between listeners of a partition and stops observing when the last one leaves', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    const first = hub.subscribe('persist:web', () => undefined);
    const second = hub.subscribe('persist:web', () => undefined);
    await settle();
    expect(fake.calls.addObserver, 'one observer for two listeners').toEqual(['persist:web']);
    first();
    expect(fake.calls.removeObserver, 'one listener left, still observed').toEqual([]);
    second();
    expect(fake.calls.removeObserver, 'the last listener removes the observer').toEqual(['persist:web']);
    expect(fake.listenerCount(), 'the library listener is removed with the last partition').toBe(0);
    expect(hub.snapshot('persist:web'), 'nothing is kept for a partition without listeners').toBeUndefined();
    expect(vi.getTimerCount(), 'the timer of the reads stops with the last partition').toBe(0);
  });

  it('registers one library listener for all partitions', async () => {
    const fake = fakeApi({});
    const hub = new ActionHub(() => fake.api);
    const a = hub.subscribe('persist:web', () => undefined);
    const b = hub.subscribe('persist:github', () => undefined);
    await settle();
    expect(fake.calls.addListener, 'a single listener').toBe(1);
    a();
    expect(fake.listenerCount(), 'still registered for the other partition').toBe(1);
    b();
    expect(fake.listenerCount(), 'gone after the last').toBe(0);
  });

  it('reads the state again when main announces a change, without answering its own reads in an endless loop', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    hub.subscribe('persist:web', () => undefined);
    await settle();
    const before = fake.calls.getState.length;
    vi.advanceTimersByTime(100);
    fake.push('persist:web', stateWith('2'));
    await settle();
    expect(hub.snapshot('persist:web'), 'the new state').toEqual(stateWith('2'));
    await settle();
    vi.advanceTimersByTime(100);
    await settle();
    expect(fake.calls.getState.length - before, 'one read for one announcement; the update that a read fires is not answered').toBe(1);
  });

  it('ignores the update that a read fires while another partition is still being read, even long after the first one finished', async () => {
    const timed = timedApi({ 'persist:web': 1, 'persist:github': 100 }, 'before the answer');
    const hub = new ActionHub(() => timed.api);
    hub.subscribe('persist:web', () => undefined);
    hub.subscribe('persist:github', () => undefined);
    await vi.advanceTimersByTimeAsync(200);
    const before = timed.calls.length;
    timed.announce();
    await vi.advanceTimersByTimeAsync(300);
    expect(timed.calls.length - before, 'one read for each partition for one announcement').toBe(2);
  });

  it('does not start a second read of a partition while its read is still running when the timer fires', async () => {
    const timed = timedApi({ 'persist:web': 3000 }, 'after the answer');
    const hub = new ActionHub(() => timed.api);
    hub.subscribe('persist:web', () => undefined);
    await vi.advanceTimersByTimeAsync(2500);
    expect(timed.calls, 'one read, still waiting for its answer').toEqual(['persist:web']);
  });

  it('ignores the update that arrives shortly after a read has finished', async () => {
    const timed = timedApi({ 'persist:web': 5 }, 'after the answer');
    const hub = new ActionHub(() => timed.api);
    hub.subscribe('persist:web', () => undefined);
    await vi.advanceTimersByTimeAsync(100);
    expect(timed.calls, 'the first read only; its own update does not start another').toEqual(['persist:web']);
  });

  it('takes the state of each partition from its own read, not from the update event, which does not say whose it is', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('web'), 'persist:github': stateWith('github') });
    const hub = new ActionHub(() => fake.api);
    hub.subscribe('persist:web', () => undefined);
    hub.subscribe('persist:github', () => undefined);
    await settle();
    expect(hub.snapshot('persist:web'), 'web keeps its state').toEqual(stateWith('web'));
    expect(hub.snapshot('persist:github'), 'github keeps its state').toEqual(stateWith('github'));
    vi.advanceTimersByTime(100);
    fake.push('persist:github', stateWith('github 2'));
    await settle();
    expect(hub.snapshot('persist:web'), 'the announcement of the other partition does not overwrite web').toEqual(stateWith('web'));
    expect(hub.snapshot('persist:github'), 'github has its new state').toEqual(stateWith('github 2'));
  });

  it('reads a partition again on a timer, so a change that came while a read was running is not lost', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    hub.subscribe('persist:web', () => undefined);
    await settle();
    fake.push('persist:web', stateWith('2'));
    await settle();
    vi.advanceTimersByTime(2000);
    await settle();
    expect(hub.snapshot('persist:web'), 'the timer read the state').toEqual(stateWith('2'));
  });

  it('does not tell a listener when a read gives the same state', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    const listener = vi.fn();
    hub.subscribe('persist:web', listener);
    await settle();
    vi.advanceTimersByTime(2000);
    await settle();
    expect(listener, 'one call for the first state, none for the repeat').toHaveBeenCalledTimes(1);
  });

  it('keeps the last state when a read fails', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    hub.subscribe('persist:web', () => undefined);
    await settle();
    fake.api.getState = async () => {
      throw new Error('main is not ready');
    };
    vi.advanceTimersByTime(2000);
    await settle();
    expect(hub.snapshot('persist:web'), 'the earlier state stays').toEqual(stateWith('1'));
  });

  it('does nothing where the preload did not install the toolbar API', async () => {
    const hub = new ActionHub(() => undefined);
    const stop = hub.subscribe('persist:web', () => undefined);
    await settle();
    expect(hub.snapshot('persist:web'), 'no state').toBeUndefined();
    expect(() => stop(), 'leaving is safe').not.toThrow();
  });

  it('reads a read that was running when the last listener left as nothing', async () => {
    const fake = fakeApi({ 'persist:web': stateWith('1') });
    const hub = new ActionHub(() => fake.api);
    const stop = hub.subscribe('persist:web', () => undefined);
    stop();
    await settle();
    expect(hub.snapshot('persist:web'), 'the late answer is dropped').toBeUndefined();
  });
});
