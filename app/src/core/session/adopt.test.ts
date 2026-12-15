import { mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { FakeProvider } from '../isolation/FakeProvider';
import { openStore } from '../store/Store';
import type { SessionRecord } from './types';
import { FakeSessionService } from './FakeSessionService';
import { sessionServiceContract } from './sessionServiceContract';
import { HOOK_FILE_SUFFIX } from './hooks';
import { PtySessionService } from './PtySessionService';
import { MemorySessionStore, SqliteSessionStore } from './SessionStore';
import { removeTrees } from '../fixtures/tempTrees';

const pty = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node-pty', () => pty);

let dir: string;
let service: PtySessionService;
let store: MemorySessionStore;
let exitProcess: (event: { exitCode: number }) => void;
const processes = new Set<typeof exitProcess>();
const transcripts = new Set<string>();
function transcriptExists(id: string): boolean {
  return transcripts.has(id);
}

const input = () => ({ id: 'copy', folderId: 'folder', cwd: dir, title: 'Imported work', forkFrom: 'source', importId: 'job' });

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'session-adopt-')));
  vi.useFakeTimers();
  transcripts.clear();
  pty.spawn.mockReset().mockReturnValue({
    pid: 0,
    onData: vi.fn(),
    onExit: (callback: typeof exitProcess) => {
      const exit = (event: { exitCode: number }) => {
        processes.delete(exit);
        callback(event);
      };
      processes.add(exit);
      exitProcess = exit;
    },
  });
  store = new MemorySessionStore();
  service = new PtySessionService({
    eventsDir: join(dir, 'events'), store, transcriptLookup: () => transcriptExists,
    provider: new FakeProvider({ sessionFilesDir: join(dir, 'sessions'), command: (launch) => ({ file: process.execPath, args: launch.args, cwd: dir, env: {} }) }),
    extraArgs: () => ['--model', 'test-model'],
  });
});

afterEach(async () => {
  try {
    for (const exit of processes) exit({ exitCode: 0 });
    await service?.shutdown();
    vi.useRealTimers();
  } finally {
    removeTrees(dir);
  }
});

function idle(): void {
  writeFileSync(join(dir, 'events', 'copy', 'start' + HOOK_FILE_SUFFIX), JSON.stringify({ hook_event_name: 'SessionStart' }));
  vi.advanceTimersByTime(50);
}

function storedSession(ids: { id: string; forkFrom?: string }): SessionRecord {
  return { ...ids, cwd: dir, folderId: 'folder', title: 'Imported', launchPath: 'pty',
    permissionMode: 'default', status: 'exited', createdAt: new Date().toISOString() };
}

sessionServiceContract('PTY sessions', (...stored) => {
  let processExits = 0;
  if (stored.length) {
    const path = join(dir, 'recovery.db');
    const seed = openStore(path);
    const initial = new SqliteSessionStore(seed);
    for (const row of stored) initial.save(storedSession(row));
    seed.close();
    const db = openStore(path);
    const rows = new SqliteSessionStore(db);
    if (stored.some((row) => row.exitCode !== undefined)) {
      vi.spyOn(rows, 'load').mockReturnValueOnce(stored.map(storedSession));
    }
    service = new PtySessionService({
      eventsDir: join(dir, 'events'), store: rows, claudeBinary: process.execPath, transcriptLookup: () => transcriptExists,
    });
    onTestFinished(() => {
      try {
        expect(pty.spawn, 'each recovery process reaches the requested exit').toHaveBeenCalledTimes(processExits);
        expect(rows.load(), 'close removes the stored row').toEqual([]);
      } finally {
        db.close();
      }
    });
  }
  return { service, cwd: dir, idle, transcripts, exit: (exitCode) => {
    processExits++;
    exitProcess({ exitCode });
  } };
});
sessionServiceContract('fake sessions', (...stored) => {
  const fake = new FakeSessionService(undefined, transcriptExists);
  for (const row of stored) fake['sessions'].set(row.id, storedSession(row));
  return { service: fake, cwd: dir, idle: () => {}, exit: (code) => fake.exit('copy', code), transcripts };
});

describe('adopt', () => {
  it.each(['-flag', 'copy', 'bad id', 'bad\n', '', 'x'.repeat(65)])('refuses stored fork parent %j before reconciliation or launch', async (forkFrom) => {
    store.save({ ...input(), forkFrom, createdAt: new Date().toISOString(), permissionMode: 'default', launchPath: 'pty' });
    transcripts.add('copy');
    await service.shutdown();
    service = new PtySessionService({
      eventsDir: join(dir, 'events'), store, claudeBinary: process.execPath, transcriptLookup: () => transcriptExists,
    });
    await expect(service.resume('copy')).rejects.toMatchObject({ code: 'launch_failed' });
    expect(pty.spawn, 'recovery launches no process').not.toHaveBeenCalled();
    expect(store.load()[0]?.forkFrom, 'recovery preserves the stored parent').toBe(forkFrom);
  });

  it('completes idle and exit when saving the fork fails, then reconciles on retry', async () => {
    service.adopt(input());
    await service.resume('copy');
    transcripts.add('copy');
    const events = vi.fn();
    service.subscribe(events);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const save = vi.spyOn(store, 'save').mockImplementation(() => { throw new Error('disk full'); });
    try {
      idle();
      expect(service.get('copy')).toMatchObject({ status: 'idle', forkFrom: 'source' });
      expect(logged, 'idle reports the write failure').toHaveBeenCalledTimes(1);
      const stopped = service.stop('copy');
      exitProcess({ exitCode: 7 });
      expect(service.get('copy')).toMatchObject({ status: 'exited', exitCode: 7, forkFrom: 'source' });
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'session.exited', exitCode: 7 }));
      await stopped;
      expect(store.load()[0]?.forkFrom).toBe('source');
      expect(logged, 'exit reports the write failure').toHaveBeenCalledTimes(2);
      for (const call of logged.mock.calls) {
        expect(call.map(String).join(' ')).not.toContain(dir);
        expect(call.map(String).join(' ')).not.toContain(input().title);
      }
    } finally {
      save.mockRestore();
      logged.mockRestore();
    }
    await service.resume('copy');
    expect(args().slice(0, 3)).toEqual(['--resume', 'copy', '--permission-mode']);
    expect(store.load()[0]?.forkFrom).toBeUndefined();
  });

  it('resumes the child of a recovered fork whose transcript is already durable', async () => {
    service.adopt(input());
    transcripts.add('copy');
    await service.shutdown();
    service = new PtySessionService({
      eventsDir: join(dir, 'events'), store, claudeBinary: process.execPath, transcriptLookup: () => transcriptExists,
    });
    await service.resume('copy');
    expect(args().slice(0, 3), 'the recovered launch opens the child').toEqual(['--resume', 'copy', '--permission-mode']);
    expect(store.load()[0]?.forkFrom, 'recovery persists completion before idle').toBeUndefined();
  });

  it('registers an exited PTY session and keeps its import fields without a launch', () => {
    const session = service.adopt({ ...input(), permissionMode: 'plan' });
    expect(session, 'the session ready to resume').toMatchObject({ ...input(), status: 'exited', launchPath: 'pty', permissionMode: 'plan' });
    expect(store.load(), 'the saved import').toEqual([expect.objectContaining(input())]);
    expect(pty.spawn, 'no PTY at adoption').not.toHaveBeenCalled();
  });

  it('refuses an id during launch and an exited id loaded from storage', async () => {
    const launching = service.create({ ...input(), title: 'Existing' });
    try {
      expect(() => service.adopt(input()), 'a live id').toThrow(/in use/);
    } finally {
      await launching;
      exitProcess({ exitCode: 0 });
    }
    const reopened = new PtySessionService({ eventsDir: join(dir, 'events'), store, claudeBinary: process.execPath });
    try {
      expect(() => reopened.adopt(input()), 'a stored id').toThrow(/in use/);
      expect(reopened.get('copy')?.title, 'the existing row').toBe('Existing');
    } finally {
      await reopened.shutdown();
    }
  });

  it.each(['reopened', 'store only', 'memory only'])('reserves a case-insensitive id for a %s row', async (when) => {
    const path = join(dir, 'sessions.db');
    const seed = openStore(path);
    const initial = new SqliteSessionStore(seed);
    if (when === 'reopened') initial.save(storedSession({ id: 'Copy' }));
    seed.close();
    const db = openStore(path);
    const rows = new SqliteSessionStore(db);
    service = new PtySessionService({ eventsDir: join(dir, 'events'), store: rows, claudeBinary: process.execPath });
    try {
      if (when === 'store only') rows.save(storedSession({ id: 'Copy' }));
      if (when === 'memory only') {
        service.adopt({ ...input(), id: 'Copy' });
        rows.remove('Copy');
      }
      for (const id of ['copy', 'Copy']) {
        const candidate = { ...input(), id };
        await expect(service.create(candidate)).rejects.toMatchObject({ code: 'invalid_input' });
        expect(() => service.adopt(candidate)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
      }
      expect(pty.spawn).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it('preserves the pending fork at idle and exit when another stored row owns the file', async () => {
    service.adopt(input());
    await service.resume('copy');
    store.save(storedSession({ id: 'Copy' }));
    transcripts.add('copy');
    idle();
    expect(service.get('copy')?.forkFrom).toBe('source');
    exitProcess({ exitCode: 0 });
    expect(store.load().find((row) => row.id === 'copy')?.forkFrom).toBe('source');
  });

  it('reports a launch failure when the generator returns an occupied id', async () => {
    service = new PtySessionService({ eventsDir: join(dir, 'events'), newId: () => 'copy' });
    for (const sessions of [service, new FakeSessionService(() => 'copy')]) {
      sessions.adopt(input());
      await expect(sessions.create({ cwd: dir, folderId: 'folder' })).rejects.toMatchObject({ code: 'launch_failed' });
    }
  });

  it.each(['copy', 'Copy'])('refuses adoption when the memory store already contains %s', (id) => {
    store.save({ ...input(), id, title: 'Existing', launchPath: 'pty', permissionMode: 'plan', createdAt: new Date().toISOString() });
    expect(() => service.adopt(input()), 'a stored id outside the live sessions').toThrow(/in use/);
    expect(store.load()[0]?.title, 'the stored row keeps its title').toBe('Existing');
  });

  it.each(['idle', 'exit'])('clears the parent at %s only when the new transcript exists', async (when) => {
    service.adopt(input());
    transcripts.add('source');
    await service.resume('copy');
    expect(args().slice(0, 7), 'the first launch forks into the chosen id').toEqual(['--resume', 'source', '--fork-session', '--session-id', 'copy', '--permission-mode', 'manual']);
    expect(args().slice(-2), 'the extra arguments remain last').toEqual(['--model', 'test-model']);
    if (when === 'idle') transcripts.add('copy');
    idle();
    expect(service.get('copy')?.forkFrom, 'the idle check uses the new id').toBe(when === 'idle' ? undefined : 'source');
    transcripts.add('copy');
    exitProcess({ exitCode: 0 });
    expect(store.load()[0]?.forkFrom, 'the cleared parent survives a restart').toBeUndefined();
    expect(store.load()[0]?.importId, 'the import id survives the fork').toBe('job');
    await service.resume('copy');
    expect(args().slice(0, 3), 'the next resume opens the copy').toEqual(['--resume', 'copy', '--permission-mode']);
  });

  it('retries the fork after a failed launch and an exit without a transcript', async () => {
    const cwd = join(dir, 'work');
    mkdirSync(cwd);
    service.adopt({ ...input(), cwd });
    renameSync(cwd, cwd + '-away');
    await expect(service.resume('copy'), 'launch with a missing working directory').rejects.toMatchObject({ code: 'launch_failed' });
    expect(service.get('copy'), 'the failed fork can be resumed').toMatchObject({ status: 'exited', forkFrom: 'source' });
    mkdirSync(cwd);
    await service.resume('copy');
    idle();
    exitProcess({ exitCode: 1 });
    expect(store.load()[0]?.forkFrom, 'the stored parent after an empty launch').toBe('source');
    await service.resume('copy');
    expect(args().slice(0, 5), 'the retry uses the parent').toEqual(['--resume', 'source', '--fork-session', '--session-id', 'copy']);
  });

  it('the fake adopts once and checks for the transcript on idle and exit', async () => {
    const fake = new FakeSessionService(() => 'live', transcriptExists);
    await fake.create({ folderId: 'folder', cwd: dir });
    expect(() => fake.adopt({ ...input(), id: 'live' }), 'a live fake session').toThrow(/in use/);
    expect(fake.adopt(input()), 'the adopted fake session').toMatchObject({ ...input(), status: 'exited' });
    expect(() => fake.adopt(input()), 'a stored fake session').toThrow(/in use/);
    await fake.resume('copy');
    expect(fake.get('copy')?.forkFrom, 'the parent before the transcript exists').toBe('source');
    fake.exit('copy');
    transcripts.add('copy');
    expect((await fake.resume('copy')).forkFrom, 'the idle check').toBeUndefined();
    fake.adopt({ ...input(), id: 'other' });
    await fake.resume('other');
    transcripts.add('other');
    fake.exit('other');
    expect(fake.get('other')?.forkFrom, 'the exit check').toBeUndefined();
  });
});

function args(): readonly string[] {
  return pty.spawn.mock.lastCall?.[1] as readonly string[];
}
