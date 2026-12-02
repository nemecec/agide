# Editor and review GUI contracts (c-editor)

Start: 2026-12-02T16:40:33Z
End: 2026-12-02T17:41:00Z

## Work

The contract step c-editor of record 0047, with the answers of 2026-12-02 and the decisions of 0046 applied: the types, schemas, migration 3, the stores, the thread rules, the send-back, the in-memory file service and the contract suites; the editor and file commands; the review pane moved from comments to threads; the stubs and contract files of the renderer; the build and page settings; the docs. No real file service, blob reader, symbol rule, Monaco host, file pane or review GUI is built.

- Review (`core/review`): `threadSchema` and the schemas of messages, anchors and snapshots, `replySchema`, `outcomeClaimSchema`; migration 3 of module `review` (the SQL of the record, with each comment converted to a thread; a comment whose file row is missing is left out of the join, which `reviewMigration3.test.ts` covers); thread methods of `ChangesetStore` in both stores; the pure modules `threads/context.ts`, `reanchor.ts`, `sendBack.ts`, `anchorRange.ts` and `hunkLines.ts`; `threads/ThreadDesk.ts`, which holds the rules of the thread methods; the thread methods, `sendBackPreview`, `fileText` and the replies of `InMemoryReviewManager`; `review_thread` and `review_file_text` in place of `review_comment`; `callerView` without threads; fakes and fixtures for the tests.
- Files (`core/files`): types, schemas, the file commands (`not_built` handlers), migration 1 of module `files`, `gitBlobId`, `InMemoryFileService` with `InMemoryWorktreeFacts`, `describeFileServiceContract`.
- Editor (`core/editor`): `languageFor` and `workerFor`, the limits, the settings and the `editor_settings` command.
- Wiring: `Services.files`, the module `main/modules/files.ts` after mounts, `FileEvent` and `review.thread` in the event union, `ProfileSettings.editor`, `review.lineByLine`, `PANE_TYPES.file`, the thread handler and the user-edit slot in `main/modules/review.ts`.
- Renderer: `renderer/editor` (props and handles, model URIs, the colour table, the options, stubs of the host), `panes/files` (config, `openFilePane`, stubs), the review stubs and the real `reviewKeymap` and `visibleDwell`, `LineDraft` and `draftsOf` for the existing review pane, the calls of `reviewApi.ts`, `REVIEW_ICONS`, the entry "Open files" in the tree menu of a worktree agent.
- Build and page: `worker.format` `es` and `minify` in `electron.vite.config.ts`, `worker-src 'self'` in `index.html`, the codicon and Monaco attribution in `NOTICE`; `docs/parity.md` and `docs/blocks.md` regenerated. `monaco-editor` 0.57.0 is declared in `package.json` and the lockfile by c-notes; both are unchanged.
- Records: section 13 of 0047 (differences and the seam table), section 5.15 and the rows of w-monaco and i-editor in section 6 changed, the rows for the visual phases in 0043 (w-tasks-ui) and 0044 (w-editor) changed.

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| `ReviewManager.thread` | synchronous | a promise | a new-side range outside the hunks is placed by the text of the file, which a blob reader gives |
| Thread rules | in the manager | in `ThreadDesk` in `core/review/threads/` | the persistent manager inherits them, so w-threads has nothing to add there |
| Snapshot of a file or changeset thread | the `AnchorSnapshot` type | `{ version: 1, context: 'none' }` | those levels have no code context |
| Earlier snapshot of a moved thread | `previousSnapshot` on the record | stored inside the snapshot JSON under `previous` | the table has no column for it |
| `review_send_back` | message, findings | also an optional `preview` and `ReviewManager.sendBackPreview` | the dialog shows what was cut before the user confirms |
| `ChangesetStore` thread methods | not named | `putThread`, `thread`, `threads(scope)`, `deleteThread`; `markSent` removed | a thread is replaced with its messages in one write |
| SQLite store | "the comment methods only" | the whole thread storage | the interface needs it for the persistent manager and the contract suite |
| Legacy snapshot fill | w-threads | `ThreadDesk` takes the context from the stored hunk at the first read and stores it | the migration is only usable with it |
| `FileService` | no `markMentioned` | `markMentioned(editIds, decisionId)` | the send-back sets `mentioned_in` |
| A save that changes nothing | not said | adds no `UserEdit` row | it is no edit |
| Order of modules (section 5.15) | `files` before `review` | `files` after `mounts`; the review module gets `connectUserEdits` | the first text would move `notes` and `mounts` of 0044 before `review` |
| Reading the profile's settings in the renderer | not said | the UI-only command `editor_settings` | the renderer had no way to read `ProfileSettings` |
| Visual phases | `editor` by w-monaco, `tasks` and `notes` in `scripts/visual-check.mjs` by their builders | stub phase files and entries created here; the editor phase and `e2e/editor.spec.ts` are i-editor's | the builders of those phases would edit one file, and nothing mounts an editor before the file pane exists |
| `reportOutcome` result | `recorded`, `appliesTo` | also `replies: { stored, dropped, why? }` | the tool result says how many replies were dropped and why |
| `renderer/editor/*` stubs | all w-monaco's | `types.ts`, `modelUris.ts`, `theme.ts`, `options.ts` and `index.ts` are contract files with tests | w-files, w-review-ui and w-editor build against them while w-monaco works |

## Files outside the row that were touched

| File | Change | Reason |
|---|---|---|
| `core/review/settings.ts` | `lineByLine` and `lineByLineDwellMs` | the dwell pace and its limits are settings |
| `core/review/manager/{PersistentReviewManager,swarmIntegration}.test.ts`, `reviewer/reportDesk.test.ts`, `manager/reviewDecisionContract.ts` | `replies: []` in the input of `report_outcome`; `review_thread` and the threads of the store in place of the comment calls | the schema now has `replies`, and `review_comment` is gone |
| `core/review/store/{changesetStore,reviewMigration2}.test.ts` | the version of the module after migration 3 | the module has migration 3 |
| `main/modules/m3Modules.test.ts`, `notesModuleGraph.test.ts` | the service list ends with `files` | `Services.files` |
| `renderer/panes/tree/swarmMenu.ts`, `swarmMenu.test.ts`, `swarm/swarmTree.test.ts` | the entry "Open files" | the way to open a worktree file (section 13) |
| `renderer/panes/swarm/openSwarmPane.ts` | `subject` in `PanePlan` | the id of a pane that is not about a swarm |
| `renderer/ui/icons.ts`, `icons.test.ts` | `REVIEW_ICONS` | w-review-ui edits no file of the ui folder |
| `scripts/visual-check.mjs` and the phase files | the `tasks`, `notes` and `editor` entries | no builder edits `visual-check.mjs` |
| `e2e/reviewBackend.ts` | the blob reader, user edits, `review_file_text`, the preview and `file_user_edits` | the backend of the review e2e answers the new commands |
| `scripts/mutation-checks.mjs` | entries with the prefix `c-editor ` | the mutation targets of this step |
| `docs/decisions/0043`, `0044` | the rows for the visual phases | the walk of the builder rows |

## Walk of the builder rows

The rows w-monaco, w-files, w-threads, w-review-ui, w-editor of 0044, w-tasks-ui of 0043 and i-editor were walked for the files they edit and the seams they call. What was missing and is now in place:

| Builder | Would have edited | Now |
|---|---|---|
| w-monaco, w-editor, w-tasks-ui | `scripts/visual-check.mjs` | stub phase files and entries; each edits its own phase file only |
| w-monaco | `e2e/editor.spec.ts`, which needs an editor mounted by the file pane of w-files | moved to i-editor, with the editor visual phase |
| w-files, w-review-ui, w-editor | the props of `CodeEditor` and `DiffView` while w-monaco changes them | `renderer/editor/types.ts` is a contract file |
| w-review-ui | `reviewApi.ts` (excluded in its row) for the new commands | the calls are in it |
| w-review-ui | `ui/icons.ts` for the toolbar glyphs | `REVIEW_ICONS` |
| w-review-ui | `e2e/reviewBackend.ts` for `review_file_text` and the preview | the backend answers them |
| w-files | `swarmMenu.ts` or the swarm pane to open a worktree file | the entry and `openFilePane` exist |
| w-files, w-editor | the layout plan of the file pane | `openFilePane.ts` and `fileConfig.ts` are contract files |
| w-files | the swarm manager for the worktree path and run state | `SwarmAgentStatus` has `cwd` and `state`, and `swarm.agent_changed` is an event |
| w-files, w-monaco, w-review-ui | a way to read the font, the diff switches and the reading pace | `editor_settings` |
| w-threads | `PersistentReviewManager` for thread rules | `ThreadDesk`; it passes `blobs` and `symbolOf` in `main/modules/review.ts`, which it owns |
| w-threads | the legacy snapshot fill | in `ThreadDesk` |
| w-monaco | `package.json` for the bundle scan | the entry is i-editor's |
| i-editor | `main/modules.ts` for the order | done here; its row has no edit of that file |
| w-editor (0044) | `MountFileView` routing to the file pane | `openFilePane` exists |
| the review module and the files module | each other in the module graph | `connectUserEdits` |

The seam table is in section 13 of 0047. No place is left where more than one builder of a step edits one file or a builder edits a contract file. The fix step below walked the rows again.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| the tests of the touched areas on the host (`core/editor`, `core/files`, `core/review/threads`, `core/commands`, `core/tree`, `core/notes`, `renderer`, explicit directories) | 104 files, 910 tests; a failure in the first run (the label list of `swarmTree.test.ts` after the new menu entry), fixed and run again: pass |
| the review manager, store, reviewer, command and module-graph tests (`docker-suite.sh`, explicit files) | pass except the known failures of `main/modules/review.test.ts` |
| the whole suite (`docker-suite.sh`) | 357 files and 4,909 tests (the run of the fix step; the first run had 351 files and 4,891 tests); 7 files and 12 tests fail, the known ones: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor` (1), `ProcessSweep` (2), `main/modules/review` (5). A first run also failed `appModules` (the parity document was a command behind); `pnpm parity` was run and the second run has the known failures only |
| the mutation entries (`docker-suite.sh --mutation 'c-editor '`) | 67 entries, all killed |
| `pnpm build` (host) | pass |
| `pnpm parity` (host) | ok; `docs/parity.md` gains `file_*`, `review_thread`, `review_file_text`, `editor_settings` and loses `review_comment` |
| `pnpm check:colours` (host) | no literal outside the allowlist |

The e2e run, the visual check and the coverage thresholds stay with the coordinator.

## Mutation entries

| Area | Entries | Killed |
|---|---|---|
| thread context (hunk header, whole hunk, elision, line cut, margin, snapshot size) | 6 | 6 |
| re-anchoring (offsets, second text match, second old-side match, large file, changeset thread) | 5 | 5 |
| range of a thread (the limit, old-side outside a hunk) | 2 | 2 |
| send-back (data blocks, quoted path, closing tags, limit and its throw, cut order, outdated and foreign threads, user edits) | 9 | 9 |
| languages and workers (a service worker, the highlight limit, a table row) | 3 | 3 |
| thread desk and manager (foreign and resolved replies, a reply that resolves, superseded changeset, a sent thread deleted, an error code, the claim, session threads, caller view, user edits, marking sent, the limit error) | 11 | 11 |
| stores and migration 3 (the schema check, the range, resolved time, outdated start, legacy marker, sent without decision) | 6 | 6 |
| commands and schemas (a tool for the user's commands, not built, reply limits, the claim) | 5 | 5 |
| files (run state, `.git`, conflict result, error code, size limit, unchanged save, read-only mount, blob id, migration) | 9 | 9 |
| settings, dwell and keys | 4 | 4 |
| renderer options, model URIs, theme, page and build | 7 | 7 |

A first run had one surviving entry: ignoring `expectedSha256` in the in-memory service changed nothing, since the guard checks the hash again. The entry was replaced by one on the conflict result, which names the hash on disk.

## What took long

- Deciding where the thread rules live. A desk class in `core/review/threads/` that the in-memory manager owns and the persistent manager inherits keeps the contract suite and the SQLite behaviour the same, and leaves w-threads the blob reader, the symbol rule and the wiring.
- The re-anchoring and the context capture: the old-side and new-side numbering, a removed line inside a selection, a range outside the hunks that needs the text of the file, and the hash of the selected lines that makes the unique-match rule independent of the cut of long lines.
- The seam walk. The visual check file, the props of the editor components, the way to open a worktree file, the reading of settings in the renderer and the order of modules were each a place where builders would have edited the same file or a contract file.

## Not done

- No Node file service, blob reader, symbol rule, Monaco host, file pane, review GUI, note editor on Monaco or real-Claude script: those are the builders'.
- No e2e run, no visual check and no coverage run on the host (the coverage thresholds are judged by CI).
- The old review pane (`HunkView`, `FileView`) shows line threads as comments until w-review-ui replaces it; replies of the agent, file threads and changeset threads are not shown there.
- The renderer settings have no screen; the user sets `editor.*` and `review.lineByLine` in the profile's settings file.

## Fix step

Start: 2026-12-02T17:56:36Z
End: 2026-12-02T18:16:22Z

The findings of the independent review of c-editor, applied with the decisions of the coordinator.

| Finding | Change |
|---|---|
| A test literal named the employer | `renderer/editor/theme.test.ts` uses the theme id `ocean`. A `git grep` over the working tree and a search of the untracked files for the name in any letter case find no other hit |
| Coverage of `renderer/panes/review/**` | `reviewStubs.test.ts` renders each stub component with its props; `reviewApi.test.ts` calls `createThread`, `threadAction`, `getFileText`, `previewSendBack`, `getUserEdits`, `getEditorSettings` and `run` against the fake api. No file is excluded from coverage |
| Not-built assertions in the module-graph test | the file commands move to `main/modules/files.test.ts` (w-files), `review_file_text` to `main/modules/reviewThreads.test.ts` (w-threads); `editorModuleGraph.test.ts` keeps the module order, the missing tools, the thread wiring and the `report_outcome` tool |
| Section 7 of 0047 | the worktree file opens from the tree menu entry "Open files"; the mounted-file routing case moves to i-editor's `e2e/editor.spec.ts`; the rows of sections 6 and 13 match |
| Ownership statements | `reviewKeymap.ts` and `visibleDwell.ts` are contract files and inputs of w-review-ui in both of its rows; `phaseEditor.mjs` names i-editor; `e2e/reviewBackend.ts` is w-review-ui's after the step; each new test file has one owner |
| Mutation entry of the not-built fallback | the entry has the text `NOT_BUILT_IDS.includes(id) ? () => notBuilt(id) : undefined` |
| `to_file` on a line thread that is current or moved | contract cases in `reviewThreadContract.ts` (current, carried, moved) and the entry `c-editor thread: to_file takes a thread that is not outdated` |
| Legacy thread carried as outdated | `ThreadDesk.withContext` returns an outdated thread unchanged; `ThreadDesk.test.ts` holds the fill at the first read and the carried outdated thread, whose file index names another file in the next changeset |
| Reopen on a superseded changeset | `reopen` is refused with `refused` while the thread's changeset is superseded; contract cases for refusal and for the latest changeset, the entry `c-editor thread: a resolved thread of a superseded changeset is reopened`, a sentence in section 13 and the row of the thread table |
| `.git` in another letter case | `InMemoryFileService` compares each path component in lower case; the contract suite refuses `.GIT/config`, `.Git` and `sub/.gIt/hooks` for read, list, write and watch; the entry `c-editor files: a .GIT path is edited` |
| `main/modules/files.ts` does not migrate | stated in section 13 and in the differences table above; the stub registers, as the stubs of c-m6 and c-notes |
| This note | the left-out comment is stated in Work; counts in prose are gone from the note and from section 13 |

A check of every `from` text of `scripts/mutation-checks.mjs` against the tree found more entries that no longer matched their file, none of them from this step: the base status entry of c-checks, the entries about rung A and the red base in the review manager (`checkDecision.ts` and `InMemoryReviewManager.ts`), and the grant entry in `HttpAppMcpServer.ts`. Their texts are updated to the current code and they run killed.

### Walk of the builder rows again

| Builder | Files it edits | Owner check | Gap found and closed |
|---|---|---|---|
| w-monaco | `renderer/editor/**` except the contract files, `scripts/check-renderer-bundle.mjs` and its test | own files; the props are in `types.ts` | its own mutation entries and any coverage line had no owner: they go in its note and i-editor applies them (section 13, Shared files) |
| w-files | `core/files/**` except the contract files, `main/modules/files.ts` and `files.test.ts`, `renderer/panes/files/**` except `fileConfig.ts` and `openFilePane.ts`, `e2e/files.spec.ts`, `e2e/filesBackend.ts` | own files; `ctx.db`, `deps.swarm` and `deps.mounts` reach the module | the `not_built` test had no owner (now `files.test.ts`); `filesBackend.ts` was in the seam table only; new classes are imported by file path since the barrel `core/files/index.ts` is a contract file; the case in section 7 that needed the swarm pane row and w-editor is gone |
| w-threads | `core/review/capture/blobReader.ts`, `core/editor/symbols.ts`, `main/modules/review.ts`, `PersistentReviewManager.threads.test.ts`, `reviewThreads.test.ts` | own files; the manager takes `blobs` and `symbolOf` in its constructor | the `not_built` test of `review_file_text` was in a test of i-editor (now `reviewThreads.test.ts`); the barrel `core/editor/index.ts` is a contract file |
| w-review-ui | `renderer/panes/review/**` except `reviewApi.ts`, `reviewKeymap.ts`, `visibleDwell.ts`; `e2e/review.spec.ts`, `e2e/reviewBackend.ts`, `phaseReview.mjs` | own files; `REVIEW_ICONS` and `editor_settings` exist | its rows named the keymap and the dwell as its own while section 13 made them contract files; `reviewBackend.ts` had no owner; `reviewStubs.test.ts` is removed with the stubs |
| w-editor of 0044 | `renderer/panes/notes/**`, `renderer/panes/mounts/**`, the inbox actions, `phaseNotes.mjs`, `e2e/notes.spec.ts`, `e2e/mounts.spec.ts`, `e2e/notesBackend.ts` | own files; `openFilePane` is a contract file | none; 0044 is unchanged: its row says "file view" and the routing e2e case is in i-editor's spec, which does not contradict it |
| i-editor | `scripts/mutation-checks.mjs`, `scripts/e2e-real-review-threads.mjs`, `e2e/editor.spec.ts`, `phaseEditor.mjs`, `editorModuleGraph.test.ts`, `package.json`, `vitest.config.ts` | own files | `phaseEditor.mjs` named w-monaco; `vitest.config.ts` had no owner; the mounted-file case needs both panes and reads `filesBackend.ts` and `notesBackend.ts` |

No file is edited by more than one builder of a step, no builder edits a contract file, and every test file has one owner.

### Verification of the fix step

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| the tests of the touched areas on the host (`core/editor`, `core/files`, `core/review/threads`, `core/commands`, `core/tree`, `core/notes`, `renderer`) | 107 files, 927 tests: pass |
| the tests of the touched areas in the container (`core/review`, `core/files`, `core/editor`, the module tests, `renderer/panes/review`) | 79 files; the known failures of `ProcessCheckExecutor` (1) and `ProcessSweep` (2) only |
| the renderer tests with coverage in the container (`docker-suite.sh --coverage src/renderer`) | 82 files, 595 tests: pass. Directory `src/renderer/panes/review`: statements 95.51, branches 83.47, functions 97.05, lines 97.77; thresholds 95, 83, 96, 97, and no ERROR line for that glob. The stub files and `reviewApi.ts` are at 100 % of statements |
| the whole suite (`docker-suite.sh`) | 357 files and 4,909 tests; 7 files and 12 tests fail, the known ones: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor` (1), `ProcessSweep` (2), `main/modules/review` (5) |
| `docker-suite.sh --mutation 'c-editor '` | 71 entries: 71 killed, 0 survived, 0 skipped |
| `docker-suite.sh --mutation 'c-checks commands'` | 5 killed, 1 skipped (the stale base status text, updated afterwards); `--mutation 'c-checks commands: the base status'`: killed |
| `docker-suite.sh --mutation 'agent: '` | 14 killed |
| `docker-suite.sh --mutation 'module: '` | 7 killed; the known failures of `main/modules/review.test.ts` make that file fail in the container before any change, so an entry that only that file guards is not proof there |
| the entries repaired from earlier steps (`budget: a changeset above rung A`, `budget: rung A is accepted without`, `rung: the reviewer may accept`, `reviewer: tool calls ignore`) | 4 killed |
| a check of every entry's `from` text against the tree | none missing |
| `pnpm build` (host) | pass |
| `pnpm parity` (host) | ok; `docs/parity.md` unchanged |
| `pnpm check:colours` (host) | no literal outside the allowlist |

The first container run with coverage failed `untrustedText.test.ts`, which scans the review directory for `innerHTML`: the first version of `reviewStubs.test.ts` used it in an assertion and now counts child nodes instead.

The coverage of `src/core/**` and `src/main/**` is judged by CI; the renderer-only run reports those globs below their thresholds by construction.

## Cleanup

The temporary directory `/tmp/agide-c-editor` (logs of the container runs, the scripts that generated the mutation entries and their output) could not be removed by the agent, since the removal was denied; the coordinator removes it. The run directories in the container `agide-suite` were removed by the script. The fix step used `/tmp/agide-c-editor-fix` (logs of its container runs); the agent's removal of it was denied, so the coordinator removes it.
