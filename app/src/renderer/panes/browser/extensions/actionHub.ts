import { browserActionApi, type BrowserActionApi, type BrowserActionState } from '../extensionActionsApi';

/** After a read finishes, announcements of the library are taken as the echo of that read for this long. */
const QUIET_MS = 50;
/** A partition is read again this often, for a change that an announcement did not bring. */
const POLL_MS = 2000;

interface Entry {
  state: BrowserActionState | undefined;
  readonly listeners: Set<() => void>;
}

/**
 * The toolbar state of every partition that a pane shows, shared by all panes. The library's preload fires `update` for every
 * `getState` call as well as for every change, and the event does not say which partition it is about; so the hub never uses the
 * event's state. An announcement only asks for a new read of each observed partition, and an announcement that arrives while a
 * read runs, or just after one, is the echo of that read and is ignored. Without this the reads would answer each other forever.
 */
export class ActionHub {
  private readonly entries = new Map<string, Entry>();
  private readonly reading = new Map<string, Promise<void>>();
  private active: BrowserActionApi | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private settledAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly getApi: () => BrowserActionApi | undefined = browserActionApi,
    private readonly now: () => number = Date.now,
  ) {}

  /** Starts observing the partition, and reads it, when the first listener comes. Returns the function that removes this listener. */
  subscribe(partition: string, listener: () => void): () => void {
    let entry = this.entries.get(partition);
    const first = entry === undefined;
    if (entry === undefined) {
      entry = { state: undefined, listeners: new Set() };
      this.entries.set(partition, entry);
    }
    entry.listeners.add(listener);
    if (first) this.start(partition);
    return () => this.leave(partition, listener);
  }

  snapshot(partition: string): BrowserActionState | undefined {
    return this.entries.get(partition)?.state;
  }

  private start(partition: string): void {
    const api = this.getApi();
    if (api === undefined) return;
    if (this.active === undefined) {
      this.active = api;
      api.addEventListener('update', this.onUpdate);
      this.timer = setInterval(() => this.readAll(), POLL_MS);
    }
    api.addObserver(partition);
    void this.read(partition);
  }

  private leave(partition: string, listener: () => void): void {
    const entry = this.entries.get(partition);
    if (entry === undefined) return;
    entry.listeners.delete(listener);
    if (entry.listeners.size > 0) return;
    this.entries.delete(partition);
    this.active?.removeObserver(partition);
    if (this.entries.size === 0 && this.active !== undefined) {
      this.active.removeEventListener('update', this.onUpdate);
      this.active = undefined;
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private readonly onUpdate = (): void => {
    if (this.reading.size > 0 || this.now() - this.settledAt < QUIET_MS) return;
    this.readAll();
  };

  private readAll(): void {
    for (const partition of this.entries.keys()) void this.read(partition);
  }

  private read(partition: string): Promise<void> {
    const running = this.reading.get(partition);
    if (running !== undefined) return running;
    const api = this.active ?? this.getApi();
    if (api === undefined) return Promise.resolve();
    const done = Promise.resolve()
      .then(() => api.getState(partition))
      .then(
        (state) => this.accept(partition, state),
        () => undefined,
      )
      .finally(() => {
        this.reading.delete(partition);
        this.settledAt = this.now();
      });
    this.reading.set(partition, done);
    return done;
  }

  private accept(partition: string, state: BrowserActionState): void {
    const entry = this.entries.get(partition);
    if (entry === undefined || JSON.stringify(entry.state) === JSON.stringify(state)) return;
    entry.state = state;
    for (const listener of entry.listeners) listener();
  }
}

/** The hub of the app window. */
export const actionHub = new ActionHub();
