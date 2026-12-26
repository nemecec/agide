export interface DirectoryWatch {
  close(): void;
}

/** One non-recursive watch of a directory; the listener gets the name of the entry that changed, or null when the platform names none. */
export interface DirectoryWatcher {
  watch(directory: string, listener: (name: string | null) => void): DirectoryWatch;
}

/** The real directory of a file and the file's name in it. */
export interface WatchTarget {
  readonly directory: string;
  readonly name: string;
}

export interface FileWatchesOptions {
  readonly watcher: DirectoryWatcher;
  /** Called once per burst of events for the token's file. */
  onChange(token: string): void;
  /** Quiet time after the last event of a burst; default 30 ms. */
  readonly debounceMs?: number;
}

interface Entry {
  readonly token: string;
  readonly name: string;
  readonly directory: string;
  timer?: ReturnType<typeof setTimeout>;
}

interface Directory {
  readonly watch: DirectoryWatch;
  readonly entries: Map<string, Entry>;
}

/**
 * The watches of open files (0044 section 4.8, P50): a file is watched through its parent directory with a name filter, since a
 * watch on the file itself stops after an atomic save. One directory watcher serves every file in that directory, event types are
 * ignored, and a burst of events becomes one report. Names are compared in their composed form, since a volume may report them decomposed.
 */
export class FileWatches {
  private disposed = false;
  private readonly directories = new Map<string, Directory>();
  private readonly active = new Map<string, Entry>();
  private readonly stopped = new Set<string>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly debounceMs: number;

  constructor(private readonly options: FileWatchesOptions) {
    this.debounceMs = options.debounceMs ?? 30;
  }

  /** Finds the target and attaches the watch. A target that is not found or a directory that cannot be watched leaves the file unwatched. */
  start(token: string, target: () => Promise<WatchTarget | undefined>): void {
    if (this.disposed) return;
    this.stopped.delete(token);
    this.pending.set(
      token,
      target()
        .then((found) => {
          if (found !== undefined && !this.disposed && !this.stopped.has(token)) this.attach(token, found);
        })
        .catch(() => undefined),
    );
  }

  /** Resolves once `start` has attached the watch or given up. */
  ready(token: string): Promise<void> {
    return this.pending.get(token) ?? Promise.resolve();
  }

  stop(token: string): void {
    this.stopped.add(token);
    const entry = this.active.get(token);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.active.delete(token);
    const directory = this.directories.get(entry.directory);
    directory?.entries.delete(token);
    if (directory !== undefined && directory.entries.size === 0) {
      directory.watch.close();
      this.directories.delete(entry.directory);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const token of [...this.active.keys()]) this.stop(token);
    this.pending.clear();
    this.stopped.clear();
  }

  private attach(token: string, target: WatchTarget): void {
    let directory = this.directories.get(target.directory);
    if (directory === undefined) {
      const entries = new Map<string, Entry>();
      let watch: DirectoryWatch;
      try {
        watch = this.options.watcher.watch(target.directory, (name) => this.heard(entries, name));
      } catch {
        return;
      }
      directory = { watch, entries };
      this.directories.set(target.directory, directory);
    }
    const entry: Entry = { token, name: target.name.normalize('NFC'), directory: target.directory };
    directory.entries.set(token, entry);
    this.active.set(token, entry);
  }

  private heard(entries: ReadonlyMap<string, Entry>, name: string | null): void {
    const heard = name?.normalize('NFC');
    for (const entry of entries.values()) {
      if (heard !== undefined && heard !== entry.name) continue;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => this.options.onChange(entry.token), this.debounceMs);
      entry.timer.unref();
    }
  }
}
