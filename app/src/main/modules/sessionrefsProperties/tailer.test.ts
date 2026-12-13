import { appendFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { vi } from 'vitest';
import { FakeSessionService } from '../../../core/session/FakeSessionService';
import { openStore } from '../../../core/store';
import * as reader from '../../../core/usage/readAppended';
import { REF_SCAN_TURN_BYTES } from '../../../core/sessionrefs/tailer';
import { check, key, line, moduleRig, random, scratch, property, user } from './support';

class Turns {
  private queue: (() => void)[] = [];
  number = 0;
  next = () => new Promise<void>(resolve => this.queue.push(resolve));
  async drain() {
    for (;;) {
      // Flush the tailer's promise chains before releasing one event-loop turn.
      for (let n = 0; n < 16; n++) await Promise.resolve();
      const ready = this.queue.splice(0);
      if (!ready.length) return;
      if (++this.number > 2000) throw new Error('tailer did not finish its work');
      ready.forEach(resume => resume());
    }
  }
}

property('checks the global read budget, progress, exit, rebuild, delete, abort and restart', async (seeds, signal) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const root = scratch();
  const rig = await moduleRig(root, signal);
  const original = reader.readAppendedFrom;
  const read = vi.spyOn(reader, 'readAppendedFrom');
  try {
    for await (const seed of seeds) {
      const rand = random(seed);
      const n = seed % 70 === 0 ? 60 : 1 + rand(5);
      const ids = Array.from({ length: n }, (_, i) => 's' + i);
      const sessions = new FakeSessionService();
      const turns = new Turns();
      const bytes = new Map<number, number>();
      const firstRead = new Map<string, number>();
      const steps: string[] = [];
      const witness = () => steps.join(', ');
      let reads = 0;
      read.mockImplementation((path, offset, max, anchor, fingerprint) => {
        const r = original(path, offset, max, anchor, fingerprint);
        if (r.status === 'ok') {
          const prefix = fingerprint && typeof offset === 'number' ? Math.min(offset, 256) : 0;
          bytes.set(turns.number, (bytes.get(turns.number) ?? 0) + r.bytes.length + prefix);
          const id = basename(path, '.jsonl');
          if (r.bytes.length && !firstRead.has(id)) firstRead.set(id, turns.number);
        }
        reads++;
        return r;
      });
      let sql = openStore(rig.dbPath);
      let h = rig.start(sessions, sql, turns.next);
      try {
        for (const [i, id] of ids.entries()) {
          await sessions.create({ id, folderId: 'work', cwd: root });
          writeFileSync(rig.file(id), line(user(key(10 + i))) + (i === 0 && seed % 31 === 0 ? ' '.repeat(1048576) + '\n' : ''));
        }
        h.tick();
        await turns.drain();
        await h.service.idle();
        for (const id of ids) check('initial service within one round', seed,
          firstRead.has(id) && firstRead.get(id)! <= n, true, () => id + ' of ' + n);
        const start = turns.number;
        firstRead.clear();
        const growing = ids.filter((_id, i) => i === 0 || rand(2));
        for (const id of growing) appendFileSync(rig.file(id), line(user(key(150))));
        h.tick();
        await turns.drain();
        await h.service.idle();
        for (const id of growing) check('growth within one round', seed,
          firstRead.has(id) && firstRead.get(id)! - start <= n && h.service.store.find({ ref: key(150) }).includes(id), true, () => id + ' of ' + n);
        const id = ids[rand(n)]!;
        const path = rig.file(id);
        const fresh = line(user(key(800)));
        const fixed = 1_700_000_000;
        if (rand(2)) { writeFileSync(path + '.new', fresh); renameSync(path + '.new', path); }
        else writeFileSync(path, fresh);
        utimesSync(path, fixed, fixed);
        await sessions.stop(id);
        await turns.drain();
        await h.service.idle();
        check('rebuild at exit', seed, h.service.store.labelsOf(id).map(r => r.refKey), [key(800)], () => 'replace or truncate then stop ' + id);
        const newId = 'new';
        await sessions.create({ id: newId, folderId: 'work', cwd: root });
        writeFileSync(rig.file(newId), line(user(key(90))));
        const early = rand(4) === 0;
        if (!early) { h.tick(); await turns.drain(); await h.service.idle(); }
        appendFileSync(rig.file(newId), line(user(key(91))));
        const restore = rand(3) === 0;
        if (restore) { writeFileSync(path, line(user(key(801)))); utimesSync(path, fixed, fixed); }
        else appendFileSync(path, line(user(key(801))));
        const gone = ids.find(other => other !== id);
        if (gone) {
          appendFileSync(rig.file(gone), line(user(key(99))));
          h.tick();
          await sessions.close(gone);
        }
        const closing = h.dispose();
        const readsAtAbort = reads;
        await turns.drain();
        await closing;
        check('abort read count', seed, reads, readsAtAbort, () => 'dispose with queued reads');
        check('poll timer after dispose', seed, h.hasTimer(), false, () => 'dispose');
        if (gone) check('removed session after abort', seed, h.service.store.hasScanned(gone), false, () => 'queue, close ' + gone + ', dispose');
        const restored = new FakeSessionService();
        for (const s of sessions.list()) restored.adopt({ id: s.id, folderId: 'work', cwd: root, title: 'Restored', importId: 'test' });
        sql.close(); sql = openStore(rig.dbPath);
        h = rig.start(restored, sql, turns.next);
        await turns.drain();
        h.tick();
        await turns.drain();
        await h.service.idle();
        steps.push('create new', early ? 'no poll' : 'poll', 'append', 'dispose', 'reopen exited', 'tick');
        check('quit indexes the final append', seed, h.service.store.labelsOf(newId).map(r => r.refKey),
          [key(90), key(91)], witness);
        check('an exited session is caught up when its transcript grew', seed, h.service.store.labelsOf(id).map(r => r.refKey),
          restore ? [key(800)] : [key(800), key(801)], witness);
        if (gone) check('removed session after reopen', seed, h.service.store.labelsOf(gone), [], () => 'remove then reopen');
        check('per-turn byte limit', seed, Math.max(0, ...bytes.values()) <= REF_SCAN_TURN_BYTES, true,
          () => 'peak ' + Math.max(...bytes.values()) + ', allowed ' + REF_SCAN_TURN_BYTES);
      } finally {
        const done = h.dispose(); await turns.drain(); await done;
        for (const id of [...ids, 'new']) h.service.store.deleteSession(id);
        sql.close(); read.mockClear();
      }
    }
  } finally { read.mockRestore(); }
});

