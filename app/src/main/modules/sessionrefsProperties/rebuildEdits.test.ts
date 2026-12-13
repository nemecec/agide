import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { openStore } from '../../../core/store';
import { readAppendedFrom } from '../../../core/usage/readAppended';
import { key, label, line, propertyCase, random, scratch, user } from './support';

const selectedSeed = 4081368271;
type Edit = 'remove' | 'set suppression' | 'confirm' | 'upsert' | 'delete';

async function editAtBoundary(seed: number, kind: 'memory' | 'sqlite', edit: Edit, interrupt: boolean,
  sliceBytes: number, boundary: number, signal: AbortSignal) {
  const root = scratch();
  const file = join(root, 'selected.jsonl');
  const dbPath = kind === 'sqlite' && interrupt && seed === selectedSeed ? join(root, 'refs.db') : ':memory:';
  let db = openStore(dbPath);
  let store = kind === 'memory' ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
  const target = key(1 + random(seed)(99));
  const tail = line(user(target));
  const scan = () => scanTranscriptForRefs({ sessionId: 's', path: file, store, signal });
  try {
    writeFileSync(file, tail);
    await scan();
    const selected = store.labelsOf('s')[0]!;
    expect(selected.refKey).toBe(target);
    const prefix = tail.padEnd(sliceBytes - 1) + '\n' + (' '.repeat(sliceBytes - 1) + '\n').repeat(boundary - 1);
    writeFileSync(file + '.new', prefix + tail);
    renameSync(file + '.new', file);
    const stop = new AbortController();
    let edited = false;
    const run = await scanTranscriptForRefs({
      sessionId: 's', path: file, store, signal: AbortSignal.any([signal, stop.signal]),
      readSlice: (path, offset, max, ...rest) => readAppendedFrom(path, offset, Math.min(max, sliceBytes), ...rest),
      yield: async () => {
        if (edited || store.offsetOf('s')?.offset !== prefix.length) return;
        expect(store.find({ ref: target })).toEqual(['s']);
        edited = true;
        if (edit === 'delete') {
          store.remove('s', target, selected.relation);
          store.deleteSession('s');
          return;
        }
        const result = edit === 'remove' ? store.remove('s', target, selected.relation)
          : edit === 'upsert' ? store.upsert('s', [{ ...selected, suppressed: true }])
          : store.set('s', { ...selected, suppressed: edit === 'set suppression' });
        expect(result).toEqual({ status: 'ok' });
        expect(store.labelsOf('s').find(row => row.refKey === target)?.suppressed,
          'the successful edit is visible before another slice').toBe(edit !== 'confirm');
        store.set('s', label(911));
        if (interrupt) stop.abort();
      },
    });
    expect(edited).toBe(true);
    if (edit === 'delete') {
      expect(run.status).toBe('superseded');
      expect(store.labelsOf('s')).toEqual([]);
      expect(store.offsetOf('s')).toBeUndefined();
      expect(store.evidenceOf('s')).toBeUndefined();
      return;
    }
    expect(run.status).toBe(interrupt ? 'aborted' : 'ok');
    if (dbPath !== ':memory:') {
      db.close();
      db = openStore(dbPath);
      store = new SqliteSessionRefsStore(db);
    }
    appendFileSync(file, line(user(key(912))));
    await scan();
    expect(store.find({ ref: key(912) })).toEqual(['s']);
    expect(store.find({ ref: target })).toEqual(edit === 'confirm' ? ['s'] : []);
    writeFileSync(file + '.new', tail);
    renameSync(file + '.new', file);
    await scan();
    expect(store.labelsOf('s').find(row => row.refKey === key(911))?.addedBy).toBe('user');
    expect(store.labelsOf('s').find(row => row.refKey === target)?.suppressed).toBe(edit !== 'confirm');
    store.set('s', selected);
    expect(store.find({ ref: target })).toEqual(['s']);
  } finally { db.close(); }
}

for (const kind of ['memory', 'sqlite'] as const) {
  for (const edit of ['remove', 'set suppression'] as const) {
    for (const interrupt of [false, true]) {
      it(`${edit} in ${kind} after the first MiB with interrupt ${interrupt} (seed ${selectedSeed})`,
        { timeout: 60_000 }, ({ signal }) => editAtBoundary(selectedSeed, kind, edit, interrupt, 1024 * 1024, 1, signal));
    }
  }
}

propertyCase('retains user edits between slices of a replacement', async (seed, rand, signal) => {
  const edit = (['remove', 'set suppression', 'confirm', 'upsert', 'delete'] as const)[rand(5)]!;
  const interrupt = !!rand(2);
  const sliceBytes = 128 + rand(64);
  const boundary = 1 + rand(5);
  for (const kind of ['memory', 'sqlite'] as const) {
    await editAtBoundary(seed, kind, edit, interrupt, sliceBytes, boundary, signal);
  }
});
