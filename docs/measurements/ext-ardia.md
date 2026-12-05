# Ardia as a second source, and the monitor (ext-ardia)

The step after answer W1 of record 0049: the download from the Chrome Web Store is taken out, and the import and the update offers come from the Chrome and Ardia profiles, which Agide watches (section 4.5a).

## Removed (phase 1)

- `webStore.ts`, `InMemoryWebStoreDownloader.ts`, `webStoreDownloaderContract.ts` and their tests; the types `WebStoreDownloader`, `WebStoreUpdate` and `WebStoreCheck`; the downloader seam and `webStoreCheck` of the installer interfaces and both installers.
- The commands `browser_extension_download`, `browser_extension_download_cancel` and `browser_extension_web_store_check` with their input schemas and the progress event of the download; `docs/parity.md` is regenerated.
- The setting `checkWebStoreAtStart`; the source kind `web_store` in the types, the schemas and the extensions migration, which is edited in place (its `source_kind` CHECK and the `package_sha256` column with its CHECKs).
- The Web Store block of the installer contract, the renderer's Web Store strings and branches, the exports of the barrel, the mutation entries of the download, and the helpers that served only the download in `treeHash.ts`, `checkVersion.ts` and `verifiedContents.ts`.
- Kept: the `webstore_signature` check of `_metadata/verified_contents.json`, which Chrome and Ardia both write, and the other checks of a copy.

## Built (phase 2)

- `profileBrowsers.ts`: the browsers (`chrome`, `ardia`), their names, the source kind of each (`chrome_profile`, `ardia_profile`) and the data folder type `BrowserRoot { browser, dir }`.
- `install/browserProfiles.ts` (was `chromeProfiles.ts`): `scanBrowserProfiles({ roots, catalog })` reads each root that is a real directory; a missing root, a link or a file is skipped, and one odd profile does not hide the others. `findVersionFolder` takes the root of the requested browser and checks that the root is a real directory. `defaultChromeDataDir` and `defaultArdiaDataDir(appData)` = `join(appData, 'com.ardia.browser', 'Chromium')`. The fixture builder is `install/browserFolderFixture.ts` (`NodeBrowserData`, one folder per browser, `Local State` per browser).
- `updateOffers.ts`: the order of the candidates (the higher version, then the folder written later, then Chrome before Ardia, then the profile folder name), the offer of a candidate, `bestOffer` (the newest offer that is newer than the approved version and newer than the version waiting for approval) and `newerOffers`. A scan takes a ticket from its offer source when it starts and hands it back with its candidates; a result whose ticket is older than the last one applied is ignored, so two scans that end out of order leave the newer result (`ScanTickets`). `LatestOffers` keeps the offers of the last scan for the handlers when no monitor is given.
- `ImportCandidate.browser`; an import request names the browser, the profile folder and the version; a stored row's source is `{ kind: 'chrome_profile' | 'ardia_profile', profile, writtenAt }`; the migration CHECK allows `ardia_profile` and requires a profile for both profile kinds. Both stores map the kinds alike. A version that a browser lacks is refused with "Chrome has no such version of the extension." or "Ardia has no such version of the extension."
- Settings: `scanChromeAtStart` became `scanBrowsersAtStart` (stored key too). No profile holds the old key: no path of the app has written it, and the strict settings schema refuses it. `scanIntervalMinutes` is a whole number from 0 to 1440 (one day), 60 by default; 0 turns the timer off.
- `main/browser/extensions/updateMonitor.ts`: the offers of the last scan and one inbox item per imported extension, the item of the best offer. Each change sweeps the open update items that the inbox lists (`openKeys`: open `status` items of origin `browser:extension` whose dedupe key starts with `browser-extension-update:`), those of earlier runs included. The monitor looks at the browsers once a scan gave candidates, or once the checks at start ran with `scanBrowsersAtStart` on. Before that, the sweep resolves only the items of extensions that are no longer imported, read from the key by `extensionIdOfUpdateKey` in `startNotices.ts`, and posts nothing. After that, an item that is not the one of a current best offer is resolved with `superseded`, so an older version, a version that is imported or no longer found, and an extension that is removed lose their items; then a best offer without an open item is posted. Each extension resolves before it posts, so the inbox never shows two of its update items. A key that `updateKey` did not make is left alone. A resolved item is not posted again while its version stays the best offer of the run; a version that is found again after a scan lost it is offered again, and so is a version that is still the best offer at the next start with the start scan on (with it off, at the first scan). A post that the inbox refuses is tried again at the next change. A resolve that fails holds back the new item of that extension, and the next sweep tries again; a sweep that cannot list the inbox posts and resolves nothing. The module logs both failures. The timer is an unref'd `setTimeout` of `scanIntervalMinutes`, restarted when a save holds the minutes and cleared at dispose; it scans only while the store has a row, a timer that comes due while a scan of the timer runs waits for the next interval, and a failed scan is logged and keeps the offers and the timer. The text is "Bitwarden <version> is in your Chrome profile <name>. Import it?" or the same with Ardia.
- `main/modules/extensions.ts`: default roots are the user's Chrome and Ardia folders in a normal Electron run, and `chrome-data` and `ardia-data` under the data directory in hidden runs and outside Electron; `init` takes `{ roots }` for tests. The checks at start hand their offers to the monitor; every change event of the handlers makes the monitor bring the items in line.
- Handlers: `browser_extensions_state` answers `{ extensions, monitor }`; the scan hands its candidates to the monitor; the UI-only command `browser_extensions_set_monitor` takes either setting or both, keeps a setting it is not given, and restarts the timer only when the input holds the minutes.
- Renderer: the Find button "Find in Chrome and Ardia", the card button "Check Chrome and Ardia for updates", the Browser and Profile columns of the table, "from Ardia profile <name>" in the import Dialog, the offer line, the stale line, the empty state, the help line, and `MonitorSettings.tsx` (a Switch for the scan at start and a field for the minutes that saves on blur and on Enter; each sends only its own setting, so a save that has not been read back yet is not undone by the other control). The section calls the scan once when it opens and reads the state after it. `useExtensionsState` clears its running read in the same step as its last look at `again`, so a change that arrives after that look starts a new read.
- Tests on fixtures in temporary folders: the scan over two roots, the import from an Ardia root over disk, the store round trip and the migration CHECKs of `ardia_profile`, the monitor with fake timers, the item text per browser, the settings bounds, the module and the module graph, and the e2e of an Ardia import (`e2e/extensions.spec.ts`) and of the new strings and controls (`e2e/extensionsUi.spec.ts`). The installer contract runs its scan, import and start blocks for both browsers.

## Decisions that differ from the brief or from 0049

- Record 0049 has a table "ext-ardia" in its differences of the builder steps: links and files as roots are skipped, the roots of hidden runs, the timer only while a row exists and the bound of 1440 minutes, the scan of the opening as a command, the item's resolutions, the order of two finds of one version, and the monitor command.
- Offers stay inbox items of kind `status`, as w-ext-host built them; the inbox has no `update` kind.
- The section scans with the command on mount; the state read does not scan.
- The update items are swept against the inbox at each change, so items of an earlier run resolve too; `posted` keeps a run from posting an item again that was resolved in that run.
- Until the browsers were looked at, the sweep keeps the items of imported extensions, so a start with the start scan off does not resolve items that a scan would keep.
- A resolve that fails holds back the new item of its extension, and a failed read of the inbox skips the sweep.
- A save of the switch alone does not restart the timer, so it does not postpone the next scan.
- An offer must be newer than the version that waits for approval, not only different from it.
- `browser_extensions_set_monitor` takes partial input: at least one of the two settings, each checked as before.
- Scans carry tickets, and the timer does not start a scan while one of its own runs.

## Mutation entries

Every entry below was run from a copy of the script in a scratch folder with `docker-mutate.sh`, each with its own test files, and each ended with failed tests (killed); none was broken. The ones that survived a first run (the offers of `updateOffers.ts`, the change events and a failing resolve in the module, the guard of the opening scan) each got a test (`updateOffers.test.ts`, module tests, and a strict-mode opening test of the section) and were killed in a second run.

Changed entries (retargeted to the renamed files, the new names of the settings and the code that moved to `updateOffers.ts`): the `c-ext settings`, `c-ext migration` and `c-ext installer` entries of the scan, the start checks and the missing version; the `w-ext-store scan` and `find` entries, now on `browserProfiles.ts` with the test set `W_EXT_STORE_BROWSER_PROFILES`; the `w-ext-store installer` and `handlers` entries of the offers; `w-ext-store notice: a damaged row gets no alert of its own`; `w-ext-host notices: an offer is keyed by its source`; `w-ext-host module: a refused inbox item fails the checks`; the `w-ext-ui` entries of the profile text, the candidates table, the changed-copy texts and the fake backend; `i-ext handlers: the settings resolve over the program catalog only`. `w-ext-store installer: an offer is made for the approved version` is gone: `w-ext-store handlers: the approved version is offered again` covers the same line.

Entries of the fix round: the sweep of open items (not read, not swept, an open item posted again, an item the user resolved posted again, every open item of the extensions counted as an update item), the pending-version rule, the tickets (an older scan replaces a newer one, the monitor does not check the ticket, the handler takes the ticket after the scan), the running scan (a due timer scans during a scan, the flag stays set), and the partial command (no setting at all, a missing switch stored as on, each control sending the value of the other). `w-ext-ardia monitor: the item of a removed extension stays` is gone, since the sweep entries cover removal; the entries whose code changed in this round were moved to the new lines and run again.

New entries: `c-ext migration: an Ardia import is not a source`, `c-ext settings: the default interval is 61 minutes`, and the block with the prefix `w-ext-ardia`: the schemas (interval bound, browser required), the scan (only the first root, the browser of a candidate, a linked root in the scan and in the find, Ardia's folder), the order (Ardia before Chrome), the installers (the request's browser, the source kind per browser, the refusal text per browser), the handlers (candidates to the monitor, the settings command, the state's monitor), the monitor (the interval in minutes, unref, the interval 0, dispose, a new interval, a failed scan, no rows, the resolutions, a refused post, the start offers, a removed extension, the scan before), the notices (the browser and the profile name in the text), the module (the timer at init, the settings change, the change events, dispose, the start offers, a failing resolve), the section (the opening scan, strict mode) and the monitor settings (the bound, a fraction, an unchanged value, Enter, the Switch).

Entries of the second fix round: the guard of a sweep before the browsers were looked at, the removal of an extension before that, the parser of the key (no check of the id, of the prefix, or of the colon), the order of resolve and post, the `snoozed` state of the inbox read, the origin filter, the skip after a failed resolve, the skip after a failed read of the inbox, the start scan switch that marks the start as a look, and the restart of the timer on a switch-only save. The entries whose code changed in this round were moved to the new lines and run again.

## Coverage and thresholds

Measured over the extension tests (host, v8), each line statements / branches / functions / lines:

- `src/core/browser/extensions/**`: 99.74 / 97.81 / 100 / 100
- `src/core/browser/extensions/install/**`: 100 / 99.11 / 100 / 100
- `src/core/browser/extensions/store/**`: 99.18 / 96.55 / 100 / 100
- `src/core/browser/extensions/createExtensionHandlers.ts`: 100 / 100 / 100 / 100
- `src/main/browser/extensions/**`: 96.74 / 93.42 / 94.61 / 98
- the renderer line of the extensions: 99.33 / 96.48 / 100 / 100

Thresholds raised to: core extensions 99 / 97 / 99 / 99, store 98 / 96 / 99 / 99, main extensions 96 / 93 / 94 / 97, renderer 99 / 96 / 99 / 99; the install and handler lines stay. The coverage exclude names `browserFolderFixture.ts`.

In the container, over the same test files: the directory rows read `core/browser/extensions` 99.66 / 97.34 / 100 / 100, `install` 100 / 99.1 / 100 / 100, `store` 99.18 / 96.55 / 100 / 100, `main/browser/extensions` 96.85 / 93.76 / 94.67 / 98.06 (`updateMonitor.ts` and `startNotices.ts` at 100), `renderer/panes/browser/extensions` 98.05 / 95.09 / 100 / 100 and `renderer/panes/settings/extensions` 100 / 96.21 / 100 / 100, and no threshold of an extension line failed.

## Gate

- `pnpm typecheck`: exit 0.
- `pnpm parity`: exit 0; `docs/parity.md` loses the download rows and gains `browser_extensions_set_monitor`.
- `pnpm check:colours`: exit 0. Hygiene: exit 0.
- The touched vitest files on the host: exit 0.
- Container run of `src/core/browser/extensions src/main/browser/extensions src/main/modules/extensions.test.ts src/main/modules/extensionsModuleGraph.test.ts src/renderer/panes/settings src/renderer/panes/browser` with coverage: exit 0, every test passed, and no threshold of an extension line failed. The thresholds of the whole app fail in a run of these paths only, as they did before.
- `electron-vite build`: exit 0.
- Hidden e2e of extensions and extensionsUi: exit 0, all passed. extensionsBinding and credentialGate passed in an earlier round.

## Known limits

- The timer does not scan before the first import, so an Ardia profile that holds Bitwarden is found by the section's scan or the Find button, not by the timer.
- The scan reads folder names only, so a version folder that the browser has half written can be offered; the import then refuses it by its checks.
- A profile renamed in the browser keeps its old name in an open item until the next scan.
- The key of an item is the id and the version, so an open item keeps the profile of the scan that posted it when the same version is later found first in another profile.
- An item the user resolved is not posted again while its version stays the best offer of the run. The next start with the start scan on offers a version that is still newer again, with the start scan off the first scan does, and a version that a scan lost and finds again is offered again.
- With the start scan off, an open item of an imported extension stays until the first scan, even when its version is gone.

## Open questions

- Whether the timer should also look while nothing is imported, to offer a first import.
