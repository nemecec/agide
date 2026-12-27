import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Listener = () => void;
const shown: FakeNotification[] = [];
class FakeNotification {
  static isSupported = () => true;
  readonly listeners = new Map<string, Listener>();
  constructor(readonly options: { title: string; body: string }) {
    shown.push(this);
  }
  on(event: string, listener: Listener): this {
    this.listeners.set(event, listener);
    return this;
  }
  show(): void {}
}

const windowAt = (url: string) => ({ isDestroyed: () => false, isMinimized: () => true, restore: vi.fn(), focus: vi.fn(), webContents: { getURL: () => url } });
const windows: ReturnType<typeof windowAt>[] = [];
const messageDialog = vi.fn(() => new Promise(() => {}));
const saveDialog = vi.fn(async (..._args: unknown[]) => ({ canceled: true }));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), { isPackaged: true, focus: vi.fn(), setBadgeCount: vi.fn() }),
    BrowserWindow: { getAllWindows: () => windows, getFocusedWindow: () => windows[0] ?? null },
    dialog: { showMessageBox: messageDialog, showSaveDialog: (...args: unknown[]) => saveDialog(...args) },
    Notification: FakeNotification,
    powerMonitor: new EventEmitter(),
    shell: {},
  };
});

const { app, powerMonitor } = await import('electron');
const { createDesktop, heldNotificationCount, HELD_NOTIFICATION_LIMIT } = await import('./desktop');

afterEach(() => {
  windows.length = 0;
  for (const notification of shown.splice(0)) notification.listeners.get('close')?.();
});

describe('the desktop notifications', () => {
  it('keeps a shown notification referenced until it is clicked or closed, so its click handler survives garbage collection', () => {
    const desktop = createDesktop({ quiet: false });
    desktop.notify({ title: 'a', body: 'one' });
    desktop.notify({ title: 'b', body: 'two' });
    expect(heldNotificationCount(), 'both notifications are held while shown').toBe(2);
    shown[0]?.listeners.get('click')?.();
    expect(heldNotificationCount(), 'a click releases that notification').toBe(1);
    shown[1]?.listeners.get('close')?.();
    expect(heldNotificationCount(), 'a close releases the other').toBe(0);
  });

  it('drops the oldest held notification past the limit, because a banner that timed out into Notification Center emits no close', () => {
    const desktop = createDesktop({ quiet: false });
    for (let index = 0; index < HELD_NOTIFICATION_LIMIT + 3; index += 1) desktop.notify({ title: `n${index}`, body: 'b' });
    expect(heldNotificationCount(), 'the set stays at the limit').toBe(HELD_NOTIFICATION_LIMIT);
    shown[HELD_NOTIFICATION_LIMIT + 2]?.listeners.get('click')?.();
    expect(heldNotificationCount(), 'a held notification is still released by its click').toBe(HELD_NOTIFICATION_LIMIT - 1);
    shown[0]?.listeners.get('close')?.();
    expect(heldNotificationCount(), 'the close of a dropped notification releases nothing else').toBe(HELD_NOTIFICATION_LIMIT - 1);
  });

  it('runs the click callback of the notification', () => {
    const onClick = vi.fn();
    createDesktop({ quiet: false }).notify({ title: 'a', body: 'one', onClick });
    shown[0]?.listeners.get('click')?.();
    expect(onClick, 'the callback ran once').toHaveBeenCalledTimes(1);
  });

  it('brings the app window forward on a click and attaches a dialog to it, not to a sign-in window that is in front', async () => {
    const signIn = windowAt('https://accounts.google.com/signin');
    const app = windowAt(pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href);
    windows.push(signIn, app);
    const desktop = createDesktop({ quiet: false });
    desktop.notify({ title: 'a', body: 'one' });
    shown[0]?.listeners.get('click')?.();
    expect([app.restore.mock.calls.length, app.focus.mock.calls.length], 'the app window is restored and focused').toEqual([1, 1]);
    expect([signIn.restore.mock.calls.length, signIn.focus.mock.calls.length], 'the sign-in window stays where it is').toEqual([0, 0]);
    await desktop.chooseSavePath?.('/tmp/made-up', 'note.md');
    expect(saveDialog.mock.calls[0]?.[0], 'the save dialog belongs to the app window').toBe(app);
  });

  it('shows nothing and holds nothing on a quiet desktop', () => {
    createDesktop({ quiet: true }).notify({ title: 'a', body: 'one' });
    expect(shown, 'no electron notification').toHaveLength(0);
    expect(heldNotificationCount(), 'nothing held').toBe(0);
  });
});

it.each([
  ['the end of sleep', 'onResume', () => powerMonitor.emit('resume')],
  ['the focus of a window', 'onFocus', () => app.emit('browser-window-focus')],
] as const)('stops telling a listener of %s after it unsubscribes, and goes on telling another one', (_what, subscribe, emit) => {
  const desktop = createDesktop({ quiet: false });
  const [first, second] = [vi.fn(), vi.fn()];
  const offFirst = desktop[subscribe]!(first);
  const offSecond = desktop[subscribe]!(second);
  emit();
  offFirst();
  emit();
  offSecond();
  emit();
  expect([first.mock.calls.length, second.mock.calls.length], 'calls up to the own unsubscribe').toEqual([1, 2]);
});


it('shows a nonblocking notice when desktop notifications are unsupported', () => {
  const supported = vi.spyOn(FakeNotification, 'isSupported').mockReturnValue(false);
  try {
    createDesktop({ quiet: false }).notify({ title: 'Could not start work', body: 'missing executable' });
    expect(messageDialog, 'fallback includes the failure').toHaveBeenCalledWith(expect.objectContaining({ message: 'Could not start work', detail: 'missing executable' }));
    expect(shown, 'no unavailable notification is created').toHaveLength(0);
  } finally { supported.mockRestore(); }
});
