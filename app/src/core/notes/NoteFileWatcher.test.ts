import { mkdirSync, mkdtempSync, realpathSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteFileWatcher, type FileNoteSource, type WatchDirectory } from './NoteFileWatcher';
import type { NoteEvent, NoteFileStamp } from './types';

interface FakeNote {
  id: string;
  path: string;
  stamp: NoteFileStamp;
}

function source(notes: FakeNote[]): FileNoteSource & { checked: string[]; emit(event: NoteEvent): void } {
  const listeners = new Set<(event: NoteEvent) => void>();
  const checked: string[] = [];
  return {
    checked,
    fileNotes: () => notes,
    checkFile: (id) => {
      checked.push(id);
      return Promise.resolve();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event) => listeners.forEach((listener) => listener(event)),
  };
}

const stamp = (size: number, mtimeMs: number): NoteFileStamp => ({ sha256: 'a'.repeat(64), size, mtimeMs });

describe('NoteFileWatcher with a fake directory watch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function fake(): { watch: WatchDirectory; opened: string[]; closed: string[]; fire(directory: string, filename: string | null): void; fail(directory: string): void } {
    const listeners = new Map<string, (filename: string | null) => void>();
    const errors = new Map<string, () => void>();
    const opened: string[] = [];
    const closed: string[] = [];
    return {
      opened,
      closed,
      watch: (directory, listener, onError) => {
        opened.push(directory);
        listeners.set(directory, listener);
        errors.set(directory, onError);
        return { close: () => void closed.push(directory) };
      },
      fire: (directory, filename) => listeners.get(directory)?.(filename),
      fail: (directory) => errors.get(directory)?.(),
    };
  }

  it('watches the parent directory of each file note once, not the file, and stops when no file note is left there', () => {
    const notes: FakeNote[] = [
      { id: 'a', path: '/n/a.md', stamp: stamp(1, 1) },
      { id: 'b', path: '/n/b.md', stamp: stamp(1, 1) },
      { id: 'c', path: '/m/c.md', stamp: stamp(1, 1) },
    ];
    const s = source(notes);
    const f = fake();
    const watcher = new NoteFileWatcher({ source: s, watchDirectory: f.watch });
    watcher.start();
    expect(watcher.watched(), 'one watcher per directory, on the directory').toEqual(['/m', '/n']);
    expect(f.opened.filter((dir) => dir === '/n').length, 'a directory with two notes is opened once').toBe(1);
    notes.splice(2, 1);
    s.emit({ type: 'note.meta_changed', noteId: 'c' });
    expect(watcher.watched(), 'the directory of the note that left').toEqual(['/n']);
    expect(f.closed, 'closed').toEqual(['/m']);
    notes.push({ id: 'd', path: '/k/d.md', stamp: stamp(1, 1) });
    s.emit({ type: 'note.meta_changed', noteId: 'd' });
    expect(watcher.watched(), 'a new file note gets its directory').toEqual(['/k', '/n']);
    watcher.dispose();
    expect(f.closed.sort(), 'dispose closes the rest').toEqual(['/k', '/m', '/n']);
  });

  it('checks the notes that the changed name belongs to after the quiet time, once for a burst', async () => {
    const s = source([
      { id: 'a', path: '/n/a.md', stamp: stamp(1, 1) },
      { id: 'b', path: '/n/b.md', stamp: stamp(1, 1) },
    ]);
    const f = fake();
    const watcher = new NoteFileWatcher({ source: s, watchDirectory: f.watch, debounceMs: 100 });
    watcher.start();
    f.fire('/n', 'a.md');
    f.fire('/n', 'a.md');
    f.fire('/n', 'other.md');
    await vi.advanceTimersByTimeAsync(99);
    expect(s.checked, 'not before the quiet time').toEqual([]);
    await vi.advanceTimersByTimeAsync(2);
    expect(s.checked, 'the note of the name, once').toEqual(['a']);
    f.fire('/n', null);
    await vi.advanceTimersByTimeAsync(101);
    expect(s.checked.slice(1).sort(), 'an event without a name checks every note of the directory').toEqual(['a', 'b']);
    watcher.dispose();
  });

  it('compares size and time of each file at the reconcile and checks the ones that differ or are gone, which finds events that were lost', async () => {
    const s = source([
      { id: 'same', path: '/n/same.md', stamp: stamp(3, 10) },
      { id: 'edited', path: '/n/edited.md', stamp: stamp(3, 10) },
      { id: 'gone', path: '/n/gone.md', stamp: stamp(3, 10) },
    ]);
    const files: Record<string, { size: number; mtimeMs: number } | undefined> = { '/n/same.md': { size: 3, mtimeMs: 10 }, '/n/edited.md': { size: 4, mtimeMs: 11 }, '/n/gone.md': undefined };
    const watcher = new NoteFileWatcher({ source: s, watchDirectory: fake().watch, reconcileSeconds: 30, stat: (path) => Promise.resolve(files[path]) });
    watcher.start();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(s.checked, 'nothing before the reconcile').toEqual([]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.checked.sort(), 'the edited and the missing file, not the unchanged one').toEqual(['edited', 'gone']);
    watcher.dispose();
  });

  it('checks every file note on window focus and wake, and drops a watcher that failed so the next refresh opens it again', async () => {
    const s = source([{ id: 'a', path: '/n/a.md', stamp: stamp(1, 1) }]);
    const f = fake();
    const watcher = new NoteFileWatcher({ source: s, watchDirectory: f.watch });
    watcher.start();
    await watcher.checkAll();
    expect(s.checked, 'every file note').toEqual(['a']);
    f.fail('/n');
    expect(watcher.watched(), 'the failed watcher is gone').toEqual([]);
    watcher.refresh();
    expect(f.opened.filter((dir) => dir === '/n').length, 'opened again').toBe(2);
    watcher.dispose();
  });

  it('reports a directory that cannot be watched once, however often it is retried, and again after a watch opened in between', async () => {
    const errors: unknown[] = [];
    const notes: FakeNote[] = [{ id: 'a', path: '/missing/a.md', stamp: stamp(1, 1) }];
    const s = source(notes);
    let exists = false;
    const opened: string[] = [];
    const watchDirectory: WatchDirectory = (directory) => {
      if (!exists) throw new Error(`no directory ${directory}`);
      opened.push(directory);
      return { close: () => undefined };
    };
    const watcher = new NoteFileWatcher({ source: s, watchDirectory, reconcileSeconds: 1, stat: () => Promise.resolve(undefined), onError: (error) => errors.push(error) });
    watcher.start();
    await vi.advanceTimersByTimeAsync(5500);
    s.emit({ type: 'note.meta_changed', noteId: 'a' });
    expect(errors.length, 'five reconciles and a change of the note retried the watch and reported the failure once').toBe(1);
    expect(s.checked.length, 'the stat reconcile still finds the missing file at each round').toBeGreaterThanOrEqual(5);
    const note = notes.splice(0, 1);
    s.emit({ type: 'note.meta_changed', noteId: 'a' });
    notes.push(...note);
    s.emit({ type: 'note.meta_changed', noteId: 'a' });
    expect(errors.length, 'a note that left its directory and came back is a new state: the failure is reported again').toBe(2);
    exists = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(opened, 'the watch opens when the directory comes back').toEqual(['/missing']);
    watcher.dispose();
    const again: unknown[] = [];
    exists = false;
    const second = new NoteFileWatcher({ source: s, watchDirectory, reconcileSeconds: 1, stat: () => Promise.resolve(undefined), onError: (error) => again.push(error) });
    second.start();
    await vi.advanceTimersByTimeAsync(3500);
    expect(again.length, 'a watcher of its own reports its own failure once').toBe(1);
    second.dispose();
  });

  it('reports a directory that failed again after its watch had opened', async () => {
    const errors: unknown[] = [];
    const s = source([{ id: 'a', path: '/n/a.md', stamp: stamp(1, 1) }]);
    let broken = true;
    let onError: () => void = () => undefined;
    const watchDirectory: WatchDirectory = (_directory, _listener, fail) => {
      if (broken) throw new Error('not yet');
      onError = fail;
      return { close: () => undefined };
    };
    const watcher = new NoteFileWatcher({ source: s, watchDirectory, reconcileSeconds: 1, stat: () => Promise.resolve({ size: 1, mtimeMs: 1 }), onError: (error) => errors.push(error) });
    watcher.start();
    await vi.advanceTimersByTimeAsync(2500);
    expect(errors.length, 'the first failure').toBe(1);
    broken = false;
    await vi.advanceTimersByTimeAsync(1000);
    onError();
    broken = true;
    await vi.advanceTimersByTimeAsync(2500);
    expect(errors.length, 'a new failure after a watch that worked is reported again, once').toBe(2);
    watcher.dispose();
  });

  it('reports an error of the check and goes on with the next note', async () => {
    const errors: unknown[] = [];
    const s = source([
      { id: 'a', path: '/n/a.md', stamp: stamp(1, 1) },
      { id: 'b', path: '/n/b.md', stamp: stamp(1, 1) },
    ]);
    const seen: string[] = [];
    s.checkFile = (id) => {
      seen.push(id);
      return id === 'a' ? Promise.reject(new Error('gone')) : Promise.resolve();
    };
    const watcher = new NoteFileWatcher({ source: s, watchDirectory: fake().watch, onError: (error) => errors.push(error) });
    await watcher.checkAll();
    expect([seen, errors.length], 'both checked, one error reported').toEqual([['a', 'b'], 1]);
    watcher.dispose();
  });

  it('opens nothing and checks nothing after dispose', async () => {
    const s = source([{ id: 'a', path: '/n/a.md', stamp: stamp(1, 1) }]);
    const f = fake();
    const watcher = new NoteFileWatcher({ source: s, watchDirectory: f.watch });
    watcher.start();
    f.fire('/n', 'a.md');
    watcher.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    watcher.refresh();
    expect([s.checked, f.opened.length], 'the queued check never ran and no watcher was opened again').toEqual([[], 1]);
  });
});

describe('NoteFileWatcher with the real file system', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'note-watcher-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const until = async (condition: () => boolean, ms = 3000): Promise<void> => {
    const end = Date.now() + ms;
    while (!condition() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  it('sees an in-place edit, an atomic save by rename and a removal of the file through the directory watch', async () => {
    mkdirSync(join(root, 'n'));
    const path = join(root, 'n', 'a.md');
    writeFileSync(path, 'one');
    const s = source([{ id: 'a', path, stamp: stamp(3, 1) }]);
    const watcher = new NoteFileWatcher({ source: s, debounceMs: 30 });
    watcher.start();
    try {
      // The watch of a directory is live only after the file system's event stream is; write probes until a check arrives.
      for (let probe = 0; probe < 100 && s.checked.length === 0; probe += 1) {
        writeFileSync(path, `probe ${String(probe)}`);
        await until(() => s.checked.length >= 1, 100);
      }
      expect(s.checked.length, 'an edit in place, once the watch is live').toBeGreaterThanOrEqual(1);
      const before = s.checked.length;
      writeFileSync(path, 'two again');
      await until(() => s.checked.length > before);
      expect(s.checked.length, 'a further edit in place').toBeGreaterThan(before);
      const edited = s.checked.length;
      writeFileSync(join(root, 'n', 'a.md.tmp'), 'three');
      renameSync(join(root, 'n', 'a.md.tmp'), path);
      await until(() => s.checked.length > edited);
      expect(s.checked.length, 'an atomic save replaces the file; the watch on the directory still sees it').toBeGreaterThan(edited);
      const afterSave = s.checked.length;
      writeFileSync(path, 'four');
      await until(() => s.checked.length > afterSave);
      expect(s.checked.length, 'a second edit after the atomic save is seen too').toBeGreaterThan(afterSave);
      const afterSecond = s.checked.length;
      rmSync(path);
      await until(() => s.checked.length > afterSecond);
      expect(s.checked.length, 'the removal').toBeGreaterThan(afterSecond);
      expect(s.checked.every((id) => id === 'a'), 'only the note of that file').toBe(true);
    } finally {
      watcher.dispose();
    }
  });
});
