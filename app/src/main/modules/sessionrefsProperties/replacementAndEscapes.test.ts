import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LINE_CAP, MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { openStore } from '../../../core/store';
import { key, label, propertyCase, line, scratch, user } from './support';

async function nextReview(text: string, signal?: AbortSignal) {
  const path = join(scratch(), 'one.jsonl');
  const store = new MemorySessionRefsStore();
  const content = [{ type: 'text', text }, {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'a'.repeat(LINE_CAP) }
  }];
  writeFileSync(path, line(user(content)) + line(user('Review sample/repo#7')));
  await scanTranscriptForRefs({
    sessionId: 's',
    path,
    store,
    taskStart: true,
    ...(signal && { signal })
  });
  return store.labelsOf('s').map(r => [r.relation, r.inUserMessage]);
}
propertyCase('escaped prompt prefix', async (_seed, rand, signal) => {
  const prefix = ' '.repeat(rand(16)) + 'Files in ' + 'C:\\work\\src\\'.repeat(100);
  expect(await nextReview(prefix, signal)).toEqual([['mentioned', true], ['review', false]]);
}, [[1948207319, 'Escaped text before an image preserves the following review']]);

it('a complete escaped prefix in a text block with an image', async () => {
  expect(await nextReview('x'.repeat(510) + '\\' + 'z')).toEqual([['mentioned', true], ['review', false]]);
});

it.each(['\\', '"', '\n', '\u0001'])('preserves prompt state at each cutoff inside and beside %j', async character => {
  const width = JSON.stringify(character).length - 2;
  for (let offset = -1; offset <= width + 1; offset++) {
    const prefix = 'x'.repeat(512 - offset) + character + 'tail';
    expect(await nextReview(prefix), 'cutoff at escape offset ' + offset).toEqual([['mentioned', true], ['review', false]]);
  }
});

it.each(['memory', 'sqlite'] as const)('a waiting task stays out of lookup during an interrupted rebuild in %s', async kind => {
  const path = join(scratch(), 'multiple.jsonl');
  const bytes = ' '.repeat(LINE_CAP - 1) + '\n' + line(user(Array.from({ length: 200 }, (_, i) => key(i + 1)).join(' ')));
  const db = openStore(':memory:');
  const store = kind === 'memory' ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
  const scan = () => scanTranscriptForRefs({ sessionId: 's', path, store });
  try {
    writeFileSync(path, bytes);
    await scan();
    const task = label(300);
    store.upsert('s', [task], 'task-start');
    writeFileSync(path + '.new', bytes);
    renameSync(path + '.new', path);

    const stop = new AbortController();
    const interrupted = await scanTranscriptForRefs({
      sessionId: 's', path, store, signal: stop.signal,
      yield: async () => {
        expect.soft(store.find({ ref: task.refKey }), 'the waiting task is absent between slices').toEqual([]);
        stop.abort();
      },
    });
    expect(interrupted.status, 'the rebuild stops at the slice boundary').toBe('aborted');
    expect.soft(store.find({ ref: task.refKey }), 'the waiting task is absent after the abort').toEqual([]);
    await scan();
    expect(store.find({ ref: task.refKey })).toEqual([]);
    expect(store.labelsOf('s').map(row => row.refKey)).toEqual(Array.from({ length: 200 }, (_, i) => key(i + 1)));
  } finally {
    db.close();
  }
});

it('keeps the first appearance of a task source that the transcript already mentioned', async () => {
  const path = join(scratch(), 'task.jsonl');
  const bytes = line(user(key(1)));
  const store = new MemorySessionRefsStore();
  const scan = () => scanTranscriptForRefs({ sessionId: 's', path, store });
  writeFileSync(path, bytes);
  await scan();
  store.upsert('s', [{
    ...label(1),
    firstSeenAt: '2026-03-02T00:00:00.000Z'
  }], 'task-start');
  const before = store.labelsOf('s');
  writeFileSync(path + '.new', bytes);
  renameSync(path + '.new', path);
  await scan();
  expect(store.labelsOf('s')).toEqual(before);
});
