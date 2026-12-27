import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_NOTES_SETTINGS, type MountSettings } from '../notes/settings';
import { openStore, type Database } from '../store/Store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { InMemoryMountFs } from './InMemoryMountFs';
import { ListingCache } from './ListingCache';
import { MountWatcher, type FsWatch } from './MountWatcher';
import { SqliteMountService } from './SqliteMountService';
import type { Mount, MountEvent, MountFs, MountRoot } from './types';

interface FakeWatch {
  readonly path: string;
  readonly recursive: boolean;
  closed: boolean;
  readonly emit: (name: string | null) => void;
  readonly fail: () => void;
}

interface Rig {
  readonly fs: InMemoryMountFs;
  readonly service: SqliteMountService;
  readonly watcher: MountWatcher;
  readonly watches: FakeWatch[];
  readonly events: MountEvent[];
  readonly settings: { -readonly [K in keyof MountSettings]: MountSettings[K] };
  readonly listed: string[];
  /** Names the watcher's listings give without size, time and link target, as the guard does past the listing limit. */
  readonly typeOnly: Set<string>;
  readonly errors: unknown[];
  readonly folderId: string;
  readonly tree: SqliteTreeService;
  readonly db: Database;
  open(path: string): Promise<Mount>;
  /** Names of the events of one type, in order. */
  of(type: MountEvent['type']): MountEvent[];
}

const live = DEFAULT_NOTES_SETTINGS.mounts.watch.live;
const relaxed = DEFAULT_NOTES_SETTINGS.mounts.watch.relaxed;
let rig: Rig;

function build(options: { failWatch?: boolean } = {}): Rig {
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Home' });
  const fs = new InMemoryMountFs();
  const settings: { -readonly [K in keyof MountSettings]: MountSettings[K] } = { ...DEFAULT_NOTES_SETTINGS.mounts };
  const cache = new ListingCache();
  const listed: string[] = [];
  const typeOnly = new Set<string>();
  const counting: Pick<MountFs, 'list'> = {
    list: async (root: MountRoot, path: string) => {
      listed.push(`${root.realPath}:${path}`);
      const result = await fs.list(root, path);
      if (!result.ok) return result;
      return { ok: true, entries: result.entries.map((entry) => (typeOnly.has(entry.name) ? { name: entry.name, path: entry.path, type: entry.type, hidden: entry.hidden } : entry)) };
    },
  };
  const service = new SqliteMountService({ db, tree, fs, settings: () => settings, layout: () => ({ home: '/home/ann', protectedPaths: [], fileNoteDirs: [] }), cache });
  const watches: FakeWatch[] = [];
  const errors: unknown[] = [];
  const watch: FsWatch = (path, watchOptions, listener, onError) => {
    if (options.failWatch) throw new Error('no watch');
    const entry: FakeWatch = { path, recursive: watchOptions.recursive, closed: false, emit: listener, fail: onError };
    watches.push(entry);
    return { close: () => void (entry.closed = true) };
  };
  const watcher = new MountWatcher({ fileStat: async path => {
    const identity = await fs.identity(path);
    if (!identity) throw new Error('missing');
    const read = await fs.readText({ ...identity, showHidden: true }, '', 1000000);
    if (!read.ok) throw new Error(read.reason);
    return { size: read.size, mtimeMs: read.mtimeMs, ino: identity.inode };
  }, mounts: service, fs: counting, cache, settings: () => settings, watch, onError: (error) => void errors.push(error) });
  const events: MountEvent[] = [];
  service.subscribe((event) => events.push(event));
  return {
    fs,
    service,
    watcher,
    watches,
    events,
    settings,
    listed,
    typeOnly,
    errors,
    folderId: folder.id,
    tree,
    db,
    open: async (path) => {
      const mount = await service.create({ parentId: folder.id, path });
      watcher.track(mount.id);
      await watcher.idle();
      return service.get(mount.id) as Mount;
    },
    of: (type) => events.filter((event) => event.type === type),
  };
}

const settle = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms);
  await rig.watcher.idle();
};

const ui = { kind: 'ui' } as const;
const listRoot = async (mount: Mount, path = ''): Promise<string[]> => (await rig.service.listDir(mount.id, path, ui)).entries.map((entry) => entry.name);

beforeEach(() => {
  vi.useFakeTimers();
  rig = build();
});
afterEach(async () => {
  await rig.watcher.stop();
  rig.service.dispose();
  rig.db.close();
  vi.useRealTimers();
});

describe('MountWatcher batches', () => {
  it('opens a recursive watch on a mounted directory and walks it once at the start, announcing the first count', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    expect(rig.watches.map((entry) => [entry.path, entry.recursive]), 'one recursive watch on the root').toEqual([[root, true]]);
    expect(mount, 'the first walk set the count and the tier').toMatchObject({ entryCount: 1, watchTier: 'live' });
    expect(rig.of('mount.tier_changed'), 'the first count is announced').toHaveLength(1);
  });

  it('gathers the events of a burst into one batch after the quiet time of the live tier, and not before', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.fs.file(`${root}/b.md`, 'b');
    rig.fs.file(`${root}/c.md`, 'c');
    rig.watches[0]?.emit('b.md');
    await settle(10);
    rig.watches[0]?.emit('c.md');
    await settle(live.debounceMs - 1);
    expect(rig.of('mount.entries_changed'), 'still inside the quiet time').toEqual([]);
    await settle(1);
    expect(rig.of('mount.entries_changed'), 'one event for the whole burst').toEqual([{ type: 'mount.entries_changed', mountId: mount.id, directories: [''] }]);
    expect(rig.service.get(mount.id)?.entryCount, 'the count followed the two new files').toBe(3);
  });

  it('runs a batch at the latest after the maximum wait while events keep coming', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.fs.file(`${root}/b.md`, 'b');
    for (let elapsed = 0; elapsed < live.maxWaitMs - 20; elapsed += 20) {
      rig.watches[0]?.emit('b.md');
      await settle(20);
    }
    expect(rig.of('mount.entries_changed'), 'the quiet time never passed, the maximum wait has not either').toEqual([]);
    rig.watches[0]?.emit('b.md');
    await settle(20);
    expect(rig.of('mount.entries_changed').length, 'the batch ran at the maximum wait').toBe(1);
  });

  it('uses the longer timings of the relaxed tier for a large mount', async () => {
    rig.settings.watch = { ...rig.settings.watch, liveMaxEntries: 10 };
    const root = rig.fs.root('large');
    for (let n = 0; n < 12; n += 1) rig.fs.file(`${root}/f${String(n)}.md`, 'x');
    const mount = await rig.open(root);
    expect(mount.watchTier, 'above the limit').toBe('relaxed');
    await listRoot(mount);
    rig.fs.file(`${root}/new.md`, 'x');
    rig.watches[0]?.emit('new.md');
    await settle(relaxed.debounceMs - 1);
    expect(rig.of('mount.entries_changed'), 'inside the longer quiet time').toEqual([]);
    await settle(1);
    expect(rig.of('mount.entries_changed').length, 'after it').toBe(1);
    rig.fs.file(`${root}/another.md`, 'x');
    for (let elapsed = 0; elapsed < relaxed.maxWaitMs - 200; elapsed += 200) {
      rig.watches[0]?.emit('another.md');
      await settle(200);
    }
    expect(rig.of('mount.entries_changed').length, 'a stream of events waits for the longer maximum').toBe(1);
    rig.watches[0]?.emit('another.md');
    await settle(200);
    expect(rig.of('mount.entries_changed').length, 'and runs at it').toBe(2);
  });

  it('lists again only the cached directories that the batch names, and none for a directory nobody listed', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/docs/a.md`, 'a');
    rig.fs.file(`${root}/other/b.md`, 'b');
    const mount = await rig.open(root);
    await listRoot(mount, 'docs');
    rig.listed.length = 0;
    rig.fs.file(`${root}/other/c.md`, 'c');
    rig.watches[0]?.emit('other/c.md');
    await settle(live.debounceMs);
    expect(rig.listed, 'the directory of the event was never listed by the view: nothing is listed again').toEqual([]);
    rig.fs.file(`${root}/docs/d.md`, 'd');
    rig.watches[0]?.emit('docs/d.md');
    await settle(live.debounceMs);
    expect(rig.listed, 'the cached directory is listed again').toEqual([`${root}:docs`]);
    expect(rig.of('mount.entries_changed'), 'and announced with its path').toEqual([{ type: 'mount.entries_changed', mountId: mount.id, directories: ['docs'] }]);
  });

  it('announces the directories that differ and the files that changed or went, and nothing when the listing is the same', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    rig.fs.file(`${root}/gone.md`, 'g');
    rig.fs.dir(`${root}/dir`);
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.watches[0]?.emit('a.md');
    await settle(live.debounceMs);
    expect(rig.of('mount.entries_changed'), 'an event for an unchanged listing is no change').toEqual([]);
    rig.fs.write(`${root}/a.md`, 'a changed');
    rig.fs.remove(`${root}/gone.md`);
    rig.fs.remove(`${root}/dir`);
    rig.watches[0]?.emit('a.md');
    rig.watches[0]?.emit('gone.md');
    rig.watches[0]?.emit('dir');
    await settle(live.debounceMs);
    expect(rig.of('mount.entries_changed'), 'the root differs').toEqual([{ type: 'mount.entries_changed', mountId: mount.id, directories: [''] }]);
    expect(rig.of('mount.file_changed').map((event) => (event.type === 'mount.file_changed' ? event.path : '')).sort(), 'a changed file and a removed one, not the directory').toEqual(['a.md', 'gone.md']);
    expect(rig.service.get(mount.id)?.entryCount, 'two entries went').toBe(1);
  });

  it('takes an entry that lost or regained its size past the listing limit for no change, and a changed size for one', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    rig.fs.file(`${root}/b.md`, 'b');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.typeOnly.add('b.md');
    rig.watches[0]?.emit('b.md');
    await settle(live.debounceMs);
    rig.typeOnly.delete('b.md');
    rig.watches[0]?.emit('b.md');
    await settle(live.debounceMs);
    expect([...rig.of('mount.entries_changed'), ...rig.of('mount.file_changed')], 'an entry with and without its size is the same entry').toEqual([]);
    rig.fs.write(`${root}/a.md`, 'a longer text');
    rig.watches[0]?.emit('a.md');
    await settle(live.debounceMs);
    expect(rig.of('mount.file_changed'), 'a file whose size changed').toEqual([{ type: 'mount.file_changed', mountId: mount.id, path: 'a.md' }]);
  });

  it('lists every cached directory again after a flood of events and counts what the batch added', async () => {
    rig.settings.rescanEventThreshold = 10;
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a/x.md`, 'x');
    rig.fs.file(`${root}/b/y.md`, 'y');
    const mount = await rig.open(root);
    await listRoot(mount, 'a');
    await listRoot(mount, 'b');
    rig.listed.length = 0;
    rig.fs.file(`${root}/b/z.md`, 'z');
    for (let n = 0; n < 11; n += 1) rig.watches[0]?.emit('a/x.md');
    await settle(live.debounceMs);
    expect([...rig.listed].sort(), 'both cached directories are listed again').toEqual([`${root}:a`, `${root}:b`]);
    expect(rig.of('mount.entries_changed'), 'the one that differs is announced').toEqual([{ type: 'mount.entries_changed', mountId: mount.id, directories: ['b'] }]);
    rig.listed.length = 0;
    for (let n = 0; n < 10; n += 1) rig.watches[0]?.emit('a/x.md');
    await settle(live.debounceMs);
    expect(rig.listed, 'a batch at the threshold lists only the directories it names').toEqual([`${root}:a`]);
    rig.listed.length = 0;
    rig.watches[0]?.emit(null);
    await settle(live.debounceMs);
    expect(rig.listed.length, 'an event without a name lists every cached directory').toBe(2);
  });

  it('switches the tier with the hysteresis as batches add and remove entries, and announces each change', async () => {
    rig.settings.watch = { ...rig.settings.watch, liveMaxEntries: 10 };
    const root = rig.fs.root('vault');
    for (let n = 0; n < 9; n += 1) rig.fs.file(`${root}/f${String(n)}.md`, 'x');
    const mount = await rig.open(root);
    expect(mount, 'nine entries').toMatchObject({ entryCount: 9, watchTier: 'live' });
    await listRoot(mount);
    rig.fs.file(`${root}/n1.md`, 'x');
    rig.fs.file(`${root}/n2.md`, 'x');
    rig.watches[0]?.emit('n1.md');
    await settle(live.debounceMs);
    expect(rig.service.get(mount.id), 'eleven entries are above the limit').toMatchObject({ entryCount: 11, watchTier: 'relaxed' });
    rig.fs.remove(`${root}/n1.md`);
    rig.fs.remove(`${root}/n2.md`);
    rig.watches[0]?.emit('n1.md');
    await settle(relaxed.debounceMs);
    expect(rig.service.get(mount.id), 'nine are not below 90 percent of the limit').toMatchObject({ entryCount: 9, watchTier: 'relaxed' });
    rig.fs.remove(`${root}/f0.md`);
    rig.watches[0]?.emit('f0.md');
    await settle(relaxed.debounceMs);
    expect(rig.service.get(mount.id), 'eight are').toMatchObject({ entryCount: 8, watchTier: 'live' });
    expect(rig.of('mount.tier_changed').map((event) => (event.type === 'mount.tier_changed' ? [event.tier, event.entryCount] : [])), 'announced with the count').toEqual([['live', 9], ['relaxed', 11], ['live', 8]]);
  });

  it('leaves out the entries of the fixed hidden list from the count of a batch while hidden files are off', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.fs.file(`${root}/.git`, 'x');
    rig.fs.file(`${root}/.dotfile`, 'x');
    rig.fs.file(`${root}/b.md`, 'b');
    rig.watches[0]?.emit('b.md');
    await settle(live.debounceMs);
    expect(rig.service.get(mount.id)?.entryCount, 'the walk counts a dotfile and a file, and not .git').toBe(3);
    expect(rig.of('mount.entries_changed'), 'only the visible change is announced').toHaveLength(1);
  });
});

describe('MountWatcher hidden names', () => {
  it('drops events below a hidden component while hidden files are off and queues them when they are on', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    rig.fs.file(`${root}/.cache/x`, 'x');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.listed.length = 0;
    rig.watches[0]?.emit('.cache/x');
    rig.watches[0]?.emit('node_modules/pkg/index.js');
    rig.watches[0]?.emit('.DS_Store');
    expect(vi.getTimerCount(), 'no batch is armed by hidden names (the walk interval remains)').toBe(1);
    await settle(live.maxWaitMs);
    expect(rig.listed, 'nothing was listed').toEqual([]);
    rig.service.setShowHidden(mount.id, true);
    await settle(0);
    rig.listed.length = 0;
    rig.fs.file(`${root}/.env`, 'T');
    rig.watches[0]?.emit('.env');
    await settle(live.debounceMs);
    expect(rig.of('mount.entries_changed').length, 'a hidden name shown is a change').toBeGreaterThan(0);
  });

  it('walks again when the user changes the hidden files setting, so the count follows', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    rig.fs.dir(`${root}/node_modules`);
    rig.fs.file(`${root}/node_modules/x.js`, 'x');
    const mount = await rig.open(root);
    expect(mount.entryCount, 'the fixed list is not counted').toBe(1);
    rig.service.setShowHidden(mount.id, true);
    await settle(0);
    expect(rig.service.get(mount.id)?.entryCount, 'shown, it is').toBe(3);
  });
});

describe('MountWatcher reconcile and walk', () => {
  it('finds what the watch lost within the interval of the live tier, and does not wait for it when an event arrives', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.fs.file(`${root}/lost.md`, 'x');
    await settle(live.walkSeconds * 1000 - 1);
    expect(rig.of('mount.entries_changed'), 'the event was lost and the interval has not run').toEqual([]);
    await settle(1);
    expect(rig.of('mount.entries_changed'), 'the walk found it').toEqual([{ type: 'mount.entries_changed', mountId: mount.id, directories: [''] }]);
    expect(rig.service.get(mount.id)?.entryCount, 'and counted it').toBe(2);
  });

  it('reconciles the cached directories of a relaxed mount every few minutes and walks every half hour', async () => {
    rig.settings.watch = { ...rig.settings.watch, liveMaxEntries: 10 };
    const root = rig.fs.root('large');
    for (let n = 0; n < 12; n += 1) rig.fs.file(`${root}/f${String(n)}.md`, 'x');
    const mount = await rig.open(root);
    await listRoot(mount);
    rig.fs.file(`${root}/lost.md`, 'x');
    await settle(relaxed.reconcileSeconds * 1000 - 1);
    expect(rig.of('mount.entries_changed'), 'not at 30 s, not before the reconcile').toEqual([]);
    await settle(1);
    expect(rig.of('mount.entries_changed').length, 'the reconcile found it').toBe(1);
    expect(rig.service.get(mount.id)?.entryCount, 'the count is the walk\'s and has not changed yet except by the batch of the reconcile').toBe(13);
    rig.fs.file(`${root}/in-uncached.md`, 'x');
    rig.fs.dir(`${root}/unlisted`);
    rig.fs.file(`${root}/unlisted/deep.md`, 'x');
    await settle((relaxed.walkSeconds - relaxed.reconcileSeconds) * 1000);
    expect(rig.service.get(mount.id)?.entryCount, 'the walk counted the files nobody listed too').toBe(16);
  });

  it('puts the intervals of the new tier in place when the tier changes', async () => {
    rig.settings.watch = { ...rig.settings.watch, liveMaxEntries: 10 };
    const root = rig.fs.root('vault');
    for (let n = 0; n < 12; n += 1) rig.fs.file(`${root}/f${String(n)}.md`, 'x');
    const mount = await rig.open(root);
    expect(mount.watchTier, 'relaxed with two intervals').toBe('relaxed');
    expect(vi.getTimerCount(), 'the reconcile and the walk').toBe(2);
    for (let n = 0; n < 6; n += 1) rig.fs.remove(`${root}/f${String(n)}.md`);
    await settle(relaxed.walkSeconds * 1000);
    expect(rig.service.get(mount.id)?.watchTier, 'the half-hour walk saw six entries').toBe('live');
    expect(vi.getTimerCount(), 'the live tier has the walk alone').toBe(1);
  });

  it('walks a live mount and reconciles a relaxed one when the window gains focus or the Mac wakes', async () => {
    rig.settings.watch = { ...rig.settings.watch, liveMaxEntries: 10 };
    const small = rig.fs.root('small');
    rig.fs.file(`${small}/a.md`, 'a');
    const big = rig.fs.root('big');
    for (let n = 0; n < 12; n += 1) rig.fs.file(`${big}/f${String(n)}.md`, 'x');
    const liveMount = await rig.open(small);
    const relaxedMount = await rig.open(big);
    await listRoot(liveMount);
    await listRoot(relaxedMount);
    rig.fs.file(`${small}/new.md`, 'x');
    rig.fs.file(`${big}/new.md`, 'x');
    rig.fs.file(`${small}/unlisted/deep.md`, 'x');
    rig.fs.file(`${big}/unlisted/deep.md`, 'x');
    rig.watcher.refresh();
    await rig.watcher.idle();
    expect(rig.service.get(liveMount.id)?.entryCount, 'the live mount was walked: the new file, the directory nobody listed and its file').toBe(4);
    expect(rig.service.get(relaxedMount.id)?.entryCount, 'the relaxed one was only reconciled: the cached directory\'s new entries (the file and the unlisted directory), not what lies in it').toBe(14);
    expect(rig.of('mount.entries_changed').map((event) => (event.type === 'mount.entries_changed' ? event.mountId : '')).sort(), 'both announced the new file').toEqual([liveMount.id, relaxedMount.id].sort());
  });
});

describe('MountWatcher root and state', () => {
  it('checks the root when an event names its base name, closes the watch when it is gone, and watches again when it returns', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    rig.fs.rename(root, `${root}-away`);
    rig.watches[0]?.emit(root.slice(root.lastIndexOf('/') + 1));
    await settle(live.debounceMs);
    expect(rig.service.get(mount.id)?.state, 'the root is gone').toBe('missing');
    expect(rig.watches[0]?.closed, 'the watch is closed').toBe(true);
    rig.fs.rename(`${root}-away`, root);
    await settle(live.walkSeconds * 1000);
    expect(rig.service.get(mount.id)?.state, 'the walk found the root again').toBe('ok');
    expect(rig.watches, 'a second watch was opened').toHaveLength(2);
    expect(rig.watches[1]?.closed, 'and it is open').toBe(false);
    expect(rig.of('mount.entries_changed'), 'the view is told to list again').toContainEqual({ type: 'mount.entries_changed', mountId: mount.id, directories: [''] });
  });

  it('takes an event with an empty name, which is how Linux names the watched root, for a check of the root', async () => {
    const root = rig.fs.root('vault');
    const mount = await rig.open(root);
    rig.fs.remove(root);
    rig.watches[0]?.emit('');
    await settle(live.debounceMs);
    expect(rig.service.get(mount.id)?.state, 'the empty name checked the root').toBe('missing');
  });

  it('marks a root that another directory replaced as moved and watches nothing until the user re-links', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    rig.fs.remove(root);
    rig.fs.dir(root);
    rig.watches[0]?.emit(root.slice(root.lastIndexOf('/') + 1));
    await settle(live.debounceMs);
    expect(rig.service.get(mount.id)?.state, 'another directory at the path').toBe('moved');
    expect(rig.watches[0]?.closed, 'no watch').toBe(true);
    await settle(live.walkSeconds * 1000 * 2);
    expect(rig.service.get(mount.id)?.state, 'a walk does not take the new directory').toBe('moved');
    expect(rig.watches, 'no new watch').toHaveLength(1);
    await rig.service.relink(mount.id, root);
    await settle(0);
    expect(rig.watches, 'the re-link opens one').toHaveLength(2);
    expect(rig.service.get(mount.id)?.state, 'the user confirmed').toBe('ok');
  });

  it('moves the watch to the new path when the mount is re-linked, and closes it when the mount goes with its leaf', async () => {
    const first = rig.fs.root('first');
    const second = rig.fs.root('second');
    const mount = await rig.open(first);
    await rig.service.relink(mount.id, second);
    await settle(0);
    expect(rig.watches.map((entry) => [entry.path, entry.closed]), 'the first watch is closed, the second is open').toEqual([[first, true], [second, false]]);
    rig.tree.remove(rig.folderId);
    expect(rig.watches[1]?.closed, 'the leaf went, the watch with it').toBe(true);
    expect(vi.getTimerCount(), 'no timers are left for it').toBe(0);
  });

  it.each(['another directory', 'the directory that replaced it'] as const)('drops a listing that a re-link to %s overtook', async (kind) => {
    const old = rig.fs.root('old');
    rig.fs.file(`${old}/a.md`, 'a');
    const mount = await rig.open(old);
    await listRoot(mount);
    rig.fs.file(`${old}/b.md`, 'b');
    const list = rig.fs.list.bind(rig.fs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(rig.fs, 'list').mockImplementationOnce(async (...args) => {
      const listed = await list(...args);
      await held;
      return listed;
    });
    rig.watches[0]?.emit('b.md');
    await vi.advanceTimersByTimeAsync(live.debounceMs);
    expect(spy, 'the batch lists the old root').toHaveBeenCalledTimes(1);
    if (kind === 'the directory that replaced it') {
      rig.fs.remove(old);
      rig.fs.dir(old);
    }
    const next = kind === 'another directory' ? rig.fs.root('new') : old;
    rig.fs.file(`${next}/c.md`, 'c');
    await rig.service.relink(mount.id, next);
    expect(await listRoot(mount), 'the view lists the new root').toEqual(['c.md']);
    const before = rig.of('mount.entries_changed').length;
    release();
    await settle(0);
    expect(rig.of('mount.entries_changed'), 'the old listing announces nothing').toHaveLength(before);
    rig.fs.file(`${next}/d.md`, 'd');
    rig.watches.at(-1)?.emit('d.md');
    await settle(relaxed.debounceMs);
    expect(rig.of('mount.file_changed'), 'a comparison with the new root finds one new entry and no file that went').toEqual([]);
    expect(rig.of('mount.entries_changed'), 'the new entry is announced').toHaveLength(before + 1);
  });

  it('checks the root again when the platform reports an error on the watch', async () => {
    const root = rig.fs.root('vault');
    const mount = await rig.open(root);
    rig.fs.remove(root);
    rig.watches[0]?.fail();
    await settle(0);
    expect(rig.service.get(mount.id)?.state, 'the failure led to a root check').toBe('missing');
  });

  it('keeps going on the intervals alone when a watch cannot be started, and reports it', async () => {
    await rig.watcher.stop();
    rig.service.dispose();
    rig.db.close();
    rig = build({ failWatch: true });
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/a.md`, 'a');
    const mount = await rig.open(root);
    expect(rig.errors, 'the failure is reported').toHaveLength(1);
    await listRoot(mount);
    rig.fs.file(`${root}/b.md`, 'b');
    await settle(live.walkSeconds * 1000);
    expect(rig.of('mount.entries_changed').length, 'the walk still finds changes').toBe(1);
  });

  it('reports a failing batch and runs the next one', async () => {
    const root = rig.fs.root('vault');
    const mount = await rig.open(root);
    await listRoot(mount);
    const real = rig.service.checkRoot.bind(rig.service);
    let fail = true;
    vi.spyOn(rig.service, 'checkRoot').mockImplementation((id) => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('disk'));
      }
      return real(id);
    });
    rig.watches[0]?.emit(root.slice(root.lastIndexOf('/') + 1));
    await settle(live.debounceMs);
    expect(rig.errors, 'reported').toHaveLength(1);
    rig.fs.file(`${root}/b.md`, 'b');
    rig.watches[0]?.emit('b.md');
    await settle(live.debounceMs);
    expect(rig.of('mount.entries_changed').length, 'the next batch ran').toBe(1);
  });
});

describe('MountWatcher file mounts', () => {
  it('watches the parent directory without recursion, filters by name, and reports the file after each atomic save', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/only.md`, 'one');
    rig.fs.file(`${root}/other.md`, 'x');
    const mount = await rig.open(`${root}/only.md`);
    expect(rig.watches.map((entry) => [entry.path, entry.recursive]), 'the parent, not recursive').toEqual([[root, false]]);
    rig.watches[0]?.emit('other.md');
    await settle(live.maxWaitMs);
    expect(rig.of('mount.file_changed'), 'another name in the directory is no change').toEqual([]);
    for (const text of ['two', 'three']) {
      rig.fs.file(`${root}/tmp.md`, text);
      rig.fs.remove(`${root}/only.md`);
      rig.fs.rename(`${root}/tmp.md`, `${root}/only.md`);
      rig.watches[0]?.emit('only.md');
      await settle(live.debounceMs);
    }
    expect(rig.of('mount.file_changed'), 'both saves are reported with the empty path of the file').toEqual([
      { type: 'mount.file_changed', mountId: mount.id, path: '' },
      { type: 'mount.file_changed', mountId: mount.id, path: '' },
    ]);
    expect(rig.service.get(mount.id)?.state, 'the file mount stays ok').toBe('ok');
  });

  it('marks a file that was removed as missing instead of reporting a change', async () => {
    const root = rig.fs.root('vault');
    rig.fs.file(`${root}/only.md`, 'one');
    const mount = await rig.open(`${root}/only.md`);
    rig.fs.remove(`${root}/only.md`);
    rig.watches[0]?.emit('only.md');
    await settle(live.debounceMs);
    expect(rig.service.get(mount.id)?.state, 'the file is gone').toBe('missing');
    expect(rig.of('mount.file_changed'), 'no change is announced').toEqual([]);
  });
});

/** Holds the calls of `rescan` until `release` is called; `state.ended` is set when a held call has returned or failed. */
function holdRescan() {
  const rescan = rig.service.rescan.bind(rig.service);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => void (release = resolve));
  const state = { ended: false };
  const spy = vi.spyOn(rig.service, 'rescan').mockImplementation(async (id) => {
    await gate;
    try {
      return await rescan(id);
    } finally {
      state.ended = true;
    }
  });
  return { spy, release: () => release(), state };
}

describe('MountWatcher start and stop', () => {
  it('starts watching every mount that exists and stops everything, timers included', async () => {
    const a = rig.fs.root('a');
    const b = rig.fs.root('b');
    const first = await rig.service.create({ parentId: rig.folderId, path: a });
    const second = await rig.service.create({ parentId: rig.folderId, path: b });
    rig.watcher.start();
    await rig.watcher.idle();
    expect(rig.watches.map((entry) => entry.path).sort(), 'one watch for each mount').toEqual([a, b].sort());
    expect(rig.service.get(first.id)?.entryCount, 'each was walked').toBe(0);
    expect(rig.service.get(second.id)?.entryCount, 'each was walked').toBe(0);
    await rig.watcher.stop();
    expect(rig.watches.every((entry) => entry.closed), 'every watch is closed').toBe(true);
    expect(vi.getTimerCount(), 'no timer is left').toBe(0);
  });

  it('opens no watch and sets no timer for a walk that ends after the stop', async () => {
    const root = rig.fs.root('vault');
    await rig.open(root);
    const held = holdRescan();
    rig.watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.spy, 'the walk is in its rescan when the watcher stops').toHaveBeenCalledTimes(1);
    const stopping = rig.watcher.stop();
    held.release();
    await stopping;
    expect(rig.watches.every((entry) => entry.closed), 'every watch is closed, also one that the walk of a stopped watcher would open').toBe(true);
    expect(vi.getTimerCount(), 'no timer is left by the walk of a stopped watcher').toBe(0);
  });

  it('waits for the walk of a mount that left with its leaf before the stop', async () => {
    const root = rig.fs.root('vault');
    await rig.open(root);
    const held = holdRescan();
    rig.watcher.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.spy, 'the walk is in its rescan when the leaf goes').toHaveBeenCalledTimes(1);
    rig.tree.remove(rig.folderId);
    const stopping = rig.watcher.stop();
    held.release();
    await stopping;
    expect(held.state.ended, 'the stop waited for the walk of the mount that left').toBe(true);
  });

  it('tracks a mount once, and ignores events of mounts it does not track', async () => {
    const root = rig.fs.root('vault');
    const mount = await rig.open(root);
    rig.watcher.track(mount.id);
    expect(rig.watches, 'one watch').toHaveLength(1);
    rig.service.announce({ type: 'mount.state_changed', mountId: 'unknown', state: 'ok' });
    await settle(0);
    expect(rig.watches, 'nothing changed').toHaveLength(1);
  });
});

it('finds a lost single-file event on focus and on the scheduled walk', async () => {
  const root = rig.fs.root('single'); const path = `${root}/a.txt`;
  rig.fs.file(path, 'old'); await rig.open(path); rig.events.length = 0;
  rig.fs.file(path, 'changed'); rig.watcher.refresh(); await rig.watcher.idle();
  expect(rig.of('mount.file_changed'), 'focus finds the changed file').toHaveLength(1);
  rig.watcher.refresh(); await rig.watcher.idle();
  expect(rig.of('mount.file_changed'), 'an unchanged file is quiet').toHaveLength(1);
  rig.fs.file(path, 'later'); await settle(live.walkSeconds * 1000);
  expect(rig.of('mount.file_changed'), 'the scheduled walk finds the next change').toHaveLength(2);
});

it.each(['relink', 'stop'] as const)('drops the comparison of a single file that a %s overtakes', async (action) => {
  const root = rig.fs.root('single'); const path = `${root}/a.txt`;
  rig.fs.file(path, 'old'); rig.fs.file(`${root}/b.txt`, 'other');
  const mount = await rig.open(path);
  rig.fs.file(path, 'changed');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const readText = rig.fs.readText.bind(rig.fs);
  const reading = vi.spyOn(rig.fs, 'readText').mockImplementationOnce(async (...args) => { await held; return readText(...args); });
  rig.watcher.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(reading, 'the comparison has begun').toHaveBeenCalledTimes(1);
  const done = action === 'relink' ? rig.service.relink(mount.id, `${root}/b.txt`) : rig.watcher.stop();
  await vi.advanceTimersByTimeAsync(0);
  rig.events.length = 0;
  release();
  await done; await rig.watcher.idle(); await vi.advanceTimersByTimeAsync(0);
  expect(rig.of('mount.file_changed'), 'the old file says nothing about the mount').toEqual([]);
});

it('compares a single file that comes back with the one that went', async () => {
  const root = rig.fs.root('single'); const path = `${root}/a.txt`;
  rig.fs.file(path, 'old'); await rig.open(path); rig.events.length = 0;
  rig.fs.remove(path); rig.watcher.refresh(); await rig.watcher.idle();
  rig.fs.file(path, 'other text'); rig.watcher.refresh(); await rig.watcher.idle();
  expect(rig.of('mount.file_changed'), 'its editor reads the new text').toHaveLength(1);
});

describe('MountWatcher recovery regressions', () => {
  it.each(['interval', 'focus', 'failed watch'] as const)('refreshes a single-file editor after a lost event via %s', async (mode) => {
    if (mode === 'failed watch') {
      await rig.watcher.stop(); rig.service.dispose(); rig.db.close();
      rig = build({ failWatch: true });
    }
    const root = rig.fs.root('recovery');
    rig.fs.file(`${root}/a.md`, 'before');
    const mount = await rig.open(`${root}/a.md`);
    let editor = 'before';
    rig.service.subscribe((event) => { if (event.type === 'mount.file_changed' && event.mountId === mount.id) editor = rig.fs.read(`${root}/a.md`) ?? ''; });
    rig.fs.write(`${root}/a.md`, 'after');
    if (mode === 'focus') { rig.watcher.refresh(); await rig.watcher.idle(); }
    else await settle(live.walkSeconds * 1000);
    expect(editor, 'reconciliation tells the editor to reread the file').toBe('after');
  });

  it('filters the current filename after a same-directory re-link', async () => {
    const root = rig.fs.root('relink');
    rig.fs.file(`${root}/a.md`, 'a'); rig.fs.file(`${root}/b.md`, 'b');
    const mount = await rig.open(`${root}/a.md`);
    await rig.service.relink(mount.id, `${root}/b.md`);
    await settle(0);
    rig.events.length = 0;
    rig.watches.at(-1)?.emit('a.md');
    await settle(relaxed.debounceMs);
    expect(rig.of('mount.file_changed'), 'the old name is ignored').toEqual([]);
    rig.fs.write(`${root}/b.md`, 'updated');
    rig.watches.at(-1)?.emit('b.md');
    await settle(relaxed.debounceMs);
    expect(rig.of('mount.file_changed'), 'the new name reaches its editor').toContainEqual({ type: 'mount.file_changed', mountId: mount.id, path: '' });
  });

  it('delivers overflowing file notifications in bounded later batches', async () => {
    const root = rig.fs.root('overflow');
    for (let n = 0; n < 253; n++) rig.fs.file(`${root}/${n}.md`, 'before');
    const mount = await rig.open(root);
    await listRoot(mount);
    const heard = new Set<string>();
    rig.service.subscribe((event) => { if (event.type === 'mount.file_changed') heard.add(event.path); });
    for (let n = 0; n < 253; n++) rig.fs.write(`${root}/${n}.md`, 'after');
    rig.watcher.refresh(); await rig.watcher.idle();
    expect(heard.size, 'one delivery batch is bounded').toBe(100);
    await settle(10);
    expect(heard.size, 'every changed editor eventually hears its file').toBe(253);
    rig.watcher.refresh(); await rig.watcher.idle();
    expect(rig.of('mount.file_changed'), 'unchanged listings do not repeat delivered changes').toHaveLength(253);
  });

  it.each(['relink', 'remove', 'stop'] as const)('discards deferred notifications after %s', async (action) => {
    const root = rig.fs.root('pending');
    for (let n = 0; n < 253; n++) rig.fs.file(`${root}/${n}.md`, 'before');
    const mount = await rig.open(root);
    await listRoot(mount);
    for (let n = 0; n < 253; n++) rig.fs.write(`${root}/${n}.md`, 'after');
    rig.watcher.refresh(); await rig.watcher.idle();
    expect(rig.of('mount.file_changed'), 'the first batch is delivered').toHaveLength(100);
    if (action === 'relink') await rig.service.relink(mount.id, rig.fs.root('replacement'));
    else if (action === 'remove') rig.tree.remove(rig.folderId);
    else await rig.watcher.stop();
    await settle(10);
    expect(rig.of('mount.file_changed'), 'deferred events do not describe an obsolete root').toHaveLength(100);
    if (action !== 'relink') expect(vi.getTimerCount(), 'removal and stop clear delivery timers').toBe(0);
  });

  it.each([17, 91, 20261227])('keeps editor observations consistent through shuffled actions (seed %s)', async (seed) => {
    let state = seed;
    const random = (n: number): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n; };
    const root = rig.fs.root('model');
    for (let n = 0; n < 137; n++) rig.fs.file(`${root}/${n}.md`, `initial ${n}`);
    const directory = await rig.open(root);
    await listRoot(directory);
    const single = await rig.open(`${root}/0.md`);
    const editors = new Map<string, string | undefined>();
    for (let n = 0; n < 137; n++) editors.set(`${n}.md`, rig.fs.read(`${root}/${n}.md`));
    let fileEditor = rig.fs.read(single.realPath);
    rig.service.subscribe((event) => {
      if (event.type !== 'mount.file_changed') return;
      if (event.mountId === directory.id) editors.set(event.path, rig.fs.read(`${root}/${event.path}`));
      if (event.mountId === single.id) fileEditor = rig.fs.read(rig.service.get(single.id)!.realPath);
    });
    for (let round = 0; round < 8; round++) {
      const actions = ['relink', 'edit', 'lost', 'bulk', 'refresh'];
      for (let i = actions.length - 1; i > 0; i--) { const j = random(i + 1); [actions[i], actions[j]] = [actions[j]!, actions[i]!]; }
      for (const action of actions) {
        if (action === 'relink') {
          await rig.service.relink(single.id, `${root}/${random(137)}.md`);
          await settle(0);
          fileEditor = rig.fs.read(rig.service.get(single.id)!.realPath);
        } else if (action === 'refresh') { rig.watcher.refresh(); await rig.watcher.idle(); await settle(10); }
        else if (action === 'bulk') { for (let n = 0; n < 137; n++) rig.fs.write(`${root}/${n}.md`, `${seed}/${round}/${n}`); }
        else {
          const path = rig.service.get(single.id)!.realPath;
          rig.fs.write(path, `${action}/${seed}/${round}`);
          if (action === 'edit') {
            rig.watches.filter((watch) => !watch.closed).forEach((watch) => watch.emit(path.slice(root.length + 1)));
            await settle(relaxed.debounceMs);
            expect(fileEditor, 'a delivered event updates the linked editor').toBe(rig.fs.read(path));
          }
        }
      }
      if (random(2) === 0) { rig.watcher.refresh(); await rig.watcher.idle(); await settle(10); }
      else await settle(relaxed.reconcileSeconds * 1000 + 10);
      expect(fileEditor, 'lost events converge for the linked editor').toBe(rig.fs.read(rig.service.get(single.id)!.realPath));
      for (const [path, text] of editors) expect(text, `directory editor ${path} converges after recovery`).toBe(rig.fs.read(`${root}/${path}`));
    }
  });
});

it('notifies cached descendants of a removed directory through bounded delivery', async () => {
  const root = rig.fs.root('removed');
  rig.fs.dir(`${root}/docs`);
  for (let i = 0; i < 253; i++) rig.fs.file(`${root}/docs/${i}.md`, 'text');
  const mount = await rig.open(root);
  await listRoot(mount);
  await listRoot(mount, 'docs');
  rig.events.length = 0;
  rig.fs.remove(`${root}/docs`);
  rig.watcher.refresh(); await rig.watcher.idle();
  expect(rig.of('mount.file_changed'), 'the initial delivery respects the batch bound').toHaveLength(100);
  await settle(10);
  const paths = rig.of('mount.file_changed').map(event => event.type === 'mount.file_changed' ? event.path : '');
  expect(new Set(paths).size, 'every removed cached file reaches its editor').toBe(253);
  rig.watcher.refresh(); await rig.watcher.idle();
  expect(rig.of('mount.file_changed'), 'discarded caches do not duplicate deletion notifications').toHaveLength(253);
});
