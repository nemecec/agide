import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../core/commands/index';
import { EXTENSION_CATALOG, EXTENSION_COMMANDS } from '../../core/browser/extensions/index';
import { toolsFrom } from '../../core/mcp/tools';
import { startAppModules, type AppModules } from '../appForTests';
import type { BrowserViews } from '../browser/views';
import { NO_EXTENSIONS, type ExtensionSessionHooks } from '../browser/extensions/hooks';
import type { ModuleContext } from '../context';
import * as extensionsModule from './extensions';

/**
 * The extensions module as the contracts step leaves it: its place in the module order, the service stand-ins, the commands that
 * answer `not_built`, and the hooks on the views. The builders of the store, the host and the download replace the stand-ins and
 * the answers, and the cases about the empty store, the empty status list and the `not_built` answers change with them; the
 * place in the module order and the registered commands stay.
 */

let dir: string;
let app: AppModules | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'extensions-graph-'));
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const ui = { kind: 'ui' } as const;
const ID = EXTENSION_CATALOG[0]!.id;

describe('the extensions module in the real module graph', () => {
  it('provides the service right after browser and before agents', async () => {
    app = await startAppModules({ dataDir: dir });
    const keys = Object.keys(app.services);
    expect(keys.slice(keys.indexOf('browser'), keys.indexOf('browser') + 3), 'browser, extensions, agents').toEqual(['browser', 'extensions', 'agents']);
  });

  it('starts with no recorded version, nothing to scan, an empty status list and nothing to check at start', async () => {
    app = await startAppModules({ dataDir: dir });
    const { extensions } = app.services;
    expect(extensions.store.list(), 'no recorded version').toEqual([]);
    expect(await extensions.installer.scan(), 'no Chrome profile data').toEqual([]);
    expect(extensions.status(), 'the stub lists no extension').toEqual([]);
    expect(await extensions.installer.startChecks(), 'nothing to check at start').toEqual({ changed: [], offers: [] });
  });

  it('registers every extension command for the user, answering not_built, and offers no tool', async () => {
    app = await startAppModules({ dataDir: dir });
    for (const id of Object.keys(EXTENSION_COMMANDS)) expect(app.commands.get(id), `${id} is registered`).toBeDefined();
    expect(await app.commands.invoke('browser_extensions_state', {}, ui), 'the state').toMatchObject({ ok: false, error: { code: 'not_built' } });
    expect(await app.commands.invoke('browser_extensions_scan', {}, ui), 'the scan').toMatchObject({ ok: false, error: { code: 'not_built' } });
    const names = toolsFrom(app.commands, 'app', 'default').map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('browser_extension')), 'no extension tool').toEqual([]);
  });

  it('answers not_built to the download commands, which wait for the user\'s decision about the Web Store', async () => {
    app = await startAppModules({ dataDir: dir });
    expect(await app.commands.invoke('browser_extension_web_store_check', { extensionId: ID }, ui), 'the check').toMatchObject({ ok: false, error: { code: 'not_built' } });
    expect(await app.commands.invoke('browser_extension_download', { extensionId: ID, version: '1.0' }, ui), 'the download').toMatchObject({ ok: false, error: { code: 'not_built' } });
    expect(await app.commands.invoke('browser_extension_download_cancel', { extensionId: ID }, ui), 'the cancel').toMatchObject({ ok: false, error: { code: 'not_built' } });
    await expect(app.services.extensions.installer.webStoreCheck(ID), 'the installer has no Web Store port').rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('the extensions module on the views', () => {
  function views() {
    const set: ExtensionSessionHooks[] = [];
    const fake = { setExtensionHooks: (hooks: ExtensionSessionHooks) => void set.push(hooks) } as unknown as BrowserViews;
    return { fake, set };
  }
  const context = (browserViews?: BrowserViews): ModuleContext => ({ commands: new CommandRegistry(), ...(browserViews === undefined ? {} : { browserViews }) }) as unknown as ModuleContext;
  const deps = {} as Parameters<typeof extensionsModule.init>[1];

  it('sets the hooks of a run without extensions and sets them again on dispose', async () => {
    const { fake, set } = views();
    const handle = extensionsModule.init(context(fake), deps);
    expect(set, 'set at init').toEqual([NO_EXTENSIONS]);
    expect(handle.service.host, 'the host of the service').toBe(NO_EXTENSIONS);
    await handle.dispose?.();
    expect(set, 'set back at dispose').toEqual([NO_EXTENSIONS, NO_EXTENSIONS]);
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
