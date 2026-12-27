import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus, type AppEvent } from '../../core/events/index';
import { openStore, type Database } from '../../core/store/index';
import type { Desktop, DesktopNotification } from '../context';
import { initModules, type InitializedModules } from '../modules';
import { removeTrees } from '../../core/fixtures/tempTrees';

let dir: string;
let db: Database;
let modules: InitializedModules | undefined;
let registry: CommandRegistry;
let events: AppEvent[];
let notifications: DesktopNotification[];
let resumeListeners: Set<() => void>;
const saved = { ...process.env };

const desktop: Desktop = {
  notify: (notification) => void notifications.push(notification),
  setBadgeCount: () => undefined,
  onResume: (listener) => {
    resumeListeners.add(listener);
    return () => void resumeListeners.delete(listener);
  },
};

async function start(): Promise<InitializedModules> {
  const bus = createAppEventBus();
  bus.onAny((event) => events.push(event));
  registry = new CommandRegistry();
  modules = await initModules({ events: bus, commands: registry, db, dataDir: dir, desktop });
  return modules;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inbox-wiring-'));
  delete process.env['CLAUDE_CONFIG_DIR'];
  notifications = [];
  events = [];
  resumeListeners = new Set();
  db = openStore(':memory:');
});
afterEach(async () => {
  try {
    vi.useRealTimers();
    await modules?.dispose();
    modules = undefined;
    db.close();
    process.env = { ...saved };
  } finally {
    removeTrees(dir);
  }
});

describe('the inbox module', () => {
  it('opens the item of a notification when the notification is clicked', async () => {
    const { services } = await start();
    const { item } = services.inbox.post({ folderId: null, kind: 'input', source: 'agent', origin: 'mcp:inbox_ask', message: 'Which branch?', textAuthor: 'agent', sessionId: 's1' });
    expect(notifications, 'the item notified').toHaveLength(1);
    notifications[0]?.onClick?.();
    await expect.poll(() => events.filter((event) => event.type === 'ui.inbox_open_item'), { message: 'the click opens the item in the inbox' }).toEqual([{ type: 'ui.inbox_open_item', itemId: item.id }]);
  });

  it('focuses the session of a terminal-dialog reminder when its notification is clicked', async () => {
    const { services } = await start();
    const folder = services.tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = services.tree.createLeaf({ titleSource: 'user', title: 'Claude session', parentId: folder.id, surfaceType: 'claude-session', surfaceId: 's1' });
    services.inbox.post({
      folderId: folder.id,
      kind: 'input',
      urgency: 'high',
      source: 'app',
      origin: 'hooks:terminal_dialog',
      message: 'Claude session: a permission dialog waits in its terminal',
      textAuthor: 'app',
      sessionId: 's1',
      linkNodeId: leaf.id,
      payload: { focusLink: true },
    });
    notifications[0]?.onClick?.();
    await expect.poll(() => events.filter((event) => event.type === 'ui.focus_node'), { message: 'the click brings the terminal to the front' }).toEqual([{ type: 'ui.focus_node', nodeId: leaf.id, userRequested: true }]);
    expect(events.some((event) => event.type === 'ui.inbox_open_item'), 'the inbox is not opened').toBe(false);
  });

  it('wakes the snoozed items that are due when the Mac wakes from sleep, before the scheduler timer would', async () => {
    const { services } = await start();
    const { item } = services.inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'mcp:inbox_post', message: 'Later', textAuthor: 'agent' });
    services.inbox.snooze(item.id, new Date(Date.now() + 150).toISOString());
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(services.inbox.get(item.id)?.state, 'the scheduler timer has not run yet').toBe('snoozed');
    for (const listener of resumeListeners) listener();
    expect(services.inbox.get(item.id)?.state, 'the wake returns the item').toBe('new');
  });

  it('stops listening for the wake when the app closes', async () => {
    const { dispose } = await start();
    expect(resumeListeners.size, 'the modules listen for the wake while running').toBeGreaterThan(0);
    await dispose();
    modules = undefined;
    expect(resumeListeners.size, 'no listener is left after the close').toBe(0);
  });

  it('removes done items older than the retention at the start and keeps the rest', async () => {
    const { services, dispose } = await start();
    const day = 86_400_000;
    const insert = (id: string, state: 'new' | 'done', daysAgo: number) => {
      const at = new Date(Date.now() - daysAgo * day).toISOString();
      db.prepare(
        `INSERT INTO inbox_items (id, kind, state, source, origin, message, text_author, created_at, updated_at, done_at, resolution)
         VALUES (?, 'status', ?, 'app', 'o', 'm', 'app', ?, ?, ?, ?)`,
      ).run(id, state, at, at, state === 'done' ? at : null, state === 'done' ? 'viewed' : null);
    };
    insert('old-done', 'done', 100);
    insert('recent-done', 'done', 10);
    insert('old-open', 'new', 100);
    expect(services.inbox.get('old-done')?.state, 'the row is in the store before the restart').toBe('done');
    await dispose();
    modules = undefined;
    const again = await start();
    expect(again.services.inbox.get('old-done'), 'a done item older than ninety days is removed at the start').toBeUndefined();
    expect(again.services.inbox.get('recent-done')?.state, 'a recent done item stays').toBe('done');
    expect(again.services.inbox.get('old-open')?.state, 'an old open item stays').toBe('new');
  });

  it('tells the open task panes about a change through tasks.changed', async () => {
    const { services } = await start();
    const folder = services.tree.createFolder({ titleSource: 'user', title: 'P' });
    const created = await registry.invoke('task_create', { title: 'Write the report', folderId: folder.id }, { kind: 'ui' });
    expect(created.ok, 'the task is created').toBe(true);
    expect(events.filter((event) => event.type === 'tasks.changed'), 'the event names the folder of the task').toEqual([{ type: 'tasks.changed', folderId: folder.id }]);
  });

  describe('the retention schedule', () => {
    const DAY = 86_400_000;
    const HOUR = 3_600_000;
    /** The fake clock holds the timers of an hour and more. The shorter ones, such as the sweep that coordination runs every second, stay on the real clock: a day of them is tens of thousands of steps. */
    const startWithFakeTimers = async () => {
      const real = globalThis.setTimeout;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
      const fake = globalThis.setTimeout;
      globalThis.setTimeout = ((work: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => (ms < HOUR ? real : fake)(work, ms, ...args)) as typeof setTimeout;
      const running = await start();
      const purge = vi.spyOn(running.services.inbox, 'purgeDone');
      return { running, purge };
    };

    it('purges again every day while the app runs', async () => {
      const { purge } = await startWithFakeTimers();
      await vi.advanceTimersByTimeAsync(DAY + 1000);
      expect(purge, 'one more run after a day').toHaveBeenCalledTimes(1);
    });

    it('stops when the app closes', async () => {
      const { running, purge } = await startWithFakeTimers();
      await running.dispose();
      modules = undefined;
      await vi.advanceTimersByTimeAsync(3 * DAY);
      expect(purge, 'no run after the close, and no timer is left to make one').not.toHaveBeenCalled();
    });
  });
});

it('expires questions from the previous process during module startup', async () => {
  const first = await start();
  const item = first.services.inbox.post({ folderId: null, kind: 'input', source: 'app', origin: 'tasks:trust', message: 'Allow?', textAuthor: 'app' }).item;
  await first.dispose(); modules = undefined;
  const second = await start();
  expect(second.services.inbox.get(item.id)?.state, 'module startup expires process questions').toBe('done');
  expect(second.services.inbox.get(item.id)?.resolution, 'startup records expiry').toBe('expired');
});
