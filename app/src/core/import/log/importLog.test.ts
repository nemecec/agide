import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE, type ImportLog, type NewImportRow } from '../types';
import { ImportLogOpenError, MemoryImportLog, openImportLog } from './index';

const owner = vi.hoisted(() => ({ foreignInode: undefined as number | undefined }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fstatSync(fd: number) {
    const stat = fs.fstatSync(fd);
    if (stat.ino === owner.foreignInode) stat.uid += 1;
    return stat;
  } };
});

const at = () => new Date('2026-01-02T00:00:00Z');
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function root() {
  const dir = mkdtempSync(join(tmpdir(), 'import-log-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function open(dir: string, now = at) {
  const log = openImportLog(dir, now);
  cleanups.push(() => log.close());
  return log;
}
function row(sourceSessionId: string, targetProfile = 'work', sourceFolder = '/source'): NewImportRow {
  return { sourceSessionId, targetProfile, sourceFolder, sourceCwd: '/work', sourceTitle: 'Session', mode: 'fork', newSessionId: 'child-' + sourceSessionId };
}
export function describeImportLogContract(name: string, make: () => ImportLog) {
  describe(name, () => {
    it('claims pending rows of the profile once in request and id order', () => {
      const log = make();
      const [a, b, foreign] = log.enqueue([row('a'), row('b'), row('c', 'other')]);
      expect(log.claim('work').map(r => [r.importId, r.state]), 'own rows enter running').toEqual([a, b].sort().map(id => [id, 'running']));
      expect(log.claim('work'), 'running rows stay claimed').toEqual([]);
      expect(log.claim('other').map(r => r.importId), 'other worker claims its row').toEqual([foreign]);
      log.resetRunning('work');
      expect(log.claim('other'), 'reset leaves the other worker alone').toEqual([]);
      expect(log.claim('work').map(r => r.importId), 'own interrupted jobs become available').toEqual([a, b].sort());
    });
    it('hides active and imported sessions globally, including a fork child', () => {
      const log = make();
      const [done, failed, running] = log.enqueue([row('done'), row('failed'), row('running')]);
      log.claim('work');
      log.finish(done!, { state: 'imported', resultSessionId: 'child', resultLeafId: 'leaf' });
      log.finish(failed!, { state: 'failed', error: 'too_large' });
      const [, cancelled] = log.enqueue([row('pending', 'other'), row('cancelled')]);
      log.stop(cancelled!);
      const found = log.importedIds(['pending', 'running', 'done', 'child', 'failed', 'cancelled', 'absent']);
      expect([...found.keys()].sort(), 'visible history states').toEqual(['child', 'done', 'pending', 'running']);
      expect(log.importedIds(['child']).get('child')).toEqual([{ at: at().toISOString(), targetProfileId: 'work', state: 'imported' }]);
      expect(found.get('child'), 'fork history').toEqual(found.get('done'));
      expect(found.get('pending')?.[0], 'another profile counts').toMatchObject({ state: 'pending', targetProfileId: 'other' });
      expect(log.remove([done!, failed!, running!, cancelled!]), 'only terminal rows can be forgotten').toBe(3);
    });
    it('returns source and result history under each requested UUID spelling', () => {
      const log = make();
      const source = randomUUID().replace(/^./, 'b').toUpperCase();
      const child = randomUUID().replace(/^../, 'cD');
      const [fork, inPlace] = log.enqueue([row(source), { ...row(source), mode: 'in-place' }]);
      log.claim('work');
      log.finish(fork!, { state: 'imported', resultSessionId: child, resultLeafId: 'fork' });
      log.finish(inPlace!, { state: 'imported', resultSessionId: source.toLowerCase(), resultLeafId: 'original' });
      const entry = { at: at().toISOString(), targetProfileId: 'work', state: 'imported' };
      expect(log.importedIds([source.toLowerCase()])).toEqual(new Map([[source.toLowerCase(), [entry, entry]]]));
      expect(log.importedIds([child.toUpperCase()])).toEqual(new Map([[child.toUpperCase(), [entry]]]));
      expect(log.importedIds([source, source.toLowerCase(), source])).toEqual(new Map([
        [source, [entry, entry]], [source.toLowerCase(), [entry, entry]],
      ]));
      expect(log.list('work', undefined).rows).toContainEqual(expect.objectContaining({
        importId: fork, sourceSessionId: source, resultSessionId: child,
      }));
    });
    it('stops only pending jobs and forgets only terminal jobs', () => {
      const log = make();
      const [active] = log.enqueue([row('a')]);
      log.claim('work');
      const [waiting] = log.enqueue([row('b')]);
      expect(log.remove([active!, waiting!]), 'jobs are protected').toBe(0);
      expect(log.stop(active!), 'running job continues').toBe(false);
      expect(log.stop(waiting!), 'pending job stops').toBe(true);
      expect(log.stop(waiting!), 'terminal job stays terminal').toBe(false);
      expect(log.list('work', undefined).rows.find(r => r.importId === waiting), 'cancellation is dated').toMatchObject({ state: 'cancelled', finishedAt: at().toISOString() });
    });
    it('pages only imports to this profile or from its own folder', () => {
      const log = make();
      const own = log.enqueue(Array.from({ length: PAGE + 3 }, (_, i) => row(String(i), i % 2 ? 'other' : 'work', i % 2 ? '/own' : '/source')));
      log.enqueue([row('private', 'other')]);
      const first = log.list('work', '/own');
      expect(first.rows.length, 'page size').toBe(PAGE);
      const second = log.list('work', '/own', first.next);
      expect([...first.rows, ...second.rows].map(r => r.importId), 'pages are disjoint and scoped').toEqual(own.sort().reverse());
      expect(second.next, 'last page').toBeUndefined();
      expect(log.list('work', undefined).rows.every(r => r.targetProfile === 'work'), 'unknown folder gives only arrivals').toBe(true);
    });
  });
}
describeImportLogContract('memory import log', () => new MemoryImportLog(at));
describeImportLogContract('SQLite import log', () => open(root()));

it('opens a private WAL database and refuses a future migration', () => {
  const dir = root();
  const path = join(dir, 'imports', 'imports.db');
  open(dir);
  const raw = new DatabaseSync(path);
  try {
    expect(raw.prepare('PRAGMA journal_mode').get(), 'WAL mode').toMatchObject({ journal_mode: 'wal' });
    chmodSync(path, 0o644);
    chmodSync(join(dir, 'imports'), 0o755);
    open(dir);
    expect(statSync(join(dir, 'imports')).mode & 0o777, 'private directory').toBe(0o700);
    expect(statSync(path).mode & 0o777, 'private file').toBe(0o600);
    raw.exec("UPDATE schema_versions SET version=2 WHERE module='imports'");
    expect(() => openImportLog(dir), 'newer schema rejects the opener').toThrow(ImportLogOpenError);
    expect(raw.prepare("SELECT version FROM schema_versions WHERE module='imports'").get(), 'future version is preserved').toEqual({ version: 2 });
  } finally { raw.close(); }
});

it('two profile connections observe commits and claim all mixed batches exactly once', () => {
  const dir = root();
  let time = 0;
  const left = open(dir, () => new Date(time));
  const right = open(dir, () => new Date(time));
  const claimed = new Set<string>();
  const expected = new Set<string>();
  for (let batch = 0; batch < 24; batch++) {
    const version = right.dataVersion();
    const ids = left.enqueue(Array.from({ length: 60 }, (_, i) => row(String(i), i % 2 ? 'left' : 'right')));
    for (const id of ids) expected.add(id);
    expect(right.dataVersion(), 'remote commit advances the poll counter').not.toBe(version);
    time += 1000;
    if (batch % 3 !== 2) continue;
    for (const [log, profile] of [[left, 'left'], [right, 'right']] as const) {
      const jobs = log.claim(profile);
      const keys = jobs.map(r => r.requestedAt + r.importId);
      expect(keys, 'request time then id').toEqual([...keys].sort());
      for (const r of jobs) {
        expect(claimed.has(r.importId), 'first claim').toBe(false);
        claimed.add(r.importId);
      }
      expect((log === left ? right : left).claim(profile), 'second connection cannot reclaim').toEqual([]);
    }
  }
  expect(claimed, 'every row was claimed').toEqual(expected);
});

it('remembers the new folder across reconnects and keeps separate requests with the same title independent', () => {
  const dir = root();
  const first = open(dir);
  const a = { ...row('a'), folderTitle: 'Imported' };
  const b = { ...row('b'), folderTitle: 'Imported' };
  const [id] = first.enqueue([a, b]);
  const [other] = first.enqueue([{ ...row('c'), folderTitle: 'Imported' }]);
  const jobs = first.claim('work');
  const job = jobs.find(r => r.importId === id)!;
  expect(first.folderFor(job, () => 'new-folder')).toBe('new-folder');
  const reopened = open(dir);
  reopened.resetRunning('work');
  const next = reopened.claim('work');
  expect(next.filter(r => r.importId !== other).map(r => r.targetFolderId)).toEqual(['new-folder', 'new-folder']);
  expect(next.find(r => r.importId === other)?.targetFolderId).toBeUndefined();
});

it('repairs permissions on every file of a restored WAL database', () => {
  const original = root();
  open(original).enqueue([row('saved')]);
  const restored = root();
  mkdirSync(join(restored, 'imports'));
  const files = ['imports.db', 'imports.db-wal', 'imports.db-shm'];
  for (const name of files) {
    const path = join(restored, 'imports', name);
    copyFileSync(join(original, 'imports', name), path);
    chmodSync(path, 0o644);
  }
  expect(open(restored).list('work', undefined).rows[0]?.sourceSessionId).toBe('saved');
  expect(files.map(name => statSync(join(restored, 'imports', name)).mode & 0o777)).toEqual(files.map(() => 0o600));
});

it.each(['-wal', '-shm'])('refuses a linked %s sidecar before SQLite opens it', suffix => {
  const dir = root();
  openImportLog(dir).close();
  const outside = join(dir, 'outside');
  writeFileSync(outside, 'fixture', { mode: 0o644 });
  symlinkSync(outside, join(dir, 'imports', 'imports.db' + suffix));
  expect(() => open(dir)).toThrow(expect.objectContaining({ reason: 'open_failed' }));
  expect(statSync(outside).mode & 0o777).toBe(0o644);
});

it.each(['-wal', '-shm'])('checks the descriptor owner of a restored %s', suffix => {
  const dir = root();
  open(dir);
  const sidecar = join(dir, 'imports', 'imports.db' + suffix);
  const inode = statSync(sidecar).ino;
  chmodSync(sidecar, 0o644);
  owner.foreignInode = inode;
  try {
    expect(() => open(dir)).toThrow(expect.objectContaining({ reason: 'open_failed' }));
    expect(statSync(sidecar).mode & 0o777).toBe(0o644);
  } finally { owner.foreignInode = undefined; }
});

it.each([true, false])('opens the log within the lock deadline when the writer releases it: %s', release => {
  const dir = root();
  mkdirSync(join(dir, 'imports'));
  const writer = new DatabaseSync(join(dir, 'imports', 'imports.db'));
  writer.exec('CREATE TABLE sample(id INTEGER); BEGIN IMMEDIATE');
  let elapsed = 0;
  let locked = true;
  const clock = {
    now: () => elapsed,
    wait(ms: number) {
      elapsed += ms;
      if (release && locked && elapsed >= 100) {
        writer.exec('COMMIT');
        locked = false;
      }
    },
  };
  try {
    const attempt = () => openImportLog(dir, at, clock).close();
    if (release) {
      expect(attempt).not.toThrow();
      expect(elapsed).toBeLessThan(2000);
    } else {
      expect(attempt).toThrow(expect.objectContaining({ reason: 'open_failed' }));
      expect(elapsed).toBe(2000);
    }
  } finally { writer.close(); }
});

it('opens each fresh import log from two profile processes', async () => {
  const directory = root();
  const peer = new URL('./fixtures/openLogPeer.mjs', import.meta.url);
  const children = [fork(peer, [], { execArgv: [] }), fork(peer, [], { execArgv: [] })];
  const exits = children.map(child => once(child, 'exit'));
  async function request(child: ChildProcess, message: string) {
    const reply = once(child, 'message');
    child.send(message);
    return (await reply)[0];
  }
  try {
    await Promise.all(children.map(child => once(child, 'message')));
    const failures: unknown[] = [];
    for (let i = 0; i < 60; i++) {
      const pair = await Promise.all(children.map(child => request(child, join(directory, String(i)))));
      failures.push(...pair.filter(result => result !== 'ok'));
      await Promise.all(children.map(child => request(child, 'close')));
    }
    expect(failures, 'both profiles open every fresh log').toEqual([]);
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
    await Promise.all(exits);
  }
});
