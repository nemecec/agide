// Electron main process of the w-monaco editor probe. It loads one built scenario page in a hidden window with the web
// preferences of the app's main window (context isolation, sandbox, no Node integration, no preload), denies every web
// permission as the app does, cancels every request that is not file:, data: or blob:, types into the focused element
// when the page asks, writes the scenario's result and the requests to W_OUT, and quits by itself.
const { app, BrowserWindow, session } = require('electron');
const { writeFileSync } = require('node:fs');

app.commandLine.appendSwitch('js-flags', '--expose-gc');
app.commandLine.appendSwitch('enable-precise-memory-info');
app.setPath('userData', process.env.W_USER_DATA);
app.dock?.hide();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hardStop = setTimeout(() => app.exit(3), Number(process.env.W_TIMEOUT_MS ?? 150000));

app.whenReady().then(async () => {
  const requests = [];
  const loadedFiles = [];
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const scheme = details.url.split(':')[0];
    const local = ['file', 'data', 'blob', 'devtools'].includes(scheme);
    if (scheme === 'file' && ['script', 'stylesheet', 'font', 'worker', 'sharedWorker'].includes(details.resourceType)) loadedFiles.push(`${details.resourceType}: ${details.url.split('/').slice(-1)[0]}`);
    if (!local) requests.push({ scheme, resourceType: details.resourceType, url: details.url.slice(0, 200) });
    callback({ cancel: !local });
  });
  const permissions = [];
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => { permissions.push(permission); callback(false); });
  session.defaultSession.setPermissionCheckHandler(() => false);

  const window = new BrowserWindow({
    show: false, width: 1300, height: 900, paintWhenInitiallyHidden: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const consoleLines = [];
  window.webContents.on('console-message', (...args) => {
    const event = args[0];
    const message = event.message ?? args[2];
    const level = event.level ?? args[1];
    if (consoleLines.length < 80) consoleLines.push(`${level}: ${String(message).slice(0, 300)}`);
  });
  let crashed;
  window.webContents.on('render-process-gone', (_event, details) => { crashed = details.reason; });

  await window.loadFile(process.env.W_HTML, { query: { scenario: process.env.W_SCENARIO } });
  const deadline = Date.now() + Number(process.env.W_SCENARIO_MS ?? 120000);
  let state = null;
  while (Date.now() < deadline && !crashed) {
    state = await window.webContents.executeJavaScript('window.__probe ? { done: window.__probe.done, request: window.__probe.request ?? null } : null');
    if (state?.done) break;
    if (state?.request?.kind === 'insert-text') {
      await window.webContents.executeJavaScript('window.__probe.request = null');
      await window.webContents.insertText(state.request.text);
      await sleep(50);
      await window.webContents.executeJavaScript('window.__probeTyped && window.__probeTyped()');
    }
    await sleep(50);
  }
  const result = state?.done ? await window.webContents.executeJavaScript('window.__probe.result') : { error: crashed ? `renderer gone: ${crashed}` : 'timed out' };
  const pid = window.webContents.getOSProcessId();
  const metric = app.getAppMetrics().find((entry) => entry.pid === pid);
  writeFileSync(process.env.W_OUT, JSON.stringify({ result, rendererMemoryMb: metric ? Math.round(metric.memory.workingSetSize / 102.4) / 10 : null, loadedFiles, requests, permissions, console: consoleLines }, null, 2));
  clearTimeout(hardStop);
  app.quit();
});
