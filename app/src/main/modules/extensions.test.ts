import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTENSION_CATALOG } from '../../core/browser/extensions/catalog';
import { extensionIdOfKey, summarize } from '../../core/browser/extensions/manifestRules';
import { NodeBrowserData } from '../../core/browser/extensions/install/browserFolderFixture';
import { NodeExtensionInstaller } from '../../core/browser/extensions/install/NodeExtensionInstaller';
import { sharedSigningKey } from '../../core/browser/extensions/install/verifiedContentsFixture';
import { SqliteExtensionStore } from '../../core/browser/extensions/store/SqliteExtensionStore';
import type { BrowserExtensionSettingsInput } from '../../core/browser/extensions/settings';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import type { ItemState, NewItem } from '../../core/inbox/types';
import { openStore, type Database } from '../../core/store/index';
import type { BrowserViews } from '../browser/views';
import { UpdateMonitor } from '../browser/extensions/updateMonitor';
import { NO_EXTENSIONS, type ExtensionSessionHooks } from '../browser/extensions/hooks';
import { SHUTDOWN_HOOKS } from '../browser/extensions/requestDecision';
import type { ModuleContext } from '../context';
import { BLOCKED_RETENTION_MS, COMMAND_CHECK_WAIT_MS, DISPOSE_CHECK_WAIT_MS, init, type ExtensionsDeps, type ExtensionsTestSeam } from './extensions';
import { removeTrees } from '../../core/fixtures/tempTrees';

const BITWARDEN = EXTENSION_CATALOG[0]!.id;
const ui = { kind: 'ui' } as const;
const DAY = 24 * 60 * 60 * 1000;

let dir: string;
let db: Database;
let hiddenBefore: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agide-extensions-module-'));
  db = openStore(':memory:');
  hiddenBefore = process.env['AGIDE_HIDDEN'];
});
afterEach(() => {
  try {
    if (hiddenBefore === undefined) delete process.env['AGIDE_HIDDEN'];
    else process.env['AGIDE_HIDDEN'] = hiddenBefore;
    db.close();
  } finally {
    removeTrees(dir);
  }
});

/** An item that an inbox already holds when the module starts, as an earlier run left it. */
type HeldItem = Pick<NewItem, 'kind' | 'source' | 'origin'> & { readonly dedupeKey: string; readonly state?: ItemState };

function setup(input: BrowserExtensionSettingsInput = {}, views?: BrowserViews, held: readonly HeldItem[] = []) {
  const bus = createAppEventBus();
  const events: string[] = [];
  bus.onAny((event) => {
    if (event.type === 'browser.extensions_changed') events.push(`${event.type} ${event.extensionId}`);
  });
  const posted: NewItem[] = [];
  const resolved: string[] = [];
  /** Each change of an update item in order, and the most open update items of one extension right after any of them. */
  const changes: string[] = [];
  let peak = 0;
  const note = (change: string): void => {
    if (change.includes(' browser-extension-update:')) changes.push(change);
    const perExtension = new Map<string, number>();
    for (const one of open) {
      if (one.state !== undefined && !['new', 'seen', 'snoozed'].includes(one.state)) continue;
      if (!one.dedupeKey.startsWith('browser-extension-update:')) continue;
      const id = one.dedupeKey.split(':')[1]!;
      perExtension.set(id, (perExtension.get(id) ?? 0) + 1);
    }
    peak = Math.max(peak, 0, ...perExtension.values());
  };
  /** The items of the inbox: those held from an earlier run and those posted and not resolved since. */
  let open: HeldItem[] = [...held];
  const stored = { current: input };
  const ctx = { db, commands: new CommandRegistry(), events: bus, dataDir: dir, ...(views === undefined ? {} : { browserViews: views }) } as unknown as ModuleContext;
  const deps = {
    profile: {
      id: 'p',
      settings: () => ({ browserExtensions: stored.current }),
      store: {
        updateSettings: (_id: string, change: { browserExtensions: BrowserExtensionSettingsInput }) => {
          stored.current = change.browserExtensions;
        },
      },
    },
    inbox: {
      post: (item: NewItem) => {
        posted.push(item);
        if (item.dedupeKey !== undefined && !open.some((one) => one.dedupeKey === item.dedupeKey)) open.push({ kind: item.kind, source: item.source, origin: item.origin, dedupeKey: item.dedupeKey });
        note(`post ${item.dedupeKey}`);
        return { item, coalesced: false };
      },
      resolveByDedupeKey: (dedupeKey: string, resolution: string) => {
        resolved.push(dedupeKey);
        open = open.filter((one) => one.dedupeKey !== dedupeKey);
        note(`resolve ${dedupeKey} ${resolution}`);
      },
      list: (query: { kinds?: readonly string[]; sources?: readonly string[]; states?: readonly ItemState[] } = {}) =>
        open.filter(
          (one) =>
            (query.kinds === undefined || query.kinds.includes(one.kind)) &&
            (query.sources === undefined || query.sources.includes(one.source)) &&
            (query.states === undefined || query.states.includes(one.state ?? 'new')),
        ),
    },
    tree: {},
    browser: {},
  } as unknown as ExtensionsDeps;
  return { ctx, deps, posted, resolved, events, stored, changes, peak: () => peak, openKeys: () => open.map((one) => one.dedupeKey), stateOf: (key: string) => open.find((one) => one.dedupeKey === key)?.state };
}

const seam = (): ExtensionsTestSeam | undefined => (globalThis as { __agideExtensions?: ExtensionsTestSeam }).__agideExtensions;

describe('the extensions module', () => {
  it('removes blocked hosts older than thirty days at init and keeps the newer ones', async () => {
    const store = new SqliteExtensionStore(db);
    store.recordBlocked(BITWARDEN, 'web', 'old.test', new Date(Date.now() - BLOCKED_RETENTION_MS - DAY).toISOString());
    store.recordBlocked(BITWARDEN, 'web', 'new.test', new Date(Date.now() - BLOCKED_RETENTION_MS + DAY).toISOString());
    const { ctx, deps } = setup();
    const handle = init(ctx, deps);
    expect(handle.service.store.blocked().map((row) => row.host), 'the newer row stays').toEqual(['new.test']);
    expect(BLOCKED_RETENTION_MS, 'thirty days').toBe(30 * DAY);
    await handle.dispose?.();
  });

  it('runs without the library in plain Node: the hooks of a run without extensions at init, the blocking hooks at dispose', async () => {
    const set: ExtensionSessionHooks[] = [];
    const views = { setExtensionHooks: (hooks: ExtensionSessionHooks) => void set.push(hooks) } as unknown as BrowserViews;
    const { ctx, deps } = setup({}, views);
    const handle = init(ctx, deps);
    expect(handle.service.host, 'no host without the library').toBe(NO_EXTENSIONS);
    expect(set, 'set at init').toEqual([NO_EXTENSIONS]);
    expect(await ctx.commands.invoke('browser_extension_reload_tabs', { service: 'web' }, ui), 'nothing to reload').toEqual({ ok: true, value: { reloaded: 0 } });
    await handle.dispose?.();
    expect(set, 'the shutdown hooks at dispose').toEqual([NO_EXTENSIONS, SHUTDOWN_HOOKS]);
    const workerRequest = { url: 'https://vault.example/', initiatorOrigin: `chrome-extension://${BITWARDEN}`, fromTab: false };
    expect(set[1]!.request('web', workerRequest), 'a worker\'s request during the shutdown').toBe('block');
    expect(ctx.commands.get('browser_extension_reload_tabs'), 'commands unregistered').toBeUndefined();
  });

  it('stores a change of services in the profile settings and announces it', async () => {
    const { ctx, deps, events, stored } = setup();
    const handle = init(ctx, deps);
    expect(await ctx.commands.invoke('browser_extension_set_services', { extensionId: BITWARDEN, services: ['web'] }, ui), 'the answer').toEqual({ ok: true, value: { services: ['web'] } });
    expect(stored.current.enabled?.[BITWARDEN]?.services, 'the profile settings').toEqual(['web']);
    expect(events, 'announced').toEqual([`browser.extensions_changed ${BITWARDEN}`]);
    expect(handle.service.status()[0]!.services, 'the status reads it').toEqual(['web']);
    await handle.dispose?.();
  });

  it('lists every catalog extension with the services and hosts of the settings', async () => {
    const { ctx, deps } = setup({ enabled: { [BITWARDEN]: { services: ['web'], allowHosts: ['vault.test'] } } });
    const handle = init(ctx, deps);
    const [status, ...rest] = handle.service.status();
    expect(rest, 'one catalog entry').toEqual([]);
    expect(status, 'from the settings').toMatchObject({ extensionId: BITWARDEN, approved: null, services: ['web'], allowHosts: ['vault.test'] });
    await handle.dispose?.();
  });

  function changedCopy(): void {
    const store = new SqliteExtensionStore(db);
    const treeHash = 'e'.repeat(64);
    store.insert({
      extensionId: BITWARDEN,
      version: '1.0',
      name: 'Bitwarden',
      dir: `browser-extensions/${BITWARDEN}/1.0-${treeHash.slice(0, 12)}`,
      source: { kind: 'chrome_profile', profile: 'Default', writtenAt: '2026-11-01T00:00:00.000Z' },
      treeHash,
      manifestSha256: '0'.repeat(64),
      permissions: summarize({ manifest_version: 3, version: '1.0' }),
      verification: 'none',
      bytes: 1,
      importedAt: '2026-11-02T00:00:00.000Z',
      state: 'pending',
    });
    store.approve(BITWARDEN, '1.0', treeHash, '2026-11-03T00:00:00.000Z');
  }

  it('waits at dispose for the checks at start, which use the database, and posts nothing for a check that ends after dispose began', async () => {
    let finish: (checks: never) => void = () => undefined;
    const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    try {
      const { ctx, deps, posted } = setup();
      const handle = init(ctx, deps);
      let disposed = false;
      const done = handle.dispose?.()?.then(() => (disposed = true));
      await Promise.resolve();
      expect(disposed, 'dispose waits while the check runs').toBe(false);
      finish({ changed: [], offers: [{ extensionId: BITWARDEN, version: '9', source: { kind: 'chrome_profile', profile: 'Default' } }] } as never);
      await done;
      expect(disposed, 'done once the check ended').toBe(true);
      expect(posted, 'nothing posted').toEqual([]);
      await expect(handle.dispose?.(), 'a second dispose resolves').resolves.toBeUndefined();
      const late = await ctx.commands.invoke('browser_extension_set_services', { extensionId: BITWARDEN, services: ['web'] }, ui);
      expect(late.ok, 'a command after dispose answers without running').toBe(false);
      expect(checks, 'and runs no check').toHaveBeenCalledTimes(1);
    } finally {
      checks.mockRestore();
    }
  });

  it('posts nothing for checks that end after the dispose bound, passed or failed', async () => {
    for (const outcome of ['passed', 'failed'] as const) {
      let settle: () => void = () => undefined;
      const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockReturnValueOnce(
        new Promise((resolve, reject) => {
          settle = () => (outcome === 'passed' ? resolve({ changed: [], offers: [{ extensionId: BITWARDEN, version: '9', source: { kind: 'chrome_profile', profile: 'Default' } }] as never }) : reject(new Error('the disk is gone')));
        }),
      );
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const { ctx, deps, posted } = setup();
        const handle = init(ctx, deps);
        const done = handle.dispose?.();
        await vi.advanceTimersByTimeAsync(DISPOSE_CHECK_WAIT_MS);
        await done;
        settle();
        await vi.advanceTimersByTimeAsync(0);
        expect(posted, `nothing posted for a check that ${outcome} late`).toEqual([]);
      } finally {
        vi.useRealTimers();
        checks.mockRestore();
        error.mockRestore();
      }
    }
  });

  it('posts one alert when the checks at start fail and checks again at the next command that changes the sessions', async () => {
    const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockRejectedValueOnce(new Error('the disk is gone'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { ctx, deps, posted } = setup();
      const handle = init(ctx, deps);
      await ctx.commands.invoke('browser_extension_set_services', { extensionId: BITWARDEN, services: ['web'] }, ui);
      expect(checks, 'checked at start and again at the command').toHaveBeenCalledTimes(2);
      await handle.dispose?.();
      expect(posted.map((item) => [item.kind, item.message]), 'one alert').toEqual([['alert', 'Agide could not check the saved extensions and loaded none. Change an extension setting or restart Agide to try again.']]);
    } finally {
      checks.mockRestore();
      error.mockRestore();
    }
  });

  it('stops waiting for a stalled check at dispose after a bounded time', async () => {
    const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockReturnValueOnce(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { ctx, deps } = setup();
      const handle = init(ctx, deps);
      let disposed = false;
      void handle.dispose?.()?.then(() => (disposed = true));
      await vi.advanceTimersByTimeAsync(DISPOSE_CHECK_WAIT_MS - 1);
      expect(disposed, 'still waiting just before the bound').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(disposed, 'done at the bound').toBe(true);
    } finally {
      vi.useRealTimers();
      checks.mockRestore();
    }
  });

  it('answers a command after a bounded time while the check stalls', async () => {
    const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockReturnValueOnce(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { ctx, deps, stored } = setup();
      const handle = init(ctx, deps);
      let answer: unknown;
      void ctx.commands.invoke('browser_extension_set_services', { extensionId: BITWARDEN, services: ['web'] }, ui).then((value) => (answer = value));
      await vi.advanceTimersByTimeAsync(COMMAND_CHECK_WAIT_MS - 1);
      expect(answer, 'still waiting just before the bound').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answer, 'answered at the bound').toEqual({ ok: true, value: { services: ['web'] } });
      expect(stored.current.enabled?.[BITWARDEN]?.services, 'the setting is stored').toEqual(['web']);
      void handle.dispose?.();
      await vi.advanceTimersByTimeAsync(DISPOSE_CHECK_WAIT_MS);
    } finally {
      vi.useRealTimers();
      checks.mockRestore();
    }
  });

  it('keeps going when the inbox refuses the alert of failed checks, so dispose does not fail', async () => {
    const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockRejectedValueOnce(new Error('the disk is gone'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { ctx, deps } = setup();
      let tried = 0;
      (deps.inbox as { post: (item: NewItem) => unknown }).post = () => {
        tried += 1;
        throw new Error('the inbox is closed');
      };
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(tried, 'the post was tried').toBe(1));
      await expect(handle.dispose?.(), 'dispose resolves').resolves.toBeUndefined();
    } finally {
      checks.mockRestore();
      error.mockRestore();
    }
  });

  it('keeps going when the inbox refuses an item, so the checks at start and dispose do not fail', async () => {
    changedCopy();
    const { ctx, deps } = setup();
    let tried = 0;
    (deps.inbox as { post: (item: NewItem) => unknown }).post = () => {
      tried += 1;
      throw new Error('the inbox is closed');
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(tried, 'the post was tried').toBe(1));
      await expect(handle.dispose?.(), 'dispose resolves').resolves.toBeUndefined();
    } finally {
      error.mockRestore();
    }
  });

  it('posts an alert for an approved copy that differs from its record and does not list it as approved', async () => {
    const store = new SqliteExtensionStore(db);
    const treeHash = 'e'.repeat(64);
    store.insert({
      extensionId: BITWARDEN,
      version: '1.0',
      name: 'Bitwarden',
      dir: `browser-extensions/${BITWARDEN}/1.0-${treeHash.slice(0, 12)}`,
      source: { kind: 'chrome_profile', profile: 'Default', writtenAt: '2026-11-01T00:00:00.000Z' },
      treeHash,
      manifestSha256: '0'.repeat(64),
      permissions: summarize({ manifest_version: 3, version: '1.0' }),
      verification: 'none',
      bytes: 1,
      importedAt: '2026-11-02T00:00:00.000Z',
      state: 'pending',
    });
    store.approve(BITWARDEN, '1.0', treeHash, '2026-11-03T00:00:00.000Z');
    const { ctx, deps, posted } = setup();
    const handle = init(ctx, deps);
    await vi.waitFor(() => expect(posted.length, 'the checks at start are done').toBeGreaterThan(0));
    expect(posted.map((item) => [item.kind, item.origin, item.dedupeKey]), 'one alert').toEqual([['alert', 'browser:extension', `browser-extension-changed:${BITWARDEN}:${treeHash}`]]);
    expect(handle.service.status()[0]!.changedOnDisk, 'marked').toBe(true);
    await handle.dispose?.();
  });
});

describe('the monitor of newer versions', () => {
  const MINUTE = 60_000;
  const updates = (posted: readonly NewItem[]): string[] => posted.filter((item) => item.kind === 'status').map((item) => item.message);

  /** The approved row of 1.0, and the data folders of both browsers under the test's directory. */
  function browsersWithApproved(): NodeBrowserData {
    const store = new SqliteExtensionStore(db);
    const treeHash = 'e'.repeat(64);
    store.insert({
      extensionId: BITWARDEN,
      version: '1.0',
      name: 'Bitwarden',
      dir: `browser-extensions/${BITWARDEN}/1.0-${treeHash.slice(0, 12)}`,
      source: { kind: 'ardia_profile', profile: 'Default', writtenAt: '2026-11-01T00:00:00.000Z' },
      treeHash,
      manifestSha256: '0'.repeat(64),
      permissions: summarize({ manifest_version: 3, version: '1.0' }),
      verification: 'none',
      bytes: 1,
      importedAt: '2026-11-02T00:00:00.000Z',
      state: 'pending',
    });
    store.approve(BITWARDEN, '1.0', treeHash, '2026-11-03T00:00:00.000Z');
    return new NodeBrowserData({ chrome: join(dir, 'chrome-data'), ardia: join(dir, 'ardia-data') }, BITWARDEN, sharedSigningKey());
  }
  const addVersion = (browsers: NodeBrowserData, browser: 'chrome' | 'ardia', version: string, profileName: string): void =>
    browsers.add({ browser, profileFolder: 'Profile 1', profileName, version, files: { 'manifest.json': '{}' } });

  it('reads chrome-data and ardia-data under the data directory outside a normal Electron run', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    addVersion(browsers, 'chrome', '1.5', 'Work');
    const { ctx, deps } = setup();
    const handle = init(ctx, deps);
    const answer = await ctx.commands.invoke('browser_extensions_scan', {}, ui);
    expect(answer.ok && (answer.value as { candidates: { browser: string; version: string }[] }).candidates.map((candidate) => [candidate.browser, candidate.version]), 'both folders').toEqual([
      ['ardia', '2.0'],
      ['chrome', '1.5'],
    ]);
    await handle.dispose?.();
  });

  it('reads the roots the options give', async () => {
    browsersWithApproved();
    const other = new NodeBrowserData({ chrome: join(dir, 'elsewhere', 'c'), ardia: join(dir, 'elsewhere', 'a') }, BITWARDEN, sharedSigningKey());
    addVersion(other, 'ardia', '3.0', 'Home');
    const { ctx, deps } = setup();
    const handle = init(ctx, deps, { roots: [{ browser: 'ardia', dir: other.dirOf('ardia') }] });
    const answer = await ctx.commands.invoke('browser_extensions_scan', {}, ui);
    expect(answer.ok && (answer.value as { candidates: { version: string }[] }).candidates.map((candidate) => candidate.version), 'the given folder').toEqual(['3.0']);
    await handle.dispose?.();
  });

  it('posts the offer of the checks at start with the text of its browser, and resolves it when a scan finds a newer one', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const { ctx, deps, posted, resolved } = setup();
    const handle = init(ctx, deps);
    await vi.waitFor(() => expect(updates(posted), 'the offer of the checks at start').toEqual([`Bitwarden Password Manager 2.0 is in your Ardia profile Home. Import it?`]));
    expect(posted.at(-1), 'an update item of the extensions').toMatchObject({ origin: 'browser:extension', dedupeKey: `browser-extension-update:${BITWARDEN}:2.0` });
    addVersion(browsers, 'chrome', '3.0', 'Work');
    await ctx.commands.invoke('browser_extensions_scan', {}, ui);
    expect(resolved, 'the item of 2.0').toEqual([`browser-extension-update:${BITWARDEN}:2.0`]);
    expect(updates(posted).at(-1), 'the item of 3.0').toBe('Bitwarden Password Manager 3.0 is in your Chrome profile Work. Import it?');
    expect(handle.service.status()[0]!.update, 'the status shows it').toMatchObject({ version: '3.0', source: { kind: 'chrome_profile', profileName: 'Work' } });
    await handle.dispose?.();
  });

  it('resolves the offer when the extension changes, and answers the command when the inbox cannot resolve it', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const { ctx, deps, posted, resolved } = setup();
    const handle = init(ctx, deps);
    await vi.waitFor(() => expect(updates(posted), 'the offer of the checks at start').toHaveLength(1));
    expect(await ctx.commands.invoke('browser_extension_remove', { extensionId: BITWARDEN, clearData: false }, ui), 'the removal').toMatchObject({ ok: true });
    expect(resolved, 'the item of the removed extension').toEqual([`browser-extension-update:${BITWARDEN}:2.0`]);
    await handle.dispose?.();
  });

  it('sweeps the update items of an earlier run at start: resolves the stale ones and keeps the one of the best offer', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const item = (dedupeKey: string): HeldItem => ({ kind: 'status', source: 'app', origin: 'browser:extension', dedupeKey });
    const older = `browser-extension-update:${BITWARDEN}:1.5`;
    const removed = `browser-extension-update:${'c'.repeat(32)}:4.0`;
    const current = `browser-extension-update:${BITWARDEN}:2.0`;
    const other = { kind: 'status' as const, source: 'app' as const, origin: 'browser:extension', dedupeKey: `browser-extension-changed:${BITWARDEN}:x` };
    const { ctx, deps, posted, resolved, openKeys } = setup({}, undefined, [item(older), item(removed), item(current), other]);
    const handle = init(ctx, deps);
    await vi.waitFor(() => expect(resolved.sort(), 'the items of the older version and of the removed extension').toEqual([older, removed].sort()));
    expect(updates(posted), 'the item of the best offer is not posted again').toEqual([]);
    expect(openKeys().filter((key) => key.startsWith('browser-extension-update:')), 'the item of the best offer stays open').toEqual([current]);
    expect(openKeys(), 'an item that is not an update item stays open').toContain(other.dedupeKey);
    await handle.dispose?.();
  });

  it('logs an inbox that cannot resolve an item and goes on', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const { ctx, deps, posted } = setup();
    (deps.inbox as unknown as { resolveByDedupeKey: () => void }).resolveByDedupeKey = () => {
      throw new Error('the inbox is closed');
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(updates(posted), 'the offer of the checks at start').toHaveLength(1));
      expect(await ctx.commands.invoke('browser_extension_remove', { extensionId: BITWARDEN, clearData: false }, ui), 'the removal still answers').toMatchObject({ ok: true });
      expect(error, 'the failure is logged').toHaveBeenCalledWith('extensions: could not resolve an inbox item:', 'the inbox is closed');
      await handle.dispose?.();
    } finally {
      error.mockRestore();
    }
  });

  it('scans at the interval of the settings from a timer that stops at dispose', async () => {
    const browsers = browsersWithApproved();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { ctx, deps, posted } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 20 });
      const handle = init(ctx, deps);
      await vi.advanceTimersByTimeAsync(0);
      addVersion(browsers, 'ardia', '2.0', 'Home');
      await vi.advanceTimersByTimeAsync(20 * MINUTE - 1);
      expect(updates(posted), 'nothing before the interval').toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(updates(posted), 'the scan of the timer').toEqual(['Bitwarden Password Manager 2.0 is in your Ardia profile Home. Import it?']));
      const scan = vi.spyOn(NodeExtensionInstaller.prototype, 'scan');
      try {
        await handle.dispose?.();
        await vi.advanceTimersByTimeAsync(60 * MINUTE);
        expect(scan, 'no scan after dispose').not.toHaveBeenCalled();
      } finally {
        scan.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs no timer when the interval is 0, and starts one when the user sets an interval', async () => {
    browsersWithApproved();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scan = vi.spyOn(NodeExtensionInstaller.prototype, 'scan');
    try {
      const { ctx, deps, stored } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 });
      const handle = init(ctx, deps);
      await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);
      expect(scan, 'no scan').not.toHaveBeenCalled();
      expect(await ctx.commands.invoke('browser_extensions_set_monitor', { scanBrowsersAtStart: false, scanIntervalMinutes: 5 }, ui), 'the answer').toEqual({ ok: true, value: { monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 5 } } });
      expect(stored.current, 'stored').toMatchObject({ scanIntervalMinutes: 5 });
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(scan, 'the new interval runs').toHaveBeenCalledTimes(1);
      void handle.dispose?.();
      await vi.advanceTimersByTimeAsync(DISPOSE_CHECK_WAIT_MS);
    } finally {
      scan.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps the timer and posts nothing when a scan of the timer fails', async () => {
    browsersWithApproved();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scan = vi.spyOn(NodeExtensionInstaller.prototype, 'scan').mockRejectedValueOnce(new Error('the disk is gone'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { ctx, deps, posted } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 10 });
      const handle = init(ctx, deps);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(error, 'the failure is logged').toHaveBeenCalledWith('extensions: the scan of the browser profiles failed:', 'the disk is gone');
      expect(updates(posted), 'nothing posted').toEqual([]);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(scan, 'the next scan runs').toHaveBeenCalledTimes(2);
      void handle.dispose?.();
      await vi.advanceTimersByTimeAsync(DISPOSE_CHECK_WAIT_MS);
    } finally {
      scan.mockRestore();
      error.mockRestore();
      vi.useRealTimers();
    }
  });

  const item = (dedupeKey: string, over: Partial<HeldItem> = {}): HeldItem => ({ kind: 'status', source: 'app', origin: 'browser:extension', dedupeKey, ...over });
  const keyOf = (version: string): string => `browser-extension-update:${BITWARDEN}:${version}`;
  const updateKeys = (keys: readonly string[]): string[] => keys.filter((key) => key.startsWith('browser-extension-update:'));
  /** Tells when the gate handed the checks at start to the monitor. */
  const startedSpy = () => vi.spyOn(UpdateMonitor.prototype, 'started');

  it('leaves the update item of an imported extension alone while the start scan is off, until a scan no longer finds the version', async () => {
    const browsers = browsersWithApproved();
    const started = startedSpy();
    try {
      const { ctx, deps, posted, openKeys, changes } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 }, undefined, [item(keyOf('2.0'))]);
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(started, 'the checks at start ended').toHaveBeenCalled());
      expect([updateKeys(openKeys()), changes], 'the item stays open, nothing posted').toEqual([[keyOf('2.0')], []]);
      addVersion(browsers, 'ardia', '2.0', 'Home');
      await ctx.commands.invoke('browser_extensions_scan', {}, ui);
      expect([updateKeys(openKeys()), updates(posted)], 'a scan that finds the version keeps the item and does not post it twice').toEqual([[keyOf('2.0')], []]);
      rmSync(browsers.directoryOf('Profile 1', '2.0', 'ardia'), { recursive: true, force: true });
      await ctx.commands.invoke('browser_extensions_scan', {}, ui);
      expect(changes, 'a scan that no longer finds it resolves it as superseded').toEqual([`resolve ${keyOf('2.0')} superseded`]);
      await handle.dispose?.();
    } finally {
      started.mockRestore();
    }
  });

  it('resolves the update item of an extension that is no longer imported without any scan', async () => {
    browsersWithApproved();
    const started = startedSpy();
    const removed = `browser-extension-update:${'c'.repeat(32)}:4.0`;
    try {
      const { ctx, deps, changes, openKeys } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 }, undefined, [item(keyOf('2.0')), item(removed)]);
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(started, 'the checks at start ended').toHaveBeenCalled());
      expect([changes, updateKeys(openKeys())], 'only the item of the removed extension').toEqual([[`resolve ${removed} superseded`], [keyOf('2.0')]]);
      await handle.dispose?.();
    } finally {
      started.mockRestore();
    }
  });

  it('resolves the update item of an extension removed by a command that comes before the checks at start end', async () => {
    browsersWithApproved();
    let release: () => void = () => undefined;
    const original = NodeExtensionInstaller.prototype.startChecks;
    const checks = vi.spyOn(NodeExtensionInstaller.prototype, 'startChecks').mockImplementationOnce(function (this: NodeExtensionInstaller) {
      return new Promise((resolve) => (release = () => resolve(original.call(this))));
    });
    const started = startedSpy();
    try {
      const { ctx, deps, changes } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 }, undefined, [item(keyOf('2.0'))]);
      const handle = init(ctx, deps);
      const removal = ctx.commands.invoke('browser_extension_remove', { extensionId: BITWARDEN, clearData: false }, ui);
      await vi.waitFor(() => expect(changes, 'resolved at the removal').toEqual([`resolve ${keyOf('2.0')} superseded`]));
      expect(started, 'before the checks at start ended').not.toHaveBeenCalled();
      release();
      expect(await removal, 'the removal').toMatchObject({ ok: true });
      await handle.dispose?.();
    } finally {
      checks.mockRestore();
      started.mockRestore();
    }
  });

  it('resolves the old update item before it posts the new one, so the inbox never shows two of one extension', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const { ctx, deps, changes, peak } = setup({}, undefined, [item(keyOf('1.5'))]);
    const handle = init(ctx, deps);
    await vi.waitFor(() => expect(changes, 'resolve, then post').toEqual([`resolve ${keyOf('1.5')} superseded`, `post ${keyOf('2.0')}`]));
    expect(peak(), 'one open update item of the extension at any point').toBe(1);
    await handle.dispose?.();
  });

  it('counts a snoozed update item as open: it is not posted again and stays snoozed', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const started = startedSpy();
    try {
      const { ctx, deps, changes, stateOf } = setup({}, undefined, [item(keyOf('2.0'), { state: 'snoozed' }), item(keyOf('1.0'), { state: 'done' })]);
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(started, 'the checks at start ended').toHaveBeenCalled());
      expect(changes, 'nothing posted or resolved').toEqual([]);
      expect(stateOf(keyOf('2.0')), 'still snoozed').toBe('snoozed');
      await handle.dispose?.();
    } finally {
      started.mockRestore();
    }
  });

  it('leaves alone an item with the key of an update item but another origin or kind', async () => {
    browsersWithApproved();
    const started = startedSpy();
    try {
      const foreign = item(keyOf('1.5'), { origin: 'browser:other' });
      const alert = item(`browser-extension-update:${'c'.repeat(32)}:4.0`, { kind: 'alert' });
      const { ctx, deps, changes } = setup({}, undefined, [foreign, alert]);
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(started, 'the checks at start ended').toHaveBeenCalled());
      expect(changes, 'neither is resolved').toEqual([]);
      await handle.dispose?.();
    } finally {
      started.mockRestore();
    }
  });

  it('holds back the new update item while the old one cannot be resolved, and logs it', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const { ctx, deps, posted } = setup({}, undefined, [item(keyOf('1.5'))]);
    const inbox = deps.inbox as unknown as { resolveByDedupeKey: (key: string, resolution: string) => void };
    const resolveByDedupeKey = inbox.resolveByDedupeKey;
    inbox.resolveByDedupeKey = () => {
      throw new Error('the inbox is closed');
    };
    const started = startedSpy();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(started, 'the checks at start ended').toHaveBeenCalled());
      expect(error, 'the failure is logged').toHaveBeenCalledWith('extensions: could not resolve an inbox item:', 'the inbox is closed');
      expect(updates(posted), 'no new item while the old one is open').toEqual([]);
      inbox.resolveByDedupeKey = resolveByDedupeKey;
      await ctx.commands.invoke('browser_extensions_scan', {}, ui);
      expect(updates(posted), 'posted at the next sweep').toEqual(['Bitwarden Password Manager 2.0 is in your Ardia profile Home. Import it?']);
      await handle.dispose?.();
    } finally {
      started.mockRestore();
      error.mockRestore();
    }
  });

  it('posts and resolves nothing while the inbox cannot list its items, and logs it', async () => {
    const browsers = browsersWithApproved();
    addVersion(browsers, 'ardia', '2.0', 'Home');
    const { ctx, deps, posted, changes } = setup({}, undefined, [item(keyOf('1.5'))]);
    const inbox = deps.inbox as unknown as { list: (query: unknown) => unknown };
    const list = inbox.list;
    inbox.list = () => {
      throw new Error('the inbox is closed');
    };
    const started = startedSpy();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const handle = init(ctx, deps);
      await vi.waitFor(() => expect(started, 'the checks at start ended').toHaveBeenCalled());
      expect(error, 'the failure is logged').toHaveBeenCalledWith('extensions: could not read the inbox items:', 'the inbox is closed');
      expect([updates(posted), changes], 'nothing changed').toEqual([[], []]);
      inbox.list = list;
      await ctx.commands.invoke('browser_extensions_scan', {}, ui);
      expect(changes, 'the next sweep').toEqual([`resolve ${keyOf('1.5')} superseded`, `post ${keyOf('2.0')}`]);
      await handle.dispose?.();
    } finally {
      started.mockRestore();
      error.mockRestore();
    }
  });

  it('keeps the pending timer on a save of the switch alone, and restarts it on a save of the minutes', async () => {
    browsersWithApproved();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const scan = vi.spyOn(NodeExtensionInstaller.prototype, 'scan').mockResolvedValue([]);
    try {
      const { ctx, deps } = setup({ scanBrowsersAtStart: false, scanIntervalMinutes: 20 });
      const handle = init(ctx, deps);
      await vi.advanceTimersByTimeAsync(15 * MINUTE);
      await ctx.commands.invoke('browser_extensions_set_monitor', { scanBrowsersAtStart: false }, ui);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      expect(scan, 'the scan comes at the first interval').toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * MINUTE);
      await ctx.commands.invoke('browser_extensions_set_monitor', { scanIntervalMinutes: 20 }, ui);
      await vi.advanceTimersByTimeAsync(20 * MINUTE - 1);
      expect(scan, 'a save of the minutes starts the interval again').toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(scan, 'one interval after the save').toHaveBeenCalledTimes(2);
      void handle.dispose?.();
      await vi.advanceTimersByTimeAsync(DISPOSE_CHECK_WAIT_MS);
    } finally {
      scan.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('the test seam', () => {
  function fixture(): { path: string; id: string } {
    const key = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const path = join(dir, 'fixture');
    mkdirSync(path);
    writeFileSync(join(path, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Fixture', version: '1.0.0', key }));
    return { path, id: extensionIdOfKey(key)! };
  }

  it('exists only in hidden runs', async () => {
    delete process.env['AGIDE_HIDDEN'];
    const { ctx, deps } = setup();
    const handle = init(ctx, deps);
    expect(seam(), 'no seam in a normal run').toBeUndefined();
    await handle.dispose?.();
  });

  it('imports a directory as a pending version that the status list then shows, and goes at dispose', async () => {
    process.env['AGIDE_HIDDEN'] = '1';
    const { path, id } = fixture();
    const { ctx, deps } = setup({ enabled: { [id]: { services: ['web'] } } });
    const handle = init(ctx, deps);
    const version = await seam()!.importDirectory(path);
    expect(version, 'the pending row').toMatchObject({ extensionId: id, version: '1.0.0', state: 'pending', source: { kind: 'directory' } });
    const status = handle.service.status().find((entry) => entry.extensionId === id);
    expect(status, 'the run catalog has the fixture with the services of the settings').toMatchObject({ name: 'Fixture', pending: { version: '1.0.0' }, services: ['web'], allowHosts: [] });
    const state = await ctx.commands.invoke('browser_extensions_state', {}, ui);
    expect(state.ok && (state.value as { extensions: { extensionId: string; services: string[] }[] }).extensions.find((entry) => entry.extensionId === id)?.services, 'the state command shows them too').toEqual(['web']);
    const approved = await ctx.commands.invoke('browser_extension_approve', { extensionId: id, version: '1.0.0', treeHash: version.treeHash, acceptedPermissions: [] }, ui);
    expect(approved, 'the installer finds the copied folder intact and approves it').toMatchObject({ ok: true, value: { version: { state: 'approved', treeHash: version.treeHash } } });
    expect(seam()!.refusals(), 'no host, no refusal').toBe(0);
    expect(seam()!.loaded('web'), 'no host, nothing loaded').toEqual([]);
    await handle.dispose?.();
    expect(seam(), 'removed at dispose').toBeUndefined();
  });

  it('knows the imported directory again after a restart of a hidden run, and not in a normal run', async () => {
    process.env['AGIDE_HIDDEN'] = '1';
    const { path, id } = fixture();
    const first = setup();
    const before = init(first.ctx, first.deps);
    await seam()!.importDirectory(path);
    await before.dispose?.();
    const again = setup();
    const restarted = init(again.ctx, again.deps);
    expect(restarted.service.status().map((entry) => entry.extensionId), 'the hidden run lists it').toEqual([BITWARDEN, id]);
    await restarted.dispose?.();
    delete process.env['AGIDE_HIDDEN'];
    const normal = init(again.ctx, again.deps);
    expect(normal.service.status().map((entry) => entry.extensionId), 'a normal run lists the catalog only').toEqual([BITWARDEN]);
    await normal.dispose?.();
  });
});
