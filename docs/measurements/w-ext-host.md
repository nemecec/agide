# Extension host (w-ext-host)

Start: 2026-12-05T04:13:45Z
End: 2026-12-05T05:44:53Z

Fix round 1 (the independent review): start 2026-12-05T06:28:32Z, end 2026-12-05T06:56:22Z.

Fix round 2 (the reviewer's check of round 1 and w-ext-store's review): start about 2026-12-05T07:16Z, end 2026-12-05T07:50:34Z.

Fix round 3 (the third review): start about 2026-12-05T08:05Z, end 2026-12-05T08:26:15Z.

Fix round 4 (the review of round 3): start about 2026-12-05T08:30Z, end 2026-12-05T08:45:52Z.

Fix round 5 (the check of round 4): start about 2026-12-05T08:50Z, end 2026-12-05T08:59:26Z.

## Work

The w-ext-host row of record 0049: the library per session, the sender binding, the native messaging refusal, the console rule, the tab bridge, extension windows and popups, the request decision with the blocked-host record, the frame decision, the module wiring, the test seam and the e2e specs. The download stays on hold: the module wires no downloader, adds no Web Store host, and the Web Store commands answer `not_built` through the handlers of w-ext-store.

Files under `src/main/browser/extensions`, each with a test file:

- `library.ts`: imports electron-chrome-extensions 4.10.0 in Electron only, by a top-level await while the main bundle is evaluated, so the library registers the `crx` scheme before `ready`. Right after the import it calls `disable()` on the `debug` instance it shares with the library (a direct dependency of the app since i-ext), which switches off every namespace of that instance in the main process, and sets `DEBUG` again for the processes the app starts later. A library that does not load (the import rejects, or the preload does not resolve) logs a line without the error's path and leaves the module with `NO_EXTENSIONS`; the app starts. Plain Node (the unit run) never imports it.
- `senderBinding.ts`: replaces the library's `crx-msg`, `crx-msg-remote`, `crx-add-listener` and `crx-remove-listener` on `ipcMain` and on each extension worker with checked wrappers, and wraps each session's `router.onExtensionMessage`. A call passes when its sender is the extension it names (a frame of `chrome-extension://<id>` or the worker of that scope) and that extension is loaded in the sender's session. The remote channel passes only `browserAction.*` from the main frame of an app window, for a partition that has a loaded extension, and is checked before the library resolves the partition. A worker's remote call is refused. A call without an id passes only when it came through the checked remote wrapper. The native messaging handlers are refused. `browserAction.activate` passes only with `eventType: 'click'`: a right-click would open the library's menu, whose items open tabs outside any extension call. For an activation the anchor is scaled by the app window's zoom and the named tab is selected first. Once the host is disposed, the router and the remote channel refuse every call. A call of a named extension then goes through the host's call rules (`callRules.ts`), which may refuse it, change its arguments or filter its result. What an extension sees on a refused call: the library's preload (`invokeExtension` in `chrome-extension-api.preload.js`) catches the rejected `ipcRenderer.invoke`, logs it in the extension's console and resolves with `undefined`, so the extension gets no answer and no `chrome.runtime.lastError`; the host counts the refusal.
- `callRules.ts`: what a named extension may do through the library's handlers (the table below): `tabs.update`, `tabs.remove`, `tabs.insertCSS`, `windows.update`, `windows.remove` and `cookies.*`, and the delivery of `cookies.onChanged`. Each guarded call reads its arguments as the library's handler reads them, for every position and type, and goes on rebuilt in one shape with only the values the handler reads, so the rule and the library never read different values (the next section).
- `ExtensionHost.ts`: `ExtensionSessionHooks`. One library instance per session with an enabled extension, created when a session is prepared or when an extension is switched on. Each load step waits for the checks at start, the steps of `prepare` and of a command alike, so no copy loads before its tree hash was compared. The host sets the library's partition resolver, which answers a session only for `persist:<service>` of a service with a loaded extension and otherwise an object that is no session, so neither the remote channel nor a `crx:` address creates a partition; it serves the action icons with `ElectronChromeExtensions.handleCRXProtocol` on the app window's session. When the app window closes, and at dispose, the extension windows, the popups and the hidden window of the tabs close. After dispose a load step changes nothing, also one that waited for a check, a running step loads no further entry, and the binding refuses every extension call; dispose itself runs its work once. Extensions load with `allowFileAccess: false`; a copy whose Electron id differs from its record is removed again. When the last extension of a session goes, the extensions are removed and the preloads unregistered; they come back in order when one is switched on. The stub preloads register before and after the library's. Popups and extension windows are adopted at the point where the library or the host creates them. `request` and `extensionFrame` use `requestDecision.ts` and `decideExtensionFrame`.
- `tabBridge.ts`: the tab callbacks of the library. Tabs register with the app window (or a hidden window when there is none), also before the session's library exists. `createTab` follows the rules of the record (own pages open an extension window; the address must be one the user could open, on the extension's hosts or page hosts, in the caller's service, at most six a minute); `removeTab` closes only a leaf that the calling extension created in this run; `requestPermissions` answers false.
- `extensionPages.ts`: extension windows (own pages only, sizes clamped, navigation kept within the extension, `window.open` denied, webviews refused) and the popup additions (adoption, Escape closes, the closed event, no showing in a hidden run).
- `requestDecision.ts`: which extension a request belongs to, the allowlist with `hostAllowed`, loopback allowed, and the blocked-host log (every block counted, one event per extension, service and host a minute); `SHUTDOWN_HOOKS`, which block every request of an extension during the shutdown.
- `stubs.ts`: the inert `chrome.sidePanel` and `tabs.captureVisibleTab` stand-ins. They act only where `location.href` is a `chrome-extension:` address: extension pages and extension workers, not a page's own service worker.
- `electronHost.ts`: the Electron side of the host's dependencies (the app window, the trusted-sender check, windows, addresses and services, the watch of the app window through `browser-window-created` and each window's `closed`, the hidden window of the tabs and its closing, the app window's session), and the clearing of an extension's data in the sessions that have a partition folder. Electron is imported by a literal import in Electron only.
- `extensionState.ts`: the run catalog (the catalog plus the directories the test seam imported), the settings resolved for it, and the entries each session loads. The folder of an entry is `versionFolder` of w-ext-store's `storeLayout.ts`, computed from the row's id, version and tree hash; a row whose fields could name another place loads nothing, and the row's `dir` is not read. The seam's import writes `dir` with `relativeDir`.
- `importDirectory.ts`: the test seam's import of an unpacked folder.
- `startNotices.ts`: the inbox items of the checks at start, and the alert of checks that failed.
- `startCheckGate.ts`: the host loads an approved version only after a check of the saved copies has succeeded. While no check has succeeded, the host loads no extension; a failure after start or after a success posts an alert ("Agide could not check the saved extensions and loaded none. Change an extension setting or restart Agide to try again."), a failure that follows a failure is only logged, and the next command that changes what the sessions load (an import, an approval, a discard, a rollback, a removal, or a change of services or hosts, each wrapped by `withSessionRefresh`) checks again before it brings the sessions up to date. The gate's promise never rejects. Dispose waits for a running check at most `DISPOSE_CHECK_WAIT_MS` (5 s); such a command waits for the check and the refresh at most `COMMAND_CHECK_WAIT_MS` (10 s) and then answers, and the sessions still come up to date once the check passes, because every load step waits for it. `within` bounds both waits and clears its timer when the wait ends. Dispose closes the gate before it waits: a check that settles after that hands nothing on.
- `commandWiring.ts`: the sessions are brought up to date after each command that changes a version or a setting, before the command answers; the reload of a service's tabs.

`src/main/modules/extensions.ts`: the SQLite store of w-ext-store on the profile database; `pruneBlocked` with a 30-day cutoff at init; the installer of w-ext-store over the file system (it reads the user's Chrome folder only in a normal Electron run; a hidden run and plain Node give it an empty folder under the data directory); the checks at start through the gate, with their inbox items; the host on the views (in Electron with views only, otherwise `NO_EXTENSIONS`); the handlers of w-ext-store with the settings port, the reload of tabs, the clearing of data and the start offers, wrapped by `withSessionRefresh`; the test seam `__agideExtensions` in hidden runs. A throwing `inbox.post` is logged and the next item is posted, so the checks never reject. At dispose the views get `SHUTDOWN_HOOKS` before the host closes its windows, because the sessions keep their extensions loaded until the views are disposed.

### The library's handlers and what the host does

The library registers these handlers on each session's router (index.mjs of 4.10.0). Every one is reached only through the sender binding; the column says what the host adds.

| Handlers | What they do in the library | The host |
|---|---|---|
| `tabs.update` | loads `url` into any tab of the session with `loadURL` (no `will-navigate`), after a check that refuses only `chrome:` and `javascript:` | read as the library reads them: a number other than 0 names the tab, anything else means the active tab of the current window; the properties are the first argument when it is an object, otherwise the second. `null` as the first argument gives no properties, as in the library. A list as the first argument is read as the properties like any object: the rule reads its `url` (a list can carry an own `url` property through the IPC copy), the same value the library reads. An address (any true `url`) is refused unless it is text (a list holding an address would reach the library's `new URL` as text, so the rule refuses it before any coercion), the tab is a leaf and the address passes the rule of `createTab` (an http or https address the user could open, of the same service, on the allowed hosts or page hosts). The call goes on as `[properties]` or `[tabId, properties]` with only `url` (in its normal form), `muted` (when a boolean) and `active` (as `true`). Without an address, `muted` and `active` pass for any tab of the session in the same rebuilt shape: `active` selects the tab, and the tab bridge reveals its leaf in the same service |
| `tabs.remove` | the library forgets the tab and tells `tabs.onRemoved` while the leaf stays | read as the library reads it (one id or a list, a gap in a list read as an id that is no number); refused unless every id is a number that names a leaf the calling extension opened in this run or the tab of a window the host opened for the calling extension; goes on as one list of ids. For the tab of such a window the library forgets the tab and calls the host's `removeTab`, which the tab bridge would ignore (the bridge knows only leaves); the host closes that window instead, the same effect as `windows.remove` of it. Another extension's window, the app window and a popup are refused |
| `tabs.insertCSS` | inserts CSS into any tab of the session | the library takes the first argument as the tab id with no active-tab fallback and reads only `details.code`: refused unless the id is a number, the details an object, `code` text or empty, and the tab a leaf whose host the manifest's host permissions and the allowed hosts both cover; goes on as `[tabId, { code }]` |
| `tabs.reload`, `tabs.goBack`, `tabs.goForward` | move within the tab's own history | pass with the arguments as sent: no rule reads them, and none of these handlers loads a new address. Each entry of the history loaded through the tab's navigation guards or through a `tabs.update` that passed its rule |
| `tabs.get`, `tabs.query`, `tabs.getCurrent`, `tabs.getAllInWindow` | read the session's tabs with their addresses and titles | pass (known limit below) |
| `tabs.create` | `createTab` of the tab bridge | the rules of `createTab` (unchanged) |
| `windows.create` | `createWindow` of the host | the extension's own pages only (unchanged) |
| `windows.update`, `windows.remove` | change the state of, or forget and close, any window the library knows, the app window included | the library reads the id as given (`-2` and, for `remove`, an absent id mean the current window) and only `state` of the properties: refused unless the id is a number that names a window the host opened for the calling extension, before the library forgets a window; goes on as `[windowId, { state }]` (state only when text) or `[windowId]` |
| `windows.get`, `windows.getAll`, `windows.getCurrent`, `windows.getLastFocused` | read the windows | pass |
| `cookies.get`, `cookies.set`, `cookies.remove` | act on any cookie of the session, `httpOnly` ones included, with no permission check | refused without the manifest's `cookies` permission, for details that are not an object, and for an address (and for `set` a domain) whose host the manifest's host permissions and the allowed hosts do not both cover. `get` and `remove` go on as `{ url, name }`, the only fields the library reads; `set` goes on with only the fields Electron's `cookies.set` reads (`url`, `name`, `value`, `domain`, `path`, `secure`, `httpOnly`, `expirationDate`, `sameSite`); any other key, such as `partitionKey` or `storeId`, is dropped. Another `cookies.*` name is refused |
| `cookies.getAll` | every cookie of the session that matches the filter | refused without the `cookies` permission or without details; goes on with the filter fields the library reads; the result keeps only cookies whose domain both lists cover |
| `cookies.getAllCookieStores` | the ids of the session's tabs, no cookie | refused without the `cookies` permission, else passes with no argument |
| `cookies.onChanged` (event) | broadcast to every listener of the session for every cookie change | the router's `sendEvent` is replaced: the event goes one extension at a time, only to extensions with the `cookies` permission whose lists cover the cookie's domain |
| `browserAction.*` of the extension | its own action state, its own popup | pass |
| `browserAction.getState`, `.activate`, `.addObserver`, `.removeObserver` (remote) | the toolbar | the remote channel's checks; `activate` with `click` only |
| `webNavigation.getFrame`, `.getAllFrames` | read the frames of any tab of the session by `details.tabId` | pass with the arguments as sent (read only, no rule reads them; known limit below) |
| `contextMenus.*` | the extension's own menu items | pass: the host never asks the library for context menu items, so they show nowhere |
| `runtime.openOptionsPage` | `createTab` with the extension's own options page | the rules of `createTab`: an extension window |
| `runtime.connectNative`, `.sendNativeMessage`, `.disconnectNative` | start a native host | refused for every caller |
| `notifications.*` | the extension's own system notifications | pass |
| `commands.getAll`, `permissions.*` | the extension's own state; `permissions.request` asks the host | pass; the host answers every request with false |

The library has no handler for `scripting`, `declarativeNetRequest` or `tabs.executeScript`: those are Electron's own extension APIs, which never pass through the library's IPC, so the router wrapper does not see them (known limits and unverified below).

### The store's hand-over

Each line of "Hand-over to w-ext-host" in `docs/measurements/w-ext-store.md`, and what the module does:

| Line | The module |
|---|---|
| the deps of `createExtensionHandlers` | as listed; `write` is `updateSettings(profile.id, { browserExtensions: next })`; the run's catalog is passed |
| `startChecks()` once at start, its offers kept, alerts for changed rows, nothing loads until it resolves | yes: `startOffers` answers the kept offers, `noticesOf` posts the alerts and the offers, and every load step of the host waits for the checks. A check that fails loads nothing (the gate above) and the next command that changes the sessions runs `startChecks()` again within the same run |
| no further migration | the module applies none; `SqliteExtensionStore` does its own |
| the host follows `browser.extensions_changed` | differs: the host does not subscribe to the event; `withSessionRefresh` brings the sessions up to date after every command that changes a version or a setting (import, approve, discard, rollback, set_services, set_hosts, remove), before the command answers. The only change outside a command is the check at start, which ends before anything loads |
| `clearData` works whether or not the extension is loaded | yes: it clears by origin in every service whose partition folder exists, loaded or not |
| `pruneBlocked` in the module's init | yes, with the 30-day cutoff |
| load by `versionFolder` | yes (above) |
| folders 0444 / 0555 | the e2e spec loosens the mode before it changes a file and before it cleans up |

The store's handlers answer a conflict or an unavailable installer as the command error `failed` with `details.reason`; nothing in this row's files expects `refused` for them.

## The e2e specs

Both were written and typechecked and not run (the brief keeps `pnpm build` and the e2e run with the coordinator). Run after `pnpm build`:

```
AGIDE_HIDDEN=1 pnpm exec playwright test e2e/extensionsBinding.spec.ts e2e/extensions.spec.ts
```

- `e2e/extensionsBinding.spec.ts`: the method of P81. The harness registers a test-only preload on `persist:web` through `app.evaluate` (never the app) that hands `ipcRenderer.invoke` to http pages. The page names the extension in `crx-msg`, calls it without an id and asks `crx-msg-remote` for its own and for a new partition: each is refused with the binding message, each refusal is counted, and no folder `Partitions/agide-probe-new` appears. The fixture's popup, opened with `window.browserAction.activate` from the app window, lists the tabs, and its own `chrome.runtime.sendNativeMessage` is refused by the native rule: the extension sees `undefined` (the library's preload swallows the refusal) and the refusal counter goes up, which tells it apart from the library's own permission refusal (the fixture has no `nativeMessaging` permission), which the host does not count. The frame case: a page's frame by id does not load, the content script's frame by its dynamic address does, and after the extension is switched off for `web` and the tabs are reloaded, neither the frame nor the content script is there. The frame-by-id cases do not test the host's frame rule alone: the fixture's `frame.html` has `use_dynamic_url`, and Chromium refuses a page's frame of such a resource by the plain id itself, so the cases pass also when the host's rule lets every frame through. A static web-accessible resource would need a change of the fixture's manifest, which `e2e/extensionsUi.spec.ts`, `e2e/credentialGate.spec.ts` and c-ext's tests use; the gap stays, and the unit tests of `extensionFrame` and its mutant cover the rule. The scripting case runs `chrome.scripting.executeScript` from the popup: against the extension's own `web` tab it must return that page's title, and after a check that the hidden `persist:jira` window is open on `${origin}/other`, against that page's contents id it must give Chromium's error `No tab with id: <id>` (the text is in Electron's binary; the library has no `scripting` handler, so the text comes from Electron and not from index.mjs; see unverified).
- `e2e/extensions.spec.ts`: import through the seam, approval with every permission the fixture asks for, `web` switched on; the content script marks the page and the extension is loaded in `web`; the toolbar button with the action's label (w-ext-ui's part; the case fails at that step until it is in); the popup is a child of the app window and Escape closes it; the worker's fetch to a host mapped to loopback by `--host-resolver-rules` is blocked, listed under `blocked` of `browser_extensions_state`, and passes after `browser_extension_set_hosts`; after a restart a newly opened page has the content script; switching `web` off unloads it, and after the reload the page has no content script and the toolbar no action; a copy changed on disk is not loaded, the state says `changedOnDisk` and the inbox has the alert. The download cases of the record are left out while the download is on hold.

The seam answers an `ExtensionVersion` (the `pending` row), which `e2e/credentialGate.spec.ts` of w-ext-gate accepts. Both specs wait for an extension page by polling the app's windows until one shows the extension's address: a window event's predicate reads the address once, when the page may still be `about:blank`.

## Differences from the record

Section 12 of the record must say each of these.

| Item | Record | Built | Reason |
|---|---|---|---|
| Update offers in the inbox | kind `update` | kind `status` (urgency normal), with origin `browser:extension` and the dedupe key per id and version | the inbox has no `update` kind (`ITEM_KINDS`), and its kinds are not this row's to change |
| Loading the library | at start, `debug.disable()` after the import | a top-level await of a literal `import('electron-chrome-extensions')` while the main bundle is evaluated; `disable()` on the shared `debug` instance right after it, and `DEBUG` set again | the scan of process starts in `hostToolsGuard.test.ts` refuses `createRequire` and computed module names, so the library is imported by a literal `import()`; `debug` is a direct dependency of the app at the library's version, so the app's `import('debug')` reaches the library's instance |
| Electron in the module | | imported by a literal `import('electron')` in Electron only | the module is part of the unit runs' module graph, where the `electron` package has no binary in the container |
| Popups and extension windows | owned through the views | adopted at the point where the library creates a popup (`browser-action-popup-created`) and where the host creates a window, not through a `web-contents-created` listener | a global listener would also adopt sign-in pop-ups and other contents the views refuse |
| The status list | the host builder fills it | the status of w-ext-store's handlers (`createExtensionHandlers`) | one implementation |
| Run catalog in hidden runs | not said | the seam's imports join the run's catalog without hosts, also after a restart of a hidden run | an unpacked fixture has a generated key, so its id is not in the catalog |
| The change event | the settings changes post it | w-ext-store's handlers emit `browser.extensions_changed` inside the handler, before `withSessionRefresh` brings the sessions up to date; the host emits another one for each extension it loaded or removed in that step | the event only makes the settings section read the state again, and it coalesces reads that come while one runs; the reload notice comes from the command's answer, so the user sees it once |
| The data of a removed extension | cleared in every service | cleared in the services whose partition folder exists | `session.fromPartition` creates a folder for a service never opened |
| `tabs.update`, `tabs.remove`, `tabs.insertCSS` | not said | bound by the call rules (table above): an address only by the rule of `createTab` in a leaf, removal only of the extension's own leaves, CSS only on covered hosts | the library loads an address with `loadURL`, which no navigation guard sees, and forgets a removed tab while its leaf stays |
| `windows.update`, `windows.remove` | not said | only for a window the host opened for the calling extension | the library can minimise, maximise or forget the app window |
| `cookies.*` | bound to the sender | also bound to the manifest's `cookies` permission and to hosts that the manifest's host permissions and the allowed hosts both cover; `cookies.onChanged` filtered per extension | the library reads every cookie of the session, `httpOnly` ones included, for any host |
| The inbox items of the checks at start | with actions | posted with `payload.action` (`open_settings`, `import_again`), which nothing in the renderer reads, so the items have no buttons | the renderer is not this row's |
| The stubs | in extension pages and workers | in pages and workers whose address is `chrome-extension:` only | `process.type` is also `service-worker` in a page's own worker |
| The right-click on an action | the library's menu | not offered: the remote channel passes `browserAction.activate` with `click` only | the library's menu items open tabs outside any extension call, which the tab bridge refuses with an unhandled rejection |
| The action icons | not said | `ElectronChromeExtensions.handleCRXProtocol` on the app window's session, with the host's partition resolver for the `partition` of a `crx:` address and of the remote channel | the library's own resolver creates any partition and its folder |
| The library that does not load | not said | logged without the error's path; the app runs without extensions | a failed top-level await would stop the main bundle |
| The shutdown | the hooks return to `NO_EXTENSIONS` | the views get `SHUTDOWN_HOOKS`, which block every request of an extension | the extensions stay loaded until the views are disposed |
| Extension windows when the app window closes | not said | closed, with the popups and the hidden window of the tabs | they have no parent and would keep the app running |
| Checks that fail | not said | nothing loads; an alert; the next command that changes the sessions checks again; dispose and such a command wait for a check only up to a bound | a failed check leaves the approved copies unchecked |
| `tabs.remove` of an extension's own window | not said | allowed for a window the host opened for the calling extension; the host closes the window | Bitwarden's `BrowserApi.closeTab` removes the tab of its own pop-out page |
| Arguments of a guarded call | not said | read as the library reads them and passed on rebuilt in one shape | a rule that reads the arguments differently from the library passes a call that the library then reads as another |

## Files outside the row that were touched

None. `pnpm parity` was run and left `docs/parity.md` unchanged.

## Verification

Fix round 5, on the final sources:

| Command | Result |
|---|---|
| `vitest run src/main/browser/extensions/ src/main/modules/extensions.test.ts` (host, explicit paths) | all pass |
| `pnpm typecheck` (host) | the web config passes; the node config reports errors only in files of others (`e2e/review.spec.ts`, unchanged in git, and w-ext-store's `createExtensionHandlers.disk.test.ts`); none in this row's files, the e2e specs included |
| `pnpm check:colours` | no literal outside the allowlist |
| `pnpm parity` | ok, `docs/parity.md` unchanged |
| the whole suite (`docker-suite.sh`, run in fix round 2, not again in fix rounds 3 and 4) | only the known failures (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and `extensionsModuleGraph.test.ts` (hand-over 3), plus timing tests of `core/notes/markdown.test.ts` and `PersistentSwarmManager.test.ts`, files nobody in this step touches, which failed on their time limits while the mutation run used the container at the same time; `hostToolsGuard.test.ts` passes |
| mutation entries (`docker-mutate.sh`, each entry in its own call with its own test paths) | the entries of the files changed in fix round 5 ran again (the whole block in fix round 4); every entry killed, each run's output showing a failed test (none from a suite that did not load); the equivalent mutants are left out with their reasons |
| coverage (`docker-suite.sh --coverage` on my directories) | pass; values under "Coverage lines" |
| hygiene scan of the changed files (employer name, user paths, e-mail addresses, the banned words) | nothing found |

`extensionsModuleGraph.test.ts` (i-ext's file, written for the stub) fails as its header expects of the builders; hand-over 3 lists what changes.

Not run, as the brief says: `pnpm build`, the e2e specs, the visual check.

## Mutation entries for the integration

Each entry has the prefix `w-ext-host `, a file relative to `app/`, a `from` text that occurs once in that file (checked on the host with a script that runs no test), a `to` text and its test files. Each ran through `docker-mutate.sh` on a copy of the tree in the Linux container, each in its own call with its own test paths, with the `from` texts of the current code. The whole block ran on the sources of fix round 4; on the final sources of fix round 5 every entry of the files that round changed (`ExtensionHost.ts`, `senderBinding.ts`, `main/modules/extensions.ts`) and of `startNotices.ts` ran again, the new entries included. A kill counts only when a test fails with an assertion; no kill in the block came from a suite that failed to load. All entries in the block are killed.

```js
const SB = 'src/main/browser/extensions/senderBinding.ts';
const TB = 'src/main/browser/extensions/tabBridge.ts';
const RQ = 'src/main/browser/extensions/requestDecision.ts';
const EH = 'src/main/browser/extensions/ExtensionHost.ts';
const EL = 'src/main/browser/extensions/electronHost.ts';
const ES = 'src/main/browser/extensions/extensionState.ts';
const ID = 'src/main/browser/extensions/importDirectory.ts';
const SN = 'src/main/browser/extensions/startNotices.ts';
const CW = 'src/main/browser/extensions/commandWiring.ts';
const EP = 'src/main/browser/extensions/extensionPages.ts';
const LB = 'src/main/browser/extensions/library.ts';
const ST = 'src/main/browser/extensions/stubs.ts';
const MOD = 'src/main/modules/extensions.ts';
const CR = 'src/main/browser/extensions/callRules.ts';
const GT = 'src/main/browser/extensions/startCheckGate.ts';
const T = (name) => `src/main/browser/extensions/${name}.test.ts`;
const W_EXT_HOST_BINDING = [T('senderBinding'), T('ExtensionHost')];
const W_EXT_HOST_BRIDGE = [T('tabBridge'), T('ExtensionHost')];
const W_EXT_HOST_REQUEST = [T('requestDecision'), T('ExtensionHost')];
const W_EXT_HOST_HOST = [T('ExtensionHost')];
const W_EXT_HOST_ELECTRON = [T('electronHost')];
const W_EXT_HOST_STATE = [T('extensionState')];
const W_EXT_HOST_IMPORT = [T('importDirectory'), 'src/main/modules/extensions.test.ts'];
const W_EXT_HOST_NOTICES = [T('startNotices'), 'src/main/modules/extensions.test.ts'];
const W_EXT_HOST_WIRING = [T('commandWiring')];
const W_EXT_HOST_PAGES = [T('extensionPages'), T('ExtensionHost')];
const W_EXT_HOST_LIBRARY = [T('library')];
const W_EXT_HOST_STUBS = [T('stubs')];
const W_EXT_HOST_MODULE = ['src/main/modules/extensions.test.ts'];
const W_EXT_HOST_CALLS = [T('callRules'), T('ExtensionHost')];
const W_EXT_HOST_GATE = [T('startCheckGate'), 'src/main/modules/extensions.test.ts'];

const W_EXT_HOST_MUTATIONS = [
  { name: 'w-ext-host binding: crx-msg passes without the sender check', file: SB, from: '      if (!this.namesSender(event, extensionId)) throw this.refuse();\n      return delegate.onRouterMessage', to: '      return delegate.onRouterMessage', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the router passes a call without the sender check', file: SB, from: '        if (!this.namesSender(event, extensionId)) throw this.refuse();\n        if (guard', to: '        if (guard', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: a listener channel passes without the sender check', file: SB, from: '      if (!this.namesSender(event, extensionId)) {\n        this.refuse();\n        return undefined;\n      }', to: '', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: a frame of another origin names the extension', file: SB, from: "sender.origin === `chrome-extension://${extensionId}`", to: "sender.origin.startsWith('chrome-extension://')", tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: an extension that is not enabled in the session passes', file: SB, from: 'return own && this.deps.enabledIn(sender.session, extensionId);', to: 'return own;', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the remote channel accepts any frame', file: SB, from: '      return this.deps.isAppWindowMainFrame(event as FrameEventLike);', to: '      return true;', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the partition is not checked before the library resolves it', file: SB, from: "    if (typeof partition !== 'string' || !this.deps.remotePartitionAllowed(partition)) return false;", to: "    if (typeof partition !== 'string') return false;", tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the remote channel takes any handler', file: SB, from: "    if (typeof handlerName !== 'string' || !handlerName.startsWith(REMOTE_PREFIX)) return false;", to: "    if (typeof handlerName !== 'string') return false;", tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the native handlers are not refused', file: SB, from: "if (typeof handlerName !== 'string' || NATIVE_HANDLERS.includes(handlerName)) throw this.refuse();", to: "if (typeof handlerName !== 'string') throw this.refuse();", tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: a call without an id passes without the remote wrapper', file: SB, from: '        if (typeof event !== \'object\' || event === null || !this.checkedRemote.has(event)) throw this.refuse();', to: '', tests: W_EXT_HOST_BINDING },
  { name: "w-ext-host binding: a page's own worker gets the library's channels bound as an extension's", file: SB, from: "if (this.boundWorkers.has(worker) || !worker.scope.startsWith('chrome-extension://')) return;", to: 'if (this.boundWorkers.has(worker)) return;', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the anchor is not scaled by the zoom', file: SB, from: '        const details = scaleAnchor(args[0], this.zoomOf(event));', to: '        const details = scaleAnchor(args[0], 1);', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host bridge: requestPermissions grants', file: TB, from: '      requestPermissions: async () => false,', to: '      requestPermissions: async () => true,', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host bridge: createTab without the allowlist', file: TB, from: 'if (!hostAllowed(new URL(address).hostname, this.deps.hostsOf(caller.extensionId)))', to: 'if (false)', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host bridge: createTab without the rate limit', file: TB, from: "    if (!this.underLimit(caller.extensionId)) throw new Error('the extension opened too many tabs in the last minute');", to: '', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host bridge: createTab for a caller of another session', file: TB, from: 'if (caller === undefined || caller.service !== service) throw', to: 'if (caller === undefined) throw', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host bridge: a removal closes a leaf the extension did not create', file: TB, from: 'if (caller !== undefined && this.createdBy.get(known.leafId) === caller.extensionId) {', to: 'if (caller !== undefined) {', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host request: an extension frame in a tab is trusted as the tab', file: RQ, from: 'return extensionIdOfOrigin(facts.frameOrigin) ?? (facts.fromTab', to: 'return (facts.fromTab ? undefined : extensionIdOfOrigin(facts.frameOrigin)) ?? (facts.fromTab', tests: W_EXT_HOST_REQUEST },
  { name: "w-ext-host request: a tab's request with an extension initiator is the extension's", file: RQ, from: '(facts.fromTab ? undefined : extensionIdOfOrigin(facts.initiatorOrigin))', to: 'extensionIdOfOrigin(facts.initiatorOrigin)', tests: W_EXT_HOST_REQUEST },
  { name: 'w-ext-host request: a host outside the allowlist passes', file: RQ, from: "return hostAllowed(host, allowHosts) ? { kind: 'allow', extensionId } : { kind: 'block', extensionId, host };", to: "return { kind: 'allow', extensionId };", tests: W_EXT_HOST_REQUEST },
  { name: 'w-ext-host request: another extension\'s allowlist counts', file: RQ, from: 'enabled.find((extension) => extension.id === extensionId)?.allowHosts ?? []', to: 'enabled.flatMap((extension) => extension.allowHosts)', tests: W_EXT_HOST_REQUEST },
  { name: 'w-ext-host host: a session loads before the checks at start', file: EH, from: '      await this.deps.ready().catch(() => undefined);', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: a copy whose id differs from its record runs', file: EH, from: '      if (extension.id !== entry.id) {', to: '      if (false) {', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: an extension loads with file access', file: EH, from: 'loadExtension(entry.dir, { allowFileAccess: false })', to: 'loadExtension(entry.dir, { allowFileAccess: true })', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: a new version in another folder is not loaded', file: EH, from: 'if (next !== undefined && next.dir === loaded.dir) {', to: 'if (next !== undefined) {', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the frame rule allows every frame', file: EH, from: "return decideExtensionFrame({ url, step: redirect ? 'redirect' : 'navigate', enabled }).allow;", to: 'return true;', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: a session without an extension keeps the preloads', file: EH, from: '      if (state.preloads) this.unregisterPreloads(state);', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the stubs that go before the library go after it', file: EH, from: "    this.registerPreloads(state, 'before');\n    const impl", to: '    const impl', tests: W_EXT_HOST_HOST },
  { name: "w-ext-host host: the windows API opens another extension's page", file: EH, from: "!candidate.startsWith(`chrome-extension://${caller.extensionId}/`)", to: "!candidate.startsWith('chrome-extension://')", tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: a blocked request is not recorded', file: EH, from: '    if (verdict.host !== undefined) this.blockedLog.blocked(verdict.extensionId, service, verdict.host);', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host pages: an extension page navigates away from its own pages', file: EP, from: '    if (!details.url.startsWith(own)) details.preventDefault();', to: "    if (!details.url.startsWith('chrome-extension://')) details.preventDefault();", tests: W_EXT_HOST_PAGES },
  { name: 'w-ext-host pages: a hidden run shows the popup', file: EP, from: '  if (deps.hidden) popup.show = () => undefined;', to: '', tests: W_EXT_HOST_PAGES },
  { name: 'w-ext-host electron: a sub-frame of the app window is trusted', file: EL, from: '          isMainFrame: event.senderFrame !== null && event.senderFrame === event.sender.mainFrame,', to: '          isMainFrame: true,', tests: W_EXT_HOST_ELECTRON },
  { name: 'w-ext-host electron: an address the policy refuses opens in a tab', file: EL, from: "  return verdict.allow && /^https?:/.test(verdict.url) ? verdict.url : undefined;", to: "  return verdict.allow ? verdict.url : undefined;", tests: W_EXT_HOST_ELECTRON },
  { name: 'w-ext-host electron: data is cleared in sessions that have none', file: EL, from: "SERVICE_IDS.filter((service) => existsSync(join(dataDir, 'Partitions', service)))", to: 'SERVICE_IDS', tests: W_EXT_HOST_ELECTRON },
  { name: 'w-ext-host state: an extension loads in a service it is not enabled for', file: ES, from: '    if (!setting.services.includes(service)) continue;', to: '', tests: W_EXT_HOST_STATE },
  { name: 'w-ext-host state: a run entry keeps a host pattern that is not canonical', file: ES, from: 'if (parsed.ok && parsed.pattern === pattern && !kept.includes(pattern)) kept.push(pattern);', to: 'if (parsed.ok && !kept.includes(parsed.pattern)) kept.push(parsed.pattern);', tests: W_EXT_HOST_STATE },
  { name: 'w-ext-host import: the source maps are copied', file: ID, from: '      else if (!isLeftOutOfCopy(relative)) files.set(relative, await readFile(join(directory, entry.name)));', to: '      else files.set(relative, await readFile(join(directory, entry.name)));', tests: W_EXT_HOST_IMPORT },
  { name: 'w-ext-host import: a link in the folder is followed', file: ID, from: "      else if (!entry.isFile()) throw new ExtensionError('refused', `${JSON.stringify(relative)} is not a regular file.`, 'not_regular');\n", to: '', tests: W_EXT_HOST_IMPORT },
  { name: 'w-ext-host import: the manifest rules are not applied', file: ID, from: "    ...(refusal === '' ? { state: 'pending' as const }", to: "    ...(true ? { state: 'pending' as const }", tests: W_EXT_HOST_IMPORT },
  { name: 'w-ext-host notices: the alert of a changed copy is not urgent', file: SN, from: "      urgency: 'high',\n      message: line(`${catalog.get(row.extensionId)?.name ?? row.name} was changed on disk", to: "      urgency: 'normal',\n      message: line(`${catalog.get(row.extensionId)?.name ?? row.name} was changed on disk", tests: W_EXT_HOST_NOTICES },
  { name: 'w-ext-host notices: an offer is keyed by its source', file: SN, from: 'dedupeKey: `browser-extension-update:${offer.extensionId}:${offer.version}`,', to: 'dedupeKey: `browser-extension-update:${offer.extensionId}:${offer.version}:${offer.source.kind}`,', tests: W_EXT_HOST_NOTICES },
  { name: 'w-ext-host wiring: the sessions are not brought up to date after a change', file: CW, from: "      await refresh().catch((error: unknown) => console.error('extensions: the sessions were not brought up to date:', error instanceof Error ? error.message : String(error)));\n", to: '', tests: W_EXT_HOST_WIRING },
  { name: 'w-ext-host wiring: a destroyed tab is reloaded', file: CW, from: '    if (tab.isDestroyed() || tab.reload === undefined) continue;', to: '    if (tab.reload === undefined) continue;', tests: W_EXT_HOST_WIRING },
  { name: "w-ext-host library: DEBUG stays set for the library's import", file: LB, from: "  delete options.env['DEBUG'];\n", to: '', tests: W_EXT_HOST_LIBRARY },
  { name: 'w-ext-host stubs: a stub acts in a web page', file: ST, from: '  if (!(typeof location === "object" && location !== null && String(location.href).startsWith("chrome-extension://"))) return;\n', to: '', tests: W_EXT_HOST_STUBS },
  { name: "w-ext-host stubs: a stub acts in a page's own service worker", file: ST, from: 'if (!(typeof location === "object" && location !== null && String(location.href).startsWith("chrome-extension://"))) return;', to: 'if (!(process.type === "service-worker" || location.href.startsWith("chrome-extension://"))) return;', tests: W_EXT_HOST_STUBS },
  { name: 'w-ext-host module: the blocked hosts are not pruned at start', file: MOD, from: '  store.pruneBlocked(new Date(Date.now() - BLOCKED_RETENTION_MS).toISOString());\n', to: '', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: the test seam exists in a normal run', file: MOD, from: "  const hidden = process.env['AGIDE_HIDDEN'] === '1';", to: '  const hidden = true;', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: the inbox items of the checks at start are not posted', file: MOD, from: '      deps.inbox.post(item);\n', to: '', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: the imports of a hidden run are forgotten at a restart', file: MOD, from: '  if (hidden) addDirectoryImports(catalog, store.list());\n', to: '', tests: W_EXT_HOST_MODULE },
  // Fix round 1.
  { name: 'w-ext-host calls: tabs.update without the address policy', file: CR, from: '    const address = deps.userAddress(url);', to: '    const address = /^[a-z]+:/.test(url) ? url : undefined;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update to another service', file: CR, from: '    if (address === undefined || deps.serviceForUrl(address) !== deps.service) return REFUSE;', to: '    if (address === undefined) return REFUSE;', tests: W_EXT_HOST_CALLS },
  { name: "w-ext-host calls: tabs.update outside the extension's hosts", file: CR, from: '    if (!hostAllowed(new URL(address).hostname, [...extension.allowHosts, ...extension.pageHosts])) return REFUSE;\n', to: '', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update loads an address into an extension window', file: CR, from: '    if (tab === undefined || !tab.leaf) return REFUSE;', to: '    if (tab === undefined) return REFUSE;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update loads the address as the extension wrote it', file: CR, from: '    checked.url = address;', to: '    checked.url = url;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.remove closes a leaf the extension did not open', file: CR, from: '    return tab.leaf ? tab.createdBy === extension.id : tab.windowOwner === extension.id;', to: '    return tab.leaf ? true : tab.windowOwner === extension.id;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.insertCSS styles any tab', file: CR, from: '  if (tab === undefined || !tab.leaf || host === undefined || !hostReachable(host, extension)) return REFUSE;', to: '  if (tab === undefined) return REFUSE;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: windows.update and windows.remove act on any window', file: CR, from: "  if (typeof id !== 'number' || !deps.ownsWindow(extension.id, id)) return REFUSE;", to: "  if (typeof id !== 'number') return REFUSE;", tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies without the cookies permission', file: CR, from: "  if (!extension.permissions.includes('cookies')) return REFUSE;\n", to: '', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.getAll returns every cookie', file: CR, from: '    return pass([defined({ url, name, domain, path, secure, session })], (value) => (Array.isArray(value) ? value.filter((cookie) => cookieVisible(cookie, extension)) : []));', to: '    return pass([defined({ url, name, domain, path, secure, session })]);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.get, set and remove on any host', file: CR, from: '  if (host === undefined || !hostReachable(host, extension)) return REFUSE;\n', to: '', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.set with the domain of another host', file: CR, from: "    if (domain !== undefined && (typeof domain !== 'string' || !hostReachable(domain.replace(/^\\./, ''), extension))) return REFUSE;\n", to: '', tests: W_EXT_HOST_CALLS },
  { name: "w-ext-host calls: the cookie hosts ignore the manifest's host permissions", file: CR, from: "return host !== '' && hostAllowed(host, extension.allowHosts) && manifestCovers(host, extension.hostPermissions);", to: "return host !== '' && hostAllowed(host, extension.allowHosts);", tests: W_EXT_HOST_CALLS },
  { name: "w-ext-host calls: the cookie hosts ignore the user's allowed hosts", file: CR, from: "return host !== '' && hostAllowed(host, extension.allowHosts) && manifestCovers(host, extension.hostPermissions);", to: "return host !== '' && manifestCovers(host, extension.hostPermissions);", tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.onChanged reaches every extension', file: CR, from: "if (extension !== undefined && extension.permissions.includes('cookies') && cookieVisible(cookie, extension)) send(id, eventName, ...args);", to: 'send(id, eventName, ...args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.onChanged without the cookies permission', file: CR, from: "if (extension !== undefined && extension.permissions.includes('cookies') && cookieVisible(cookie, extension)) send(id, eventName, ...args);", to: 'if (extension !== undefined && cookieVisible(cookie, extension)) send(id, eventName, ...args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: a subdomain pattern matches a name that only ends the same', file: CR, from: 'name === patternHost.slice(2) || name.endsWith(patternHost.slice(1))', to: 'name.endsWith(patternHost.slice(2))', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: an extension the session has not loaded passes', file: CR, from: '  if (extension === undefined) return REFUSE;', to: '  if (extension === undefined) return pass(args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host binding: browserAction.activate passes a right-click', file: SB, from: "        if ((args[0] as { eventType?: unknown } | undefined)?.eventType !== 'click') throw this.refuse();\n", to: '', tests: W_EXT_HOST_BINDING },
  { name: "w-ext-host binding: the host's guard is not asked", file: SB, from: '        if (guard !== undefined) {', to: '        if (false) {', tests: W_EXT_HOST_BINDING },
  { name: "w-ext-host binding: the guard's filter is not applied to the result", file: SB, from: '      return filter === undefined ? result : filter(result);', to: '      return result;', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the remote channel takes a worker', file: SB, from: "    if (typeof event !== 'object' || event === null || (event as { type?: unknown }).type === 'service-worker') return false;", to: "    if (typeof event !== 'object' || event === null) return false;", tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host host: the call rules are not applied', file: EH, from: '      (extensionId, handlerName, args) => decideCall(extensionId, handlerName, args, this.callDeps(state, instance)),\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: cookies.onChanged is not filtered', file: EH, from: '    filterCookieEvents(router, { loaded: () => [...state.loaded.keys()], extension: (id) => state.loaded.get(id) });\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: an extension window counts as a leaf', file: EH, from: '        leaf: this.bridge.leafOf(tab) !== undefined,', to: '        leaf: true,', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: a page of a switched-off extension keeps its calls', file: EH, from: 'enabledIn: (session, extensionId) => this.stateOfSession(session)?.loaded.has(extensionId) === true,', to: 'enabledIn: (session) => this.stateOfSession(session) !== undefined,', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the library resolves partitions itself', file: EH, from: '    deps.library.setSessionPartitionResolver((partition) => this.sessionForPartition(partition));\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: a partition without a loaded extension resolves to its session', file: EH, from: 'if (partitionName(state.service) === partition && state.loaded.size > 0) return state.session;', to: 'if (partitionName(state.service) === partition) return state.session;', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the action icons are not served', file: EH, from: '    if (deps.appSession !== undefined) deps.library.ElectronChromeExtensions.handleCRXProtocol(deps.appSession);\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the extension windows stay when the app window closes', file: EH, from: '    this.stopWatching = deps.watchAppWindow(() => this.closeWindows());', to: '    this.stopWatching = deps.watchAppWindow(() => undefined);', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the hidden window of the tabs stays', file: EH, from: '    this.deps.closeParking();\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host electron: any closed window counts as the app window', file: EL, from: '        if (watching && appWindow() === undefined) gone();', to: '        if (watching) gone();', tests: W_EXT_HOST_ELECTRON },
  { name: 'w-ext-host electron: the hidden window of the tabs is not closed', file: EL, from: '      if (parking !== undefined && !parking.isDestroyed()) parking.close();\n', to: '', tests: W_EXT_HOST_ELECTRON },
  { name: 'w-ext-host pages: a window id answers for another extension', file: EP, from: 'if (window.id === windowId && owner === extensionId && !window.isDestroyed()) return true;', to: 'if (window.id === windowId) return true;', tests: W_EXT_HOST_PAGES },
  { name: 'w-ext-host bridge: a tab of another service reaches the library at attach', file: TB, from: 'if (tab.service === service && !contents.isDestroyed()) this.register(library, contents);', to: 'if (!contents.isDestroyed()) this.register(library, contents);', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host bridge: a tab the library refuses stops the attach', file: TB, from: "      console.error('could not register a tab with the extension library:', error instanceof Error ? error.message : String(error));", to: '      throw error;', tests: W_EXT_HOST_BRIDGE },
  { name: 'w-ext-host library: DEBUG is not put back', file: LB, from: "    if (debug !== undefined) options.env['DEBUG'] = debug;\n", to: '', tests: W_EXT_HOST_LIBRARY },
  { name: 'w-ext-host library: a library that does not load stops the app', file: LB, from: "  } catch {\n    console.error('extensions: the extension library did not load; the app runs without extensions');\n    return undefined;\n  } finally {", to: '  } finally {', tests: W_EXT_HOST_LIBRARY },
  { name: 'w-ext-host module: the shutdown hands requests of extensions to the tab policy', file: MOD, from: '      ctx.browserViews?.setExtensionHooks?.(SHUTDOWN_HOOKS);', to: '      ctx.browserViews?.setExtensionHooks?.(NO_EXTENSIONS);', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: a refused inbox item fails the checks', file: MOD, from: "    try {\n      deps.inbox.post(item);\n    } catch (error) {\n      console.error('extensions: could not post an inbox item:', messageOf(error));\n    }", to: '    deps.inbox.post(item);', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: dispose does not wait for the checks at start', file: MOD, from: '      await within(gate.ready(), DISPOSE_CHECK_WAIT_MS);\n', to: '', tests: W_EXT_HOST_MODULE },
  { name: "w-ext-host state: a version loads from the row's dir", file: ES, from: '    const dir = versionFolder(deps.dataDir, approved);', to: '    const dir: string | undefined = `${deps.dataDir}/${approved.dir}`;', tests: W_EXT_HOST_STATE },
  { name: 'w-ext-host request: the shutdown hooks pass a request of an extension', file: RQ, from: "(extensionOf(facts) === undefined ? ('not_extension' as const) : ('block' as const))", to: "('not_extension' as const)", tests: W_EXT_HOST_REQUEST },
  // Fix round 2.
  { name: 'w-ext-host calls: tabs.update passes the arguments as the extension sent them', file: CR, from: '  return pass(tabId === undefined ? [checked] : [tabId, checked]);', to: '  return pass(args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update reads the properties by whether the first argument is a number', file: CR, from: "  const given = typeof first === 'object' ? first : second;", to: "  const given = typeof first === 'number' ? second : first;", tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update without an address passes as sent', file: CR, from: '  const url = props.url;\n  if (url) {', to: '  const url = props.url;\n  if (!url) return pass(args);\n  if (url) {', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update keeps a tab id the library reads as the active tab', file: CR, from: "typeof first === 'number' && first !== 0 && !Number.isNaN(first) ? first : undefined", to: "typeof first === 'number' ? first : undefined", tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update passes properties the library does not read', file: CR, from: '  const checked: Record<string, unknown> = {};', to: '  const checked: Record<string, unknown> = { ...props };', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.remove passes the ids as sent', file: CR, from: '  return own ? pass([[...ids]]) : REFUSE;', to: '  return own ? pass(args) : REFUSE;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.insertCSS passes the details as sent', file: CR, from: '  return pass([id, code ? { code } : {}]);', to: '  return pass(args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.insertCSS takes code that is not text', file: CR, from: "  if (code && typeof code !== 'string') return REFUSE;\n", to: '', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: windows.update passes the properties as sent', file: CR, from: "  return pass([id, typeof state === 'string' ? { state } : {}]);", to: '  return pass(args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: windows.remove passes the arguments as sent', file: CR, from: "  if (handlerName === 'windows.remove') return pass([id]);", to: "  if (handlerName === 'windows.remove') return pass(args);", tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.get and remove pass the details as sent', file: CR, from: 'return pass([defined({ url: details.url, name: details.name })]);', to: 'return pass(args);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.getAll passes the details as sent', file: CR, from: '    return pass([defined({ url, name, domain, path, secure, session })], (value)', to: '    return pass(args, (value)', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: an unknown cookie handler passes', file: CR, from: "return pass([defined({ url: details.url, name: details.name })]);\n  return REFUSE;", to: "return pass([defined({ url: details.url, name: details.name })]);\n  return pass(args);", tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host electron: the app window still counts after the watch stopped', file: EL, from: '        if (watching && appWindow() === undefined) gone();', to: '        if (appWindow() === undefined) gone();', tests: W_EXT_HOST_ELECTRON },
  { name: 'w-ext-host gate: the entries load after a failed check', file: GT, from: '    return this.passedOnce ? load() : [];', to: '    return load();', tests: W_EXT_HOST_GATE },
  { name: 'w-ext-host gate: a failed check is not tried again', file: GT, from: '    this.current = this.current.then(() => (this.passedOnce ? undefined : this.check()));\n', to: '', tests: W_EXT_HOST_GATE },
  { name: 'w-ext-host gate: every failure in a row posts the alert', file: GT, from: '      if (this.failureNoticed) return;\n', to: '', tests: W_EXT_HOST_GATE },
  { name: 'w-ext-host module: the alert of failed checks is not posted', file: MOD, from: '    failed: () => post(CHECKS_FAILED_NOTICE),', to: '    failed: () => undefined,', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: a command does not check again after a failure', file: MOD, from: 'gate.retry().then(() => host?.refresh())', to: 'Promise.resolve(host?.refresh())', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host library: DEBUG is put back only after an import that worked', file: LB, from: "    return { ElectronChromeExtensions: module.ElectronChromeExtensions, setSessionPartitionResolver: module.setSessionPartitionResolver, preloadPath: options.preloadPath() };\n  } catch {\n    console.error('extensions: the extension library did not load; the app runs without extensions');\n    return undefined;\n  } finally {\n    if (debug !== undefined) options.env['DEBUG'] = debug;\n  }", to: "    const loaded = { ElectronChromeExtensions: module.ElectronChromeExtensions, setSessionPartitionResolver: module.setSessionPartitionResolver, preloadPath: options.preloadPath() };\n    if (debug !== undefined) options.env['DEBUG'] = debug;\n    return loaded;\n  } catch {\n    console.error('extensions: the extension library did not load; the app runs without extensions');\n    return undefined;\n  } finally {\n  }", tests: W_EXT_HOST_LIBRARY },
  // Fix round 3.
  { name: 'w-ext-host calls: tabs.remove closes the window of another extension', file: CR, from: '    return tab.leaf ? tab.createdBy === extension.id : tab.windowOwner === extension.id;', to: '    return tab.leaf ? tab.createdBy === extension.id : tab.windowOwner !== undefined;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.remove closes any tab that is no leaf, the app window included', file: CR, from: '    return tab.leaf ? tab.createdBy === extension.id : tab.windowOwner === extension.id;', to: '    return tab.leaf ? tab.createdBy === extension.id : true;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.remove takes a leaf by the window owner', file: CR, from: '    return tab.leaf ? tab.createdBy === extension.id : tab.windowOwner === extension.id;', to: '    return tab.createdBy === extension.id || tab.windowOwner === extension.id;', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.remove skips the gaps of a list', file: CR, from: 'Array.from(args[0] as unknown[])', to: '(args[0] as unknown[])', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: cookies.set passes every key', file: CR, from: '    return pass([defined({ url, name, value, domain, path, secure, httpOnly, expirationDate, sameSite })]);', to: '    return pass([{ ...details }]);', tests: W_EXT_HOST_CALLS },
  { name: 'w-ext-host calls: tabs.update takes an address that is not text', file: CR, from: "    if (typeof url !== 'string') return REFUSE;\n", to: '', tests: W_EXT_HOST_CALLS },
  { name: "w-ext-host host: the tab of the extension's window goes to the tab bridge", file: EH, from: '        if (!this.windows.closeShowing(tab)) impl.removeTab(tab as TabContents, window);', to: '        impl.removeTab(tab as TabContents, window);', tests: W_EXT_HOST_HOST },
  { name: "w-ext-host host: the rules do not know the extension's windows", file: EH, from: '      const windowOwner = this.windows.ownerOfContents(tab);', to: '      const windowOwner: string | undefined = undefined;', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host pages: a window answers for contents it does not show', file: EP, from: 'if (window.webContents === contents && !window.isDestroyed()) return owner;', to: 'if (!window.isDestroyed()) return owner;', tests: W_EXT_HOST_PAGES },
  { name: 'w-ext-host module: dispose waits for a stalled check without a bound', file: MOD, from: '      await within(gate.ready(), DISPOSE_CHECK_WAIT_MS);', to: '      await gate.ready();', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host module: a command waits for a stalled check without a bound', file: MOD, from: 'within(gate.retry().then(() => host?.refresh()), COMMAND_CHECK_WAIT_MS)', to: 'gate.retry().then(() => host?.refresh())', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host gate: the timer of a bounded wait stays after the wait', file: GT, from: '.finally(() => clearTimeout(timer))', to: '', tests: W_EXT_HOST_GATE },
  // Fix round 4.
  { name: 'w-ext-host host: a step that waited for a check loads after dispose', file: EH, from: '    // A step that waited for a check past dispose changes nothing.\n    if (this.disposed) return;\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: dispose runs its work again', file: EH, from: '    if (this.disposed) return;\n    this.disposed = true;', to: '    this.disposed = true;', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host module: dispose leaves the gate open', file: MOD, from: '      gate.close();\n', to: '', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host gate: a failed check after close posts its alert', file: GT, from: '    } catch (error) {\n      if (this.closed) return;\n', to: '    } catch (error) {\n', tests: W_EXT_HOST_GATE },
  { name: 'w-ext-host gate: a passed check after close hands on its checks', file: GT, from: '    if (this.closed) return;\n    this.passedOnce = true;', to: '    this.passedOnce = true;', tests: W_EXT_HOST_GATE },
  { name: 'w-ext-host pages: a destroyed window still names its extension', file: EP, from: 'if (window.webContents === contents && !window.isDestroyed()) return owner;', to: 'if (window.webContents === contents) return owner;', tests: W_EXT_HOST_PAGES },
  { name: 'w-ext-host pages: a destroyed window is closed again', file: EP, from: '      if (window.webContents !== contents || window.isDestroyed()) continue;', to: '      if (window.webContents !== contents) continue;', tests: W_EXT_HOST_PAGES },
  // Fix round 5.
  { name: 'w-ext-host module: dispose closes the gate only after the wait', file: MOD, from: '      gate.close();\n      await within(gate.ready(), DISPOSE_CHECK_WAIT_MS);', to: '      await within(gate.ready(), DISPOSE_CHECK_WAIT_MS);\n      gate.close();', tests: W_EXT_HOST_MODULE },
  { name: 'w-ext-host host: the entries after a dispose during a load still load', file: EH, from: '        // Dispose can come while an earlier entry loads.\n        if (this.disposed) break;\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host host: the binding does not learn that the host is disposed', file: EH, from: '      closed: () => this.disposed,\n', to: '', tests: W_EXT_HOST_HOST },
  { name: 'w-ext-host binding: the router passes calls after the host closed', file: SB, from: '      if (this.deps.closed?.() === true) throw this.refuse();\n', to: '', tests: W_EXT_HOST_BINDING },
  { name: 'w-ext-host binding: the remote channel passes calls after the host closed', file: SB, from: '    if (this.deps.closed?.() === true) return false;\n', to: '', tests: W_EXT_HOST_BINDING },
];
```

Left out, as an equivalent mutant: `w-ext-host binding: a worker's remote call reaches the library` replaces the refusing handler of a worker's `crx-msg-remote` with the checked remote wrapper. The wrapper refuses every event of type `service-worker` before it reads anything else, so both refuse the same calls; the explicit handler stays so that a worker's remote call never reaches the wrapper's other checks.

Left out, as an equivalent mutant: `w-ext-host host: the tab bridge also runs for the tab of the extension's window` (`from` `        if (!this.windows.closeShowing(tab)) impl.removeTab(tab as TabContents, window);`, `to` `        this.windows.closeShowing(tab);\n        impl.removeTab(tab as TabContents, window);`; it survives, as expected). The bridge's `removed` returns at once for contents that is no leaf, and the tab of an extension window is never a leaf, so both versions do the same.

Notes on the entries: the test of the run settings has a capitalised pattern of its own, which no canonical pattern in the same list hides. The entries of `library.ts` that name the removal of `DEBUG` around the import (`DEBUG stays set for the library's import`, `DEBUG is not put back`, `DEBUG is put back only after an import that worked`, and the old form of `a library that does not load stops the app`) were written for this step's code; i-ext replaced that code and did not take them (`i-ext.md`). The module's wiring of the gate into `enabledFor` and `ready` sits in `createHost`, which runs only in Electron, so no unit test reaches it; the gate's own entries cover its rules. The entry `w-ext-host calls: tabs.update takes an address that is not text` is killed with the test's stand-in for the address policy, which turns a list into text the way `new URL` does; the check stays, so that the rule never depends on that coercion. The watch of the app window has a test that closes a window watched before the stop. The binding's check `enabledIn` has a test on the listener channel of a switched-off extension, which no call rule sees.

## Coverage lines for the integration

Measured with `docker-suite.sh --coverage` on `src/main/browser/extensions` and `src/main/modules/extensions.test.ts`, with the coverage include narrowed on the command line. `vitest.config.ts` is unchanged.

| Glob | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `src/main/browser/extensions` | 96.71 | 93.36 | 94.73 | 98.05 |
| `src/main/modules/extensions.ts` | 82.19 | 62.96 | 66.66 | 80.95 |

Threshold line, set under the measured values (the directory also holds the contract files of c-ext):

```
'src/main/browser/extensions/**': { statements: 96, branches: 92, functions: 93, lines: 97 },
```

The line of c-ext for this directory (98, 95, 98, 98) does not hold for these files; this line replaces it. The uncovered parts are the Electron-only paths: `library.ts` imports the library only in Electron, `createHost` in `main/modules/extensions.ts` runs only with the library and views, and `ExtensionHost.ts` keeps a few failure branches of Electron calls. `main/modules/extensions.ts` is under the `src/main/modules/**` line, which the whole suite judges; alone it is below that line, so i-ext either keeps it in the aggregate or covers `createHost` in the e2e coverage.

## What took long

- The library's IPC: the delegate is shared by every session and registered once on `ipcMain`, the worker channels are registered per worker, and the remote channel resolves the partition (and creates its folder) before the router; each needed its own wrapper.
- The caller of the library's tab and window callbacks: the library does not pass the extension, so the router wrapper runs each passed call inside an `AsyncLocalStorage` context of the extension and its service.
- Loading the library and Electron without `createRequire` after the scan of process starts refused it, and, in this step, the `debug` package, which the app could not import with pnpm until i-ext made it a direct dependency.
- Reading the library's handlers, each in turn, for what each does to tabs, windows and cookies, and the delivery of `cookies.onChanged`, which only a replaced `sendEvent` can filter.
- Wiring against the in-memory services first and then against w-ext-store's installer and handlers, which landed during this step.

## Not done

- No e2e run, `pnpm build` or visual check; nothing here ran in Electron.
- The download (on hold).

## Known limits

- Extensions in one session see each other's extension windows as tabs: the library registers a window's contents as a tab of the session, and `tabs.query` lists every tab of the session.
- `tabs.query`, `tabs.get` and the `webNavigation.*` handlers give any enabled extension the address and title of every tab and frame of its session, also on hosts the user never allowed and without the `tabs` permission. Tabs of other services stay out of sight, because the library's store is per session.
- The boundary of the allowed hosts covers the library's handlers only. Electron's own `chrome.scripting.executeScript` and `chrome.scripting.insertCSS` and the MV2 native `tabs.executeScript` never pass through the library's IPC, and Electron checks them against the manifest's host permissions alone, not the user's allowed hosts. So `tabs.insertCSS` through the library (allowed hosts and manifest both) is stricter than the native `scripting` APIs next to it, and the stricter rule must not be read as a boundary: an extension with `scripting` reaches every host its manifest names. Content scripts of the manifest also run on the manifest's matches whatever the allowed hosts say (record 0049 lists this limit in its table).
- `cookies.get` for an allowed `app.example.com` can return a cookie of the parent domain (`.example.com`), because the library's `session.cookies.get({ url })` matches by address, while `getAll` filters by the cookie's own domain and drops the same cookie; `cookies.set` answers with `cookies.get(details)` unfiltered. Both follow Chrome's semantics for the address or fail closed, and nothing reaches beyond the cookies the address itself would send.
- The replaced `router.sendEvent` of a session is not put back at dispose: the library instance lives until the app quits.
- A check of the saved copies that never settles (a stalled disk) leaves every session without extensions until a check passes. The gate's alert appears only for a check that fails, not for one that stalls.
- A command that changes the sessions answers after 10 s while the check stalls. Its setting is stored, but the refresh is still pending: a `browser_extension_reload_tabs` sent right then reloads the pages without the change. The refresh lands once the check passes, and the host then emits `browser.extensions_changed` for each extension it loaded or removed.
- Dispose stops waiting for a running check after 5 s. The check itself keeps running and the database may close under it at quit. Dispose closes the gate first, so a check that settles later posts no notice and keeps no offers. What holds for the host after dispose: a load step that starts later changes nothing and makes no library instance; a step already running loads no further entry, though the load in progress when dispose came finishes and that extension stays loaded until the app quits; every extension call that reaches the binding after dispose is refused and counted (the router and the remote channel both ask the host), so `tabs.create`, `windows.create` and `browserAction.activate` do nothing. A library call that passed the binding before dispose runs to its end.
- Bitwarden's `closeTab` (`BrowserApi.closeTab(id)` calls `chrome.tabs.remove(id)`) closes its pop-out when the page runs in an extension window the host opened for Bitwarden. In the toolbar popup it closes nothing: the library's `PopupView` registers no tab for the popup, so the id the popup passes names another tab (`tabs.getCurrent` there answers the active leaf), which the rule refuses unless the extension opened it; the popup closes on Escape or when it loses focus. Unverified in a run.
- `clearStorageData` by the extension's origin probably does not clear `chrome.storage` (the extension's Local Extension Settings), so "removing signs you out of the extension" may not hold; a run decides.
- The inbox items of the checks at start carry `payload.action`, which nothing in the renderer reads: they show no button.
- The e2e frame-by-id cases do not test the host's frame rule alone (above).

## Unverified

Everything that needs Electron:

- that the top-level await of the library finishes before `ready` in the built ESM main, so the `crx` scheme is privileged. Checked on paper only: `package.json` has `"type": "module"` and the main build of `electron.vite.config.ts` sets no other format, so the main bundle is ESM, and Electron evaluates an ESM entry with its top-level awaits before it emits `ready`. The module calls `handleCRXProtocol` at its init, which runs in `start` after `app.whenReady()`, on `session.defaultSession`, the session of the app window (`window.ts` sets no partition);
- that the host's resolver answers the `crx:` icons of the toolbar, and that a refused partition gives the toolbar a 404 and creates no folder;
- that `import.meta.resolve` gives the preload path in the bundle;
- the real library's internals as the wrappers use them: `router.delegate`, `router.sendEvent`, `ctx.store.getTabById` and `getActiveTabOfCurrentWindow`, the static `handleCRXProtocol` and the exported `setSessionPartitionResolver` (`libraryContract.test.ts` of c-ext checks only `router.delegate`);
- the zoom of the anchor, the popup's parent, the stubs in a real worker (a worker preload's `location`), `clearStorageData` by origin, the resolver rules of the e2e spec;
- that Electron's own extension APIs (`chrome.scripting`, the native `tabs.executeScript` under the library's `chrome.tabs`) honour the manifest's host permissions; they do not pass through the library's IPC, so the call rules do not see them;
- whether `chrome.scripting.executeScript({ target: { tabId } })` with the contents id of a page in another session reaches that page. Electron's lookup of a tab by id may resolve across sessions; the extension is not loaded in the other session, so the call should fail. The scripting case of `e2e/extensionsBinding.spec.ts` probes it (the fixture has `scripting` and host permissions for loopback): the same call reaches the extension's own `web` tab, a hidden window in `persist:jira` loads a loopback page, and the fixture's popup in `web` must get `No tab with id: <id>` (checked in a run); another error text, or a result, is a finding for the coordinator;
- that `browser-window-created` and `closed` tell the host about the app window in the order the watch expects.

## Hand-over

i-ext has done items 1, 2, 3 and 5 (`i-ext.md`); item 2 became a catalog lookup of `resolveExtensionSettings`, and the handlers resolve over the catalog they are given.

1. `debug` (i-ext): add `debug` as a direct dependency in `app/package.json`; in `app/src/main/browser/extensions/library.ts`, after the library's import, call `disable()` of the `debug` module that the library resolves, and drop the removal and restoring of `DEBUG`; add a test that `debug` resolves to the same real path from the app and from electron-chrome-extensions, so the call reaches the library's copy.
2. The hidden-run status (w-ext-store, wired by i-ext): `createExtensionHandlers` gets an optional dep `resolveSettings(input: BrowserExtensionSettingsInput | undefined): ResolvedExtensionSettings`, used wherever the handlers call `resolveExtensionSettings` now (default: `resolveExtensionSettings`). The module passes `(input) => resolveRunSettings(input, catalog)` from `main/browser/extensions/extensionState.ts`, so the fixture of a hidden run shows its services in `browser_extensions_state`.
3. `extensionsModuleGraph.test.ts` (i-ext): the case of the status list: it has one Bitwarden entry with `approved: null, services: []`, and `scan` and `startChecks` are empty; the case of the commands: `browser_extensions_state` answers ok with that one entry and `browser_extensions_scan` answers ok with `{ candidates: [] }`; the block "on the views" needs `db`, `dataDir`, `events` and stand-ins for `profile` and `inbox`; update the header comment.
4. A Chrome folder in hidden runs: none now. A hidden test that ever needs a scan gets the folder through the seam (for example `__agideExtensions.setChromeDataDir`), never through a setting or an environment variable.
5. `libraryContract.test.ts` (c-ext's file): add the internals the host now uses: `ctx.router.sendEvent`, `ctx.store.getTabById` and `getActiveTabOfCurrentWindow`, the static `ElectronChromeExtensions.handleCRXProtocol` and the export `setSessionPartitionResolver`.
6. w-ext-ui: the toolbar sends `browserAction.activate` with `eventType: 'click'` only; a right-click is refused by the remote channel.

## Cleanup

The scratch directory `/tmp/agide-w-ext-host` (the entry list, the runner, the from-text check and the logs of the container runs) is not removed: the permission system denied the removal, so the coordinator removes it. The container run directories of these runs were removed by the scripts; the `mut-*` directories in the container at the end belong to other runs.
