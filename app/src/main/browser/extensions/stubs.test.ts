import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { STUBS, stubPreloadSource, type Stub } from './stubs';

const byId = (id: string): Stub => {
  const stub = STUBS.find((entry) => entry.id === id);
  if (stub === undefined) throw new Error(`no stub ${id}`);
  return stub;
};

/** Runs a stub's preload in a stand-in for a preload context and returns what reached the main world. */
function runPreload(stub: Stub, where: { href: string; type?: string; executeInMainWorld?: boolean }, chrome: Record<string, unknown>) {
  const printed: unknown[] = [];
  const ran: string[] = [];
  const mainWorld = { chrome };
  const contextBridge = where.executeInMainWorld === false
    ? {}
    : { executeInMainWorld: ({ func }: { func: () => void }) => { ran.push('contextBridge'); runInNewContext(`(${func.toString()})()`, { globalThis: mainWorld, ...mainWorld, Promise, Object }); } };
  const webFrame = { executeJavaScript: (code: string) => { ran.push('webFrame'); runInNewContext(code, { globalThis: mainWorld, ...mainWorld, Promise, Object }); } };
  const console = { log: (...args: unknown[]) => printed.push(args), warn: (...args: unknown[]) => printed.push(args), error: (...args: unknown[]) => printed.push(args), info: (...args: unknown[]) => printed.push(args), debug: (...args: unknown[]) => printed.push(args) };
  runInNewContext(stubPreloadSource(stub), {
    require: (id: string) => {
      if (id !== 'electron') throw new Error(`the stub asked for ${id}`);
      return { contextBridge, webFrame };
    },
    process: { type: where.type ?? 'renderer' },
    location: { href: where.href },
    console,
  });
  return { printed, ran };
}

describe('the stubs of the APIs Bitwarden touches and neither Electron nor the library provides', () => {
  it('lists the side panel before the library and the visible-tab capture after it', () => {
    expect(STUBS.map((stub) => [stub.id, stub.order]), 'the stub list').toEqual([
      ['agide-crx-side-panel', 'before'],
      ['agide-crx-capture-visible-tab', 'after'],
    ]);
  });

  it('agide-crx-side-panel: gives an extension page an inert chrome.sidePanel that answers nothing', async () => {
    const chrome: Record<string, unknown> = { runtime: {} };
    const { printed, ran } = runPreload(byId('agide-crx-side-panel'), { href: 'chrome-extension://abc/popup.html' }, chrome);
    expect(ran, 'it ran in the main world').toEqual(['contextBridge']);
    const sidePanel = chrome['sidePanel'] as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of ['setOptions', 'setPanelBehavior', 'open']) await expect(sidePanel[name]?.({ enabled: false }), name).resolves.toBeUndefined();
    await expect(sidePanel['getOptions']?.({}), 'getOptions').resolves.toEqual({});
    await expect(sidePanel['getPanelBehavior']?.(), 'getPanelBehavior').resolves.toEqual({});
    expect(printed, 'nothing printed').toEqual([]);
  });

  it('agide-crx-side-panel: runs in an extension worker and leaves an existing side panel as it is', () => {
    const existing = { setOptions: () => 'real' };
    const chrome: Record<string, unknown> = { sidePanel: existing };
    const { ran } = runPreload(byId('agide-crx-side-panel'), { href: 'chrome-extension://abc/background.js', type: 'service-worker' }, chrome);
    expect(ran, 'it ran in the worker').toEqual(['contextBridge']);
    expect(chrome['sidePanel'], 'the real API stays').toBe(existing);
  });

  it('agide-crx-capture-visible-tab: adds an inert chrome.tabs.captureVisibleTab after the library made chrome.tabs', async () => {
    const tabs: Record<string, unknown> = { query: () => [] };
    const { printed } = runPreload(byId('agide-crx-capture-visible-tab'), { href: 'chrome-extension://abc/popup.html' }, { tabs });
    await expect((tabs['captureVisibleTab'] as () => Promise<unknown>)(), 'captureVisibleTab').resolves.toBeUndefined();
    expect(printed, 'nothing printed').toEqual([]);
  });

  it('agide-crx-capture-visible-tab: does nothing without chrome.tabs and keeps a real capture', () => {
    const chrome: Record<string, unknown> = {};
    expect(() => runPreload(byId('agide-crx-capture-visible-tab'), { href: 'chrome-extension://abc/popup.html' }, chrome), 'no tabs API').not.toThrow();
    const real = () => 'real';
    const tabs: Record<string, unknown> = { captureVisibleTab: real };
    runPreload(byId('agide-crx-capture-visible-tab'), { href: 'chrome-extension://abc/popup.html' }, { tabs });
    expect(tabs['captureVisibleTab'], 'the real one stays').toBe(real);
  });

  for (const stub of STUBS) {
    it(`${stub.id}: does nothing in a page's own service worker`, () => {
      const chrome: Record<string, unknown> = { tabs: {} };
      const { ran } = runPreload(stub, { href: 'https://page.example/sw.js', type: 'service-worker' }, chrome);
      expect(ran, 'never reaches the main world of a page\'s worker').toEqual([]);
      expect(Object.keys(chrome), 'chrome unchanged').toEqual(['tabs']);
    });

    it(`${stub.id}: does nothing in a web page and prints nothing`, () => {
      const chrome: Record<string, unknown> = { tabs: {} };
      const { printed, ran } = runPreload(stub, { href: 'https://page.example/' }, chrome);
      expect(ran, 'never reaches the main world of a page').toEqual([]);
      expect(Object.keys(chrome), 'the page\'s chrome object is untouched').toEqual(['tabs']);
      expect(printed, 'nothing printed').toEqual([]);
    });

    it(`${stub.id}: uses the frame's script runner where the bridge cannot run in the main world`, () => {
      const { ran } = runPreload(stub, { href: 'chrome-extension://abc/popup.html', executeInMainWorld: false }, { tabs: {} });
      expect(ran, 'the fallback').toEqual(['webFrame']);
    });
  }
});

describe('writeStubPreloads', () => {
  it('writes one preload file per stub and replaces the files of an earlier start', async () => {
    const { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { writeStubPreloads } = await import('./stubs');
    const dir = mkdtempSync(join(tmpdir(), 'agide-stubs-'));
    try {
      const target = join(dir, 'preloads');
      const first = writeStubPreloads(target);
      writeFileSync(first.get('agide-crx-side-panel')!, 'changed');
      const second = writeStubPreloads(target);
      expect([...second.keys()], 'one file per stub').toEqual(STUBS.map((stub) => stub.id));
      expect(readFileSync(second.get('agide-crx-side-panel')!, 'utf8'), 'the file of the earlier start is replaced').toBe(stubPreloadSource(STUBS[0]!));
      expect(readdirSync(target).sort(), 'no partial file left').toEqual(STUBS.map((stub) => `${stub.id}.js`).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
