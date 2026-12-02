# Browser extension slice: probes P80 to P84

Date: 2026-12-02 (UTC). macOS on Apple silicon, Electron 45.3.3 (Chromium 156) from the application's dependencies, electron-chrome-extensions 4.10.0 read from the spike's scratch project (not installed in the app, not edited), no account, no model. Inputs: `spike-b1-electron-chrome-extensions.md`, `probes-m7-chrome-extensions.md`, record 0048. The design that uses these results is record 0049.

Every run is a hidden Electron main script (`AGIDE_HIDDEN=1`, `show: false`, the dock icon hidden) with its own user data directory under the scratch directory of the run, an explicit environment (`env -i` with `HOME`, `USER`, `PATH`, `TMPDIR`, `LANG`), `host-resolver-rules` that refuse every name except loopback, a local `node:http` server on `127.0.0.1`, and a watchdog that ends the process after 60 s. The scripts and their evidence files lived in the scratch directory of the run and were removed at its end; the numbers below are copied from the evidence files. The test extensions are written for the probes: a manifest 3 extension with a worker, an action with a popup and icons, a content script for `http://127.0.0.1/*`, and web-accessible resources with and without `use_dynamic_url`; and a second one with `webRequest` and host access to `<all_urls>` that counts `onBeforeRequest` events and fetches from its worker.

## P80: the host of an extension frame inserted into a page

Question: which URLs does the navigation of an extension frame pass through, so that the frame guard (`main/browser/guards.ts`) can allow the frames of an enabled extension and nothing else? The spike saw that a frame by the plain id fails and that the real Bitwarden frames use another host.

Method: the content script inserts `chrome.runtime.getURL('dyn.html')` (web-accessible with `use_dynamic_url: true`) and `chrome.runtime.getURL('static.html')` (without it) as frames; the page itself inserts `chrome-extension://<id>/dyn.html`. The script records `will-frame-navigate`, `will-redirect`, `did-frame-navigate` and `did-fail-load` for `chrome-extension:` URLs, the URLs the content script got, the frames of the page with their origins after 2.5 s, and `session.extensions.getExtension(<host>)` for every host that is not the id. Two persistent partitions per run; the run was repeated on the same user data directory (an app restart); two more runs cancel one step of the navigation (`--guard=id-only` refuses every extension frame whose host is not the id, `--guard=not-id` refuses those whose host is the id).

| Observation | Result |
|---|---|
| `getURL` of the dynamic resource in the content script | `chrome-extension://<uuid>/dyn.html`, a UUID that differs per partition and per app start (8 partition runs, 8 different values) |
| `getURL` of the static resource | `chrome-extension://<id>/static.html` |
| Navigation of the dynamic frame | `will-frame-navigate` with the UUID host, then `will-redirect` to the id host, then `did-frame-navigate` with the id host (code 200); the committed frame's origin is `chrome-extension://<id>` |
| The page's frame by the plain id for the dynamic resource | `will-frame-navigate` with the id host, then `did-fail-load` with `ERR_BLOCKED_BY_CLIENT` (-20); the frame stays with origin `null` |
| The static resource by id | loads (code 200, origin of the extension) |
| `getExtension(<uuid>)` | not found in any run: the main process cannot map the UUID to an extension |
| Guard `id-only` | the UUID step is refused, the dynamic frame never loads; the static frame loads |
| Guard `not-id` | the redirect to the id is refused; no extension frame loads |

Effect on the design: the UUID step and the id step both reach the guard, in that order, and both must pass. The UUID cannot be tied to an extension, so the guard allows the UUID step for a path that some enabled extension of the session declares as a dynamic web-accessible resource, and the id step for an enabled extension's own id and a path that it declares as web-accessible. A frame commits only after the id step, so the id step is the check that ties a frame to one extension.

## P81: whose extension id does the library's router trust?

Question: every frame of a session with the library gets its preload (`registerPreloadScript` type `frame`, and type `service-worker`), and the library adds `ipcMain` handlers (`crx-msg`, `crx-msg-remote`, `crx-add-listener`, `crx-remove-listener`). The router takes the extension id as an argument from the renderer. What can a renderer of a web page in that session do with this IPC?

Method: a probe preload stands in for a renderer exploit and hands the page `ipcRenderer.invoke` (an exploited renderer has the IPC channel whatever the preload). The session holds an `httpOnly` cookie for the page's origin whose value is derived from the SHA-256 of a label. The page calls `crx-msg` with the test extension's id and `cookies.getAll` and `tabs.query`, and `crx-msg-remote` with its own partition and with an unknown partition name. The run is repeated with a wrapper around `router.onExtensionMessage` that accepts a call only when the sender frame's origin is `chrome-extension://<named id>` (or the worker's scope is `chrome-extension://<named id>/`). In both runs the extension's own page (`popup.html` in a window of the session) calls `chrome.cookies.getAll` and `chrome.tabs.query`.

| Call from the web page | Without the wrapper | With the wrapper |
|---|---|---|
| `cookies.getAll` naming the extension | 1 cookie returned, `httpOnly` true, the value equals the session's cookie | refused ("the caller is not the extension it names") |
| `tabs.query` naming the extension | 1 tab with its URL | refused |
| `crx-msg-remote` `browserAction.getState` for its partition | 1 action | refused |
| `crx-msg-remote` for an unknown partition | answered; the partition's folder is created on disk | answered; the folder is created (the delegate resolves the partition before the router runs) |
| The extension's own popup: `chrome.cookies.getAll`, `chrome.tabs.query` | 1 cookie, 1 tab | 1 cookie, 1 tab |

Effect on the design: without a sender check, a renderer exploit in any page of a partition with an extension reads the partition's cookies (`httpOnly` ones too), the URLs of its tabs, and whatever else the library's API gives an extension, by naming the extension's id. Today a page in Agide has no preload and no handler that answers it (0026 section 5, `ipcPolicy.ts`). The slice binds every library call to the sender: the router wrapper above, and the `ipcMain` handlers of the library replaced by wrappers that check the sender before the library resolves a partition or registers a listener (remote calls only from the main frame of an app window, as `isTrustedSource` decides today). The listener channels were not probed; they take the extension id from the renderer in the same way.

## P82: a per-session proxy against the session's request handler

Question: the request handler that Agide installs on every service session (`ElectronViews.sessionFor`) shadows an extension's `chrome.webRequest` listeners (spike, finding 1). Can a per-session proxy enforce the extension's network allowlist and leave those listeners working, and what does each mechanism see of a request's initiator?

Method: a proxy in the main process (`node:http`, answering 403 to every plain request and every `CONNECT`; it never connects outward) set with `session.setProxy` for http and https; the page on loopback (bypassed by the proxy) fetches a plain and a TLS host; the extension's worker fetches a plain and a TLS host twice; the extension's listener logs every `onBeforeRequest`. Modes: proxy only, proxy and handler, handler only, neither. A last run in the handler mode records `initiatorOrigin` and the frame of each request.

| Mode | Proxy saw | Handler saw | Extension listener events |
|---|---|---|---|
| proxy | 6: plain requests by absolute URL, TLS as `CONNECT <host>:443` | (none installed) | 6 |
| proxy and handler | 6 | 7 (with the page load) | 0 |
| handler | none | 7 | 0 |
| neither | none | none | 6 |

| What tells the initiator | Proxy | Handler |
|---|---|---|
| Page request | plain: a `Referer`; TLS: the headers `host`, `proxy-connection`, `user-agent` only | `webContentsId`, the frame, `initiatorOrigin` of the page |
| Extension worker request | plain: no `Origin`, no `Sec-Fetch-*`, no `Referer`; TLS: the same 3 headers as a page | no `webContentsId`, no frame, `initiatorOrigin` `chrome-extension://<id>` |

Effect on the design: the proxy sees the host of every connection but cannot tell an extension's TLS connection from a page's, so a per-extension allowlist through the proxy would also restrict the pages of the partition; and the extension's listeners work only when no handler is installed on the session at all, which removes the tab request policy that Agide needs under the `srt` provider. The handler sees the initiator of each request, including `chrome-extension://<id>` for worker requests, so it carries the allowlist; the extension's `chrome.webRequest` listeners stay silent while it is installed (documented loss; the spike measured that Bitwarden's fill and save-login bar work with it).

## P83: the toolbar preload through electron-vite, the icon and the popup

Question: the library's `<browser-action-list>` and its `browserAction` API need its preload (`electron-chrome-extensions/browser-action`) inside the preload of the window that draws the toolbar. Agide's preload is sandboxed and built by electron-vite 6.0.0 as CommonJS. Does the build need a change, does the icon load under the app's CSP, and where does the popup open?

Method: a minimal electron-vite project in the scratch directory (the app's electron-vite and vite through links, the library through a link) with a preload that calls `injectBrowserAction()` and exposes one API of its own; built with the default `build.externalizeDeps` and with `externalizeDeps: { exclude: ['electron-chrome-extensions'] }`. The output is loaded as the preload of a hidden sandboxed window with context isolation, which shows a file page under `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:` (the app's directives for images) and a `<browser-action-list>` for a partition with the library and the test extension; the window's session has `handleCRXProtocol`. The script reads the API, the element's buttons and CSP violations, clicks the button, and records the popup.

| Build | Output | In the sandboxed window |
|---|---|---|
| default (`externalizeDeps` on) | 0.24 kB, `require("electron-chrome-extensions/browser-action")` left in | `preload-error`: "module not found: electron-chrome-extensions/browser-action"; the app's own API is missing too |
| the library excluded from externalizing | 10.8 kB, only `require("electron")` left | `window.browserAction` is an object, the custom elements are defined, `getState` answers 1 action with its title and the active tab id, the app's own API answers |

| Check | Result |
|---|---|
| Action icon (`crx://extension-icon/...`) under `img-src 'self' data:` | loads, no CSP violation: the library registers the `crx` scheme as privileged with `bypassCSP` when it is imported (process-wide); the protocol is answered only on sessions where `handleCRXProtocol` was called |
| The library's button | a `<button>` in an open shadow root with `title` set to the action title, no `aria-label`, `part="action"`, and `outline: none` in its style (no focus ring) |
| Click | the popup opens as a frameless `BrowserWindow` whose parent is the window that the tab was registered with (`addTab(contents, window)`), loads `chrome-extension://<id>/popup.html`, and is sized to the page's preferred size |

Effect on the design: the preload of the app window includes the library's toolbar code with `externalizeDeps: { exclude: ['electron-chrome-extensions'] }` in `electron.vite.config.ts`; the CSP needs no change; Agide draws its own buttons with the `IconButton` of 0035 over the `window.browserAction` API (a label, a focus ring, tokens), since the library's element has neither; every tab is registered with the app's main window so that the popup opens over it. Popup focus and position were not measured: a hidden window does not take focus. From the library's code (`PopupView`): it closes on `blur` while another window of the app has focus and stays open while focus is outside the app; it has no Escape handling.

## P84: checking a copied extension folder against Chrome's `verified_contents.json`

Question: can an import from a Chrome profile check that the copied files are the ones the Chrome Web Store published, without a network request?

Method: Chrome keeps `_metadata/verified_contents.json` in the version folder of a Web Store extension (the version folders of Bitwarden in both Chrome profiles of the user had one). Node script: decode the signed payload, list the signatures' key ids and algorithms (never a signature value), compute the tree hash of every listed file of a copy (SHA-256 of 4096-byte blocks, then SHA-256 over groups of 128 block hashes up to one root, base64url) and compare with the listed root. Run on the spike's copy of Bitwarden 2026.10.2 and on Chrome's own folder of that version.

| Result | Value |
|---|---|
| Payload | `item_id` is Bitwarden's id, `item_version` 2026.10.2, format `treehash`, block size 4096 |
| Signatures | key ids `publisher` and `webstore`, both RS256 |
| Listed files | 200, every file of the folder (the source maps included) |
| Equal tree hash | 128, in the copy and in Chrome's folder alike |
| Different | 72: every `_locales/*/messages.json` (64), the action icons under `images/` (7) and `manifest.json`; Chrome rewrites these at install, and its own content verification does not check them either |
| Time | 158 to 160 ms for 95 MB on one core |
| Source maps | 12 files, 36 MB of the 95 MB copy (decimal megabytes, as the time row) |

Effect on the design: an import checks every listed file except the message catalogs, the rewritten images and the manifest, refuses a copy with a different hash or with a file that the payload does not list, and keeps the manifest under its own rule (the permission set that the user approved). The signature over the payload needs the Web Store's public key, which this run did not obtain; whether the check of the `webstore` signature works is not verified.

## Not verified

The popup's focus behaviour and position in a visible window; the listener channels of the library (`crx-add-listener`) under the wrapper; the Web Store signature check; Bitwarden itself in any of these runs (the probes used test extensions; the user's menu run of the spike showed the inline menu working with Bitwarden's autofill suggestions setting on, and its log shows the three overlay frames passing a dynamic host and then the id, as in P80); packaging the library's preload into an `asar` archive.
