import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { disposeAll } from '../disposeAll';

// Exercise the disposal callback without loading the process-backed module graph.
const source = readFileSync(new URL('./review.ts', import.meta.url), 'utf8');
const body = source.split('    dispose: async () => {')[1]!.split('\n    },')[0]!;
const disposal = new Function('releases', 'manager', 'capturing', 'stopMidnight', 'connectedBases', 'reviewer', 'cleanups', 'storing', `return async () => {${body}\n}`);

it('observes shutdown rejection while capture is held and reports it after capture settles', async () => {
  const failure = new Error('shutdown failed');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let shutdownCalls = 0;
  const order: string[] = [];
  const releases = { close: () => { order.push('release closed'); } };
  const shutdown = () => { shutdownCalls++; order.push('manager'); return Promise.reject(failure); };
  const bases = { shutdown: async () => { order.push('base jobs'); } };
  const reviewer = { dispose: async () => { order.push('reviewers'); } };
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  let settled = false;
  const close = disposal(releases, { shutdown }, new Map([['capture', held]]), undefined, bases, reviewer, [() => { order.push('subscriptions'); }], Promise.resolve()) as () => Promise<void>;
  const result = close().then(() => { settled = true; return undefined; }, (error: unknown) => { settled = true; return error; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(shutdownCalls, 'shutdown starts before capture finishes').toBe(1);
    expect(settled, 'capture holds disposal even after shutdown rejects').toBe(false);
    expect(unhandled, 'shutdown rejection is observed immediately').not.toHaveBeenCalled();
    expect(order, 'the base jobs end while the capture is held').toEqual(['release closed', 'manager', 'base jobs']);
  } finally {
    release();
    expect(await result, 'disposal reports the original shutdown failure').toBe(failure);
    expect(order, 'the base jobs and the reviewers end after a failed shutdown too').toEqual(['release closed', 'manager', 'base jobs', 'reviewers', 'subscriptions']);
    process.off('unhandledRejection', unhandled);
  }
});

it.each(['merge', 'capture'] as const)('ends the base jobs and lets the next module close when a %s never ends', async (kind) => {
  const never = new Promise<void>(() => undefined);
  const order: string[] = [];
  const manager = { shutdown: () => { order.push('manager'); return kind === 'merge' ? never : Promise.resolve(); } };
  const bases = { shutdown: async () => { order.push('base jobs'); } };
  const dispose = disposal({ close: () => undefined }, manager, new Map(kind === 'capture' ? [['capture', never]] : []), undefined, bases, { dispose: async () => undefined }, [], Promise.resolve()) as () => Promise<void>;
  const closing = disposeAll([{ name: 'swarm', dispose: () => { order.push('swarm'); } }, { name: 'review', timeoutMs: 20, dispose }]);
  await expect(closing, 'the limit of the review handle is reported').rejects.toMatchObject({ errors: [expect.objectContaining({ message: 'disposal deadline reached: review' })] });
  expect(order, 'no check process is left to the wait').toEqual(['manager', 'base jobs', 'swarm']);
});

it('ends the reviews after the changeset that a resumed capture stores', async () => {
  let stored!: () => void;
  const storing = new Promise<void>((resolve) => { stored = resolve; });
  const order: string[] = [];
  const manager = { shutdown: async () => { order.push('manager'); } };
  const bases = { shutdown: async () => { order.push('base jobs'); } };
  const dispose = disposal({ close: () => undefined }, manager, new Map(), undefined, bases, { dispose: async () => { order.push('reviewers'); } }, [], storing.then(() => { order.push('stored'); })) as () => Promise<void>;
  const closing = dispose();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(order, 'nothing ends while the store is held').toEqual([]);
  stored();
  await closing;
  expect(order, 'the reviews end after the store').toEqual(['stored', 'manager', 'base jobs', 'reviewers']);
});
