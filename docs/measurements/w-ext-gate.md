# Credential gate (w-ext-gate)

Start: 2026-12-05T04:13:46Z
End: 2026-12-05T04:39:50Z
Fix round 1 start: 2026-12-05T04:57:24Z
Fix round 1 end: 2026-12-05T05:49:52Z
Fix round 2 start: 2026-12-05T06:00:19Z
Fix round 2 end: 2026-12-05T06:13:17Z
Fix round 4 (capture regression) start: 2026-12-05T12:56:19Z
Fix round 4 (capture regression) end: 2026-12-05T13:01:56Z

## Work

The builder step w-ext-gate of record 0049: the credential gate of section 4.8 in the agent browser tools, the facts it decides on, the console filter of section 4.9, the names `password`, `passwd` and `pwd`, the mask of the window capture, the fields `contentsId` and `extensions` of `browser_tab_state` from the seam table of section 5, and `e2e/credentialGate.spec.ts`. The gate decides with `gateFor` and `CREDENTIAL_MESSAGES` of the contract (`core/browser/extensions/credentialGate.ts`), which is unchanged.

- `core/browser/BrowserTools.ts`: a gate step for every agent call of `get_page_text`, `javascript_tool`, `read_console_messages`, `computer`, `form_input`, `read_page`, `find` and `surfaces_observe`. Each tool runs it with the call as the table of section 4.8 names it: `surfaces_observe` as `{ tool: 'surfaces_observe', kind }`, `computer` with its action. A call that `gateFor` passes under the worst facts (a value and a frame) reads no facts. A refusal throws the record's message as a `failed` command error and is logged as `refused_credential` with the kind of the call, origin only and no size. Items of `browser_batch` run through the same tool methods, so each item is gated with the facts at that item. Calls of the user (`ui` callers) are not gated.
- Acting calls (`actingChecks`): a site that refuses refuses first, before any fact is read; then the gate reads the facts before any question, so a refused call asks nothing; an `ask` of the gate asks the user whatever grant the site holds, on every call, and its answer keeps no grant. After every question, the site's or the gate's, the facts are read again: a frame that opened meanwhile refuses the call, and a value filled during the site's question asks the gate's question as well. The gate's question is not asked twice for one call; after the gate's question that follows a site question, the facts are read once more, for a refusal only. A site question and a gate question at the same time are one question.
- `ApprovalRequest` has `grantable` and `appNote`. The site's question and `navigate` set `grantable: true`; the gate's question sets `grantable: false` and puts "The tab holds a password or another sensitive value." in `appNote`. `summary` is the agent's own text only.
- `BrowserTools.captureMasked(leafId, waitMs)`: whether the window capture masks a tab, by `gateFor({ tool: 'window_capture' }, facts)`. A leaf the module did not record is masked. A view that never started a load (`TabInfo.url` is `about:blank` and `TabInfo.committed` is not true) is not masked by the gate and is not attached for facts: the capture waits for it or names it unavailable. For every other view, a loading one and a committed `about:blank` page included, the facts must come within `waitMs` (`CAPTURE_FACTS_MS`, 500 ms, inside the capture's own wait of 1500 ms); a read that fails or comes later masks the tab. A late read keeps running in the background and its answer is dropped.
- `core/browser/PageSession.ts`: `hasSensitiveValue()` reads the main frame from `Page.getFrameTree`, makes an isolated world in it with `Page.createIsolatedWorld` (world name `agide-credential-facts`) and runs the presence script there with `Runtime.evaluate` and that `contextId`. Only a plain `false` answers false; a missing frame or world id, a throw, a script exception or any other value answers true. An open dialog throws `DialogOpenError` before any script runs, as the tools do. The read is bounded by `factsTimeoutMs` (5 s by default, an option of the session as `loadTimeoutMs` is); a read that takes longer answers true. `extensionFrames` comes from `TabRuntime.extensionFrames`, 0 when the runtime has no frame tree.
- Console filter in `PageSession`: the session keeps the ids of execution contexts that `Runtime.executionContextCreated` reports with `auxData.isDefault` true, forgets them on `executionContextDestroyed` and `executionContextsCleared`, and keeps a console message or exception only when its context is one of them. Messages of isolated worlds (content scripts), of a context the session was not told about and without a context id are left out.
- `core/browser/secretValues.ts`: the scan of the page is one body of statements shared by `secretValuesScript` (the values, for masking) and the new `sensitiveValueScript` (a boolean, for the fact). The presence script returns no value of a field and skips `input` elements of type `hidden`, except those whose name holds a password name (`PASSWORD_NAMES` in `redaction.ts`: `password`, `passwd`, `pwd`, `passcode`) as a whole word, split by the same `WORD_BREAKS`; the masking script keeps every hidden input. The script gets `PASSWORD_NAMES` as data, so the list has one source.
- `core/browser/redaction.ts`: `password`, `passwd` and `pwd` in `DEFAULT_SENSITIVE_NAMES`, and `WHOLE_WORD_NAMES` with these names. These match only as a whole word of the name or the id. `nameWords` splits at every character that is not a letter or a digit and at the `WORD_BREAKS`: between a lower-case letter or a digit and an upper-case letter, between a letter and a digit, and before the last capital of a run that a lower-case letter follows. The older names keep matching anywhere in the name or id. The page scan applies the same rule, with the same `WORD_BREAKS` source, on the raw attribute values.
- `main/modules/browser.ts`: the capture overlay first lists the shown views without reading pixels (`visibleViews(false)`), reads the facts of those that are otherwise shared, and treats a tab whose facts refuse a screenshot like one with observation off, so its pixels are not read and it is drawn as "not shared". `browser_tab_state` gains `contentsId` (from `TabInfo.contentsId`) and `extensions: { id, title }[]`: the extensions of the state command `browser_extensions_state` that have an approved version, are not changed on disk and are switched on for the tab's service. The browser module starts before the extensions module, so it asks the command at the time of the call; a missing or failing command lists none. `browser_open_in_chrome` sets `grantable: true`. `browser_answer_approval` refuses `session` and `always` with `invalid_input` when the request is not grantable, and leaves the request open; it does not map them to once, so a wrong answer is visible. The inbox payload carries `appNote` (or null) and `grantable` beside the agent's `summary`.
- `renderer/panes/browser/model.ts`: `BrowserApproval` has `grantable` and `appNote`. `ApprovalBar.tsx`: the More menu is not shown when `grantable` is false; the app note comes first, in `<strong>`; the agent's summary is in `<q>`, so the browser shows it in quotation marks as the agent's words. No CSS changed.
- The inbox card (`renderer/panes/inbox/ItemCard.tsx`, not changed) offers only Deny and Allow once for a browser approval and shows no summary of its own, so it needs no change; the payload fields are there for any later view.
- `e2e/browser.spec.ts`: the fixture's password field has no value, and the script-masking assertions of the first test are gone (that case is now the gate's refusal, in `e2e/credentialGate.spec.ts`). Assertions that only held because of the value (`read_page` does not show it, the access log does not hold it) were removed with it. The `form_input` "the user must type this" check stays: it follows the field's type.
- `e2e/credentialGate.spec.ts`: the cases described under "The e2e spec".

## How a later builder handles `gif_creator`

`gif_creator` is a `content` tool in `GATE_TABLE`, so a call of it is refused while a credential or a frame is there. A per-call gate does not cover a recording: a recording started on a plain page keeps taking frames after a password is filled or an extension frame opens. The builder that hosts `gif_creator` (its status is `later` in `BROWSER_TOOL_STATUS`, and the dispatch answers "not available in Agide yet") must:

1. gate `start_recording` and `export` like any call (`gateFor({ tool: 'gif_creator', action })`);
2. read the facts before each frame it keeps, with `BrowserTools.captureMasked(leafId)` or the same facts through a method of its own, and when they refuse a screenshot, drop the frame and stop the recording with the record's message, logged as `refused_credential` with kind `screenshot`;
3. keep the frames taken while the page was plain (they hold no value) and take none while the facts refuse;
4. add mutation entries for "a recording keeps its frames while a credential is there" and "the per-frame check skipped".

## The e2e spec

`e2e/credentialGate.spec.ts` was written and typechecked; it was not run (the brief keeps `pnpm build` and the e2e run with the coordinator). Run it after `pnpm build` with `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/credentialGate.spec.ts`. The agent's calls go through the session's own MCP servers (the `agide-browser` and `app` entries of the launch's `--mcp-config`), as `e2e/browser.spec.ts` does.

- Case 1 needs only this step. A loopback login page fills its password from a script of the page (a SHA-256 of a fixed phrase, derived in the page and in the test). It checks that `get_page_text`, `javascript_tool`, a screenshot, `read_console_messages` and `surfaces_observe` text and screenshot answer `failed: <credential message>`; that `read_page` passes; that a click on the submit button asks the user (on loopback, where a click needs no question otherwise), a denied click does not send the form and an allowed one does; that the calls pass after the submit; and that the filled value is in no tool answer and not in the access log.
- Case 2 needs w-ext-host. It imports the fixture extension through the test seam `__agideExtensions.importDirectory(path)` in the main process, approves it with `browser_extension_approve` and switches it on for `web`; it checks `contentsId` and `extensions` in `browser_tab_state`; it opens the popup with `window.browserAction.activate` from the app window and clicks its buttons: after "Fill the password" `get_page_text` is refused with the credential message, after "Show the frame" a click and a screenshot are refused with the frame message and `read_page` passes; after the frame is hidden and the form is sent from the main process, the calls pass. The shape of the seam's answer is not fixed by the record: the case accepts an `ExtensionVersion` or `{ version: ExtensionVersion }`, and fails with a sentence when the seam is missing.

The e2e specs typecheck with `tsconfig.node.json` (lib ES2023, no DOM), which `pnpm typecheck` runs. Code inside `page.evaluate` reaches the window through `globalThis` with a cast, as `e2e/browser.spec.ts` does. An editor report "Cannot find name 'window'" at line 228 came from an earlier text of the spec; the current spec has no `window` identifier (line 228 holds the event name `'window'` of `waitForEvent`), and `tsc -p tsconfig.node.json` reports no error in it.

## Differences from the record

Section 12 of the record must say each of these.

| Item | Record | Built | Reason |
|---|---|---|---|
| Order of the gate step | between the site check and the run (0026 section 3 as amended) | for an acting call: the site's refusal, then the gate, then the question, then the gate again after every question; for a reading call, after the observation check and before the run | a call that the gate refuses must not ask the user first, and the gate's `ask` must make the site's question happen when the site has a grant; the facts can change while the user decides |
| The gate's `ask` and the site's question | not said | one question when the site and the gate ask; its answer keeps no grant; the bar offers only Deny and Allow once for it, and the app's note is shown apart from the agent's summary | a second question for one click would ask the same thing again; a button that offers a grant the app does not keep misleads |
| Words of the new names | "as whole words of the name or id" | a word ends at any character that is not a letter or a digit, at a lower-to-upper case change, between a letter and a digit, and before the last capital of a run followed by a lower-case letter; `newPassword`, `login-pwd`, `user[passwd]`, `password2`, `pwd1`, `PWDField`, `PASSWORD_CONFIRMATION` match, `passwordless`, `pwdless`, `compassword`, `swordfish` and `userpwdhint` do not | the record does not define a word; camel case and numbered fields are common forms of field names |
| Hidden inputs | not said | the presence fact skips `input[type=hidden]` unless its name holds a password name as a whole word; the masking scan keeps them | form tokens of common web frameworks sit in hidden inputs whose names hold `token`; an extension does not fill a hidden field; a page that keeps a password in a hidden field still holds one |
| A fact that takes too long | not said | the read is bounded (5 s); a late read counts as a sensitive value | a hung page must not hold the call, and fail closed |
| A fact that cannot be read | not said | a sensitive value (the gate stays closed); a tab whose facts fail is masked in the capture | fail closed |
| Console messages without a known world | not said | left out, as are messages of isolated worlds | the session learns every world from `Runtime.enable` before any message of it, so an unknown context is not the page |
| Capture facts | the facts of the tabs | read only for views that are shown and otherwise shared, after a listing that reads no pixels | reading the facts attaches the debugger; a parked tab is not in the capture |
| `extensions` in `browser_tab_state` | "for the tab's service" | read from the command `browser_extensions_state` at the time of the call | the browser module starts before the extensions module and has no handle on its service; the command is the extensions module's public answer |

## Files outside the row that were touched

| File | Change | Reason |
|---|---|---|
| `core/browser/PageSession.credentialFacts.test.ts` | new test file | the tests of the fact and the presence script, in a jsdom file of their own |
| `renderer/panes/browser/model.ts` | `grantable` and `appNote` on `BrowserApproval` (one edit) | fix round 1, item 4, named by the coordinator |
| `renderer/panes/browser/ApprovalBar.tsx`, `ApprovalBar.test.ts` | no More menu for a request that keeps no grant; the app note apart from the quoted agent summary | fix round 1, item 4 |
| `e2e/browser.spec.ts` | the fixture's password value and the assertions that depended on it removed | fix round 1, item 7 |

No other file outside the row was changed.

## Findings for other owners

- Entries of `scripts/mutation-checks.mjs` that name text this step changed are SKIPPED by the script now; see "For the integration step".
- `e2e/credentialGate.spec.ts` case 2 depends on the w-ext-host seam; see "The e2e spec".

## Review findings of fix round 1

- A way around the gate: after a gate question, the facts were not read again, so an extension frame that opened while the question was open did not refuse the click. Now the facts are read after every question.
- Hidden inputs closed the gate: the presence fact used the redaction rule, whose older names match anywhere in a name, so `<input type="hidden" name="authenticity_token">` and the form tokens of other common web frameworks (`csrfmiddlewaretoken`, `_token`, `__RequestVerificationToken`) closed the gate on pages with no credential. Decision of the coordinator: the presence fact skips hidden inputs; the masking scan keeps them. The name rule for `card`, `token` and `secret` is unchanged in this round (see "Known limits").
- No test pinned "site deny first"; a test now does.
- The approval bar offered grants that the gate's question does not keep, and the app's sentence was joined to the agent's summary; these are fixed as described under "Work".
- False negatives of the whole-word rule: `password1`, `password2`, `pwd1` and `PWDField` were not matched; the `WORD_BREAKS` now split them. `pass` is not a name (it would match `boarding_pass`); a field of type `password` is always caught.
- The fact read had no time limit; it is bounded now.
- `e2e/browser.spec.ts` had a prefilled password; the value is gone.

## Capture regression (2026-12-05)

The e2e tests of `e2e/browser.spec.ts` about a tab that never loaded failed: the capture timed out, or the never-loaded view was missing from `unavailable`. Cause: the capture overlay read the credential facts of every shown and shared view before it took the stills. For a blank view this attached the debugger and waited without a bound. What the views do, from `main/browser/ElectronViews.ts`:

- `visibleViews(pred, patience)` lists placed views with bounds and, for those `pred` accepts, tries `capturePage` until a non-empty frame comes or the patience ends; a blank view gives no frame, so it ends as a still without data (`unavailable`).
- `runtime.page(leafId)` attaches the debugger and runs `PageSession.attach`, which sends the enable commands and evaluates `location.href`. A view created without a URL has started no load (`started` false, `getURL()` empty, read as `about:blank` by `info`), and nothing bounds that wait.

The overlay leaves views that never started a load to the capture, as before the gate, and bounds the facts read of every other view (see "Work"). `TabInfo.committed`, set by `ElectronViews.info` as `getURL() !== ''`, tells a view that never started a load from a committed `about:blank` page; a runtime that does not set it is treated as not committed for `about:blank`. The overlay reads the facts of the views of its first listing and draws any view that is shown or shareable only in the later listing as not shared, since its facts were not read. A loading view with an address keeps its old page on screen, so its facts are read: `runtime.page` on such a view attaches and evaluates `location.href` while the navigation runs, which can wait or fail with a destroyed context; the bound ends the wait and the tab is masked. The tools of this step call `runtime.page` for a tab as they did before the gate; the gate adds only the facts read, which `factsTimeoutMs` bounds, and calls that the gate passes under the worst facts read nothing.

## Review findings of fix round 2

- A frame that opened during the gate's question, when that question followed a site question, did not refuse the click: the facts were not read after the second question. They are now read once more, for a refusal only.
- No test pinned that the navigation and "open in Chrome" questions offer a grant; tests now do.
- Decision of the coordinator: a hidden input whose name holds a password name counts for the presence fact; form tokens stay skipped.

## For record 0049

Section 4.8 needs this sentence: "The presence fact skips hidden inputs except those whose name is a password name, and is otherwise the redaction rule."

## Known limits

The scan does not reach cross-origin frames, out-of-process frames, sandboxed `srcdoc` frames, closed shadow roots, the documents of `object` and `embed` elements, or nesting deeper than 256 levels; a card number typed into a cross-origin payment frame, such as a Stripe card field, passes the gate. There is a short gap between the last read of the facts and the action it allows, and between the capture's read of the facts and its stills; a value typed or a frame opened inside that gap is not seen. A hidden input counts only when its name holds a password name, so a credential kept in a hidden input under another name, such as `auth_token`, does not close the gate (it is still masked in script results). The `name` attribute decides: a hidden input that carries a password name only in its `id` does not close the gate either; its value is still masked. A fact read that times out leaves its `Runtime.evaluate` pending until the page answers or the debugger detaches; this is bounded by the calls made and gives no wrong verdict, since the late read already counted as a sensitive value. The older names `card`, `token` and `secret` match anywhere in a name or id, so a field named `discard_reason` or `cardholder` with text closes the gate. The console output of extension content scripts is never shown to agents (section 4.9). `surfaceHooks.snapshot` in `main/modules/browser.ts` calls `tools.observe` as a `ui` caller, so it skips the observation check and the gate; nothing calls it today, and it must not become reachable by agents.

## For the integration step

Replace the stale entries of `scripts/mutation-checks.mjs` as follows; each `from` text occurs once in the final code.

- `redaction: field names not matched` (line 174): `from` `return names.some((name) => {`, `to` `return false && names.some((name) => {`, `tests` `REDACTION`.
- `masking-fix: field names ignored in the scan` (line 1366): `from` `return names.some((name) => (wholeWords.includes(name) ? own.has(name) : label.includes(name)));`, `to` `return false;`, `tests` `REDACTION`.

`browser_tab_state` calls `browser_extensions_state` on each poll (every 700 ms per mounted tab, from `useBrowserTab`). That command reads the profile settings with `FileProfileStore.readSettings`, which reads and parses the settings file on each call (64 KiB at most), and for each entry of the built-in extension catalog it runs a few indexed SQLite reads of the extension store. It reads no extension directory on disk; `changedOnDisk` is a stored row state. The catalog size and the file size bound it. It is the same settings read that other modules do per call; a cache in the extensions module would remove it if the poll shows up in a profile.

## Verification

| Command | Result |
|---|---|
| the new tests before the code (host, explicit files: `BrowserTools.test.ts`, `PageSession.test.ts`, `PageSession.credentialFacts.test.ts`, `redaction.test.ts`) | fail: the gate, fact, console and name cases failed on assertions, as written first |
| the same files and `PageSession.masking.test.ts`, `PageSession.sensitiveTree.test.ts` after the code (host) | pass |
| `main/modules/browser.test.ts` (container, `docker-suite.sh`) | pass; it was not run on the host, since it starts the whole module graph. Its new cases were not seen failing before the code; the module entries of the block below are killed by them |
| my test files with coverage (container) | pass; for those files alone: `BrowserTools.ts` 90.55 / 77.68 / 91.52 / 93.69 (statements, branches, functions, lines), `PageSession.ts` 91.34 / 73.28 / 90.47 / 94.27, `redaction.ts` 93.67 / 96.15 / 100 / 93.54, `secretValues.ts` 100 in all four, `main/modules/browser.ts` 81.92 / 76.05 / 68.81 / 85.91; the thresholds are judged on the whole suite by CI |
| whole suite (`docker-suite.sh`) | the known failures (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and more that are siblings' work in progress: `hostToolsGuard.test.ts` names `main/browser/extensions/library.ts` (w-ext-host), `renderer/panes/browser/ExtensionActions.test.ts` fails in `extensions/useExtensionActions.ts` (w-ext-ui). No failure in a file of this step |
| `pnpm typecheck` (host) | no error in a file of this step; `tsconfig.node.json` reports errors in siblings' files under `main/browser/extensions/` (work in progress), and `tsc -p tsconfig.web.json` none outside the renderer files of w-ext-ui. `e2e/credentialGate.spec.ts` typechecks |
| `pnpm parity` (host) | ok; `docs/parity.md` unchanged |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| every entry of the block below (`docker-mutate.sh`, one at a time, test paths as separate arguments) | all killed. One survived the first run (`the capture shares a tab whose facts cannot be read`): the case of a broken frame tree never reached the catch, since the fact itself fails closed; a case with an open dialog, whose fact throws, was added and the entry is killed. That change only added assertions to `BrowserTools.test.ts` |
| a check that each `from` text occurs once (host script) | each occurs once; the old entries named under "Findings" occur no more |
| `e2e/credentialGate.spec.ts` | not run (the coordinator's); see "The e2e spec" |

Fix round 1:

| Command | Result |
|---|---|
| host, explicit files: `BrowserTools.test.ts`, `PageSession.test.ts`, `PageSession.credentialFacts.test.ts`, `redaction.test.ts`, `PageSession.masking.test.ts`, `PageSession.sensitiveTree.test.ts`, `main/modules/browser.test.ts`, `renderer/panes/browser/ApprovalBar.test.ts` | pass. `main/modules/browser.test.ts` ran on the host this time; it is a file of this row and not one of the files the brief keeps off the host |
| the other test files of `renderer/panes/browser/` (host) | pass, except `ExtensionActions.test.ts` (w-ext-ui, work in progress) |
| my test files with coverage (container) | pass; for those files alone (statements, branches, functions, lines): `BrowserTools.ts` 90.6 / 77.8 / 91.52 / 93.71, `PageSession.ts` 91.53 / 73.47 / 90.9 / 94.4, `redaction.ts` 93.75 / 96.15 / 100 / 93.65, `secretValues.ts` 100 in all four, `main/modules/browser.ts` 82 / 76.63 / 68.81 / 85.95, `ApprovalBar.tsx` 88.88 / 100 / 83.33 / 88.88 |
| whole suite (`docker-suite.sh`) | the known failures (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and siblings' work in progress: `renderer/panes/browser/ExtensionActions.test.ts` (w-ext-ui) and `main/modules/extensionsModuleGraph.test.ts`, which still expects the `not_built` stubs that the sibling change to `main/modules/extensions.ts` replaces ("the stub lists no extension", "the state ... ok: false", and a store that is undefined). No failure in a file of this step |
| `pnpm typecheck` (host: `tsc -p tsconfig.node.json`, `tsc -p tsconfig.web.json`) | no error in either project |
| `pnpm parity` (host) | ok; `docs/parity.md` unchanged |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| every entry of the block below, regenerated from this note (`docker-mutate.sh`, one at a time, test paths as separate arguments) | all killed; each run loaded its test files and failed on assertions |
| a check that each `from` text occurs once (host script) | each occurs once |
| hygiene scan of the changed files and this note | no personal path, name, e-mail or token |
| `e2e/credentialGate.spec.ts`, `e2e/browser.spec.ts` | typecheck; not run (the app is not built while siblings write) |

Fix round 2:

| Command | Result |
|---|---|
| host, the same explicit files as fix round 1 | pass |
| my test files with coverage (container) | pass; `BrowserTools.ts` 90.62 / 77.8 / 91.52 / 93.75, `PageSession.ts` 91.53 / 73.47 / 90.9 / 94.4, `redaction.ts` 93.82 / 96.15 / 100 / 93.75, `secretValues.ts` 100 in all four, `main/modules/browser.ts` 82 / 76.63 / 68.81 / 85.95, `ApprovalBar.tsx` 88.88 / 100 / 83.33 / 88.88 |
| whole suite (`docker-suite.sh`) | the same failures as fix round 1: the known ones, `ExtensionActions.test.ts` (w-ext-ui) and `extensionsModuleGraph.test.ts` (sibling change to `main/modules/extensions.ts`); no failure in a file of this step |
| `pnpm typecheck` (host, both projects) | no error |
| `pnpm parity`, `pnpm check:colours` (host) | ok; `docs/parity.md` unchanged |
| every entry of the block below, regenerated from this note | all killed, each on assertions with its test files loaded; each `from` text occurs once |
| hygiene scan | clean |

Capture regression (2026-12-05):

| Command | Result |
|---|---|
| host, explicit files: `BrowserTools*.test.ts`, `PageSession*.test.ts`, `redaction*.test.ts`, `main/modules/browser.test.ts` | pass |
| `pnpm typecheck` (host, both projects) | no error |
| the capture and overlay entries of the block below (`docker-mutate.sh`) | all killed, each on assertions with its test files loaded |
| `e2e/browser.spec.ts` | not run here (the coordinator's run) |

Capture follow-up (2026-12-05, `TabInfo.committed` and the checked views):

| Command | Result |
|---|---|
| host, explicit files: `BrowserTools.test.ts`, `main/modules/browser.test.ts`, `main/browser/ElectronViews.test.ts` | pass |
| `pnpm typecheck` (host, both projects) | no error |
| the capture, overlay, committed and listing entries of the block below (`docker-mutate.sh`) | all killed, each on assertions with its test files loaded |
| the w-ext-gate entries of `scripts/mutation-checks.mjs` | match this block for the changed entries; each `from` text occurs once |

## Mutation entries for the integration

Each entry has the prefix `w-ext-gate `, a file relative to `app/` and a `from` text that occurs once.

```js
const W_EXT_GATE_TOOLS = ['src/core/browser/BrowserTools.test.ts'];
const W_EXT_GATE_FACTS = ['src/core/browser/PageSession.credentialFacts.test.ts', 'src/core/browser/BrowserTools.test.ts'];
const W_EXT_GATE_CONSOLE = ['src/core/browser/PageSession.test.ts'];
const W_EXT_GATE_NAMES = ['src/core/browser/redaction.test.ts', 'src/core/browser/PageSession.credentialFacts.test.ts'];
const W_EXT_GATE_MODULE = ['src/main/modules/browser.test.ts'];
const W_EXT_GATE_BAR = ['src/renderer/panes/browser/ApprovalBar.test.ts'];
const BT = 'src/core/browser/BrowserTools.ts';
const PS = 'src/core/browser/PageSession.ts';
const RD = 'src/core/browser/redaction.ts';
const SV = 'src/core/browser/secretValues.ts';
const MB = 'src/main/modules/browser.ts';
const AB = 'src/renderer/panes/browser/ApprovalBar.tsx';
const W_EXT_GATE_MUTATIONS = [
  { name: 'w-ext-gate tools: the gate step dropped for javascript_tool', file: BT, from: "this.actingChecks(caller, record, { tool: 'javascript_tool' }", to: "this.actingChecks(caller, record, { tool: 'navigate' }", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: get_page_text not gated', file: BT, from: 'await this.gate(caller, record, gateAs, kind, async () => page);', to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: read_console_messages not gated', file: BT, from: "await this.gate(caller, record, { tool: 'read_console_messages' }, 'console', async () => page);", to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: screenshots allowed while a credential or an extension frame is there', file: BT, from: 'if (!acting) await this.gate(caller, record, gateAs, kind, () => this.page(record));', to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: surfaces_observe gated as a tree read', file: BT, from: "const gateAs: GateCall = { tool: 'surfaces_observe', kind: input.kind };", to: "const gateAs: GateCall = { tool: 'surfaces_observe', kind: 'tree' };", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the gate skipped for items of browser_batch', file: BT, from: 'const result = await this.dispatch(name, action.input, caller);', to: "const result = await this.dispatch(name, action.input, { kind: 'ui' });", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the gate question offers a grant', file: BT, from: "const GATE_QUESTION: Question = { grantable: false,", to: "const GATE_QUESTION: Question = { grantable: true,", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the site question offers no grant', file: BT, from: 'const SITE_QUESTION: Question = { grantable: true };', to: 'const SITE_QUESTION: Question = { grantable: false };', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: a site that needs no question skips the ask of the gate', file: BT, from: "if (first === 'pass' && decision === 'allow') return origin;", to: "if (decision === 'allow') return origin;", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the gate before the site check', file: BT, from: "    if (decision === 'deny') {\n      this.log(caller, record, 'act', 'refused_site');", to: "    await this.gate(caller, record, call, 'act', page);\n    if (decision === 'deny') {\n      this.log(caller, record, 'act', 'refused_site');", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: facts not read again after a question', file: BT, from: "const second = await this.gate(caller, record, call, 'act', page);", to: 'const second = first;', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: facts not read again after the gate question', file: BT, from: "const second = await this.gate(caller, record, call, 'act', page);", to: "const second = first === 'ask' ? first : await this.gate(caller, record, call, 'act', page);", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: no gate question for a value filled during the site question', file: BT, from: "if (second === 'ask' && first === 'pass')", to: "if (second === 'never' && first === 'pass')", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the gate question asked again after its answer', file: BT, from: "if (second === 'ask' && first === 'pass')", to: "if (second === 'ask')", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: facts not read again after the second question', file: BT, from: "      // The user answered both questions; this read only looks for a refusal, such as a frame that opened meanwhile.\n      await this.gate(caller, record, call, 'act', page);", to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the navigation question offers no grant', file: BT, from: 'summary: `Open ${origin}`,\n          grantable: true,', to: 'summary: `Open ${origin}`,\n          grantable: false,', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the user own calls gated', file: BT, from: "if (caller.kind !== 'mcp' || gateFor(call, CLOSED_FACTS).verdict === 'pass') return 'pass';", to: "if (gateFor(call, CLOSED_FACTS).verdict === 'pass') return 'pass';", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: calls decided as open without facts', file: BT, from: 'const CLOSED_FACTS: CredentialFacts = { sensitiveValue: true, extensionFrames: 1 };', to: 'const CLOSED_FACTS: CredentialFacts = { sensitiveValue: false, extensionFrames: 0 };', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: extension frames not counted', file: BT, from: 'extensionFrames: this.deps.runtime.extensionFrames?.(leafId) ?? 0', to: 'extensionFrames: 0', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: a refusal not logged', file: BT, from: "this.log(caller, record, kind, 'refused_credential');", to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: a refusal logged under another kind', file: BT, from: "this.log(caller, record, kind, 'refused_credential');", to: "this.log(caller, record, 'act', 'refused_credential');", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the gate question does not say why it asks', file: BT, from: "grantable: false, appNote: 'The tab holds a password or another sensitive value.' };", to: 'grantable: false };', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the app note merged into the agent summary', file: BT, from: '      summary,\n      grantable: question.grantable,', to: '      summary: `${question.appNote ?? \'\'} ${summary}`,\n      grantable: question.grantable,', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the capture shares a tab whose facts refuse screenshots', file: BT, from: "return gateFor({ tool: 'window_capture' }, facts).verdict !== 'pass';", to: 'return false;', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the capture shares a tab whose facts cannot be read', file: BT, from: '      } catch {\n        return true;\n      }', to: '      } catch {\n        return false;\n      }', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the capture attaches to a blank view', file: BT, from: "    if (info !== undefined && info.url === 'about:blank' && info.committed !== true) return false;\n", to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the capture shares a loading view without its facts', file: BT, from: "info.url === 'about:blank' && info.committed !== true)", to: "(info.loading || info.url === 'about:blank') && info.committed !== true)", tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: the capture skips a committed blank page', file: BT, from: " && info.committed !== true) return false;", to: ') return false;', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate views: every view counted as committed', file: 'src/main/browser/ElectronViews.ts', from: "committed: contents.getURL() !== '',", to: 'committed: true,', tests: ['src/main/browser/ElectronViews.test.ts'] },
  { name: 'w-ext-gate tools: no bound on the capture facts read', file: BT, from: 'return await Promise.race([read, late]);', to: 'return await read;', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate tools: a late capture facts read shares the tab', file: BT, from: 'timer = setTimeout(() => resolve(true), waitMs);', to: 'timer = setTimeout(() => resolve(false), waitMs);', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate module: the overlay attaches to a blank view', file: BT, from: "    if (info !== undefined && info.url === 'about:blank' && info.committed !== true) return false;\n", to: '', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate tools: the capture reads facts of a leaf the module did not record', file: BT, from: 'if (this.deps.catalog.get(leafId) === undefined) return true;', to: '', tests: W_EXT_GATE_TOOLS },
  { name: 'w-ext-gate facts: the sensitive value read in the page main world', file: PS, from: 'contextId: executionContextId,', to: '', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: an answer other than false opens the gate', file: PS, from: 'return answer.result?.value !== false;', to: 'return answer.result?.value === true;', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: a failure opens the gate', file: PS, from: '    } catch {\n      return true;\n    }', to: '    } catch {\n      return false;\n    }', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: no frame tree opens the gate', file: PS, from: "if (typeof frameId !== 'string') return true;", to: "if (typeof frameId !== 'string') return false;", tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: no world id opens the gate', file: PS, from: "if (typeof executionContextId !== 'number') return true;", to: "if (typeof executionContextId !== 'number') return false;", tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: the scan runs while a dialog is open', file: PS, from: 'async hasSensitiveValue(): Promise<boolean> {\n    this.assertNoDialog();', to: 'async hasSensitiveValue(): Promise<boolean> {', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: no bound on the wait for the scan', file: PS, from: 'return await Promise.race([this.readSensitiveValue(), late]);', to: 'return await this.readSensitiveValue();', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: a late scan opens the gate', file: PS, from: 'timer = setTimeout(() => resolve(true),', to: 'timer = setTimeout(() => resolve(false),', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: hidden inputs close the gate', file: SV, from: '${scanStatements(names, true)}', to: '${scanStatements(names)}', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: hidden values no longer masked', file: SV, from: '${scanStatements(names)}\n  return JSON.stringify([...found]);', to: '${scanStatements(names, true)}\n  return JSON.stringify([...found]);', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: hidden inputs with a password name skipped', file: SV, from: " && !words(raw(el, 'name')).some((word) => passwordNames.includes(word))) return false;", to: ') return false;', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: hidden inputs with any sensitive name counted', file: SV, from: 'passwordNames.includes(word))) return false;', to: 'passwordNames.includes(word) || names.includes(word))) return false;', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: the hidden-input exception reads the id', file: SV, from: "&& !words(raw(el, 'name')).some((word) => passwordNames.includes(word))", to: "&& !words(raw(el, 'id')).some((word) => passwordNames.includes(word))", tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate facts: passcode not a password name', file: RD, from: "export const PASSWORD_NAMES: readonly string[] = ['password', 'passwd', 'pwd', 'passcode'];", to: "export const PASSWORD_NAMES: readonly string[] = ['password', 'passwd', 'pwd'];", tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate console: isolated-world messages returned', file: PS, from: "if (!this.fromPageWorld(params['executionContextId'])) break;", to: '', tests: W_EXT_GATE_CONSOLE },
  { name: 'w-ext-gate console: isolated-world exceptions returned', file: PS, from: 'if (!this.fromPageWorld(details?.executionContextId)) break;', to: '', tests: W_EXT_GATE_CONSOLE },
  { name: 'w-ext-gate console: every created world counted as the page', file: PS, from: 'context.auxData?.isDefault === true', to: 'true', tests: W_EXT_GATE_CONSOLE },
  { name: 'w-ext-gate console: a destroyed world kept', file: PS, from: "this.pageWorlds.delete(num(params['executionContextId']));", to: '', tests: W_EXT_GATE_CONSOLE },
  { name: 'w-ext-gate console: cleared worlds kept', file: PS, from: 'this.pageWorlds.clear();', to: '', tests: W_EXT_GATE_CONSOLE },
  { name: 'w-ext-gate console: a message without a world kept', file: PS, from: "return typeof contextId === 'number' && this.pageWorlds.has(contextId);", to: "return contextId === undefined || (typeof contextId === 'number' && this.pageWorlds.has(contextId));", tests: W_EXT_GATE_CONSOLE },
  { name: 'w-ext-gate names: DEFAULT_SENSITIVE_NAMES without password', file: RD, from: "'passcode', 'password', 'passwd', 'pwd']", to: "'passcode', 'passwd', 'pwd']", tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: DEFAULT_SENSITIVE_NAMES without passwd', file: RD, from: "'passcode', 'password', 'passwd', 'pwd']", to: "'passcode', 'password', 'pwd']", tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: DEFAULT_SENSITIVE_NAMES without pwd', file: RD, from: "'passcode', 'password', 'passwd', 'pwd']", to: "'passcode', 'password', 'passwd']", tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: the new names matched inside a word', file: RD, from: 'return WHOLE_WORD_NAMES.includes(lower) ? words.has(lower) : label.includes(lower);', to: 'return label.includes(lower);', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: pwd not a whole-word name', file: RD, from: "export const WHOLE_WORD_NAMES: readonly string[] = ['password', 'passwd', 'pwd'];", to: "export const WHOLE_WORD_NAMES: readonly string[] = ['password', 'passwd'];", tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: camel case not split', file: RD, from: '/(?<=[\\p{Ll}\\p{Nd}])(?=\\p{Lu})|', to: '/', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: letters and digits not split', file: RD, from: '|(?<=\\p{L})(?=\\p{Nd})|(?<=\\p{Nd})(?=\\p{L})', to: '', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: a capital run not split before a camel-case word', file: RD, from: '|(?<=\\p{Lu})(?=\\p{Lu}\\p{Ll})/gu', to: '/gu', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: words split at spaces only', file: RD, from: '.split(/[^\\p{L}\\p{Nd}]+/u)', to: ".split(' ')", tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: field names not matched', file: RD, from: 'return names.some((name) => {', to: 'return false && names.some((name) => {', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: the page scan matches the new names inside a word', file: SV, from: '(wholeWords.includes(name) ? own.has(name) : label.includes(name))', to: 'label.includes(name)', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: the page scan splits lower-cased names', file: SV, from: "const own = new Set([...words(raw(el, 'name')), ...words(raw(el, 'id'))]);", to: "const own = new Set([...words(attr(el, 'name')), ...words(attr(el, 'id'))]);", tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: the page scan ignores the word breaks', file: SV, from: "text.replace(new RegExp(${JSON.stringify(WORD_BREAKS.source)}, 'gu'), ' ')", to: 'text', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate names: field names ignored in the scan', file: SV, from: 'return names.some((name) => (wholeWords.includes(name) ? own.has(name) : label.includes(name)));', to: 'return false;', tests: W_EXT_GATE_NAMES },
  { name: 'w-ext-gate facts: the presence script answers true for an empty page', file: SV, from: 'return found.size > 0;', to: 'return true;', tests: W_EXT_GATE_FACTS },
  { name: 'w-ext-gate module: the capture overlay ignores the facts', file: MB, from: '&& shareable(leafId) && !credential.has(leafId);', to: '&& shareable(leafId);', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: a view shown after the first listing shared unchecked', file: MB, from: 'checked.has(leafId) && shareable(leafId)', to: 'shareable(leafId)', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: the facts read for every tab of the catalog', file: MB, from: 'const candidates = (await views.visibleViews(false)).map((still) => still.leafId).filter(shareable);', to: 'const candidates = catalog.list().map((record) => record.leafId).filter(shareable);', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: the tab state without the contents id', file: MB, from: '...(info?.contentsId === undefined ? {} : { contentsId: info.contentsId }),', to: '', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: extensions of other services listed', file: MB, from: 'entry.services.includes(service as ServiceId)', to: 'true', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: extensions without an approved version listed', file: MB, from: 'entry.approved !== null && ', to: '', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: extensions changed on disk listed', file: MB, from: '!entry.changedOnDisk && ', to: '', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: a failing state command throws', file: MB, from: 'if (!answer.ok) return [];', to: "if (!answer.ok) throw new Error('no state');", tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: a session answer taken for a request that keeps no grant', file: MB, from: "if (!entry.request.grantable && (input.answer === 'session' || input.answer === 'always'))", to: 'if (false)', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: the open in Chrome question offers no grant', file: MB, from: 'summary: `Open ${origin} in Chrome`,\n          grantable: true,', to: 'summary: `Open ${origin} in Chrome`,\n          grantable: false,', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate module: the inbox payload without the app note', file: MB, from: 'appNote: request.appNote ?? null, ', to: '', tests: W_EXT_GATE_MODULE },
  { name: 'w-ext-gate bar: the More menu shown for a request that keeps no grant', file: AB, from: '{approval.grantable && <Menu', to: '{<Menu', tests: W_EXT_GATE_BAR },
  { name: 'w-ext-gate bar: the app note merged into the agent summary', file: AB, from: '<q data-testid="approval-agent-summary">{approval.summary}</q>', to: '<q data-testid="approval-agent-summary">{approval.appNote} {approval.summary}</q>', tests: W_EXT_GATE_BAR },
  { name: 'w-ext-gate bar: the app note not shown', file: AB, from: '<strong data-testid="approval-app-note">{approval.appNote}</strong>', to: '', tests: W_EXT_GATE_BAR },
];
```

## Coverage lines for the integration

No new line is needed: the changed files are under `src/core/**` and `src/main/**`, whose thresholds hold them.

## What took long

- The order of the site check, the gate and the question for acting calls, with the facts read again after a question.
- The test fakes: the existing fakes of `Runtime.evaluate` answer every scan with `'[]'`, which the fail-closed fact reads as a value; both fakes now answer the isolated world with a boolean of their own.

## Not done

- No e2e run, `pnpm build` or visual check (the coordinator's).
- `gif_creator` (a later builder; see above).

## Cleanup

The scratch directory `/tmp/agide-w-ext-gate` (the entry list, the mutation runner, the logs of the container runs and a copy of the mutation script) is not removed: the permission system denied the removal, so the coordinator removes it. The container run directories were removed by the scripts.
