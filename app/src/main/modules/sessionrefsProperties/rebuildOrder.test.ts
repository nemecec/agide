import { deepStrictEqual } from 'node:assert/strict';
import { readAppendedFrom } from '../../../core/usage/readAppended';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { openStore } from '../../../core/store';
import { key, label, line, property, random, scratch, user } from './support';

property('finishes interrupted rebuilds in transcript order after an append', async (seeds, signal) => {
  const path = join(scratch(), 'order.jsonl');
  const db = openStore(':memory:');
  const sql = new SqliteSessionRefsStore(db);
  try {
    for await (const seed of seeds) {
      const rand = random(seed);
      const fill = seed % 401;
      const hidden = Math.max(fill - 200, 0);
      const keys = Array.from({ length: fill - hidden }, (_, i) => key(i + 1));
      const original = line(user(keys.join(' ')));
      const memory = new MemorySessionRefsStore();
      const stores = [memory, sql];
      const compare = () => {
        deepStrictEqual(sql.labelsOf('s'), memory.labelsOf('s'), 'labels at seed ' + seed);
        deepStrictEqual(sql.offsetOf('s'), memory.offsetOf('s'), 'checkpoint at seed ' + seed);
      };
      const scan = async () => {
        for (const store of stores) await scanTranscriptForRefs({ sessionId: 's', store, path, signal });
        compare();
      };
      for (const store of stores) store.upsert('s', Array.from({ length: hidden }, (_, i) => ({ ...label(600 + i), suppressed: true })));
      compare();
      writeFileSync(path, original);
      await scan();
      if (keys.length > 1) {
        for (const store of stores) store.remove('s', keys[0]!, 'mentioned');
        compare();
        for (const store of stores) store.set('s', label(2));
        compare();
      }
      const protectedRows = memory.labelsOf('s').filter(row => row.suppressed || row.addedBy === 'user');
      if (rand(2)) keys.reverse();
      const cut = rand(keys.length + 1);
      const prefix = line(user(keys.slice(0, cut).join(' ')));
      const suffix = line(user(keys.slice(cut).join(' ')));
      writeFileSync(path + '.new', prefix + suffix);
      renameSync(path + '.new', path);
      for (const store of stores) {
        const stop = new AbortController();
        const result = await scanTranscriptForRefs({
          sessionId: 's', store, path, signal: AbortSignal.any([signal, stop.signal]),
          readSlice: (file, offset, max, ...rest) => readAppendedFrom(file, offset, Math.min(max, prefix.length), ...rest),
          yield: async () => stop.abort(),
        });
        expect(result.status).toBe('aborted');
        expect(store.offsetOf('s')?.offset).toBe(prefix.length);
      }
      compare();
      const append = line(user(key(501)));
      appendFileSync(path, append);
      await scan();
      const reserved = new Set(protectedRows.map(row => row.refKey));
      const free = Math.min(200 - protectedRows.filter(row => !row.suppressed).length, 400 - protectedRows.length);
      const admitted = [...keys, key(501)].filter(ref => !reserved.has(ref)).slice(0, free);
      deepStrictEqual(memory.labelsOf('s').map(row => row.refKey), [...reserved, ...admitted], 'admissions at seed ' + seed);
      expect(memory.offsetOf('s')?.offset).toBe(prefix.length + suffix.length + append.length);
      sql.deleteSession('s');
    }
  } finally { db.close(); }
}, [], 401);

it('admits a new reference into an unused slot when the replacement changes a mention', async () => {
  const path = join(scratch(), 'order.jsonl');
  const db = openStore(':memory:');
  try {
    for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
      const keys = Array.from({ length: 201 }, (_, n) => key(n + 1));
      const scan = () => scanTranscriptForRefs({ sessionId: 's', store, path });
      writeFileSync(path, line(user(keys.join(' '))));
      await scan();
      store.remove('s', key(12), 'mentioned');
      keys[200] = key(250);
      writeFileSync(path + '.new', line(user(keys.join(' '))));
      renameSync(path + '.new', path);
      await scan();
      expect(store.find({ ref: key(250) })).toEqual(['s']);
    }
  } finally { db.close(); }
});

it('retains user-message evidence added between rebuild slices', async () => {
  const path = join(scratch(), 'order.jsonl');
  const db = openStore(':memory:');
  const first = line({ type: 'assistant', message: { content: 'sample/repo#1' } });
  const bytes = first + ' '.repeat(1024 * 1024 - first.length - 1) + '\n' + line(user(key(2)));
  try {
    for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
      const scan = () => scanTranscriptForRefs({ sessionId: 's', store, path });
      writeFileSync(path, bytes);
      await scan();
      writeFileSync(path + '.new', bytes);
      renameSync(path + '.new', path);
      const stop = new AbortController();
      await scanTranscriptForRefs({ sessionId: 's', store, path, signal: stop.signal, yield: async () => stop.abort() });
      const row = store.labelsOf('s')[0]!;
      store.set('s', { ...row, inUserMessage: true });
      await scan();
      expect(store.labelsOf('s')[0]).toMatchObject({ addedBy: 'user', inUserMessage: true });
    }
  } finally { db.close(); }
});

it('recomputes admissions from the replacement after a suppression frees a slot', async () => {
  const path = join(scratch(), 'order.jsonl');
  const db = openStore(':memory:');
  const bytes = line(user(Array.from({ length: 201 }, (_, n) => key(n + 1)).join(' ')));
  try {
    for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
      const scan = () => scanTranscriptForRefs({ sessionId: 's', store, path });
      writeFileSync(path, bytes);
      await scan();
      store.remove('s', key(1), 'mentioned');
      writeFileSync(path + '.new', bytes);
      renameSync(path + '.new', path);
      await scan();
      appendFileSync(path, line(user(key(300))));
      await scan();
      expect.soft(store.find({ ref: key(201) })).toEqual(['s']);
      expect.soft(store.find({ ref: key(300) })).toEqual([]);
      expect(store.find({ ref: key(1) })).toEqual([]);
    }
  } finally { db.close(); }
});

it.each([false, true])('completes an append after a rebuild abort with a second replacement of %s', async replaceAgain => {
  const root = scratch();
  const path = join(root, 'session.jsonl');
  const dbPath = join(root, 'refs.db');
  let db = openStore(dbPath);
  const initial = line(user(Array.from({ length: 201 }, (_, n) => key(n + 1)).join(' ')));
  const first = line(user(key(10)));
  const prefix = first + ' '.repeat(1024 * 1024 - first.length - 1) + '\n';
  const suffix = line(user(key(20)));
  const append = line(user(key(300)));
  try {
    for (const kind of ['memory', 'sqlite']) {
      let store = kind === 'sqlite' ? new SqliteSessionRefsStore(db) : new MemorySessionRefsStore();
      const scan = () => scanTranscriptForRefs({ sessionId: 's', store, path });
      writeFileSync(path, initial);
      await scan();
      store.upsert('s', [label(500)], 'task-start');
      const replace = (bytes: string) => {
        writeFileSync(path + '.new', bytes);
        renameSync(path + '.new', path);
      };
      replace(prefix + suffix);
      const stop = new AbortController();
      expect((await scanTranscriptForRefs({ sessionId: 's', store, path, signal: stop.signal,
        yield: async () => stop.abort() })).status).toBe('aborted');
      const checkpoint = store.offsetOf('s')!;
      expect(checkpoint.offset).toBe(prefix.length);
      expect(Buffer.byteLength(JSON.stringify(checkpoint.evidence))).toBeLessThan(1024);
      expect(store.labelsOf('s').map(row => row.refKey)).toEqual([key(10)]);
      if (kind === 'sqlite') {
        db.close();
        db = openStore(dbPath);
        store = new SqliteSessionRefsStore(db);
      }
      if (replaceAgain) replace(suffix);
      appendFileSync(path, append);
      await scan();
      const expected = [...(replaceAgain ? [] : [key(10)]), key(20), key(300), key(500)];
      expect(store.labelsOf('s').map(row => row.refKey)).toEqual(expected);
      expect(store.offsetOf('s')?.offset).toBe((replaceAgain ? 0 : prefix.length) + suffix.length + append.length);
    }
  } finally { db.close(); }
});
