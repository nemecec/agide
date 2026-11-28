# Notes and mounts contracts (c-notes)

Start: 2026-11-28T17:19:54Z
End: 2026-11-28T18:09:24Z

## Work

The contract step c-notes of record 0044 (amended on 2026-11-28 for Monaco): the types, schemas, migrations, settings, in-memory services, contract suites, command tables, module stubs and renderer stubs that w-notes, w-mounts, w-editor and i-notes build against, the changes of 0046 to the record, and the dependencies. No real service, watcher, editor or SQLite store is built.

- Record text (`0044`): items 6 to 10 of 0046 are applied: the revision rule before every applied agent change, the card texts (the session button of a note-change card, the mount-write card in a read-only mount), the wording of the accepted write race (read-write mounts by C7, an agent's single allowed write in a read-only mount by decision 4, pending the user's confirmation), the recovery copy of notes removed on an agent's request (table `note_recovery`, setting `recoveryDays`, the card facts, the digest and the restore commands), and the closing of questions 1 to 3 of section 13. The third finding of 0046 (a mount whose agent access is off must not tell which paths exist) is applied as a rule and marked pending the user's review. Section 5 has the amendment of the builder table, section 6 says which cases of the test plan are in the contract suites, and the new section 15 holds the differences between code and types and the seam table. 0046 says that items 6 to 10 are applied.
- Dependencies: `monaco-editor` 0.57.0, `mdast-util-from-markdown` 2.1.0, `mdast-util-gfm` 3.1.0 and `micromark-extension-gfm` 3.0.0 (exact), added with `pnpm add --ignore-scripts --save-exact`. Publication dates: 0.57.0 on 2026-09-24, from-markdown 2.1.0 on 2026-10-03, gfm 3.1.0 on 2025-02-10, micromark-extension-gfm 3.0.0 on 2023-06-26, each more than two weeks before today and the newest at least that old. Transitive packages younger than two weeks at the review (`mdast-util-to-markdown` 2.2.5 of 2026-11-27, `mdast-util-find-and-replace` 3.0.5 and `mdast-util-gfm-autolink-literal` 2.1.2 of 2026-11-20); `overrides` in `pnpm-workspace.yaml` hold them at the newest releases that are at least two weeks old (2.2.3 of 2026-11-06, 3.0.4 of 2026-10-24, 2.1.0 of 2026-11-06). The held versions satisfy the ranges of their dependents, and a parse and serialise run of a Markdown document with a task list, a table and an autolink works with them. Nothing imports these packages yet.
- Notes (`core/notes`): types, schemas, command table (`NOTE_COMMANDS`, handlers answer `not_built`), migration 1 of module `notes` with `note_recovery`, settings, the pure `edits.ts` (rebase rule), `query.ts` (`ftsQuery`), `markdown.ts` (the contract of the parser, `noteLinkTarget`, the line scanner) with `describeMarkdownFactsContract`, `removal.ts` (digest and card line of a removal), `InMemoryNoteService` with `InMemoryNoteFiles`, and `describeNoteServiceContract`.
- Mounts (`core/mounts`): types with `MountFs` and `PathGuard`, schemas, command table (`MOUNT_COMMANDS`), migration 1 of module `mounts`, `refusedRoots.ts`, `pathRules.ts` (the lexical rules every guard shares), the pure `watchTiers.ts` (tier choice with hysteresis and the timings), `InMemoryMountFs` (the guard rules over a model of the disk), `InMemoryMountService` and `describeMountServiceContract`.
- Tree and commands: `SURFACE_NOTE` and `SURFACE_MOUNT`, both in the add menu of the tree and not agent-creatable; `removalGuard` in `TreeCommandDeps` with `RemovalGuards` (`core/commands/removalGuard.ts`), which `main/modules.ts` hands to the mcp module and the notes module; `registerTable` and `notBuiltHandlers` (`core/commands/commandTable.ts`) type the handlers of a table.
- Observation log: `isLogOrigin` accepts `app:notes` and `app:mounts`, both implementations of `record` call it, and `ObservationOutcome` has `requested`, `allowed` and `denied`.
- Events, profile, services, desktop: `NoteEvent` and `MountEvent` in `AppEvent`; `ProfileSettings.notes`; `Services.notes` and `Services.mounts`; `Desktop.chooseSavePath`, `chooseMountPath`, `chooseOpenFile`, `revealInFinder` and `onFocus`, all optional; `main/dialogHook.ts` is the quiet implementation of the dialogs.
- Modules: `main/modules/notes.ts` and `mounts.ts` (in-memory services behind factories, commands registered, the seams named in their comments), `main/modules/refusedRootsLayout.ts` (the refused roots as real paths from the app root, logs, Claude directory and credential places; complete already), after `review` in `main/modules.ts`.
- Renderer: stubs under `renderer/panes/notes/` (with `types.ts` for the props the note panes need of 0047's `CodeEditor` and `DiffView`) and `renderer/panes/mounts/`, `CaptureNoteAction` and `RestoreRemovedNotes` in `renderer/panes/inbox/`; `SurfacePane`, `TreePane` (`MountRows` beside `AgentRows`), `leafDecorations.tsx`, `createLeaf.ts` and `treeIcon.ts` call them; `NOTE_ICONS` and `MOUNT_ENTRY_ICONS` in `ui/icons.ts`.
- Docs: `docs/parity.md` regenerated.

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Module stubs | "stubs that migrate and register" | register only; the SQLite services apply the migrations | the store has no checksum, so a migration that a builder edits after the stub applied it would not reach a database that already ran it; the access module of 0043 does the same |
| `NoteService.save`, `change`, `decide` | synchronous | promises | a file note writes its file |
| `NoteService.preview` | one proposal, `RebaseResult` | proposal ids, `NotePreview` | the card shows every proposal of the request in order |
| `removalGuard` verdict | `'proceed'` or `AccessCallResult` | also `{ removedIds }` | an allow in the call runs the request's action, which removes the subtree and keeps the recovery copies; the command must not remove again |
| `removeLeaves` | leaves | the ids of the subtrees (the whole subtree or its root), returns the removed ids | it is called with what `ui_remove_node` got |
| Access check order for mounts | file system refusals before the request | only lexical refusals before it while access is off | the finding of 0046 (an agent without access learns which paths exist) |
| Command set | table of section 4.4 | also `note_get`, `note_proposals`, `note_proposal_preview`, `note_recovery_list`, `note_restore`, `note_locate`, `note_reveal`, `mount_get` | the editor, the merge view and the card of a removal need them |
| Mount paths | non-empty for read and write | may be empty | the file of a mount of one file |
| `PathGuard` | the methods of the record | `options.agent`, `maxBytes`, and `MountFs` adds `identity` and `list` | hard links are refused to agents only; the service needs the identity and the listing |
| `Desktop.onFocus` | not named | optional method | the full walk of the watcher on window focus (section 4.8) |

## Files outside the row that were touched

| File | Change | Reason |
|---|---|---|
| `core/browser/{types,InMemoryObservationService,SqliteBrowserStore,index,observationServiceContract}.ts` | `ObservationOutcome` values; both `record` use `isLogOrigin`; the contract case | the origin rule of section 4.13 and the outcomes it lists |
| `core/commands/index.ts` | exports | the new files of `core/commands` |
| `main/modules/mcp.ts` | takes `removal` and passes the guard to the tree commands | the tree commands are registered there, before the notes module exists |
| `renderer/panes/tree/treeIcon.ts` and its test | the mount glyph | `SURFACE_ICONS.mount` |
| `renderer/ui/icons.test.ts` | the new icon groups | the groups are checked for unique names |
| `main/modules/m3Modules.test.ts` | the service order | `notes` and `mounts` are services |
| `vitest.config.ts` | the contract files join the coverage exclusions | they are test code, as the other contract files |
| `scripts/mutation-checks.mjs` | entries with the prefix `c-notes ` | the mutation targets of this step |
| `docs/decisions/0046-decisions-while-the-user-was-away.md` | the line that says which items are applied | |

## Walk of the builder rows

Each row of section 5 was checked for the files it edits and the seams it calls. What was missing and is now in place:

| Builder | Would have edited | Now |
|---|---|---|
| w-notes, w-mounts | `main/modules.ts` or `treeCommands.ts` for the removal guard | `RemovalGuards` made in `main/modules.ts`, handed to the mcp module and the notes module; the guard is added from `main/modules/notes.ts` |
| w-notes | `markdown.ts` for the mdast extraction | the extraction is a new file passed as `extract`; `describeMarkdownFactsContract` holds it |
| w-notes | `core/browser` for the outcomes of the log | the type has them |
| w-notes, w-mounts | the module deps (broker, log writer, sessions) | in the deps of both stubs |
| w-notes, w-mounts | `main/desktop.ts` (dialogs, Finder) | the optional `Desktop` methods exist; only w-mounts edits `main/desktop.ts` |
| w-mounts | `Desktop` for the focus event | `onFocus` |
| w-notes, w-mounts | each other's refused roots | `layoutOf` in `main/modules/refusedRootsLayout.ts`, complete |
| w-editor | `ui/icons.ts` for glyphs | `NOTE_ICONS`, `MOUNT_ENTRY_ICONS` |
| w-editor | the props of the editor components | `renderer/panes/notes/types.ts` |
| w-editor, i-notes | `ItemCardExtras` for "Restore" | the stub `RestoreRemovedNotes`, rendered by i-notes |
| i-notes | `package.json` for the real-Claude script | the row names that entry |

The seam table is in section 15 of 0044. The check found no other place where a builder edits a contract file or a file of another builder.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` | pass |
| tests of the touched areas (`core/notes`, `core/mounts`, `core/commands/treeCommands`, `core/browser/origin`, `main/modules/notesModules`, `main/modules/refusedRootsLayout`, the icon and tree icon tests) | 18 files, 270 tests pass |
| `pnpm coverage` | 324 test files pass (one skipped), 4437 tests; src/core lines 97.61 against the threshold 97, statements 95.22, branches 87.86, functions 96.12 |
| CI-like coverage (a directory with a `node` symlink only, no srt and no Docker on the path) | the same files pass; src/core lines 97.62, statements 95.22, branches 87.87, functions 96.12 |
| `pnpm build` | pass, with the new dependencies in `package.json` |
| `AGIDE_HIDDEN=1 pnpm e2e` | 86 pass |
| `pnpm parity` | ok; `docs/parity.md` gains the note and mount rows |
| `pnpm check:colours` | no literal outside the allowlist |
| `node --check scripts/mutation-checks.mjs` | ok |

The lockfile diff has only added lines and no existing package changed. Packages added with their versions: `monaco-editor` 0.57.0 (with `dompurify` 3.4.15, `marked` 14.0.0, `@types/trusted-types` 2.0.7), `mdast-util-from-markdown` 2.1.0, `mdast-util-gfm` 3.1.0, `micromark-extension-gfm` 3.0.0, and their own dependencies: `@types/debug` 4.1.13, `@types/mdast` 4.0.4, `@types/ms` 2.1.0, `@types/unist` 3.0.3, `ccount` 2.0.1, `character-entities` 2.0.2, `decode-named-character-reference` 1.3.0, `dequal` 2.0.3, `devlop` 1.1.0, `escape-string-regexp` 5.0.0, `longest-streak` 3.1.0, `markdown-table` 3.1.0, `mdast-util-find-and-replace` 3.0.4, `mdast-util-gfm-autolink-literal` 2.1.0, `mdast-util-gfm-footnote` 2.1.0, `mdast-util-gfm-strikethrough` 2.0.1, `mdast-util-gfm-table` 2.0.1, `mdast-util-gfm-task-list-item` 2.0.1, `mdast-util-phrasing` 4.1.0, `mdast-util-to-markdown` 2.2.3, `mdast-util-to-string` 4.0.0, `micromark` 4.0.3, `micromark-core-commonmark` 2.0.4, the `micromark-extension-gfm-*` packages (autolink-literal 2.1.0, footnote 2.1.0, strikethrough 2.1.0, table 2.1.2, tagfilter 2.0.0, task-list-item 2.1.0), the `micromark-factory-*` packages (destination 2.0.1, label 2.0.1, space 2.1.0, title 2.0.1, whitespace 2.0.1), the `micromark-util-*` packages (character 2.1.1, chunked 2.0.1, classify-character 2.0.1, combine-extensions 2.0.1, decode-numeric-character-reference 2.0.2, decode-string 2.0.1, edit-map 1.0.0, encode 2.0.1, html-tag-name 2.0.1, normalize-identifier 2.0.1, resolve-all 2.0.1, sanitize-uri 2.0.1, subtokenize 2.1.0, symbol 2.0.1, types 2.0.3), `unist-util-is` 6.0.1, `unist-util-stringify-position` 4.0.0, `unist-util-visit` 5.2.0, `unist-util-visit-parents` 6.1.0 and `zwitch` 2.0.4. The only network use was that `pnpm add`.

## Mutation entries (`node scripts/mutation-checks.mjs 'c-notes '`)

| Area | Entries | Killed |
|---|---|---|
| rebase rule (`edits.ts`) | 7 | 7 |
| tier choice with hysteresis and timings (`watchTiers.ts`) | 7 | 7 |
| `ftsQuery`, Markdown facts, settings | 9 | 9 |
| refused roots and lexical path rules | 8 | 8 |
| observation origin | 3 | 3 |
| removal guard (tree command and `RemovalGuards`) and module seams | 12 | 12 |
| migrations (notes, recovery copy, mounts) | 10 | 10 |
| notes service (scope, observation, read access for edits, agent writes, proposals, decisions, revisions, removal and recovery, limits, files, title, suggestion) | 30 | 30 |
| mount service and file system (containment, hidden, hard link, types, size, text, hashes, mode, access order, listing, roots, tiers, walk, scope) | 26 | 26 |

In the first run some entries did not count as kills. Guards that duplicate what the code behind them does (an empty `oldText` is ambiguous through the check for a second occurrence, and the tree service refuses a restore into a missing folder); the guards were removed and the entries dropped. An entry that produced code that does not parse was changed to a valid line. Another exposed a gap: `resolve` of the in-memory file system had no direct case for a FIFO; the case is added. The entries that changed ran again and are killed.

## What took long

- The contract suites: the note suite holds the rules of sections 4.5 to 4.7 at service level (revisions, proposals and their decisions, rebasing, the recovery copy, file notes, search and scope), and the mount suite holds the path guard rules through `MountFs`. Choosing the line between the service and the handlers above it decided what each suite can hold: the access requests belong to the handlers.
- The in-memory file system of the mount service: links in the middle of a path, hard links shared between two names, hidden names on the requested path and on the real path.
- The seam walk: the removal guard has to exist before the notes module does, which `RemovalGuards` solves; the allowed-in-the-call removal has to run the request's action once, which the verdict `{ removedIds }` solves.
- The mutation run: every entry runs a subset of the tests against a changed source file, so the tree stays untouched while it runs.

## Not done

- No real service, watcher, SQLite store, handler, access action or editor: those are the builders' work. The cases of the test plan that need the access broker or a tool call are named in section 6 as the handlers' own tests.
- No real-Claude run and no visible-window e2e.
- No contract suite for the Node path guard with swap hooks (P52); it needs a real file system and belongs to w-mounts.
- The tree's add menu lists "New Note" and "New Mount" inside a folder (not at the root, like the session entry); they answer "not built yet". This is the visible change before the builders.
- The user's own removal of a note leaf has no confirm (0046 recommends one); it is the user's decision and nothing changes in the tree pane.

## Cleanup

The temporary directory `/tmp/agide-c-notes` (logs, the `node` symlink of the CI-like run, the original `package.json` and lockfile, and scratch scripts) is removed at the end.

## Fix step

Start: 2026-11-28T18:27:05Z (a restart of the tool interrupted the run); resumed: 2026-11-28T22:47:34Z; End: 2026-11-28T22:57:00Z

The independent review of the step found gaps where a builder would have edited a contract file or a file that another builder edits. Each is closed in the contracts now; the record 0044 (sections 4.4, 5, 7 and 15) and `docs/parity.md` say the same.

| Finding | Change |
|---|---|
| One test file for both modules | `main/modules/notesModule.test.ts` (w-notes: note commands, notes seams, the removal guard seam) and `mountsModule.test.ts` (w-mounts); the cases that hold for both and do not change with the handlers are in `notesModuleGraph.test.ts` (i-notes owns it); `notesTestKit.ts` holds the shared helpers and has no builder owner |
| `note_proposal_preview` took one id | the input is `{ proposalIds }`, 1 to 20 ids applied in order; schema, command row, `NoteService.preview`, `ProposalViewProps`, record and parity follow; schema test and graph test cover the list |
| No way to locate the file of a file note | `NoteService.relocate(id, path)` and the UI-only command `note_locate` (the dialog is `Desktop.chooseOpenFile`, main only); contract cases for a refused place, a missing file, an inline note and a text that differs |
| No command for "Reveal in Finder" | `note_reveal` (UI only, `Desktop.revealInFinder`; an inline note answers `invalid_input`) |
| Transitive packages younger than two weeks | `overrides` in `pnpm-workspace.yaml` hold `mdast-util-to-markdown` 2.2.3, `mdast-util-find-and-replace` 3.0.4 and `mdast-util-gfm-autolink-literal` 2.1.0, each published at least two weeks before the step; the dependents' ranges accept them; the lockfile diff holds added lines only, and `pnpm install --frozen-lockfile` passes in the container |
| `chooseMountPath(kind)` | one dialog for a file or a directory, `chooseMountPath()`; the schema of `mount_create` stays `{ parentId }` |
| Agent backlinks named `off` notes | `backlinks` leaves them out for agents; contract case; section 7 row |
| A session read grant did not allow `note_edit` | `change(..., { readGranted })`; the `note_edit` handler of w-notes passes it; contract case |
| New Note and New Mount at the root | `renderer/panes/tree/addMenu.ts` hides them there, as the session entry; the entries inside a folder answer "not built yet" until the handlers exist (section 15) |
| `maxChars` bound of `note_read` and `mount_read` | section 15 names the bound the schema accepts and the cap the services apply to agents |
| Shared files without an owner | section 5 and the seam table name the owner of `scripts/mutation-checks.mjs` (i-notes, from the builders' blocks), `main/index.ts` (nobody; the quiet dialogs are the global key `__agideDialogs` that `main/desktop.ts` installs), `core/inbox/plainText.test.ts` (nobody) and `core/notes/noMarkup.test.ts` (w-editor, roots complete) |
| Counts in prose | reworded in this note and in the record |
| Unused variable in `restore`; the guard's input against the `removeLeaves` doc | the variable is gone; the guard receives the ids of the whole subtree and the `removeLeaves` doc says so |

### Walk of the builder rows, again

Record 0044 has the rows c-notes, w-notes, w-mounts, w-editor and i-notes; the rows of 0047 that touch the same area (w-monaco, w-files, w-threads, w-review-ui, i-editor) were read for overlaps. The record has no row w-agents (that name is in 0029).

| Builder | Files it edits | Check |
|---|---|---|
| w-notes | `core/notes/**` except the contract files and `noMarkup.test.ts`, `main/modules/{notes,notesModule.test}.ts` | handlers, access actions, removal guard, SQLite service, files and mdast extraction are all behind seams that exist; `note_locate` and `note_reveal` call `ctx.desktop`; no contract file needs a change |
| w-mounts | `core/mounts/**` except the contract files, `main/modules/{mounts,mountsModule.test}.ts`, `main/desktop.ts` | the dialogs, Finder, `onFocus` and the quiet dialogs (`main/dialogHook.ts` is used, not edited) are its own; `refusedRootsLayout.ts` is complete |
| w-editor | `renderer/panes/notes/**`, `renderer/panes/mounts/**`, `renderer/panes/inbox/CaptureNoteAction.tsx`, `core/notes/noMarkup.test.ts` (roots complete), `e2e/*`, the `notes` phase of `scripts/visual-check.mjs` | every command its UI calls is in the tables; icons exist; the editor props are in `renderer/panes/notes/types.ts`; it reads `__agideDialogs` and edits no `main/**` file |
| i-notes | barrels, `main/modules.ts` (order), the inbox and task slots, `package.json` script entry, `scripts/mutation-checks.mjs`, `notesModuleGraph.test.ts`, section 15 | runs after the builders; i-editor edits `scripts/mutation-checks.mjs` and `main/modules.ts` in its own step, after i-notes or by rebasing |
| 0047 builders | `renderer/editor/**`, `core/files/**`, `core/review/**` | w-files uses the path guard of w-mounts by import only; no file of this record is edited by them |

No place is left where two parallel builders edit one file or a builder edits a contract file.

### Verification of the fix step

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| the tests of `core/notes`, `core/mounts`, `core/commands/treeCommands`, `core/browser/origin`, the add menu, the tree icon and the icon tests (host, explicit files) | 19 files, 270 tests pass |
| the whole suite (`docker-suite.sh`) | 326 files and 4391 tests pass; 7 files and 12 tests fail, the known ones: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor` (1), `ProcessSweep` (2) and `main/modules/review` (5) |
| the mutation entries (`docker-suite.sh --mutation 'c-notes '`) | 136 entries, all killed (a first run with the container's `pnpm` missing from the path reported every entry as broken; the container run used a copy of the script with a `pnpm` shim on the path; one entry whose text had moved was updated) |
| `pnpm build` (host) | pass |
| `pnpm parity` (host) | ok, `docs/parity.md` unchanged by the run |
| `pnpm check:colours` (host) | no literal outside the allowlist |

The e2e run and the coverage thresholds stay with the coordinator (CI judges coverage on macOS).

The temporary directory `/tmp/agide-c-notes-fix` (logs, the copy of the script with the shim, an install directory of the earlier run) could not be removed by the agent, since the removal was denied; the coordinator removes it. The `pnpm` shim lives in the container `agide-suite` at `/home/node/bin/pnpm` and is not part of the repository.
