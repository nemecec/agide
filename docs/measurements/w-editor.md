# Note pane, mount rows and tree marks (w-editor)

Start: 2026-12-03T01:26:16Z
End: 2026-12-03T02:41:00Z

## Work

The step w-editor of record 0044 (amended for Monaco and for the user's review of record 0046): the renderer side of notes and mounts on the `CodeEditor` and `DiffView` of `renderer/editor`, which are used and not edited. The contract files, `renderer/editor/**`, `main/**` and `core/**` are untouched.

- Note pane (`renderer/panes/notes`). `NotePane` has the toolbar (title, save state, Source, Split and Preview, outline, "Make task", the proposal toggle with a Badge, the observation eye, a menu with Save to file, Make inline, Reveal in Finder, Revisions, agent changes and format), the banners and the body. `useNote` keeps the text in a buffer (`documentBuffer.ts`, a pure reducer) that saves one second after the last edit, on Cmd+S and when the pane closes. A change by another writer goes through `lineMerge.ts`: it merges when it touches no line the user changed (an append at a line boundary always), else the `ConflictBanner` (Reload, Keep mine, Compare in the diff view side by side) shows. Lines an agent changed carry the agent mark until the user puts the pointer or focus into the source or edits.
- Rendered view and outline. `MarkdownView` draws mdast (GFM) as React elements: raw HTML, image and unknown-scheme links show as text, an image shows as its alt text and address and is never fetched, a link has no `href` and acts only on a click (`agide:` in the app, `http` and `https` in a browser surface of the note's folder), all text goes through `plainText`, a text above the bound of `markdownTree.ts` is shown as plain text and never parsed. `Outline` lists the headings of the parsed tree; a click moves the source and the preview.
- Merge view. `ProposalPanel` and `ProposalView`: the list of pending proposals (and the newest stale ones) beside the diff view inline of the current text against the text with the selection applied; Accept and Reject per proposal, Accept all and Reject all; the Chips "rebased" and "out of date"; every decision carries the revision of the preview it was shown against. A stale proposal shows what the agent asked for as text. Revisions (`RevisionsPanel`): a list, a diff against the text now, "Restore this version" as an unsaved edit.
- Banners: `SuggestFileBanner` ("Save to file", "Not now"), `FileStateBanner` ("Locate…", "Make inline from last text"), `ConflictBanner`. Tree marks: `NoteDecorations` (proposal Badge, file missing or refused), `MountDecorations` (the "read-write" Chip and the state of the root). `NoteBacklinks` (for i-notes' `TaskNoteLinks` and session row).
- Mounts (`renderer/panes/mounts`). `MountRows` draws the entries under the leaf (lazy listing, reload on `mount.entries_changed`, the link-out glyph with a Tooltip, hidden names dimmed, the missing and moved states with "Re-link", a Reveal button per row, Delete and Backspace stopped so the tree does not remove the leaf). A Markdown or text file shows in the view of the mount's leaf; a code file goes to the file pane through `openFilePane`. `MountFileView` shows a file rendered and read-only in a read-only mount and editable with an explicit save and a save when the file is left (hash check, conflict banner) in a read-write mount, a code file as a pointer to the file pane, and a file that does not open as text as a metadata Table with "Reveal in Finder". `MountSettings`: the three Switches, the hints of the record and the entry count with the watch tier.
- Inbox and tree. `CaptureNoteAction` ("Capture as note", then "Open note"), `RestoreRemovedNotes` (the copies of a request, "Restore"), `renderer/panes/tree/removeConfirm.ts` and its call in `TreePane.remove`: a removal that holds note leaves names the first of them and says that the text and history cannot be brought back (no trash, the user's decision of 2026-12-02); a folder without notes asks as before.
- Tests. The renderer tests in `panes/notes`, `panes/mounts` and `panes/tree` run on a mocked editor (`editorMock.setup.ts`) and scripted fake servers (`noteFake.setup.ts`, `mountFake.setup.ts`). `e2e/notesBackend.ts` runs the real in-memory services and handlers for the commands the panes call and mirrors the window's tree (below); `e2e/notes.spec.ts` and `e2e/mounts.spec.ts` have real hit-tested clicks, with the keyboard only typing. `scripts/lib/visual/phaseNotes.mjs` walks the screens of the notes phase (ran, screenshots looked at). `core/notes/noMarkup.test.ts` already scanned every directory of this step and is unchanged.

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| `MountFileView` | `NotePane` in `read` or `edit` mode | the shared `DocumentBody` (source, rendered view, outline) with its own buffer and explicit save | `NotePane` is a note leaf with revisions, proposals and autosave; a mounted file has none of them and saves only on request |
| Agent-writes and format entries | named in the menu | "Ask me first", "Apply at once", "Not allowed", "Markdown", "Plain text", the current one marked in its label | the menu component has no check marks |
| "Make task" | an editor action | an IconButton in the toolbar that acts on the line with the cursor | the context menu of Monaco is off |
| "Link to…" picker (section 4.10) | in the editor | not built | neither section 4.11 nor the row names it; it needs a list of tasks and nodes the panes do not have |
| Proposal list | pending proposals | pending proposals and the five newest stale ones | the chip "out of date" on a `stale` proposal needs it in the list |
| Source text and `CodeEditor` | `value` prop | `NoteEditor` reports each edit inside `flushSync` | `CodeEditor` writes a `value` that differs from its model back into the model; Monaco reports an edit outside React's batching, so a render that lags the typing undid the last characters (seen in the first e2e run: "# Pan" for "# Plan"). A change in `CodeEditor` itself would be the other cure (open question) |
| Output of the commands | not stated | read through `unwrap`, which takes the service value or the same value inside an object named after it | the handlers of w-notes and w-mounts are built at the same time |
| `renderer/panes/notes/types.ts` | contract | not edited; the extra props live in `NoteEditorExtras`, `ProposalSelection`, `ConflictBarProps` | contract file |

## Files outside the row that were touched

None. New files sit in the directories of the row; `removeConfirm.test.ts` and the `*.setup.ts` and test files sit beside the files they test. `docs/parity.md` is unchanged (no command changed).

## Verification (first round)

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass (an earlier run failed in `core/mounts/NodePathGuard.ts`, a file of w-mounts in progress; it passed on the later run) |
| `vitest run src/renderer/panes/{notes,mounts,tree}` and `src/core/notes/noMarkup.test.ts` (host, explicit files) | 167 and 3 tests pass; run five times, stable |
| `docker-suite.sh` (whole suite) | 10 files, 15 tests fail: the known seven files (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and three that belong to the other builders or are unrelated: `hostToolsGuard` (a spawn site in w-mounts' files), `m6Modules` ("access action note.read has a handler already", w-notes registering on the broker of the real module), `PersistentSwarmManager` (a stage-order assertion, no file of this step); none is a file of this step |
| `docker-suite.sh --coverage src/renderer/panes/{notes,mounts,tree}` | 14 files, 167 tests pass |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `pnpm build` and `AGIDE_HIDDEN=1 pnpm e2e e2e/notes.spec.ts e2e/mounts.spec.ts e2e/tree.spec.ts` (host) | 22 tests pass (9 mounts, 9 notes, 4 tree) |
| `node scripts/visual-check.mjs --hidden --only notes` (host) | 18 screens written |
| `docker-mutate.sh`, 30 entries below | all KILLED |

## Mutation entries for i-notes

The prefix of the names is `w-editor `. Each entry was run with `docker-mutate.sh` against the tests named. Not covered by a mutation run: the `flushSync` of `NoteEditor` (the jsdom tests use a mocked editor; the e2e typing tests are the check, and removing it loses characters).

| Name | File | From | To | Tests | Result |
|---|---|---|---|---|---|
| w-editor merge: two insertions at one place do not conflict | `renderer/panes/notes/lineMerge.ts` | `a.start === b.start \|\| (a.start < b.end && b.start < a.end)` | `(a.start < b.end && b.start < a.end)` | lineMerge.test.ts | KILLED |
| w-editor merge: an append after the user's own append is a conflict | `renderer/panes/notes/lineMerge.ts` | `if (theirs.startsWith(base)) return` | `if (false) return` | lineMerge.test.ts | KILLED |
| w-editor buffer: a remote change overwrites unsaved edits | `renderer/panes/notes/documentBuffer.ts` | `  if (state.buffer === state.base) {` | `  if (true) {` | documentBuffer.test.ts | KILLED |
| w-editor buffer: Keep mine leaves the old version | `renderer/panes/notes/documentBuffer.ts` | `base: conflict.theirs, version: conflict.version` | `base: state.base, version: state.version` | documentBuffer.test.ts | KILLED |
| w-editor buffer: the echo of the own save is a conflict | `renderer/panes/notes/documentBuffer.ts` | `  if (text === state.buffer) return { ...state, base: text, version };\n` | `(removed)` | documentBuffer.test.ts | KILLED |
| w-editor buffer: an edit keeps the agent mark | `renderer/panes/notes/documentBuffer.ts` | `return { ...rest, buffer: action.text, marks: [] };` | `return { ...rest, buffer: action.text, marks: state.marks };` | documentBuffer.test.ts | KILLED |
| w-editor view: a link with a scheme that does not act becomes a link | `renderer/panes/notes/MarkdownView.tsx` | `if (target === undefined) {` | `if (false) {` | MarkdownView.test.ts | KILLED |
| w-editor view: note text is not escaped | `renderer/panes/notes/MarkdownView.tsx` | `const safe = (text: string): string => plainText(text, { multiline: true });` | `const safe = (text: string): string => text;` | MarkdownView.test.ts | KILLED |
| w-editor view: a web link opens outside the folder of the note | `renderer/panes/notes/noteLinks.ts` | `{ folderId, url: link.target }` | `{ folderId: '', url: link.target }` | MarkdownView.test.ts | KILLED |
| w-editor pane: the autosave waits ten milliseconds | `renderer/panes/notes/useNote.ts` | `export const AUTOSAVE_MS = 1_000;` | `export const AUTOSAVE_MS = 10;` | NotePane.test.ts | KILLED |
| w-editor pane: text typed in the last second is lost on close | `renderer/panes/notes/useNote.ts` | `      // Text typed in the last second is stored on the way out.\n      void saveNow();\n` | `(removed)` | NotePane.test.ts | KILLED |
| w-editor pane: the eye switches to the state it already has | `renderer/panes/notes/noteActions.ts` | `next: 'off', on: true }` | `next: 'on-demand', on: true }` | NotePane.test.ts, models.test.ts | KILLED |
| w-editor pane: a decision carries no revision of its preview | `renderer/panes/notes/ProposalPanel.tsx` | `decideProposals(decided, decision, own.revision)` | `decideProposals(decided, decision, 0)` | NotePane.test.ts | KILLED |
| w-editor pane: a stale proposal is not marked out of date | `renderer/panes/notes/proposalModel.ts` | `if (proposal.state === 'stale') return 'out-of-date';\n` | `(removed)` | models.test.ts, NotePane.test.ts | KILLED |
| w-editor pane: an out-of-date proposal can be accepted | `renderer/panes/notes/ProposalView.tsx` | `disabled={mark === 'out-of-date'}` | `disabled={false}` | NotePane.test.ts | KILLED |
| w-editor pane: a plain-text note renders in read mode | `renderer/panes/notes/DocumentBody.tsx` | `const effective: DocumentView = markdown ? view : 'source';` | `const effective: DocumentView = view;` | NotePane.test.ts | KILLED |
| w-editor pane: a file in good state shows the banner | `renderer/panes/notes/FileStateBanner.tsx` | `(state !== 'missing' && state !== 'refused')` | `false` | NotePane.test.ts | KILLED |
| w-editor pane: the tree mark shows for a quiet note | `renderer/panes/notes/NoteDecorations.tsx` | `if (note.pendingProposals === 0 && !broken) return null;` | `(removed)` | notesViews.test.ts | KILLED |
| w-editor tree: the question does not look into nested folders | `renderer/panes/tree/removeConfirm.ts` | `    for (const child of index.childIds.get(id) ?? []) walk(child);\n` | `(removed)` | removeConfirm.test.ts | KILLED |
| w-editor tree: a title is not escaped in the question | `renderer/panes/tree/removeConfirm.ts` | ``"${plainText(title)}"`` | ``"${title}"`` | removeConfirm.test.ts | KILLED |
| w-editor tree: a folder without notes asks nothing | `renderer/panes/tree/removeConfirm.ts` | `return hasChildren ? `Delete ${quoted(node.title)} and everything inside it?` : undefined;` | `return undefined;` | removeConfirm.test.ts | KILLED |
| w-editor mounts: a link out of the mount opens | `renderer/panes/mounts/mountModel.ts` | `(entry.type === 'link' && entry.link === 'inside')` | `entry.type === 'link'` | MountRows.test.ts, mountModel.test.ts | KILLED |
| w-editor mounts: Delete on a row reaches the tree | `renderer/panes/mounts/MountRows.tsx` | `if (event.key === 'Delete' \|\| event.key === 'Backspace') event.stopPropagation();` | `(removed)` | MountRows.test.ts | KILLED |
| w-editor mounts: a code file opens in the note view | `renderer/panes/mounts/mountModel.ts` | `return language === 'markdown' \|\| language === 'plaintext' ? 'text' : 'code';` | `return 'text';` | mountModel.test.ts, MountFileView.test.ts | KILLED |
| w-editor mounts: a save carries no hash | `renderer/panes/mounts/useMountFile.ts` | `current.version as string);` | `'');` | MountFileView.test.ts | KILLED |
| w-editor mounts: a read-only refusal counts as a conflict | `renderer/panes/mounts/useMountFile.ts` | `!disk.ok \|\| disk.value.sha256 === current.version` | `!disk.ok` | MountFileView.test.ts | KILLED |
| w-editor mounts: every mount is editable | `renderer/panes/mounts/MountFileView.tsx` | `const writable = mount.mode === 'read_write';` | `const writable = true;` | MountFileView.test.ts | KILLED |
| w-editor mounts: the tier line names the wrong tier | `renderer/panes/mounts/mountModel.ts` | `mount.watchTier === 'live' ?` | `mount.watchTier !== 'live' ?` | mountModel.test.ts, MountFileView.test.ts | KILLED |
| w-editor mounts: a root that is not in good state lists entries | `renderer/panes/mounts/MountRows.tsx` | `if (mount.state !== 'ok') {` | `if (false) {` | MountRows.test.ts | KILLED |
| w-editor mounts: the hidden-files switch sends the wrong value | `renderer/panes/mounts/MountSettings.tsx` | `{ show: on }` | `{ show: !on }` | MountFileView.test.ts | KILLED |

## Coverage lines for i-notes

The renderer directories of this step have no threshold in `vitest.config.ts` and need none for the line of `src/renderer/**` that exists; the coverage of the container run (Linux) is:

| Directory | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `src/renderer/panes/notes` | 92.96 | 81.47 | 96.25 | 95.79 |
| `src/renderer/panes/mounts` | 95.68 | 88.23 | 95.89 | 99.03 |
| `src/renderer/panes/tree/removeConfirm.ts` | 100 | 100 | 100 | 100 |

`useNote.ts`, `CaptureNoteAction.tsx` and `RestoreRemovedNotes.tsx` are covered by `NotePane.test.ts` and `notesViews.test.ts`. The `*.setup.ts` files are excluded by the pattern already in the config.

## The backend of the end-to-end specs

`e2e/notesBackend.ts` keeps the services in the test process. The tree of the window is the real one, so the backend keeps a mirror tree with the same node ids: a folder, rename and removal of the window are copied into it (not awaited: the tree pane starts a rename when the answer of the create command arrives, and a slower answer would come after the tree event); a note or mount leaf is created in the window with `ui_create_leaf` first and then in the mirror under the same ids. A note answers after the tree event, so the pane does not start its rename: the specs rename the new leaf with the menu entry, as the user does with F2. The dialogs are `createQuietDialogs` of `main/dialogHook.ts`: a spec pushes the next answer into `dialogs.state.answers` and reads `calls` and `reveals`, as it will through `__agideDialogs`.

## What took long

- The lost characters: the first e2e runs typed `# Pan` and `- [ ] [writtests]`. The cause is the write-back of `CodeEditor` (above); the cure in `NoteEditor` was found by reading `CodeEditor` and confirmed by the typing tests passing.
- The radix menu in jsdom: a menu opened twice in one test did not open the second time under load; each test opens it once.
- Mirroring the real tree under the in-memory services without a synchronous bridge.

## Not done and open questions

- Cards of agent requests (access broker), the agent's `note_*` and `mount_*` tools, `note_capture_item` and the recovery commands are not in the e2e backend: they need the real broker and handlers (i-notes runs them against the real app). `CaptureNoteAction` and `RestoreRemovedNotes` are tested at unit level only; i-notes renders them in `ItemCardExtras`.
- The shapes the panes assume of the handlers (read through `unwrap`): `note_get` a `Note`; `note_read` the flat read result `{ text, revision, truncated, ... }` with a `note` field beside it; `note_save` a `SaveResult`; `note_proposals` a list of `NoteProposal`; `note_proposal_preview` a `NotePreview`; `note_revisions` a list; `note_revision_text` a string or `{ text }`; `note_backlinks` `{ notes: [{ noteId, title }] }`; `note_create` and `note_capture_item` the node as `node` or `nodeId`; `mount_get` a `Mount`; `mount_list_dir` `{ entries, truncated }`; `mount_read` `{ text, sha256, truncated }`; `mount_write_file` `{ sha256 }`; a refusal of the guard carries `details.reason`. A handler that answers differently breaks one pane; `noteApi.ts` and `mountApi.ts` are the places to adapt.
- Question for the owner of `renderer/editor`: `CodeEditor` should not write back a `value` that lags its model (compare with the text it last reported); every pane that feeds `onChange` back into `value` has this race, and a pane that does not use `flushSync` loses characters under fast typing.
- With the real handlers the tree pane starts renaming a new note by itself; the specs then need no menu rename.
- A note's `agide:task` link opens the task's linked node or folder (`task_list`), until 0043 has a focus action for a task; `agide:item` calls `inbox_open_item`.
- The access cards "Open note" and "Open file" are i-notes' (`AccessRequestActions`).

## Cleanup

`app/test-results` was empty and is removed. The removal of `/tmp/agide-w-editor` (mutation driver and logs, coverage and suite logs, the visual run with its screenshots) was denied by the permission system; the coordinator removes that directory. The containers' copies are removed by the scripts.

## Fix round

Start: 2026-12-03T03:24:43Z
End: 2026-12-03T04:01:08Z

The findings of the independent review of this step, each with a test that failed before the change or a mutation that dies.

### What changed per finding

| Finding | Change | Test |
|---|---|---|
| `readNote` answered "malformed" against the real handler | `noteApi.readNote` takes `text` and `revision` from the flat answer of `note_read`; a `note` wrapper is the fallback only when the top level has no string `text` | `noteApi.test.ts` runs the answers of `createNoteHandlers` over `InMemoryNoteService` (the UI caller, `realNoteApi.setup.ts`) through `getNote`, `readNote`, `saveNote`, `listProposals`, `previewProposals`, `listRevisions`, `revisionText` and `listRecovery`; `NotePane.test.ts` opens a note and follows an agent change against the same handlers |
| `mergeRemote` fused lines and merged changes of one line | an append is text after the base that starts at a line boundary (the base ends with a newline, or the added part starts with one); it goes after the buffer by the rule of `appendText` (one newline, none doubled); every other change goes through the hunk rule, so a change to a line the user also changed is a conflict | `lineMerge.test.ts`: an agent append to a text that ends with a newline while the user typed on the last line, an extension of the last line that the user also changed, a replaced last line, an extension with an earlier line changed, an append behind a blank line |
| Unsaved edits of a mounted file were dropped | `useMountFile(mountId, path, writable)` stores a dirty buffer when the file is left (another file picked, pane closed) while the mount is read-write; the hash check keeps it safe; a text that could not be stored (conflict, read-only mount, failed write) is kept by mount and path and comes back with the file, merged with the text on disk or behind the conflict banner. A mount that turns read-only with a dirty buffer keeps the text in the editor, shows "This mount is read-only now, so your changes cannot be saved...", Save stays off and nothing is written | `MountFileView.test.ts`, group "unsaved edits when the file is left"; `e2e/mounts.spec.ts` has two new tests |
| Row decision carried the revision of the click | `ProposalPanel.decide` sends the revision of the diff on screen (`preview ?? all`) | `NotePane.test.ts`: the note moves on and the read of the new diff is still under way (`previewGate` of the fake) when a row is accepted |
| A save in flight against an agent or disk change raised a banner | `useNote.settleConflict` no longer compares with the saved text: it ends the save (`save_ended`) and sends the stored text through the `remote` action, so the buffer merges or shows the banner by its own rule; when the stored revision is a new one, the merged buffer is saved one second later | `NotePane.test.ts`: an agent append during a save that Cmd+S started (no banner, merged text stored) and a change to the line being saved (banner); the autosave timer and a replaced line are tested in the second round |
| Parse cost of the rendered view and the outline | `markdownTree.parseMarkdown` keeps the last parse, so both parse once; `parseBounded` and `PREVIEW_MAX_CHARS` (now 50,000) bound the parse; the rendered view shows a longer text as escaped plain text and the outline stays empty; `useShownText` feeds both: at once up to 5,000 characters, after a 300 ms pause above | `models.test.ts` (bound, cache), `MarkdownView.test.ts` (plain text above the bound, rendered at the bound), `useShownText.test.ts` |
| "Keep mine" saved nothing | `useNote.keepMine` and `useMountFile.keepMine` move the base and then save at once (the choice is put into the state the save reads) | `NotePane.test.ts`, `MountFileView.test.ts`: the save is sent with the new base, no Cmd+S; `e2e/notes.spec.ts` has a real click on Keep mine |
| Outline never marked the heading | `DocumentBody` follows the cursor line of the editor handle on focus, key up and pointer up and passes it as `current`; a click in the outline sets it too | `NotePane.test.ts`: the mark moves with the cursor |
| Counts in the prose of this note | removed (the sentences above no longer carry them) | n/a |

Tests the review found missing, each added: no save while the conflict banner shows (`NotePane.test.ts` for the timer, Cmd+S and the pane closing; `MountFileView.test.ts` for the button, Cmd+S and the file being left), the escaped text of an out-of-date proposal (the agent text now holds a bidirectional control character; the old test had none and r02 survived), the per-row revision, the save in flight, the removal call site of `TreePane` (`panes/TreePane.test.ts`: the question is asked with the notes named, a declined question removes nothing, a leaf that is no note asks nothing), and the outline mark.

The other unwrap keys of `noteApi.ts` and `mountApi.ts` were checked again: the note ones against the real handlers by `noteApi.test.ts` (`note_get`, `note_proposals`, `note_proposal_preview`, `note_revisions`, `note_revision_text`, `note_recovery_list`, `note_save`); `note_backlinks`, `note_capture_item`, `note_create` and the mount commands keep the shapes the review checked in the handlers' sources.

### Parse cost measured (node 22, the app's `mdast-util-from-markdown` with GFM, median of repeated runs after a warm-up)

| Characters | Parse in ms |
|---|---|
| 3,000 | 31 |
| 10,000 | 46 |
| 20,000 | 121 |
| 50,000 (the bound) | 278 |
| 100,000 | 623 |

Above 5,000 characters the parse waits for a 300 ms pause in the typing, and the rendered view and the outline share one parse, so a long note costs at most one parse of the bound per pause.

### Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Section 4.6, merge of a remote change | a change that touches no line the user changed merges, an append merges | an append merges when it starts at a line boundary; an addition that continues the last line is a change of that line | an append that continues the line fused the lines |
| Section 4.6, "Keep mine" | the user's text stays | the user's text is saved at once over the other text | the banner says so |
| Section 4.11, mounted file | explicit save | explicit save, and a save when the file is left | edits were dropped silently |
| Preview bound | not stated | 50,000 characters; plain text above it | parse cost |
| `realNoteApi.setup.ts` | n/a | started with `/// <reference types="node" />` (removed in the second round, see below) | the core services import Node modules and the type configuration of the renderer has no Node types; a triple-slash reference applies to the whole program, so it gave every renderer file the Node globals |

### Files outside the row that were touched

None. `docs/parity.md` is unchanged.

### Verification of the fix round

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass (an earlier run failed in `core/notes` and in `e2e/notesBackend.ts` while the owner of `core/notes` changed the type of `restore`; it passed on the later run) |
| `vitest run` of `panes/notes`, `panes/mounts`, `panes/tree`, `panes/TreePane.test.ts` and `core/notes/noMarkup.test.ts` (host, explicit files) | all pass |
| `docker-suite.sh src/renderer/panes src/core/notes/noMarkup.test.ts` | all pass |
| `docker-suite.sh` (whole suite) | the known failures of the container run fail (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and `core/notes/InMemoryNoteService.test.ts` fails, which belongs to the owner of `core/notes` and was in progress; no file of this step fails |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `pnpm build` and `AGIDE_HIDDEN=1 pnpm e2e e2e/notes.spec.ts e2e/mounts.spec.ts e2e/tree.spec.ts` (host) | all pass (the notes and mounts specs have new tests for the fixes) |
| `docker-mutate.sh`, entries below | all KILLED |

### Mutation entries for i-notes (fix round)

The prefix of the names is `w-editor fix `. The rows of the review's mutations r01, r05 and r02 come first; the rows after them are the decisions that the fixes protect. The row whose first run survived is marked.

| Name | File | From | To | Tests | Result |
|---|---|---|---|---|---|
| w-editor fix note: no save while the conflict banner shows | `renderer/panes/notes/useNote.ts` | `current.status !== 'ready' \|\| current.conflict !== undefined` | `current.status !== 'ready'` | NotePane.test.ts | KILLED |
| w-editor fix mount: no save while the conflict banner shows | `renderer/panes/mounts/useMountFile.ts` | `current.saving \|\| current.conflict !== undefined \|\| !dirtyOf(current)` | `current.saving \|\| !dirtyOf(current)` | MountFileView.test.ts | KILLED |
| w-editor fix proposals: the text of an out-of-date proposal is escaped | `renderer/panes/notes/ProposalView.tsx` | `{plainText(changeText(chosen.change), { multiline: true })}` | `{changeText(chosen.change)}` | NotePane.test.ts | KILLED |
| w-editor fix api: note_read is read from the flat answer | `renderer/panes/notes/noteApi.ts` | `const body = typeof flat?.text === 'string' ? flat : unwrap<Answer>(result.value, 'note');` | `const body = unwrap<Answer>(result.value, 'note');` | noteApi.test.ts, NotePane.test.ts | KILLED |
| w-editor fix api: a flat text wins over a note field | `renderer/panes/notes/noteApi.ts` | `typeof flat?.text === 'string' ? flat :` | `typeof flat?.text !== 'string' ? flat :` | noteApi.test.ts | KILLED |
| w-editor fix merge: an extension of the last line is an append | `renderer/panes/notes/lineMerge.ts` | `return added.startsWith('\n') ? added.slice(1) : undefined;` | `return added.startsWith('\n') ? added.slice(1) : added;` | lineMerge.test.ts | KILLED |
| w-editor fix merge: an append after a newline gets no second one | `renderer/panes/notes/lineMerge.ts` | `return current === '' \|\| current.endsWith('\n') ? current + text : `${current}\n${text}`;` | `return current + text;` | lineMerge.test.ts | KILLED |
| w-editor fix merge: an append to a text that ends with a newline glues lines | `renderer/panes/notes/lineMerge.ts` | `if (base === '' \|\| base.endsWith('\n')) return added;` | `if (base === '') return added;` | lineMerge.test.ts | KILLED |
| w-editor fix proposals: a row decision carries the revision of the click | `renderer/panes/notes/ProposalPanel.tsx` | `const revision = (preview ?? all)?.revision;` | `const revision = note.revision;` | NotePane.test.ts | KILLED (the first test survived: it did not move the pane's note; the test now holds the read of the new diff under way, and both this change and the old fresh read die) |
| w-editor fix note: a save in flight against an agent change is a conflict | `renderer/panes/notes/useNote.ts` | `  dispatch({ type: 'save_ended' });\n  dispatch({ type: 'remote', text: body.value.text, version: body.value.revision, by });` | `  dispatch({ type: 'conflict', theirs: body.value.text, version: body.value.revision, by });` | NotePane.test.ts | KILLED |
| w-editor fix note: the merged edits wait for the next save | `renderer/panes/notes/useNote.ts` | `if (stored !== undefined && stored !== current.version &&` | `if (false &&` | NotePane.test.ts | KILLED |
| w-editor fix note: Keep mine does not save | `renderer/panes/notes/useNote.ts` | `    latest.current = reduceDocument(latest.current, action);\n    void saveNow();` | `    latest.current = reduceDocument(latest.current, action);` | NotePane.test.ts | KILLED |
| w-editor fix note: Keep mine saves with the old version | `renderer/panes/notes/useNote.ts` | `    latest.current = reduceDocument(latest.current, action);\n    void saveNow();` | `    void saveNow();` | NotePane.test.ts | KILLED |
| w-editor fix buffer: an ended save stays saving | `renderer/panes/notes/documentBuffer.ts` | `    case 'save_ended':\n      return { ...state, saving: false };` | `    case 'save_ended':\n      return state;` | documentBuffer.test.ts | KILLED |
| w-editor fix mount: Keep mine does not save | `renderer/panes/mounts/useMountFile.ts` | `    latest.current = reduceDocument(latest.current, action);\n    void save();` | `    latest.current = reduceDocument(latest.current, action);` | MountFileView.test.ts | KILLED |
| w-editor fix mount: a dirty file is not saved when it is left | `renderer/panes/mounts/useMountFile.ts` | `      void leave(latest.current);` | `      void 0;` | MountFileView.test.ts | KILLED |
| w-editor fix mount: a read-only mount is written when the file is left | `renderer/panes/mounts/useMountFile.ts` | `const mayWrite = writableNow.current && current.conflict === undefined && !current.saving;` | `const mayWrite = current.conflict === undefined && !current.saving;` | MountFileView.test.ts | KILLED |
| w-editor fix mount: a read-only mount is written by Save | `renderer/panes/mounts/useMountFile.ts` | `if (!writableNow.current \|\| current.status !== 'ready'` | `if (current.status !== 'ready'` | MountFileView.test.ts | KILLED |
| w-editor fix mount: the edits of a file that could not be stored are dropped | `renderer/panes/mounts/useMountFile.ts` | `      unsaved.set(key, kept);` | `      void kept;` | MountFileView.test.ts | KILLED |
| w-editor fix mount: the kept edits do not meet the text on disk | `renderer/panes/mounts/useMountFile.ts` | `          dispatch({ type: 'remote', text: result.value.text, version: result.value.sha256, by: 'disk' });\n        }\n      } else {` | `        }\n      } else {` | MountFileView.test.ts | KILLED |
| w-editor fix mount: no notice for edits that cannot be saved | `renderer/panes/mounts/MountFileView.tsx` | `{!writable && dirtyOf(state) ? (` | `{false ? (` | MountFileView.test.ts | KILLED |
| w-editor fix view: a text above the bound is parsed | `renderer/panes/notes/markdownTree.ts` | `return text.length > PREVIEW_MAX_CHARS ? undefined : parseMarkdown(text);` | `return parseMarkdown(text);` | models.test.ts, MarkdownView.test.ts | KILLED |
| w-editor fix view: the last parse is not kept | `renderer/panes/notes/markdownTree.ts` | `  if (lastParse?.text === text) return lastParse.tree;\n` | `(removed)` | models.test.ts | KILLED |
| w-editor fix view: a long text follows every key | `renderer/panes/notes/useShownText.ts` | `if (value.length <= SHOWN_IMMEDIATE_CHARS) {` | `if (true) {` | useShownText.test.ts | KILLED |
| w-editor fix view: a short text waits for the pause | `renderer/panes/notes/useShownText.ts` | `if (value.length <= SHOWN_IMMEDIATE_CHARS) {` | `if (false) {` | useShownText.test.ts | KILLED |
| w-editor fix outline: no heading is marked | `renderer/panes/notes/DocumentBody.tsx` | `<Outline text={shown} current={cursor} onSelect={select} />` | `<Outline text={shown} onSelect={select} />` | NotePane.test.ts | KILLED |
| w-editor fix outline: the keys do not move the mark | `renderer/panes/notes/DocumentBody.tsx` | `          onKeyUp={follow}\n` | `(removed)` | NotePane.test.ts | KILLED |
| w-editor fix outline: the pointer does not move the mark | `renderer/panes/notes/DocumentBody.tsx` | `          onPointerUp={follow}\n` | `(removed)` | NotePane.test.ts | KILLED |
| w-editor fix tree: a declined question removes the node | `renderer/panes/TreePane.tsx` | `if (prompt !== undefined && !window.confirm(prompt)) return;` | `if (prompt !== undefined) window.confirm(prompt);` | TreePane.test.ts | KILLED |
| w-editor fix tree: a leaf without notes asks | `renderer/panes/TreePane.tsx` | `if (prompt !== undefined && !window.confirm(prompt)) return;` | `if (!window.confirm(prompt)) return;` | TreePane.test.ts | KILLED |
| w-editor fix proposals: a row decision reads a fresh preview at the click | `renderer/panes/notes/ProposalPanel.tsx` | `const revision = (preview ?? all)?.revision;` | `const revision = (await previewProposals(decided).then((fresh) => (fresh.ok ? fresh.value : undefined)))?.revision;` | NotePane.test.ts | KILLED |

### Open questions and what stays

- A note whose pane closes while the conflict banner shows, or while the stored text moved on, loses the unsaved text on the way out (`useNote` stores only a clean path; the mounted file keeps such text by mount and path). The notes have revisions, so the loss is smaller; the same keeping could be added for notes if the owner of the record wants it.
- Settled in the second round: `RestoreRemovedNotes` says where `note_restore` put the note.
- `CodeEditor` has no cursor event, so the outline follows the cursor from the focus, key up and pointer up events of the source. A cursor event in `renderer/editor` would be exact.
- Settled in the second round: `FileStateBanner` names the stored refusal.

### Cleanup (first fix round)

The removal of `/tmp/agide-w-editor-fix` (mutation driver and results, container suite logs, the parse measurement script) was denied by the permission system, as the removal of `/tmp/agide-w-editor` of the first round was; the coordinator removes both. The containers' copies are removed by the scripts.

## Fix round 2

Start: 2026-12-03T04:58:17Z
End: 2026-12-03T05:16:00Z

The remaining findings of the narrow review of the first fix round, and two follow-ups of the owner of `core/notes`.

### What changed per finding

| Finding | Change | Test |
|---|---|---|
| `/// <reference types="node" />` gave Node types to the whole renderer program | removed. `realNoteApi.setup.ts` loads the core modules that import Node (`InMemoryNoteFiles`, `InMemoryNoteService`, `createNoteHandlers`, `InMemoryTreeService`) with `import.meta.glob(..., { eager: true })`, which the type program does not follow, and states the little it uses of them in a local `CoreModules` type; the types it imports are from Node-free modules. No tsconfig changed | `pnpm typecheck` passes; a scratch file in `src/renderer` with `process.cwd()` and `Buffer.from` fails `tsc -p tsconfig.web.json` with TS2591 for both names (the file was removed afterwards); `noteApi.test.ts` and `NotePane.test.ts` still run against the real handlers |
| No test for the guard `!closed.current` on the retry after a merged conflict (reviewer mutation r-x8) | test added | `NotePane.test.ts`: the pane closes while the unmount save meets a stored change to other lines; the timers run past `AUTOSAVE_MS` and no second `note_save` goes out and the stored text stays |
| A save in flight from the autosave timer that meets an agent change replacing another line (hunk path) | test added | `NotePane.test.ts`: the autosave is held, the agent replaces line two, no banner, the buffer holds both replacements, the retry stores them |
| `FileStateBanner` named no reason | reads `note.file.refusal` and says "The file of this note cannot be used because <describeFileRefusal>" with the path in parentheses; a refused file without a stored reason keeps the old sentence; a missing file is unchanged | `NotePane.test.ts`, group "the banner of a refused file": one case per cause (the table is a `Record<FileRefusal, true>`, so a new cause stops the typecheck until it has a case), a test that no two causes share a sentence, and the cases without a reason and for a missing file |
| `RestoreRemovedNotes` said "Restored" only | the row says where the note went: the folder it was removed from, the nearest folder above it that is left, or the top of the tree; the call is `noteApi.restoreNote`, which reads `placement`. An answer without a known placement is a success that says "Restored.", because the note exists and a retry would find the copy used up. The doc comment now describes the three places | `notesViews.test.ts`: a case per placement, the unknown placement, and the restore of a copy among several |
| The e2e backend and the fakes answered `note_restore` with `{}` | `e2e/notesBackend.ts` answers `note_recovery_list` and `note_restore` from the in-memory service (the `RestoredNote` shape); the fake of `notesViews.test.ts` answers with `{ note, folderId, placement }` | typecheck of `tsconfig.node.json` |
| Hygiene: a count in the prose, the Send test, `app/test-results` | the sentence is reworded; the statement about the save in flight says which tests start from Cmd+S; the directory is listed under Cleanup, not claimed removed | n/a |

The restore notice has no real click: no surface renders `RestoreRemovedNotes` yet (`ItemCardExtras` of i-notes does), so the e2e specs cannot reach it. The refused-file banner has no real step either: the in-memory file layer of the e2e backend refuses without a cause, so the banner shows the sentence without a reason there.

### Differences from the record

The built behaviour of this round follows the record: section 4.7 says that a refused file carries its cause (`hard_link` among them) and that the banner says so, and section 4.2 says that `note_restore` answers `{ note, folderId, placement }` and that the card says where the note went. The one trade-off is the loading of the core services in `realNoteApi.setup.ts`, listed under the open questions.

### Files outside the row that were touched

None. `docs/parity.md`, `scripts/mutation-checks.mjs`, `vitest.config.ts`, `renderer/editor`, `renderer/ui` and the contract files are unchanged. `FileStateBanner`, `noteApi.ts`, `useNote.ts` (unchanged), the tests and `realNoteApi.setup.ts` sit in `renderer/panes/notes`; `RestoreRemovedNotes.tsx` and `e2e/notesBackend.ts` are in the row.

### Verification of the fix round 2

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run` of `panes/notes`, `panes/mounts`, `panes/tree`, `panes/TreePane.test.ts` and `core/notes/noMarkup.test.ts` (host, explicit files) | all pass |
| `docker-suite.sh src/renderer/panes src/core/notes/noMarkup.test.ts` | all pass |
| `docker-suite.sh` (whole suite) | only the known failures: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review` (the failures listed in the header of the script); no file of this step fails |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `pnpm build` and `AGIDE_HIDDEN=1 pnpm e2e e2e/notes.spec.ts e2e/mounts.spec.ts e2e/tree.spec.ts` (host) | build passes; all specs pass |
| `docker-mutate.sh`, entries below | all KILLED |

### Mutation entries for i-notes (fix round 2)

The prefix of the names is `w-editor fix2 `.

| Name | File | From | To | Tests | Result |
|---|---|---|---|---|---|
| w-editor fix2 note: a pane that closed schedules a retry save (r-x8) | `renderer/panes/notes/useNote.ts` | `&& !closed.current &&` | `&&` | NotePane.test.ts | KILLED |
| w-editor fix2 banner: the refusal reason is ignored | `renderer/panes/notes/FileStateBanner.tsx` | `because ${describeFileRefusal(refusal)}` | `because ${describeFileRefusal(undefined)}` | NotePane.test.ts | KILLED |
| w-editor fix2 banner: a refusal without a reason is named | `renderer/panes/notes/FileStateBanner.tsx` | `return refusal === undefined ? 'The file of this note is in a place a note may not use' :` | `return` | NotePane.test.ts | KILLED |
| w-editor fix2 restore: a note at the top is said to be in its folder | `renderer/panes/inbox/RestoreRemovedNotes.tsx` | `top: 'Restored at the top of the tree, because no folder above its old place is left.',` | `top: 'Restored to the folder it was removed from.',` | notesViews.test.ts | KILLED |
| w-editor fix2 restore: an unknown placement is taken as it is | `renderer/panes/notes/noteApi.ts` | `PLACEMENTS.find((known) => known === placement)` | `(placement as RestoredNote['placement'])` | notesViews.test.ts | KILLED |
| w-editor fix2 restore: the row never says where | `renderer/panes/inbox/RestoreRemovedNotes.tsx` | `result.value.placement === undefined ? 'Restored.' : PLACEMENT_NOTICE[result.value.placement]` | `'Restored.'` | notesViews.test.ts | KILLED |
| w-editor fix2 note: a save in flight from the autosave is a conflict | `renderer/panes/notes/useNote.ts` | `  dispatch({ type: 'remote', text: body.value.text, version: body.value.revision, by });\n  return` | `  dispatch({ type: 'conflict', theirs: body.value.text, version: body.value.revision, by });\n  return` | NotePane.test.ts | KILLED (the new autosave test fails too: checked on the host with `-t "autosave is in flight"`; the Cmd+S tests of the first round also die) |

Not covered by a mutation run: the `import.meta.glob` of `realNoteApi.setup.ts` (the typecheck probe above is its check).

### Open questions

- `realNoteApi.setup.ts` types the core services by hand (`CoreModules`); if the owner of the tsconfigs adds a Node-typed project for tests that use the core services, the file could import them directly again.
- The same keeping of unsaved text for a closed note pane that the mounted file has (first round, open questions) is still open.

### Cleanup

`app/test-results` (gitignored; only `.last-run.json`, written by the e2e run of this round) is listed for the coordinator. My temporary directory `/tmp/agide-notes-workers-fix2/w-editor-fix2` (mutation outputs, suite logs, copies of files from before my edits) is removed; the path is gone. The containers' copies are removed by the scripts. The directories of the earlier rounds that earlier notes list (`/tmp/agide-w-editor`, `/tmp/agide-w-editor-fix`) are still for the coordinator.
