import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../core/commands/index';
import { EXTENSION_CATALOG, EXTENSION_COMMANDS } from '../../core/browser/extensions/index';
import { toolsFrom } from '../../core/mcp/tools';
import { startAppModules, type AppModules } from '../appForTests';
import type { BrowserViews } from '../browser/views';
import { createAppEventBus } from '../../core/events/index';
import { openStore, type Database } from '../../core/store/index';
import { NO_EXTENSIONS, type ExtensionSessionHooks } from '../browser/extensions/hooks';
import { SHUTDOWN_HOOKS } from '../browser/extensions/requestDecision';
import type { ModuleContext } from '../context';
import * as extensionsModule from './extensions';
import { removeTrees } from '../../core/fixtures/tempTrees';

/**
 * The extensions module in the module graph of the app: its place in the module order, the store, installer and status list of a
 * new profile, the commands (the Web Store ones answer `not_built` while the download waits for the user's decision), and the
 * hooks on the views. Plain Node has no library, so the views get the hooks of a run without extensions at init and the hooks
 * that block every request of an extension at dispose.
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'extensions-graph-'));
});
afterEach(async () => {
  try {
    await app?.close();
    app = undefined;
  } finally {
    removeTrees(dir);
  }
});

const ui = { kind: 'ui' } as const;
const ID = EXTENSION_CATALOG[0]!.id;

describe('the extensions module in the real module graph', () => {
  it('provides the service right after browser and before agents', async () => {
    app = await startAppModules({ dataDir: dir });
    const keys = Object.keys(app.services);
    expect(keys.slice(keys.indexOf('browser'), keys.indexOf('browser') + 3), 'browser, extensions, agents').toEqual(['browser', 'extensions', 'agents']);
  });

  it('starts with no recorded version, nothing to scan, the catalog extension off in every service and nothing to check at start', async () => {
    app = await startAppModules({ dataDir: dir });
    const { extensions } = app.services;
    expect(extensions.store.list(), 'no recorded version').toEqual([]);
    expect(await extensions.installer.scan(), 'no Chrome profile data').toEqual([]);
    const status = extensions.status();
    expect(status.map((entry) => entry.extensionId), 'one entry, Bitwarden').toEqual([ID]);
    expect(status[0], 'nothing approved and no service').toMatchObject({ approved: null, services: [] });
    expect(await extensions.installer.startChecks(), 'nothing to check at start').toEqual({ changed: [], offers: [] });
  });

  it('registers every extension command for the user and offers no tool', async () => {
    app = await startAppModules({ dataDir: dir });
    for (const id of Object.keys(EXTENSION_COMMANDS)) expect(app.commands.get(id), `${id} is registered`).toBeDefined();
    const state = await app.commands.invoke('browser_extensions_state', {}, ui);
    expect(state, 'the state answers').toMatchObject({ ok: true });
    const entries = state.ok ? (state.value as { extensions: { extensionId: string; approved: unknown; services: string[] }[] }).extensions : [];
    expect(entries.map((entry) => entry.extensionId), 'the state lists Bitwarden only').toEqual([ID]);
    expect(entries[0], 'nothing approved and no service').toMatchObject({ approved: null, services: [] });
    expect(await app.commands.invoke('browser_extensions_scan', {}, ui), 'the scan answers with no candidate').toEqual({ ok: true, value: { candidates: [] } });
    const names = toolsFrom(app.commands, 'app', 'default').map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('browser_extension')), 'no extension tool').toEqual([]);
  });

  it('answers the scan settings with the state, takes a change of them, and finds an Ardia version under the data directory', async () => {
    app = await startAppModules({ dataDir: dir });
    const state = await app.commands.invoke('browser_extensions_state', {}, ui);
    expect(state.ok && (state.value as { monitor: unknown }).monitor, 'the defaults').toEqual({ scanBrowsersAtStart: true, scanIntervalMinutes: 60 });
    expect(await app.commands.invoke('browser_extensions_set_monitor', { scanBrowsersAtStart: false, scanIntervalMinutes: 0 }, ui), 'the change').toEqual({ ok: true, value: { monitor: { scanBrowsersAtStart: false, scanIntervalMinutes: 0 } } });
    mkdirSync(join(dir, 'ardia-data', 'Default', 'Extensions', ID, '2026.12.0_0'), { recursive: true });
    const scanned = await app.commands.invoke('browser_extensions_scan', {}, ui);
    expect(scanned.ok && (scanned.value as { candidates: { browser: string; version: string }[] }).candidates.map((candidate) => [candidate.browser, candidate.version]), 'the Ardia folder').toEqual([['ardia', '2026.12.0']]);
  });

  it('registers no command that downloads an extension', async () => {
    app = await startAppModules({ dataDir: dir });
    for (const id of ['browser_extension_web_store_check', 'browser_extension_download', 'browser_extension_download_cancel']) expect(app.commands.get(id), id).toBeUndefined();
  });
});

describe('the extensions module on the views', () => {
  let db: Database;
  beforeEach(() => {
    db = openStore(':memory:');
  });
  afterEach(() => {
    db.close();
  });

  function views() {
    const set: ExtensionSessionHooks[] = [];
    const fake = { setExtensionHooks: (hooks: ExtensionSessionHooks) => void set.push(hooks) } as unknown as BrowserViews;
    return { fake, set };
  }
  const context = (browserViews?: BrowserViews): ModuleContext =>
    ({ db, dataDir: dir, events: createAppEventBus(), commands: new CommandRegistry(), ...(browserViews === undefined ? {} : { browserViews }) }) as unknown as ModuleContext;
  const deps = {
    profile: { id: 'p', settings: () => ({}), store: { updateSettings: () => undefined } },
    inbox: { post: () => undefined },
    tree: {},
    browser: {},
  } as unknown as Parameters<typeof extensionsModule.init>[1];

  it('sets the hooks of a run without extensions at init and the hooks that block extension requests at dispose', async () => {
    const { fake, set } = views();
    const handle = extensionsModule.init(context(fake), deps);
    expect(set, 'set at init').toEqual([NO_EXTENSIONS]);
    expect(handle.service.host, 'the host of the service').toBe(NO_EXTENSIONS);
    await handle.dispose?.();
    expect(set, 'the blocking hooks at dispose').toEqual([NO_EXTENSIONS, SHUTDOWN_HOOKS]);
  });

  it('runs without views, as the tests do without Electron, and with views that cannot take hooks', async () => {
    const bare = extensionsModule.init(context(), deps);
    await bare.dispose?.();
    const plain = extensionsModule.init(context({} as BrowserViews), deps);
    await plain.dispose?.();
    expect(bare.service.status(), 'a service without views').toEqual(plain.service.status());
  });

  it('unregisters the commands on dispose', async () => {
    const ctx = context();
    const handle = extensionsModule.init(ctx, deps);
    expect(ctx.commands.get('browser_extensions_state'), 'registered').toBeDefined();
    await handle.dispose?.();
    expect(ctx.commands.get('browser_extensions_state'), 'unregistered').toBeUndefined();
  });
});
