import { expect, it } from 'vitest';
import { ScanTurns } from './tailerTurns';

function clock() {
  const pending: (() => void)[] = [];
  return {
    next: () => new Promise<void>((resolve) => pending.push(resolve)),
    advance: async () => {
      expect(pending.length, 'a turn is scheduled').toBeGreaterThan(0);
      pending.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    },
    pending,
  };
}

it('grants queued scans in arrival order, including a scan that joins after a turn', async () => {
  const timer = clock();
  const turns = new ScanTurns(timer.next);
  const resumed: string[] = [];
  expect(turns.take(), 'the first scan starts immediately').toBeUndefined();
  void Promise.resolve(turns.take()).then(() => resumed.push('second'));
  void Promise.resolve(turns.take()).then(() => resumed.push('third'));
  await Promise.resolve();
  expect(resumed).toEqual([]);
  await timer.advance();
  expect(resumed).toEqual(['second']);
  void Promise.resolve(turns.take()).then(() => resumed.push('fourth'));
  await timer.advance();
  expect(resumed).toEqual(['second', 'third']);
  await timer.advance();
  expect(resumed).toEqual(['second', 'third', 'fourth']);
  await timer.advance();
  expect(timer.pending).toEqual([]);
  turns.close();
});

it('releases all queued scans at close and schedules no further turns', async () => {
  const timer = clock();
  const turns = new ScanTurns(timer.next);
  const resumed: string[] = [];
  turns.take();
  void Promise.resolve(turns.take()).then(() => resumed.push('second'));
  void Promise.resolve(turns.take()).then(() => resumed.push('third'));
  turns.close();
  turns.close();
  await Promise.resolve();
  expect(resumed).toEqual(['second', 'third']);
  expect(turns.take(), 'closed turns never hold a caller').toBeUndefined();
  await timer.advance();
  expect(timer.pending).toEqual([]);
  expect(resumed).toEqual(['second', 'third']);
});
