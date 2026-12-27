import { expect, it, vi } from 'vitest';
vi.mock('node:child_process', () => ({ execFileSync: vi.fn(() => { throw new Error('process forbidden'); }), execFile: vi.fn(() => { throw new Error('process forbidden'); }) }));
// A copy that a worker thread makes ends at a time that no seed fixes.
vi.mock('node:fs/promises', async (original) => {
  const { copyFileSync } = await import('node:fs');
  return { ...(await original<object>()), copyFile: async (from: string, to: string) => copyFileSync(from, to) };
});
import { randomOrder } from './randomOrders';

it.each([
  ['a resume before the first output of a paused process', [490]],
  ['a process that is silent past the start timeout, then a quit or a crash', [895, 1046]],
  ['a first output after the manager has closed', [60868]],
  ['a first output and a cut result in one chunk during a quit', [225, 60789]],
] as const)('gives each text once and leaves no cut turn: %s', async (_order, seeds) => {
  for (const seed of seeds) {
    const { faults, trace } = await randomOrder(seed, 'texts');
    expect(faults, `seed ${seed}\n${trace.join('\n')}`).toEqual([]);
  }
});

it('keeps the changes of readonly agents and frees their slots', async () => {
  for (const seed of [30063, 30216]) {
    const { faults, trace } = await randomOrder(seed, 'work');
    expect(faults, `seed ${seed}\n${trace.join('\n')}`).toEqual([]);
  }
});
