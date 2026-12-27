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
it('a cancelled close preserves the window and a later clean close asks nothing', async () => {
  const read = vi.fn(async () => ['draft']);
  const window = windowOf(read);
  protectUnsavedText(window as never, false);
  electron.confirm.mockResolvedValue({ response: 0 });
  window.emit('close', { preventDefault: vi.fn() });
  await settle();
  expect(window.close, 'staying preserves the window').not.toHaveBeenCalled();
  read.mockResolvedValue([]);
  window.emit('close', { preventDefault: vi.fn() });
  await settle();
  expect(window.close, 'a clean close proceeds').toHaveBeenCalledTimes(1);
  expect(electron.confirm, 'only the dirty close asks').toHaveBeenCalledTimes(1);
});
it('a reload timeout lets a pending quit reach the leave choice', async () => {
  vi.useFakeTimers();
  const window = windowOf(() => new Promise(() => {}));
  protectUnsavedText(window as never, false);
  electron.confirm.mockResolvedValue({ response: 1 });
  electron.template.find(item => item.label === 'View').submenu.find((item: any) => item.label === 'Reload').click();
  electron.app.emit('before-quit', { preventDefault: vi.fn() });
  await vi.advanceTimersByTimeAsync(1500);
  expect(electron.app.quit, 'quit supersedes the unanswered reload').toHaveBeenCalledTimes(1);
  expect(window.webContents.reload, 'the superseded reload does not run').not.toHaveBeenCalled();
});
it('a hidden end-to-end close asks no question', () => {
  const window = windowOf(async () => ['draft']);
  protectUnsavedText(window as never, true);
  const preventDefault = vi.fn();
  window.emit('close', { preventDefault });
  expect(preventDefault, 'the harness can close without a dialog').not.toHaveBeenCalled();
  expect(electron.confirm, 'hidden runs have no leave dialog').not.toHaveBeenCalled();
});

it('routes a renderer unload through the same question', async () => {
  const window = windowOf(async () => ['draft']);
  protectUnsavedText(window as never, false);
  electron.confirm.mockResolvedValue({ response: 1 });
  window.webContents.emit('will-prevent-unload', { preventDefault: vi.fn() });
  await settle();
  expect(window.webContents.reload, 'accepting restarts the held reload').toHaveBeenCalledTimes(1);
  const preventDefault = vi.fn();
  window.webContents.emit('will-prevent-unload', { preventDefault });
  expect(preventDefault, 'the approved reload passes the renderer guard').toHaveBeenCalledTimes(1);
});

it('closes a crashed page without asking about lost renderer memory', async () => {
  const window = windowOf(async () => { throw new Error('page gone'); });
  protectUnsavedText(window as never, false);
  window.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  window.emit('close', { preventDefault: vi.fn() });
  await settle();
  expect(electron.confirm, 'a crashed page has no recoverable window draft').not.toHaveBeenCalled();
  expect(window.close, 'the crashed page closes').toHaveBeenCalled();
  expect(window.webContents.executeJavaScript, 'a page that is gone is not asked').not.toHaveBeenCalled();
});

it('bounds a termination question that receives no answer', async () => {
  vi.useFakeTimers();
  const window = windowOf(async () => ['draft']);
  protectUnsavedText(window as never, false);
  electron.confirm.mockImplementation(() => new Promise(() => {}));
  process.emit('SIGTERM');
  await vi.advanceTimersByTimeAsync(5000);
  expect(electron.app.quit, 'termination finishes after the save and question deadline').toHaveBeenCalled();
  window.emit('closed');
});

it('retains a termination listener during module disposal', () => {
  const window = windowOf(async () => []);
  protectUnsavedText(window as never, false);
  window.emit('closed');
  expect(process.listeners('SIGTERM').some(listener => !originalTerminationListeners.has(listener)), 'termination remains handled after the window closes').toBe(true);
});

it.each(['reject', 'slow'])('bounds a %s layout flush before querying text', async mode => {
  vi.useFakeTimers();
  const page = { __agideFlushLayout: () => mode === 'reject' ? Promise.reject(new Error('failed')) : new Promise(() => {}), __agideFlushText: async () => {}, __agideUnsavedTexts: () => [] };
  const window = windowOf(async () => []);
  window.webContents.executeJavaScript.mockImplementation((...args: unknown[]) => new Function('window', `return ${String(args[0])}`)(page));
  protectUnsavedText(window as never, false);
  window.emit('close', { preventDefault: vi.fn() });
  await vi.advanceTimersByTimeAsync(1300);
  expect(window.close, 'clean text permits closing within the query deadline').toHaveBeenCalled();
  expect(electron.confirm, 'layout storage does not cause a text warning').not.toHaveBeenCalled();
});
