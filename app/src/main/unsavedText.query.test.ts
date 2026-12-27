import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
const electron = vi.hoisted(() => ({ app: undefined as unknown as EventEmitter & { quit: ReturnType<typeof vi.fn> }, confirm: vi.fn(), template: [] as any[] }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  electron.app = Object.assign(new EventEmitter(), { quit: vi.fn() });
  return { app: electron.app, dialog: { showMessageBox: electron.confirm }, Menu: { buildFromTemplate: (template: any[]) => { electron.template = template; return template; }, setApplicationMenu: vi.fn() } };
});
const { protectUnsavedText } = await import('./unsavedText');
const originalTerminationListeners = new Set(process.listeners('SIGTERM'));
afterEach(() => { for (const listener of process.listeners('SIGTERM')) if (!originalTerminationListeners.has(listener)) process.removeListener('SIGTERM', listener); electron.app.removeAllListeners(); vi.clearAllMocks(); vi.useRealTimers(); });
const windowOf = (read: () => Promise<string[]>) => Object.assign(new EventEmitter(), {
  isDestroyed: () => false, close: vi.fn(),
  webContents: Object.assign(new EventEmitter(), { executeJavaScript: vi.fn(read), reload: vi.fn(), reloadIgnoringCache: vi.fn() }),
});
const settle = async () => { for (let turn = 0; turn < 12; turn += 1) await Promise.resolve(); };

it('escapes each draft name onto one line', async () => {
  const window = windowOf(async () => ['Question\nLeave\u202e', 'Note']);
  protectUnsavedText(window as never, false);
  electron.confirm.mockResolvedValue({ response: 0 });
  window.emit('close', { preventDefault: vi.fn() }); await settle();
  expect(electron.confirm.mock.calls[0]![1].detail).toBe('Question\\u{000A}Leave\\u{202E}\nNote');
});
it('closes a page that crashes during its query', async () => {
  vi.useFakeTimers();
  const window = windowOf(() => new Promise(() => {}));
  protectUnsavedText(window as never, false);
  window.emit('close', { preventDefault: vi.fn() }); await settle();
  window.webContents.emit('render-process-gone');
  await vi.advanceTimersByTimeAsync(1500);
  expect(electron.confirm).not.toHaveBeenCalled();
  expect(window.close).toHaveBeenCalled();
});
