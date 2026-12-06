import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import type { CommandResult } from '../src/core/commands/types';
import { resolveCoordSettings, type CoordSettings } from '../src/core/coord/settings';
import { createFakeCoord, FAKE_COORD_COMMANDS, type FakeCoord, type FakeCoordInitial } from '../src/renderer/panes/coord/testing/fakeCoordBackend';

/**
 * The handlers of the coordination commands for the end-to-end tests of the Resources pane, the lease chip and the settings
 * section. They run in the test process; the page reaches them through `window.__agideApi` (see `renderer/api.ts`), so the real
 * window runs its own code against the stand-in the unit tests use (`fakeCoordBackend.ts`). Every other command goes to the app.
 * A `coord_settings_set` that changes a resolved setting announces `coord.settings_changed` with the changed keys, as the app does.
 */
export interface CoordBackend extends FakeCoord {
  /** Sends an app event to the page, as the bus does. */
  announce(event: unknown): Promise<void>;
  /** Where `announce` goes; `attachCoordBackend` sets it. */
  onEvent(listener: (event: unknown) => Promise<void>): void;
  close(): void;
}

export function createCoordBackend(initial: FakeCoordInitial = {}): CoordBackend {
  const fake = createFakeCoord(initial);
  const answer = fake.invoke;
  let event: (value: unknown) => Promise<void> = async () => undefined;
  return Object.assign(fake, {
    invoke: (command: string, input: unknown): CommandResult => {
      const before = resolveCoordSettings(fake.state.settings);
      const result = answer(command, input);
      if (command !== 'coord_settings_set' || !result.ok) return result;
      const after = resolveCoordSettings(fake.state.settings);
      const keys = (Object.keys(after) as (keyof CoordSettings)[]).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
      if (keys.length > 0) void event({ type: 'coord.settings_changed', keys });
      return result;
    },
    announce: (value: unknown) => event(value),
    onEvent: (listener: (value: unknown) => Promise<void>) => void (event = listener),
    close: () => void (event = async () => undefined),
  });
}

/** Routes the page's coordination commands to the backend and lets the backend announce events to the page. */
export async function attachCoordBackend(page: Page, backend: CoordBackend): Promise<void> {
  const id = randomBytes(4).toString('hex');
  await page.exposeFunction(`__agideCoord${id}`, (command: string, input: unknown): CommandResult => backend.invoke(command, input));
  await page.evaluate(
    ({ suffix, commands }) => {
      const scope = globalThis as unknown as Record<string, any>;
      const original = scope['api'];
      const handled = new Set<string>(commands);
      const listeners = new Set<(event: unknown) => void>();
      scope['__agideApi'] = {
        invoke: (command: string, input?: unknown) => (handled.has(command) ? scope[`__agideCoord${suffix}`](command, input) : original.invoke(command, input)),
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
    },
    { suffix: id, commands: [...FAKE_COORD_COMMANDS] },
  );
  backend.onEvent(async (event) => {
    await page.evaluate((value) => (globalThis as unknown as { __agideEmit(event: unknown): void }).__agideEmit(value), event).catch(() => undefined);
  });
}
