import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { endLines, holdEndLines, MESSAGE_LINES, offerLines, yieldLines } from '../../../core/coord/types';
import { askNoticeLine } from '../../../core/inbox/askTypes';
import { AGENT_TEXT_PREFIX } from '../../../core/session/agentText';
import { openStore } from '../../../core/store';
import { LINE_CAP, MemorySessionRefsStore, SqliteSessionRefsStore, scanTranscriptForRefs, scanTranscriptLines, type SessionRefsStore } from '../../../core/sessionrefs';
import { scanSlice } from '../../../core/sessionrefs/scanTranscriptLines';
import { check, key, label, line, link, ordered, random, result, scratch, property, stamp, use, user } from './support';

function sample(seed: number) {
  const rand = random(seed);
  const records = [];
  const actions: string[] = [];
  for (let i = 0, end = 7 + rand(16); i < end; i++) {
    const n = 1 + rand(3);
    const pr = 'sample/repo#' + n;
    const id = 'call' + n;
    const notice = [offerLines, endLines, holdEndLines, yieldLines, askNoticeLine][rand(5)]!(id);
    const shapes = [
      user('Review ' + pr + '\n' + key(n)), user([{ type: 'text', text: 'Follow ' + pr + ' 🌱' }]),
      { ...user('Review ' + pr), isMeta: true }, user(AGENT_TEXT_PREFIX + pr),
      user(typeof notice === 'string' ? notice : notice.noticeLine), user(MESSAGE_LINES.noticeLine),
      link(n), use(id, 'Bash', { command: 'gh pr create' }), use(id, 'createJiraIssue', { parent: key(n + 10) }),
      result(id, { key: key(n), parent: { key: key(n + 10) } }), use(id, 'getJiraIssue', { key: key(n) }),
      result(id, { key: key(n + 4) }), { type: 'assistant', message: { content: 'See ' + pr } },
      { type: 'attachment', message: user(pr) }, user('Read ' + key(n) + ' OPS-' + n),
    ];
    const shape = rand(shapes.length);
    actions.push(shape + '/' + n);
    records.push({ ...shapes[shape], timestamp: new Date(Date.parse(stamp) + i * 1000).toISOString() });
  }
  if (seed % 31 === 0) {
    const keys = Array.from({ length: 198 + rand(8) }, (_, n) => key(100 + n));
    records.unshift(user(keys.join(' ')));
    actions.unshift('fill ' + keys.length);
  }
  if (seed % 67 === 0) {
    records.splice(2, 0, { ...user('x'.repeat(LINE_CAP + rand(9))), timestamp: stamp });
    actions.splice(2, 0, 'long');
  }
  const ends: string[] = records.map(() => rand(3) ? '\n' : '\r\n');
  if (rand(3) === 0) ends[ends.length - 1] = '';
  const chunks = records.map((r, i) => JSON.stringify(r) + ends[i]);
  const all = Buffer.from(chunks.join(''));
  const lineEnds: number[] = [];
  let pos = 0;
  for (const chunk of chunks) { pos += Buffer.byteLength(chunk); lineEnds.push(pos); }
  const cuts = [...new Set([lineEnds[rand(lineEnds.length)]!, rand(all.length), rand(all.length), all.length])].sort((a, b) => a - b);
  return { all, cuts, actions, task: !!rand(2), projects: rand(3) ? [] : ['APP'], rand };
}

property('compares whole files, batches, byte prefixes, store reopen', async (seeds, signal) => {
  const root = scratch();
  const id = 'local';
  const path = join(root, id + '.jsonl');
  const dbPath = join(root, 'polls.db');
  for await (const seed of seeds) {
    const c = sample(seed);
    const context = { firstSeenAt: stamp, taskStart: c.task, projectKeys: c.projects };
    const lines = c.all.toString().split('\n').slice(0, -1);
    const expected = scanTranscriptLines(lines, context);
    const steps = () => 'shapes ' + c.actions.join(' ') + ', cuts ' + c.cuts.join(',');
    let batch: ReturnType<typeof scanSlice> | undefined;
    for (let i = 0; i < lines.length;) {
      const n = 1 + c.rand(4);
      batch = scanSlice(lines.slice(i, i + n), context, batch?.evidence, batch && [...batch.rows.values()]);
      i += n;
    }
    check('line batches produce the single-scan labels', seed, [...(batch?.rows.values() ?? [])], expected, steps);
    for (const mode of ['memory whole', 'sqlite whole', 'memory polls', 'sqlite polls', 'sqlite reopen']) {
      let db = openStore(dbPath);
      let store: SessionRefsStore = mode.startsWith('memory') ? new MemorySessionRefsStore() : new SqliteSessionRefsStore(db);
      store.deleteSession(id);
      const scan = () => scanTranscriptForRefs({ sessionId: id, store, path, ...context, signal, yield: async () => {} });
      try {
        const cuts = mode.endsWith('whole') ? [c.all.length] : c.cuts;
        writeFileSync(path, '');
        let from = 0;
        for (const to of cuts) {
          appendFileSync(path, c.all.subarray(from, to));
          from = to;
          check('scan completes', seed, (await scan()).status, 'ok', steps);
          if (mode === 'sqlite reopen') { db.close(); db = openStore(dbPath); store = new SqliteSessionRefsStore(db); }
        }
        check(mode + ' labels match a single scan', seed, store.labelsOf(id), expected, steps);
        check(mode + ' byte checkpoint', seed, store.offsetOf(id)?.offset, c.all.lastIndexOf(10) + 1, steps);
      } finally { db.close(); }
    }
  }
});

property('compares an atomic byte-for-byte restore between polls with a fresh scan', async (seeds, signal) => {
  const root = scratch();
  const path = join(root, 'transcript');
  const db = openStore(':memory:');
  try {
    for await (const seed of seeds) {
      const rand = random(seed);
      const n = 1 + rand(4);
      const pr = 'sample/repo#' + n;
      const records = [link(n), use('gh', 'Bash', { command: 'gh pr create' })];
      if (rand(3) === 0) records.reverse();
      const bytes = records.map(r => JSON.stringify(r) + '\n');
      if (rand(3) === 0) bytes.splice(rand(3), 0, JSON.stringify(user(pr)) + '\n');
      const split = 1 + rand(bytes.length - 1);
      const prefix = bytes.slice(0, split).join('');
      const suffix = bytes.slice(split).join('');
      for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
        store.deleteSession('s');
        const scan = () => scanTranscriptForRefs({ sessionId: 's', store, path, firstSeenAt: stamp, signal, yield: async () => {} });
        writeFileSync(path, prefix);
        await scan();
        writeFileSync(path + '.new', prefix + suffix);
        renameSync(path + '.new', path);
        await scan();
        const view = (rows: ReturnType<typeof store.labelsOf>) => ordered(rows).map(r => [r.relation, r.addedBy, r.inUserMessage]);
        const wanted = view(scanTranscriptLines(bytes.map(s => s.trimEnd()), { firstSeenAt: stamp }));
        check('replacement ' + store.constructor.name, seed, view(store.labelsOf('s')), wanted,
          () => 'scan ' + prefix.trim() + ', replace with same prefix and ' + suffix.trim());
      }
    }
  } finally { db.close(); }
}, [[2, 'Reconciles a provisional link with creation on replacement']]);

property('compares first-seen timestamps for an undated record on different polling schedules', async (seeds, signal) => {
  const path = join(scratch(), 'session');
  for await (const seed of seeds) {
    const rand = random(seed);
    const ref = key(1 + rand(100));
    const firstLine = JSON.stringify({ type: 'user', message: { content: ref } }) + '\n';
    const lastLine = JSON.stringify({ type: 'attachment' }) + '\n';
    const incremental = new MemorySessionRefsStore();
    const whole = new MemorySessionRefsStore();
    const scan = (store: SessionRefsStore) => scanTranscriptForRefs({ sessionId: 's', path, store, signal, yield: async () => {} });
    vi.setSystemTime(new Date(stamp));
    writeFileSync(path, firstLine);
    await scan(incremental);
    vi.setSystemTime(new Date(Date.parse(stamp) + 2000 * (1 + rand(4))));
    appendFileSync(path, lastLine);
    await scan(incremental);
    await scan(whole);
    check('undated row firstSeenAt', seed, incremental.labelsOf('s')[0]?.firstSeenAt, whole.labelsOf('s')[0]?.firstSeenAt,
      () => 'poll an undated ' + ref + ', append an attachment, compare at the later poll');
    writeFileSync(path + '.new', firstLine);
    renameSync(path + '.new', path);
    await scan(incremental);
    check('replacement retains the session fallback time', seed, incremental.labelsOf('s'), whole.labelsOf('s'),
      () => 'replace the transcript with the same undated ' + ref);
    const afterReplacement = new MemorySessionRefsStore();
    await scan(afterReplacement);
    check('a first scan after replacement agrees with earlier polls', seed, afterReplacement.labelsOf('s'), whole.labelsOf('s'),
      () => 'start indexing the same session after its undated transcript was replaced');
  }
}, [[1, 'Gives an undated mention the same time across polls']]);

it('restores independent agent evidence behind a provisional mention after replacement', async () => {
  const path = join(scratch(), 'session');
  const db = openStore(':memory:');
  const ref = 'sample/repo#' + 1;
  try {
    for (const store of [new MemorySessionRefsStore(), new SqliteSessionRefsStore(db)]) {
      const scan = () => scanTranscriptForRefs({ sessionId: 's', path, store, firstSeenAt: stamp });
      writeFileSync(path, line(user(ref)) + line(link(1)));
      await scan();
      store.upsert('s', [{ ...label(1), refKind: 'pr', refKey: ref, addedBy: 'agent' }]);
      writeFileSync(path, line(link(1)) + line(use('pr', 'Bash', { command: 'gh pr create' })));
      await scan();
      expect(ordered(store.labelsOf('s')).map(row => [row.relation, row.addedBy, row.inUserMessage]),
        'the agent mention survives confirmation and the removed user text contributes no authorship')
        .toEqual([['created', 'pr_link', false], ['mentioned', 'agent', false]]);
    }
  } finally { db.close(); }
});
