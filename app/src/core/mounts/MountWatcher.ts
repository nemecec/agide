import { stat } from 'node:fs/promises';
import { watch as nodeWatch } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { Unsubscribe } from '../events/EventBus';
import type { MountSettings } from '../notes/settings';
import type { ListingCache } from './ListingCache';
import { isHiddenName, joinMountPath } from './pathRules';
import { HIDDEN_NAMES, type Mount, type MountEntry, type MountEvent, type MountFs, type MountPath, type MountRoot, type TierTimings, type WatchTier } from './types';
import { timingsFor } from './watchTiers';

export interface WatchHandle {
  close(): void;
}

/**
 * Starts a watch on a path. `filename` is relative to the watched path with `/` as separator, `null` when the platform does
 * not say which entry changed. The type of the event is not passed on: it is unreliable (P50).
 */
export type FsWatch = (path: string, options: { readonly recursive: boolean }, listener: (filename: string | null) => void, onError: () => void) => WatchHandle;

export const nodeFsWatch: FsWatch = (path, options, listener, onError) => {
  const watcher = nodeWatch(path, { recursive: options.recursive, persistent: false }, (_type, name) => listener(name === null ? null : name.toString()));
  watcher.on('error', () => {
    watcher.close();
    onError();
  });
  return { close: () => watcher.close() };
};

/** What the watcher needs of the mount service; `SqliteMountService` implements it. */
export interface WatchedMounts {
  all(): Mount[];
  get(id: string): Mount | undefined;
  root(id: string): MountRoot | undefined;
  rescan(id: string): Promise<Mount>;
  checkRoot(id: string): Promise<Mount>;
  adjustEntryCount(id: string, delta: number): void;
  announce(event: MountEvent): void;
  subscribe(listener: (event: MountEvent) => void): Unsubscribe;
}

export interface MountWatcherOptions {
  readonly fileStat?: (path: string) => Promise<{ size: number; mtimeMs: number; ino: number }>;
  readonly mounts: WatchedMounts;
  /** Lists the directories again; the same file system the service lists through. */
  readonly fs: Pick<MountFs, 'list'>;
  readonly cache: ListingCache;
  readonly settings: () => MountSettings;
  readonly watch?: FsWatch;
  /** A failure of a batch, a walk or a watch that could not start; the watcher goes on, since the reconcile finds what a failure missed. */
  readonly onError?: (error: unknown) => void;
}

/** Changed files reported per turn; remaining notifications wait for a later turn. */
const FILE_EVENTS_PER_BATCH = 100;

interface Queue {
  dirs: Set<MountPath>;
  events: number;
  rootNamed: boolean;
  fileNamed: boolean;
  unknown: boolean;
}

const emptyQueue = (): Queue => ({ dirs: new Set(), events: 0, rootNamed: false, fileNamed: false, unknown: false });

interface Watched {
  readonly id: string;
  watching: { readonly path: string; readonly identity: string; readonly handle: WatchHandle } | undefined;
  /** Of a mounted file: its size, time and inode at the last walk or reconcile. It stays while the file is missing, so the file that comes back is compared too. */
  fileStamp: string | undefined;
  pendingFiles: Map<MountPath, string>;
  delivery: ReturnType<typeof setTimeout> | undefined;
  queue: Queue;
  debounce: ReturnType<typeof setTimeout> | undefined;
  maxWait: ReturnType<typeof setTimeout> | undefined;
  reconcile: ReturnType<typeof setInterval> | undefined;
  walk: ReturnType<typeof setInterval> | undefined;
  /** The path a watch could not be started on; a walk tries again, and another path is tried at once. */
  failed: string | undefined;
  /** The tier the intervals were set for. */
  scheduled: WatchTier | undefined;
  /** Batches, reconciles and walks of one mount run one after the other. */
  chain: Promise<void>;
}

const unref = (timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void => {
  (timer as { unref?: () => void }).unref?.();
};

const parentOf = (name: string): MountPath => {
  const cut = name.lastIndexOf('/');
  return cut < 0 ? '' : name.slice(0, cut);
};

/**
 * Whether an entry is unchanged. An entry past the listing limit carries its type only (the guard gives size, time and link
 * target to the shown entries), so these are compared where both listings have them.
 */
const sameEntry = (a: MountEntry, b: MountEntry): boolean =>
  a.type === b.type && (a.size === undefined || b.size === undefined || (a.size === b.size && a.mtimeMs === b.mtimeMs)) && (a.link === undefined || b.link === undefined || a.link === b.link);

/**
 * The watch of the mounts (0044 section 4.8). One recursive `fs.watch` per mounted directory, and one on the parent directory
 * of a mounted file; the event type is ignored and the name is queued. A batch runs after the tier's debounce, or at the
 * latest after its maximum wait, and lists again the cached parent directories it names; a flood lists every cached
 * directory. A reconcile lists the cached directories again at the tier's interval and a walk counts every entry again, so
 * what the watch lost is found. The tier is the service's: the watcher follows its `mount.tier_changed` events.
 */
export class MountWatcher {
  private readonly watched = new Map<string, Watched>();
  /** The chains of the mounts that left the map; `stop` waits for them. */
  private readonly leaving = new Set<Promise<void>>();
  private readonly watch: FsWatch;
  private off: Unsubscribe | undefined;

  constructor(private readonly options: MountWatcherOptions) {
    this.watch = options.watch ?? nodeFsWatch;
  }

  /** Starts watching every mount and follows the service's events. */
  start(): void {
    for (const mount of this.options.mounts.all()) this.track(mount.id);
  }

  /** A mount that was just created. The first walk sets its count and tier. */
  track(id: string): void {
    this.off ??= this.options.mounts.subscribe((event) => this.onServiceEvent(event));
    if (this.watched.has(id)) return;
    const watched: Watched = { id, watching: undefined, fileStamp: undefined, pendingFiles: new Map(), delivery: undefined, queue: emptyQueue(), debounce: undefined, maxWait: undefined, reconcile: undefined, walk: undefined, failed: undefined, scheduled: undefined, chain: Promise.resolve() };
    this.watched.set(id, watched);
    this.sync(watched);
    this.enqueue(watched, () => this.walk(watched));
  }

  /** The window gained focus or the Mac woke: a `live` mount walks fully, a `relaxed` one lists its cached directories again. */
  refresh(): void {
    for (const watched of this.watched.values()) {
      const tier = this.options.mounts.get(watched.id)?.watchTier;
      this.enqueue(watched, () => (tier === 'live' ? this.walk(watched) : this.reconcile(watched)));
    }
  }

  /** Resolves when everything queued so far has run; for tests and for a clean stop. */
  async idle(): Promise<void> {
    await Promise.all([...this.watched.values()].map((watched) => watched.chain));
  }

  /** Closes every watch and every timer; resolves when the work that was running has ended. */
  async stop(): Promise<void> {
    this.off?.();
    this.off = undefined;
    for (const id of [...this.watched.keys()]) this.untrack(id);
    await Promise.all([...this.leaving]);
  }

  // Following the service

  private onServiceEvent(event: MountEvent): void {
    if (event.type === 'mount.removed') {
      this.untrack(event.mountId);
      return;
    }
    const watched = this.watched.get(event.mountId);
    if (watched === undefined) return;
    if (event.type === 'mount.settings_changed') this.enqueue(watched, () => this.walk(watched));
    if (event.type === 'mount.state_changed' || event.type === 'mount.tier_changed' || event.type === 'mount.entries_changed' || event.type === 'mount.settings_changed') this.sync(watched);
  }

  /** Whether the watcher follows this mount: work queued before a stop or a removal ends without opening a watch or setting a timer. */
  private tracked(watched: Watched): boolean {
    return this.watched.get(watched.id) === watched;
  }

  private untrack(id: string): void {
    const watched = this.watched.get(id);
    if (watched === undefined) return;
    this.closeWatch(watched);
    this.clearQueueTimers(watched);
    this.clearSchedule(watched);
    if (watched.delivery !== undefined) clearTimeout(watched.delivery);
    watched.pendingFiles.clear();
    this.options.cache.clear(id);
    this.watched.delete(id);
    const chain = watched.chain;
    this.leaving.add(chain);
    void chain.then(() => this.leaving.delete(chain));
  }

  /** Makes the watch and the intervals fit the mount as it is now: its state, its path and its tier. */
  private sync(watched: Watched): void {
    if (!this.tracked(watched)) return;
    const mount = this.options.mounts.get(watched.id);
    if (mount === undefined) return;
    if (mount.state !== 'ok') {
      this.closeWatch(watched);
      watched.failed = undefined;
      this.clearQueueTimers(watched);
      watched.queue = emptyQueue();
      this.schedule(watched, mount.watchTier);
      return;
    }
    const target = mount.kind === 'directory' ? mount.realPath : dirname(mount.realPath);
    const identity = `${mount.kind}:${mount.realPath}`;
    if (watched.watching?.identity !== identity && watched.failed !== identity) {
      const reopened = watched.watching === undefined;
      this.closeWatch(watched);
      this.openWatch(watched, mount, target);
      if (reopened && watched.watching !== undefined && watched.scheduled !== undefined) this.options.mounts.announce({ type: 'mount.entries_changed', mountId: watched.id, directories: [''] });
    }
    this.schedule(watched, mount.watchTier);
  }

  private openWatch(watched: Watched, mount: Mount, target: string): void {
    const recursive = mount.kind === 'directory';
    const fileName = basename(mount.realPath);
    try {
      const handle = this.watch(
        target,
        { recursive },
        (filename) => (recursive ? this.onDirectoryEvent(watched, mount.realPath, filename) : this.onFileEvent(watched, fileName, filename)),
        () => this.onWatchError(watched),
      );
      watched.watching = { path: target, identity: `${mount.kind}:${mount.realPath}`, handle };
      watched.failed = undefined;
    } catch (error) {
      watched.failed = `${mount.kind}:${mount.realPath}`;
      this.options.onError?.(error);
    }
  }

  private closeWatch(watched: Watched): void {
    watched.watching?.handle.close();
    watched.watching = undefined;
  }

  private onWatchError(watched: Watched): void {
    watched.watching = undefined;
    this.enqueue(watched, async () => {
      await this.options.mounts.checkRoot(watched.id);
      this.sync(watched);
    });
  }

  // Events and batches

  private onDirectoryEvent(watched: Watched, realPath: string, filename: string | null): void {
    const queue = watched.queue;
    if (filename === null) queue.unknown = true;
    else {
      const name = filename.replace(/\/+$/u, '');
      // macOS names the root by its base name, Linux by an empty name.
      if (name === '' || name === basename(realPath)) queue.rootNamed = true;
      else if (!this.options.mounts.get(watched.id)?.showHidden && name.split('/').some(isHiddenName)) return;
      queue.dirs.add(parentOf(name));
    }
    queue.events += 1;
    this.arm(watched);
  }

  private onFileEvent(watched: Watched, fileName: string, filename: string | null): void {
    if (filename !== null && filename !== fileName) return;
    watched.queue.fileNamed = true;
    watched.queue.events += 1;
    this.arm(watched);
  }

  private timings(watched: Watched): TierTimings {
    const tier = this.options.mounts.get(watched.id)?.watchTier ?? 'relaxed';
    return timingsFor(tier, this.options.settings().watch);
  }

  private arm(watched: Watched): void {
    const timings = this.timings(watched);
    if (watched.debounce !== undefined) clearTimeout(watched.debounce);
    watched.debounce = setTimeout(() => this.flush(watched), timings.debounceMs);
    unref(watched.debounce);
    if (watched.maxWait === undefined) {
      watched.maxWait = setTimeout(() => this.flush(watched), timings.maxWaitMs);
      unref(watched.maxWait);
    }
  }

  private clearQueueTimers(watched: Watched): void {
    if (watched.debounce !== undefined) clearTimeout(watched.debounce);
    if (watched.maxWait !== undefined) clearTimeout(watched.maxWait);
    watched.debounce = undefined;
    watched.maxWait = undefined;
  }

  private flush(watched: Watched): void {
    this.clearQueueTimers(watched);
    const queue = watched.queue;
    watched.queue = emptyQueue();
    this.enqueue(watched, () => this.batch(watched, queue));
  }

  private enqueue(watched: Watched, work: () => Promise<void>): void {
    watched.chain = watched.chain.then(work).catch((error: unknown) => this.options.onError?.(error));
  }

  private async batch(watched: Watched, queue: Queue): Promise<void> {
    let mount = this.options.mounts.get(watched.id);
    if (mount === undefined) return;
    if (queue.rootNamed || mount.kind === 'file') mount = await this.options.mounts.checkRoot(watched.id);
    if (mount.state !== 'ok') return;
    if (mount.kind === 'file') {
      this.options.mounts.announce({ type: 'mount.file_changed', mountId: watched.id, path: '' });
      return;
    }
    const cached = this.options.cache.directories(watched.id);
    const flood = queue.unknown || queue.events > this.options.settings().rescanEventThreshold;
    await this.relist(watched, flood ? cached : cached.filter((directory) => queue.dirs.has(directory)), true);
  }

  // Comparing with the cache

  private async reconcile(watched: Watched): Promise<void> {
    await this.relist(watched, this.options.cache.directories(watched.id), true);
  }

  /** The walk sets the count itself, so the listings it compares are not counted again. */
  private async walk(watched: Watched): Promise<void> {
    await this.options.mounts.rescan(watched.id);
    this.sync(watched);
    await this.relist(watched, this.options.cache.directories(watched.id), false);
  }

  /** Lists each directory again, compares it with the cache and announces what differs; the entry count follows when `count` is set. */
  private async relist(watched: Watched, directories: readonly MountPath[], count: boolean): Promise<void> {
    const { mounts, fs, cache } = this.options;
    let mount = mounts.get(watched.id);
    if (mount === undefined || !this.tracked(watched)) return;
    if (mount.kind === 'file') {
      const checked = await mounts.checkRoot(watched.id);
      if (checked.state !== 'ok') return;
      const { size, mtimeMs, ino } = await (this.options.fileStat ?? stat)(checked.realPath);
      if (!this.tracked(watched) || mounts.get(watched.id)?.realPath !== checked.realPath) return;
      const stamp = `${size}:${mtimeMs}:${ino}`;
      const previous = watched.fileStamp;
      watched.fileStamp = stamp;
      if (previous !== undefined && previous !== stamp) mounts.announce({ type: 'mount.file_changed', mountId: watched.id, path: '' });
      return;
    }
    if (mount.state !== 'ok') return;
    const changed: MountPath[] = [];
    const files: MountPath[] = [];
    const drop = (directory: MountPath): void => {
      for (const cached of cache.directories(watched.id)) {
        if (directory !== '' && cached !== directory && !cached.startsWith(`${directory}/`)) continue;
        for (const entry of cache.get(watched.id, cached)?.values() ?? []) {
          if (entry.type !== 'directory' && (mount?.showHidden || !entry.hidden)) files.push(joinMountPath(cached, entry.name));
        }
      }
      cache.drop(watched.id, directory);
    };
    let delta = 0;
    for (const directory of directories) {
      const root = mounts.root(watched.id);
      const before = cache.get(watched.id, directory);
      if (root === undefined || before === undefined) continue;
      const listed = await fs.list(root, directory);
      const current = mounts.root(watched.id);
      if (current?.realPath !== root.realPath || current.device !== root.device || current.inode !== root.inode) return;
      if (!listed.ok) {
        if (directory === '') {
          mount = await mounts.checkRoot(watched.id);
          if (mount.state !== 'ok') return;
        }
        delta -= this.countable(before.values(), mount.showHidden);
        drop(directory);
        changed.push(directory);
        continue;
      }
      const after = new Map(listed.entries.map((entry) => [entry.name, entry]));
      const visible = (entry: MountEntry): boolean => mount?.showHidden === true || !entry.hidden;
      let differs = false;
      for (const [name, entry] of after) {
        const old = before.get(name);
        if (old !== undefined && sameEntry(old, entry)) continue;
        if (old === undefined) delta += this.countable([entry], mount.showHidden);
        if (visible(entry)) {
          differs = true;
          if (old !== undefined && entry.type !== 'directory') files.push(joinMountPath(directory, name));
        }
      }
      for (const [name, entry] of before) {
        if (after.has(name)) continue;
        delta -= this.countable([entry], mount.showHidden);
        if (entry.type === 'directory') drop(joinMountPath(directory, name));
        if (visible(entry)) {
          differs = true;
          if (entry.type !== 'directory') files.push(joinMountPath(directory, name));
        }
      }
      cache.set(watched.id, directory, listed.entries);
      if (differs) changed.push(directory);
    }
    const root = mounts.root(watched.id);
    if (count && delta !== 0) mounts.adjustEntryCount(watched.id, delta);
    if (changed.length > 0) mounts.announce({ type: 'mount.entries_changed', mountId: watched.id, directories: changed });
    if (root !== undefined) {
      for (const path of files) watched.pendingFiles.set(path, this.rootIdentity(root));
      if (watched.delivery === undefined) this.deliverFiles(watched);
    }
  }

  private rootIdentity(root: MountRoot): string {
    return JSON.stringify([root.realPath, root.device, root.inode]);
  }

  private deliverFiles(watched: Watched): void {
    if (!this.tracked(watched)) return;
    const { mounts } = this.options;
    let processed = 0;
    for (const [path, identity] of watched.pendingFiles) {
      if (processed >= FILE_EVENTS_PER_BATCH) break;
      processed += 1;
      watched.pendingFiles.delete(path);
      const root = mounts.root(watched.id);
      if (!this.tracked(watched)) return;
      if (root !== undefined && mounts.get(watched.id)?.state === 'ok' && this.rootIdentity(root) === identity) {
        mounts.announce({ type: 'mount.file_changed', mountId: watched.id, path });
      }
    }
    if (watched.pendingFiles.size > 0) {
      watched.delivery = setTimeout(() => {
        watched.delivery = undefined;
        this.deliverFiles(watched);
      }, 0);
      unref(watched.delivery);
    }
  }

  /** What the walk counts of these entries: the fixed hidden list is left out while hidden files are off. */
  private countable(entries: Iterable<MountEntry>, showHidden: boolean): number {
    let count = 0;
    for (const entry of entries) if (showHidden || !HIDDEN_NAMES.includes(entry.name)) count += 1;
    return count;
  }

  // Intervals

  /** The reconcile and the walk of the tier. In the `live` tier they coincide, so the walk, which reconciles too, is the only one. */
  private schedule(watched: Watched, tier: WatchTier): void {
    if (watched.scheduled === tier) return;
    this.clearSchedule(watched);
    watched.scheduled = tier;
    const timings = timingsFor(tier, this.options.settings().watch);
    if (timings.reconcileSeconds < timings.walkSeconds) {
      watched.reconcile = setInterval(() => this.enqueue(watched, () => this.reconcile(watched)), timings.reconcileSeconds * 1000);
      unref(watched.reconcile);
    }
    watched.walk = setInterval(
      () =>
        this.enqueue(watched, () => {
          watched.failed = undefined;
          return this.walk(watched);
        }),
      timings.walkSeconds * 1000,
    );
    unref(watched.walk);
  }

  private clearSchedule(watched: Watched): void {
    if (watched.reconcile !== undefined) clearInterval(watched.reconcile);
    if (watched.walk !== undefined) clearInterval(watched.walk);
    watched.reconcile = undefined;
    watched.walk = undefined;
    watched.scheduled = undefined;
  }
}
