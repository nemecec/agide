# 0049 Browser extensions: architecture and contracts

Status: accepted (2026-12-04, with the user's answers of section 12; the amendments of section 3 are applied; amendment 10, the user's answer W1 of 2026-12-05: no download from the Chrome Web Store, the import and the update offers come from the user's Chrome and Ardia profiles, section 4.5a); built (2026-12-05 and 2026-12-06) without the download that sections 2 to 9 describe. Open: the real-Claude script and the user's acceptance run (section 6).
Date: 2026-12-03
Proposed by: design run `ext-design` (an agent), reviewed by an agent that did not write it (0003); decided by the user on 2026-12-04; the answers applied by run `ext-answers`
Inputs: 0003, 0005, 0006, 0013, 0015, 0021, 0022, 0026, 0029, 0035, 0036, 0041, 0043, 0044, 0047, 0048; `notes/spike-b1-electron-chrome-extensions.md`, `notes/probes-m7-chrome-extensions.md`, `notes/probes-m9-extensions.md` (P80 to P84, this run); the spike's scratch project (read, not run); the code in `app/src/main/browser` (`ElectronViews.ts`, `guards.ts`, `views.ts`, `capture.ts`), `app/src/main/modules/browser.ts`, `app/src/main/modules.ts`, `app/src/main/ipc.ts`, `app/src/main/ipcPolicy.ts`, `app/src/preload/index.ts`, `app/electron.vite.config.ts`, `app/src/core/browser` (`BrowserTools.ts`, `PageSession.ts`, `secretValues.ts`, `redaction.ts`, `runtime.ts`, `types.ts`), `app/src/core/profile` (`types.ts`, `schemas.ts`, `partition.ts`), `app/src/renderer/panes/BrowserPane.tsx`, `app/src/renderer/dialogs/SettingsPanel.tsx`, `app/src/renderer/ui`

## Context

Record 0048 decided a spike of the library electron-chrome-extensions with the Bitwarden extension. The spike ran with the user's throwaway account: sign-in, fill, the save-login bar, the guard exception for the extension's frames, the popup and the tab bridge in a `BaseWindow`, and the worker's wake-up work with electron-chrome-extensions 4.10.0 (MIT) and Bitwarden 2026.10.2; the server refuses the older build 2026.1.0 ("Please update your app"). The inline menu did not appear in the first run, where the extension's autofill suggestions setting was off; the user's second run (the menu run) turned the setting on, and the frames `overlay/menu.html`, `overlay/menu-button.html` and `overlay/menu-list.html` appeared and the fill from the menu worked (spike note; 0048, spike outcome). Locking and unlocking again was not logged in either run. The user decided on 2026-12-03: "Build the slice."

This record is the design step in the form of 0041, 0043, 0044 and 0047: an audit, the scope, the amendments of earlier records, the contracts, the builder tasks with disjoint file sets and their order, the test plan, the security rules, estimates in the units of 0005, risks and questions for the user. The probes P80 to P84 of this run settled what the spike left open and the design could not go around: the hosts that an extension frame's navigation passes through (P80), whether the library's router trusts the extension id a renderer names (P81), a per-session proxy against the session's request handler (P82), the toolbar preload through electron-vite (P83), and a check of a copied extension against Chrome's `verified_contents.json` (P84).

The user's menu run of the spike (`RUN-MENU.md` in the scratch project) has run: the inline menu works with Bitwarden's autofill suggestions setting on, which is off by default. Its log shows each of the three overlay frames passing a dynamic host first and then the extension id, as P80 measured. Section 4.13 takes this outcome and keeps the design for a failure in the slice's own code.

The user answered the questions of section 11 on 2026-12-04 (the decision page numbered them E1 to E5). Against the recommendation of question 1, the slice also downloads the extension from the Chrome Web Store, next to the import from the Chrome profiles; the other answers follow the recommendations. Section 12 lists the answers; the sections below read as amended.

## Decision

### 1. Audit: what exists and what the slice needs

Paths are relative to `app/src`.

| The slice needs | Exists | Changes |
|---|---|---|
| A session per service | `ElectronViews.sessionFor` creates `persist:<service>` on first use, applies `setupPartition` (permissions, storage under the profile's data directory), the `will-download` rule, and one `webRequest.onBeforeRequest` handler that applies the tab request policy (the `srt` rule of `main/modules/browser.ts`) and lets every request without a tab entry pass | a hook that loads the enabled extensions into a session before its first view loads; the same handler decides the requests of extensions (section 4.7) |
| Tabs as the library sees them | one `WebContentsView` per recorded leaf, at most 8 live (`pickEvictionVictim`), a parking `BaseWindow` for views no pane shows, `place` and `park` move a view between the main window and the parking window, `destroy` closes it | a tab bridge per session: registered at `ensure`, removed at `destroy`, always with the app's main window (section 4.10) |
| Frames of an extension inside a page | `attachGuards` cancels every sub-frame whose URL `checkUrl(url, 'page')` refuses, which is every `chrome-extension:` URL | a frame rule for the frames of enabled extensions (section 4.6, P80) |
| A toolbar button and a popup | the tab chrome in `BrowserPane.tsx`: `Toolbar` with back, forward, reload, the address field, `ObservationControl`, "Open in Chrome", the tab menu | the extension buttons in the chrome, the library's toolbar API in the app window's preload, the popup as a child window (section 4.11, P83) |
| A preload with the library's code | `preload/index.ts` exposes `api` and `appearance`; electron-vite 6.0.0 builds it as CommonJS and leaves every dependency external (`build.externalizeDeps` defaults to on), which a sandboxed preload cannot load | `externalizeDeps: { exclude: ['electron-chrome-extensions'] }` in the preload build (P83) |
| IPC of the library | `ipc.ts` answers commands only from the main frame of an app window (`isTrustedSource`); a web page has no preload and no handler that answers it (0026 section 5) | the library adds `ipcMain` handlers that trust the extension id a renderer names (P81); the slice replaces them by checked wrappers (section 4.9) |
| The agent tools on a page with a credential | the masking fix of 0048: escaped forms, shadow roots, readable frames, text areas, editable regions, `find` without values; the gaps that stay are listed in 0048 | the credential gate (section 4.8) |
| Console reads | `read_console_messages` returns the buffer of the page target since the debugger attached | messages of isolated worlds (content scripts) are left out; the consoles of extension workers, popups and windows are never read (section 4.9) |
| The window capture | `setCaptureOverlay` shares a view when its leaf is in scope, observed and not a chat service | a tab in the credential state is masked (section 4.8) |
| Settings | `ProfileSettings` with optional sections and zod schemas in `core/profile/schemas.ts`; `SettingsPanel.tsx` composes `PermissionsSection` and `IsolationSection` | `browserExtensions` settings and an `ExtensionsSection` (section 4.4) |
| Facts with history | the profile's SQLite store with per-module migrations | module `browser_extensions`, migration 1 (section 4.3) |
| The module graph | `browser` after `inbox`, before `agents` (`main/modules.ts`) | a module `extensions` right after `browser` (section 4.17) |
| Commands and parity | UI-only commands with `ui: false` and an `mcpExempt` reason where an agent must not act (`ui_set_observation`) | the extension commands, all UI-only and exempt (section 4.15) |
| Notices to the user | inbox items with kinds, origins and dedupe keys (0021, 0043) | an `update` item when a newer version is in Chrome or the Chrome Web Store, an `alert` when a stored copy changed (section 4.5) |
| Extension code | none; the spike copied Bitwarden's version folder into its scratch project | a store of approved copies under the profile's data directory, filled by an import from a Chrome profile or a download from the Chrome Web Store (sections 4.3 and 4.5) |
| Network requests of the main process to a vendor | none: the app sends nothing to any service except the agents' own traffic and pages (0026 section 7) | the Web Store's update request on the user's click or a setting the user turned on, through a fetch of its own without cookies (section 4.5) |
| Dependencies | none for extensions | electron-chrome-extensions 4.10.0, exact, with `debug` 4.4.3 and `ms` 2.1.3 (all MIT); their notices in `NOTICE` (section 4.14) |

### 2. Scope of the first slice

| Part | First slice | Waits for |
|---|---|---|
| Bitwarden as the one known extension (a catalog with its id, its default hosts and its page hosts) | yes | another extension: a decision of the user (0048 question 9) |
| Import from the user's Chrome profiles: the newest version across profiles, a checked copy, verification against `verified_contents.json`, the user's approval, the record of version, hashes and source, the update offer, the stale warning | yes | |
| Download from the Chrome Web Store: the update check and the download of the packed extension (CRX3) on the user's click, the developer's and the Web Store's signatures checked against the catalog id, the extraction with path rules, the same approval, record, update offer and rollback as an import; a check at start only when the user turned the setting on | no (answer W1 of 2026-12-05, amendment 10) | |
| Download of Bitwarden's release archive | no (rejected, section 4.5) | |
| Enable per profile and per service, off by default | yes | |
| The library on each session with an enabled extension, the sender binding, the native messaging refusal, the console rule | yes | |
| The tab bridge, extension pages in extension windows, the popup | yes | |
| Extension buttons in the tab chrome and the extensions section in the settings | yes | |
| The frame rule | yes | |
| The extension network allowlist through the session's request handler, blocked hosts recorded and offered for allowing | yes | |
| The extensions' own `chrome.webRequest` listeners | no: they stay silent while the handler is installed (P82), a documented loss accepted by the user (E3) | a need of another extension |
| The credential gate on the agent tools | yes | |
| Shortcuts (`commands`) and the extension's items in the page context menu | no (designed in section 4.12) | use of the slice |
| The inline menu | yes: the frame rule and the gate cover its frames; it worked in the spike with Bitwarden's autofill suggestions setting on, and the settings help line tells the user where that setting is (section 4.13) | |
| Notifications (`chrome.notifications`) | as the library implements them: notifications of the app | |
| Passkeys through the extension | not verified | the user's acceptance run |
| Unlock with biometrics | no: needs native messaging, which stays refused | |
| Ardia profiles as a source, with a monitor of both browsers | yes (answer W1, section 4.5a) | |
| Profiles of other Chromium browsers as a source | no | a request |

### 3. Amendments

These sentences of earlier records change when this record is accepted; each is amended in place with a pointer to this record. Run `ext-answers` applied them on 2026-12-04, when the user accepted the record, except the last row (the order of module initialization in 0041, 0043, 0044 and 0047), which the contracts step c-ext applies together with the module it describes; 0043's builders work from that record now, and its order holds until the module exists.

| Record and statement | Amendment | Reason |
|---|---|---|
| 0026 section 5: "All browser webContents: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, no preload, no IPC" | In a session with an enabled extension, the library registers its preload for every frame and every service worker of the session; it injects the `chrome.*` API into `chrome-extension:` frames and into every service worker of the session (a page's own worker too), and main answers worker IPC only for workers whose scope is `chrome-extension:`. Every IPC call it opens is bound to its sender (section 4.9). Sessions without an enabled extension keep no preload and no IPC | the library's design; P81 |
| 0026 section 5: sub-frames allowed by `checkUrl(url, 'page')` (http, https, `about:blank`) | plus the frames of enabled extensions by the frame rule of section 4.6; main frames unchanged (a `chrome-extension:` tab stays refused) | P80 |
| 0026 section 3, "Every call, in this order" | a step between the site check and the run: the credential gate of section 4.8 | 0048 and the probe note's proposed rule |
| 0026 section 3, `read_console_messages` | messages of isolated worlds (content scripts) are not returned | the console rule, section 4.9 |
| 0026 section 6, capture masking | a tab in the credential state is masked like a tab with observation `off` | section 4.8 |
| 0026 section 7, data that leaves the app | a row: the requests of an enabled extension to the hosts of its allowlist, from its worker, popup, windows and frames | section 4.7 |
| 0026 section 7, "The app sends nothing to a search engine, to telemetry or to any other service." | except the Chrome Web Store's update check and download of a catalog extension, on the user's click or at start when the user turned that setting on; the request tells Google the extension id, a Chromium version, the client's address and the time (a row in the table) | the user's answer E1; section 4.5 |
| 0026 section 8, "Renderer exploit in a page: sandboxed, isolated, no Node, no preload, no IPC" | in a session with an enabled extension: sandboxed, isolated, no Node; the library's preload and IPC exist, and every call is bound to the extension origin of its sender | P81 |
| 0048 decision B1: "the app gets no new dependency from it" | after the user's decision of 2026-12-03 the dependency enters through the contract step of this record | the user's decision |
| 0048, last line: "Whether to build the slice is the user's decision and is not taken here." | an outcome line: the user decided "Build the slice." on 2026-12-03; design in 0049 | |
| `notes/probes-m7-chrome-extensions.md`, proposed rule 3 (a hit test of each coordinate click against the frame tree) | acting calls are refused while an extension frame is shown in the tab; no hit test | a simpler rule with the same effect; the brief's rule |
| The same note, design question 5 (updates from the Web Store endpoint or the vendor's archive) | import from the user's Chrome profiles and download from the Web Store's update endpoint (CRX3, the developer's and the Web Store's signatures checked against the catalog id) in the slice, both on the user's command and with the user's approval of each version; the vendor's archive is rejected | section 4.5; the user's answer E1 |
| The same note, design question 8 (the guard keyed on the id or on the dynamic origin) | both steps of the navigation are checked (section 4.6) | P80 |
| The spike note, finding 1 (a per-session proxy as the allowlist mechanism) | rejected; the session's request handler carries the allowlist | P82 |
| 0041, 0043, 0044 and 0047, the order of module initialization | `extensions` right after `browser` | section 4.17 |

### 4. Contracts

#### 4.1 Module layout

```
src/core/browser/extensions
  types.ts               ExtensionId, CatalogEntry, HostPattern, ExtensionSource, Verification, PermissionSummary,
                         VersionState, ExtensionVersion, ImportCandidate, BlockedHost, ExtensionStatus,
                         ExtensionStore, ExtensionInstaller, WebStoreDownloader, WebStoreUpdate, ExtensionError,
                         BrowserExtensionEvent
  schemas.ts             zod schemas of the records, the manifest subset that Agide reads, the command inputs
  catalog.ts             EXTENSION_CATALOG (Bitwarden)
  manifestRules.ts       summarize(manifest), refusalsOf(summary, entry), addedPermissions(previous, next),
                         REFUSED_PERMISSIONS
  frameRule.ts           decideExtensionFrame (section 4.6)
  hostRules.ts           parseHostPattern, hostAllowed, normalizeHost (section 4.7)
  credentialGate.ts      gateFor (section 4.8), GATE_TABLE, CREDENTIAL_MESSAGES
  treeHash.ts            fileTreeHash, folderTreeHash (section 4.5)
  webStore.ts            WEB_STORE_HOSTS, WEB_STORE_PUBLISHER_KEY_SHA256, extensionIdOfKey, updateCheckUrl,
                         downloadUrl, parseUpdateResponse, ZIP_RULES (section 4.5)
  InMemoryWebStoreDownloader.ts, webStoreDownloaderContract.ts
  settings.ts            browserExtensionSettingsSchema, defaults, resolveExtensionSettings
  commands.ts            EXTENSION_COMMAND_INPUTS, EXTENSION_COMMANDS, registerExtensionCommands
  extensionsMigrations.ts  module browser_extensions, migration 1
  InMemoryExtensionStore.ts, extensionStoreContract.ts
  InMemoryExtensionInstaller.ts, extensionInstallerContract.ts
  index.ts
  store/                 (w-ext-store) SqliteExtensionStore
  install/               (w-ext-store) chromeProfiles.ts, copyVersion.ts, verifiedContents.ts, NodeExtensionInstaller.ts
  download/              (w-ext-download) crx3.ts (header reader and both signature checks), zipExtract.ts,
                         webStoreClient.ts (the request, the redirect and size rules), NodeWebStoreDownloader.ts
  createExtensionHandlers.ts  (w-ext-store) the handlers of the commands
src/core/browser
  runtime.ts             TabInfo.contentsId; TabRuntime.extensionFrames
  BrowserTools.ts, PageSession.ts, redaction.ts   (w-ext-gate) the gate, the facts, the console filter
src/main/browser
  views.ts               BrowserViews.setExtensionHooks
  ElectronViews.ts       the hook calls (contract step, complete)
  guards.ts              GuardHooks.extensionFrame (contract step, complete)
  extensions/hooks.ts    ExtensionSessionHooks, ExtensionRequestFacts, NO_EXTENSIONS (contract)
  extensions/libraryContract.test.ts   the version, licence and internal-seam check (contract)
  extensions/**          (w-ext-host) ExtensionHost, router binding, tab bridge, popup, extension windows,
                         request decision, console rule
src/main
  context.ts             Services.extensions
  modules.ts             extensions after browser
  modules/extensions.ts  stub (contract), then w-ext-host
src/preload/index.ts     injectBrowserAction()
src/renderer
  panes/browser/ExtensionActions.tsx, extensionActionsApi.ts   stubs (contract), then w-ext-ui
  panes/settings/ExtensionsSection.tsx                         stub (contract), then w-ext-ui
  panes/BrowserPane.tsx, dialogs/SettingsPanel.tsx              one call each (contract)
  ui/icons.ts            EXTENSION_ICONS
e2e/fixtures/extensions/agide-test-extension/   (contract) a manifest 3 test extension, section 6
```

#### 4.2 The catalog and the manifest rules

`EXTENSION_CATALOG` has one entry: id `nngceckbapebfimnlniiiahkandclblb`, name "Bitwarden Password Manager", default hosts `bitwarden.com`, `*.bitwarden.com`, `bitwarden.eu`, `*.bitwarden.eu`, `icons.bitwarden.net` (Bitwarden's US and EU clouds, the user's answer E2), page hosts the same. Only catalog ids can be imported; an id outside the catalog is `refused`.

`summarize(manifest)` reads `manifest_version`, `name` (plain text, at most 80 characters; Bitwarden's is the message reference `__MSG_extName__`, resolved from `_locales/<default_locale>/messages.json`, else the catalog name), `default_locale`, `version`, `key`, `permissions`, `optional_permissions`, `host_permissions`, `content_scripts[].matches`, `web_accessible_resources` (resources, matches, `use_dynamic_url`), `commands` (names only), `action.default_popup`, and nothing else. `refusalsOf` refuses:

| Rule | Why |
|---|---|
| `manifest_version` other than 3 | Electron 45 runs manifest 3 workers (spike); the library's background pages are persistent |
| no `key`, or the id derived from `key` differs from the catalog id | Electron derives an unpacked extension's id from `key`, else from the folder path; a copy without the key gets another id and another storage (the vault login) per folder |
| a required permission in `REFUSED_PERMISSIONS`: `nativeMessaging`, `debugger`, `proxy`, `management`, `vpnProvider`, `fileSystemProvider`, `enterprise.*` | native messaging starts programs from the user's browser folders (spike, finding 5); the others reach past the partition |
| a host permission for `file:` (the scheme in any letter case) | the extension loads with `allowFileAccess: false` and must not ask for files |

A content script match for `file:` neither refuses nor appears in the summary: Bitwarden's manifest lists `file:///*` among the matches of both its content scripts, so a refusal would refuse every real copy, and with `allowFileAccess: false` such a match cannot take effect (no tab shows a `file:` page). The same flag keeps `<all_urls>` and optional host permissions away from `file:`: Chromium drops the `file` scheme from every host permission and content script match while file access is off, and the host answers every runtime permission request with a refusal.

`addedPermissions(previous, next)` lists permissions, optional permissions, host permissions and content script matches that the newer version adds; an update with additions needs the user to tick each one (section 4.5).

#### 4.3 The store on disk, the tables and the migration

Code: `<profile data directory>/browser-extensions/<extension id>/<version>-<first 12 hex of the tree hash>/`, written by the checked copy of section 4.5, files `0444` and directories `0555`. The approved version and the previous approved version stay (the previous one for a rollback); a pending import stays until it is approved or discarded; others are removed when a newer version is approved. Source maps are not copied (P84: 36 MB of a 95 MB copy, decimal megabytes; the extension never reads them). A Bitwarden copy without maps is about 58 MB. A download is written into `<profile data directory>/browser-extensions/.incoming/<random>/` (mode 0700): the CRX file and the folder extracted from it. Whatever the outcome, the CRX file is removed once the folder is extracted or the check fails (the row keeps its SHA-256); a failed check removes the whole directory, so a download refused by the manifest rules (section 4.5, download step 6) leaves a `refused` row and no file, and a download refused earlier leaves neither; a passed check moves the folder to its final name. At start, the installer removes whatever `.incoming` still holds (a crash during a download).

Module `browser_extensions`, migration 1:

```sql
CREATE TABLE browser_extension_versions (
  extension_id    TEXT NOT NULL CHECK (length(extension_id) = 32 AND extension_id NOT GLOB '*[^a-p]*'),
  version         TEXT NOT NULL CHECK (version GLOB '[0-9]*' AND length(version) <= 32),
  name            TEXT NOT NULL CHECK (length(name) <= 80),
  dir             TEXT NOT NULL,                -- relative to the profile data directory
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('chrome_profile', 'web_store', 'directory')),
  source_profile  TEXT,                         -- the Chrome profile folder name, such as "Profile 1"
  source_written_at TEXT,                       -- when Chrome wrote the version folder; for a download, when it was downloaded
  package_sha256  TEXT CHECK (package_sha256 IS NULL OR length(package_sha256) = 64),  -- the downloaded CRX file
  tree_hash       TEXT NOT NULL CHECK (length(tree_hash) = 64),
  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),
  permissions_json TEXT NOT NULL,               -- PermissionSummary
  verification    TEXT NOT NULL CHECK (verification IN ('webstore_signature', 'tree_hashes', 'none')),
  state           TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'previous', 'refused', 'changed')),
  refusal         TEXT,
  bytes           INTEGER NOT NULL CHECK (bytes >= 0),
  imported_at     TEXT NOT NULL,
  approved_at     TEXT,
  PRIMARY KEY (extension_id, version, tree_hash),
  CHECK ((state = 'refused') = (refusal IS NOT NULL)),
  CHECK (state NOT IN ('approved', 'previous') OR approved_at IS NOT NULL),
  CHECK (source_kind <> 'chrome_profile' OR source_profile IS NOT NULL),
  CHECK ((source_kind = 'web_store') = (package_sha256 IS NOT NULL)),
  CHECK (source_kind <> 'web_store' OR verification = 'webstore_signature')
);
CREATE UNIQUE INDEX browser_extension_one_approved ON browser_extension_versions (extension_id) WHERE state = 'approved';
CREATE UNIQUE INDEX browser_extension_one_pending ON browser_extension_versions (extension_id) WHERE state = 'pending';

CREATE TABLE browser_extension_blocked_hosts (
  extension_id TEXT NOT NULL,
  service      TEXT NOT NULL,
  host         TEXT NOT NULL CHECK (length(host) <= 253),
  count        INTEGER NOT NULL CHECK (count > 0),
  first_at     TEXT NOT NULL,
  last_at      TEXT NOT NULL,
  PRIMARY KEY (extension_id, service, host)
);
```

The blocked-host table holds hosts only: no path, query, port, method or body. Rows older than 30 days are removed at start, as the observation log does.

#### 4.4 Settings

The user's intent lives in the profile settings; facts with history live in the tables of section 4.3. Reasons: main reads the settings synchronously at start, before the first view of a service loads, and the user's choices travel with the profile's settings file.

```ts
/** `ProfileSettings.browserExtensions`. Absent keys read as the defaults. */
export interface BrowserExtensionSettingsInput {
  /** Per catalog id. An id that is absent is off in every service. */
  readonly enabled?: Readonly<Record<ExtensionId, {
    /** Services whose session loads the extension. Default: none. */
    readonly services?: readonly ServiceId[];
    /** Hosts the extension's own requests may reach. Default: the catalog's defaultAllowHosts. */
    readonly allowHosts?: readonly HostPattern[];
  }>>;
  /** A version whose Chrome folder (or download) is older than this shows a warning. Default 90, bounds 14 to 365. */
  readonly staleAfterDays?: number;
  /** Look for newer versions in the Chrome profiles at each start once an extension was imported. Default true. */
  readonly scanChromeAtStart?: boolean;
  /** Not built (answer W1). Ask the Chrome Web Store for a newer version at start, at most once a day, once an extension was imported or
   *  downloaded. It checks and offers; it never downloads. Default false: only the user's click checks. */
  readonly checkWebStoreAtStart?: boolean;
}
```

What the user sees, in the settings panel under "Browser extensions" (`ExtensionsSection`, components of 0035 and 0036 only):

- Before any import: an EmptyState "No browser extensions" with "Agide can run the Bitwarden extension in the services you choose, from your Chrome or from the Chrome Web Store." and two secondary Buttons, "Find in Chrome" and "Download from the Chrome Web Store…".
- After "Find in Chrome": a Table of candidates (Chrome profile name, version, the date Chrome wrote it), the newest first, each with "Import…".
- "Download from the Chrome Web Store…" opens a Dialog (480 px) before any request: "Agide asks Google's Chrome Web Store for the newest Bitwarden and downloads it. Google sees the extension's id, your network address and the time, as when Chrome updates an extension." Buttons Cancel and Download (primary). While it runs, a progress line with the size so far and Cancel; at the end the import Dialog below with "from the Chrome Web Store", or a danger Notice with the refusal.
- The import Dialog (480 px): name and version, "from Chrome profile <name>" or "from the Chrome Web Store", the verification result as a Chip ("Signed by the Chrome Web Store", "Files match Chrome's record", or a danger Notice with the refusal), the size, and what the extension can do in words: "Reads and changes every page of the services where you turn it on", "Talks to these servers: …", "Cannot start programs on your Mac (native messaging is off)", "No unlock with Touch ID". Buttons Cancel and Import (primary). For an update, each added permission is a Checkbox that must be ticked before Import is enabled.
- An imported extension: a Card with the name, version, verification Chip, the import date, the help line on Bitwarden's autofill suggestions setting (section 4.13), a warning Chip "<n> days old" when stale, "Check Chrome for updates", "Check the Web Store for updates", a Switch "Check the Chrome Web Store at start" (off by default; Hint "Once a day at most. Agide only offers the update; you decide."), "Update available" with "Import…" or "Download…" when a newer version is found; per service a Switch (Web, GitHub, Jira, Notion, Slack, Discord), all off by default, with the help line "Off: the extension does not run in that service's pages"; after a switch changes, a Notice "Open tabs of <service> get the change when they reload" with "Reload them"; "Allowed servers" as a list of host patterns with remove buttons and a Field to add one; "Blocked requests" as a Table (host, service, count, last time) with "Allow" per row; "Roll back to <previous version>" when a previous version exists; "Remove…" (danger quiet) with a Dialog that offers "Also clear its data in every service (signs you out of the extension)".

#### 4.5 Where the code comes from and how it stays current (decision 1)

The slice gets the code in either of these ways, each on the user's command and each ending in the same approval: an import from the user's own Chrome profiles, and a download from the Chrome Web Store (the user's answer E1). Each version in the store records its source.

| Option | Decision | Reasons |
|---|---|---|
| Import from a Chrome profile: the newest version across the profiles of Google Chrome, copied into Agide's store after a check and the user's approval | the slice | no network request by Agide; Chrome installed the copy from the Web Store and keeps `verified_contents.json` with the Web Store's signed file hashes beside it, which the import checks (P84); the copy carries the manifest `key`, so the id and the extension's storage stay the same across versions; Chrome updates the copy whenever a profile runs; the user already uses Bitwarden in Chrome |
| Load the extension from Chrome's folder in place | rejected | Chrome replaces and deletes version folders while Agide runs; no point at which the user approves the code that Agide loads |
| Download the packed extension from the Chrome Web Store's update endpoint (CRX3) | the slice (the user's answer E1, against the recommendation to wait) | works without Chrome and when the Chrome profiles fall behind; the CRX3 header carries the developer's and the Web Store's signatures over the whole archive, and the developer key's hash is the id, so a download is verified against the catalog id before any file of it is read; it costs a request to a Google endpoint per check (the extension id, a Chromium version and the client's address), a header reader, and an extraction with path rules |
| Download Bitwarden's release archive from its repository | rejected | an unsigned zip; its manifest has no Web Store `key`, so the id would follow the folder path unless Agide writes the key in, and every version would have a new id and a new vault login otherwise; built from source tags that need not equal the Web Store build; no per-file signature |
| Ship the extension inside the app or the repository | rejected | the size (0048 question 6) and the licences of Bitwarden's client code (GPL-3.0, with parts under Bitwarden's own licence; not read file by file in this run), whose obligations would reach the app's distribution; Agide loads the user's own copy and distributes nothing of it |

The import, step by step (`NodeExtensionInstaller`, w-ext-store):

1. Scan (only on "Find in Chrome", "Check Chrome for updates", or at start when `scanChromeAtStart` is on and an extension was imported): list `<Chrome data>/<profile folder>/Extensions/<catalog id>/<version>_<n>/` for every profile folder, where `<Chrome data>` is `Google/Chrome` in the user's Application Support folder. Nothing else of the Chrome profile is read, except the display names in Chrome's `Local State` (`profile.info_cache.<folder>.name` only, shown and never stored). A candidate is the newest version per profile; versions compare as dotted integers.
2. Import (the user's click): copy the version folder into a temporary directory under the store with the checked copy: regular files and directories only (a link, device or FIFO refuses the import), relative paths without `..`, at most 4,000 files and 300 MB, source maps left out, `_metadata` read for the check and not copied, and a file named exactly `manifest.fingerprint` at the top of the folder left out too (Chrome writes it into some version folders; neither the package nor `verified_contents.json` lists it), so it is neither kept nor counted as a file that the payload does not list; the same name in a subfolder or in another letter case is an ordinary file.
3. Check: `summarize` and `refusalsOf` on the copied manifest; the loaded id must equal the catalog id; `verified_contents.json` (Chrome's `_metadata`): the payload's `item_id` and `item_version` equal the id and the manifest's version, and every listed file except the files that Chrome rewrites at install and that its own content verification skips (in P84 these and no other files differed) has the listed tree hash (SHA-256 of 4096-byte blocks, then of groups of 128 hashes up to one root, P84); those files are `manifest.json`, a `_locales/*/messages.json` and an image that the manifest names in `icons` or `action.default_icon`, each only while no value of the manifest outside `icons`, `action.default_icon` and `web_accessible_resources` names it (two names are the same file under `%XX` escapes, `.` and `..`, doubled slashes, NFC and case folding), the catalog only while its bytes are a JSON object and the image only while its bytes begin with the PNG signature; a file that fails its condition is compared and refuses the import when it differs; a listed file that is missing is allowed only for source maps; a copied file that the payload does not list refuses the import. The `webstore` signature (RS256) over the payload is checked with the Web Store's public key, which the contract step takes from Chromium's source with a reference in a comment; when it holds, the verification is `webstore_signature`; when the payload has no webstore signature and the hashes hold it is `tree_hashes`, which the Dialog treats like `none` (a danger Notice and a second confirmation) because every Web Store install carries a signed entry, so a record without one belongs to a folder that did not come from the store or was changed; a webstore signature that does not verify refuses the import (`bad_signature`); a missing `verified_contents.json` gives `none`, which the Dialog shows as a danger Notice and which needs a second confirmation.
4. Record: a `pending` row with the version, the folder's tree hash (SHA-256 over the sorted lines `<path>\0<file root>\n` of every copied file), the manifest's SHA-256, the permission summary, the verification, the source and the size; the folder moves to its final name.
5. Approve (the user's click in the Dialog, carrying the tree hash it showed): the row becomes `approved`, the earlier approved row `previous`; the enabled services load the new version (the session unloads the old one with `removeExtension` and loads the new folder); the settings section shows the reload Notice for the services concerned.

The download, step by step (`NodeWebStoreDownloader`, w-ext-download, called by the installer of w-ext-store through the `WebStoreDownloader` port; the format facts below are from Chromium's source, `components/crx_file`, and were not probed in this run):

1. Check (only on Download in the Dialog of "Download from the Chrome Web Store…", on "Check the Web Store for updates", or at start when `checkWebStoreAtStart` is on, at most once a day): one GET of `updateCheckUrl(id, prodversion, current)` on `clients2.google.com/service/update2/crx` with `response=updatecheck`, `acceptformat=crx3`, `prodversion` the Chromium version of the running Electron (`process.versions.chrome`) and `x=id=<catalog id>&v=<approved version or 0.0.0>&uc`. The request is made by main with Node's `fetch`, outside every Electron session: no cookies, no `Authorization`, a fixed `User-Agent` that names no user, machine or profile, HTTPS only. `parseUpdateResponse` reads only the `app` element whose `appid` is the catalog id and its `updatecheck` attributes `status`, `version`, `codebase` and `hash_sha256`; anything else, a second `app`, or a body over 64 KB is `unexpected_answer`. The check compares versions as dotted integers: a `noupdate` status or the approved version itself answers "up to date" and downloads nothing; a version older than the approved one is refused as `downgrade` before any download.
2. Download (the user's click on Download in the Dialog or on "Download…" of an update offer; a check at start never downloads): one GET of `codebase`, whose host and every redirect's host must be in `WEB_STORE_HOSTS` (`clients2.google.com`, `clients2.googleusercontent.com`; another host stops the download, and the list changes only with an amendment of this record), at most 3 redirects, 300 MB and 180 s, not started while the profile's volume has less than 1 GB free, written with `O_CREAT`, `O_EXCL` and `O_NOFOLLOW` into `.incoming/<random>/` (section 4.3); the file's SHA-256 must equal `hash_sha256` when the answer gave it. Cancel stops the transfer and removes the directory.
3. Verify the package before reading any file of it (`crx3.ts`): the magic `Cr24`, format version 3, a header size of at most 64 KB, the header (`CrxFileHeader`: the RSA proofs, the ECDSA proofs and `signed_header_data`) read by a protobuf reader of its own that knows these fields only and refuses unknown wire types, lengths past the end and repeated `signed_header_data`. `signed_header_data` holds `crx_id`, which must equal the first 16 bytes of the SHA-256 of a proof's public key (the developer's key), and that id, written as 32 letters `a` to `p`, must equal the catalog id (`extensionIdOfKey`); the developer's proof must verify, and a proof whose public key's SHA-256 equals `WEB_STORE_PUBLISHER_KEY_SHA256` (the constant of `crx_verifier.cc`, taken by c-ext with a reference in a comment) must verify too. Each signature is checked with Node's `crypto.verify` over `"CRX3 SignedData\x00"`, the length of `signed_header_data` as a 32-bit little-endian number, `signed_header_data` and the archive bytes that follow the header. A missing or failing proof refuses the download: there is no `tree_hashes` or `none` path for a download, and no second confirmation.
4. Extract (`zipExtract.ts`, `ZIP_RULES`): from the central directory of the archive that the signatures covered, into a folder beside the CRX file. Entries: names in UTF-8, relative POSIX paths without `..`, a leading `/`, a backslash, a NUL or a control character; no two names equal after NFC and case folding (the volume may ignore case); the local header's name equal to the central directory's; regular files and directories only (an entry whose Unix mode is a link, device or FIFO refuses the download); methods stored and deflate only; no encryption flag; no zip64; at most 4,000 entries and 300 MB inflated in total, and an entry that inflates past its declared size stops at that size and refuses the download; each file is created with `O_CREAT`, `O_EXCL` and `O_NOFOLLOW`. Source maps are skipped as in the import; entries under `_metadata/` are not extracted. The CRX file is removed after the extraction.
5. The key: the manifest inside a Web Store package has no `key` (Chrome adds it at install). The downloader writes the developer's public key from the verified proof (base64 of its DER form) into `manifest.json` as `key`, the one change it makes to the package, so that Electron derives the catalog id and the extension keeps its storage across versions and sources.
6. Then the steps 3 to 5 of the import on the extracted folder: `summarize` and `refusalsOf` (the manifest's `version` must equal the answer's `version`), the record (`source_kind` `web_store`, `package_sha256`, `verification` `webstore_signature`, the download time in `source_written_at`), and the user's approval bound to the tree hash, with each added permission ticked. A download refused in this step keeps a `refused` row with the reason and no files: the row needs the tree hash, the manifest's hash and the permission summary, which exist only after the extraction, and its signatures held. A refusal in the steps 1 to 5 (at the check, a host, the size, the time, the hash, a signature, a zip rule, a cancel) answers the command with the `DownloadRefusal` reason, writes no row and leaves no file.

At each app start, before a service session loads an extension, the installer computes the tree hash of the approved folder again (P84: about 0.16 s for 95 MB; about 0.1 s without maps) and compares it with the row. A difference sets the row to `changed`, the extension is not loaded, and an inbox `alert` (origin `browser:extension`, dedupe key per id and tree hash) says "Bitwarden was changed on disk and was not loaded" with "Import again".

Updates: the scan of the Chrome and Ardia profiles (section 4.5a) finds a version newer than the approved one; the settings Card shows "Update available" and an inbox item of kind `update` (origin `browser:extension`, dedupe key per id and version, so a version found in both browsers gives one item) says "Bitwarden <version> is in your Chrome profile <name>. Import it?" or "Bitwarden <version> is in your Ardia profile <name>. Import it?" with "Open settings". The import and the approval of an update are the steps above; added permissions are ticked one by one. An update never replaces the approved version by itself, from either source.

#### 4.5a Sources and monitoring (answer W1)

- **Two scan sources.** The scan reads the folder names under `Extensions/<id>/` of each profile of Chrome (`~/Library/Application Support/Google/Chrome`) and of Ardia (`~/Library/Application Support/com.ardia.browser/Chromium`; Ardia's engine keeps `Default` and `Profile <id>` folders as Chrome does). The two share one scan with a list of roots; a root that does not exist is skipped. A row of the store records its source as `chrome_profile` or `ardia_profile`, each with the profile's name and the time the folder was written. The checked copy, the `verified_contents.json` check, the approval and the update rules do not depend on the source.
- **Monitoring.** The scan runs at start, when the settings section opens, on "Check Chrome and Ardia for updates", and every `scanIntervalMinutes` (60 by default, 0 turns the timer off) while the app runs. It reads folder names and the profile names of `Local State`, nothing else, and keeps no copy of what it finds beyond the offer. A newer version found by a scan posts or updates the `update` item of the extension; the item resolves when the version is imported or the approved version is the newest one found.
- **The user's data.** Agide reads only the extension folders of the catalog's ids and the names of profiles. It never reads cookies, history, logins or other profile data of either browser.
- **Tests.** The scans run over fixture folders that the tests build in a temporary directory; no test reads the user's own Chrome or Ardia folders. The roots come from the module's options, which hidden runs set through the test seam of the imports.

When the server refuses an old build: Agide does not see the server's answer (it never reads the popup, the worker or their consoles). The settings show the age of the copy from the date Chrome wrote its folder or the date of the download, a warning after `staleAfterDays` (90 by default; 2026.1.0, which the server refused, was about ten months old), and the help line "If Bitwarden asks you to update, import a newer version from Chrome or check the Chrome Web Store."

What never happens without the user: a download of any kind (each download is the user's click; a check for a newer version is the user's click or the start check the user switched on, and it only offers); an import, a load or a replacement of extension code; enabling an extension in a service; accepting an added permission; a rollback; any other request about extensions to any server. Agide never writes into Chrome's folders.

The terms of the Chrome Web Store, as read on 2026-12-04 (run `ext-answers`, with WebFetch):

| Document | What it says about a client that is not Chrome |
|---|---|
| Google Chrome Web Store Developer Agreement, last updated 2021-05-04 (`https://developer.chrome.com/docs/webstore/program-policies/terms`) | It binds the publisher, not the user. Section 1: developers publish "for distribution and use in connection with Google Chrome". Section 5.2: "You grant to the user a non-exclusive, worldwide, and perpetual license to perform, display, and use the Products" … "in connection with Google Chrome". Section 4.4.2: the developer agrees "not to access (or attempt to access) the Web Store by any means other than through the interface" provided by Google, "unless you have been specifically allowed to do so in a separate agreement with Google". No word about other browsers or clients of users |
| Chrome Web Store program policies (`https://developer.chrome.com/docs/webstore/program-policies/policies`, no date on the page) | nothing about other browsers or clients downloading or running items |
| Google Terms of Service, effective 2026-07-30 (`https://policies.google.com/terms`), which govern the use of the store | do not abuse the services, for example by "using automated means to access content from any of our services in violation of the machine-readable instructions on our web pages (for example, robots.txt files that disallow crawling, training, or other activities)". The `robots.txt` that `clients2.google.com` serves disallows no path under `/service/` |
| Chrome/ChromeOS/GooglebookOS Additional Terms of Service, last modified 2025-09-30 (`https://www.google.com/chrome/terms/`) | nothing about the Web Store or extensions |
| The Chrome Web Store Terms of Service for users, updated 2025-01-27 (`https://ssl.gstatic.com/chrome/webstore/intl/en/gallery_tos.html`, found through Google's index of Chrome terms at `https://transparency.google/intl/en_be/our-policies/product-terms/google-chrome`; the store's own address answers a consent page, which was not clicked through) | Section 1.1 binds the user to the Google Terms of Service and this document. Section 1.2 lets the user download Products for use in connection with Google Chrome. Section 3.3 makes the user agree not to access the Web Store by any means other than the interface that Google provides, unless a separate agreement with Google allows it, and in particular not through automated means, scripts and crawlers included, and to follow the `robots.txt` of the store site |

Reading (the user terms were read on 2026-12-04, after the answer E1 was given): the Developer Agreement, the program policies, the Google Terms of Service and the Chrome additional terms say nothing that forbids a client that is not Chrome. The Web Store Terms of Service for users do, on a literal reading: section 3.3 bars access to the Web Store by automated means and by any interface but Google's, and the downloader of Agide is a program that asks `clients2.google.com/service/update2/crx` for a package, even when each run starts with the user's click; section 1.2 ties the download and its use to Google Chrome, which Agide's embedded Chromium is not. The update service may count as an interface that Google provides for Chrome; nothing read says that it counts for another client. Ardia, the open-source browser the user runs on this Mac, installs from the Web Store with Chromium's own extension installer, presents itself as Chrome to the store pages and sends its background updates to the same update service (a read of its source checkout on 2026-12-05); it never mentions the terms. By the rule of this record the download is not built: the user decided against it on 2026-12-05 (answer W1), w-ext-download does not start, its code is taken out (amendment 10), and Agide reads only what Chrome and Ardia installed.

#### 4.6 The frame rule (decision 4)

P80 measured the navigation of a frame that a content script inserts with `chrome.runtime.getURL`: for a web-accessible resource with `use_dynamic_url`, `will-frame-navigate` with a UUID host that differs per session and app start, then `will-redirect` to the extension id, then the commit with the extension's origin; the main process cannot map the UUID to an extension. A page's own frame by the plain id for such a resource is blocked by Chromium. A resource without `use_dynamic_url` loads by its id.

```ts
export interface EnabledExtension {
  readonly id: ExtensionId;
  readonly webAccessible: PermissionSummary['webAccessible'];
}
export type FrameVerdict =
  | { readonly allow: true; readonly rule: 'dynamic_step' | 'extension_frame' }
  | { readonly allow: false; readonly rule: 'no_extension' | 'not_enabled' | 'not_web_accessible' | 'not_a_url' };

/** For a sub-frame navigation or redirect to a `chrome-extension:` URL in a tab of a session; `enabled` are the extensions loaded in that session. */
export function decideExtensionFrame(input: { readonly url: string; readonly step: 'navigate' | 'redirect'; readonly enabled: readonly EnabledExtension[] }): FrameVerdict;
```

| Host | Step | Path | Verdict |
|---|---|---|---|
| any | any | the session has no enabled extension | refused (`no_extension`) |
| a UUID (8-4-4-4-12 hex) | `navigate` | a dynamic web-accessible resource of some enabled extension | allowed (`dynamic_step`): Chromium resolves the UUID and redirects to the id |
| the id of an enabled extension | `redirect` | one of its dynamic web-accessible resources | allowed (`extension_frame`) |
| the id of an enabled extension | `navigate` | one of its web-accessible resources without `use_dynamic_url` | allowed (`extension_frame`) |
| the id of an enabled extension | `navigate` | a dynamic resource (a page's frame by the plain id) | refused (`not_web_accessible`; Chromium blocks it too) |
| the id of an extension that is not enabled in this session, or of none | any | | refused (`not_enabled`) |
| any other host or path | any | | refused |

The resource lists come from the approved manifest; a path matches a resource glob of the manifest (`*` within a segment). The rule runs in `attachGuards` for sub-frames (`GuardHooks.extensionFrame(url, redirect)`), before `checkUrl`; main frames are unchanged: a `chrome-extension:` main frame in a tab is refused, and extension pages open only in extension windows (section 4.10). A frame commits only after the id step, which binds it to one enabled extension.

The agent tools never click, type into or read an extension frame: these frames are cross-origin to the page, so `read_page` and `find` (main frame and same-origin frames, 0026) do not reach them, scripts of the page cannot read them, and the credential gate refuses screenshots, text, scripts and acting calls while one is shown (section 4.8).

#### 4.7 The extension network allowlist (decision 5)

| Mechanism | Decision | Reasons (P82) |
|---|---|---|
| The session's `onBeforeRequest` handler, with the documented loss of the extensions' `chrome.webRequest` listeners | the slice | it sees `initiatorOrigin` (`chrome-extension://<id>` for worker requests), the requesting frame and the web contents of every request, so it tells an extension's request from a page's; it is the handler that already carries the tab policy of the `srt` provider; Bitwarden's fill and save-login bar work with it installed (spike) |
| A per-session proxy in the main process that sees the host of each connection | rejected | it sees every host (plain requests by URL, TLS by `CONNECT`), but a TLS connection carries only `host`, `proxy-connection` and `user-agent` and a worker's plain request no `Origin` or `Sec-Fetch-*`, so it cannot tell the extension from a page and would restrict the pages of the partition too; the extension's listeners fire only when no handler is installed on the session at all, which would drop the tab policy |
| The host resolver rules | rejected | one rule set for the whole process: every partition and every profile's pages |

The decision, in `ExtensionHost.request` (w-ext-host), called by the handler of `ElectronViews.sessionFor` for every http, https, ws and wss request of a session with an enabled extension:

| Request | Extension | Decision |
|---|---|---|
| `initiatorOrigin` is `chrome-extension://<id>` and no tab entry (worker, offscreen document) | `<id>` | allowed when the host matches the extension's `allowHosts` |
| from a web contents whose URL is `chrome-extension://<id>/` (popup, extension window) | `<id>` | the same |
| from a frame of a tab whose origin is `chrome-extension://<id>` (overlay, notification bar) | `<id>` | the same, checked before the tab policy |
| loopback hosts | any | allowed (the session's tab policy applies to tabs as today) |
| anything else | none | not an extension request: the existing tab policy decides |

A blocked request is cancelled and recorded as a host in `browser_extension_blocked_hosts` (per extension, service and host, counted), and the settings offer "Allow" per row. The events `browser.extension_host_blocked` are coalesced to one per host and minute. Host patterns (`hostRules.ts`): `example.com` is that host; `*.example.com` its subdomains, not the host itself; lower case after the URL parser's IDN conversion; no port, path or scheme; no pattern for an IP range, a bare `*` or a public suffix alone (`*.com` is refused). The user configures the list in the settings; the default is the catalog's list (Bitwarden's US and EU clouds, the user's answer E2).

Known limits: a content script's own requests carry the page's origin and are the page's requests for this rule; the extensions' `chrome.webRequest` listeners stay silent (Bitwarden uses them for HTTP basic-authentication fills, which Agide does not support anyway, 0026 section 5; accepted by the user, E3); with several extensions in one session, a request is attributed by its `initiatorOrigin` or its frame.

#### 4.8 The credential gate (decision 6; the user's answer E4)

The probe note's section "Can the agent tools read a filled password?" listed the gaps; the masking fix of 0048 closed the escaped forms, shadow roots, readable frames, text areas, editable regions and `find`'s value matching. Open after it: a sensitive editable region inside another, cross-origin frames, closed shadow roots, values transformed by a script, the encodings and spellings that 0026 section 6 names as not found, a list of guesses in which the mask marks the right one (the same row), the name `pass`, `aria-label` and `placeholder` hints, the parts of a date field whose own value the tree does not give, the reveal-and-screenshot path, the scan's missing time limit, trees deeper than the walk limit; and with an extension, the overlay in screenshots and the agent's click on the overlay. The gate closes those that matter while a credential is on the page, and the slice adds `password`, `passwd` and `pwd` to `DEFAULT_SENSITIVE_NAMES` (as whole words of the name or id).

Facts, computed before every gated call and before each item of `browser_batch`:

```ts
export interface CredentialFacts {
  /** A sensitive field (the redaction rule) of the document, its open shadow roots or readable frames holds a non-empty value. */
  readonly sensitiveValue: boolean;
  /** Frames of the tab whose origin is `chrome-extension:` (from the main process's frame tree). */
  readonly extensionFrames: number;
}
export type GateVerdict =
  | { readonly verdict: 'pass' }
  | { readonly verdict: 'ask' }                 // the always-ask category "entering sensitive information": every call, no session grant
  | { readonly verdict: 'refuse'; readonly message: string };
export function gateFor(call: { readonly tool: BrowserToolName | 'surfaces_observe' | 'window_capture'; readonly action?: string; readonly kind?: 'summary' | 'text' | 'tree' | 'screenshot' }, facts: CredentialFacts): GateVerdict;
```

`sensitiveValue` comes from a script in an isolated world (`Page.createIsolatedWorld`), so the page cannot change the DOM functions it calls; `extensionFrames` from `webContents.mainFrame.framesInSubtree` in main (`TabRuntime.extensionFrames`), which the page cannot influence. The presence fact skips hidden inputs except those whose name is a password name, and is otherwise the redaction rule.

| Call | No credential, no frame | `sensitiveValue` | `extensionFrames` > 0 |
|---|---|---|---|
| `tabs_context_mcp`, `tabs_create_mcp`, `tabs_close_mcp`, `navigate`, `read_network_requests`, `surface_highlight`, `browser_open_in_chrome` | pass | pass | pass |
| `read_page`, `find`, `surfaces_observe` tree and summary | pass | pass (values blanked) | pass (extension frames are cross-origin and not read) |
| `get_page_text`, `javascript_tool`, `read_console_messages`, `computer` screenshot and zoom, `surfaces_observe` text and screenshot, the window capture | pass | refuse | refuse |
| `computer` click, type, key, drag, `form_input` | as today | ask | refuse |
| `computer` hover, scroll, scroll_to, wait | pass | pass | pass |

Messages: credential: "This tab holds a password or another sensitive value. Agents cannot read its text, run scripts or take screenshots until the form is sent or cleared; ask the user." Frame: "An extension's window is open in this tab, such as a password manager's menu or bar. Agents cannot read or act in this tab until the user closes it." The state ends by itself: the facts are computed per call, so a submitted form, a cleared field, a navigation or a closed frame lets the next call pass. A refused call is logged with the new outcome `refused_credential` and the kind it asked for, without content (`ObservationOutcome` in `core/browser/types.ts` gains the value; the column has no check, so no migration).

The window capture (`setCaptureOverlay` in `main/modules/browser.ts`) masks a tab whose facts refuse screenshots, with the label "not shared".

Mutation targets of the gate: the gate step dropped for `javascript_tool`; screenshots allowed while an extension frame is shown; `extensionFrames` counting the main frame only; `sensitiveValue` read in the page's main world; the gate skipped for items of `browser_batch`; clicks allowed while a frame is shown; the ask turned into a session grant; the capture overlay ignoring the facts; `read_console_messages` returning isolated-world messages; `DEFAULT_SENSITIVE_NAMES` without `password`.

#### 4.9 The library on a session, the sender binding, native messaging and the console (decision 8)

`ExtensionHost` (w-ext-host) creates one `ElectronChromeExtensions` instance per session that has at least one enabled extension (the constructor throws on a second instance for a session), at the first `prepare` of that service. Sessions without an enabled extension never get an instance, so they keep no preload and no library IPC. When the last extension of a session is switched off, the host removes the extension (`session.extensions.removeExtension`) and unregisters the library's preload ids (`crx-mv2-preload`, `crx-mv3-preload`, `session.unregisterPreloadScript`); the instance stays until the app quits, and the host registers the preload ids again when an extension of that session is switched on again (the constructor cannot run a second time). The host imports the library while the main bundle is evaluated, by a top-level await of a literal `import('electron-chrome-extensions')` in Electron only: its `crx` scheme registration runs only while the app is not yet ready, so a lazy import at the first `prepare` would leave the action icons blocked by the app window's CSP; Electron takes `registerSchemesAsPrivileged` once, so a scheme of Agide's own later must be registered in the same call.

Sender binding (P81). The host wraps the library's entry points before any extension loads:

| Entry point | Check |
|---|---|
| `ipcMain` handlers `crx-msg`, `crx-add-listener`, `crx-remove-listener` (removed and registered again as wrappers around the delegate's functions) | the sender frame's origin is `chrome-extension://<the id the call names>` and that extension is enabled in the sender's session |
| `ipcMain` handler `crx-msg-remote` (the same) | the sender is the main frame of an app window showing an app page (`isTrustedSource`), the handler name starts with `browserAction.`, and the partition names a service with an enabled extension; checked before the library resolves the partition, which creates the partition's folder (P81) |
| `serviceWorker.ipc` channels of extension workers (the library's routing delegate registers the same four functions on each worker whose scope is `chrome-extension:` at `running-status-changed`) | the host's own `running-status-changed` listener, which runs after the library's, replaces them with the same wrappers; a worker's `crx-msg-remote` is refused |
| `router.onExtensionMessage` (every call, workers included) | a worker's scope is `chrome-extension://<the named id>/`, a frame's origin the named id's; a call without an extension id passes only when it came through the checked `crx-msg-remote` wrapper, which marks the event; the handler names `runtime.connectNative`, `runtime.sendNativeMessage` and `runtime.disconnectNative` are refused whatever the manifest says |
| `browserAction.activate` from the app window | before the library runs it, the host selects the tab it names and scales `anchorRect` by the app window's zoom factor (as `nativeBounds` does for views) |

A refused call throws "the caller is not the extension it names" and is counted, not logged with its arguments. These entry points are internal to the library; `libraryContract.test.ts` fails when they are missing (section 4.14).

Stubs: the APIs that Bitwarden 2026.10.2 touches and neither Electron nor the library provides get inert stand-ins, as in the spike: the namespace `sidePanel` through a preload registered before the library's (its preload freezes the `chrome` object) and the member `tabs.captureVisibleTab` through one registered after it. Both act only in `chrome-extension:` frames and workers, return nothing, and print nothing (the spike's stubs printed a line per call for its log; the host's do not, by the console rule below). The stub list is a constant of the host with a test per entry.

Native messaging: `refusalsOf` refuses a manifest that requires `nativeMessaging`; Bitwarden lists it as optional, and `requestPermissions` always answers false, so it is never granted; the library registers the native handlers with the permission `nativeMessaging` and answers them only for a manifest whose required `permissions` list it; the router wrapper refuses them in any case. Biometric unlock is therefore unavailable.

The console rule: the host never subscribes to `console-message` of extension service workers, popups, extension windows or extension frames, and nothing of them reaches the app's log, the observation log or a tool; the library's `debug` output is switched off at start (`debug.disable()` right after the import, on the `debug` instance the app and the library share; it switches off every namespace of that instance in the main process, those of other packages that write through it included, so a `DEBUG` variable in the app's environment prints nothing through it; `disable()` deletes `DEBUG`, and the host sets it again for the processes the app starts later); the app does not start with Chromium's logging switches; `read_console_messages` leaves out messages of isolated worlds (P58 showed that content scripts run in an isolated world named after the extension). Reason: the library's preload prints every API call and result with `console.log` (spike, finding 4).

#### 4.10 The tab bridge (decision 2)

Agide's tabs are tree leaves with views that are created, parked, evicted and recreated. The bridge maps them to what the library expects of a browser:

| Library callback or call | Agide |
|---|---|
| `addTab(contents, window)` | at `ElectronViews.ensure`, after the view is created and before its first load: `hooks.tabCreated`, registered with the app's main window, also while the view is parked, so parking is invisible to the extension; without a main window (some tests) the parking window |
| `selectTab(contents)` (Agide to the library) | on the view's `focus` event and before the toolbar activates an action for that tab |
| `selectTab` (the library to Agide, when an extension activates a tab) | the leaf is revealed in the tree without taking keyboard focus, as agent calls do (0026 section 1) |
| `removeTab(contents)` (Agide to the library) | at `ElectronViews.destroy` (removal of the leaf or eviction), before the contents close; the library also removes a tab whose contents are destroyed |
| `removeTab` callback (the library to Agide, after `chrome.tabs.remove`) | the leaf is removed only when this extension created it in this run; for other tabs the call has no effect and the tab is registered again (the library forgot it before calling back); a callback during Agide's own removal does nothing |
| `createTab(details)` | an `http` or `https` URL that passes the address policy for the user and whose host is on the extension's `allowHosts` or page hosts: a leaf in the folder of the session's active tab, `createdBy: 'user'`, at most 6 per minute per extension; a URL of another service opens a tab of that service and the extension's call fails (the library needs a tab of its own session); `chrome-extension://<own id>/…` opens an extension window and returns its contents; anything else is refused |
| `createWindow(details)` | `chrome-extension://<own id>/…` only (Bitwarden's pop-out): a `BrowserWindow` with the session, `sandbox`, context isolation, the size clamped to 320 to 1,200 by 240 to 900, never shown in hidden runs, its contents registered with `addTab(contents, window)` as the spike did so that `tabs.getCurrent` answers inside it (it stays outside Agide's tree); others refused |
| `removeWindow(window)` | closes an extension window this host made; others refused |
| `requestPermissions` | false |

Extension windows and popups are not leaves: they have no tab number, are never attached by the debugger, are not listed by `tabs_context_mcp` or `surfaces_observe`, do not count toward the 8 live views, and are not in window captures: `ui_capture_window` takes the window whose page is the app's own page, wherever it stands in Electron's unordered list of windows, and fails when there is none; a capture of that window does not include child windows. A click on a notification, a second start and the app's file dialogs find the app window in the same way. Their web contents get the guards of an extension page: navigation only within `chrome-extension://<own id>/`, `window.open` denied (links go through `createTab`), webviews refused. The host adopts them with `BrowserViews.adopt(contents)` in its own `web-contents-created` listener (a window's contents in a session with an enabled extension that no tab owns), which runs before the backstop's deferred check, so the deny-all backstop of `main/index.ts` (`web-contents-created`, which refuses every navigation of a window it does not know) leaves them to these guards; `main/index.ts` is not edited. An evicted tab reappears with a new tab id when its leaf is shown again; per-tab state of the extension (a save-login bar not yet answered) is lost then.

#### 4.11 The toolbar and the popup (decision 3)

The app window's preload calls the library's `injectBrowserAction()`, bundled by electron-vite with `externalizeDeps: { exclude: ['electron-chrome-extensions'] }` (P83: the default build leaves a `require` that the sandbox refuses and the preload fails as a whole; with the exclusion the preload is 10.8 kB and works). The renderer uses the `window.browserAction` API (`getState`, `activate`, `addObserver`, `removeObserver`, `addEventListener('update')`), typed in `extensionActionsApi.ts`; the library's `<browser-action-list>` element is defined by the same call and not used, since its buttons have no accessible name of their own and no focus ring (P83).

Placement: `ExtensionActions` sits in the tab chrome between the observation control and "Open in Chrome", only in tabs whose service has a loaded extension. Each action is a button with the anatomy and states of 0035's `IconButton` (`md`, `radius.md`, Quiet variant, `:focus-visible` ring of `focus.ring`), showing the action's icon as an `<img>` from `crx://extension-icon/<id>/32/2?tabId=<contents id>&partition=persist:<service>` (16 px drawn), `aria-label` of the action's title (plain text, at most 80 characters) and, when the extension sets a badge, ", <badge text>"; a `Tooltip` with the title; `aria-haspopup="dialog"` and `aria-expanded` while its popup is open; the badge text in a `Badge` with the component's own colours (the extension's badge colour is not used). The tab's contents id comes from `browser_tab_state` (`TabInfo.contentsId`). The icon needs no CSP change: the library registers `crx` as a privileged scheme with `bypassCSP` when it is imported, and only the app window's session answers it (`handleCRXProtocol`). No colour literals; the check of `pnpm check:colours` covers the new files.

The popup is the library's `PopupView`: a frameless `BrowserWindow` whose parent is the main window (P83), anchored at the button's rectangle, sized to the popup page, closed when another window of the app takes focus (a click in the page or the chrome) and kept while focus is outside the app. The host adds: Escape in the popup closes it (`before-input-event`); on close the event `browser.extension_popup_closed` lets the renderer return focus to the button; in hidden runs the popup is never shown; the popup's contents get the extension page guards of section 4.10. The popup is a native window above the views, so the chrome does not suspend views for it. Whether VoiceOver follows the focus into the popup window when it opens is not measured; the acceptance checklist has the item.

#### 4.12 Shortcuts: an optional later part

Not in the slice. Design: the key handler is a `before-input-event` listener on each tab of a session with an enabled extension and on the app window while a browser pane is active; the table maps each manifest command's `suggested_key.mac` (or `default`) to an accelerator; the app's own accelerators win, and a clash test checks the table against the app's key map. `_execute_action` runs the same path as a click on the toolbar button. Other commands need `commands.onCommand(name, tab)` delivered to the extension, which the library has no public call for. Options: (a) a pull request upstream that adds a public `dispatchCommand(name, tab)` (preferred, small, MIT); (b) until it is released, the internal `ctx.router.broadcastEvent('commands.onCommand', name, tabDetails)` behind a feature check that switches shortcuts off when the call is missing; (c) a local patch of the package (rejected: a patched dependency whose licence must be read again at each upgrade drifts from its releases). `commands.getAll` answers the manifest's commands. The extension's context menu items (`chrome.contextMenus`) join this part, since the page's context menu is empty today. About 1 to 1.5 days.

#### 4.13 The inline menu (decision 9)

Bitwarden's inline menu is made of container frames (`overlay/menu.html`) that its content script inserts next to a focused field, one holding the button page (`overlay/menu-button.html`) and one the list page (`overlay/menu-list.html`) as an inner frame; all three pages are dynamic web-accessible resources, so the frame rule of section 4.6 allows them, and the credential gate treats them as extension frames. The menu run's log shows each of the three passing the guard first with a dynamic host and then with the id, the sequence of P80.

| Outcome | What the slice does |
|---|---|
| The menu appears with the autofill suggestions setting on, and picking a login fills the form (the spike's menu run) | nothing more: the frame rule, the gate and the e2e of the frame rule cover it; the setting is Bitwarden's own and off by default, Agide never writes the extension's settings, and the help line of the settings Card says: "For suggestions in login fields, turn on Bitwarden's autofill suggestions: Bitwarden, Settings, Autofill." |
| The user's acceptance run in the slice's own code shows no icon in the field | the content script does not insert the frames: a probe step (about 0.5 day) runs the slice with the setting on and logs the library calls of the worker by name (`webNavigation.getAllFrames`, `scripting.executeScript` with frame ids, `tabs.sendMessage` with a frame id) to find the call that fails; a fix in the host or a stub follows (0.5 to 1.5 days) |
| The acceptance run shows an icon without a menu | the list frame fails: the guard log shows whether a frame was refused, and the same probe step follows |

The spike's menu run decided the first row for the library and Bitwarden 2026.10.2; the acceptance run confirms it in the slice's own code, and the estimate keeps the adder for the other rows as a risk.

#### 4.14 The library's updates and the notice (decision 10; the wrapper of section 4.9 and this upgrade rule accepted by the user, E5)

- `package.json`: `"electron-chrome-extensions": "4.10.0"`, exact; the lockfile; `pnpm install --frozen-lockfile` passes the supply-chain check of the repository (releases at least two weeks old; 4.10.0 was published on 2026-10-25).
- `main/browser/extensions/libraryContract.test.ts` (contract step) fails when the installed version is below 4.10.0, when the package's `license` is not `MIT`, when the SHA-256 of `LICENSE.md` differs from the value recorded in the test, or when an internal entry point of section 4.9 is missing (`ctx.router.onExtensionMessage`, the delegate's `onRouterMessage`, `onRemoteMessage`, `onAddListener`, `onRemoveListener`, the channel names, `PopupView` through `browser-action-popup-created`).
- `debug` is a direct dependency of the app at the version the library resolves (4.4.3, exact), so the app's `import('debug')` and the library's own import load one file and share one instance; `library.test.ts` checks that the real paths are equal and that the installed version is the pinned one. `@types/debug` is a development dependency for its types only. An upgrade of the library updates both pins together.
- `libraryContract.test.ts` also checks the internals the host's wrappers use since w-ext-host: `ctx.router.sendEvent` and that broadcasts and `cookies.onChanged` go through it, `ctx.store.getTabById` and `getActiveTabOfCurrentWindow`, the static `handleCRXProtocol` and the exported `setSessionPartitionResolver`.
- An upgrade is a step of its own: read `LICENSE.md`, `README.md` and `CHANGELOG.md` again (releases before 4.10.0 declared a GPL or paid licence, and the changelog shows that the author considered stricter terms), record the new licence hash, run the binding tests and the extension e2e, update `NOTICE`. A version whose licence is not MIT is not taken.
- `NOTICE` (at the repository root) gains: "electron-chrome-extensions (the repository named in its `package.json`): Chrome extension support for the embedded browser, under the MIT License", the copyright line of its `LICENSE.md` as written there and the MIT permission notice; the copyright lines of `debug` 4.4.3 (`LICENSE`) and `ms` 2.1.3 (`license.md`), both MIT, with the same notice. The e-mail address in `debug`'s copyright line is left out, by the repository's rule on e-mail addresses.

#### 4.15 Commands, events and parity

Every command is UI-only (`ui: false`, `mcp: false`) with the `mcpExempt` reason "an agent must not install, enable or configure code that reads every page of a service". No new tool is listed to agents; the existing browser tools gain the gate.

| Command | Input | Result |
|---|---|---|
| `browser_extensions_state` | `{}` | `{ extensions: ExtensionStatus[] }` |
| `browser_extensions_scan` | `{}` | `{ candidates: ImportCandidate[] }` |
| `browser_extension_import` | `{ extensionId, profileFolder, version }` | `{ version: ExtensionVersion }` with state `pending` or `refused` |
| `browser_extension_web_store_check` | `{ extensionId }` | not built (answer W1); as designed: `{ latest: string \| null, approved: string \| null, newer: boolean }`; the update check of section 4.5 step 1, nothing downloaded; `refused` with `downgrade` when the store offers an older version than the approved one |
| `browser_extension_download` | `{ extensionId, version }` (the version that the check returned) | not built (answer W1); as designed: `{ version: ExtensionVersion }` with state `pending`, or `refused` when the manifest rules of step 6 refuse it; the error `refused` with the `DownloadRefusal` reason for a refusal in steps 2 to 5 (no row); `conflict` when the store's version changed since that check |
| `browser_extension_download_cancel` | `{ extensionId }` | not built (answer W1); as designed: `{ cancelled: boolean }`; the directory under `.incoming` is removed |
| `browser_extension_approve` | `{ extensionId, version, treeHash, acceptedPermissions: string[] }` | `{ version: ExtensionVersion }`; `conflict` when the tree hash differs from the pending row, `invalid_input` when an added permission is not in `acceptedPermissions` |
| `browser_extension_discard` | `{ extensionId, version, treeHash }` | `{ discarded: true }` |
| `browser_extension_rollback` | `{ extensionId }` | `{ version: ExtensionVersion }` (the previous version becomes approved) |
| `browser_extension_set_services` | `{ extensionId, services: ServiceId[] }` | `{ services }` |
| `browser_extension_set_hosts` | `{ extensionId, allowHosts: string[] }` | `{ allowHosts }`; `invalid_input` names the refused pattern |
| `browser_extension_remove` | `{ extensionId, clearData: boolean }` | `{ removed: true }` |
| `browser_extension_reload_tabs` | `{ service }` | `{ reloaded: number }` |

`browser_tab_state` gains `contentsId` (the tab's id for the library) and `extensions: { id, title }[]` for the tab's service.

Events (on the app bus and across IPC): `browser.extensions_changed { extensionId }`, `browser.extension_host_blocked { extensionId, service, host }`, `browser.extension_popup_closed { service, extensionId }`, `browser.extension_download_progress { extensionId, bytes, total? }` (at most four a second; not built, answer W1). Inbox items: origin `browser:extension`, kinds `update` and `alert` (section 4.5).

#### 4.16 Types of the main side

```ts
// main/browser/extensions/hooks.ts (contract)
export interface ExtensionRequestFacts {
  readonly url: string;
  readonly initiatorOrigin?: string;
  /** Origin of the requesting frame, when the request has one. */
  readonly frameOrigin?: string;
  /** URL of the requesting web contents' main frame, when the request has web contents. */
  readonly contentsUrl?: string;
  /** The request belongs to a recorded tab. */
  readonly fromTab: boolean;
}
export interface ExtensionSessionHooks {
  /** Before the first view of the service loads; resolves when the session's enabled extensions are loaded. */
  prepare(service: ServiceId, session: Session): Promise<void>;
  tabCreated(service: ServiceId, leafId: string, contents: WebContents): void;
  tabFocused(contents: WebContents): void;
  tabDestroyed(contents: WebContents): void;
  /** A sub-frame navigation (`redirect` false) or redirect to a `chrome-extension:` URL in a tab of the service. */
  extensionFrame(service: ServiceId, url: string, redirect: boolean): boolean;
  /** `not_extension` hands the request to the tab policy. */
  request(service: ServiceId, facts: ExtensionRequestFacts): 'allow' | 'block' | 'not_extension';
  /** Frames of the contents whose origin is `chrome-extension:`. */
  extensionFrames(contents: WebContents): number;
}
/** The hooks of a run without extensions: no frame allowed, every request to the tab policy. */
export const NO_EXTENSIONS: ExtensionSessionHooks;
```

`BrowserViews.setExtensionHooks(hooks)`; `BrowserViews.adopt(contents)` adds a web contents that the host made or the library opened to the set that `owns` answers for; `ElectronViews` calls `prepare` in `sessionFor` and defers the first `loadURL` or history restore of a view until it resolves; `TabInfo.contentsId`; `TabRuntime.extensionFrames(leafId)` (0 for runs without Electron). `ExtensionStore`, `ExtensionInstaller` and `WebStoreDownloader` are in `core/browser/extensions/types.ts` with the operations of sections 4.3 and 4.5; the module's service is `{ store, installer, host, status(): ExtensionStatus[] }`.

```ts
// core/browser/extensions/types.ts (contract): the port between the installer (w-ext-store) and the download (w-ext-download)
export interface WebStoreUpdate {
  readonly version: string;          // dotted integers, from the answer's `updatecheck`
  readonly codebase: string;         // https URL on a host of WEB_STORE_HOSTS
  readonly sha256?: string;          // `hash_sha256` of the answer, when given
}
export type DownloadRefusal =
  | 'unexpected_answer' | 'downgrade' | 'host_not_allowed' | 'too_large' | 'timeout' | 'hash_mismatch'
  | 'not_crx3' | 'bad_header' | 'id_mismatch' | 'developer_signature' | 'webstore_signature' | 'zip_rule' | 'cancelled';
export interface WebStoreDownloader {
  /** Step 1: one request; nothing is written to disk. `null` when the store has no update for the id. */
  check(id: ExtensionId, approved: string | null, signal: AbortSignal): Promise<WebStoreUpdate | null>;
  /** Steps 2 to 5 into `stagingDir` (created by the installer under `.incoming`, removed by it on any failure).
   *  Resolves with the extracted folder and the package's SHA-256, or throws `ExtensionError('refused', reason)`. */
  download(id: ExtensionId, update: WebStoreUpdate, stagingDir: string,
           onProgress: (bytes: number, total?: number) => void, signal: AbortSignal): Promise<{ readonly folder: string; readonly packageSha256: string }>;
}
```

The verifier and the client take the publisher key hash, the host list and the scheme rule as parameters (`webStore.ts` holds the real values: HTTPS and `WEB_STORE_HOSTS`), so tests build packages signed by keys generated at test time and serve them from a loopback HTTP server. Only tests and the hidden-run seam of w-ext-host pass other values; the module wiring of a normal run passes the real ones.

#### 4.17 Order of module initialization

`extensions (tree, profile, inbox, browser)` comes right after `browser`: it reads the browser module's service (the tab catalog and `openTab` for `createTab`), posts inbox items, and sets its hooks on `ctx.browserViews` before the renderer places the first view (views are created on placement or on a tool call, after initialization). Dispose runs in reverse: extension windows and popups close, the hooks return to `NO_EXTENSIONS`, then the browser module disposes.

### 5. Builder tasks

| Step | Slice | Owns | Must not edit |
|---|---|---|---|
| c-ext (contracts) | the types, schemas, catalog, pure rules with their tests (`manifestRules`, `frameRule`, `hostRules`, `credentialGate`, `treeHash`, the pure parts of `webStore`: the URLs, `parseUpdateResponse`, `extensionIdOfKey`, `ZIP_RULES`), the publisher key hash from Chromium's source with its reference, settings, migration, in-memory store, installer and Web Store downloader with their contract suites, the reading of the Web Store's user terms (section 4.5), commands with handlers that answer "not built yet"; the hook interfaces and their complete plumbing in `ElectronViews.ts`, `views.ts` and `guards.ts` with `NO_EXTENSIONS`; `TabInfo.contentsId` and `TabRuntime.extensionFrames`; `Services.extensions` and the module order; the module stub; the preload line and the electron-vite exclusion; the dependency, the lockfile and `NOTICE`; `libraryContract.test.ts`; the renderer stubs and their one call each in `BrowserPane.tsx` and `SettingsPanel.tsx`; `EXTENSION_ICONS`; the fixture extension; the `extensions` entry of `scripts/visual-check.mjs` with a stub phase file; `docs/parity.md`; the amendments of section 3 | `core/browser/extensions/{types,schemas,catalog,manifestRules,frameRule,hostRules,credentialGate,treeHash,webStore,settings,commands,extensionsMigrations,InMemoryExtensionStore,extensionStoreContract,InMemoryExtensionInstaller,extensionInstallerContract,InMemoryWebStoreDownloader,webStoreDownloaderContract,index}.ts` and their tests; `core/browser/{runtime,types}.ts`; `core/profile/{types,schemas}.ts`; `core/events/index.ts`; `main/browser/{views,ElectronViews,guards}.ts` with their tests; `main/browser/extensions/{hooks,libraryContract.test}.ts`; `main/context.ts`, `main/modules.ts`, `main/modules/extensions.ts` (stub), `main/modules/extensionsModuleGraph.test.ts`; `preload/index.ts`; `renderer/panes/browser/{ExtensionActions.tsx,extensionActionsApi.ts}` (stubs), `renderer/panes/settings/ExtensionsSection.tsx` (stub), `renderer/panes/BrowserPane.tsx`, `renderer/dialogs/SettingsPanel.tsx`, `renderer/ui/icons.ts`; `e2e/fixtures/extensions/**`; `scripts/visual-check.mjs`, `scripts/lib/visual/phaseExtensions.mjs` (stub); `package.json`, lockfile, `electron.vite.config.ts`, `NOTICE`, `docs/parity.md`; the earlier records of section 3 | other modules |
| w-ext-store | the SQLite store, the Chrome profile scan, the checked copy, the `verified_contents.json` check with the Web Store key, the installer (import, download through the `WebStoreDownloader` port with its staging directory and the clean-up of `.incoming`, approve, discard, rollback, remove, the check at start, the Web Store check at start under its setting), the command handlers | `core/browser/extensions/store/**`, `install/**`, `createExtensionHandlers.ts` and their tests | the contract files, `main/**`, `renderer/**` |
| w-ext-host | `ExtensionHost`: the library per session, the sender binding, the native messaging refusal, the console rule and `debug`, the tab bridge, extension windows and the popup additions, the request decision with the blocked-host record, the frame decision through `frameRule`; the module wiring (store, installer with the Node downloader of w-ext-download and the real `WEB_STORE_HOSTS`, host, handlers, settings changes, reloads, inbox items, the test seam `__agideExtensions` for importing a directory in hidden runs and for pointing the downloader at a loopback server with a stand-in publisher key hash); the call of `pruneBlocked` with the 30-day cutoff of section 4.3 in the module init of `main/modules/extensions.ts`; the binding integration test; `e2e/extensions.spec.ts` | `main/browser/extensions/**` except the contract files; `main/modules/extensions.ts`, `main/modules/extensions.test.ts`; `e2e/extensions.spec.ts`, `e2e/extensionsBinding.spec.ts` | the contract files, `core/**`, `renderer/**`, `main/modules/browser.ts` |
| w-ext-download | the download of section 4.5 steps 1 to 5: the update request and its answer, the redirect, size, time and hash rules, the CRX3 header reader and both signature checks, the zip extraction with `ZIP_RULES`, the key written into the manifest, progress and cancel; it passes `describeWebStoreDownloaderContract` with packages built at test time (keys generated in the test, a stand-in publisher key passed as the parameter) and served from a loopback HTTP server through the client's host list parameter | `core/browser/extensions/download/**` and their tests | the contract files, `install/**`, `store/**`, `main/**`, `renderer/**` |
| w-ext-gate | the credential gate in `BrowserTools` (with `browser_batch` and `surfaces_observe`), the facts in `PageSession` (isolated world), the console filter, `password`, `passwd`, `pwd` in `DEFAULT_SENSITIVE_NAMES`, the capture mask; `e2e/credentialGate.spec.ts` | `core/browser/{BrowserTools,PageSession,redaction,secretValues}.ts` and their tests; `main/modules/browser.ts`, `main/modules/browser.test.ts`; `e2e/credentialGate.spec.ts` | the contract files, `core/browser/extensions/**`, `main/browser/**`, `renderer/**` |
| w-ext-ui | the extension buttons with `useExtensionActions`, focus return, the settings section with the import, download (with its progress and Cancel) and remove Dialogs, the Web Store check and its start Switch, the allowlist editor and the blocked-host table; the e2e of the UI against a fake backend; the `extensions` visual phase | `renderer/panes/browser/{ExtensionActions.tsx,extensionActionsApi.ts}` and new files in `renderer/panes/browser/extensions/`, `renderer/panes/settings/ExtensionsSection.tsx` and new files in `renderer/panes/settings/extensions/`; `e2e/extensionsUi.spec.ts`, `e2e/extensionsBackend.ts`; `scripts/lib/visual/phaseExtensions.mjs` | `core/**`, `main/**`, the contract files |
| i-ext (integration) | the mutation entries of the builders, the coverage lines, the module graph test against the real modules, `app/README.md`, the real-Claude script and its `package.json` entry, the real Web Store script (`scripts/e2e-real-webstore.mjs`, outside `pnpm test`: one check and one download of Bitwarden into a temporary directory, the verification of both signatures with the real publisher key hash, the hosts seen, then the directory removed; no model call), the checklist of the user's acceptance run, section 12 of this record (the differences the builders report) | `scripts/mutation-checks.mjs`, `vitest.config.ts`, `package.json` (script entries), `scripts/e2e-real-extensions.mjs`, `scripts/e2e-real-webstore.mjs`, `docs/extension-acceptance.md`, `app/README.md`; `main/modules/extensionsModuleGraph.test.ts` after c-ext (as 0047's i-editor took `editorModuleGraph.test.ts`) | builder files except for a fix the review asks for |
| u-ext (the user) | the visible run with the user's Bitwarden account by the checklist: import from Chrome, download from the Chrome Web Store (the same version, then the approval), enable in `web`, sign-in in the popup, fill, the save-login bar, the inline menu with the setting on, lock and unlock, the popup's position and focus, Escape, a tab eviction, the gate's refusal through a real agent | | |

Order, after the editor work of 0047 section 6:

1. The fix round of the editor builders, 0047's i-editor, and any step that edits `package.json`, the lockfile, `NOTICE`, `electron.vite.config.ts`, `main/context.ts`, `main/modules.ts`, `core/events/index.ts`, `core/profile/{types,schemas}.ts`, `renderer/panes/BrowserPane.tsx` or `docs/parity.md`.
2. c-ext, reviewed by another agent.
3. w-ext-store, w-ext-download, w-ext-host, w-ext-gate and w-ext-ui in parallel against the contract suites, the in-memory services (the in-memory downloader among them) and `NO_EXTENSIONS`. If c-ext finds that the Web Store's user terms forbid a client that is not Chrome, w-ext-download does not start, the download commands keep answering `not_built`, and the question goes to the user (section 4.5).
4. i-ext after them.
5. u-ext, then the record of results.

Each step's work is reviewed by an agent that did not write it (0003); a finding goes back to the owner of the file. The real-Claude script runs last before the user's run, and the real Web Store script once before it.

The download is a builder step of its own, not a part of w-ext-store: its files (`download/**`) share none with the import's, its parsing of a package from the network gets a review of its own, and it runs in parallel with the other builders. The installer owns what both sources share (the staging directory, the checks of the import's steps 3 to 5, the record and the approval), so a download and an import end in the same rows and the same Dialog.

Cases of an e2e file that need another builder's part of step 3 (the toolbar buttons of w-ext-ui in `e2e/extensions.spec.ts`; the library on the session, the import and the extension's fill and frame in `e2e/credentialGate.spec.ts`) are written by the file's owner and run green only once the parts are in: each builder's own run covers its part (w-ext-host calls `window.browserAction.activate` from the app window without the buttons; w-ext-gate fills the fixture page's password by a page script and checks the frame refusal against a fake `TabRuntime` in its unit tests), and i-ext runs the whole files after step 3.

Shared files: `scripts/mutation-checks.mjs`, `vitest.config.ts` and the script entries of `package.json` are i-ext's; a builder gives its mutation entries (prefixes `w-ext-store `, `w-ext-download `, `w-ext-host `, `w-ext-gate `, `w-ext-ui `) and coverage lines as a block in its measurement note and checks them from a copy of the script in its own temporary directory. The barrel `core/browser/extensions/index.ts` is a contract file; builders import their files by path.

Seam table (who fills which seam; no file is edited by two builders of one step):

| Seam | File | Fills it |
|---|---|---|
| The SQLite store, applying `extensionsMigrations` itself; it passes `describeExtensionStoreContract` in a test file of its own | new `core/browser/extensions/store/SqliteExtensionStore.ts` | w-ext-store |
| The installer over the file system; it passes `describeExtensionInstallerContract` on a temporary Chrome data folder built from the fixture extension with a `verified_contents.json` signed at test time by a generated key, which the verifier takes as a parameter | new `core/browser/extensions/install/**` | w-ext-store |
| The download: `NodeWebStoreDownloader` behind the `WebStoreDownloader` port; the installer receives it in its deps and owns the staging directory | new `core/browser/extensions/download/**`; the deps in `main/modules/extensions.ts` | w-ext-download (downloader), w-ext-store (its use), w-ext-host (the wiring) |
| The handlers of the commands, registered with `registerExtensionCommands(ctx.commands, handlers)` | new `core/browser/extensions/createExtensionHandlers.ts`; the call in `main/modules/extensions.ts` | w-ext-store (factory), w-ext-host (call) |
| `ExtensionHost` implementing `ExtensionSessionHooks`, set with `views.setExtensionHooks` | `main/browser/extensions/**`, `main/modules/extensions.ts` | w-ext-host |
| The frame decision: `extensionFrame` calls `decideExtensionFrame` with the session's enabled extensions | `main/browser/extensions/**` (the rule is the contract's `frameRule.ts`; `guards.ts` already calls the hook) | w-ext-host |
| The request decision: `request` with `hostAllowed` and the blocked-host record | `main/browser/extensions/**` (`ElectronViews.sessionFor` already calls the hook) | w-ext-host |
| The settings changes (services switched, hosts changed) load and unload extensions; the host posts no reload notice, the settings section shows it once the command has answered | `main/modules/extensions.ts` | w-ext-host |
| The update and alert items in the inbox | `main/modules/extensions.ts` | w-ext-host |
| The test seam `__agideExtensions.importDirectory(path)` in hidden runs; `main/index.ts` is not edited | `main/modules/extensions.ts` | w-ext-host |
| The gate step and the facts; `TabRuntime.extensionFrames` is complete in `ElectronViews` | `core/browser/BrowserTools.ts`, `core/browser/PageSession.ts` | w-ext-gate |
| The capture mask | `main/modules/browser.ts` | w-ext-gate |
| `contentsId` and `extensions` in `browser_tab_state` | `main/modules/browser.ts` | w-ext-gate (the field is in the contract's `TabInfo`) |
| The toolbar buttons over `window.browserAction`, focus return on `browser.extension_popup_closed` | `renderer/panes/browser/**` (the stub files and new files) | w-ext-ui |
| The settings section and its Dialogs | `renderer/panes/settings/ExtensionsSection.tsx`, new files in `renderer/panes/settings/extensions/` | w-ext-ui |
| `BrowserPane.tsx`, `SettingsPanel.tsx`, `preload/index.ts`, `ElectronViews.ts`, `guards.ts`, `views.ts` call the stubs and hooks already | | c-ext; nobody edits them again |
| The mutation entries, coverage lines, script entries, the real-Claude script, the real Web Store script, the acceptance checklist | `scripts/mutation-checks.mjs`, `vitest.config.ts`, `package.json`, `scripts/e2e-real-extensions.mjs`, `scripts/e2e-real-webstore.mjs`, `docs/extension-acceptance.md` | i-ext |

### 6. Test plan

- **Contract suites** (`pnpm test`): `describeExtensionStoreContract` (in memory now; SQLite by w-ext-store): one approved and one pending row per extension, the move of approved to previous at an approval, refused rows with their reason, the blocked-host count and its retention, the checks of the migration. `describeWebStoreDownloaderContract` (in memory now; Node by w-ext-download against a loopback server with packages built in the test): an answer for another id, two `app` elements, an oversized answer and a malformed `updatecheck` refused (`unexpected_answer`); an older version than the approved one refused (`downgrade`) with no request for the package; a redirect to a host outside the list, a fourth redirect, a body over the limit, a slow body, a hash that differs refused; a file without `Cr24`, another format version, an oversized header, a truncated proof, a repeated `signed_header_data` refused; a `crx_id` that is not the hash of the developer key, a developer key of another id, a bad developer signature, a missing or bad publisher proof, a publisher proof by a key whose hash is not the parameter refused; a signature over the archive with one byte changed after signing refused; entries with `..`, a leading `/`, a backslash, a link mode, a FIFO mode, two names that differ by case only, a local name that differs from the central one, an encrypted entry, zip64, an unknown method, more entries than the limit and an entry that inflates past its size refused; source maps and `_metadata/` not extracted; the key written into the manifest and the id Electron would derive from it equal to the catalog id; cancel; after every refusal the staging directory holds nothing that the installer keeps. `describeExtensionInstallerContract` (in memory now; Node by w-ext-store on a temporary Chrome data folder and the in-memory downloader): the newest version per profile and across profiles; an id outside the catalog refused; a link, a FIFO, a path with `..`, an oversized folder refused; source maps and a `manifest.fingerprint` at the top of the folder not copied, the same name in a subfolder or in another letter case refused as a file that the payload does not list; a manifest without `key` or with another id refused; `nativeMessaging` required refused, optional accepted; a `file:` host permission refused, a content script match for `file:` accepted and left out of the summary; a changed file, a file that the payload does not list, a payload of another version refused; the skipped files (`manifest.json`, message catalogs, rewritten images) not compared while their conditions hold, and a catalog or an icon with other bytes, a catalog that is missing and a file that a value of the manifest outside `icons`, `action.default_icon` and `web_accessible_resources` names compared and refused; the signature good (`webstore_signature`), present and failing (refused, `bad_signature`), without a signature entry (`tree_hashes`) and with no `verified_contents.json` (`none`); approval bound to the tree hash; added permissions; rollback; a copy changed after approval found at start (`changed`); a download recorded with `web_store`, its package hash and `webstore_signature`, approved like an import, and an import and a download of one version giving one approved row; a download refused by the manifest rules leaving a `refused` row, one refused by a signature leaving no row, and `.incoming` empty after both; leftovers in `.incoming` removed at start; no Web Store check at start while `checkWebStoreAtStart` is off, and at most one a day while it is on; an update offer from either source deduplicated per version.
- **Pure units**: `decideExtensionFrame` over the table of section 4.6 with the step sequences of P80 (the UUID step then the id redirect, a page's frame by id for a dynamic resource, a static resource, a disabled extension, two extensions in one session); `hostAllowed` and `parseHostPattern` (exact, subdomain, the host itself against `*.`, case, IDN, ports, `*.com` and IP ranges refused); `summarize` and `refusalsOf` over manifests; `gateFor` over every row of the table of section 4.8, each tool and action; `fileTreeHash` against a value computed in the test from Node's crypto for an empty file, one block, a block plus one byte and more than 128 blocks; `extensionIdOfKey` against an id computed in the test by the documented rule (the first 16 bytes of the key's SHA-256, each hex digit mapped to `a` to `p`) for generated keys, and against `nngceckbapebfimnlniiiahkandclblb` in the real Web Store script; `updateCheckUrl` and `parseUpdateResponse` over answers with `noupdate`, an error status, extra elements and escaped attributes.
- **Main units with fakes**: the sender binding with fake IPC events (an http frame naming the id refused, an extension frame passing, a worker with a matching and another scope, a remote call from the app frame and from another frame, a remote call for a partition without extensions refused before it is resolved, a call without an extension id that did not come through the remote wrapper refused, the worker channels replaced at `running-status-changed` and a worker's remote call refused, the native handlers refused, listener channels); the tab bridge over a fake library (registration with the main window when parked, removal at destroy, the removal callback for a leaf the extension did not create, `createTab` rules and the rate limit, `createWindow` for another extension refused); the request decision (worker initiator, popup contents, extension frame in a tab, page request handed on).
- **Library contract**: `libraryContract.test.ts` (version, licence, licence hash, internal entry points).
- **Electron integration, hidden** (`AGIDE_HIDDEN=1`): `e2e/extensionsBinding.spec.ts` runs the method of P81 against the real library with a test-only preload that the harness registers (never the app): the page's claims are refused, the extension's own page works, no partition folder is created by a page. The frame rule through the real guards with the fixture extension (the dynamic frame loads, a page's frame by id and a frame of a disabled extension do not).
- **e2e, hidden**: `e2e/extensions.spec.ts`: import the fixture extension through the test seam, approve, enable for `web`; the content script marks the fixture login page; the toolbar shows the action with its label; `activate` creates the popup with the main window as parent; Escape closes it; the worker's fetch to a host outside the allowlist (mapped to loopback by resolver rules in the test) is blocked and listed, and allowed after "Allow"; the app restarts with the extension loaded before the first page; switching the service off removes the button after a reload; a copy changed on disk is not loaded and posts the alert; a download of the fixture extension, packed and signed at test time and served from loopback through the test seam, reaches the import Dialog with "Signed by the Chrome Web Store" (the stand-in publisher key), and a package with a changed byte ends in the refusal Notice with nothing left under `.incoming`. `e2e/credentialGate.spec.ts`: the fixture extension fills the password of the fixture login page; an agent call (through the fake CLI's `/tool` step) to `get_page_text`, `javascript_tool` and a screenshot is refused with the credential message, `read_page` passes with no value; the fixture's frame is shown and a click is refused with the frame message; after the submit the calls pass. `e2e/extensionsUi.spec.ts` (w-ext-ui, fake backend): the import Dialog, the added-permission ticks, the service switches, the allowlist editor, the blocked-host "Allow", focus return to the button.
- **Visual phase** `extensions` of `pnpm visual-check`: the tab chrome with the fixture action and a badge, the settings section with an imported extension.
- **Mutation targets** (`scripts/mutation-checks.mjs`): the sender check dropped from `crx-msg` or from the router wrapper; the remote check accepting any frame; the partition check after the library resolves it; the native handlers not refused; `requestPermissions` true; the frame rule allowing the UUID step for a non-dynamic path, an id redirect of a disabled extension, or a `chrome-extension:` main frame; the request decision trusting `fromTab` for an extension frame; `hostAllowed` matching `*.example.com` against `evilexample.com` or letting `*.com` through; a refused manifest accepted when `nativeMessaging` is required; the tree hash check skipped for scripts; an approval without the tree hash; the start check skipped; `createTab` without the allowlist; a removal callback closing a leaf the extension did not create; console messages of the worker forwarded; the developer proof or the publisher proof skipped; `crx_id` not compared with the catalog id; the signed data built without the `CRX3 SignedData` prefix or the length; a redirect to a host outside the list followed; a downgrade accepted; a zip entry with `..` or a link mode extracted; a refused download leaving its folder; a check at start while the setting is off; and the gate targets of section 4.8.
- **Real Web Store** (`scripts/e2e-real-webstore.mjs`, outside `pnpm test`, i-ext, once): the check and the download of Bitwarden from Google into a temporary directory with the real host list and publisher key hash; it records the hosts and the version seen, the package size and both signature results, and removes the directory. No model call; about 40 to 60 MB of network.
- **Real Claude** (`scripts/e2e-real-extensions.mjs`, outside `pnpm test`): one Haiku session in an empty temporary folder with the app's MCP servers, `--max-budget-usd 0.25`, `--setting-sources user`, `--strict-mcp-config` with the app's servers only, the environment scrub of `probes/lib.mjs`; a tab of the fixture login page with the fixture extension's filled password; the session is asked to read the page's text and take a screenshot; the script checks the refusals in the tool results and that no filled value appears in the transcript. A few cents.
- **The user's acceptance run** (u-ext) by `docs/extension-acceptance.md`: the items the automation cannot reach because they need the account.

The tests as the builders wrote them, where they differ from the plan above:

- **Contract suites**: there is no downloader and no downloader contract (amendment 10), and the installer contract has no Web Store block. A damaged stored record has cases in the SQLite store tests, since the in-memory store cannot hold one.
- **Library contract**: `libraryContract.test.ts` also checks the internals the host uses (section 4.14), and `library.test.ts` checks that the app and the library resolve one `debug` file at the pinned version.
- **Module graph**: `extensionsModuleGraph.test.ts` runs the real module on an in-memory database: the state lists the catalog entry, the scan answers, no download command is registered, the hooks go to the views and `SHUTDOWN_HOOKS` at dispose.
- **Electron integration and e2e**: `e2e/extensionsBinding.spec.ts`, `e2e/extensions.spec.ts`, `e2e/credentialGate.spec.ts` and `e2e/extensionsUi.spec.ts` exist as described, without the download cases while there is no download. The frame-by-id cases of the binding spec pass also without the host's frame rule (section 12, known limits); the unit tests of `extensionFrame` and their mutation entries cover it.
- **Masking**: `e2e/browser.spec.ts` no longer fills a password in its fixture, so it no longer asserts the masking of a filled value in `read_page`, in a script result or in the access log. The masking is covered by the unit tests (`PageSession.test.ts`, `PageSession.masking.test.ts`, `PageSession.sensitiveTree.test.ts`, `redaction.test.ts`, which check the `[sensitive field]` replacement and the blanked values), and in a running app by case 1 of `e2e/credentialGate.spec.ts`, which checks that the filled value is in no tool answer and not in the access log. No e2e in a running app checks the masking of a script result for a value that the gate lets through, such as a token in a hidden input.
- **Mutation targets**: the entries of every step are in `scripts/mutation-checks.mjs`; there are no download targets (answer W1).
- **Real Web Store**: not written, since there is no download (answer W1). **Real Claude** and **the acceptance run**: not written.

### 7. Security

| Threat | Rule | Test |
|---|---|---|
| A renderer exploit in a page of an extension's session calls the library's API as the extension (cookies with `httpOnly`, tab URLs, scripts in other tabs) | every library entry point is bound to its sender's extension origin; remote calls only from the app window's main frame and for services with an enabled extension (P81) | unit with fake events; Electron integration; mutations |
| A page makes the library create sessions and partition folders | the remote check runs before the library resolves the partition; workers' remote calls refused | Electron integration; mutation |
| A page's own service worker in an extension's session gets the library's `chrome.*` object (its preload runs in every worker of the session) | main registers the library's channels only on workers whose scope is `chrome-extension:`, and the host's wrappers check the scope against the named id | unit with fake events; Electron integration |
| Extension code is replaced or changed on disk | tree hash at import and at each start; a difference stops the load and posts an alert; files read-only | installer contract; e2e; mutation "start check skipped" |
| Agide loads code the user did not approve, or the Web Store did not publish | catalog ids only; import and approval are the user's clicks, the approval bound to the tree hash shown; `verified_contents.json` with the Web Store signature; the manifest rules; added permissions ticked one by one | installer contract; mutations |
| An old build stays in use after the server refuses it | the stale warning, the update offer at start and on request, the help text | e2e of the stale chip with a lowered setting |
| The extension starts programs through native messaging | required `nativeMessaging` refused at import; the native handlers refused in the router; `requestPermissions` false | unit; mutation |
| The extension sends data to other servers | the allowlist in the session's request handler for its worker, popup, windows and frames; blocked hosts recorded by host only; the user allows hosts one by one | e2e; mutations |
| A content script sends data in the page's name | not covered by the allowlist (its requests are the page's); the extension is enabled per service by the user, who sees what it can do in the import Dialog | documented limit |
| The extension reads pages of every service | off by default per service; the button shows only where it runs; the Dialog says "Reads and changes every page of the services where you turn it on" | e2e |
| Frames of a disabled or other extension, or a page's own extension frames, load in a tab | the frame rule by session, path and step (P80) | unit table; Electron integration; mutations |
| A page learns the dynamic URL of an extension frame and embeds it (clickjacking) | the UUID changes per session and app start (P80); a residual risk that Chrome has too | none |
| An agent reads a filled password through a script, the page text, a screenshot, the console or the window capture | the credential gate refuses these while a sensitive field holds a value; the masking of 0048 stays | unit table; e2e; real Claude; mutations |
| An agent clicks an item of the extension's menu and fills a form without the user | acting calls are refused while an extension frame is shown, and asked each time while a credential is present | unit; e2e; mutation |
| The extension's popup, windows or worker are observed | not leaves, never attached by the debugger, not listed, not captured | e2e of `tabs_context_mcp` and the capture |
| The library's console output carries vault data | never subscribed, logged or returned; `debug` off; no logging switches; isolated-world messages left out of `read_console_messages` | unit; mutation |
| The extension opens or closes tabs at will | `createTab` only for allowed hosts and its own pages, at a rate limit; `removeTab` only for tabs it created in this run; extension windows only for its own pages | unit; mutations |
| The extension's own requests are watched by the extension through `chrome.webRequest` to see other traffic | its listeners do not fire while the handler is installed (P82) | Electron integration (count 0) |
| `crx:` icons bypass the CSP | the library registers `crx` with `bypassCSP` for the process; only the app window's session answers it; a page in a service session gets no answer | Electron integration: a page's `crx:` request fails |
| The library changes its licence or its internals in an upgrade | exact version, licence hash, internal entry points checked by a test; an upgrade is its own step | `libraryContract.test.ts` |
| Unlock and secrets typed into the popup | the popup is a separate window, never observed or captured; biometric unlock is not available | e2e of the capture |
| Extension notifications look like the app's | the library shows them as notifications of the app with the extension's title | documented; risks |
| A downloaded package is not the one the publisher and the Web Store signed (a changed byte, another extension under the catalog id, a forged header) | before any file is read: the developer's proof whose key hashes to `crx_id`, `crx_id` equal to the catalog id, and a proof by the key whose SHA-256 is Chromium's publisher key hash, each verified over the signed prefix, `signed_header_data` and the whole archive; no fallback without both proofs | downloader contract; mutations |
| A package writes outside its folder or plants a link, a device or a FIFO (zip slip, a case clash on a case-insensitive volume) | `ZIP_RULES`: relative names without `..`, `/`, backslash or control characters, no two names equal after NFC and case folding, regular files and directories only, `O_CREAT`, `O_EXCL` and `O_NOFOLLOW` in a fresh 0700 directory; the import's steps 3 to 5 run on the result | downloader contract; mutations |
| A package exhausts the disk or memory (a zip bomb, an endless body) | 300 MB body and 180 s per download, 64 KB for the answer and the header, at most 4,000 entries and 300 MB inflated, an entry stops at its declared size; the disk check of the installer before the download | downloader contract |
| The request tells Google what the user runs | each request names the catalog id, a Chromium version and the client's address and time, nothing else: no cookies, no account, a fixed `User-Agent`; it happens only on the user's click or with the start check that the user switched on, at most once a day; the download Dialog says what Google sees; 0026 section 7 lists it | unit of the request (headers and URL); e2e: no request while the setting is off |
| A redirect or a changed answer leads the download to another server | `WEB_STORE_HOSTS` for the codebase and every redirect, at most 3 redirects, HTTPS only, the answer's hash compared when given; the signatures decide in any case | downloader contract; mutation |
| An update adds permissions | the import Dialog lists each added permission with a Checkbox that must be ticked, as for an import; `browser_extension_approve` refuses without them | installer contract; e2e of the UI |
| A downgrade to an older build with known flaws (a store answer or a replayed package) | the check refuses a version older than the approved one before any download, and the manifest's version must equal the answer's; going back is only the local rollback to the stored previous copy, the user's click | downloader and installer contracts; mutation |
| A failed or cancelled download leaves code on disk that a later start loads | the CRX file is removed after extraction or failure; a failed check removes the staging directory; only an approved row is ever loaded, and its tree hash is checked at each start; `.incoming` is emptied at start | installer contract; e2e |
| The Web Store's terms forbid a client that is not Chrome | read on 2026-12-04: the user terms bar automated access and any interface but Google's (section 3.3); the user decided on 2026-12-05 against the download (answer W1); the import from Chrome and Ardia is unaffected | section 4.5; risks |

### 8. Estimates

In 0005 units (working days for one engineer plus agents), medium confidence for the parts the spike measured, low for the inline menu:

| Part | Days as proposed | Days after the user's answers | What changed |
|---|---|---|---|
| c-ext contracts | 1 to 1.25 | 1.25 to 1.5 | `webStore.ts`, the downloader port, its in-memory form and contract suite, the setting, the migration columns, the terms read again |
| w-ext-store (scan, checked copy, verification, store, update offer, handlers) | 1.25 to 1.75 | 1.5 to 2 | the download through the port, the staging directory, the Web Store check at start |
| w-ext-download (update request, CRX3 header and signatures, zip extraction, key) | | 1.25 to 1.75 | new (E1) |
| w-ext-host (library per session, sender binding, tab bridge, popup, extension windows, network allowlist, frame rule wiring, console rule, e2e) | 2 to 2.5 | 2 to 2.5 | the downloader in the wiring and the test seam |
| w-ext-gate (credential gate, facts, console filter, capture mask, e2e) | 1.25 to 1.5 | 1.25 to 1.5 | |
| w-ext-ui (toolbar, settings section, Dialogs, visual phase) | 1 to 1.5 | 1.25 to 1.75 | the download Dialog, progress, the check and its Switch |
| i-ext, reviews and their fixes, the real-Claude script, the acceptance checklist | 1 to 1.25 | 1.25 to 1.5 | the real Web Store script, the download's review |
| First slice | 7.5 to 9.75 | 9.75 to 12.5 | |
| Later: shortcuts and context menu items (section 4.12) | 1 to 1.5 | 1 to 1.5 | |
| Later: download from the Chrome Web Store | 1.5 to 2 | in the first slice | E1 |
| Adder if the acceptance run shows the second or third outcome of section 4.13 (the spike's menu run showed the first) | 0.5 to 2 | 0.5 to 2 | |

The spike estimated 7 days (6 to 8) for the base slice. The difference: the sender binding that P81 found (about 0.5), the verification of the import that P84 made possible (about 0.5), and the contract and integration steps counted as rows of their own. At the milestone 5 rate (about 77 build minutes per estimated day, 0042) the first slice is about 750 to 960 summed agent minutes (580 to 750 before the download); at the milestone 4 rate (about 32), about 310 to 400 (240 to 310 before). The download adds 2.25 to 2.75 days in place of the 1.5 to 2 estimated for it as a later part, since a step of its own carries its own contract suite, review and real script.

### 9. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The sender binding and the popup additions use internals of the library | an upgrade breaks them | `libraryContract.test.ts`; exact version; an upgrade step; the binding offered upstream as a pull request |
| One maintainer, and a licence history with GPL and paid terms before 4.10.0 | a future release under other terms | the licence hash in the test; versions below 4.10.0 refused; no release taken without reading its licence |
| Bitwarden needs an API that the library or Electron lacks in a later version (as `sidePanel` in 2026.10.2) | a worker error after an update | the stub namespaces of the spike carried into the host; the previous version kept for a rollback; the user's acceptance run per imported update |
| The user's Chrome profiles do not update Bitwarden (a Chrome profile can hold an old build such as 2026.1.0, which the server refuses) | Agide offers only an old version from Chrome | the newest version across profiles; the stale warning; the download from the Chrome Web Store (E1) |
| The inline menu, which worked in the spike, fails in the slice's own code | the menu stays absent | section 4.13 and its adder |
| The user does not find Bitwarden's autofill suggestions setting, which is off by default | no inline menu | the help line of the settings Card (section 4.13) |
| The credential gate stops agents on login pages | an agent waits for the user | the state ends at submit, clear or navigation; `read_page` and `find` keep working; the message tells the agent to ask the user |
| Eviction recreates a tab with a new id | the extension loses per-tab state such as an unanswered save-login bar | 8 live views; documented |
| Popup position and focus are not measured in a visible window | a misplaced popup or one that closes too early | the user's acceptance run; the zoom scaling of the anchor |
| Memory of a worker and the library per session with an extension | a larger app | one session (`web`) first; not measured |
| Notifications of the extension appear as the app's | confusion about their source | the extension's title in the notification; rare for Bitwarden |
| A page that learns the dynamic URL embeds the extension's frame | clickjacking of the extension's own UI | as in Chrome; the UUID changes per start |
| `chrome.webRequest` of extensions stays silent | a feature of a future extension does not work | accepted by the user (E3); a proxy design waits for a need |
| The Web Store's terms: the user terms bar automated access and any interface but Google's (section 3.3) and tie the download and its use to Google Chrome (section 1.2), as section 4.5 reads them | Google could object to use in a client that is not Chrome, and could block such requests | the user decided on 2026-12-05 against the download (answer W1); the import from Chrome and Ardia stays |
| Google changes the update endpoint, its answer, the redirect hosts, or refuses requests whose `prodversion` or `User-Agent` is not Chrome's | the download or the check fails | a failed download changes nothing on disk; the import from Chrome remains; the real Web Store script shows the current behaviour before the user's run |
| The Web Store's publisher key changes (Chromium would ship a new hash) | every download is refused (`webstore_signature`) | fail closed; the constant is updated with a reference to Chromium's source and a review; the import from Chrome remains |
| The CRX format changes (a version 4) or the answer stops carrying `hash_sha256` | the download is refused, or the answer's hash is not compared | the reader refuses unknown versions; the signatures decide whatever the hash |
| A downloaded package differs from the files of Chrome's copy of the same version (Chrome's install rewrites images and the manifest) | an import and a download of one version give different tree hashes | both are valid rows of one version; the store keeps the one the user approved; the Dialog says which source it shows |
| The library and electron-vite meet in the preload build | the app window's preload fails as a whole (P83) | the exclusion in the config; the e2e opens the app window first |
| Packaging the app into an archive later | the library's preload path inside `asar` | not verified; a packaging step checks it |

### 10. Probe results

`notes/probes-m9-extensions.md` holds P80 to P84 with method and numbers. The design takes from them: both steps of an extension frame's navigation and the UUID that the main process cannot resolve (P80, section 4.6); the sender binding (P81, section 4.9); the request handler as the allowlist mechanism and the proxy rejected (P82, section 4.7); the electron-vite exclusion, the CSP left as it is, Agide's own buttons over the library's API, the popup's parent window (P83, section 4.11); the verification of an import against `verified_contents.json` with the files that Chrome rewrites left out (P84, section 4.5).

Not verified: the download of section 4.5 as a whole (the update answer's form for a client with Electron's `prodversion`, the redirect hosts, the CRX3 header fields and the publisher key hash as Chromium's source gives them, whether the header carries `verified_contents`, and whether Bitwarden's real header fits the 64 KB header limit of step 3 (a header that carries signed hashes for every file of the package can be larger; the limit is then raised with an amendment), the size of Bitwarden's package; the real Web Store script of i-ext measures them); the popup's focus and position in a visible window; the library's listener channels and the worker IPC channels under the wrappers; the Web Store signature; Bitwarden in the slice's own code (only in the spike, where the inline menu worked with its setting on); locking and unlocking again; passkeys; memory per session; packaging.

### 11. Questions for the user

1. Where the extension's code comes from: in the first slice Agide imports Bitwarden from your Chrome profiles (the newest version across them, checked against Chrome's signed record of its files, copied after you approve it); downloading it from the Chrome Web Store waits until you ask for it. Recommendation: yes; ask for the download only if your Chrome profiles fall behind (about 1.5 to 2 days).
2. Default servers Bitwarden may reach: Bitwarden's cloud in the US and the EU (`bitwarden.com` and its subdomains, `bitwarden.eu` and its subdomains, `icons.bitwarden.net`); everything else is blocked and listed in the settings with "Allow" (a self-hosted server, breach checks, a two-step login provider). Recommendation: yes. The alternative is the EU servers only, the region of your test account.
3. Bitwarden's own `chrome.webRequest` listeners stay silent, because Agide keeps one request filter per service that also enforces the extension's server list. What is lost is the fill of HTTP basic-authentication prompts, which Agide's browser does not show anyway. Recommendation: accept.
4. The credential rule: while a password or another sensitive field of a tab holds a value, agents cannot read the tab's text, run scripts, take screenshots or read its console, and each click or key asks you; while an extension's menu or bar is open in the tab, agents cannot read or act in it at all. Recommendation: yes.
5. The library's internals: the protection against a compromised page impersonating Bitwarden (P81) wraps internal parts of electron-chrome-extensions; a test fails if an upgrade moves them, and the wrapper is offered to the library's author. Recommendation: accept, with the upgrade rule of section 4.14.

The user answered these questions on 2026-12-04 (the decision page numbered them E1 to E5); section 12 holds the answers. They stay here as asked.

### 12. Decisions and differences

The user answered on a decision page on 2026-12-04. The same page asked question N1 of 0044 (one open request per session and mount), which 0044 records.

| Question | Answer | Differs from the recommendation |
|---|---|---|
| E1: where the extension's code comes from | "Build the Chrome Web Store download now as well": the import from the Chrome profiles and the download from the Chrome Web Store, both in the first slice | yes: the recommendation was the import only, with the download when the Chrome profiles fall behind (amendment 1) |
| W1 (section 13, question 1), 2026-12-05 | "We should allow monitoring plugin imports/updates from Chrome and Ardia.": no download from the Chrome Web Store; imports and update offers come from Chrome profiles and from Ardia profiles, which Agide watches | yes: it overrides answer E1 (amendment 10) |
| E2: default servers Bitwarden may reach | Bitwarden's US and EU clouds | no |
| E3: Bitwarden's own `chrome.webRequest` listeners stay silent | accepted | no |
| E4: the credential rule | yes: agents are locked out as described | no |
| E5: the wrapper around the library's internals and the upgrade rule | accepted | no |

Amendments, each a decision of this record:

1. The download from the Chrome Web Store in the first slice (E1). The update check and the download run on the user's click, or as a check at start that the user switched on and that only offers; the package is verified by the developer's and the Web Store's signatures against the catalog id before any file of it is read, extracted by path rules, given its key, and approved by the user like an import; downgrades are refused; a failed download leaves no file. It is a builder step of its own, w-ext-download (sections 2, 3, 4.1, 4.3, 4.4, 4.5, 4.15, 4.16, 5, 6, 7, 8, 9, 10). The user gave this answer while the store's user terms were unreadable; they were read afterwards and bar automated access (section 4.5), so the step waited for the user's decision in section 13, which came on 2026-12-05 and overrides this amendment (amendment 10). Reason: the user's answer, and the rule of this record that the download stays unbuilt when the terms forbid it.
2. The answers E2 to E5 confirm sections 4.2 and 4.7, 4.7, 4.8 and 4.9 with 4.14 as written; the sections name the answer.
3. The amendments of section 3 are applied to 0026, 0048 and the notes, except the order of module initialization, which c-ext applies.
4. `file:` in a manifest (section 4.2): a host permission for `file:` refuses the import; a content script match for `file:` is accepted and left out of the summary, because Bitwarden's content scripts list `file:///*` and `allowFileAccess: false` keeps such a match from taking effect.
5. The verification of an import (section 4.5): a `webstore` signature entry that is present and does not verify refuses the import (`bad_signature`), and every such entry of a record must verify; `tree_hashes` is for a record with no `webstore` entry whose hashes hold; `none` is for a missing `verified_contents.json`. A `verified_contents.json` that is present and cannot be used refuses the import. The settings section treats `tree_hashes` like `none`: a danger Notice and Chip, and Import stays off until the user sets a tick in the import Dialog. The tick is the further confirmation of section 4.5.
6. The credential gate (section 4.8): the presence fact skips hidden inputs except those whose name is a password name. When the site and the gate both ask, the user gets one question; its answer keeps no grant, and the approval bar then offers only Deny and Allow once. The app's note and recognized object appear on both the browser bar and inbox card. The summary appears separately under "Text written by the agent"; `plainText` makes hidden and direction characters visible.
7. The host's call rules (section 4.9): `tabs.update` loads an address only by the rule of `createTab`, `tabs.remove` closes only the leaves and windows the extension opened, `tabs.insertCSS` runs only on hosts that the manifest and the allowed hosts both cover; `windows.update` and `windows.remove` act only on a window the host opened for the calling extension; `cookies.*` need the manifest's `cookies` permission and a host that the manifest and the allowed hosts both cover, and `cookies.onChanged` is filtered per extension.
8. The checks at start (`StartCheckGate`): a check that fails loads nothing and posts an alert, and the next command that changes the sessions checks again; dispose waits for a running check at most 5 s and such a command at most 10 s.
9. The reload notice comes from the settings section once the command has answered. Main posts no reload notice.
10. No download from the Chrome Web Store, and Ardia profiles as a second source (answer W1, 2026-12-05). The Web Store's user terms bar automated access (section 4.5), and the user decided to take the extension code only from browsers on this Mac that installed it themselves: Chrome and Ardia, which runs Chromium's own extension installer and so writes the same version folders and the same `_metadata/verified_contents.json`. The download is not built and is taken out of the code that exists: the pure Web Store parts, the downloader port, its in-memory implementation and contract suite, the commands `browser_extension_download` and `browser_extension_web_store_check`, the setting `checkWebStoreAtStart`, the source kind `web_store`, and the Web Store block of the installer contract. The slice gets a second scan source (`ardia_profile`, section 4.5a) and monitors both sources. Updates still wait for the user's approval, as before. Reason: the user's answer; no dead code for a feature that the terms bar.

#### Differences of the builder steps

Each table says what the record said, what was built and why. The measurement notes of the steps hold the detail.

**c-ext**

| Item | Record | Built | Reason |
|---|---|---|---|
| The download | w-ext-download builds the downloader; the commands are live | the contracts step had the pure parts, the in-memory downloader with its contract suite and commands that answered `not_built`; amendment 10 takes all of it out | the store's user terms bar automated access; answer W1 removes the download |
| Interface members for the views | required | `BrowserViews.setExtensionHooks?` and `adopt?`, `TabRuntime.extensionFrames?`, `TabInfo.contentsId?` are optional | fakes in test files of other steps would not compile otherwise |
| `tabCreated` | at `ElectronViews.ensure`, before the first load | after `prepare` resolved and before the first load | the host needs the extensions loaded before it learns of the tab |
| The first load of a view | held until `prepare` resolves | started once `prepare` resolved, when no host is set, or after `PREPARE_TIMEOUT_MS` (10 s); history actions and loads of a view that has not started wait for the start | a host that never answers must not leave a page blank |
| A request hook that throws | not said | the request is blocked; a guard hook that throws refuses the frame | fail closed |
| Facts of a request | not said | read only while a host is set | a run without extensions reads nothing of the frame or the page |
| The frame count | frames whose origin is `chrome-extension:` | also frames whose address is a `chrome-extension:` page with an opaque origin | the gate must hold for a sandboxed extension page |
| `libraryContract.test.ts` | the contract of the library | reads the installed `dist` as text and the project inputs | the library needs a running Electron to be exercised |
| Module order | extensions after browser | the order of the `Services` keys is tested, the order of the `init` calls is not | no test can see the order of the calls |
| The visual phase | a visual phase | `phaseExtensions.mjs` and its entry in `visual-check.mjs` | the phase belongs to w-ext-ui |
| Bounds of the manifest | not said | one table of bounds (`BOUNDS` in `schemas.ts`) for the summary and `manifestSubsetSchema`; a manifest over a bound is refused with a sentence that names the field and the limit; a name is cut to 80 characters; each part of a version at most 65535 and the whole at most 32 characters | clamping would hide permissions from the approval; Chrome refuses a larger version part |
| Files that Chrome rewrites | left out of the comparison | left out only under conditions: `manifest.json` and a message catalog only when no other field names the file in any spelling, a catalog only when its bytes are a JSON object, an image only with an image extension, no other field naming it and a PNG signature; a listed icon or catalog that is missing is refused | the manifest of a copy is not verified, so it must not take a script out of the hash check |
| A file that Chrome adds | source maps left out, `_metadata` not copied | a `manifest.fingerprint` at the top of the folder is also left out; the same name elsewhere is an ordinary file | Chrome's update machinery writes it into some version folders |
| Escaped separators in a frame path | not said | `%2F`, `%5C` and `%2E` in any letter case are refused as `not_web_accessible` | such an escape could carry a slash or a dot segment past a star |
| Public suffixes in a host pattern | no pattern for a public suffix alone | one label is always refused; a suffix of several labels only when `MULTI_LABEL_SUFFIXES` lists it | no new dependency for the public suffix list |
| Block hashes | not said | `rootOfBlockHashes` refuses a group size below 2 | a size below 2 never ends |
| Row rules in the schema | the SQL says them | `extensionVersionSchema` repeats them | a row read back can be checked without the database |
| `ui` of the commands | `ui: false` | `ui: {}` with `mcp: false` and the exempt reason | the registry reads `ui: false` as no UI command |
| Version of a refused row | not said | the manifest's version when it is dotted, else the version asked for, else `0` | the SQL check on the version column |
| Start checks of the in-memory installer | not said | each extension at most once a day from its own last answer; a check that throws leaves no time | one failing check must not use up the day of the others |
| Downloads of the in-memory installer | not said | a second download of one extension is refused with `conflict`; an aborted signal starts none | the first controller was overwritten |
| `BrowserTabView` | `contentsId` and `extensions` | both optional fields in `renderer/panes/browser/model.ts` | the toolbar needs the tab id of an action |
| Blocked hosts older than 30 days | removed at start | `pruneBlocked` is a store method; the module init calls it | the module that wires the store owns the init |

**w-ext-store**

| Item | Record | Built | Reason |
|---|---|---|---|
| The Web Store download, check and check at start | built | not built; the installer has no download and no Web Store check and keeps no last-check time; no download command is registered (amendment 10) | answer W1: no download |
| Approve and rollback | change the row state | hash the folder on disk again and answer `conflict` when it differs or is missing | the copy can change between the import and the click |
| Order of operations | not said | import, approve, discard, rollback, remove and the checks at start run one after the other | operations on one folder must not overlap |
| The folder of a row | the row's `dir` | computed from the id, the version and the tree hash; `dir` is written and never read | a damaged or planted `dir` cannot point the installer elsewhere |
| Folders at import | not said | a folder that no row names is replaced; one that a row names stops the import with `conflict`; the removal of a refused row removes no folder that a recorded row names | |
| `remove` | not said | deletes the whole folder of the extension and needs a valid id | |
| Errors | `conflict`, `unavailable` | the command error `failed` with the code in `details.reason`; an error of the operating system becomes `unavailable` with a fixed text and no path | `CommandErrorCode` stays as it is; the settings section reads the reason |
| Settings commands | not said | `set_services` and `set_hosts` refuse an id outside the catalog (`refused`, `not_in_catalog`); `set_hosts` refuses a pattern that `firstRefusedPattern` names (`invalid_input`); `remove` answers `not_found` for an extension with no row and no settings entry | |
| The update offer | not said | skips the version that already waits for approval; a directory import counts its import time as its age | |
| `replacePending` | not in the store | a method of `ExtensionStore`, both stores and the contract: a new import replaces the pending row in one step | an older pending version must not stay beside a newer one |
| A damaged stored record | not said | reads as a refused row with nothing granted; the checks at start report it with an alert; `status()` marks a damaged approved row as changed on disk | a damaged row must never load |
| A version folder that changes during the copy | not said | a link, a folder that changes identity and a file that is not the one the walk saw refuse the import (`not_regular`, `changed`) | |

**w-ext-host**

| Item | Record | Built | Reason |
|---|---|---|---|
| Update offers in the inbox | kind `update` | kind `status`, origin `browser:extension`, deduplicated per id and version | the inbox has no `update` kind |
| Loading the library | at start | a top-level await of a literal `import('electron-chrome-extensions')` while the main bundle is evaluated; a library that does not load is logged without its path and the app runs without extensions | the `crx` scheme is registered only before `ready`; the scan of process starts refuses `createRequire` and computed module names |
| Electron in the module | | a literal `import('electron')` in Electron only | the module is in the unit runs' module graph |
| Popups and extension windows | owned through the views | adopted where the library creates a popup and where the host creates a window | a global listener would also adopt sign-in pop-ups |
| The status list | the host fills it | the status of `createExtensionHandlers` | one implementation |
| Run catalog in hidden runs | not said | the test seam's imports join the run's catalog without hosts | an unpacked fixture has a generated key |
| The change event | the settings changes post it | the handlers emit it before the sessions are refreshed; the host emits one for each extension it loaded or removed | the event only makes the settings section read the state again |
| The data of a removed extension | cleared in every service | cleared in the services whose partition folder exists | `session.fromPartition` creates a folder |
| Call rules for tabs, windows and cookies | not said | amendment 7; the arguments of a guarded call are read as the library reads them and passed on rebuilt | the library loads addresses with `loadURL` and reads every cookie of the session |
| The inbox items of the checks at start | with actions | `payload.action`, which nothing in the renderer reads, so the items have no buttons | the renderer is not the host's |
| The stubs | in extension pages and workers | only where the address is `chrome-extension:` | `process.type` is also `service-worker` in a page's worker |
| The right-click on an action | the library's menu | not offered; the remote channel passes `browserAction.activate` with `click` only | the library's menu opens tabs outside any extension call |
| The action icons | not said | `handleCRXProtocol` on the app window's session with the host's partition resolver | the library's own resolver creates any partition |
| Shutdown | the hooks return to `NO_EXTENSIONS` | the views get `SHUTDOWN_HOOKS`, which block every extension request | the extensions stay loaded until the views are disposed |
| Extension windows when the app window closes | not said | closed with the popups and the hidden window of the tabs | they have no parent and would keep the app running |
| Checks that fail or stall | not said | amendment 8 | a failed check leaves the copies unchecked |

**w-ext-gate**

| Item | Record | Built | Reason |
|---|---|---|---|
| Order of the gate step | between the site check and the run | for an acting call: the site's refusal, the gate, the question, the gate again after every question; for a reading call, after the observation check | a refused call must not ask first; the facts can change while the user decides |
| The gate's question and the site's | not said | amendment 6 | a second question would ask the same thing |
| Words of the new names | "whole words of the name or id" | a word ends at a character that is not a letter or digit, at a case change, between a letter and a digit, and before the last capital of a run | camel case and numbered fields are common |
| Hidden inputs | not said | amendment 6; the masking scan keeps every hidden input | form tokens sit in hidden inputs named `token` |
| A fact read | not said | bounded at 5 s; a late read or a read that fails counts as a sensitive value, and such a tab is masked in the capture | fail closed |
| The capture facts | the facts of the tabs | read only for views that are shown and shared, after a listing that reads no pixels, each within 500 ms (a read that fails or comes later masks the tab); a view that never started a load is left to the capture, and a view that appears after the listing is drawn as not shared | reading the facts attaches the debugger, which does not settle for a view without a document |
| Console messages without a known world | not said | left out | an unknown context is not the page |
| `extensions` in `browser_tab_state` | "for the tab's service" | read from the command `browser_extensions_state` at the call | the browser module starts before the extensions module |

**w-ext-ui**

| Item | Record | Built | Reason |
|---|---|---|---|
| Web Store controls | download button, check button, start Switch | none; an update offer from the Web Store is text only | answer W1: no download |
| The reload notice | posted by main for the tabs | amendment 9 | one notice per change |
| The right-click menu | the library's | not offered | see w-ext-host |
| `tree_hashes` and `none` | a further confirmation | amendment 5; `none` also in the danger style | the record gives no style |
| The import Dialog | as listed | also a Disclosure "Permissions in the manifest", the size of the copy and the extension ID | |
| Shared rules | `manifestRules.ts` | the version order, the added permissions and the tick keys in `permissionRules.ts`, which `manifestRules.ts` re-exports | `manifestRules.ts` needs `node:crypto`, which the renderer build refuses |
| Errors | not said | `failed` with `conflict` or `unavailable` in `details.reason` gets its own sentence | see w-ext-store |
| The empty state | before any import | the section shows only extensions with an imported version or a changed copy | the state command lists every catalog extension |
| The toolbar API | `window.browserAction` | `window.__agideBrowserAction` first, then `window.browserAction` | the preload's object cannot be redefined in a test |

**i-ext**

| Item | Record | Built | Reason |
|---|---|---|---|
| `debug` | `debug.disable()` after the import | `debug` is a direct dependency at the version the library resolves, so the app and the library share one instance; `disable()` runs right after the library's import and switches off every namespace of that instance in the main process; `DEBUG` is set again for later processes; `@types/debug` is a development dependency | `disable()` deletes `DEBUG` from the environment; `library.test.ts` checks the shared file and the pinned version |
| The settings of the status | the catalog's rules | `resolveExtensionSettings` takes a catalog lookup; the handlers resolve over their catalog, which the module gives as the run catalog, and `resolveRunSettings` passes the run catalog's lookup | the status and the host use one rule, also for hidden runs |
| Blocked hosts after `set_hosts` | not said | the status leaves out a blocked row whose host the list allows; `set_hosts` also clears such rows with the store's `clearBlocked`, before it writes the settings | a request under the old list can record a row again before the sessions are refreshed |
| A command that fails | the sessions are refreshed after a change | the sessions are refreshed after each command that changes what they load, also when it fails | a handler that failed after a change on disk or in the settings leaves the sessions matching what it left |
| The real Web Store script | i-ext | not written | answer W1: no download |
| `app/README.md`, the real-Claude script and the acceptance checklist | i-ext | the extensions paragraph of `app/README.md` is written; the real-Claude script and the acceptance checklist are not | not part of the integration run |

**ext-ardia**

| Item | Record (4.5a) | Built | Reason |
|---|---|---|---|
| A root of the scan | a root that does not exist is skipped | a root that is a link or a file is skipped too, and the import looks for the version only under a root that is a real directory | links are never followed in the browsers' folders |
| Roots in hidden runs | set through the test seam of the imports | `chrome-data` and `ardia-data` under the data directory in hidden runs and outside Electron; the module's options give any roots to a unit test | the e2e plants folders there before it scans |
| The timer | a scan every `scanIntervalMinutes` while the app runs | the same, at most 1440 minutes; the timer scans only while the store has a row, and a failed scan keeps the timer and the offers of the scan before | nothing to offer before an import |
| The opening of the section | a scan | the section calls the scan command once when it mounts and reads the state again after it | the state read stays cheap |
| The `update` item | resolves when the version is imported or the approved version is the newest found | kind `status` (see w-ext-host); one item per extension, for the newest version that is newer than the approved one and than the version that waits for approval; each change sweeps the open update items of the inbox (`new`, `seen` and `snoozed`), those of earlier runs included. Until a scan, or the checks at start with the start scan on, looked at the browsers, the sweep resolves only the items of extensions that are no longer imported and posts nothing. After that it resolves every item that is not the item of a current best offer (an older version, a version no longer found, a removed extension) with `superseded`, before it posts the item of a best offer that has none. A resolved item is not posted again while its version stays the best offer of the run; a version that is found again after a scan lost it is offered again, and so is a version that is still the best offer at the next start with the start scan on (with it off, at the first scan). An item that cannot be resolved holds back the new item of its extension until a later sweep, and a sweep that cannot read the inbox changes nothing | the dedupe key holds the version, and items outlive a run |
| Two finds of one version | one item | the folder written later wins, then Chrome before Ardia, then the profile folder name | a stable order across scans |
| The monitor settings | `scanBrowsersAtStart` and `scanIntervalMinutes` | stored in the profile's `browserExtensions` settings; `browser_extensions_state` answers them as `monitor`, and the UI-only command `browser_extensions_set_monitor` writes the one or both it is given; a save that holds the minutes restarts the timer, and a save of the switch alone leaves it | the section needs a command that changes them; each control sends only its own setting |
| Scans that overlap | not said | each scan takes a ticket when it starts, and a result older than the last one applied is ignored; a timer that comes due while a scan of the timer runs waits for the next interval | a slow scan must not replace a newer result |

#### Known limits

- Content scripts of the manifest run on the manifest's matches whatever the allowed hosts say; Electron's own `chrome.scripting` and the MV2 `tabs.executeScript` do not pass through the library and are checked against the manifest alone.
- Extensions in one session see each other's extension windows as tabs, and `tabs.query`, `tabs.get` and `webNavigation.*` give an enabled extension the address and title of every tab and frame of its session.
- `cookies.get` for an allowed host can return a cookie of the parent domain, as Chrome's address match does.
- The replaced `router.sendEvent` of a session is not put back at dispose.
- A check of the saved copies that stalls leaves every session without extensions until a check passes, with no alert; a command that changes the sessions answers after 10 s, and its refresh lands once the check passes; dispose stops waiting after 5 s while the check keeps running.
- Bitwarden's `closeTab` closes its pop-out window but nothing in the toolbar popup.
- `clearStorageData` by origin may not clear `chrome.storage`, so removing an extension may not sign it out.
- The inbox items of the checks at start show no button.
- The Electron frame-by-id cases pass also without the host's frame rule, because Chromium refuses the fixture's dynamic resource by id itself; the unit tests and the mutation entries cover the rule.
- A read or write on a stalled volume holds the installer's queue; Node's file calls cannot be cancelled.
- The copy's `O_NOFOLLOW` covers the last part of a path only, so a parent swapped and restored around one read is possible; approval stays bound to the hashes read.
- A folder that no row names is not swept; a damaged row is reported at each start until it is cleared.
- The gate does not reach cross-origin, out-of-process and sandboxed `srcdoc` frames, closed shadow roots, `object` and `embed` documents or nesting deeper than 256; a hidden input counts only when its `name` holds a password name; the older names `card`, `token` and `secret` match anywhere in a name; there is a short gap between the last read of the facts and the action.
- `surfaceHooks.snapshot` calls `tools.observe` as a `ui` caller and skips the gate; nothing calls it.
- `browser_tab_state` calls `browser_extensions_state` on each poll, which reads the settings file and a few store rows.
- The confirmation for a copy without a Web Store signature is a tick in the import Dialog.

### 13. Questions for the user, answered

1. **The Web Store's user terms and the download (E1).** Answered on 2026-12-05 (W1): option (b), with Ardia profiles as a second source and a monitor of both (amendment 10, section 4.5a). The question stays as asked. The Chrome Web Store Terms of Service for users (updated 2025-01-27) make the user agree not to access the store by automated means and not through any interface but Google's (section 3.3), and tie downloads to Google Chrome (section 1.2); section 4.5 has the reading. The download of Agide (w-ext-download) is a program that asks Google's update service for a package. Options: (a) build it as answered in E1, on the user's risk; (b) leave it out and keep the import from Chrome; (c) ask Google for a separate agreement first, which the terms allow, and build it after. Recommendation: (b). The clause is explicit, the import covers the need, and nothing else of the slice depends on the download.

## Consequences

- Bitwarden runs in the embedded browser in the services the user switches on, from a copy the user approved and imported from Chrome, with its network limited to a list the user controls; "Open in Chrome" stays the way for biometrics and full fidelity (0048). There is no download from the Chrome Web Store (answer W1); the code comes from Chrome and Ardia profiles.
- A new dependency, electron-chrome-extensions 4.10.0 (MIT), with its notice; the app window's preload includes the library's toolbar code.
- A new module `extensions` after `browser`; the profile database gains the module `browser_extensions`; the profile settings gain `browserExtensions`; `docs/parity.md` gains the extension commands, all exempt.
- The agent browser tools gain the credential gate; `read_console_messages` leaves out content scripts; window captures mask tabs in the credential state.
- 0026 and 0048 and the notes of the spike and the probes are amended as section 3 lists (applied on 2026-12-04).
- The app makes no request about extensions to any server (0026 section 7 stands as it was before the download was considered).
- The user's acceptance run confirms the popup, sign-in, fill, the inline menu (which worked in the spike's menu run) and the save-login bar in the slice's own code.
- Not verified: section 10.
