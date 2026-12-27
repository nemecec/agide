import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({
  invoke: vi.fn(), resume: vi.fn(), clear: vi.fn(), create: vi.fn(), fail: vi.fn(), notice: vi.fn(), exit: vi.fn(),
  open: vi.fn(), close: vi.fn(), init: vi.fn(), guard: vi.fn(), on: vi.fn(), launcher: vi.fn(), ready: Promise.resolve(),
}));
vi.mock('electron', () => ({ app: { commandLine: {}, getPath: () => '/made-up/data', setPath() {}, on: state.on, whenReady: () => state.ready, requestSingleInstanceLock: () => true, exit: state.exit }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('./chromiumFeatures', () => ({ disableFeatures() {} }));
vi.mock('./closingErrors', () => ({ logErrorsOfClosing() {} }));
vi.mock('./unsavedText', () => ({ protectUnsavedText: state.guard }));
vi.mock('./profileBoot', () => ({ bootProfile: () => ({ kind: 'profile', dataDir: '/made-up/data', resolved: { root: '/made-up', id: 'default' }, definition: { name: 'Default' } }) }));
vi.mock('../core/profile/index', () => ({ writeLastProfile() {} }));
vi.mock('../core/store/index', () => ({ openStore: state.open }));
vi.mock('../core/commands/index', () => ({ CommandRegistry: class { invoke = state.invoke; } }));
vi.mock('../core/events/index', () => ({ createAppEventBus: () => ({}) }));
vi.mock('./browser/ElectronViews', () => ({ ElectronViews: class { resume = state.resume; clearPlacements = state.clear; dispose() {} } }));
vi.mock('./modules', () => ({ initModules: state.init }));
vi.mock('./ipc', () => ({ registerIpc() {} }));
vi.mock('./appearanceIpc', () => ({ wireAppearance: () => ({}) }));
vi.mock('./windowTitle', () => ({ wireWindowTitle() {} }));
vi.mock('./window', () => ({ APP_TITLE: 'Agide', appWindow() {}, createMainWindow: state.create }));
vi.mock('./profileHost', () => ({ installProfileHost() {} }));
vi.mock('./profileLauncher', () => ({ createProfileLauncher: state.launcher }));
vi.mock('./desktop', () => ({ createDesktop: () => ({ notify: state.notice }) }));
vi.mock('./startFailure', () => ({ startFailure: state.fail, profileStartFailure: state.notice }));
vi.mock('./quitGate', () => ({ quitGate: () => ({ closing: false }), relaunchArgs: () => [] }));
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  state.open.mockImplementation(() => ({ close: state.close }));
  state.init.mockImplementation(async () => ({ services: { theme: {}, tree: {}, profile: { store: { list: () => [{ id: 'work', name: 'Work name' }] } } } }));
  state.create.mockImplementation(() => ({ once() {}, on() {} }));
});
async function start(): Promise<void> {
  await import('./index');
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
it('wires cleanup of all page leases into the main window', async () => {
  await start();
  for (const cleanup of state.create.mock.calls[0]![0].pageCleanup) cleanup();
  expect(state.invoke, 'the inbox has no viewed session').toHaveBeenCalledWith('inbox_set_viewing', {}, { kind: 'ui' });
  expect(state.clear, 'browser slots are released').toHaveBeenCalledOnce();
  expect(state.resume, 'browser suspension ends').toHaveBeenCalledOnce();
});
it('guards the typed text of the first window and of one that is opened again', async () => {
  const windows = ['first', 'again'].map((name) => ({ name, once() {}, on() {} }));
  for (const window of windows) state.create.mockImplementationOnce(() => window);
  await start();
  expect(state.fail, 'the start does not fail').not.toHaveBeenCalled();
  expect(state.guard.mock.calls, 'the first window asks before it closes').toEqual([[windows[0], false]]);
  state.on.mock.calls.find(([event]) => event === 'activate')![1]();
  expect(state.guard.mock.calls, 'and so does the next one').toEqual([[windows[0], false], [windows[1], false]]);
});
it.each(['database', 'module'])('names the right location for a %s startup failure', async kind => {
  const error = new Error('failure');
  if (kind === 'database') state.open.mockImplementation(() => { throw error; });
  else state.init.mockRejectedValue(error);
  await start();
  expect(state.fail, 'only database opening names app.db').toHaveBeenCalledWith(error, kind === 'database' ? '/made-up/data/app.db' : '/made-up/data', true);
  expect(state.exit, 'visible failure uses its own exit code').toHaveBeenCalledWith(78);
  expect(state.close, 'an open database is closed before the exit').toHaveBeenCalledTimes(kind === 'database' ? 0 : 1);
});
it('ends a hidden start that fails with the plain exit code', async () => {
  vi.stubEnv('AGIDE_HIDDEN', '1');
  const error = new Error('failure');
  state.init.mockRejectedValue(error);
  try { await start(); } finally { vi.unstubAllEnvs(); }
  expect(state.fail, 'no dialog is asked for').toHaveBeenCalledWith(error, '/made-up/data', false);
  expect(state.exit, 'the launcher reports this failure').toHaveBeenCalledWith(1);
});
it('uses the requested profile definition name in a launch notice', async () => {
  await start();
  const error = new Error('launch failed');
  state.launcher.mock.calls[0]![0].onFailure('work', error);
  expect(state.notice, 'caller notice names the profile').toHaveBeenCalledWith(error, 'Work name', expect.any(Object));
});
