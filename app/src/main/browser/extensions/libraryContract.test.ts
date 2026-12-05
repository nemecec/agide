import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { compareVersions } from '../../../core/browser/extensions/manifestRules';

/**
 * What the app takes from electron-chrome-extensions: an exact version, the MIT licence that its notice
 * quotes, and the internal entry points of its routing that the host wraps. An upgrade that moves any of
 * them fails here first; the upgrade is a step of its own that reads the licence and the changelog again.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, '..', '..', '..', '..');
const NOTICE = readFileSync(resolve(APP, '..', 'NOTICE'), 'utf8');
const require = createRequire(import.meta.url);

const entry = require.resolve('electron-chrome-extensions');
const root = resolve(dirname(entry), '..', '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string; license: string; exports: Record<string, { import: string; require: string } | string> };
const entryFiles = manifest.exports['.'] as { import: string; require: string };

/** The files of the library that can run: the ES module that the app's main process imports, and the CommonJS file. */
const builds = [entryFiles.import, entryFiles.require].map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));

function expectEveryBuild(what: string, check: (text: string) => boolean): void {
  for (const build of builds) expect(check(build.text), `${what} in ${build.file}`).toBe(true);
}

/** The SHA-256 of `LICENSE.md` of electron-chrome-extensions 4.10.0, which reads "MIT License", "Copyright (c) 2021 Samuel Maddock". */
const RECORDED_LICENCE_SHA256 = 'c8e4420327c053bb685506bffc21bf1126e0bca9ea275aee3cda3cdb711f80d9';

const withoutAddresses = (text: string): string => text.replace(/ <[^<>@\s]+@[^<>\s]+>/g, '').trim();

describe('electron-chrome-extensions: version and licence', () => {
  it('is installed at 4.10.0 or later, and the app asks for exactly that version', () => {
    expect(compareVersions(manifest.version, '4.10.0'), `installed ${manifest.version}`).toBeGreaterThanOrEqual(0);
    const app = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(app.dependencies['electron-chrome-extensions'], 'the range in package.json').toBe(manifest.version);
  });

  it('declares the MIT licence', () => {
    expect(manifest.license, 'license field').toBe('MIT');
  });

  it('ships the licence text that was read, byte for byte', () => {
    const hash = createHash('sha256').update(readFileSync(join(root, 'LICENSE.md'))).digest('hex');
    expect(hash, 'SHA-256 of LICENSE.md').toBe(RECORDED_LICENCE_SHA256);
  });

  it('has its notice, and the notices of debug and ms, in NOTICE as written in the packages', () => {
    const library = readFileSync(join(root, 'LICENSE.md'), 'utf8').trim();
    expect(NOTICE, 'the licence of the library').toContain(library);
    const debugPackage = createRequire(entry).resolve('debug/package.json');
    const debugRoot = dirname(debugPackage);
    const msRoot = dirname(createRequire(debugPackage).resolve('ms/package.json'));
    const debugVersion = (JSON.parse(readFileSync(debugPackage, 'utf8')) as { version: string }).version;
    const msVersion = (JSON.parse(readFileSync(join(msRoot, 'package.json'), 'utf8')) as { version: string }).version;
    expect(NOTICE, 'the licence of debug without the e-mail address').toContain(withoutAddresses(readFileSync(join(debugRoot, 'LICENSE'), 'utf8')));
    expect(NOTICE, 'the licence of ms').toContain(readFileSync(join(msRoot, 'license.md'), 'utf8').trim());
    expect(NOTICE, 'the version of debug that the notice names').toContain(`debug ${debugVersion}`);
    expect(NOTICE, 'the version of ms that the notice names').toContain(`ms ${msVersion}`);
    expect(NOTICE, 'the repository that the package names').toContain((JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { repository: string }).repository);
  });

  it('keeps e-mail addresses out of NOTICE', () => {
    expect(NOTICE.match(/[\w.+-]+@[\w-]+\.[\w.-]+/g) ?? [], 'addresses in NOTICE').toEqual([]);
  });
});

describe('electron-chrome-extensions: entry points of the host', () => {
  it('registers the four routing channels on ipcMain and on each extension worker', () => {
    for (const registration of [
      'ipcMain.handle("crx-msg", this.onRouterMessage)',
      'ipcMain.handle("crx-msg-remote", this.onRemoteMessage)',
      'ipcMain.on("crx-add-listener", this.onAddListener)',
      'ipcMain.on("crx-remove-listener", this.onRemoveListener)',
      'serviceWorker.ipc.handle("crx-msg", this.onRouterMessage)',
      'serviceWorker.ipc.handle("crx-msg-remote", this.onRemoteMessage)',
      'serviceWorker.ipc.on("crx-add-listener", this.onAddListener)',
      'serviceWorker.ipc.on("crx-remove-listener", this.onRemoveListener)',
    ]) {
      expectEveryBuild(registration, (text) => text.includes(registration));
    }
  });

  it('names the delegate functions that the host replaces with wrappers', () => {
    for (const assignment of ['this.onRouterMessage = async (event, extensionId, handlerName, ...args)', 'this.onRemoteMessage = async (event, sessionPartition, handlerName, ...args)', 'this.onAddListener = (event, extensionId, eventName)', 'this.onRemoveListener = (event, extensionId, eventName)']) {
      expectEveryBuild(assignment, (text) => text.includes(assignment));
    }
    expectEveryBuild('the shared delegate', (text) => /static get\(\)\s*\{\s*return gRoutingDelegate/.test(text));
  });

  it('listens to the running status of workers, where the host runs after the library', () => {
    expectEveryBuild('running-status-changed listener', (text) => text.includes('serviceWorkers.on("running-status-changed"'));
    expectEveryBuild('scope check of the worker', (text) => text.includes('serviceWorker?.scope?.startsWith("chrome-extension://")'));
  });

  it('routes every call through ctx.router.onExtensionMessage with the extension id first', () => {
    expectEveryBuild('routed call with an id', (text) => text.includes('observer?.onExtensionMessage(event, extensionId, handlerName, ...args)'));
    expectEveryBuild('remote call without an id', (text) => text.includes('observer?.onExtensionMessage(event, void 0, handlerName, ...args)'));
    expectEveryBuild('the router method', (text) => text.includes('async onExtensionMessage(event, extensionId, handlerName, ...args)'));
    expectEveryBuild('handlers register on the router of the context', (text) => text.includes('this.ctx.router.apiHandler()'));
  });

  it('announces the popup it creates, so the host can add its guards', () => {
    expectEveryBuild('popup event', (text) => text.includes('this.ctx.emit("browser-action-popup-created", this.popup)'));
    expectEveryBuild('popup view', (text) => text.includes('new PopupView({'));
  });

  it('refuses a second instance for a session and registers its preload under the two ids', () => {
    expectEveryBuild('one instance per session', (text) => text.includes('Extensions instance already exists for the given session'));
    expectEveryBuild('frame preload id', (text) => text.includes('id: "crx-mv2-preload"'));
    expectEveryBuild('worker preload id', (text) => text.includes('id: "crx-mv3-preload"'));
    expectEveryBuild('preload registration on the session', (text) => text.includes('registerPreloadScript'));
  });

  it('registers the crx scheme with bypassCSP when it is imported, and answers it per session', () => {
    expectEveryBuild('crx scheme', (text) => text.includes('registerSchemesAsPrivileged([{ scheme: "crx", privileges: { bypassCSP: true } }])'));
    expectEveryBuild('crx protocol handler', (text) => text.includes('static handleCRXProtocol(session'));
  });

  it('keeps the router and the tab store on the context of each instance, and the shared delegate on the router', () => {
    expectEveryBuild('the context', (text) => /this\.ctx = \{\s*emit: this\.emit\.bind\(this\),\s*router,\s*session: session2,\s*store\s*\};/.test(text));
    expectEveryBuild('the router of the session', (text) => text.includes('const router = new ExtensionRouter(session2);'));
    expectEveryBuild('the store of the session', (text) => text.includes('const store = new ExtensionStore(impl);'));
    expectEveryBuild('the delegate on the router', (text) => text.includes('constructor(session2, delegate = RoutingDelegate.get()) {') && text.includes('this.delegate = delegate;'));
  });

  it('sends every event through ctx.router.sendEvent, the broadcast of cookie changes included, which the host replaces to filter them', () => {
    expectEveryBuild('the event sender', (text) => text.includes('sendEvent(targetExtensionId, eventName, ...args) {'));
    expectEveryBuild('the broadcast goes through it', (text) => /broadcastEvent\(eventName, \.\.\.args\) \{\s*this\.sendEvent\(void 0, eventName, \.\.\.args\);/.test(text));
    expectEveryBuild('cookie changes are broadcast', (text) => text.includes('this.ctx.router.broadcastEvent("cookies.onChanged", changeInfo)'));
  });

  it('looks tabs up with ctx.store.getTabById and getActiveTabOfCurrentWindow, as the call rules read them', () => {
    expectEveryBuild('the lookup by id', (text) => text.includes('getTabById(tabId) {'));
    expectEveryBuild('the active tab of the current window', (text) => text.includes('getActiveTabOfCurrentWindow() {'));
    expectEveryBuild('tabs.update reads the id or the active tab', (text) => text.includes('const tab = tabId ? this.ctx.store.getTabById(tabId) : this.ctx.store.getActiveTabOfCurrentWindow();'));
  });

  it('exports setSessionPartitionResolver, which the remote channel and the crx protocol use for a partition name', () => {
    expectEveryBuild('the resolver setter', (text) => /function setSessionPartitionResolver\(resolver\) \{\s*resolvePartitionImpl = resolver;\s*\}/.test(text));
    expectEveryBuild('the remote channel resolves through it', (text) => text.includes('const ses = sessionPartition === DEFAULT_SESSION ? getSessionFromEvent(event) : resolvePartition(sessionPartition);'));
    expectEveryBuild('the crx protocol resolves through it', (text) => text.includes('const remoteSession = partition === "_self" ? session2 : resolvePartition(partition);'));
    expect(/export \{\s*ElectronChromeExtensions,\s*setSessionPartitionResolver\s*\};/.test(builds[0]!.text), 'the export of the ES module').toBe(true);
    expect(builds[1]!.text.includes('setSessionPartitionResolver: () => setSessionPartitionResolver'), 'the export of the CommonJS file').toBe(true);
  });

  it('serves the action icons through the static ElectronChromeExtensions.handleCRXProtocol', () => {
    expectEveryBuild('the static handler', (text) => text.includes('static handleCRXProtocol(session2) {'));
  });

  it('exports the toolbar injection and the preload file that the app bundles', () => {
    expect(Object.keys(manifest.exports), 'export paths').toEqual(expect.arrayContaining(['.', './browser-action', './preload']));
    const browserActionFiles = manifest.exports['./browser-action'] as { import: string; require: string };
    expect(readFileSync(join(root, browserActionFiles.require), 'utf8').includes('injectBrowserAction: () => injectBrowserAction'), 'injectBrowserAction export of the CommonJS file').toBe(true);
    expect(/^export \{\s*injectBrowserAction\s*\};?$/m.test(readFileSync(join(root, browserActionFiles.import), 'utf8')), 'injectBrowserAction export of the ES module').toBe(true);
    expect(existsSync(join(root, 'dist', 'chrome-extension-api.preload.js')), 'preload file').toBe(true);
  });
});

describe('electron-chrome-extensions: bundling into the app window preload', () => {
  it('calls injectBrowserAction in the preload of the app window', () => {
    const preload = readFileSync(join(APP, 'src', 'preload', 'index.ts'), 'utf8');
    expect(/import \{ injectBrowserAction \} from 'electron-chrome-extensions\/browser-action';/.test(preload), 'import of the toolbar injection').toBe(true);
    expect(/^injectBrowserAction\(\);$/m.test(preload), 'the call').toBe(true);
  });

  it('bundles the library into the preload, where a sandboxed preload cannot require it', async () => {
    const config = (await import('../../../../electron.vite.config')).default as { preload?: { build?: { externalizeDeps?: unknown } } };
    expect(config.preload?.build?.externalizeDeps, 'externalizeDeps of the preload build').toEqual({ exclude: ['electron-chrome-extensions'] });
  });
});
