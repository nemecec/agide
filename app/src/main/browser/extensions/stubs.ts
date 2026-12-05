import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Inert stand-ins for the APIs that Bitwarden 2026.10.2 touches and neither Electron nor the library provides. Each is a preload
 * of the session that acts only in `chrome-extension:` frames and workers, returns nothing and prints nothing. The side panel
 * goes in before the library's preload, which freezes the `chrome` object; the visible-tab capture goes in after it, onto the
 * `chrome.tabs` object that the library made.
 */
export interface Stub {
  readonly id: string;
  /** Registered before or after the library's preload. */
  readonly order: 'before' | 'after';
  /** The source of a function that runs in the main world of the extension's page or worker. */
  readonly mainWorld: string;
}

export const STUBS: readonly Stub[] = [
  {
    id: 'agide-crx-side-panel',
    order: 'before',
    mainWorld: `function () {
  const chrome = globalThis.chrome;
  if (typeof chrome !== 'object' || chrome === null || 'sidePanel' in chrome) return;
  const done = () => Promise.resolve();
  const empty = () => Promise.resolve({});
  Object.defineProperty(chrome, 'sidePanel', { value: Object.freeze({ setOptions: done, setPanelBehavior: done, open: done, getOptions: empty, getPanelBehavior: empty }), enumerable: true, configurable: true });
}`,
  },
  {
    id: 'agide-crx-capture-visible-tab',
    order: 'after',
    mainWorld: `function () {
  const tabs = globalThis.chrome && globalThis.chrome.tabs;
  if (typeof tabs !== 'object' || tabs === null || 'captureVisibleTab' in tabs) return;
  tabs.captureVisibleTab = () => Promise.resolve(undefined);
}`,
  },
];

/**
 * The preload file of a stub: it runs the stub's function in the main world of extension frames and extension workers only. A
 * worker's `location` is its script address, so a page's own service worker (an https address) gets nothing.
 */
export function stubPreloadSource(stub: Stub): string {
  return `"use strict";
(() => {
  if (!(typeof location === "object" && location !== null && String(location.href).startsWith("chrome-extension://"))) return;
  const { contextBridge, webFrame } = require("electron");
  const func = ${stub.mainWorld};
  if ("executeInMainWorld" in contextBridge) contextBridge.executeInMainWorld({ func });
  else webFrame.executeJavaScript("(" + func.toString() + ")();");
})();
`;
}

/** Writes the preload file of each stub into `dir` (replacing the file of an earlier start) and returns their paths by id. */
export function writeStubPreloads(dir: string): ReadonlyMap<string, string> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const paths = new Map<string, string>();
  for (const stub of STUBS) {
    const path = join(dir, `${stub.id}.js`);
    const partial = `${path}.${process.pid}.tmp`;
    writeFileSync(partial, stubPreloadSource(stub), { mode: 0o600 });
    renameSync(partial, path);
    paths.set(stub.id, path);
  }
  return paths;
}
