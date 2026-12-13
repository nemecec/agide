import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { openStore } from '../../../core/store';
import { check, key, label, line, ordered, property, random, scratch, user } from './support';

const full = line(user(Array.from({ length: 200 }, (_, i) => key(i + 1)).join(' ')));
const task = label(300);
function permutations<T>(items: readonly T[]): T[][] {
  if (!items.length) return [[]];
  return items.flatMap((item, i) => permutations(items.filter((_, j) => i !== j)).map(rest => [item, ...rest]));
}
const orders = permutations(['fill', 'supply', 'remove', 'set', 'rebuild'] as const);
property('hand edits, supply, full scans and replacement in every order', async (seeds, signal) => {
  const path = join(scratch(), 'one.jsonl');
  const db = openStore(':memory:');
  const sql = new SqliteSessionRefsStore(db);
  try {
    for await (const seed of seeds) {
      const mem = new MemorySessionRefsStore();
      const stores = [mem, sql];
      let evidence = false;
      let exists = false;
      let suppressed = false;
      let confirmed = false;
      const order = orders[seed % orders.length]!;
      const repeat = !!random(seed)(2);
      for (const op of order) {
        if (op === 'fill' || op === 'rebuild') {
          writeFileSync(path + '.new', op === 'fill' ? full : '');
          renameSync(path + '.new', path);
          for (const store of stores) await scanTranscriptForRefs({ sessionId: 's', path, store, signal });
        } else if (op === 'supply') {
          for (const store of stores) store.upsert('s', [task], 'task-start');
          evidence = true;
        } else if (op === 'remove') {
          if (evidence || exists) suppressed = true;
          for (const store of stores) store.remove('s', task.refKey, task.relation);
        } else {
          for (const store of stores) store.set('s', task);
          confirmed = true;
          exists = true;
          suppressed = false;
        }
        check('both stores after ' + op, seed, ordered(sql.labelsOf('s')), ordered(mem.labelsOf('s')), () => order.join(','));
        for (const store of stores) {
          const row = store.labelsOf('s').find(r => r.refKey === task.refKey);
          if (confirmed || suppressed) check('saved edit', seed, [row?.suppressed, row?.addedBy], [suppressed, confirmed ? 'user' : 'scan'], () => order.join(','));
          check('task evidence', seed, store.evidenceOf('s')?.taskLabels?.length ?? 0, evidence ? 1 : 0, () => order.join(','));
          if (repeat && evidence) store.upsert('s', [task], 'task-start');
        }
      }
      sql.deleteSession('s');
      check('deletion removes standalone evidence', seed, sql.evidenceOf('s'), undefined, () => order.join(','));
    }
  } finally {
    db.close();
  }
});

it.each(['memory', 'sqlite'] as const)('a new transcript mention gets the last slot before a waiting task in %s', async kind => {
  const path = join(scratch(), 'task.jsonl');
  const db = openStore(':memory:');
  const store = kind === 'memory' ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
  const scan = () => scanTranscriptForRefs({ sessionId: 's', path, store });
  try {
    writeFileSync(path, full);
    await scan();
    store.upsert('s', [task], 'task-start');
    expect(store.find({ ref: task.refKey }), 'task waits while the original transcript fills the index').toEqual([]);

    writeFileSync(path + '.new', full.replace(key(200), key(201)));
    renameSync(path + '.new', path);
    await scan();
    expect.soft(store.find({ ref: key(201) }), 'the replacement mention takes the last slot').toEqual(['s']);
    expect(store.find({ ref: task.refKey }), 'the task waits after the replacement').toEqual([]);
  } finally {
    db.close();
  }
});

it.each(['memory', 'sqlite'] as const)('waiting task sources return in recorded insertion order in %s', async kind => {
  const path = join(scratch(), 'task.jsonl');
  const db = openStore(':memory:');
  const store = kind === 'memory' ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
  try {
    writeFileSync(path, full);
    await scanTranscriptForRefs({ sessionId: 's', path, store });
    for (const n of [302, 301, 303]) store.upsert('s', [{
      ...label(n),
      firstSeenAt: new Date(n * 1000).toISOString()
    }], 'task-start');
    store.remove('s', key(1), 'mentioned');
    expect(store.labelsOf('s').filter(r => [302, 301, 303].map(key).includes(r.refKey)).map(r => r.refKey)).toEqual([key(302)]);
    store.remove('s', key(2), 'mentioned');
    expect(store.find({ ref: key(301) })).toEqual(['s']);
    store.remove('s', key(302), 'mentioned');
    expect(store.find({ ref: key(303) })).toEqual(['s']);
    store.set('s', label(302));
    expect(store.find({ ref: key(302) })).toEqual(['s']);
    store.deleteSession('s');
    expect(store.evidenceOf('s')).toBeUndefined();
    expect(store.hasScanned('s')).toBe(false);
  } finally {
    db.close();
  }
});
