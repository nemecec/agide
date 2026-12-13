// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { randomFor, seedChunks } from '../../testing/sessionLabelSeeds';
import { createSessionLabels } from './sessionLabels';

afterEach(() => vi.useRealTimers());

for (const seeds of seedChunks(25)) it('subscriber actions L1–L3, seeds ' + seeds[0] + '–' + seeds.at(-1), async () => {
  vi.useFakeTimers();
  for (const seed of seeds) {
    const pick = randomFor(seed);
    const store = createSessionLabels();
    const calls: { finish: () => void; done: boolean; at: number; revision: number }[] = [];
    let revision = 0;
    const fake = installFakeApi({ session_labels_get: () => new Promise(resolve => {
      const key = String(calls.length);
      calls.push({ finish: () => resolve({ labels: [{ refKey: key }] }), done: false, at: Date.now(), revision });
    }) });
    const retained: (() => void)[] = [];
    const subscribe = () => retained.push(store.subscribe('s', () => {}));
    subscribe();
    let expected: string | undefined;
    let first = 0;
    let lastRefetch = -Infinity;
    const actions = ['event', 'tick', 'reply', 'release', 'retain', 'other session'];
    for (const action of ['event', 'event', 'tick', 'event', 'tick', 'reply', 'reply', 'release', 'event', 'tick',
      ...Array.from({ length: 28 }, () => actions[pick(actions.length)])]) {
      const before = calls.length;
      if (action === 'event') { revision++; fake.emit({ type: 'sessionrefs.changed', sessionId: 's' }); }
      if (action === 'tick') vi.advanceTimersByTime(pick(250) + 1);
      if (action === 'reply') {
        const pending = calls.filter(c => !c.done);
        if (pending.length) {
          const c = pending[pick(pending.length)]!;
          c.done = true; c.finish(); await vi.advanceTimersByTimeAsync(0);
          const id = calls.indexOf(c);
          if (retained.length && id >= first && id === calls.length - 1 && c.revision === revision) expected = String(id);
        }
      }
      if (action === 'release' && retained.length) {
        retained.pop()!();
        if (!retained.length) { expected = undefined; first = calls.length; lastRefetch = -Infinity; }
      }
      if (action === 'retain') subscribe();
      if (action === 'other session') fake.emit({ type: 'sessionrefs.changed', sessionId: 'other' });
      if (calls.length > before && action !== 'retain') {
        const at = calls.at(-1)!.at;
        expect(at - lastRefetch, 'L3 coalesced reads are spaced by a window').toBeGreaterThanOrEqual(250);
        lastRefetch = at;
      }
      expect(store.snapshot('s').labels[0]?.refKey, 'L1 last current read supplies the labels').toBe(expected);
      if (!retained.length) {
        expect(fake.subscriberCount(), 'L2 no event listener').toBe(0);
        expect(vi.getTimerCount(), 'L2 no timer').toBe(0);
        expect(store.snapshot('s'), 'L2 released session has the absent snapshot').toBe(store.snapshot('absent'));
      }
    }
    retained.forEach(off => off());
  }
});

it('coalesces reads across a pending write and rejects a second write before rendering', async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const fake = installFakeApi({ session_labels_get: { labels: [] }, session_label_set: () => new Promise(resolve => { finish = resolve; }) });
  const store = createSessionLabels();
  const off = store.subscribe('s', () => {});
  try {
    const write = store.edit('session_label_set', 's', 'sample/repo#1', 'created');
    void store.edit('session_label_set', 's', 'sample/repo#2', 'created');
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'session_label_set'), 'D2 the store accepts one write').toHaveLength(1);
    const changed = () => fake.emit({ type: 'sessionrefs.changed', sessionId: 's' });
    changed();
    vi.advanceTimersByTime(250);
    changed();
    vi.advanceTimersByTime(200);
    finish({ labels: [] });
    await write;
    const reads = () => fake.invoke.mock.calls.filter(([id]) => id === 'session_labels_get').length;
    expect(reads(), 'a burst during the write gets a fresh read').toBe(2);
    vi.advanceTimersByTime(50);
    expect(reads(), 'L3 no second read inside the window').toBe(2);
  } finally { off(); }
});

it('keeps the settled read when a write started during the read fails', async () => {
  let read!: (value: unknown) => void;
  let write!: (value: unknown) => void;
  installFakeApi({ session_labels_get: () => new Promise(resolve => { read = resolve; }),
    session_label_set: () => new Promise(resolve => { write = resolve; }) });
  const store = createSessionLabels();
  const off = store.subscribe('s', () => {});
  try {
    const pending = store.edit('session_label_set', 's', 'sample/repo#1', 'created');
    const labels = [{ refKey: 'sample/repo#2' }];
    read({ labels });
    await Promise.resolve();
    write({ ok: false, error: { message: 'Capacity reached' } });
    await pending;
    expect(store.snapshot('s')).toEqual({ labels, writing: false, error: 'Capacity reached' });
  } finally { off(); }
});

it('isolates session refreshes and drops obsolete reads after an event, a newer read or release', async () => {
  vi.useFakeTimers();
  const calls: { id: string; resolve: (value: unknown) => void }[] = [];
  const fake = installFakeApi({ session_labels_get: ({ sessionId }: { sessionId: string }) =>
    new Promise(resolve => calls.push({ id: sessionId, resolve })) });
  const store = createSessionLabels();
  const release = store.subscribe('active', () => {});
  const releaseOther = store.subscribe('other', () => {});
  const releaseSame = store.subscribe('active', () => {});
  const changed = () => fake.emit({ type: 'sessionrefs.changed', sessionId: 'active' });
  const settle = async (index: number, refKey: string) => {
    calls[index]!.resolve({ labels: [{ refKey }] });
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    expect(calls.map(c => c.id)).toEqual(['active', 'other']);
    changed();
    await settle(0, 'old');
    expect(store.snapshot('active').labels).toEqual([]);
    vi.advanceTimersByTime(250);
    releaseSame();
    changed(); changed();
    vi.advanceTimersByTime(250);
    expect(calls.map(c => c.id)).toEqual(['active', 'other', 'active', 'active']);
    await settle(3, 'new');
    await settle(2, 'obsolete');
    expect(store.snapshot('active').labels).toEqual([{ refKey: 'new' }]);
    changed();
    release();
    expect(store.snapshot('active')).toBe(store.snapshot('missing'));
    vi.advanceTimersByTime(250);
    expect(calls).toHaveLength(4);
  } finally { releaseOther(); }
});
