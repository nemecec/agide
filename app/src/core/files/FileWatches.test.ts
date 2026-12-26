import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileWatches, type DirectoryWatcher } from './FileWatches';

class FakeDirectoryWatcher implements DirectoryWatcher {
  readonly open = new Map<string, (name: string | null) => void>();
  readonly opened: string[] = [];
  failFor: string | undefined;

  watch(directory: string, listener: (name: string | null) => void): { close(): void } {
    if (directory === this.failFor) throw new Error('no such directory');
    this.opened.push(directory);
    this.open.set(directory, listener);
    return { close: () => void this.open.delete(directory) };
  }

  fire(directory: string, name: string | null): void {
    this.open.get(directory)?.(name);
  }
}

let watcher: FakeDirectoryWatcher;
let changed: string[];
let watches: FileWatches;

beforeEach(() => {
  vi.useFakeTimers();
  watcher = new FakeDirectoryWatcher();
  changed = [];
  watches = new FileWatches({ watcher, onChange: (token) => changed.push(token), debounceMs: 30 });
});
afterEach(() => {
  watches.dispose();
  vi.useRealTimers();
});

const target = (directory: string, name: string) => () => Promise.resolve({ directory, name });

describe('FileWatches', () => {
  it('watches the parent directory once for every file in it and reports only the file that changed', async () => {
    watches.start('t1', target('/w/src', 'a.ts'));
    watches.start('t2', target('/w/src', 'b.ts'));
    await watches.ready('t1');
    await watches.ready('t2');
    expect(watcher.opened, 'one watcher for two files of one directory').toEqual(['/w/src']);
    watcher.fire('/w/src', 'a.ts');
    await vi.advanceTimersByTimeAsync(40);
    expect(changed, 'only the watcher of the changed name is told').toEqual(['t1']);
  });

  it('tells every watcher of the directory when the event names no file', async () => {
    watches.start('t1', target('/w', 'a.ts'));
    watches.start('t2', target('/w', 'b.ts'));
    await watches.ready('t1');
    await watches.ready('t2');
    watcher.fire('/w', null);
    await vi.advanceTimersByTimeAsync(40);
    expect(changed.sort(), 'both are told').toEqual(['t1', 't2']);
  });

  it('gathers a burst of events into one report after the quiet time', async () => {
    watches.start('t1', target('/w', 'a.ts'));
    await watches.ready('t1');
    for (let index = 0; index < 5; index += 1) {
      watcher.fire('/w', 'a.ts');
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(changed, 'nothing yet: the burst keeps pushing the report back').toEqual([]);
    await vi.advanceTimersByTimeAsync(40);
    expect(changed, 'one report for the burst').toEqual(['t1']);
  });

  it('matches a name in its composed form when the volume reports it decomposed', async () => {
    const composed = 'café.ts';
    watches.start('t1', target('/w', composed));
    await watches.ready('t1');
    watcher.fire('/w', 'café.ts');
    await vi.advanceTimersByTimeAsync(40);
    expect(changed, 'the same name in the other normal form').toEqual(['t1']);
  });

  it('closes the directory watcher with its last file and keeps it while another file needs it', async () => {
    watches.start('t1', target('/w', 'a.ts'));
    watches.start('t2', target('/w', 'b.ts'));
    await watches.ready('t1');
    await watches.ready('t2');
    watches.stop('t1');
    expect(watcher.open.has('/w'), 'still open for the second file').toBe(true);
    watcher.fire('/w', 'a.ts');
    await vi.advanceTimersByTimeAsync(40);
    expect(changed, 'a stopped watch hears nothing').toEqual([]);
    watches.stop('t2');
    watches.stop('unknown');
    expect(watcher.open.has('/w'), 'closed with the last file').toBe(false);
  });

  it('drops a report that was waiting when the watch stopped', async () => {
    watches.start('t1', target('/w', 'a.ts'));
    await watches.ready('t1');
    watcher.fire('/w', 'a.ts');
    watches.stop('t1');
    await vi.advanceTimersByTimeAsync(100);
    expect(changed, 'no report after the stop').toEqual([]);
  });

  it('does not attach a watch that was stopped before its target was found', async () => {
    let resolveTarget: (value: { directory: string; name: string }) => void = () => undefined;
    watches.start('t1', () => new Promise((resolve) => (resolveTarget = resolve)));
    watches.stop('t1');
    resolveTarget({ directory: '/w', name: 'a.ts' });
    await watches.ready('t1');
    expect(watcher.opened, 'nothing was opened').toEqual([]);
  });

  it('attaches nothing when there is no target or the directory cannot be watched, and the others keep working', async () => {
    watches.start('none', () => Promise.resolve(undefined));
    watches.start('broken', () => Promise.reject(new Error('guard failed')));
    watcher.failFor = '/gone';
    watches.start('gone', target('/gone', 'a.ts'));
    watches.start('ok', target('/w', 'a.ts'));
    for (const token of ['none', 'broken', 'gone', 'ok']) await watches.ready(token);
    watcher.fire('/w', 'a.ts');
    await vi.advanceTimersByTimeAsync(40);
    expect(changed, 'the working watch is told').toEqual(['ok']);
  });

  it('leaves pending targets closed after disposal, including a stopped target', async () => {
    const targets: ((value: { directory: string; name: string }) => void)[] = [];
    for (const token of ['pending', 'stopped']) {
      watches.start(token, () => new Promise((resolve) => targets.push(resolve)));
    }
    const ready = Promise.all(['pending', 'stopped'].map((token) => watches.ready(token)));
    watches.stop('stopped');
    watches.dispose();
    for (const resolve of targets) resolve({ directory: '/w', name: 'a.ts' });
    await ready;
    expect(watcher.opened, 'disposal prevents late attachment').toEqual([]);
    watcher.fire('/w', 'a.ts');
    await vi.advanceTimersByTimeAsync(40);
    expect(changed, 'disposed watches stay silent').toEqual([]);
  });

  it('closes every watcher and cancels every report on dispose', async () => {
    watches.start('t1', target('/w', 'a.ts'));
    await watches.ready('t1');
    watcher.fire('/w', 'a.ts');
    watches.dispose();
    await vi.advanceTimersByTimeAsync(100);
    expect({ open: watcher.open.size, changed }, 'closed and silent').toEqual({ open: 0, changed: [] });
  });
});
