import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import type { BrowserActionState } from '../src/renderer/panes/browser/extensions/actionTypes';
import { createFakeExtensions, FAKE_COMMANDS, type FakeExtensions, type FakeInitial } from '../src/renderer/testing/extensions/fakeBackend';

/**
 * The handlers of the extension commands and the extension library's toolbar API, for the end-to-end tests of the interface: the
 * settings section and the buttons in the tab chrome. Both run in the test process; the page reaches the handlers through
 * `window.__agideApi` and the toolbar API through `window.__agideBrowserAction` (see `renderer/api.ts` and
 * `renderer/panes/browser/extensionActionsApi.ts`), so the real window runs its own code against stand-ins. The handlers are
 * `fakeBackend.ts`, the ones the unit tests use. The three Web Store commands are not answered: they reach the app, which answers
 * `not_built`, and the interface does not call them.
 *
 * `browser_tab_state` is the app's own answer with `contentsId` and `extensions` added for the services a test names, since the
 * extension host that reports them for a real tab is another part of the build.
 */
export interface ExtensionsBackend extends FakeExtensions {
  /** The state that the toolbar API answers for a partition such as `persist:web`. */
  readonly toolbar: Record<string, BrowserActionState>;
  /** What `browser_tab_state` reports for the tabs of a service. */
  readonly tabExtensions: Record<string, { readonly contentsId: number; readonly extensions: readonly { readonly id: string; readonly title: string }[] }>;
  /** What the page asked of the toolbar API, in order. */
  readonly toolbarCalls: { readonly operation: string; readonly args: readonly unknown[] }[];
  /** Sends an app event to the page, as the bus does. */
  announce(event: unknown): Promise<void>;
  /** The library announces a change of a partition: the listeners of its `update` event in the page run. */
  announceToolbar(partition: string): Promise<void>;
  /** Where `announce` goes; `attachExtensionsBackend` sets it. */
  onEvent(listener: (event: unknown) => void): void;
  /** Where `announceToolbar` goes; `attachExtensionsBackend` sets it. */
  onToolbar(listener: (state: BrowserActionState) => void): void;
  close(): void;
}

export function createExtensionsBackend(initial: FakeInitial = {}): ExtensionsBackend {
  const fake = createFakeExtensions(initial);
  let event: (value: unknown) => void = () => undefined;
  let toolbarUpdate: (state: BrowserActionState) => void = () => undefined;
  const backend: ExtensionsBackend = Object.assign(fake, {
    toolbar: {} as Record<string, BrowserActionState>,
    tabExtensions: {} as ExtensionsBackend['tabExtensions'],
    toolbarCalls: [] as ExtensionsBackend['toolbarCalls'],
    announce: async (value: unknown) => event(value),
    announceToolbar: async (partition: string) => toolbarUpdate(backend.toolbar[partition] ?? { actions: [] }),
    onEvent: (listener: (value: unknown) => void) => void (event = listener),
    onToolbar: (listener: (state: BrowserActionState) => void) => void (toolbarUpdate = listener),
    close: () => {
      event = () => undefined;
      toolbarUpdate = () => undefined;
    },
  });
  return backend;
}

/** Routes the page's extension commands, tab state and toolbar API to the backend. */
export async function attachExtensionsBackend(page: Page, backend: ExtensionsBackend): Promise<void> {
  const id = randomBytes(4).toString('hex');
  await page.exposeFunction(`__agideExt${id}`, (command: string, input: unknown): CommandResult => backend.invoke(command, input));
  await page.exposeFunction(`__agideExtTab${id}`, (service: string) => backend.tabExtensions[service] ?? null);
  await page.exposeFunction(`__agideExtToolbar${id}`, (operation: string, args: unknown[]) => {
    backend.toolbarCalls.push({ operation, args });
    return operation === 'getState' ? (backend.toolbar[String(args[0])] ?? { actions: [] }) : undefined;
  });
  await page.evaluate(
    ({ suffix, commands }) => {
      const scope = globalThis as unknown as Record<string, any>;
      const original = scope['api'];
      const handled = new Set<string>(commands);
      const toBackend = (command: string, input?: unknown): Promise<unknown> => scope[`__agideExt${suffix}`](command, input);
      const toolbar = (operation: string, ...args: unknown[]): Promise<any> => scope[`__agideExtToolbar${suffix}`](operation, args);
      const listeners = new Set<(event: unknown) => void>();
      scope['__agideApi'] = {
        invoke: async (command: string, input?: unknown) => {
          if (handled.has(command)) return toBackend(command, input);
          const result = await original.invoke(command, input);
          if (command !== 'browser_tab_state' || !result.ok || !result.value.known) return result;
          const tab = await scope[`__agideExtTab${suffix}`](result.value.service);
          return tab === null ? result : { ok: true, value: { ...result.value, contentsId: tab.contentsId, extensions: tab.extensions } };
        },
        listCommands: () => original.listCommands(),
        subscribe: (listener: (event: unknown) => void) => {
          listeners.add(listener);
          const off = original.subscribe(listener);
          return () => {
            listeners.delete(listener);
            off();
          };
        },
      };
      scope['__agideEmit'] = (event: unknown) => listeners.forEach((listener) => listener(event));
      const updates = new Set<(state: unknown) => void>();
      scope['__agideBrowserAction'] = {
        getState: async (partition: string) => {
          const state = await toolbar('getState', partition);
          updates.forEach((listener) => listener(state));
          return state;
        },
        activate: (partition: string, details: unknown) => toolbar('activate', partition, details),
        addObserver: (partition: string) => void toolbar('addObserver', partition),
        removeObserver: (partition: string) => void toolbar('removeObserver', partition),
        addEventListener: (_name: string, listener: (state: unknown) => void) => void updates.add(listener),
        removeEventListener: (_name: string, listener: (state: unknown) => void) => void updates.delete(listener),
      };
      scope['__agideFireUpdate'] = (state: unknown) => updates.forEach((listener) => listener(state));
    },
    { suffix: id, commands: [...FAKE_COMMANDS] },
  );
  backend.onEvent((event) => void page.evaluate((value) => (globalThis as unknown as { __agideEmit(event: unknown): void }).__agideEmit(value), event).catch(() => undefined));
  backend.onToolbar((state) => void page.evaluate((value) => (globalThis as unknown as { __agideFireUpdate(state: unknown): void }).__agideFireUpdate(value), state).catch(() => undefined));
}
