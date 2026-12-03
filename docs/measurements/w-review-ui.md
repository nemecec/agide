# Review GUI on Monaco (w-review-ui)

Start: 2026-12-02T23:33:24Z
End: 2026-12-03T00:25:00Z

## Work

The step w-review-ui of record 0047: the review GUI of section 5.7 and the zones of section 5.8, under `app/src/renderer/panes/review`, with the e2e spec, its backend and the visual phase. The contract files (`reviewApi.ts`, `reviewKeymap.ts`, `visibleDwell.ts` and their tests) are used as they are; `renderer/editor` is used and not edited.

- Layout. `ChangesetView` keeps its header, banners, `ActionBar` and summary, and shows the files as `FileList` beside `DiffFileView` (toolbar `DiffToolbar` above it). Comments on the changeset as a whole sit in the summary (`ChangesetThreads`). The batch of draft threads is listed below.
- File list. Status, escaped path, counts, unseen hunks, open threads, highest rung of the reasons, the chips "Flagged" and "You edited this file", and at rung D the "Flagged files only" switch, on by default while a file is flagged.
- Diff. `DiffFileView` reads both sides through `review_file_text`, gives `DiffView` the pair of models (the diff editor stays mounted across files and keeps the old file on screen, with an overlay, while the next loads), and draws: a header zone above each stored hunk (`HunkHeaderZone`), gutter bars for seen and unseen hunks, a glyph and a zone for each finding (`FindingZone`), a range shade and a zone for each thread (`ThreadZone`), file threads above line one, and the composer under the selected range. Files without hunks (binary, link, submodule, mode only, rename) show the metadata view with "Mark seen" and file threads; a large file shows the diff with file threads only. When the whole texts cannot be read the stored hunks show as text (`StoredHunks`) so they can still be read and marked seen.
- Seen. `useVisibleDwell` feeds `hunkShareInView` and `dwellRule` of `visibleDwell.ts` with the ranges `DiffView` reports: added and context lines in the modified editor, removed lines in the original editor side by side or by the line they are drawn after inline. A hunk is reported once, only in a focused window and a visible document. M, Shift+M and the header button mark by hand.
- Keys. `reviewKeymap.matchReviewKey` is bound on the frame of the diff in the capture phase, for events from Monaco's input (the edit context or its text areas), never from a zone or a button. Keys typed in a composer stay in it (the zone stop of `ViewZoneHost`; the frame ignores the zone as well). J, K, Shift+J, Shift+K and N move a cursor held by `ChangesetView` over `walkModel` steps (hunks in file order, one step for a file without hunks, across files); C, Enter, M, Shift+M, V, U and F7 act in the diff; Shift+F7 and Escape in the editor are left to Monaco.
- Threads. `ThreadComposer` stores the text a second after the last keystroke, on Cmd+Enter and on the way out; `NewThreadCard` creates the thread with the first text and edits that message afterwards; `ThreadZone` edits the draft message, replies, resolves, reopens, deletes (the thread when never sent, else the draft message), turns an outdated line thread into a file thread, and shows the snapshot in "What the agent will see" with the symbol and how it was found, the earlier snapshot of a moved thread, and the agent's replies with their chip. Stores of one zone run one after the other. The composer takes the focus again until its node is part of the page, since a view zone's node joins the page after React drew into it.
- Line by line. At rung E the walk starts by itself (switch "Line by line" leaves it); unchanged lines stay collapsed; the header names the step and what is unseen; the dwell rule is the rule of rung E. Accept stays refused by the manager until every hunk and every file without hunks is seen.
- Changes since the previous changeset. The menu entry reads the superseded changeset, finds the same path and puts that file's new side on the old side; no line thread is anchored then, old-side threads and findings move above line one or out of the diff, and the chip says so.
- Edits in the worktree. `file_user_edits` gives the chip; edits saved after the capture give a notice above the actions, and Accept asks first, naming the files that stay in the worktree.
- Send-back dialog. Lists the threads that go and those left out, asks `review_send_back` with `preview` after the message or the ticked findings change, shows what was cut and the message as text, and confirms only when the preview of the current input is ready.
- Removed: `HunkView`, `FileView` and their tests, `reviewStubs.test.ts`, the line-comment draft model (`LineDraft`, `draftsOf`, `splitDrafts`) and the paging helpers of `hunkModel.ts`. `useDwell` stays for the summary. `reviewTestApi.ts` is now `reviewTestApi.setup.ts`, so the coverage exclude of `**/*.setup.ts` applies to this test helper as it does to `fakeMonaco.setup.ts`.
- e2e: `e2e/review.spec.ts` on the real Monaco in hidden windows, with `e2e/reviewBackend.ts` registering whole texts for each captured file (`fileTexts`) and `editor_settings`; `scripts/lib/visual/phaseReview.mjs` rewritten for the new screens (syntax checked, not run).

## Differences from the record

- Hunk header zones always sit in the modified editor, below the line before the hunk's first new line (below the given line for a pure removal), not in the original editor for a pure removal: the original editor is a gutter inline, so a zone there cannot show.
- Old-side zones inline: Monaco's inline break at 900 px of width happens by itself, so the pane measures its diff body and treats it as inline below that width; an old-side thread or finding then goes to the modified editor after the line that the removed block is drawn after (from the stored hunk, not from Monaco's diff). This is the rule the open items of w-monaco asked the pane to take.
- Mark file seen (menu, Shift+M) applies to files without hunks only, as the record says; a file with hunks is seen through its hunks.
- The review key map is bound while Monaco's input has the focus; a file without hunks has no editor, so its frame takes the focus and the keys work there.
- `ThreadZone.onAction` answers with the thread the manager returned (`ActionResult`), not a message; the zone needs the id of the draft message it created before the reload arrives. `ChangesetThreads.onCreate` answers the same way.
- "Mark seen" by Shift+M on a closed changeset does nothing, as do C and M.
- A thread is shown in its zone while a composer that created it is open, and listed once it closes.

## Files outside the row that were touched

None in the first step. The fix step below touches `renderer/editor/editor.css` (w-monaco's file) for the first finding only. `docs/parity.md` is unchanged by `pnpm parity`.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass, also after the last edit |
| `vitest run src/renderer/panes/review` (host) | 23 files, 281 tests: pass |
| `docker-suite.sh` (whole suite, final run) | 7 files and 12 tests fail, the known ones (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`); none of this row |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm build` (host, as part of `pnpm e2e`) | pass |
| `pnpm parity` (host) | ok; `docs/parity.md` unchanged |
| `AGIDE_HIDDEN=1 pnpm e2e e2e/review.spec.ts e2e/reviewLadder.spec.ts` (host) | 6 tests: pass |
| `docker-mutate.sh` for every entry below | all killed (some survived the first run and each got a test: a thread zone's non-field element, a resolved thread with a draft, the walk's collapse with the profile expanding, the walk's start) |
| `docker-suite.sh --coverage src/renderer/panes/review` | 23 files pass; the directory reads 96.28 statements, 89.94 branches, 96.95 functions, 98.88 lines |

## Coverage lines for i-editor

`src/renderer/panes/review/**` stays at the existing line of `vitest.config.ts` (95, 83, 96, 97); the new files raise it. No new threshold or exclude is needed. The coverage of the directory in the container (Linux, macOS-only tests skipped):

| File | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| ActionBar.tsx | 92.3 | 88.37 | 100 | 100 |
| ChangesetThreads.tsx | 100 | 100 | 100 | 100 |
| ChangesetView.tsx | 95.93 | 87.27 | 100 | 98.42 |
| DiffFileView.tsx | 96.06 | 90.86 | 98.33 | 99 |
| DiffToolbar.tsx | 100 | 100 | 100 | 100 |
| FileList.tsx | 100 | 100 | 100 | 100 |
| NewThreadCard.tsx | 96.15 | 90 | 85.71 | 100 |
| ReviewDialogs.tsx | 94 | 77.77 | 93.75 | 95.23 |
| ThreadComposer.tsx | 96.92 | 84 | 100 | 100 |
| ThreadZone.tsx | 97.1 | 94.04 | 96.29 | 100 |
| diffModel.ts | 100 | 97.36 | 100 | 100 |
| walkModel.ts | 100 | 100 | 100 | 100 |
| useFileTexts.ts | 94.28 | 93.18 | 100 | 100 |
| visibleDwell.ts (contract) | 100 | 100 | 100 | 100 |

The coverage table was taken before the last small edits (the walk's start, one more test file change); the figures can differ by a line.

## Mutation entries for i-editor

Entries for `scripts/mutation-checks.mjs`, prefix `w-review-ui `; each was run with `docker-mutate.sh` against the files named. The record's targets a thread zone without the key stop, a zone with `suppressMouseDown` and the dwell ratio of rung E lowered to the rung C value are covered: the first two belong to `ViewZoneHost` (w-monaco's entries), the third is the entry "dwell: rung E reads with the rule of rung C" below and the entry "c-editor dwell" of c-editor.

Moved to i-editor by name: the entry "pane: Escape does not close the comment box" (file `HunkView.tsx`, removed) is replaced by "w-review-ui composer: Escape does not leave" in `ThreadComposer.tsx`; no entry names `FileView.tsx`.

| Name | File | From | To | Tests | Result |
|---|---|---|---|---|---|
| w-review-ui keys: a key typed in a thread zone reaches the review map | `DiffFileView.tsx` | `if (target.closest(ZONE_SELECTOR) !== null) return false;` | `(removed)` | DiffFileView.test.ts | KILLED |
| w-review-ui keys: a button of the frame takes review keys | `DiffFileView.tsx` | `target.matches(EDITOR_INPUT_SELECTOR) \|\| target.closest(FIELD_SELECTOR) === null` | `true` | DiffFileView.test.ts | KILLED |
| w-review-ui dwell: rung E reads with the rule of rung C | `DiffFileView.tsx` | `dwellRule(detail.changeset.rung, settings, changedLines)` | `dwellRule('C', settings, changedLines)` | DiffFileView.test.ts | KILLED |
| w-review-ui dwell: a closed changeset takes dwell marks | `DiffFileView.tsx` | `enabled: interactive && current,` | `enabled: current,` | DiffFileView.test.ts | KILLED |
| w-review-ui dwell: counts without the window focus | `useVisibleDwell.ts` | `document.hasFocus() && document.visibilityState === 'visible'` | `true` | useVisibleDwell.test.ts | KILLED |
| w-review-ui dwell: a hunk is reported twice | `useVisibleDwell.ts` | `if (reported.current.has(target.key)) continue;` | `(removed)` | useVisibleDwell.test.ts | KILLED |
| w-review-ui dwell: half of a hunk is enough at every rung | `useVisibleDwell.ts` | `>= needed.ratio` | `>= 0.5` | useVisibleDwell.test.ts | KILLED |
| w-review-ui dwell: removed lines are counted in the original editor inline | `diffModel.ts` | `(sideBySide ? hunkShareInView(run.oldRange, visible.original)` | `(true ? hunkShareInView(run.oldRange, visible.original)` | diffModel.test.ts | KILLED |
| w-review-ui threads: an old-side range outside one hunk is accepted | `diffModel.ts` | `for (let line = startLine; line <= endLine; line += 1) if (!geometry.oldLines.has(line)) return false;` | `(removed)` | diffModel.test.ts, DiffFileView.test.ts | KILLED |
| w-review-ui threads: a line comment against the previous changeset | `diffModel.ts` | `if (input.sincePrevious) return { ok: false` | `if (false) return { ok: false` | diffModel.test.ts, DiffFileView.test.ts | KILLED |
| w-review-ui threads: a large file takes a line comment | `diffModel.ts` | `if (input.file.kind === 'large') return` | `if (false) return` | diffModel.test.ts, DiffFileView.test.ts | KILLED |
| w-review-ui threads: the range limit is ignored | `diffModel.ts` | `endLine - startLine + 1 > EDITOR_LIMITS.rangeMaxLines` | `endLine - startLine + 1 > 100000` | diffModel.test.ts | KILLED |
| w-review-ui threads: an outdated thread sits under its old lines | `diffModel.ts` | `thread.anchorState === 'outdated' \|\| (sincePrevious` | `false \|\| (sincePrevious` | diffModel.test.ts, DiffFileView.test.ts | KILLED |
| w-review-ui threads: the old side is drawn against another changeset | `diffModel.ts` | `const oldUsable = input.sideBySide && input.sincePrevious !== true;` | `const oldUsable = input.sideBySide;` | diffModel.test.ts | KILLED |
| w-review-ui send-back: confirm before the preview is ready | `ReviewDialogs.tsx` | `canConfirm={preview.status === 'ready'}` | `canConfirm` | ChangesetView.test.ts | KILLED |
| w-review-ui send-back: an outdated thread is listed as carried | `reviewModel.ts` | `live: drafts.filter((thread) => thread.anchorState !== 'outdated' && thread.state !== 'resolved')` | `live: drafts.filter((thread) => thread.state !== 'resolved')` | reviewModel.test.ts, ChangesetView.test.ts | KILLED |
| w-review-ui composer: the store waits ten milliseconds | `ThreadComposer.tsx` | `export const STORE_DELAY_MS = 1_000;` | `export const STORE_DELAY_MS = 10;` | ThreadComposer.test.ts | KILLED |
| w-review-ui composer: Escape does not leave (moved from HunkView, "pane: Escape does not close the comment box") | `ThreadComposer.tsx` | `if (event.key === 'Escape') {` | `if (false) {` | ThreadComposer.test.ts | KILLED |
| w-review-ui composer: a plain Enter saves | `ThreadComposer.tsx` | `matchReviewKey(event, { inComposer: true }) === 'save-draft'` | `event.key === 'Enter'` | ThreadComposer.test.ts | KILLED |
| w-review-ui composer: a text area that joins the page later is not focused | `ThreadComposer.tsx` | `else if (attempts < FOCUS_ATTEMPTS) {` | `else if (false) {` | ThreadComposer.test.ts | KILLED |
| w-review-ui thread zone: a thread sent before is deleted whole | `ThreadZone.tsx` | `if (neverSent(current)) return { action: 'delete'` | `if (true) return { action: 'delete'` | ThreadZone.test.ts | KILLED |
| w-review-ui thread zone: stores run in parallel | `ThreadZone.tsx` | `const next = chain.current.then(async (): Promise<ActionResult \| undefined> => {` | `const next = Promise.resolve().then(async (): Promise<ActionResult \| undefined> => {` | ThreadZone.test.ts | KILLED |
| w-review-ui thread zone: a resolved thread keeps its composer | `ThreadZone.tsx` | `const composing = interactive && !resolved && (draft` | `const composing = interactive && (draft` | ThreadZone.test.ts | KILLED |
| w-review-ui thread zone: agent text is not escaped | `ThreadZone.tsx` | `{plainText(message.body, { multiline: true })}` | `{message.body}` | ThreadZone.test.ts | KILLED |
| w-review-ui thread zone: a file thread offers to keep itself as a file comment | `ThreadZone.tsx` | `outdated && shown.anchor.level === 'line' ?` | `outdated ?` | ThreadZone.test.ts | KILLED |
| w-review-ui thread zone: a reply cannot be told from a draft by its chip | `ThreadZone.tsx` | `variant={reply?.replyState === 'done' ? 'primary' : 'secondary'}` | `variant="secondary"` | ThreadZone.test.ts | KILLED |
| w-review-ui new thread: the card closes after a failed save | `NewThreadCard.tsx` | `.then((ok) => ok && onClose())` | `.then(() => onClose())` | NewThreadCard.test.ts | KILLED |
| w-review-ui new thread: every store creates a thread | `NewThreadCard.tsx` | `if (known === undefined) {` | `if (true) {` | NewThreadCard.test.ts | KILLED |
| w-review-ui changeset view: edits before the capture count as after it | `ChangesetView.tsx` | `edit.createdAt > changeset.createdAt` | `edit.createdAt < changeset.createdAt` | ChangesetView.test.ts | KILLED |
| w-review-ui changeset view: the walk lets unchanged lines expand | `ChangesetView.tsx` | `const collapse = walk ? true : (collapseChoice ?? defaults.collapse);` | `const collapse = collapseChoice ?? defaults.collapse;` | ChangesetView.test.ts | KILLED |
| w-review-ui changeset view: rung E does not start the walk | `ChangesetView.tsx` | `useEffect(() => setWalk(changeset.rung === 'E'), [changeset.rung]);` | `useEffect(() => setWalk(false), [changeset.rung]);` | ChangesetView.test.ts | KILLED |
| w-review-ui changeset view: rung D lists every file | `ChangesetView.tsx` | `useState(changeset.rung === 'D' && detail.files.some(` | `useState(false && detail.files.some(` | ChangesetView.test.ts | KILLED |
| w-review-ui changeset view: the reload ignores the event of a thread | `useReviewQuery.ts` | `\|\| event.type === 'review.thread'` | `(removed)` | ChangesetView.test.ts | KILLED |
| w-review-ui action bar: Accept without asking about the edits of the user | `ActionBar.tsx` | `(unmerged.length > 0 ? setOpen('accept-edits') : void doAccept())` | `void doAccept()` | ChangesetView.test.ts | KILLED |
| w-review-ui file list: no chip for the edit of the user | `FileList.tsx` | `editedPaths.includes(path)` | `false` | FileList.test.ts | KILLED |
| w-review-ui file list: the path is not escaped | `FileList.tsx` | `<span className="review-file-name">{fileLabel(file)}</span>` | `<span className="review-file-name">{file.newPath}</span>` | FileList.test.ts | KILLED |
| w-review-ui file list: resolved threads are counted as open | `reviewModel.ts` | `threads.filter((thread) => thread.state !== 'resolved').length` | `threads.length` | FileList.test.ts, reviewModel.test.ts | KILLED |
| w-review-ui diff: Shift+M marks a file that has hunks | `DiffFileView.tsx` | `if (interactive && hunks.length === 0 && !seenFile.seen) void markFile();` | `if (interactive && !seenFile.seen) void markFile();` | DiffFileView.test.ts | KILLED |
| w-review-ui diff: M marks on a changeset that takes no decisions | `DiffFileView.tsx` | `if (interactive && hunk !== undefined && !seenSet.has(hunk.hunkHash)) void mark(hunk, 'marked');` | `if (hunk !== undefined && !seenSet.has(hunk.hunkHash)) void mark(hunk, 'marked');` | DiffFileView.test.ts | KILLED |
| w-review-ui diff: C comments on a changeset that takes no decisions | `DiffFileView.tsx` | `case 'comment':\n        if (interactive) comment(side);` | `case 'comment':\n        comment(side);` | DiffFileView.test.ts | KILLED |
| w-review-ui diff: narrow panes keep old-side zones in the hidden original editor | `DiffFileView.tsx` | `const effectiveSideBySide = sideBySide && !(width > 0 && width < SIDE_BY_SIDE_MIN_WIDTH);` | `const effectiveSideBySide = sideBySide;` | DiffFileView.test.ts | KILLED |
| w-review-ui diff: an old-side finding is drawn against the previous changeset | `DiffFileView.tsx` | `if (sincePrevious && finding.side === 'old') continue;` | `(removed)` | DiffFileView.test.ts | KILLED |
| w-review-ui diff: a binary file gets an editor | `DiffFileView.tsx` | `const showsText = file.kind === 'large' \|\| (hunks.length > 0 && file.kind === 'text');` | `const showsText = true;` | DiffFileView.test.ts | KILLED |
| w-review-ui diff: the old side is not the previous changeset | `useFileTexts.ts` | `const oldSide = sincePrevious ?` | `const oldSide = false ?` | DiffFileView.test.ts | KILLED |
| w-review-ui walk: the next unseen hunk does not wrap | `walkModel.ts` | `?? steps.slice(0, Math.max(at, 0)).find((step) => !isSeen(step))` | `(removed)` | walkModel.test.ts | KILLED |
| w-review-ui walk: files without hunks are not counted as unseen | `walkModel.ts` | `unseenFiles: unseen.filter((step) => step.hunkIdx === null).length` | `unseenFiles: 0` | walkModel.test.ts | KILLED |
| w-review-ui toolbar: unchanged lines can be expanded during the walk | `DiffToolbar.tsx` | `disabled={props.walk}` | `disabled={false}` | DiffToolbar.test.ts | KILLED |
| w-review-ui toolbar: compare without a previous changeset | `DiffToolbar.tsx` | `disabled: !props.hasPrevious` | `disabled: false` | DiffToolbar.test.ts | KILLED |
| w-review-ui hunk header: Mark seen on a hunk that is seen | `HunkHeaderZone.tsx` | `{interactive && !seen ? (` | `{interactive ? (` | zones.test.ts | KILLED |
| w-review-ui stored hunks: the body is not escaped | `StoredHunks.tsx` | `{plainText(hunk.body, { multiline: true })}` | `{hunk.body}` | zones.test.ts | KILLED |
| w-review-ui composer: Escape does not store the pending text | `ThreadComposer.tsx` | `    storeChange(latest.current.text);\n    onLeave();` | `    onLeave();` | ThreadComposer.test.ts, ThreadZone.test.ts, NewThreadCard.test.ts | KILLED |
| w-review-ui composer: Cancel keeps the typed text on screen | `ThreadComposer.tsx` | `    setText(latest.current.stored);\n` | `(removed)` | ThreadComposer.test.ts, ThreadZone.test.ts | KILLED |
| w-review-ui composer: Cancel keeps the typed text for a later store | `ThreadComposer.tsx` | `    latest.current.text = latest.current.stored;\n` | `(removed)` | ThreadComposer.test.ts | KILLED |
| w-review-ui dwell: counts against the previous changeset | `DiffFileView.tsx` | `enabled: interactive && current && !sincePrevious,` | `enabled: interactive && current,` | DiffFileView.test.ts | KILLED |
| w-review-ui toolbar: the comparison is offered during the walk | `DiffToolbar.tsx` | `disabled: !props.hasPrevious \|\| (props.walk && !props.sincePrevious), run` | `disabled: !props.hasPrevious, run` | DiffToolbar.test.ts | KILLED |
| w-review-ui toolbar: the comparison cannot be left during the walk | `DiffToolbar.tsx` | `(props.walk && !props.sincePrevious)` | `props.walk` | DiffToolbar.test.ts | KILLED |
| w-review-ui send-back: the cut is named by id | `ReviewDialogs.tsx` | `trimmedByPlace(preview.trimmed, drafts).map(` | `preview.trimmed.map(` | ChangesetView.test.ts | KILLED |
| w-review-ui send-back: an id that is not listed is dropped from the notice | `reviewModel.ts` | `return thread === undefined ? entry : ` | `return thread === undefined ? '' : ` | reviewModel.test.ts, ChangesetView.test.ts | KILLED |
| w-review-ui accept dialog: path not escaped | `ReviewDialogs.tsx` | `<li key={path}>{plainText(path)}</li>` | `<li key={path}>{path}</li>` | ChangesetView.test.ts | KILLED |
| w-review-ui user edits banner: path not escaped | `ChangesetView.tsx` | `{paths.map((path) => plainText(path)).join(', ')}` | `{paths.join(', ')}` | ChangesetView.test.ts | KILLED |
| w-review-ui hunk header: section not escaped | `HunkHeaderZone.tsx` | `{plainText(hunk.section)}` | `{hunk.section}` | zones.test.ts | KILLED |
| w-review-ui send-back: preview text not escaped | `ReviewDialogs.tsx` | `{plainText(preview.text, { multiline: true })}` | `{preview.text}` | ChangesetView.test.ts | KILLED |
| w-review-ui changeset view: a merged changeset takes comments | `ChangesetView.tsx` | ` && changeset.mergedCommit === null;` | `;` | ChangesetView.test.ts | KILLED |
| w-review-ui ThreadZone: Escape in an empty reply composer leaves it open | `src/renderer/panes/review/ThreadZone.tsx` | `            setReplying(false);\n            onLeave?.();\n          }}\n        />` | `            onLeave?.();\n          }}\n        />` | `src/renderer/panes/review/ThreadZone.test.ts` | killed by the test of the empty reply composer |

## What took long

Real Monaco in a hidden window. Several things showed only there: Monaco 0.57 takes the keys on a `native-edit-context` element and not on a text area; a view zone's node is not part of the page when React draws the composer into it, so the focus of `autoFocus` is lost; Monaco loads at the first diff, so a focus asked for at the click arrived before the editor existed; and a pane under 900 px gets the inline diff by itself. Each has a test of its own now (the focus tests, the key tests with the edit context selector, the narrow case).

## Not done

- `scripts/lib/visual/phaseReview.mjs` was written and syntax checked; `pnpm visual-check` was not run, as ordered.
- Real input in a shown window, IME in a composer, VoiceOver, clipboard: not verified (hidden windows with CDP key events).
- The agreement of Monaco's diff lines with git's hunks on a corpus: not verified; the seen bars and headers use git's line ranges.
- Persistence of a draft across a restart is shown with the in-memory manager that lives in the test process; the SQLite storage is w-threads' and has its own test.
- A file whose whole text `review_file_text` cannot read shows its stored hunks as text; the handler answers from the manager in `main/modules/review.ts`, and the e2e backend registers the texts.

## Open questions

- `DiffViewHandle.focus()` before the editor exists does nothing; the pane waits for `onReady` and asks again. A contract change could return whether it took the focus.
- A key map needs to know Monaco's own input element (`native-edit-context`, `inputarea`, `ime-text-area`); `renderer/editor` could export the selector so that a Monaco upgrade changes one place.
- The inline break at 900 px is read in the pane; `DiffViewHandle` could report the layout Monaco chose.

## Cleanup

The scratch folder `/tmp/agide-w-review-ui` (entries, results, logs of the container runs) could not be removed by the agent, since the removal was denied; the coordinator removes it. The container run folders were removed by the scripts.

## Fix step: findings of the independent review

Start: 2026-12-03T00:45:44Z
End: 2026-12-03T01:05:04Z

The review of this step found a blocker, a major finding, several minor ones and missing tests. Each is applied.

- Mouse clicks in zones (blocker). Monaco draws its line layer after its zone layer, so a real click on a control in a zone landed on the editor lines; `fill`, `focus` and dispatched events skip hit testing, which is why the first step and the probes of w-monaco did not see it. `renderer/editor/editor.css` (w-monaco's file, the only change outside the row) gives the zone node `z-index: 1` inside `.view-zones`. The layer that holds the lines and the zones is `.lines-content`, which Monaco sets to `contain: strict`; that is a stacking context, so the level does not leave the editor (read from the computed styles in the running window). `ViewZoneHost.tsx` and its test are unchanged. The same zone node serves the original editor, the inline layout and the old-side zones, and the e2e steps below click in each of them.
- The guard is the e2e spec only: jsdom cannot hit-test, so no unit test and no `scripts/mutation-checks.mjs` entry holds this decision. It was checked as a mutation by hand: with the rule emptied, the steps of `e2e/review.spec.ts` that click in a zone fail (finding zone, Reply, old-side finding zone, old-side text area), each with the element that the mouse reached (`view-lines`); with the rule back all pass.
- Escape in a composer (major). `ThreadComposer` has `onLeave` for Escape: it stores the pending text first and leaves for the diff; the text area shows what is stored. `onCancel` stays the explicit discard: it drops the pending text and resets the text area and the text that a later store would send to the last stored text. `NewThreadCard` creates the thread from the pending text on Escape and closes; `ThreadZone` passes both to the diff's focus.
- Changes since the previous changeset (minor). The dwell is off in that mode (`enabled: interactive && current && !sincePrevious`); hunks turn seen by the button or the keys only. The toolbar entry that turns the comparison on is disabled while the walk is on and stays usable to leave a comparison that is on.
- Send-back notice (minor). `trimmedByPlace` in `reviewModel.ts` replaces the thread id at the start of each cut entry with the place of the listed thread (`path:lines`); an entry whose id is not listed stays as it came.
- Escaping and merged changesets (minor). Tests with a bidirectional control in the hunk section, the accept-edits path list, the user-edits banner and the send-back preview; a test that a merged changeset offers no comment, mark, reply, resolve or composer control and that the key C opens no composer. All the survivors of the review's mutation run are killed (entries above).
- e2e (minor). Zone content is asserted with `toBeVisible` and the finding zone is hit-tested; the message on the batch of lapsed threads says what is checked. New helpers `clickControl` (visibility, `elementFromPoint` at the centre of the control, then a mouse click) and `expectReachable`. New steps: a test that clicks the header button, the file comment composer (text area, Save draft), Resolve, Reopen, Delete, the context disclosure, a line composer and Cancel, and hit-tests the finding zone; Reply, Save draft, Delete of a draft message, Resolve, Reopen and Keep as file comment inside the range-comment test; a test of the old-side finding and thread in the original editor and inline; a test of the changes since the previous changeset (chip, the refusal of C with its notice, an old-side thread above line one, the way back). The visual phase types and clicks instead of `fill` and Cmd+Enter.
- Stale statements corrected: the note said `review_file_text` answers `not_built` (the handler is in `main/modules/review.ts`), and the doc comments of `changesetLevelThreads` and `ChangesetThreads` said they include file threads of files without hunks (the code passes changeset-level threads; file threads show with their file).

### Verification of the fix step

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run src/renderer/panes/review src/renderer/editor` (host, explicit directories of pure tests) | pass |
| `docker-suite.sh` (whole suite) | failing files are the known ones: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`; nothing else |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm build` (host) | pass |
| `pnpm parity` (host) | ok; `docs/parity.md` unchanged |
| `AGIDE_HIDDEN=1 pnpm e2e e2e/review.spec.ts e2e/reviewLadder.spec.ts e2e/files.spec.ts` (host) | all pass |
| `docker-mutate.sh` for each new entry | all killed; one survived at first (the text a later store would send after Cancel) and got a test |

### Not done in the fix step

- The e2e steps use the real mouse through Playwright's CDP input in hidden windows; a shown window with a trackpad, IME and VoiceOver are not verified.
- Rung E with the comparison entry: the toolbar rule is held by the unit test; no e2e step walks at rung E with a previous changeset.
- The visual phase was edited and syntax checked; `pnpm visual-check` was not run.
