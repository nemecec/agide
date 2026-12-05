import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXTENSION_CATALOG } from '../../core/browser/extensions/catalog';
import { extensionIdOfKey, summarize } from '../../core/browser/extensions/manifestRules';
import { NodeExtensionInstaller } from '../../core/browser/extensions/install/NodeExtensionInstaller';
import { SqliteExtensionStore } from '../../core/browser/extensions/store/SqliteExtensionStore';
import type { BrowserExtensionSettingsInput } from '../../core/browser/extensions/settings';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import type { NewItem } from '../../core/inbox/types';
import { openStore, type Database } from '../../core/store/index';
import type { BrowserViews } from '../browser/views';
import { NO_EXTENSIONS, type ExtensionSessionHooks } from '../browser/extensions/hooks';
import { SHUTDOWN_HOOKS } from '../browser/extensions/requestDecision';
import type { ModuleContext } from '../context';
import { BLOCKED_RETENTION_MS, COMMAND_CHECK_WAIT_MS, DISPOSE_CHECK_WAIT_MS, init, type ExtensionsDeps, type ExtensionsTestSeam } from './extensions';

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
  if (hiddenBefore === undefined) delete process.env['AGIDE_HIDDEN'];
  else process.env['AGIDE_HIDDEN'] = hiddenBefore;
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup(input: BrowserExtensionSettingsInput = {}, views?: BrowserViews) {
  const bus = createAppEventBus();
  const events: string[] = [];
  bus.onAny((event) => {
    if (event.type === 'browser.extensions_changed') events.push(`${event.type} ${event.extensionId}`);
  });
  const posted: NewItem[] = [];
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
    inbox: { post: (item: NewItem) => (posted.push(item), { item, coalesced: false }) },
    tree: {},
    browser: {},
  } as unknown as ExtensionsDeps;
  return { ctx, deps, posted, events, stored };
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

  it('keeps the download commands answering not_built', async () => {
    const { ctx, deps } = setup();
    const handle = init(ctx, deps);
    for (const [id, input] of [
      ['browser_extension_web_store_check', { extensionId: BITWARDEN }],
      ['browser_extension_download', { extensionId: BITWARDEN, version: '1.0' }],
      ['browser_extension_download_cancel', { extensionId: BITWARDEN }],
    ] as const) {
      expect(await ctx.commands.invoke(id, input, ui), id).toMatchObject({ ok: false, error: { code: 'not_built' } });
    }
    await expect(handle.service.installer.webStoreCheck(BITWARDEN), 'no Web Store port').rejects.toMatchObject({ code: 'unavailable' });
    await handle.dispose?.();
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
      finish({ changed: [], offers: [{ extensionId: BITWARDEN, version: '9', source: { kind: 'web_store' } }] } as never);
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
          settle = () => (outcome === 'passed' ? resolve({ changed: [], offers: [{ extensionId: BITWARDEN, version: '9', source: { kind: 'web_store' } }] as never }) : reject(new Error('the disk is gone')));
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
