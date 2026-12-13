import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REFS_PER_SESSION, type Label, type SessionRefOffset, type SessionRefsStore } from '../../../core/import/types';
import { openStore } from '../../../core/store';
import { MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs } from '../../../core/sessionrefs';
import { check, key, label, line, link, random, scratch, property, stamp, use, user } from './support';

property('retains hand edits and removals through saturation, rescans and rebuilds', async (seeds, signal) => {
  const root = scratch();
  const path = join(root, 'session.jsonl');
  const db = openStore(':memory:');
  const cap = REFS_PER_SESSION;
  try {
    for await (const seed of seeds) {
      for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
        const rand = random(seed);
        const id = 'main';
        store.deleteSession(id);
        const edits = new Map<string, boolean>();
        const events: string[] = [];
        const steps = () => store.constructor.name + ' ' + events.join(', ');
        const scan = () => scanTranscriptForRefs({ sessionId: id, store, path, firstSeenAt: stamp, signal, yield: async () => {} });
        const base = line(user(key(1) + ' ' + key(2)));
        writeFileSync(path, base);
        await scan();
        for (let i = 0; i < 13; i++) {
          const n = 1 + rand(7);
          const op = rand(8);
          events.push(['set', 'remove', 'append', 'replace', 'truncate', 'fill', 'delete other', 'suppress'][op] + '(' + n + ')');
          if (op === 0) {
            const before = store.labelsOf(id);
            const outcome = store.set(id, label(n));
            if (outcome.status === 'ok') edits.set(key(n), false);
            else check('capacity requires a full store without an eligible scan row', seed,
              before.length === 2 * cap && !before.some(r => !r.suppressed && r.addedBy === 'scan' && r.relation !== 'created'), true, steps);
          } else if (op === 1 || op === 7) {
            if (op === 7) store.upsert(id, [label(n)]);
            if (store.labelsOf(id).some(r => r.refKey === key(n))) edits.set(key(n), true);
            store.remove(id, key(n), 'mentioned');
          } else if (op === 2) {
            appendFileSync(path, line(user(key(n))));
            await scan();
          } else if (op === 3 || op === 4) {
            const bytes = line(user(key(n)));
            if (op === 3) { writeFileSync(path + '.new', bytes); renameSync(path + '.new', path); }
            else writeFileSync(path, bytes);
            await scan();
          } else if (op === 5 && (seed % 11 === 0 || seed % 23 === 0)) {
            const strong = seed % 23 === 0;
            const size = strong ? 2 * cap + 1 : cap + 1;
            const rows = Array.from({ length: size }, (_, j): Label => ({
              ...label(50 + j), addedBy: strong ? 'agent' : 'scan',
            }));
            store.upsert(id, rows);
          } else if (op === 6) {
            store.upsert('sibling', [label(n)]);
            store.deleteSession('sibling');
          }
          const rows = store.labelsOf(id);
          for (const [ref, removed] of edits) {
            const r = rows.find(row => row.refKey === ref && row.relation === 'mentioned');
            check('hand edits and suppression survive in ' + store.constructor.name, seed,
              r && (removed ? r.suppressed : !r.suppressed && r.addedBy === 'user'), true, steps);
          }
          check('active scan cap', seed, rows.filter(r => r.addedBy === 'scan' && !r.suppressed).length <= cap, true, steps);
          check('total ceiling', seed, rows.length <= 2 * cap, true, steps);
        }
      }
    }
  } finally { db.close(); }
});

property('compares return values and observable state after each store operation', async (seeds) => {
  const db = openStore(':memory:');
  const sql = new SqliteSessionRefsStore(db);
  try {
    for await (const seed of seeds) {
      const mem = new MemorySessionRefsStore();
      const rand = random(seed);
      const ids = ['a', 'b', 'c'];
      ids.forEach(id => sql.deleteSession(id));
      const events: string[] = [];
      for (let j = 0; j < 20; j++) {
        const id = ids[rand(ids.length)]!;
        const n = 1 + rand(4);
        const row: Label = { ...label(n), refKind: 'pr', refKey: 'sample/repo#' + n,
          relation: (['mentioned', 'review', 'created'] as const)[rand(3)]!,
          addedBy: (['user', 'agent', 'scan', 'pr_link'] as const)[rand(4)]!, inUserMessage: !!rand(2) };
        const op = rand(10);
        const checkpoint: SessionRefOffset = { offset: rand(100), path: '/synthetic/' + id, mtimeMs: j };
        if (rand(2)) Object.assign(checkpoint, { identity: 'disk:' + n, fingerprint: String(n), evidence: {
          sawPrompt: !!rand(2), sawPrCreate: false, links: [[row.refKey, stamp]], independentMentions: [], jiraTools: [['call', true]] } });
        const prior = mem.labelsOf(id)[0];
        const query = rand(2) ? { ref: row.refKey.toUpperCase(), relation: row.relation } : {};
        function apply(store: SessionRefsStore) {
          switch (op) {
            case 0: return store.upsert(id, [row]);
            case 1: return store.set(id, row);
            case 2: return store.remove(id, row.refKey, row.relation);
            case 3: return store.commitScan(id, { removed: prior ? [prior] : [], updated: [row] }, checkpoint);
            case 4: return store.setOffset(id, checkpoint);
            case 5: return store.deleteSession(id);
            case 6: return store.find(query);
            case 7: return store.labelsOf(id);
            case 8: return store.offsetOf(id);
            default: return store.hasScanned(id);
          }
        }
        events.push([op, id, n, row.relation].join('/'));
        const steps = () => events.join(' ');
        check('store operations return the same result', seed, apply(sql), apply(mem), steps);
        for (const name of ids) {
          check('stores list the same labels', seed, sql.labelsOf(name), mem.labelsOf(name), steps);
          check('stores retain the same checkpoint', seed, sql.offsetOf(name), mem.offsetOf(name), steps);
          check('stores agree on scan completion', seed, sql.hasScanned(name), mem.hasScanned(name), steps);
        }
        check('stores find the same sessions', seed, sql.find(query), mem.find(query), steps);
      }
    }
  } finally { db.close(); }
});

property('compares capacity with the actual victim available for each strong addition', async (seeds, signal) => {
  const file = join(scratch(), 'session');
  const cap = REFS_PER_SESSION;
  const db = openStore(':memory:');
  try {
    for await (const seed of seeds) {
      const rand = random(seed);
      const size = 2 * cap - rand(3);
      const addVictim = !!rand(2);
      const scan = !!rand(2);
      const strong = Array.from({ length: size }, (_, i): Label => ({
        ...label(i + 10), addedBy: 'agent', suppressed: addVictim && i < cap + 1,
      }));
      for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
        store.deleteSession('s'); store.upsert('s', strong);
        if (addVictim && store.labelsOf('s').length < 2 * cap) store.upsert('s', [label(1)]);
        const before = store.labelsOf('s');
        const room = before.length < 2 * cap || before.some(r => !r.suppressed && r.addedBy === 'scan' && r.relation !== 'created');
        const witness = () => 'protected rows ' + size + ', candidate victim ' + addVictim + ', scan ' + scan;
        writeFileSync(file, line(use('pr', 'Bash', { command: 'gh pr create' })) + line(link(9)));
        const write = scan ? await scanTranscriptForRefs({ sessionId: 's', path: file, store, firstSeenAt: stamp, signal, yield: async () => {} }) : store.set('s', label(2));
        check('status for strong write', seed, write.status, room ? 'ok' : 'capacity', witness);
        check('row present after strong write', seed,
          store.labelsOf('s').some(r => r.refKey === (scan ? 'sample/repo#9' : key(2))), room, witness);
      }
    }
  } finally { db.close(); }
});

property('keeps a confirmed label and rechecks its user-message evidence after a restore', async (seeds, signal) => {
  const file = join(scratch(), 'session');
  const db = openStore(':memory:');
  try {
    for await (const seed of seeds) {
      const rand = random(seed);
      const ref = 'sample/repo#' + (1 + rand(100));
      const old = { type: 'assistant', message: { content: ref }, timestamp: stamp };
      const prefix = seed % 2 ? '' : line(old);
      const newer = prefix + line(user(ref));
      for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
        store.deleteSession('s');
        const scan = () => scanTranscriptForRefs({ sessionId: 's', path: file, store, firstSeenAt: stamp, signal, yield: async () => {} });
        writeFileSync(file, newer); await scan();
        store.set('s', { ...label(1), refKind: 'pr', refKey: ref });
        writeFileSync(file, prefix); await scan();
        const actual = store.labelsOf('s').map(r => [r.addedBy, r.suppressed, r.inUserMessage]);
        check('confirmed row authorship ' + store.constructor.name, seed, actual, [['user', false, false]],
          () => 'scan user mention of ' + ref + ', confirm label, restore ' + (prefix ? 'assistant-only prefix' : 'empty file'));
      }
    }
  } finally { db.close(); }
}, [[1, 'Clears authorship after a confirmed mention is truncated']]);
