import { beforeEach, describe, expect, it } from 'vitest';
import { captureFixture, changesetRecord, policySnapshot, type FixtureFile } from '../fakes/fixtures';
import type { ThreadRecord } from '../schemas';
import { InMemoryChangesetStore } from '../store/InMemoryChangesetStore';
import { lineThread } from './threadFixtures';
import { ThreadDesk } from './ThreadDesk';

/** The rules of `ThreadDesk` that the manager contract cannot reach: a thread of the earlier schema, which only a store holds. */

const policy = policySnapshot();
const LEGACY = { version: 1, legacy: true, commentId: 'cmt_1' } as const;

describe('ThreadDesk and threads of the earlier schema', () => {
  let store: InMemoryChangesetStore;
  let desk: ThreadDesk;
  let minute = 0;

  const insert = (seed: string, seq: number, files: readonly FixtureFile[]) => {
    const rows = changesetRecord(captureFixture({ seed, policyHash: policy.hash, files }), seq, `2026-11-21T10:0${String(seq)}:00.000Z`);
    store.insert(rows.changeset, rows.files, rows.hunks);
    return rows.changeset;
  };
  const legacyThread = (changeset: ReturnType<typeof insert>, startLine: number, patch: Partial<ThreadRecord> = {}): ThreadRecord =>
    lineThread(changeset, {
      snapshot: LEGACY,
      anchor: { level: 'line', filePath: 'src/a.ts', fileIdx: 0, side: 'new', startLine, endLine: startLine, hunkHash: null },
      ...patch,
    });

  beforeEach(() => {
    store = new InMemoryChangesetStore();
    store.putPolicy(policy);
    minute = 0;
    desk = new ThreadDesk({ store, clock: () => `2026-11-21T11:${String(minute++).padStart(2, '0')}:00.000Z`, emit: () => undefined });
  });

  it('fills the context of a current legacy thread from the stored hunk at the first read and stores it', () => {
    const changeset = insert('fill', 1, [{ path: 'src/a.ts', hunks: [' keep\n+new'] }]);
    store.putThread(legacyThread(changeset, 2));
    const [read] = desk.threadsOf(changeset);
    expect(read?.snapshot, 'the context of the hunk replaces the marker').toMatchObject({ version: 1, path: 'src/a.ts', side: 'new', startLine: 2 });
    expect('legacy' in (store.thread('th_000000000001')?.snapshot ?? {}), 'the filled snapshot is stored').toBe(false);
  });

  it('keeps the legacy snapshot of a thread carried as outdated and does not take context from the hunks of another file of the next changeset', async () => {
    const first = insert('outdated-a', 1, [{ path: 'src/a.ts', hunks: [' keep\n+new'] }]);
    const lines = Array.from({ length: 12 }, (_, index) => `+other ${String(index + 1)}`).join('\n');
    const next = insert('outdated-b', 2, [{ path: 'src/other.ts', hunks: [lines] }]);
    store.putThread(legacyThread(first, 9));
    await desk.carry(first, next);
    const [carried] = desk.threadsOf(next);
    expect([carried?.anchoredIn, carried?.anchorState], 'carried to the next changeset as outdated').toEqual([next.id, 'outdated']);
    expect(carried?.snapshot, 'its legacy snapshot stays: file 0 of the next changeset is another file').toEqual(LEGACY);
    expect(store.thread('th_000000000001')?.snapshot, 'nothing was stored from the other file').toEqual(LEGACY);
  });
});
