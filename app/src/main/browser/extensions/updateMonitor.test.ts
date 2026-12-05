import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTENSION_CATALOG } from '../../../core/browser/extensions/catalog';
import { pendingRow } from '../../../core/browser/extensions/extensionStoreContract';
import { InMemoryExtensionStore } from '../../../core/browser/extensions/InMemoryExtensionStore';
import type { ImportCandidate } from '../../../core/browser/extensions/types';
import type { NewItem } from '../../../core/inbox/types';
import { RunCatalog } from './extensionState';
import { UpdateMonitor } from './updateMonitor';

const ID = EXTENSION_CATALOG[0]!.id;
const NAME = EXTENSION_CATALOG[0]!.name;
const MINUTE = 60_000;
const key = (version: string): string => `browser-extension-update:${ID}:${version}`;

const candidate = (version: string, over: Partial<ImportCandidate> = {}): ImportCandidate => ({
  extensionId: ID,
  browser: 'chrome',
  profileFolder: 'Default',
  version,
  writtenAt: '2026-11-10T08:00:00.000Z',
  ...over,
});

function rig(options: { readonly minutes?: number; readonly startScan?: boolean; readonly imported?: boolean; readonly open?: readonly string[] } = {}) {
  const store = new InMemoryExtensionStore();
  if (options.imported !== false) {
    store.insert(pendingRow({ extensionId: ID, version: '1.0', treeSeed: 'one' }));
    store.approve(ID, '1.0', store.pending(ID)!.treeHash, '2026-11-11T08:00:00.000Z');
  }
  const settings = { scanIntervalMinutes: options.minutes ?? 30, scanBrowsersAtStart: options.startScan ?? true };
  const found: { next: ImportCandidate[] | Error } = { next: [] };
  const scan = vi.fn(async (): Promise<ImportCandidate[]> => {
    if (found.next instanceof Error) throw found.next;
    return found.next;
  });
  const posted: NewItem[] = [];
  const resolved: string[] = [];
  /** The dedupe keys of the open update items, as the inbox would list them. */
  const open: string[] = [...(options.open ?? [])];
  const refuse = { post: false, resolve: false, read: false };
  /** Each change of the inbox in order, with the most open items of one extension right after it. */
  const changes: string[] = [];
  let peak = 0;
  const note = (change: string): void => {
    changes.push(change);
    const perExtension = new Map<string, number>();
    for (const open_ of open) {
      const id = open_.split(':')[1]!;
      perExtension.set(id, (perExtension.get(id) ?? 0) + 1);
    }
    peak = Math.max(peak, ...perExtension.values());
  };
  const log = vi.fn();
  const monitor = new UpdateMonitor({
    installer: { scan },
    store,
    catalog: new RunCatalog(),
    settings: () => settings,
    post: (item) => {
      if (refuse.post) return false;
      posted.push(item);
      if (item.dedupeKey !== undefined && !open.includes(item.dedupeKey)) open.push(item.dedupeKey);
      note(`post ${item.dedupeKey}`);
      return true;
    },
    resolve: (dedupeKey) => {
      if (refuse.resolve) return false;
      resolved.push(dedupeKey);
      if (open.includes(dedupeKey)) open.splice(open.indexOf(dedupeKey), 1);
      note(`resolve ${dedupeKey}`);
      return true;
    },
    openKeys: () => (refuse.read ? undefined : [...open]),
    log,
  });
  return { store, settings, found, scan, posted, resolved, open, refuse, changes, peak: () => peak, log, monitor };
}

/** Hands the monitor the candidates of a scan that starts and ends now. */
const found = (r: { readonly monitor: UpdateMonitor }, candidates: readonly ImportCandidate[]): void => r.monitor.found(r.monitor.begin(), candidates);

describe('UpdateMonitor: the timer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('scans every scanIntervalMinutes and posts the offer it finds', async () => {
    const r = rig({ minutes: 30 });
    r.found.next = [candidate('2.0', { profileName: 'Person 1' })];
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
    expect(r.scan, 'not before the interval').not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(r.scan, 'at the interval').toHaveBeenCalledTimes(1);
    expect(r.posted.map((item) => item.message), 'the offer').toEqual([`${NAME} 2.0 is in your Chrome profile Person 1. Import it?`]);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(r.scan, 'again one interval later').toHaveBeenCalledTimes(2);
    expect(r.posted, 'the same offer is not posted again').toHaveLength(1);
    r.monitor.dispose();
  });

  it('makes a timer that does not keep the process alive', async () => {
    const made: ReturnType<typeof setTimeout>[] = [];
    const fake = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = fake(...args);
      made.push(timer);
      return timer;
    }) as typeof setTimeout);
    try {
      const r = rig();
      r.monitor.schedule();
      expect(made.map((timer) => timer.hasRef()), 'one timer, unref\'d').toEqual([false]);
      r.monitor.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  it('stops at dispose and scans no more', async () => {
    const r = rig({ minutes: 5 });
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(r.scan, 'one scan').toHaveBeenCalledTimes(1);
    r.monitor.dispose();
    expect(vi.getTimerCount(), 'no timer is left').toBe(0);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(r.scan, 'none after dispose').toHaveBeenCalledTimes(1);
    r.monitor.schedule();
    expect(vi.getTimerCount(), 'a disposed monitor starts no timer').toBe(0);
  });

  it('starts no timer when the interval is 0', async () => {
    const r = rig({ minutes: 0 });
    r.monitor.schedule();
    expect(vi.getTimerCount(), 'no timer').toBe(0);
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
    expect(r.scan, 'no scan').not.toHaveBeenCalled();
  });

  it('follows a change of the interval at once, and stops when it becomes 0', async () => {
    const r = rig({ minutes: 60 });
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    r.settings.scanIntervalMinutes = 15;
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(r.scan, 'the new interval counts from the change').toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount(), 'one timer').toBe(1);
    r.settings.scanIntervalMinutes = 0;
    r.monitor.schedule();
    expect(vi.getTimerCount(), 'off').toBe(0);
  });

  it('keeps the timer and the offers it had and posts nothing when a scan fails', async () => {
    const r = rig({ minutes: 10 });
    found(r, [candidate('2.0')]);
    r.posted.length = 0;
    r.found.next = new Error('the disk is gone');
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(r.log, 'the failure is logged').toHaveBeenCalledTimes(1);
    expect([r.posted, r.resolved], 'nothing posted or resolved').toEqual([[], []]);
    expect(r.monitor.current().map((offer) => offer.version), 'the offers stay').toEqual(['2.0']);
    expect(vi.getTimerCount(), 'the timer runs on').toBe(1);
    r.found.next = [candidate('3.0')];
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(r.posted.map((item) => item.dedupeKey), 'the next scan works').toEqual([key('3.0')]);
    r.monitor.dispose();
  });

  it('does not look into the browsers while nothing is imported, and keeps the timer', async () => {
    const r = rig({ minutes: 10, imported: false });
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(r.scan, 'no scan').not.toHaveBeenCalled();
    expect(vi.getTimerCount(), 'the timer runs on').toBe(1);
    r.monitor.dispose();
  });

  it('lets a timer that comes due during a scan of the timer wait for the next interval', async () => {
    const r = rig({ minutes: 10 });
    let finish: (candidates: ImportCandidate[]) => void = () => undefined;
    r.scan.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(r.scan, 'the first scan runs').toHaveBeenCalledTimes(1);
    r.settings.scanIntervalMinutes = 1;
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(r.scan, 'no second scan while the first runs').toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount(), 'the timer waits').toBe(1);
    finish([]);
    await vi.advanceTimersByTimeAsync(1 * MINUTE);
    expect(r.scan, 'the next scan once the first ended').toHaveBeenCalledTimes(2);
    r.monitor.dispose();
  });

  it('posts nothing for a scan that ends after dispose', async () => {
    const r = rig({ minutes: 10 });
    let finish: (candidates: ImportCandidate[]) => void = () => undefined;
    r.scan.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    r.monitor.schedule();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    r.monitor.dispose();
    finish([candidate('2.0')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.posted, 'nothing').toEqual([]);
    expect(vi.getTimerCount(), 'no timer').toBe(0);
  });
});

describe('UpdateMonitor: the update items', () => {
  it('posts the newest offer across the browsers and names the Ardia profile', () => {
    const r = rig();
    found(r, [candidate('3.0', { browser: 'ardia', profileFolder: 'Profile 2', profileName: 'Home' }), candidate('2.0')]);
    expect(r.posted.map((item) => [item.message, item.dedupeKey]), 'one item').toEqual([[`${NAME} 3.0 is in your Ardia profile Home. Import it?`, key('3.0')]]);
  });

  it('resolves the old item and posts a new one when a newer version appears', () => {
    const r = rig();
    found(r, [candidate('2.0')]);
    found(r, [candidate('3.0'), candidate('2.0', { profileFolder: 'Profile 1' })]);
    expect(r.resolved, 'the item of 2.0').toEqual([key('2.0')]);
    expect(r.posted.map((item) => item.dedupeKey), 'then 3.0').toEqual([key('2.0'), key('3.0')]);
  });

  it('resolves the item when the version is imported and when the approved version is the newest found', () => {
    const r = rig();
    found(r, [candidate('2.0')]);
    r.store.insert(pendingRow({ extensionId: ID, version: '2.0', treeSeed: 'two' }));
    r.monitor.reconcile();
    expect(r.resolved, 'imported').toEqual([key('2.0')]);
    r.store.approve(ID, '2.0', r.store.pending(ID)!.treeHash, '2026-11-12T08:00:00.000Z');
    r.monitor.reconcile();
    expect([r.resolved, r.posted.length], 'approved: nothing more to resolve or post').toEqual([[key('2.0')], 1]);
  });

  it('resolves the item when a scan no longer finds the version', () => {
    const r = rig();
    found(r, [candidate('2.0')]);
    found(r, []);
    expect(r.resolved, 'gone').toEqual([key('2.0')]);
  });

  it('resolves the item of an extension that was removed', () => {
    const r = rig();
    found(r, [candidate('2.0')]);
    r.store.remove(ID);
    r.monitor.reconcile();
    expect(r.resolved, 'removed').toEqual([key('2.0')]);
  });

  it('posts nothing for an extension that is not imported', () => {
    const r = rig({ imported: false });
    found(r, [candidate('2.0')]);
    expect(r.posted, 'nothing').toEqual([]);
    expect(r.monitor.current().map((offer) => offer.version), 'the offer is kept for the status').toEqual(['2.0']);
  });

  it('tries again at the next change when the inbox did not take the item', () => {
    const r = rig();
    r.refuse.post = true;
    found(r, [candidate('2.0')]);
    expect(r.posted, 'not taken').toEqual([]);
    r.refuse.post = false;
    r.monitor.reconcile();
    expect(r.posted.map((item) => item.dedupeKey), 'posted now').toEqual([key('2.0')]);
  });

  it('takes the offers of the checks at start unless a scan ended before them', () => {
    const r = rig();
    r.monitor.started([{ extensionId: ID, version: '2.0', source: { kind: 'chrome_profile', profile: 'Default' } }]);
    expect(r.posted.map((item) => item.dedupeKey), 'the start offer').toEqual([key('2.0')]);
    const other = rig();
    found(other, [candidate('3.0')]);
    other.monitor.started([{ extensionId: ID, version: '2.0', source: { kind: 'chrome_profile', profile: 'Default' } }]);
    expect(other.monitor.current().map((offer) => offer.version), 'the scan stays').toEqual(['3.0']);
  });

  it('sweeps the open items of an earlier run: resolves the item of an older version and of a removed extension, and keeps the current one', () => {
    const removed = `browser-extension-update:${'c'.repeat(32)}:4.0`;
    const r = rig({ open: [key('1.5'), removed, key('2.0')] });
    found(r, [candidate('2.0')]);
    expect(r.resolved.sort(), 'the stale items').toEqual([key('1.5'), removed].sort());
    expect(r.posted, 'the current item is not posted again').toEqual([]);
    expect(r.open, 'the current item stays open').toEqual([key('2.0')]);
    r.store.remove(ID);
    r.monitor.reconcile();
    expect(r.open, 'the item of an earlier run resolves when the extension is removed').toEqual([]);
  });

  it('does not post again an item that the user resolved', () => {
    const r = rig();
    found(r, [candidate('2.0')]);
    r.open.length = 0;
    r.monitor.reconcile();
    expect(r.posted, 'posted once').toHaveLength(1);
  });

  it('offers no version between the approved one and the one that waits for approval', () => {
    const r = rig();
    r.store.insert(pendingRow({ extensionId: ID, version: '3.0', treeSeed: 'three' }));
    found(r, [candidate('2.0')]);
    expect(r.posted, '2.0 is older than the pending 3.0').toEqual([]);
  });

  it('keeps the result of the newer scan when an older one ends after it', () => {
    const r = rig();
    const older = r.monitor.begin();
    const newer = r.monitor.begin();
    r.monitor.found(newer, [candidate('3.0')]);
    r.monitor.found(older, [candidate('2.0')]);
    expect(r.monitor.current().map((offer) => offer.version), 'the newer scan stays').toEqual(['3.0']);
    expect(r.posted.map((item) => item.dedupeKey), 'only its item').toEqual([key('3.0')]);
  });

  it('posts and resolves nothing after dispose', () => {
    const r = rig();
    r.monitor.dispose();
    found(r, [candidate('2.0')]);
    expect([r.posted, r.resolved], 'nothing').toEqual([[], []]);
  });

  it('resolves the old item before it posts the new one, so one extension never has two open items', () => {
    const r = rig({ open: [key('2.0')] });
    found(r, [candidate('3.0')]);
    expect(r.changes, 'resolve, then post').toEqual([`resolve ${key('2.0')}`, `post ${key('3.0')}`]);
    expect(r.peak(), 'at most one open item of the extension at any point').toBe(1);
  });

  it('holds back the new item of an extension whose old item could not be resolved, and tries again at the next change', () => {
    const r = rig({ open: [key('2.0')] });
    r.refuse.resolve = true;
    found(r, [candidate('3.0')]);
    expect([r.posted, r.open], 'nothing posted, the old item stays').toEqual([[], [key('2.0')]]);
    r.refuse.resolve = false;
    r.monitor.reconcile();
    expect(r.changes, 'resolved and posted at the next change').toEqual([`resolve ${key('2.0')}`, `post ${key('3.0')}`]);
  });

  it('keeps holding an item it posted while its resolve fails', () => {
    const r = rig();
    found(r, [candidate('2.0')]);
    r.refuse.resolve = true;
    r.open.length = 0;
    found(r, [candidate('3.0')]);
    expect(r.posted.map((item) => item.dedupeKey), 'no new item yet').toEqual([key('2.0')]);
    r.refuse.resolve = false;
    r.monitor.reconcile();
    expect([r.resolved, r.posted.map((item) => item.dedupeKey)], 'the posted item is resolved, then the new one posted').toEqual([[key('2.0')], [key('2.0'), key('3.0')]]);
  });

  it('changes nothing when the inbox cannot be read', () => {
    const r = rig({ open: [key('1.5')] });
    r.refuse.read = true;
    found(r, [candidate('2.0')]);
    expect([r.posted, r.resolved], 'nothing posted or resolved').toEqual([[], []]);
    r.refuse.read = false;
    r.monitor.reconcile();
    expect(r.changes, 'the next change does the sweep').toEqual([`resolve ${key('1.5')}`, `post ${key('2.0')}`]);
  });

  it('leaves alone an item whose key updateKey did not make', () => {
    const odd = 'browser-extension-update:not-an-id:2.0';
    const r = rig({ open: [odd] });
    found(r, []);
    expect(r.resolved, 'nothing').toEqual([]);
  });
});

describe('UpdateMonitor: before the browsers were looked at', () => {
  const removed = `browser-extension-update:${'c'.repeat(32)}:4.0`;

  it('leaves the open item of an imported extension alone while the start scan is off, until a scan says otherwise', () => {
    const r = rig({ startScan: false, open: [key('2.0')] });
    r.monitor.started([]);
    expect([r.open, r.posted, r.resolved], 'the item stays open, nothing posted').toEqual([[key('2.0')], [], []]);
    found(r, [candidate('2.0')]);
    expect([r.open, r.posted], 'a scan that finds the version keeps it, not posted twice').toEqual([[key('2.0')], []]);
    found(r, []);
    expect(r.resolved, 'a scan that no longer finds the version resolves it').toEqual([key('2.0')]);
  });

  it('sweeps at start when the start scan is on', () => {
    const r = rig({ startScan: true, open: [key('2.0')] });
    r.monitor.started([]);
    expect(r.resolved, 'the checks at start found no such version').toEqual([key('2.0')]);
  });

  it('resolves the item of an extension that is no longer imported without any scan', () => {
    const r = rig({ open: [key('2.0'), removed] });
    r.monitor.reconcile();
    expect([r.resolved, r.open], 'the removed extension only').toEqual([[removed], [key('2.0')]]);
  });

  it('leaves alone an item with a key that updateKey did not make', () => {
    const odd = 'browser-extension-update:not-an-id:2.0';
    const r = rig({ open: [odd] });
    r.monitor.reconcile();
    expect(r.resolved, 'nothing').toEqual([]);
  });

  it('posts nothing for the offers it holds', () => {
    const r = rig({ startScan: false });
    r.monitor.started([{ extensionId: ID, version: '2.0', source: { kind: 'chrome_profile', profile: 'Default' } }]);
    expect(r.posted, 'nothing').toEqual([]);
  });
});
