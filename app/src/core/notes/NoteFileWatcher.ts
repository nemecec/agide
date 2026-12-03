import { watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { Unsubscribe } from '../events/EventBus';
import type { NoteEvent, NoteFileStamp } from './types';

/**
 * The watcher of file notes (0044 section 4.7): one non-recursive `fs.watch` per distinct parent directory of the file
 * notes, filtered by name, since a watcher on a file stops after an atomic save (P50). A change asks the service to
 * `checkFile` the notes it names after a short quiet time. Events are lost in bursts, so a slow reconcile compares the
 * size and modification time of every file with the stored stamp, and the window's focus and the wake of the Mac
 * check every file note. A directory that cannot be watched (it is gone, or not readable) is retried at each reconcile and
 * at each change of the notes, and its failure is reported once until a watch opens again.
 */

/** What the watcher needs of the notes service. */
export interface FileNoteSource {
  fileNotes(): readonly { readonly id: string; readonly path: string; readonly stamp: NoteFileStamp }[];
  checkFile(id: string): Promise<unknown>;
  subscribe(listener: (event: NoteEvent) => void): Unsubscribe;
}

export type WatchDirectory = (directory: string, listener: (filename: string | null) => void, onError: () => void) => { close(): void };

export interface NoteFileWatcherOptions {
  readonly source: FileNoteSource;
  readonly debounceMs?: number;
  readonly reconcileSeconds?: number;
  /** The `fs.watch` of a directory; the tests pass a fake. */
  readonly watchDirectory?: WatchDirectory;
  readonly stat?: (path: string) => Promise<{ readonly size: number; readonly mtimeMs: number } | undefined>;
  readonly onError?: (error: unknown) => void;
}

const nodeWatch: WatchDirectory = (directory, listener, onError) => {
  const watcher: FSWatcher = watch(directory, { persistent: false }, (_event, filename) => listener(filename === null ? null : String(filename)));
  watcher.on('error', onError);
  return watcher;
};

const nodeStat = async (path: string): Promise<{ size: number; mtimeMs: number } | undefined> => {
  try {
    const found = await stat(path);
    return { size: found.size, mtimeMs: found.mtimeMs };
  } catch {
    return undefined;
  }
};

export class NoteFileWatcher {
  private readonly watchers = new Map<string, { close(): void }>();
  private readonly queued = new Set<string>();
  /** The directories whose watch could not be opened, so a retry at every reconcile reports the failure once. */
  private readonly failed = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private off: Unsubscribe | undefined;
  private running: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: NoteFileWatcherOptions) {}

  start(): void {
    this.refresh();
    this.off = this.options.source.subscribe((event) => {
      if (event.type === 'note.meta_changed' || event.type === 'note.removed') this.refresh();
    });
    this.reconcileTimer = setInterval(() => void this.reconcile(), (this.options.reconcileSeconds ?? 30) * 1000);
    this.reconcileTimer.unref();
  }

  /** The directories that hold file notes get a watcher; the others lose theirs. */
  refresh(): void {
    if (this.disposed) return;
    const wanted = new Set(this.options.source.fileNotes().map((note) => dirname(note.path)));
    for (const [directory, watcher] of this.watchers) {
      if (wanted.has(directory)) continue;
      watcher.close();
      this.watchers.delete(directory);
    }
    for (const directory of this.failed) if (!wanted.has(directory)) this.failed.delete(directory);
    const open = this.options.watchDirectory ?? nodeWatch;
    for (const directory of wanted) {
      if (this.watchers.has(directory)) continue;
      try {
        this.watchers.set(
          directory,
          open(
            directory,
            (filename) => this.changed(directory, filename),
            () => this.lose(directory),
          ),
        );
        this.failed.delete(directory);
      } catch (error) {
        if (!this.failed.has(directory)) this.options.onError?.(error);
        this.failed.add(directory);
      }
    }
  }

  /** Window focus and wake: every file note is compared with its file. */
  async checkAll(): Promise<void> {
    for (const note of this.options.source.fileNotes()) this.queued.add(note.id);
    await this.flush();
  }

  /** The directories under watch, for the tests. */
  watched(): string[] {
    return [...this.watchers.keys()].sort();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.off?.();
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.queued.clear();
  }

  private lose(directory: string): void {
    this.watchers.get(directory)?.close();
    this.watchers.delete(directory);
  }

  private changed(directory: string, filename: string | null): void {
    for (const note of this.options.source.fileNotes()) {
      if (dirname(note.path) === directory && (filename === null || basename(note.path) === filename)) this.queued.add(note.id);
    }
    if (this.queued.size === 0 || this.timer) return;
    this.timer = setTimeout(() => void this.flush(), this.options.debounceMs ?? 100);
    this.timer.unref();
  }

  private async reconcile(): Promise<void> {
    this.refresh();
    const compare = this.options.stat ?? nodeStat;
    for (const note of this.options.source.fileNotes()) {
      const found = await compare(note.path);
      if (found === undefined || found.size !== note.stamp.size || found.mtimeMs !== note.stamp.mtimeMs) this.queued.add(note.id);
    }
    await this.flush();
  }

  private flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const ids = [...this.queued];
    this.queued.clear();
    this.running = this.running.then(async () => {
      for (const id of ids) {
        if (this.disposed) return;
        try {
          await this.options.source.checkFile(id);
        } catch (error) {
          this.options.onError?.(error);
        }
      }
    });
    return this.running;
  }
}
