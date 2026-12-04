import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..', '..');
const ROOTS = [
  'core/summary',
  'renderer/panes/tree/SessionSummaryMark.tsx',
  'renderer/panes/tree/summaryRuns.ts',
  'renderer/panes/tree/summaryAge.ts',
  'renderer/panes/tree/summaryMenu.ts',
];

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

const sources = ROOTS.flatMap((root) => files(join(SRC, root))).filter((path) => /\.(ts|tsx)$/.test(path) && !/\.test\.ts$/.test(path));

describe('model text in the summary code', () => {
  it('never writes HTML or sets markup from a summary', () => {
    const offenders = sources.filter((path) => /dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write/.test(readFileSync(path, 'utf8')));
    expect(offenders, 'files that write markup').toEqual([]);
  });

  it('never makes a summary an inbox item or a notification', () => {
    const offenders = sources.filter((path) => /inbox\.post\(|inbox_post|\.notify\(|notifyNow|ItemCard/.test(readFileSync(path, 'utf8')));
    expect(offenders, 'files that post an item or notify').toEqual([]);
  });

  it('starts no process by itself: the one start of a run is the host-tools process', () => {
    const offenders = sources.filter((path) => /child_process|node-pty/.test(readFileSync(path, 'utf8')));
    expect(offenders, 'files that load a process module').toEqual([]);
  });
});
