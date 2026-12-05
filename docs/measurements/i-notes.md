# Notes and mounts integration (i-notes)

The integration step of record 0044: the real module graph with the real access broker, the slots of the inbox card, the task and the session row, the barrels, the module order, the real-Claude script, the mutation entries and coverage lines of the builder steps, the README and section 15 of the record.

## Work

- `main/modules.ts` gives the files module `fs: worktreeFs()` of `main/modules/files.ts`: a Node path guard of its own whose listing details at most `FILE_LIST_MAX` entries plus one for `.git`, which the file service drops. `FILE_LIST_MAX` is one constant in `core/files/types.ts`, which both file services use. The doc bullets of `modules.ts` and the comments of `files.ts` describe the order and the wiring as built.
- `core/notes/index.ts` and `core/mounts/index.ts` export the public pieces of both areas. The doc comments of both `commands.ts` files say that the module registers the handlers of `createNoteHandlers` or `createMountHandlers`, and that the commands answer `not_built` without them.
- Restore: `note_recovery` keeps the `observe` and `agent_writes` of the removed note, and `restore` gives them to the new note in both services. Notes migration 1 is edited in place, since no profile database has applied it. A contract case holds both services to it: a note off to agents comes back off and an agent cannot read it without a card, and a note closed to agent writes comes back closed. `create` builds the fields of `insert` by name, so its input cannot set them; a contract case passes `observe` and `agentWrites` in the input and gets the defaults.
- Inbox card: `ItemCardExtras` offers "Capture as note" on an item in a folder and, on the card of an access request to remove notes, lists the kept copies by the request id with their restore action. The copies are read again when the item changes (`updatedAt` is part of the key). `RestoreRemovedNotes` turns a row's button off while its restore runs, so a double click sends one restore; the guard is released in `finally`, and after a failure the button is on again.
- Task: `TaskNoteLinks` lists the notes that link the task.
- Session row: `LeafDecorations` gets the leaf id from the tree row and renders `SessionNoteLinks` after the agent tallies. It shows the count of the notes that link the leaf, with a popover that lists them, also on a row without agents and beside the run state of a swarm agent. Note, browser tab and mount leaves draw no count and ask for no links.
- `renderer/panes/notes/backlinkEvents.ts` holds the rule of when the links of a target are read again: a changed, renamed or removed note, and a new leaf of a note, since the note service announces a new note by its leaf only. Every reader (`NoteBacklinks`, the session row) shares one subscription and reads once, 300 ms after the last event of a burst, so an autosave does not make every row read on every save. The last reader to go drops the subscription. The tests drive the settle time with fake timers, and `afterEach` asserts that no reader is left mounted (`backlinkReaders()`).
- Tree: `createLeaf` returns `{ cancelled: true }` when the folder dialog of a new mount is closed, and `TreePane` shows no error for it.
- The markup grep of `core/notes/noMarkup.test.ts` scans the slot files that show note text: `SessionNoteLinks`, `ItemCardExtras`, `CaptureNoteAction`, `RestoreRemovedNotes` and `TaskNoteLinks`.
- `notesModuleGraph.test.ts` runs notes and mounts together on the real broker: a mount file read gives the text and the time of the file on disk, two files give two cards decided one by one and the same file joins its open request, and an allowed removal lists its copies by the card id and restores one to the nearest folder above.
- `e2e/notesIntegration.spec.ts` runs the real app with the fake CLI: the session row count and its popover after a note links the session, and an agent's `ui_remove_node` through the app MCP server, allowed on the card, whose card in the Done list restores the note.
- `scripts/e2e-real-notes.mjs` (`pnpm e2e:real-notes`): one Haiku session with the cases `notes`, `off-note` and `mount`. The vault and the app are made inside `try`, so the cleanup covers a failure while they are made, and a failed close of the app does not skip the removal of the folders. `launchApp` of `scripts/lib/realClaude.mjs` removes its data directory when the launch throws; the other real-Claude scripts keep their behaviour.
- README: a section on notes and mounts, the real-Claude script, the tests, the module map rows and the coverage line.
- Record 0044: the `note_recovery` table, section 15 with the differences each builder reported, the access card row of the UI table, section 16 item 4 (a note event at create), and in section 4.10 the bounds of the mdast parse. Notes of other steps: `w-mounts.md` (the files wiring, the closed mount dialog) and `w-notes.md` (the coverage exclusions).

## Decisions

- The count on the session row reads the links of the session's leaf (`agide:node/<leafId>`), since notes link a session through its leaf; the tree row passes the leaf id.
- The new-note case is handled in the renderer through `tree.node_created`. A note event from `insert()` would let the rule drop it; that is item 4 of section 16 of the record.
- The access card's "Open note" and "Open file" focus the leaf the item links: the note's leaf, whose pane holds the proposals panel, or the mount's leaf. The record states that.
- The changes of the real-Claude scripts have no test: they run only with the real CLI, which this step does not run.
- Record 0043 names `requestId` only in the record type of a request and in the tool shapes; the item payload is `{ action, targetKind, targetId }`. It is left as it is.

## Mutation entries

The entries of w-notes, w-mounts and w-editor are in `scripts/mutation-checks.mjs` after the existing entries, then the i-notes entries, with the test sets as constants (`I_NOTES_SLOTS`, `I_NOTES_GRAPH`, `I_NOTES_CREATE_LEAF`, `I_NOTES_FILES`, `I_NOTES_SQLITE_NOTES`, `I_NOTES_MEMORY_NOTES`, `I_NOTES_MIGRATIONS`). Every `from` occurs once in its file and every test path exists. The entries of c-access-path were already in the script with the same texts.

Entries not taken, each with the reason:

- `w-notes: a long text parsed with mdast`: the code is gone.
- `w-notes: the scanner reads whole lines`, `a costly line not cut short for the scanner` and `a wide line not cut at its first columns for the scanner`: the code these entries named is gone.

Entries re-anchored to the current code with the same decision:

- w-notes: `service: the replaced text not kept before an agent change`, `service: links not replaced at a save`, `files: a protected target written`, `files: a protected file read`, `files: a NUL byte read`, `files: a directory read as a file`, `service: the last text of a missing file not kept`.
- w-mounts: `service: a link standing at the name of a new file ignored`, `service: a link of another case at the name ignored`, `handlers: a call with another input joins the open request`, `handlers: an open write request not checked`, `handlers: an open read request not checked`.
- w-editor: `merge: an append after the user's own append is a conflict`, `pane: a decision carries no revision of its preview`.
- c-notes: `migration: the append-only mode is allowed` names the `agent_writes` column of `notes`, since `note_recovery` has one too; `fix: the markup test does not scan the mount panes` names the line of the root in the list.

`files: a protected target written` removes both `protectedTarget` checks of `write()`, which are redundant on Linux.

i-notes entries, each KILLED with `docker-mutate.sh` on a failed assertion in its `Tests` line:

| Name | File | From | To |
|---|---|---|---|
| `tree: a closed mount dialog is a failure` | `renderer/panes/tree/createLeaf.ts` | the line that returns `{ cancelled: true }` | empty |
| `tree: a new note goes to no folder` | `createLeaf.ts` | `('note_create', { folderId: input.parentId })` | `('note_create', {})` |
| `modules: the files service reads mounts without the Node path guard` | `main/modules.ts` | `mounts, fs: filesModule.worktreeFs() }));` | `mounts }));` |
| `files: the worktree guard details every entry` | `main/modules/files.ts` | `return new NodePathGuard({}, { detailedEntries: () => FILE_LIST_MAX + 1 });` | `return new NodePathGuard();` |
| `files: the worktree guard counts .git as shown` | `files.ts` | `detailedEntries: () => FILE_LIST_MAX + 1 }` | `detailedEntries: () => FILE_LIST_MAX }` |
| `card: capture offered on an item without a folder` | `ItemCardExtras.tsx` | `{item.folderId === null ? null : <CaptureNoteAction` | `{false ? null : <CaptureNoteAction` |
| `card: every access request counts as a removal of notes` | `ItemCardExtras.tsx` | `?.action === 'note.remove';` | `?.action !== undefined;` |
| `card: any origin counts as an access request` | `ItemCardExtras.tsx` | `return isAccessRequestOrigin(item.origin) && ` | `return ` |
| `card: the copies are not read again when the item changes` | `ItemCardExtras.tsx` | ``key={`${item.id}:${item.updatedAt}`}`` | `key={item.id}` |
| `restore: a second click sends a second restore` | `RestoreRemovedNotes.tsx` | `    if (inFlight.current.has(copy.id)) return;` | empty |
| `restore: the button stays on while the restore runs` | `RestoreRemovedNotes.tsx` | ` disabled={pending.has(copy.id)}` | empty |
| `task: the links of the task asked as a node` | `TaskNoteLinks.tsx` | `targetKind="task"` | `targetKind="node"` |
| `session row: the count not on the row` | `tree/leafDecorations.tsx` | the `<SessionNoteLinks leafId={nodeId} />` line | empty |
| `session row: the links of the session id asked` | `leafDecorations.tsx` | `<SessionNoteLinks leafId={nodeId} />` | `<SessionNoteLinks leafId={surfaceId} />` |
| `session row: the links of a session are not read again` | `SessionNoteLinks.tsx` | `    const off = onBacklinksChange(load);` | `    const off = (): void => undefined;` |
| `backlinks: a removal does not read the links again` | `backlinkEvents.ts` | `` || event.type === 'note.removed') return true;`` | `) return true;` |
| `backlinks: a rename does not read the links again` | `backlinkEvents.ts` | `event.type === 'note.changed' \|\| event.type === 'note.meta_changed' \|\| ` | `event.type === 'note.changed' \|\| ` |
| `backlinks: a new note leaf does not read the links again` | `backlinkEvents.ts` | the `return event.type === 'tree.node_created' ...` line | `return false;` |
| `backlinks: every new leaf reads the links again` | `backlinkEvents.ts` | ` && event.node.surfaceType === SURFACE_NOTE;` | `;` |
| `backlinks: each event of a burst reads again` | `backlinkEvents.ts` | the `clearTimeout` and `setTimeout` lines of the subscription | `    readAgain();` |
| `backlinks: each reader subscribes on its own` | `backlinkEvents.ts` | `  unsubscribe ??= api().subscribe(` | `  unsubscribe = api().subscribe(` |
| `notes service: a restored note takes the default settings` | `SqliteNoteService.ts` | `body: copy.body, observe: copy.observe, agentWrites: copy.agent_writes }` | `body: copy.body }` |
| `notes service: the copy keeps no observe mode` | `SqliteNoteService.ts` | `row.body as string, row.observe, row.agent_writes, row.created_by,` | `row.body as string, 'on-demand', row.agent_writes, row.created_by,` |
| `notes service: insert ignores the given settings` | `SqliteNoteService.ts` | `input.observe ?? settings.defaultObserve, input.agentWrites ?? settings.defaultAgentWrites,` | `settings.defaultObserve, settings.defaultAgentWrites,` |
| `notes service: a restored note takes the default settings (in memory)` | `InMemoryNoteService.ts` | `body: copy.text, observe: copy.observe, agentWrites: copy.agentWrites }` | `body: copy.text }` |
| `notes migration: a copy without its settings accepted` | `notesMigrations.ts` | the `observe` and `agent_writes` lines of `note_recovery` with their checks | the same columns with defaults and no checks |
| `restore: the guard of a copy is not released after its restore` | `RestoreRemovedNotes.tsx` | `      inFlight.current.delete(copy.id);` | empty |
| `restore: the button stays off after a failed restore` | `RestoreRemovedNotes.tsx` | the `delete` and `setPending` lines of `finally` | the `delete` line only |
| `backlinks: the subscription stays after the last reader` | `backlinkEvents.ts` | `    unsubscribe?.();` | empty |
| `session row: a browser tab leaf counts its notes` | `leafDecorations.tsx` | `return <BrowserTabDecorations surfaceId={surfaceId} />;` | `return <SessionNoteLinks leafId={nodeId} />;` |
| `session row: a note leaf counts its notes` | `leafDecorations.tsx` | `return <NoteDecorations surfaceId={surfaceId} />;` | `return <SessionNoteLinks leafId={nodeId} />;` |
| `notes service: create passes its whole input to insert` | `SqliteNoteService.ts` | `const fields = { parentId: input.folderId, title: input.title, format: input.format, body: input.body, index: input.index };` | `const fields = { ...input, parentId: input.folderId };` |
| `notes service: create passes its whole input to insert (in memory)` | `InMemoryNoteService.ts` | the same line | the same change |

The exact texts are in the script. The re-anchored entries were KILLED too.

## Coverage

`vitest.config.ts` excludes the fixtures of `core/notes` (`craftedMarkdown.ts`, `markdownShapes.ts`, `timeGrowth.ts`) and of `core/mounts` (`mountServiceContract.ts`, `nodeMountFixture.ts`), and has thresholds for the four areas and for the slot files. Each threshold is the measured value minus one, rounded down. The four areas were measured on the whole suite with `docker-suite.sh --coverage --coverage.reportOnFailure=true`. The slot files were measured with a run over `src/renderer/panes`, `src/core/notes`, `src/core/mounts` and the files and graph tests of `src/main/modules`, after the restore, backlink and tree changes; that run kept the four areas above their thresholds.

| Glob | Statements | Branches | Functions | Lines | Threshold |
|---|---|---|---|---|---|
| `src/core/notes/**` | 95.84 | 89.57 | 96.90 | 97.89 | 94, 88, 95, 96 |
| `src/core/mounts/**` | 96.11 | 91.23 | 98.38 | 97.82 | 95, 90, 97, 96 |
| `src/renderer/panes/notes/**` | 94.09 | 83.55 | 97.98 | 96.34 | 93, 82, 96, 95 |
| `src/renderer/panes/mounts/**` | 96.45 | 89.42 | 96.05 | 99.13 | 95, 88, 95, 98 |
| the slot files (`ItemCardExtras`, `CaptureNoteAction`, `RestoreRemovedNotes`, `TaskNoteLinks`, `SessionNoteLinks`, `createLeaf`) | 98.82 | 94.59 | 100 | 100 | 97, 93, 99, 99 |

`main/modules/notes.ts` and `main/modules/mounts.ts` (94.29, 91.67, 89.29, 96.43) stay under the `src/main/modules/**` line, which holds.

## Real Claude

`pnpm e2e:real-notes` passed (`ok: true`, 336 seconds):

- `notes`: the agent listed, searched, read, appended and edited. The script allowed the append card and denied the edit card; the note has the appended line and keeps its first line.
- `off-note`: the read of the off note returned pending after about 134 seconds, the script allowed the card, and the agent read the text through `access_request_result`.
- `mount`: `a.md` and `b.md` were two cards, the first allowed and the second denied; after the agent access of the mount was set to read, the agent read `b.md` with no card.

The trust dialog was not shown, and the run added no folder-trust entry to `.claude.json` of the Claude config folder. The run was before the review fixes; the script's cleanup change was not run.

## Verification

| Check | Result |
|---|---|
| Host tests of the changed files | pass |
| `pnpm typecheck` | pass |
| `pnpm parity` | pass; `docs/parity.md` unchanged |
| `pnpm check:colours` | pass |
| `hygiene.sh` | clean |
| Whole suite in the container, with coverage, before the review fixes | only the known Linux failures and the unhandled watcher errors of `mountsModule.test.ts`; no threshold error |
| e2e before the review fixes: notes, mounts, inbox, tasks, tasksPane, tree, notesIntegration, accessRequests | all pass |
| `pnpm visual-check --hidden --only notes` | the shots of the notes phase show the source, preview, proposals, tree badge, hostile preview and mount views as expected |

The whole suite, the e2e specs and the build after the review fixes are the coordinator's run.

## Open questions

- The scanner of w-notes differs from the mdast parse (the DIFFERS row in section 15 of the record); whether that stays is the coordinator's decision.
- The c-access-path migration and notes migration 1 are edited in place; that holds only while no profile database has applied them.
- `m6Modules.test.ts` failed once in the container under load and passed alone.
- A `w-access` entry lists vitest `-t` arguments as test files; the script runs it as written.
- The specs of w-editor use the in-memory backend; `notesIntegration.spec.ts` covers the real app.

## Cleanup

The scratch directory `/tmp/agide-i-notes` holds the collection and merge scripts, the mutation logs, the coverage summaries, the real-Claude result and the visual shots. It stays for the coordinator.
