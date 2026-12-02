# 0049 Browser extensions: architecture and contracts

Status: proposed
Date: 2026-12-03
Proposed by: design run `ext-design` (an agent); to be reviewed by an agent that did not write it (0003)
Inputs: 0003, 0005, 0006, 0013, 0015, 0021, 0022, 0026, 0029, 0035, 0036, 0041, 0043, 0044, 0047, 0048; `notes/spike-b1-electron-chrome-extensions.md`, `notes/probes-m7-chrome-extensions.md`, `notes/probes-m9-extensions.md` (P80 to P84, this run); the spike's scratch project (read, not run); the code in `app/src/main/browser` (`ElectronViews.ts`, `guards.ts`, `views.ts`, `capture.ts`), `app/src/main/modules/browser.ts`, `app/src/main/modules.ts`, `app/src/main/ipc.ts`, `app/src/main/ipcPolicy.ts`, `app/src/preload/index.ts`, `app/electron.vite.config.ts`, `app/src/core/browser` (`BrowserTools.ts`, `PageSession.ts`, `secretValues.ts`, `redaction.ts`, `runtime.ts`, `types.ts`), `app/src/core/profile` (`types.ts`, `schemas.ts`, `partition.ts`), `app/src/renderer/panes/BrowserPane.tsx`, `app/src/renderer/dialogs/SettingsPanel.tsx`, `app/src/renderer/ui`

## Context

Record 0048 decided a spike of the library electron-chrome-extensions with the Bitwarden extension. The spike ran with the user's throwaway account: sign-in, fill, the save-login bar, the guard exception for the extension's frames, the popup and the tab bridge in a `BaseWindow`, and the worker's wake-up work with electron-chrome-extensions 4.10.0 (MIT) and Bitwarden 2026.10.2; the server refuses the older build 2026.1.0 ("Please update your app"). The inline menu did not appear in the first run, where the extension's autofill suggestions setting was off; the user's second run (the menu run) turned the setting on, and the frames `overlay/menu.html`, `overlay/menu-button.html` and `overlay/menu-list.html` appeared and the fill from the menu worked (spike note; 0048, spike outcome). Locking and unlocking again was not logged in either run. The user decided on 2026-12-03: "Build the slice."

This record is the design step in the form of 0041, 0043, 0044 and 0047: an audit, the scope, the amendments of earlier records, the contracts, the builder tasks with disjoint file sets and their order, the test plan, the security rules, estimates in the units of 0005, risks and questions for the user. The probes P80 to P84 of this run settled what the spike left open and the design could not go around: the hosts that an extension frame's navigation passes through (P80), whether the library's router trusts the extension id a renderer names (P81), a per-session proxy against the session's request handler (P82), the toolbar preload through electron-vite (P83), and a check of a copied extension against Chrome's `verified_contents.json` (P84).

The user's menu run of the spike (`RUN-MENU.md` in the scratch project) has run: the inline menu works with Bitwarden's autofill suggestions setting on, which is off by default. Its log shows each of the three overlay frames passing a dynamic host first and then the extension id, as P80 measured. Section 4.13 takes this outcome and keeps the design for a failure in the slice's own code.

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
| Notices to the user | inbox items with kinds, origins and dedupe keys (0021, 0043) | an `update` item when a newer version is in Chrome, an `alert` when a stored copy changed (section 4.5) |
| Extension code | none; the spike copied Bitwarden's version folder into its scratch project | a store of approved copies under the profile's data directory (section 4.3) |
| Dependencies | none for extensions | electron-chrome-extensions 4.10.0, exact, with `debug` 4.4.3 and `ms` 2.1.3 (all MIT); their notices in `NOTICE` (section 4.14) |

### 2. Scope of the first slice

| Part | First slice | Waits for |
|---|---|---|
| Bitwarden as the one known extension (a catalog with its id, its default hosts and its page hosts) | yes | another extension: a decision of the user (0048 question 9) |
| Import from the user's Chrome profiles: the newest version across profiles, a checked copy, verification against `verified_contents.json`, the user's approval, the record of version, hashes and source, the update offer, the stale warning | yes | |
| Download from the Chrome Web Store | no (designed in section 4.5) | question 1 |
| Download of Bitwarden's release archive | no (rejected, section 4.5) | |
| Enable per profile and per service, off by default | yes | |
| The library on each session with an enabled extension, the sender binding, the native messaging refusal, the console rule | yes | |
| The tab bridge, extension pages in extension windows, the popup | yes | |
| Extension buttons in the tab chrome and the extensions section in the settings | yes | |
| The frame rule | yes | |
| The extension network allowlist through the session's request handler, blocked hosts recorded and offered for allowing | yes | |
| The extensions' own `chrome.webRequest` listeners | no: they stay silent while the handler is installed (P82), a documented loss | question 3 |
| The credential gate on the agent tools | yes | |
| Shortcuts (`commands`) and the extension's items in the page context menu | no (designed in section 4.12) | use of the slice |
| The inline menu | yes: the frame rule and the gate cover its frames; it worked in the spike with Bitwarden's autofill suggestions setting on, and the settings help line tells the user where that setting is (section 4.13) | |
| Notifications (`chrome.notifications`) | as the library implements them: notifications of the app | |
| Passkeys through the extension | not verified | the user's acceptance run |
| Unlock with biometrics | no: needs native messaging, which stays refused | |
| Profiles of other Chromium browsers as a source | no | a request |

### 3. Amendments

These sentences of earlier records change when this record is accepted; the contract step applies them in place, each with a pointer to this record.

| Record and statement | Amendment | Reason |
|---|---|---|
| 0026 section 5: "All browser webContents: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, no preload, no IPC" | In a session with an enabled extension, the library registers its preload for every frame and every service worker of the session; it injects the `chrome.*` API into `chrome-extension:` frames and into every service worker of the session (a page's own worker too), and main answers worker IPC only for workers whose scope is `chrome-extension:`. Every IPC call it opens is bound to its sender (section 4.9). Sessions without an enabled extension keep no preload and no IPC | the library's design; P81 |
| 0026 section 5: sub-frames allowed by `checkUrl(url, 'page')` (http, https, `about:blank`) | plus the frames of enabled extensions by the frame rule of section 4.6; main frames unchanged (a `chrome-extension:` tab stays refused) | P80 |
| 0026 section 3, "Every call, in this order" | a step between the site check and the run: the credential gate of section 4.8 | 0048 and the probe note's proposed rule |
| 0026 section 3, `read_console_messages` | messages of isolated worlds (content scripts) are not returned | the console rule, section 4.9 |
| 0026 section 6, capture masking | a tab in the credential state is masked like a tab with observation `off` | section 4.8 |
| 0026 section 7, data that leaves the app | a row: the requests of an enabled extension to the hosts of its allowlist, from its worker, popup, windows and frames | section 4.7 |
| 0026 section 8, "Renderer exploit in a page: sandboxed, isolated, no Node, no preload, no IPC" | in a session with an enabled extension: sandboxed, isolated, no Node; the library's preload and IPC exist, and every call is bound to the extension origin of its sender | P81 |
| 0048 decision B1: "the app gets no new dependency from it" | after the user's decision of 2026-12-03 the dependency enters through the contract step of this record | the user's decision |
| 0048, last line: "Whether to build the slice is the user's decision and is not taken here." | an outcome line: the user decided "Build the slice." on 2026-12-03; design in 0049 | |
| `notes/probes-m7-chrome-extensions.md`, proposed rule 3 (a hit test of each coordinate click against the frame tree) | acting calls are refused while an extension frame is shown in the tab; no hit test | a simpler rule with the same effect; the brief's rule |
| The same note, design question 5 (updates from the Web Store endpoint or the vendor's archive) | import from the user's Chrome profiles in the slice; the Web Store download waits for question 1; the vendor's archive is rejected | section 4.5 |
| The same note, design question 8 (the guard keyed on the id or on the dynamic origin) | both steps of the navigation are checked (section 4.6) | P80 |
| The spike note, finding 1 (a per-session proxy as the allowlist mechanism) | rejected; the session's request handler carries the allowlist | P82 |
| 0041, 0043, 0044 and 0047, the order of module initialization | `extensions` right after `browser` | section 4.17 |

### 4. Contracts

#### 4.1 Module layout

```
src/core/browser/extensions
  types.ts               ExtensionId, CatalogEntry, HostPattern, ExtensionSource, Verification, PermissionSummary,
                         VersionState, ExtensionVersion, ImportCandidate, BlockedHost, ExtensionStatus,
                         ExtensionStore, ExtensionInstaller, ExtensionError, BrowserExtensionEvent
  schemas.ts             zod schemas of the records, the manifest subset that Agide reads, the command inputs
  catalog.ts             EXTENSION_CATALOG (Bitwarden)
  manifestRules.ts       summarize(manifest), refusalsOf(summary, entry), addedPermissions(previous, next),
                         REFUSED_PERMISSIONS
  frameRule.ts           decideExtensionFrame (section 4.6)
  hostRules.ts           parseHostPattern, hostAllowed, normalizeHost (section 4.7)
  credentialGate.ts      gateFor (section 4.8), GATE_TABLE, CREDENTIAL_MESSAGES
  treeHash.ts            fileTreeHash, folderTreeHash (section 4.5)
  settings.ts            browserExtensionSettingsSchema, defaults, resolveExtensionSettings
  commands.ts            EXTENSION_COMMAND_INPUTS, EXTENSION_COMMANDS, registerExtensionCommands
  extensionsMigrations.ts  module browser_extensions, migration 1
  InMemoryExtensionStore.ts, extensionStoreContract.ts
  InMemoryExtensionInstaller.ts, extensionInstallerContract.ts
  index.ts
  store/                 (w-ext-store) SqliteExtensionStore
  install/               (w-ext-store) chromeProfiles.ts, copyVersion.ts, verifiedContents.ts, NodeExtensionInstaller.ts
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

`EXTENSION_CATALOG` has one entry: id `nngceckbapebfimnlniiiahkandclblb`, name "Bitwarden Password Manager", default hosts `bitwarden.com`, `*.bitwarden.com`, `bitwarden.eu`, `*.bitwarden.eu`, `icons.bitwarden.net` (question 2), page hosts the same. Only catalog ids can be imported; an id outside the catalog is `refused`.

`summarize(manifest)` reads `manifest_version`, `name` (plain text, at most 80 characters; Bitwarden's is the message reference `__MSG_extName__`, resolved from `_locales/<default_locale>/messages.json`, else the catalog name), `default_locale`, `version`, `key`, `permissions`, `optional_permissions`, `host_permissions`, `content_scripts[].matches`, `web_accessible_resources` (resources, matches, `use_dynamic_url`), `commands` (names only), `action.default_popup`, and nothing else. `refusalsOf` refuses:

| Rule | Why |
|---|---|
| `manifest_version` other than 3 | Electron 45 runs manifest 3 workers (spike); the library's background pages are persistent |
| no `key`, or the id derived from `key` differs from the catalog id | Electron derives an unpacked extension's id from `key`, else from the folder path; a copy without the key gets another id and another storage (the vault login) per folder |
| a required permission in `REFUSED_PERMISSIONS`: `nativeMessaging`, `debugger`, `proxy`, `management`, `vpnProvider`, `fileSystemProvider`, `enterprise.*` | native messaging starts programs from the user's browser folders (spike, finding 5); the others reach past the partition |
| a host permission or content script match for `file://` | the extension loads with `allowFileAccess: false` and must not ask for files |

`addedPermissions(previous, next)` lists permissions, optional permissions, host permissions and content script matches that the newer version adds; an update with additions needs the user to tick each one (section 4.5).

#### 4.3 The store on disk, the tables and the migration

Code: `<profile data directory>/browser-extensions/<extension id>/<version>-<first 12 hex of the tree hash>/`, written by the checked copy of section 4.5, files `0444` and directories `0555`. The approved version and the previous approved version stay (the previous one for a rollback); a pending import stays until it is approved or discarded; others are removed when a newer version is approved. Source maps are not copied (P84: 36 MB of a 95 MB copy, decimal megabytes; the extension never reads them). A Bitwarden copy without maps is about 58 MB.

Module `browser_extensions`, migration 1:

```sql
CREATE TABLE browser_extension_versions (
  extension_id    TEXT NOT NULL CHECK (length(extension_id) = 32 AND extension_id NOT GLOB '*[^a-p]*'),
  version         TEXT NOT NULL CHECK (version GLOB '[0-9]*' AND length(version) <= 32),
  name            TEXT NOT NULL CHECK (length(name) <= 80),
  dir             TEXT NOT NULL,                -- relative to the profile data directory
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('chrome_profile', 'web_store', 'directory')),
  source_profile  TEXT,                         -- the Chrome profile folder name, such as "Profile 1"
  source_written_at TEXT,                       -- when Chrome wrote the version folder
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
  CHECK (source_kind <> 'chrome_profile' OR source_profile IS NOT NULL)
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
  /** A version whose Chrome folder is older than this shows a warning. Default 90, bounds 14 to 365. */
  readonly staleAfterDays?: number;
  /** Look for newer versions in the Chrome profiles at each start once an extension was imported. Default true. */
  readonly scanChromeAtStart?: boolean;
}
```

What the user sees, in the settings panel under "Browser extensions" (`ExtensionsSection`, components of 0035 and 0036 only):

- Before any import: an EmptyState "No browser extensions" with "Agide can run the Bitwarden extension from your Chrome in the services you choose." and a secondary Button "Find in Chrome".
- After "Find in Chrome": a Table of candidates (Chrome profile name, version, the date Chrome wrote it), the newest first, each with "Import…".
- The import Dialog (480 px): name and version, "from Chrome profile <name>", the verification result as a Chip ("Signed by the Chrome Web Store", "Files match Chrome's record", or a danger Notice with the refusal), the size, and what the extension can do in words: "Reads and changes every page of the services where you turn it on", "Talks to these servers: …", "Cannot start programs on your Mac (native messaging is off)", "No unlock with Touch ID". Buttons Cancel and Import (primary). For an update, each added permission is a Checkbox that must be ticked before Import is enabled.
- An imported extension: a Card with the name, version, verification Chip, the import date, the help line on Bitwarden's autofill suggestions setting (section 4.13), a warning Chip "<n> days old" when stale, "Check Chrome for updates", "Update available" with "Import…" when a newer version is found; per service a Switch (Web, GitHub, Jira, Notion, Slack, Discord), all off by default, with the help line "Off: the extension does not run in that service's pages"; after a switch changes, a Notice "Open tabs of <service> get the change when they reload" with "Reload them"; "Allowed servers" as a list of host patterns with remove buttons and a Field to add one; "Blocked requests" as a Table (host, service, count, last time) with "Allow" per row; "Roll back to <previous version>" when a previous version exists; "Remove…" (danger quiet) with a Dialog that offers "Also clear its data in every service (signs you out of the extension)".

#### 4.5 Where the code comes from and how it stays current (decision 1)

The slice imports the extension from the user's own Chrome profiles; nothing is downloaded.

| Option | Decision | Reasons |
|---|---|---|
| Import from a Chrome profile: the newest version across the profiles of Google Chrome, copied into Agide's store after a check and the user's approval | the slice | no network request by Agide; Chrome installed the copy from the Web Store and keeps `verified_contents.json` with the Web Store's signed file hashes beside it, which the import checks (P84); the copy carries the manifest `key`, so the id and the extension's storage stay the same across versions; Chrome updates the copy whenever a profile runs; the user already uses Bitwarden in Chrome |
| Load the extension from Chrome's folder in place | rejected | Chrome replaces and deletes version folders while Agide runs; no point at which the user approves the code that Agide loads |
| Download the packed extension from the Chrome Web Store's update endpoint (CRX3) | waits (question 1) | works without Chrome; the CRX3 header carries the developer's and the Web Store's signatures, and the developer key's hash is the id, so the download can be verified against the catalog id; it needs a CRX3 parser, a zip extraction with path rules, a request to a Google endpoint per check (the extension id and the client's address), and a reading of the Web Store's terms for a non-Chrome client; about 1.5 to 2 days |
| Download Bitwarden's release archive from its repository | rejected | an unsigned zip; its manifest has no Web Store `key`, so the id would follow the folder path unless Agide writes the key in, and every version would have a new id and a new vault login otherwise; built from source tags that need not equal the Web Store build; no per-file signature |
| Ship the extension inside the app or the repository | rejected | the size (0048 question 6) and the licences of Bitwarden's client code (GPL-3.0, with parts under Bitwarden's own licence; not read file by file in this run), whose obligations would reach the app's distribution; Agide loads the user's own copy and distributes nothing of it |

The import, step by step (`NodeExtensionInstaller`, w-ext-store):

1. Scan (only on "Find in Chrome", "Check Chrome for updates", or at start when `scanChromeAtStart` is on and an extension was imported): list `<Chrome data>/<profile folder>/Extensions/<catalog id>/<version>_<n>/` for every profile folder, where `<Chrome data>` is `Google/Chrome` in the user's Application Support folder. Nothing else of the Chrome profile is read, except the display names in Chrome's `Local State` (`profile.info_cache.<folder>.name` only, shown and never stored). A candidate is the newest version per profile; versions compare as dotted integers.
2. Import (the user's click): copy the version folder into a temporary directory under the store with the checked copy: regular files and directories only (a link, device or FIFO refuses the import), relative paths without `..`, at most 4,000 files and 300 MB, source maps left out, `_metadata` read for the check and not copied.
3. Check: `summarize` and `refusalsOf` on the copied manifest; the loaded id must equal the catalog id; `verified_contents.json` (Chrome's `_metadata`): the payload's `item_id` and `item_version` equal the id and the manifest's version, and every listed file except `manifest.json`, `_locales/*/messages.json` and the images that Chrome rewrites at install, which are the images that the manifest names in `icons` and `action.default_icon` (the files Chrome's own content verification skips; in P84 these and no other files differed) has the listed tree hash (SHA-256 of 4096-byte blocks, then of groups of 128 hashes up to one root, P84); a listed file that is missing is allowed only for source maps; a copied file that the payload does not list refuses the import. The `webstore` signature (RS256) over the payload is checked with the Web Store's public key, which the contract step takes from Chromium's source with a reference in a comment; when it holds, the verification is `webstore_signature`, when only the hashes hold it is `tree_hashes` and the Dialog says so; a missing `verified_contents.json` gives `none`, which the Dialog shows as a danger Notice and which needs a second confirmation.
4. Record: a `pending` row with the version, the folder's tree hash (SHA-256 over the sorted lines `<path>\0<file root>\n` of every copied file), the manifest's SHA-256, the permission summary, the verification, the source and the size; the folder moves to its final name.
5. Approve (the user's click in the Dialog, carrying the tree hash it showed): the row becomes `approved`, the earlier approved row `previous`; the enabled services load the new version (the session unloads the old one with `removeExtension` and loads the new folder); tabs of those services show the reload Notice.

At each app start, before a service session loads an extension, the installer computes the tree hash of the approved folder again (P84: about 0.16 s for 95 MB; about 0.1 s without maps) and compares it with the row. A difference sets the row to `changed`, the extension is not loaded, and an inbox `alert` (origin `browser:extension`, dedupe key per id and tree hash) says "Bitwarden was changed on disk and was not loaded" with "Import again".

Updates: the scan at start or on request finds a version newer than the approved one; the settings Card shows "Update available" and an inbox item of kind `update` (origin `browser:extension`, dedupe key per id and version) says "Bitwarden <version> is in your Chrome profile <name>. Import it?" with "Open settings". The import and approval of an update are the steps above; added permissions are ticked one by one.

When the server refuses an old build: Agide does not see the server's answer (it never reads the popup, the worker or their consoles). The settings show the age of the copy from the date Chrome wrote its folder, a warning after `staleAfterDays` (90 by default; 2026.1.0, which the server refused, was about ten months old), and the help line "If Bitwarden asks you to update, import a newer version from Chrome. When Chrome has none, open Chrome with that profile so that it updates Bitwarden, then check again."

What never happens without the user: a download of any kind; an import, a load or a replacement of extension code; enabling an extension in a service; accepting an added permission; a rollback; any request about extensions to any server. Agide never writes into Chrome's folders.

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

A blocked request is cancelled and recorded as a host in `browser_extension_blocked_hosts` (per extension, service and host, counted), and the settings offer "Allow" per row. The events `browser.extension_host_blocked` are coalesced to one per host and minute. Host patterns (`hostRules.ts`): `example.com` is that host; `*.example.com` its subdomains, not the host itself; lower case after the URL parser's IDN conversion; no port, path or scheme; no pattern for an IP range, a bare `*` or a public suffix alone (`*.com` is refused). The user configures the list in the settings; the default is the catalog's list (question 2).

Known limits: a content script's own requests carry the page's origin and are the page's requests for this rule; the extensions' `chrome.webRequest` listeners stay silent (Bitwarden uses them for HTTP basic-authentication fills, which Agide does not support anyway, 0026 section 5); with several extensions in one session, a request is attributed by its `initiatorOrigin` or its frame.

#### 4.8 The credential gate (decision 6)

The probe note's section "Can the agent tools read a filled password?" listed the gaps; the masking fix of 0048 closed the escaped forms, shadow roots, readable frames, text areas, editable regions and `find`'s value matching. Still open after it: a sensitive editable region inside another, cross-origin frames, closed shadow roots, values transformed by a script, other encodings, cookie values with escapes, the names `password`, `pass` and `pwd`, `aria-label` and `placeholder` hints, roles such as `spinbutton`, the reveal-and-screenshot path, the scan's missing time limit, trees deeper than the walk limit; and with an extension, the overlay in screenshots and the agent's click on the overlay. The gate closes those that matter while a credential is on the page, and the slice adds `password`, `passwd` and `pwd` to `DEFAULT_SENSITIVE_NAMES` (as whole words of the name or id).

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

`sensitiveValue` comes from a script in an isolated world (`Page.createIsolatedWorld`), so the page cannot change the DOM functions it calls; `extensionFrames` from `webContents.mainFrame.framesInSubtree` in main (`TabRuntime.extensionFrames`), which the page cannot influence.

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

`ExtensionHost` (w-ext-host) creates one `ElectronChromeExtensions` instance per session that has at least one enabled extension (the constructor throws on a second instance for a session), at the first `prepare` of that service. Sessions without an enabled extension never get an instance, so they keep no preload and no library IPC. When the last extension of a session is switched off, the host removes the extension (`session.extensions.removeExtension`) and unregisters the library's preload ids (`crx-mv2-preload`, `crx-mv3-preload`, `session.unregisterPreloadScript`); the instance stays until the app quits, and the host registers the preload ids again when an extension of that session is switched on again (the constructor cannot run a second time). The host imports the library statically in the main bundle: its `crx` scheme registration runs only while the app is not yet ready, so a lazy import at the first `prepare` would leave the action icons blocked by the app window's CSP; Electron takes `registerSchemesAsPrivileged` once, so a scheme of Agide's own later must be registered in the same call.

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

The console rule: the host never subscribes to `console-message` of extension service workers, popups, extension windows or extension frames, and nothing of them reaches the app's log, the observation log or a tool; the library's `debug` output is switched off at start (`debug.disable()` after the import, so a `DEBUG` variable in the app's environment prints nothing); the app does not start with Chromium's logging switches; `read_console_messages` leaves out messages of isolated worlds (P58 showed that content scripts run in an isolated world named after the extension). Reason: the library's preload prints every API call and result with `console.log` (spike, finding 4).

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

Extension windows and popups are not leaves: they have no tab number, are never attached by the debugger, are not listed by `tabs_context_mcp` or `surfaces_observe`, do not count toward the 8 live views, and are not in window captures (a capture of the main window does not include child windows). Their web contents get the guards of an extension page: navigation only within `chrome-extension://<own id>/`, `window.open` denied (links go through `createTab`), webviews refused. The host adopts them with `BrowserViews.adopt(contents)` in its own `web-contents-created` listener (a window's contents in a session with an enabled extension that no tab owns), which runs before the backstop's deferred check, so the deny-all backstop of `main/index.ts` (`web-contents-created`, which refuses every navigation of a window it does not know) leaves them to these guards; `main/index.ts` is not edited. An evicted tab reappears with a new tab id when its leaf is shown again; per-tab state of the extension (a save-login bar not yet answered) is lost then.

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

#### 4.14 The library's updates and the notice (decision 10)

- `package.json`: `"electron-chrome-extensions": "4.10.0"`, exact; the lockfile; `pnpm install --frozen-lockfile` passes the supply-chain check of the repository (releases at least two weeks old; 4.10.0 was published on 2026-10-25).
- `main/browser/extensions/libraryContract.test.ts` (contract step) fails when the installed version is below 4.10.0, when the package's `license` is not `MIT`, when the SHA-256 of `LICENSE.md` differs from the value recorded in the test, or when an internal entry point of section 4.9 is missing (`ctx.router.onExtensionMessage`, the delegate's `onRouterMessage`, `onRemoteMessage`, `onAddListener`, `onRemoveListener`, the channel names, `PopupView` through `browser-action-popup-created`).
- An upgrade is a step of its own: read `LICENSE.md`, `README.md` and `CHANGELOG.md` again (releases before 4.10.0 declared a GPL or paid licence, and the changelog shows that the author considered stricter terms), record the new licence hash, run the binding tests and the extension e2e, update `NOTICE`. A version whose licence is not MIT is not taken.
- `NOTICE` (at the repository root) gains: "electron-chrome-extensions (the repository named in its `package.json`): Chrome extension support for the embedded browser, under the MIT License", the copyright line of its `LICENSE.md` as written there and the MIT permission notice; the copyright lines of `debug` 4.4.3 (`LICENSE`) and `ms` 2.1.3 (`license.md`), both MIT, with the same notice. The e-mail address in `debug`'s copyright line is left out, by the repository's rule on e-mail addresses.

#### 4.15 Commands, events and parity

Every command is UI-only (`ui: false`, `mcp: false`) with the `mcpExempt` reason "an agent must not install, enable or configure code that reads every page of a service". No new tool is listed to agents; the existing browser tools gain the gate.

| Command | Input | Result |
|---|---|---|
| `browser_extensions_state` | `{}` | `{ extensions: ExtensionStatus[] }` |
| `browser_extensions_scan` | `{}` | `{ candidates: ImportCandidate[] }` |
| `browser_extension_import` | `{ extensionId, profileFolder, version }` | `{ version: ExtensionVersion }` with state `pending` or `refused` |
| `browser_extension_approve` | `{ extensionId, version, treeHash, acceptedPermissions: string[] }` | `{ version: ExtensionVersion }`; `conflict` when the tree hash differs from the pending row, `invalid_input` when an added permission is not in `acceptedPermissions` |
| `browser_extension_discard` | `{ extensionId, version, treeHash }` | `{ discarded: true }` |
| `browser_extension_rollback` | `{ extensionId }` | `{ version: ExtensionVersion }` (the previous version becomes approved) |
| `browser_extension_set_services` | `{ extensionId, services: ServiceId[] }` | `{ services }` |
| `browser_extension_set_hosts` | `{ extensionId, allowHosts: string[] }` | `{ allowHosts }`; `invalid_input` names the refused pattern |
| `browser_extension_remove` | `{ extensionId, clearData: boolean }` | `{ removed: true }` |
| `browser_extension_reload_tabs` | `{ service }` | `{ reloaded: number }` |

`browser_tab_state` gains `contentsId` (the tab's id for the library) and `extensions: { id, title }[]` for the tab's service.

Events (on the app bus and across IPC): `browser.extensions_changed { extensionId }`, `browser.extension_host_blocked { extensionId, service, host }`, `browser.extension_popup_closed { service, extensionId }`. Inbox items: origin `browser:extension`, kinds `update` and `alert` (section 4.5).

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

`BrowserViews.setExtensionHooks(hooks)`; `BrowserViews.adopt(contents)` adds a web contents that the host made or the library opened to the set that `owns` answers for; `ElectronViews` calls `prepare` in `sessionFor` and defers the first `loadURL` or history restore of a view until it resolves; `TabInfo.contentsId`; `TabRuntime.extensionFrames(leafId)` (0 for runs without Electron). `ExtensionStore` and `ExtensionInstaller` are in `core/browser/extensions/types.ts` with the operations of sections 4.3 and 4.5; the module's service is `{ store, installer, host, status(): ExtensionStatus[] }`.

#### 4.17 Order of module initialization

`extensions (tree, profile, inbox, browser)` comes right after `browser`: it reads the browser module's service (the tab catalog and `openTab` for `createTab`), posts inbox items, and sets its hooks on `ctx.browserViews` before the renderer places the first view (views are created on placement or on a tool call, after initialization). Dispose runs in reverse: extension windows and popups close, the hooks return to `NO_EXTENSIONS`, then the browser module disposes.

### 5. Builder tasks

| Step | Slice | Owns | Must not edit |
|---|---|---|---|
| c-ext (contracts) | the types, schemas, catalog, pure rules with their tests (`manifestRules`, `frameRule`, `hostRules`, `credentialGate`, `treeHash`), settings, migration, in-memory store and installer with their contract suites, commands with handlers that answer "not built yet"; the hook interfaces and their complete plumbing in `ElectronViews.ts`, `views.ts` and `guards.ts` with `NO_EXTENSIONS`; `TabInfo.contentsId` and `TabRuntime.extensionFrames`; `Services.extensions` and the module order; the module stub; the preload line and the electron-vite exclusion; the dependency, the lockfile and `NOTICE`; `libraryContract.test.ts`; the renderer stubs and their one call each in `BrowserPane.tsx` and `SettingsPanel.tsx`; `EXTENSION_ICONS`; the fixture extension; the `extensions` entry of `scripts/visual-check.mjs` with a stub phase file; `docs/parity.md`; the amendments of section 3 | `core/browser/extensions/{types,schemas,catalog,manifestRules,frameRule,hostRules,credentialGate,treeHash,settings,commands,extensionsMigrations,InMemoryExtensionStore,extensionStoreContract,InMemoryExtensionInstaller,extensionInstallerContract,index}.ts` and their tests; `core/browser/{runtime,types}.ts`; `core/profile/{types,schemas}.ts`; `core/events/index.ts`; `main/browser/{views,ElectronViews,guards}.ts` with their tests; `main/browser/extensions/{hooks,libraryContract.test}.ts`; `main/context.ts`, `main/modules.ts`, `main/modules/extensions.ts` (stub), `main/modules/extensionsModuleGraph.test.ts`; `preload/index.ts`; `renderer/panes/browser/{ExtensionActions.tsx,extensionActionsApi.ts}` (stubs), `renderer/panes/settings/ExtensionsSection.tsx` (stub), `renderer/panes/BrowserPane.tsx`, `renderer/dialogs/SettingsPanel.tsx`, `renderer/ui/icons.ts`; `e2e/fixtures/extensions/**`; `scripts/visual-check.mjs`, `scripts/lib/visual/phaseExtensions.mjs` (stub); `package.json`, lockfile, `electron.vite.config.ts`, `NOTICE`, `docs/parity.md`; the earlier records of section 3 | other modules |
| w-ext-store | the SQLite store, the Chrome profile scan, the checked copy, the `verified_contents.json` check with the Web Store key, the installer (import, approve, discard, rollback, remove, the check at start), the command handlers | `core/browser/extensions/store/**`, `install/**`, `createExtensionHandlers.ts` and their tests | the contract files, `main/**`, `renderer/**` |
| w-ext-host | `ExtensionHost`: the library per session, the sender binding, the native messaging refusal, the console rule and `debug`, the tab bridge, extension windows and the popup additions, the request decision with the blocked-host record, the frame decision through `frameRule`; the module wiring (store, installer, host, handlers, settings changes, reloads, inbox items, the test seam `__agideExtensions` for importing a directory in hidden runs); the binding integration test; `e2e/extensions.spec.ts` | `main/browser/extensions/**` except the contract files; `main/modules/extensions.ts`, `main/modules/extensions.test.ts`; `e2e/extensions.spec.ts`, `e2e/extensionsBinding.spec.ts` | the contract files, `core/**`, `renderer/**`, `main/modules/browser.ts` |
| w-ext-gate | the credential gate in `BrowserTools` (with `browser_batch` and `surfaces_observe`), the facts in `PageSession` (isolated world), the console filter, `password`, `passwd`, `pwd` in `DEFAULT_SENSITIVE_NAMES`, the capture mask; `e2e/credentialGate.spec.ts` | `core/browser/{BrowserTools,PageSession,redaction,secretValues}.ts` and their tests; `main/modules/browser.ts`, `main/modules/browser.test.ts`; `e2e/credentialGate.spec.ts` | the contract files, `core/browser/extensions/**`, `main/browser/**`, `renderer/**` |
| w-ext-ui | the extension buttons with `useExtensionActions`, focus return, the settings section with the import and remove Dialogs, the allowlist editor and the blocked-host table; the e2e of the UI against a fake backend; the `extensions` visual phase | `renderer/panes/browser/{ExtensionActions.tsx,extensionActionsApi.ts}` and new files in `renderer/panes/browser/extensions/`, `renderer/panes/settings/ExtensionsSection.tsx` and new files in `renderer/panes/settings/extensions/`; `e2e/extensionsUi.spec.ts`, `e2e/extensionsBackend.ts`; `scripts/lib/visual/phaseExtensions.mjs` | `core/**`, `main/**`, the contract files |
| i-ext (integration) | the mutation entries of the builders, the coverage lines, the module graph test against the real modules, `app/README.md`, the real-Claude script and its `package.json` entry, the checklist of the user's acceptance run, section 12 of this record (the differences the builders report) | `scripts/mutation-checks.mjs`, `vitest.config.ts`, `package.json` (script entries), `scripts/e2e-real-extensions.mjs`, `docs/extension-acceptance.md`, `app/README.md`; `main/modules/extensionsModuleGraph.test.ts` after c-ext (as 0047's i-editor took `editorModuleGraph.test.ts`) | builder files except for a fix the review asks for |
| u-ext (the user) | the visible run with the user's Bitwarden account by the checklist: import from Chrome, enable in `web`, sign-in in the popup, fill, the save-login bar, the inline menu with the setting on, lock and unlock, the popup's position and focus, Escape, a tab eviction, the gate's refusal through a real agent | | |

Order, after the editor work of 0047 section 6:

1. The fix round of the editor builders, 0047's i-editor, and any step that edits `package.json`, the lockfile, `NOTICE`, `electron.vite.config.ts`, `main/context.ts`, `main/modules.ts`, `core/events/index.ts`, `core/profile/{types,schemas}.ts`, `renderer/panes/BrowserPane.tsx` or `docs/parity.md`.
2. c-ext, reviewed by another agent.
3. w-ext-store, w-ext-host, w-ext-gate and w-ext-ui in parallel against the contract suites, the in-memory services and `NO_EXTENSIONS`.
4. i-ext after them.
5. u-ext, then the record of results.

Each step's work is reviewed by an agent that did not write it (0003); a finding goes back to the owner of the file. The real-Claude script runs last before the user's run.

Cases of an e2e file that need another builder's part of step 3 (the toolbar buttons of w-ext-ui in `e2e/extensions.spec.ts`; the library on the session, the import and the extension's fill and frame in `e2e/credentialGate.spec.ts`) are written by the file's owner and run green only once the parts are in: each builder's own run covers its part (w-ext-host calls `window.browserAction.activate` from the app window without the buttons; w-ext-gate fills the fixture page's password by a page script and checks the frame refusal against a fake `TabRuntime` in its unit tests), and i-ext runs the whole files after step 3.

Shared files: `scripts/mutation-checks.mjs`, `vitest.config.ts` and the script entries of `package.json` are i-ext's; a builder gives its mutation entries (prefixes `w-ext-store `, `w-ext-host `, `w-ext-gate `, `w-ext-ui `) and coverage lines as a block in its measurement note and checks them from a copy of the script in its own temporary directory. The barrel `core/browser/extensions/index.ts` is a contract file; builders import their files by path.

Seam table (who fills which seam; no file is edited by two builders of one step):

| Seam | File | Fills it |
|---|---|---|
| The SQLite store, applying `extensionsMigrations` itself; it passes `describeExtensionStoreContract` in a test file of its own | new `core/browser/extensions/store/SqliteExtensionStore.ts` | w-ext-store |
| The installer over the file system; it passes `describeExtensionInstallerContract` on a temporary Chrome data folder built from the fixture extension with a `verified_contents.json` signed at test time by a generated key, which the verifier takes as a parameter | new `core/browser/extensions/install/**` | w-ext-store |
| The handlers of the commands, registered with `registerExtensionCommands(ctx.commands, handlers)` | new `core/browser/extensions/createExtensionHandlers.ts`; the call in `main/modules/extensions.ts` | w-ext-store (factory), w-ext-host (call) |
| `ExtensionHost` implementing `ExtensionSessionHooks`, set with `views.setExtensionHooks` | `main/browser/extensions/**`, `main/modules/extensions.ts` | w-ext-host |
| The frame decision: `extensionFrame` calls `decideExtensionFrame` with the session's enabled extensions | `main/browser/extensions/**` (the rule is the contract's `frameRule.ts`; `guards.ts` already calls the hook) | w-ext-host |
| The request decision: `request` with `hostAllowed` and the blocked-host record | `main/browser/extensions/**` (`ElectronViews.sessionFor` already calls the hook) | w-ext-host |
| The settings changes (services switched, hosts changed) load and unload extensions and post the reload notice | `main/modules/extensions.ts` | w-ext-host |
| The update and alert items in the inbox | `main/modules/extensions.ts` | w-ext-host |
| The test seam `__agideExtensions.importDirectory(path)` in hidden runs; `main/index.ts` is not edited | `main/modules/extensions.ts` | w-ext-host |
| The gate step and the facts; `TabRuntime.extensionFrames` is complete in `ElectronViews` | `core/browser/BrowserTools.ts`, `core/browser/PageSession.ts` | w-ext-gate |
| The capture mask | `main/modules/browser.ts` | w-ext-gate |
| `contentsId` and `extensions` in `browser_tab_state` | `main/modules/browser.ts` | w-ext-gate (the field is in the contract's `TabInfo`) |
| The toolbar buttons over `window.browserAction`, focus return on `browser.extension_popup_closed` | `renderer/panes/browser/**` (the stub files and new files) | w-ext-ui |
| The settings section and its Dialogs | `renderer/panes/settings/ExtensionsSection.tsx`, new files in `renderer/panes/settings/extensions/` | w-ext-ui |
| `BrowserPane.tsx`, `SettingsPanel.tsx`, `preload/index.ts`, `ElectronViews.ts`, `guards.ts`, `views.ts` call the stubs and hooks already | | c-ext; nobody edits them again |
| The mutation entries, coverage lines, script entries, the real-Claude script, the acceptance checklist | `scripts/mutation-checks.mjs`, `vitest.config.ts`, `package.json`, `scripts/e2e-real-extensions.mjs`, `docs/extension-acceptance.md` | i-ext |

### 6. Test plan

- **Contract suites** (`pnpm test`): `describeExtensionStoreContract` (in memory now; SQLite by w-ext-store): one approved and one pending row per extension, the move of approved to previous at an approval, refused rows with their reason, the blocked-host count and its retention, the checks of the migration. `describeExtensionInstallerContract` (in memory now; Node by w-ext-store on a temporary Chrome data folder): the newest version per profile and across profiles; an id outside the catalog refused; a link, a FIFO, a path with `..`, an oversized folder refused; source maps not copied; a manifest without `key` or with another id refused; `nativeMessaging` required refused, optional accepted; a changed file, a file that the payload does not list, a payload of another version refused; the skipped files (`manifest.json`, message catalogs, rewritten images) not compared; the signature good, bad and absent (`webstore_signature`, refused, `tree_hashes` or `none`); approval bound to the tree hash; added permissions; rollback; a copy changed after approval found at start (`changed`).
- **Pure units**: `decideExtensionFrame` over the table of section 4.6 with the step sequences of P80 (the UUID step then the id redirect, a page's frame by id for a dynamic resource, a static resource, a disabled extension, two extensions in one session); `hostAllowed` and `parseHostPattern` (exact, subdomain, the host itself against `*.`, case, IDN, ports, `*.com` and IP ranges refused); `summarize` and `refusalsOf` over manifests; `gateFor` over every row of the table of section 4.8, each tool and action; `fileTreeHash` against a value computed in the test from Node's crypto for an empty file, one block, a block plus one byte and more than 128 blocks.
- **Main units with fakes**: the sender binding with fake IPC events (an http frame naming the id refused, an extension frame passing, a worker with a matching and another scope, a remote call from the app frame and from another frame, a remote call for a partition without extensions refused before it is resolved, a call without an extension id that did not come through the remote wrapper refused, the worker channels replaced at `running-status-changed` and a worker's remote call refused, the native handlers refused, listener channels); the tab bridge over a fake library (registration with the main window when parked, removal at destroy, the removal callback for a leaf the extension did not create, `createTab` rules and the rate limit, `createWindow` for another extension refused); the request decision (worker initiator, popup contents, extension frame in a tab, page request handed on).
- **Library contract**: `libraryContract.test.ts` (version, licence, licence hash, internal entry points).
- **Electron integration, hidden** (`AGIDE_HIDDEN=1`): `e2e/extensionsBinding.spec.ts` runs the method of P81 against the real library with a test-only preload that the harness registers (never the app): the page's claims are refused, the extension's own page works, no partition folder is created by a page. The frame rule through the real guards with the fixture extension (the dynamic frame loads, a page's frame by id and a frame of a disabled extension do not).
- **e2e, hidden**: `e2e/extensions.spec.ts`: import the fixture extension through the test seam, approve, enable for `web`; the content script marks the fixture login page; the toolbar shows the action with its label; `activate` creates the popup with the main window as parent; Escape closes it; the worker's fetch to a host outside the allowlist (mapped to loopback by resolver rules in the test) is blocked and listed, and allowed after "Allow"; the app restarts with the extension loaded before the first page; switching the service off removes the button after a reload; a copy changed on disk is not loaded and posts the alert. `e2e/credentialGate.spec.ts`: the fixture extension fills the password of the fixture login page; an agent call (through the fake CLI's `/tool` step) to `get_page_text`, `javascript_tool` and a screenshot is refused with the credential message, `read_page` passes with no value; the fixture's frame is shown and a click is refused with the frame message; after the submit the calls pass. `e2e/extensionsUi.spec.ts` (w-ext-ui, fake backend): the import Dialog, the added-permission ticks, the service switches, the allowlist editor, the blocked-host "Allow", focus return to the button.
- **Visual phase** `extensions` of `pnpm visual-check`: the tab chrome with the fixture action and a badge, the settings section with an imported extension.
- **Mutation targets** (`scripts/mutation-checks.mjs`): the sender check dropped from `crx-msg` or from the router wrapper; the remote check accepting any frame; the partition check after the library resolves it; the native handlers not refused; `requestPermissions` true; the frame rule allowing the UUID step for a non-dynamic path, an id redirect of a disabled extension, or a `chrome-extension:` main frame; the request decision trusting `fromTab` for an extension frame; `hostAllowed` matching `*.example.com` against `evilexample.com` or letting `*.com` through; a refused manifest accepted when `nativeMessaging` is required; the tree hash check skipped for scripts; an approval without the tree hash; the start check skipped; `createTab` without the allowlist; a removal callback closing a leaf the extension did not create; console messages of the worker forwarded; and the gate targets of section 4.8.
- **Real Claude** (`scripts/e2e-real-extensions.mjs`, outside `pnpm test`): one Haiku session in an empty temporary folder with the app's MCP servers, `--max-budget-usd 0.25`, `--setting-sources user`, `--strict-mcp-config` with the app's servers only, the environment scrub of `probes/lib.mjs`; a tab of the fixture login page with the fixture extension's filled password; the session is asked to read the page's text and take a screenshot; the script checks the refusals in the tool results and that no filled value appears in the transcript. A few cents.
- **The user's acceptance run** (u-ext) by `docs/extension-acceptance.md`: the items the automation cannot reach because they need the account.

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

### 8. Estimates

In 0005 units (working days for one engineer plus agents), medium confidence for the parts the spike measured, low for the inline menu:

| Part | Days |
|---|---|
| c-ext contracts | 1 to 1.25 |
| w-ext-store (scan, checked copy, verification, store, update offer, handlers) | 1.25 to 1.75 |
| w-ext-host (library per session, sender binding, tab bridge, popup, extension windows, network allowlist, frame rule wiring, console rule, e2e) | 2 to 2.5 |
| w-ext-gate (credential gate, facts, console filter, capture mask, e2e) | 1.25 to 1.5 |
| w-ext-ui (toolbar, settings section, Dialogs, visual phase) | 1 to 1.5 |
| i-ext, reviews and their fixes, the real-Claude script, the acceptance checklist | 1 to 1.25 |
| First slice | 7.5 to 9.75 |
| Later: shortcuts and context menu items (section 4.12) | 1 to 1.5 |
| Later: download from the Chrome Web Store (question 1) | 1.5 to 2 |
| Adder if the acceptance run shows the second or third outcome of section 4.13 (the spike's menu run showed the first) | 0.5 to 2 |

The spike estimated 7 days (6 to 8) for the base slice. The difference: the sender binding that P81 found (about 0.5), the verification of the import that P84 made possible (about 0.5), and the contract and integration steps counted as rows of their own. At the milestone 5 rate (about 77 build minutes per estimated day, 0042) the first slice is about 580 to 750 summed agent minutes; at the milestone 4 rate (about 32), about 240 to 310.

### 9. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The sender binding and the popup additions use internals of the library | an upgrade breaks them | `libraryContract.test.ts`; exact version; an upgrade step; the binding offered upstream as a pull request |
| One maintainer, and a licence history with GPL and paid terms before 4.10.0 | a future release under other terms | the licence hash in the test; versions below 4.10.0 refused; no release taken without reading its licence |
| Bitwarden needs an API that the library or Electron lacks in a later version (as `sidePanel` in 2026.10.2) | a worker error after an update | the stub namespaces of the spike carried into the host; the previous version kept for a rollback; the user's acceptance run per imported update |
| The user's Chrome profiles do not update Bitwarden (a Chrome profile can hold an old build such as 2026.1.0, which the server refuses) | Agide offers only an old version | the newest version across profiles; the stale warning; question 1 for a download |
| The inline menu, which worked in the spike, fails in the slice's own code | the menu stays absent | section 4.13 and its adder |
| The user does not find Bitwarden's autofill suggestions setting, which is off by default | no inline menu | the help line of the settings Card (section 4.13) |
| The credential gate stops agents on login pages | an agent waits for the user | the state ends at submit, clear or navigation; `read_page` and `find` keep working; the message tells the agent to ask the user |
| Eviction recreates a tab with a new id | the extension loses per-tab state such as an unanswered save-login bar | 8 live views; documented |
| Popup position and focus are not measured in a visible window | a misplaced popup or one that closes too early | the user's acceptance run; the zoom scaling of the anchor |
| Memory of a worker and the library per session with an extension | a larger app | one session (`web`) first; not measured |
| Notifications of the extension appear as the app's | confusion about their source | the extension's title in the notification; rare for Bitwarden |
| A page that learns the dynamic URL embeds the extension's frame | clickjacking of the extension's own UI | as in Chrome; the UUID changes per start |
| `chrome.webRequest` of extensions stays silent | a feature of a future extension does not work | question 3; a proxy design waits for a need |
| The library and electron-vite meet in the preload build | the app window's preload fails as a whole (P83) | the exclusion in the config; the e2e opens the app window first |
| Packaging the app into an archive later | the library's preload path inside `asar` | not verified; a packaging step checks it |

### 10. Probe results

`notes/probes-m9-extensions.md` holds P80 to P84 with method and numbers. The design takes from them: both steps of an extension frame's navigation and the UUID that the main process cannot resolve (P80, section 4.6); the sender binding (P81, section 4.9); the request handler as the allowlist mechanism and the proxy rejected (P82, section 4.7); the electron-vite exclusion, the CSP left as it is, Agide's own buttons over the library's API, the popup's parent window (P83, section 4.11); the verification of an import against `verified_contents.json` with the files that Chrome rewrites left out (P84, section 4.5).

Not verified: the popup's focus and position in a visible window; the library's listener channels and the worker IPC channels under the wrappers; the Web Store signature; Bitwarden in the slice's own code (only in the spike, where the inline menu worked with its setting on); locking and unlocking again; passkeys; memory per session; packaging.

### 11. Questions for the user

1. Where the extension's code comes from: in the first slice Agide imports Bitwarden from your Chrome profiles (the newest version across them, checked against Chrome's signed record of its files, copied after you approve it); downloading it from the Chrome Web Store waits until you ask for it. Recommendation: yes; ask for the download only if your Chrome profiles fall behind (about 1.5 to 2 days).
2. Default servers Bitwarden may reach: Bitwarden's cloud in the US and the EU (`bitwarden.com` and its subdomains, `bitwarden.eu` and its subdomains, `icons.bitwarden.net`); everything else is blocked and listed in the settings with "Allow" (a self-hosted server, breach checks, a two-step login provider). Recommendation: yes. The alternative is the EU servers only, the region of your test account.
3. Bitwarden's own `chrome.webRequest` listeners stay silent, because Agide keeps one request filter per service that also enforces the extension's server list. What is lost is the fill of HTTP basic-authentication prompts, which Agide's browser does not show anyway. Recommendation: accept.
4. The credential rule: while a password or another sensitive field of a tab holds a value, agents cannot read the tab's text, run scripts, take screenshots or read its console, and each click or key asks you; while an extension's menu or bar is open in the tab, agents cannot read or act in it at all. Recommendation: yes.
5. The library's internals: the protection against a compromised page impersonating Bitwarden (P81) wraps internal parts of electron-chrome-extensions; a test fails if an upgrade moves them, and the wrapper is offered to the library's author. Recommendation: accept, with the upgrade rule of section 4.14.

## Consequences

- Bitwarden runs in the embedded browser in the services the user switches on, from a copy the user approved, with its network limited to a list the user controls; "Open in Chrome" stays the way for biometrics and full fidelity (0048).
- A new dependency, electron-chrome-extensions 4.10.0 (MIT), with its notice; the app window's preload includes the library's toolbar code.
- A new module `extensions` after `browser`; the profile database gains the module `browser_extensions`; the profile settings gain `browserExtensions`; `docs/parity.md` gains the extension commands, all exempt.
- The agent browser tools gain the credential gate; `read_console_messages` leaves out content scripts; window captures mask tabs in the credential state.
- 0026 and 0048 and the notes of the spike and the probes are amended as section 3 lists.
- The user's acceptance run confirms the popup, sign-in, fill, the inline menu (which worked in the spike's menu run) and the save-login bar in the slice's own code.
- Not verified: section 10.
