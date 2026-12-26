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

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    app: Object.assign(new EventEmitter(), { focus: vi.fn(), setBadgeCount: vi.fn() }),
    BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
    dialog: {},
    Notification: FakeNotification,
    powerMonitor: new EventEmitter(),
    shell: {},
  };
});

const { app, powerMonitor } = await import('electron');
const { createDesktop, heldNotificationCount, HELD_NOTIFICATION_LIMIT } = await import('./desktop');

afterEach(() => {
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
