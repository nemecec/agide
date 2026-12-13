import { deepStrictEqual } from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Label } from '../../../core/import/types';
import { MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { openStore } from '../../../core/store';
import { key, label, line, link, property, random, scratch, use, user } from './support';

property('preserves mixed labels at every fill after each store operation', async seeds => {
  const db = openStore(':memory:');
  const sql = new SqliteSessionRefsStore(db);
  try {
    for await (const seed of seeds) {
      const fill = seed % 401;
      const rand = random(seed);
      const hidden = Math.max(fill - 200, Math.floor(fill / 5));
      const rows = Array.from({ length: fill }, (_, i): Label => {
        const mode = (seed + i) % 12;
        const pr = mode % 2 === 0 || mode % 4 === 3;
        return { ...label(i + 1), ...(pr && { refKind: 'pr', refKey: 'sample/repo#' + (i + 1) }),
          addedBy: (['scan', 'agent', 'user', 'pr_link'] as const)[mode % 4]!,
          relation: mode % 3 === 0 && pr ? 'review' : mode % 3 === 1 ? 'created' : 'mentioned',
          suppressed: i < hidden, inUserMessage: !!rand(2) };
      });
      const memory = new MemorySessionRefsStore();
      for (const store of [memory, sql]) store.upsert('s', rows);
      const compare = () => deepStrictEqual(sql.labelsOf('s'), memory.labelsOf('s'), 'store agreement at seed ' + seed);
      deepStrictEqual(memory.labelsOf('s'), rows, 'initial fill at seed ' + seed);
      compare();
      for (let n = 501; n <= 506; n++) {
        const prior = memory.labelsOf('s');
        const weak = n % 3 === 0;
        const incoming: Label = { ...label(n), addedBy: weak ? 'scan' : 'agent' };
        const active = prior.filter(row => !row.suppressed);
        const victim = active.findLast(row => row.addedBy === 'scan' && row.relation !== 'created');
        const full = prior.length === 400;
        const crowded = active.length >= 200 || full;
        const accepted = !crowded || (!weak && (!!victim || !full));
        const expected = accepted ? [...prior.filter(row => !crowded || row !== victim), incoming] : prior;
        deepStrictEqual(memory.upsert('s', [incoming]), sql.upsert('s', [incoming]));
        deepStrictEqual(memory.labelsOf('s'), expected, 'capacity victim at seed ' + seed);
        compare();
        const target = rows.length ? rows[rand(rows.length)]! : incoming;
        deepStrictEqual(memory.remove('s', target.refKey, target.relation), sql.remove('s', target.refKey, target.relation));
        compare();
        deepStrictEqual(memory.set('s', target), sql.set('s', target));
        compare();
      }
      sql.deleteSession('s');
    }
  } finally { db.close(); }
}, [], 401);

property('preserves mixed label sources across replacement at every fill', async (seeds, signal) => {
  const path = join(scratch(), 'order.jsonl');
  const db = openStore(':memory:');
  const sql = new SqliteSessionRefsStore(db);
  try {
    for await (const seed of seeds) {
      const fill = seed % 401;
      const hidden = Math.max(fill - 200, random(seed)(Math.floor(fill / 3) + 1));
      const supplied: Label[] = Array.from({ length: hidden }, (_, i) => ({ ...label(i + 1000), suppressed: true }));
      const active = fill - hidden;
      const records = [line(use('create', 'Bash', { command: 'gh pr create' }))];
      for (let i = 1; i < active; i++) {
        const n = 10 + i;
        switch ((i + seed) % 5) {
          case 0: records.push(line(link(n))); break;
          case 1: records.push(line(user('sample/repo#' + n))); break;
          case 2: supplied.push({ ...label(n), addedBy: 'agent' }); break;
          case 3: supplied.push({ ...label(n), addedBy: 'user' }); break;
          default: records.push(line(user(key(n))));
        }
      }
      const bytes = records.join('');
      const memory = new MemorySessionRefsStore();
      const stores = [memory, sql];
      const compare = () => deepStrictEqual(sql.labelsOf('s'), memory.labelsOf('s'), 'store agreement at seed ' + seed);
      for (const store of stores) store.upsert('s', supplied);
      compare();
      if (active) {
        for (const store of stores) store.upsert('s', [{ ...label(501), refKey: 'sample/repo#501', refKind: 'pr', relation: 'review' }], 'task-start');
        compare();
      }
      const scan = async () => {
        for (const store of stores) await scanTranscriptForRefs({ sessionId: 's', store, path, signal });
        compare();
      };
      writeFileSync(path, bytes);
      await scan();
      const indexed = memory.labelsOf('s');
      deepStrictEqual(indexed.length, fill, 'initial fill at seed ' + seed);
      const protectedRows = indexed.filter(row => row.suppressed || row.addedBy !== 'scan' || row.relation === 'review');
      writeFileSync(path + '.new', '');
      renameSync(path + '.new', path);
      await scan();
      deepStrictEqual(memory.labelsOf('s'), protectedRows, 'protected rows after replacement at seed ' + seed);
      for (const store of stores) store.set('s', label(900));
      compare();
      sql.deleteSession('s');
    }
  } finally { db.close(); }
}, [], 401);
