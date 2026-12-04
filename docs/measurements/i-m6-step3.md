# i-m6-step3: integration of step 3 of milestone 6

Start: 2026-12-04T10:04:22Z. End: 2026-12-04T11:01:41Z.

Record: `docs/decisions/0043-milestone-6-architecture-and-contracts.md` (section 5, the amendment table, step 4 of the order, sections 6, 7, 14 and 15). Slices: w-approvals (with its Fix round 1) and w-summary, with their notes in `docs/measurements/`. The notes of this step are section 16 of 0043.

## Work

- Wiring: `main/modules/inbox.ts` already registered the summary commands with `createSummaryHandlers({ db, events, inbox, tree, sessions, profile })` from the contracts step; the unregister call at the module's stop now ends the run of the summarizer through `dispose`. `main/modules.ts` creates one `PostRate` and passes it to the inbox and ask modules.
- Parity: `pnpm parity` left `docs/parity.md` unchanged; the slices added no command id or binding (the registrations came with the contracts step). `hook_approval_answer`, `session_set_mode`, `session_summarize` and `session_summary_get` are exempt from MCP with their reasons, and the parity test checks that no exempt command is a tool. `session_summarize` stays exempt (section 4.8). One gap is outside the exempt list: `session_send_text` (Open items).
- Contract tests (`main/modules/m6Modules.test.ts`): the `not_built` list is empty, so its test is gone; the test of the built handlers covers the commands of step 3, and an agent session made by `session_create` lists none of them. New module-graph cases with the fake CLI `fake-claude-hooks.mjs`: a session launched with an approval wait of a minute keeps that wait after the setting is raised to 15, and a card allow reaches the CLI's hook reply on the real `HttpHookEndpoint` (R3); `session_get` returns `reportedMode` `acceptEdits` after an authenticated `UserPromptSubmit` with that `permission_mode` (R4); `session_summarize` and `session_summary_get` through the real wiring, with no inbox item, and an agent caller answered `not_found` (the registry does not list the exempt commands for agents); one question and posts up to the shared limit, after which a post coalesces and a question answers `limit_reached`.
- Mutation (`app/scripts/mutation-checks.mjs`): the entries of both notes (w-approvals with Fix round 1, w-summary), the reviewer's mutations R1, R3 and R4, the w-summary review items, the step-2 entries of the review that had no entry (`w-hooks-int2`, `w-inbox-ui-int2`, `w-ask-int2`) and the entries of this step (`i-m6-step3`). Entries whose source text the slices or this step changed now name the current text: "m6 modules: hook_approval_answer and session_set_mode are not registered", "m6 graph: the session / inbox / ask module gets no hook endpoint", "w-access-fix: ItemCard shows the cannot-answer notice for access requests", "w-inbox-ui-fix folder menu shows / clears the message", "w-access-fix: the module keeps grants after session.closed" and "i-m6-step2 graph: the ask module gets no tree".
- Section 6 targets against the entries: every target has an entry now. "Retention deleting open items" had none; "i-m6-step3 retention: open items deleted" covers it.
- Coverage: the notes name no harness file, so `vitest.config.ts` is unchanged.
- e2e: `e2e/sessionSummary.spec.ts` (new) and a case in `e2e/tasksPane.spec.ts` for the folder menu entry. The seam of the summary spec is a print mode of the fake CLI: `-p` reads the prompt from standard input and prints a JSON result with a fixed summary when the prompt holds a user turn.
- Records: section 16 of 0043; the rows of section 7 ("An ask floods the inbox", "An agent answers its own permission request") and of section 15 (post rate, tasks pane entry, the built commands). `app/README.md` names `scripts/e2e-real-claude-summary.mjs`, `e2e/hookApprovals.spec.ts` and `e2e/sessionSummary.spec.ts`.

### Carried review items

| Review | Item | Done |
|---|---|---|
| step 2 | (a) the access broker had no `sessionClosed` | `SqliteAccessBroker.sessionClosed` (open changes and writes kept with the delivery `failed`, no notice, queued notices cancelled), `AccessRequestStore.undelivered`, the card hint `SESSION_CLOSED_HINT`, the access module calls it at `session.closed`. Tests in `SqliteAccessBroker.test.ts`, `accessCard.test.ts` and `accessModule.test.ts` failed first |
| step 2 | (b) asks did not count towards the post rate | `PostRate` shared by `inbox_post` and `inbox_ask`; tests in `ask/askCommands.test.ts` and `m6Modules.test.ts` (failed first); mutation entries |
| step 2 | (c) the tasks pane had no entry point | "Open tasks for this folder" in the tree's folder menu; `TreePane.test.ts` (failed first) and the e2e case |
| step 2 | (d) `createHookEndpoint` took an idle `HttpAppMcpServer` | throws with a message that names the module order; `hooksModule.test.ts` (failed first) |
| step 2 | (g) unmapped mutations | entries `w-hooks-int2 session: the settings file kept after the first SessionStart`, `w-inbox-ui-int2 posts: an item of another origin takes the coalesced posts`, `w-ask-int2 notice: quotes in the answer close the quoted block`; all KILLED |
| step 2 | (g) counts in the prose of `w-access.md` | rephrased |
| w-summary | the timeout did not reach the process | it does; `summaryProcess.test.ts` ends a stand-in that hangs (new test, mutation entry) |
| w-summary | a run of a session closed meanwhile stored its row | answers `not_found` and stores nothing; `createSummaryHandlers.test.ts` (failed first) |
| w-summary | the transcript opened without a file-type check | `O_NONBLOCK`, `O_NOFOLLOW` and `fstat`: only a regular file is read; `transcriptInput.test.ts` with a FIFO (failed first) |
| w-summary | an error that is not a `SummaryError` reached the Hint with its path | logged, answered `failed` with the app's text; test (failed first) |
| w-summary | the run ignored the stop of the module | `ClaudeSessionSummarizer.dispose` aborts the run's signal and refuses later runs; `createSummaryHandlers` calls it; tests (failed first) |
| w-summary | the renderer plainText of the mark, the 0600 prompt file | tests in `SessionSummaryMark.test.ts` and `ClaudeSessionSummarizer.test.ts`; the behaviour existed, the tests make the mutations die |
| w-summary | note: cap in memory, mark during a run, e2e seam, real script | corrected in `w-summary.md`; the cap and the mark are in section 16 of 0043 |
| w-approvals | R1: the chip kept a report across a resume | test "drops a report that came as an event when the session resumes, with its keep button" in `ModeChip.test.ts`; it fails with the mutation R1, which is now an entry |
| w-approvals | wiring tests of the views and `session_get` | the module-graph cases above (R3, R4) |
| w-approvals | `ItemCard.tsx` outside the row's list | recorded in `w-approvals.md` and in section 16 of 0043 |

Decisions on the open questions of the slices: the endpoint views (`withCloseSignals`, `withLaunchWaits`) stay, and a seam in `PtySessionService` is open for the owner of the service; the gap of `HookTarget` and `LaunchContext` stays open for the confined-check work; the mark during a run is accepted; the cap in memory and a `launchMode` in `SessionInfo` are open.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm parity` (host) | `docs/parity.md` unchanged |
| `vitest run` on the changed pure test files (host: `core/access`, `accessCard`, `ask/askCommands`, `inboxCommands`, `core/summary`, `SessionSummaryMark`, `ModeChip`, `TreePane`, `hooksModule`, `accessModule`) | all pass |
| `docker-suite.sh` on the module tests (`m6Modules`, `m6ModuleGraph`, `hooksModule`, `accessModule`, `askModule`, `inbox`, `inboxWiring`, `appModules`) | every file passes |
| `docker-suite.sh --mutation` over the prefixes of this step (`w-approvals`, `w-summary`, `i-m6-step3`, `-int2` and the updated entries) | every entry KILLED, none survived or skipped; the retention entry, added after, ran alone: KILLED |
| Mutation entries checked for their source text (every `from` occurs once) | every entry of this step does. Not this step's, and already so on HEAD: "pane: Escape does not close the comment box" (its file is gone) and the `c-notes` entries whose text moved (repaired in the Fix round) |
| `docker-suite.sh --coverage` on the test files of both slices and of the carried items | every file passes; numbers below |
| `pnpm build`, then each spec alone with `AGIDE_HIDDEN=1` | hookApprovals, accessRequests, inboxAsk, tasksPane (with the new case), inbox, milestone3, agents, permissions, tree, swarm, layout, sessionSummary: all pass. notes: see below |
| `e2e/notes.spec.ts` | most of its tests failed in the first run and in the reruns alone. Every failure waits for the rename box of a new note leaf (`getByRole('textbox', { name: 'Rename' })`) and times out. The committed HEAD, built in a copy of the tree, fails the same way in fewer tests. The known flake at line 146 is one of them. Not fixed here (Open items) |
| `node scripts/e2e-real-claude-ask.mjs` (CLI 2.1.336, Haiku, every case) | ok. pty-call `in_call`; pty-later `queued`, `notice`, `read`; approval: allow from the card wrote the file, deny with a message (the agent repeated it), the expiry posted the reminder and the dialog answered in the terminal closed it (`superseded`), a Shift+Tab reported `acceptEdits`, stored stayed `default`, `session_set_mode` kept `acceptEdits`; stream-call `in_call`; stream-later `queued`, `stdin`, `read` |
| `node scripts/e2e-real-claude-summary.mjs` (Haiku) | ok, every check true; cost of the app's run 0.0008 USD |
| `docker-suite.sh` (whole suite) | only the known failures of HEAD on Linux fail (agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep, main/modules/review); every other file passes. No timing check failed |

Visual phases: neither note names a phase of `scripts/visual-check.mjs`. The w-approvals note asks for a look at the held-approval card, the reminder card and the mode chip in light and dark; no phase shows them, and this step did not add one.

### Coverage lines

From `docker-suite.sh --coverage` (statements, branches, functions, lines):

| File | Stmts | Branch | Funcs | Lines | Uncovered |
|---|---|---|---|---|---|
| core/hooks/approvals (directory) | 95.76 | 87.91 | 97.26 | 97.39 | |
| HeldApprovalBroker.ts | 94.96 | 83.56 | 97.22 | 97.24 | 261-263 |
| approvalPort.ts | 100 | 100 | 100 | 100 | |
| closeSignal.ts | 91.66 | 100 | 88.88 | 90.9 | 16 |
| heldItem.ts | 94.11 | 92 | 100 | 100 | branches 15, 26 |
| hookCommandHandlers.ts | 92.3 | 90 | 100 | 90.9 | 25 |
| launchWait.ts | 100 | 100 | 100 | 100 | |
| terminalDialogReminder.ts | 100 | 91.66 | 100 | 100 | branches 46, 56, 83 |
| core/hooks/mode (directory) | 100 | 100 | 100 | 100 | |
| core/inbox/HookItemMapper.ts | 94.52 | 75.51 | 100 | 98.21 | 243-244, 360 |
| core/session/status.ts | 100 | 93.75 | 100 | 100 | branch 19 |
| core/summary (directory) | 98.59 | 94.65 | 95.16 | 98.72 | |
| ClaudeSessionSummarizer.ts | 100 | 93.75 | 100 | 100 | branches 37-80, 146 |
| createSummaryHandlers.ts | 100 | 95.12 | 100 | 100 | branches 54, 75 |
| summaryCommands.ts | 81.81 | 100 | 71.42 | 80 | 20-21 (the `not_built` default handlers, unused in production) |
| summaryProcess.ts | 87.5 | 33.33 | 66.66 | 87.5 | 26 (default binary lookup) |
| transcriptInput.ts | 98.7 | 96.61 | 100 | 100 | branches 54, 70 |
| SummaryStore.ts, summaryEnv.ts, summaryPrompt.ts, transcriptLocation.ts | 100 | 100 | 100 | 100 | |
| summaryText.ts | 100 | 85.71 | 100 | 100 | branch 8 |
| core/access (directory) | 95.12 | 91.4 | 90.59 | 97.26 | |
| accessCard.ts | 98.55 | 80.64 | 92.85 | 100 | branches 102, 110-122, 142 |
| core/inbox/postRate.ts | 100 | 100 | 100 | 100 | |
| core/inbox/askCommands.ts | 93.47 | 100 | 84.21 | 92.3 | 52-54 |
| core/inbox/inboxCommands.ts | 86.3 | 83.33 | 76.92 | 89.65 | other commands of the file |
| main/modules/hooks.ts | 87.87 | 62.5 | 72.72 | 92.85 | 73, 105 |
| renderer/panes/tree/SessionSummaryMark.tsx | 96.29 | 97.82 | 90 | 100 | 65 |
| summaryAge.ts, summaryMenu.ts | 100 | 100 | 100 | 100 | |
| summaryRuns.ts | 96.29 | 100 | 90 | 100 | |
| renderer/panes/session/ModeChip.tsx | 95.55 | 97.33 | 81.81 | 95.12 | 47, 51 |
| renderer/panes/inbox/HookApprovalActions.tsx | 100 | 96 | 100 | 100 | branch 58 |
| renderer/panes/inbox/TerminalDialogReminder.tsx | 100 | 100 | 100 | 100 | |
| renderer/panes/inbox/ItemCard.tsx | 68.75 | 58.33 | 33.33 | 75.6 | other branches of the card |
| renderer/panes/TreePane.tsx | 54.28 | 45.83 | 58.69 | 58.19 | covered by the e2e tests |

## Files outside my list

Step-2 slice files, for carried items, each change with a test that failed first: `core/access/SqliteAccessBroker.ts` and its test, `AccessRequestStore.ts`, `accessCard.ts` and its test, `main/modules/access.ts`, `accessModule.test.ts`, `core/inbox/inboxCommands.ts`, `askCommands.ts`, `ask/askCommands.test.ts`, `main/modules/ask.ts`, `main/modules/inbox.ts` (the `postRate` dependency), `main/modules/hooks.ts`, `hooksModule.test.ts`, `renderer/panes/TreePane.tsx` and its test, `e2e/tasksPane.spec.ts`. New: `core/inbox/postRate.ts`.

Step-3 slice files: `core/summary/createSummaryHandlers.ts`, `ClaudeSessionSummarizer.ts`, `transcriptInput.ts` and the tests of these and of `summaryProcess.ts`, `renderer/panes/tree/SessionSummaryMark.test.ts`, `renderer/panes/session/ModeChip.test.ts`; the notes `w-approvals.md`, `w-summary.md` and `w-access.md` (corrections).

Fixtures and specs: `core/inbox/fixtures/fake-claude-hooks.mjs` (the print mode), `e2e/sessionSummary.spec.ts` (new).

## Open items

- Closed by the Fix round and Fix round 2: `session_send_text` was an agent tool scoped to the caller's folder, the caller's own session included, that wrote single-line text as raw terminal input and then Enter, so an agent of the folder could answer a permission dialog in a terminal or send Shift+Tab to change the mode. What the command now refuses and types is in section 16 of 0043.
- `e2e/notes.spec.ts`: the rename box of a new note leaf goes away before the test types into it. It fails on HEAD too, less often; the cause is not found. The spec and the notes pane belong to the notes work of 0044.
- The daily cap of summaries lives in memory; `SessionInfo` has no launch mode; stale `agide-summary-*` directories are not removed at start; the seam in `PtySessionService` and the contract gap of `HookTarget` and `LaunchContext` (section 16 of 0043).
- The real ask run answered the CLI's folder-trust dialog for its temporary working directory, so the user's Claude configuration holds a trust entry for that path. The summary run added none.
- Mutation entries broken before this step: "pane: Escape does not close the comment box" (file gone) and the `c-notes` entries "a javascript link is a link", "the note commands are not registered", "the mount commands are not registered", "an allowed write changes the mode of the mount".

## Cleanup

My temporary directory is `/tmp/agide-m6-int3/i-m6-step3/` (logs, a backup of `ModeChip.tsx` from the mutation check by hand, the copy of HEAD with its build, the working directories of the real runs). The permission system refused the removal of the copy of HEAD and then of the whole directory; it is left to the coordinator. It holds `check-mutations.mjs`, `coverage-1.txt`, `e2e-1.txt`, `head/` (the copy of HEAD with its `node_modules` and build), `ModeChip.tsx.bak`, `mutation-1.txt`, `mutation-2.txt`, `parity-before.md`, `real-ask.txt`, `real-summary.txt`, `suite-modules-1.txt`, `suite-whole-1.txt` and `tmp/` (the empty working directory of the real ask run, a node compile cache and a Playwright artifacts directory). No process of mine is running.

Temporary directories of earlier builders and reviewers, listed only: `/tmp/agide-flake`, `/tmp/agide-flake-review`, `/tmp/agide-flake-review2`, `/tmp/agide-flake-review3`, `/tmp/agide-m6-fix` (review-w-access, review-w-hooks, review-w-tasks-ui, w-access-fix, w-hooks-fix), `/tmp/agide-m6-fix2` (review-w-ask, review-w-tasks-ui, w-ask-fix, w-inbox-ui-fix), `/tmp/agide-m6-fix3` (w-inbox-ui-fix), `/tmp/agide-m6-int` (i-m6-step2, review), `/tmp/agide-m6-s3fix` (review-w-approvals, w-approvals-fix), `/tmp/agide-m6-step3` (w-approvals, w-summary), `/tmp/agide-m6-workers` (review and build directories of every step-2 and step-3 row).

## Fix round

Start: 2026-12-04T11:27:27Z. End: see the last line of this section.

The findings of the combined review of step 3 and the open items of the integration, each with a test that failed first or that fails under its mutation; the mutation entries carry the prefix `i-m6-step3-fix`.

| Finding | Change | Test |
|---|---|---|
| Major: `session_send_text` let an agent of the folder, the session itself included, answer a terminal permission dialog or send Shift+Tab | Decided by the coordinator (0043 sections 7 and 16): for an MCP caller the command answers `refused` for text with a C0 control, DEL, a C1 control or a Unicode bidirectional control, for the caller's own session, and for a target whose status is `waiting`. The check is `agentTextRefusal` (new `core/session/agentText.ts`, exported from `core/session/index.ts`); `main/modules/session.ts` calls it for `caller.kind === 'mcp'` only, so the UI and the user's terminal keep no limit (Fix round 2 added the length limit of the schema, which applies to the UI too). Every caller of the command in `e2e/`, `scripts/` and the module tests is the UI or uses plain text; `swarm_send`, the swarm runtime and the ask notices call `SessionService.sendText` directly | `appModules.test.ts`: "lets an agent type only plain single-line text, never into its own session or a session that waits on a permission dialog, and leaves the user free" and the own-session expectation, now `refused` (both failed first); `agentText.test.ts` over every C0, DEL, C1 and bidirectional code point and their neighbours (failed first: no module) |
| Minor: the wiring of the bypass alert had no test | none | `m6Modules.test.ts`: a session launched in `default` reports `bypassPermissions` over an authenticated hook, and the `hooks:mode_bypass` alert appears |
| Minor: `mapper.dropStaleHolds()` at the start of the inbox module had no test | none | `m6Modules.test.ts`: a held approval item and a plain one in the database; after a restart on that database the held one is `done` with `superseded`, the plain one stays open |
| Minor: `O_NOFOLLOW` of the transcript had no test | none | `transcriptInput.test.ts`: a symbolic link to a readable transcript is refused |
| Integration: the stop of the inbox module ending a running summary had no module test | Test seam: the print mode of `core/inbox/fixtures/fake-claude-hooks.mjs` never answers when the transcript holds `FAKE_SUMMARY_HANG <file>` and writes its pid to the file | `m6Modules.test.ts`: a summary run that hangs; closing the modules ends the call with an error and the process of the run |
| Minor: the comment on `PERMISSION_REQUEST_CLOSED` was wrong for `inbox-dir` | `PtySessionService.onFileHook` drops a payload file that names the close signal under every transport; the comment in `core/session/status.ts` says so. The existing entry "w-hooks session: payload files of other events accepted under http" names the new text | `PtySessionService.test.ts`: "drops a payload file that names the close signal of a held request" (failed first: the status went to idle) |
| Minor: `inbox_ask` took a place of the shared rate before the open-ask check | `PostRate.giveBack` gives the newest place back; `askCommands.ts` calls it when the ask service refuses with `limit_reached` (the open-ask limit, the only refusal of the service that posts nothing). The ask service waits for the answer, so taking the rate after it accepts would need a change in the service | `askCommands.test.ts`: "leaves the post rate untouched when the service refuses a question at the open-ask limit" (failed first) |
| Minor: counts in prose and the open questions of the notes | `w-summary.md`: the counts rephrased, the open questions renumbered, the first marked closed by i-m6-step3; `w-approvals.md`: a count rephrased, question 1 closed by i-m6-step3 and question 4 closed by this round; 0043 section 16: "one line each" rephrased | |
| Integration: mutation entries broken before this step | "pane: Escape does not close the comment box" named `HunkView.tsx`, which is gone; the comment box is now the thread composer, whose Escape stores the text and leaves for the diff. The entry is now "pane: Escape does not leave the thread composer" on `ThreadComposer.tsx` with `ThreadComposer.test.ts`. The `c-notes` entries "the note commands are not registered", "the mount commands are not registered" and "an allowed write changes the mode of the mount" name the current text. "a javascript link is a link" survived with the current text, since `noteLinkTarget` refuses other schemes twice (`startsWithWebScheme` and the protocol of the parsed URL); the entry now removes both checks | every repaired entry KILLED |

Not changed: `docs/parity.md` (`pnpm parity` left it as it was; the command table did not change, only the description of `session_send_text`, which the table does not show). `app/README.md` names no item that changed.

Files outside the brief's list that this round touched: `core/session/PtySessionService.ts` and its test (the close signal in payload files), `core/session/status.ts` (the comment), `core/session/index.ts` (the export), `core/inbox/postRate.ts` and `askCommands.ts` with `ask/askCommands.test.ts` (the rate), `core/inbox/fixtures/fake-claude-hooks.mjs` (the hang seam), `core/summary/transcriptInput.test.ts`, `main/modules/m6Modules.test.ts` and `appModules.test.ts`, `docs/measurements/w-approvals.md` and `w-summary.md`. New: `core/session/agentText.ts` and its test.

Verification of this round:

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm parity` (host) | `docs/parity.md` unchanged |
| `vitest run` on `core/inbox`, `core/summary/transcriptInput.test.ts` (host) | all pass |
| `docker-suite.sh` on the new tests before the change | the send-text, own-session and close-signal tests failed, `agentText.test.ts` did not load; the rate test failed on the host |
| `docker-suite.sh` on `appModules`, `m6Modules`, `inbox`, `PtySessionService`, `PtySessionHttpHooks`, `status`, `agentText`, `core/inbox`, `core/summary` after the change | all pass |
| `docker-suite.sh --mutation` over `i-m6-step3-fix`, the repaired entries and the updated `w-hooks` entry | all KILLED (the first run found the Arabic letter mark entry not unique, since the file held the bidirectional characters themselves in place of their escapes; after the fix the rerun of the `send text` entries and the markdown entry: all KILLED) |
| `pnpm build`, then each spec alone with `AGIDE_HIDDEN=1` | session, agents, inbox, hookApprovals, inboxAsk, milestone3, workspace, sessionSummary, swarmManager: all pass. The build came before the escape fix of `agentText.ts`, which leaves the compiled regular expression the same |
| `docker-suite.sh` (whole suite) | the known failures of HEAD (agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep, main/modules/review) and the timing check of `core/editor/symbols.test.ts` (the long line took 3.9 s against a limit of 3 s while the container was loaded); run again alone, `symbols.test.ts` passes |

Open items after this round:

- Superseded by Fix round 2: the window between the status check of `session_send_text` and the typing (Fix round 2 adds the guard before the text and before the Enter and the one-text rule; what stays open is in section 16 of 0043).
- A menu or dialog of the CLI that fires no hook does not set `waiting`, so an agent's plain text can still reach it (unchanged by Fix round 2, which accepts only an idle target and asks the broker).
- An agent can no longer send a multi-line prompt to a PTY session; the newline counts as a control character. Since Fix round 2 a stream-json session takes it.
- The other open items of this note (the notes spec, the daily cap in memory, `launchMode`, stale summary directories, the seam in `PtySessionService`, `HookTarget` and `LaunchContext`, the trust entry of the real ask run) are unchanged.

Cleanup: the removal of my temporary directory `/tmp/agide-m6-s3fix2/` (logs of the suite, mutation and e2e runs, the script that wrote the entries, a copy of `docs/parity.md`) was refused by the permission system and is left to the coordinator. `pnpm build` wrote `app/out`, and Playwright left `app/test-results` as its runs left it. No process of mine is running.

End: 2026-12-04T11:53:30Z.

## Fix round 2

Start: 2026-12-04T12:18:55Z. End: see the last line of this section.

The findings of the review of the Fix round, with the coordinator's decisions (0043 sections 7 and 16). Each change has a test that failed first or that fails under its mutation; the mutation entries carry the prefix `i-m6-step3-fix2`.

| Finding | Change | Test |
|---|---|---|
| M1: an agent queued several texts while the target was idle, and a later text with its Enter answered the dialog that the first one opened (the reviewer's proof of concept: `/perm`, then `y`) | (a) `agentTargetRefusal` accepts only an `idle` target. (b) `SessionService.sendText` takes an optional `TypingGuard` and returns a `TextDelivery`; with a guard, `PtySessionService` puts nothing in the queue and answers "not sent" while earlier text of the session is queued, typed, or submitted with no status change since its Enter (`textSettleMs`, 2 seconds, when none comes). (c) The guard runs again just before the text and just before the Enter; a refusal writes no Enter, and the command answers `refused` with "the text was not sent" or "the text was typed but not submitted" and the reason. The command awaits the typing for an agent; the UI's calls do not wait, as before | `appModules.test.ts`: "does not let an agent answer a dialog that its own earlier text opened: the sequence of the review" (failed first: the dialog answered `allowed`), "refuses a second agent text while the first is on its way to the target, and says why", "checks the target again just before the text and before the Enter"; `PtySessionService.test.ts`, describe "guarded text" (failed first); `agentText.test.ts` for the statuses |
| M2: plain single-line text still ran slash commands, bash mode (`!`) and memory (`#`) in the target | `AGENT_TEXT_PREFIX` and `agentLine` in `core/session/agentText.ts`: for an MCP caller the command types `Message from another agent session (not the user): ` followed by the text; the length and character checks apply to the text before the prefix. The UI path gets no prefix and no character or target refusal, but the length limit of the command's schema (Minor 3) applies to it; `swarm_send` and the swarm runtime call `SessionService.sendText` without a prefix or a check. Every agent caller of the command is in the module tests; the specs, the real-Claude scripts and the visual harness call it as the UI, so their texts are unchanged. The command description names the prefix and the limits; `pnpm parity` left `docs/parity.md` unchanged, since the table shows no description | `agentText.test.ts` "types the agent text behind the fixed prefix ..."; `appModules.test.ts` "types an agent's slash command, shell line or memory line as plain prompt text behind the prefix" (`/exit` does not end the target) and the echo expectations of the existing send-text test, which now carry the prefix |
| M3: `waiting` does not cover every open dialog, and the check did not ask the broker | `HeldApprovalBroker.holdsDialog(sessionId)`: a request the broker saw or holds, or, through the new `ApprovalPort.dialogOpen`, an open approval item of the hooks (`hook:PermissionRequest`, `hook:Notification:permission_prompt`) or an open terminal-dialog reminder of the session (one inbox query in `approvalPort.ts`). The command refuses while it says yes, at the gate and in the guard. `HookItemMapper.ts` exports `PERMISSION_ORIGINS` for the port. 0043 sections 7 and 16 record that the status and the items come from hooks that a same-user agent can forge, and replace the earlier sentences with what the code now does and the window that stays | `HeldApprovalBroker.test.ts` "whether a dialog of a session waits", `approvalPort.test.ts` "tells whether a permission dialog of the session is open ..." (failed first); `appModules.test.ts` "refuses an agent's text while a permission request of the target waits for the user, whatever the status says" (failed first) |
| Minor 1: the own-session check | recorded in section 16: it guards only against a direct call; the prefix tells the receiving model that a text typed into a sibling is not the user's | |
| Minor 2: the character set | `REFUSED` is `\p{Cc}`, `\p{Cf}`, `\p{Cs}` (lone surrogates), U+2028, U+2029 and the whole tag block U+E0000 to U+E007F (the unassigned tag code points are not Cf, so the block is named); U+200C and U+200D are removed before the check. The engine puts U+180E in Cf, and the test asserts that first. The old test that let U+2029 and U+206A pass changed with the decision: U+2029 is now refused, and U+206A to U+206F are Cf (deprecated format characters), so the neighbour list uses U+2070 | `agentText.test.ts`: tag characters (assigned and unassigned), zero width space, BOM, soft hyphen, word joiner, U+180E, U+2028, U+2029, lone surrogates, the joiners in an emoji sequence and a word; the module test adds a zero width space, a tag character and U+2029 |
| Minor 3: no length limit | `AGENT_TEXT_MAX` (8000, the limit of a `swarm_send` message, which had no constant to share) in the schema of the command with its own message, and in the description | `appModules.test.ts`: a text of 8001 characters answers `invalid_input` (the schema counts UTF-16 code units, for every caller: Fix round 3) |
| Minor 4: the newline refusal also hit stream-json targets | `agentTextRefusal(text, launchPath)` lets a newline through for a stream-json target, where the text is one JSON user message; every other refused character stays refused there | `agentText.test.ts` "lets a stream-json session take a newline ..." |
| Minor 5: an `InboxError` from `inbox.post` inside the ask kept the place of the post rate | `askCommands.ts` gives the place back for an `InboxError` too | `askCommands.test.ts` "leaves the post rate untouched when the inbox refuses the item of a question" (failed first) |
| Minor 6: raw bidirectional characters in test files | `appModules.test.ts` builds them with `String.fromCodePoint`; `terminalDialogReminder.test.ts` writes U+202E as an escape (written by a script, since the tool layer turns typed escapes into the characters) | byte check below |
| Minor 7: counts in the verification tables of this note | the tables of the integration and of the Fix round describe the results in words; the open items of the integration and of the Fix round that this round changes say so | |
| Minor 8: the symbolic-link case asserted a bare `toThrow()` | it asserts the error `ELOOP` of the open with `O_NOFOLLOW` (the same on macOS and Linux). A link in an intermediate directory of the transcript path is followed: `O_NOFOLLOW` applies to the last component only. Accepted, since the path is built by the app from the profile's Claude configuration directory and the session's working directory, and a user who links one of those directories means it; the file itself is opened without following a link and must be a regular file | `transcriptInput.test.ts` |

Mutation entries: the entries of the Fix round whose source text this round changed name the current text ("an agent types into a session that waits on a permission dialog", "an agent types control and escape characters", "an agent types bidirectional controls", "an agent types C1 controls", "an agent types the Arabic letter mark", "the command does not check an agent's text", "the user's typing is limited like an agent's", "a question refused at the open-ask limit keeps its place"). New entries `i-m6-step3-fix2`:

- i-m6-step3-fix2 send text: an agent types into a busy or starting session
- i-m6-step3-fix2 send text: an agent types into an idle session with an open permission request
- i-m6-step3-fix2 typing: guarded text queues behind earlier text
- i-m6-step3-fix2 typing: a submitted text counts as arrived at its Enter
- i-m6-step3-fix2 typing: a status change does not end the wait of a submitted text
- i-m6-step3-fix2 typing: the wait of a submitted text never ends
- i-m6-step3-fix2 typing: the guard is not asked before the text
- i-m6-step3-fix2 typing: the guard is not asked before the Enter
- i-m6-step3-fix2 send text: the command types an agent's text without a guard
- i-m6-step3-fix2 send text: the command reports a stopped text as sent
- i-m6-step3-fix2 prefix: agentLine leaves out the prefix
- i-m6-step3-fix2 prefix: the command types the agent's text without the prefix
- i-m6-step3-fix2 prefix: the user's text gets the prefix
- i-m6-step3-fix2 dialog: the broker ignores the requests it sees and holds
- i-m6-step3-fix2 dialog: the broker does not ask the inbox side
- i-m6-step3-fix2 dialog: an open approval item shows no dialog
- i-m6-step3-fix2 dialog: the terminal-dialog reminder shows no dialog
- i-m6-step3-fix2 dialog: the command does not ask the broker
- i-m6-step3-fix2 characters: a lone surrogate is typed
- i-m6-step3-fix2 characters: the line and paragraph separators are typed
- i-m6-step3-fix2 characters: the unassigned tag characters are typed
- i-m6-step3-fix2 characters: the joiners are refused
- i-m6-step3-fix2 characters: a stream-json session gets no newline
- i-m6-step3-fix2 length: the agent text has no limit
- i-m6-step3-fix2 rate: a question whose item the inbox refused keeps its place

The mutation run of these entries and of the repaired ones did not happen in this round (see Verification): every `from` text was checked to occur once in its file, and no entry has a result yet.

Files outside the brief's list that this round touched: `core/inbox/HookItemMapper.ts` (the `export` of `PERMISSION_ORIGINS`, so the approval port asks for the same origins the mapper resolves); `core/session/FakeSessionService.ts` (it implements `SessionService`, whose `sendText` changed); `core/hooks/approvals/approvalPort.ts` and `heldApprovalHttp.test.ts` (in the approvals folder of the list: the port method and the test port); the Consequences line of 0043 about the typing of agents, which the change made untrue.

Open questions:

- Text that the guard stops before the Enter stays typed in the target's prompt. The app could clear it, but no key it can send clears the prompt without also acting in a dialog that may have opened; the user sees the text and the agent gets the reason.
- `textSettleMs` (2 seconds) ends the wait of a submitted text that changes no status. A text whose turn starts later than that (a loaded machine, a slow hook through payload files) lets the next agent text through to a target that still reads `idle`.
- The ask notices and the swarm runtime type without a guard; they do not take agent text (section 7 of 0043).

Verification of this round:

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `vitest run` on `core/summary/transcriptInput.test.ts`, `core/inbox/ask/askCommands.test.ts` and `core/hooks/approvals/` (host) | all pass; before the change the post-rate test failed. `core/session/agentText.test.ts` ran once on the host before the change (a pure test, but under `core/session`, against the rule of the brief); every other run of it was in the container |
| `docker-suite.sh` on `appModules.test.ts` and `PtySessionService.test.ts` before the change | the new module and service tests failed; the sequence of the review failed with "no dialog was answered": `allowed` in the target's output |
| `docker-suite.sh` on `core/session`, `core/hooks`, `core/inbox`, `core/swarm`, `appModules`, `m6Modules`, `inbox`, `askDelivery` after the change | all pass except two expectations that the next row fixed: a neighbour code point of the test (U+206A is Cf) and the moment the count of texts on their way went down (now before the reply resolves) |
| `docker-suite.sh` on `appModules.test.ts`, `PtySessionService.test.ts`, `agentText.test.ts` after those fixes and the waits on ended turns in the module tests | all pass |
| `docker-suite.sh` (whole suite) | not run: the free disk of the machine fell below 3 GiB (to under 1 GiB) while other agents ran, and the brief stops suite runs there |
| `docker-suite.sh --mutation 'i-m6-step3-fix'` | not run, for the same reason |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm parity` (host) | `docs/parity.md` unchanged |
| byte check for raw bidirectional and invisible characters over every changed file | the only hit is `e2e/tasksPane.spec.ts`, from HEAD |

Cleanup: my temporary directory `/tmp/agide-m6-s3fix3/` (logs of the container runs, the scripts that wrote the mutation entries and the edits of the records, a copy of `docs/parity.md`) is removed at the end. No process of mine is running.

End: 2026-12-04T12:42:12Z.

## Fix round 3

Start: 2026-12-04T13:06:13Z. End: see the last line of this section.

The findings of the review of Fix round 2. Each change has a test that failed first or that fails under its mutation; the mutation entries carry the prefix `i-m6-step3-fix3`.

| Finding | Change | Test |
|---|---|---|
| Major: a main-loop `Stop` cleared every dialog state while the permission dialog of a background subagent could still show (status `idle`, held requests closed, approval items resolved), so an agent text and its Enter confirmed the focused option | The narrowest rule the payloads support: the app registers `SubagentStart` and `SubagentStop` (`HOOK_EVENTS`, both transports), and the probes P5 and P13 show both with `agent_id` and the main `Stop` with `background_tasks` that name the background subagents by that id. Whether a subagent's `PermissionRequest` carries `agent_id` in the PTY is not probed, so the rule does not read it. `subagentsAfterHook` (`core/session/status.ts`) counts an agent from its `SubagentStart` to its `SubagentStop`; a main `Stop` that lists `background_tasks` keeps only the listed agents; hooks after the exit are ignored. `PtySessionService` keeps the set per session next to the status, empties it at the exit (a resumed process starts with none) and answers `subagentRunning`. `agentTargetRefusal` takes `{ dialogOpen, subagentRunning }` and refuses with "a subagent of the session still runs, and its permission dialog can show while the session reads idle; ...", at the gate and in the guard. What the main `Stop` does to held requests is unchanged; 0043 section 16 records it, why the gate covers it now, and the reminder for that dialog as an open design question | `appModules.test.ts` "refuses an agent's text while a subagent of the target runs, also after the main loop ended its turn with the subagent's dialog open" (failed first: the agent text was accepted); `PtySessionService.test.ts` "follows a subagent from its SubagentStart to its SubagentStop, ..."; `status.test.ts` "running subagents from hook events"; `agentText.test.ts` "refuses an idle session while a subagent of it runs, ..." (all failed first) |
| Missing test (1): with `arrived()` removed from the rejection handler, a guard or a write that threw left the count of texts on their way up for good | The code did decrement, but a throw reached the command as an error that was not a `CommandError`. Now `typeText` and the new `streamText` answer every throw as a delivery (`typed` as far as the text got, the reason "the typing failed: " and the error), so the promise of `sendText` does not reject for it, the count goes down on every path through the one success handler, and the command answers `refused` with the reason. The rejection handler is gone, so the reviewer's mutation has no target; its liveness check is now the entry "a text that was not sent stays on its way" | `PtySessionService.test.ts`, describe "guarded text that fails or outlives its process": a guard that throws before the text and before the Enter, a write of the text and of the Enter that throws (the test makes the PTY's `write` throw), each followed by a text that is accepted; `PtySessionStream.test.ts`: a guard and a write of a stream-json session that throw (all failed first) |
| Missing test (2): no test for "the session ended before the text was typed" or "before the Enter" | none | the same describe: a process that ends before it leaves `starting` (`FAKE_CLAUDE_EXIT_AT_START=1`), and a process that the guard stops just before the text, so that it ends before the Enter, with the guard before the Enter not asked. Both mutations of the check were KILLED on the code before this round |
| Missing test (3): an approval item in the state `seen` or `snoozed` must count as open | none | `approvalPort.test.ts` "counts an approval item that the user saw or snoozed as open ..."; the mutation `states: OPEN` to `states: ['new']` was KILLED on the code before this round |
| Liveness: permission items were resolved only on `Stop` and `StopFailure`, so after an exit in the middle of a dialog and a resume the gate refused agent text until the next turn | `HookItemMapper.exited` resolves them through the existing `resolvePermissions` (the process is gone, so no dialog remains). Limit, in 0043 section 16: items of a run before a restart of the app get no exit; the held ones are resolved at start, the others stay until the session's next `Stop`, `StopFailure` or exit | `HookItemMapper.test.ts` "process exit" (failed first) |
| Records (a) to (f) | 0043 section 16: the remaining window names the Enter as the risk and its length (one hook delivery under `http`, one 50 ms poll of `HookInbox` under `inbox-dir`); the settle limit; the length limit of the schema for every caller in UTF-16 code units; one text on its way for PTY targets only; the accepted consequences (a sibling with a wider mode, the prefix as a hint and no boundary, `sent` as the written Enter, the text left in the prompt). Section 7 and the Consequences line follow. The command description and the refusal for text now say "on one line for a terminal session (a stream-json session takes a newline)" and name UTF-16 code units; the zod message too. This note: the rows of the Fix round and of Fix round 2 about the UI path having no limit are corrected | |

Mutation entries `i-m6-step3-fix3`:

- i-m6-step3-fix3 subagents: a SubagentStart is not counted
- i-m6-step3-fix3 subagents: a SubagentStop does not end the subagent
- i-m6-step3-fix3 subagents: the main loop's Stop ends the background subagents it lists
- i-m6-step3-fix3 subagents: a Stop without background tasks ends every subagent
- i-m6-step3-fix3 subagents: a late hook after the exit counts
- i-m6-step3-fix3 subagents: the session does not follow its subagents
- i-m6-step3-fix3 subagents: the subagents of an ended process are kept
- i-m6-step3-fix3 send text: an agent types while a subagent of the target runs
- i-m6-step3-fix3 send text: the command does not ask for running subagents
- i-m6-step3-fix3 typing: a throw in the typing rejects past the count
- i-m6-step3-fix3 typing: a throw in a stream-json text reaches the caller
- i-m6-step3-fix3 typing: a text that was not sent stays on its way
- i-m6-step3-fix3 typing: a failed Enter reports the text as not typed
- i-m6-step3-fix3 typing: a session that ended before the text is typed into
- i-m6-step3-fix3 typing: a session that ended before the Enter gets the Enter
- i-m6-step3-fix3 dialog: a seen or snoozed approval item shows no dialog
- i-m6-step3-fix3 exit: the permission items of an ended process stay open

Repaired entries whose source text this round changed: "i-m6-step3-fix send text: an agent types control and escape characters" (`agentTextRefusal` now returns early when nothing is refused), "i-m6-step3-fix2 typing: a submitted text counts as arrived at its Enter" (the success handler moved) and "i-m6-step3-fix2 characters: a stream-json session gets no newline". Every `from` text of the `i-m6-step3-fix` prefixes occurs once in its file (checked by a script that reads the list without running it).

Files outside the brief's list: `core/session/fixtures/fake-claude.mjs`, the fake CLI of `appModules.test.ts` and of the session tests (`/bgperm`, `/mainstop`, `FAKE_CLAUDE_EXIT_AT_START`; the fixture of the module test, which the brief allows to extend); `core/session/PtySessionStream.test.ts` (a test of `core/session`) and `core/session/types.ts` (the doc of `sendText`). Not changed: `core/inbox/fixtures/fake-claude-hooks.mjs`, `app/e2e/fixtures`, `HeldApprovalBroker.ts`, the hook settings.

Open questions:

- A reminder or card for the dialog of a background subagent whose held request the main `Stop` closed (the terminal dialog stays without a card).
- A rule that refuses a target whose mode or isolation is wider than the caller's.
- Marking the pane that holds text typed but not submitted (already open since Fix round 2).
- A `SubagentStop` that never comes keeps the refusal until a main `Stop` that leaves the agent out of `background_tasks`, or the exit; whether an interrupt of a subagent fires `SubagentStop` is not probed.
- Permission items of a run before a restart of the app that the broker did not hold stay open until the session's next `Stop`, `StopFailure` or exit.

Verification of this round:

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `docker-suite.sh` on the new and changed tests before the change (`status`, `agentText`, `PtySessionService`, `PtySessionStream`, `approvalPort`, `HookItemMapper`, `appModules`) | the new tests failed, among them the module test of the background dialog (the agent text was accepted); the approval-port test passed, as the code already counted `seen` and `snoozed` |
| `docker-mutate.sh` on the code before the change | "the session ended before the text was typed" and "before the Enter" checks removed, and `states: OPEN` to `states: ['new']`: each KILLED by its new test |
| `vitest run` on `approvalPort.test.ts` and `HookItemMapper.test.ts` (host) | all pass |
| `docker-suite.sh` on `core/session`, `core/hooks`, `core/inbox`, `appModules`, `m6Modules` after the change | every file passes |
| `docker-suite.sh --mutation 'i-m6-step3-fix3'` | every entry KILLED |
| `docker-suite.sh --mutation 'i-m6-step3-fix'` (the entries of the Fix round, Fix round 2 and this round) | every entry KILLED; none survived and none was skipped |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm parity` (host) | `docs/parity.md` unchanged (the table shows no description) |
| byte check for raw bidirectional and invisible characters over every changed and new file | hits in `e2e/tasksPane.spec.ts` and `e2e/notes.spec.ts`, both also at HEAD; no file of this round. `e2e/notes.spec.ts`, `core/layout/commands.ts`, `renderer/layout` and `renderer/panes/review` changed in the main tree during this round, not by this round, and the container runs copied them |

Cleanup: the permission system refused the removal of my temporary directory `/tmp/agide-m6-s3fix4/` (logs of the container runs, the script that checks the `from` texts of the mutation entries, a copy of `docs/parity.md`); it is left to the coordinator. No process of mine is running.

End: 2026-12-04T13:33:03Z.

## Fix round 4

Start: 2026-12-04T13:49:27Z. End: see the last line of this section.

The findings of the review of Fix round 3. Each change has a test that failed first or that fails under its mutation; the mutation entries carry the prefix `i-m6-step3-fix4`.

| Finding | Change | Test |
|---|---|---|
| M1: a main `Stop` kept only the agent ids its `background_tasks` list, while a workflow is listed as one task and not by the ids of its agents (P5: `task_type` `local_workflow` with a `task_id`; 0009). Whether workflow agents fire `SubagentStart` with an `agent_id` in the PTY and can open a permission dialog there is not verified; if they do, the `Stop` dropped them while they ran | `subagentsAfterHook` (`core/session/status.ts`) prunes at a main `Stop` only when every entry of `background_tasks` is a subagent entry (`type` `subagent` with a string `id`, the shape of the hook payloads of P5 and P13). Any other entry (a workflow, an MCP task as in P16, an entry without a type or without an id, a value that is no object) keeps the whole set. Recorded in 0043 section 16 with the unprobed behaviour and its cost (a stale agent is not dropped while such an entry is listed) | `status.test.ts` "keeps every subagent at a Stop whose background_tasks hold an entry that is not a subagent by id, such as a workflow": a workflow entry with an id and in the stream-json shape, an MCP task, entries without a type or an id, a string and a null entry keep the set; a list of subagent entries only still prunes (failed first: the workflow entry pruned) |
| m1: since Fix round 3 a failed stream write of a caller without a guard was swallowed: the planner recorded the notice as delivered over stdin and started its timer, and the UI's `session_send_text` answered `{ sent: true }` | Without a guard, `PtySessionService.sendText` writes to the stream-json process as at HEAD, so a throw reaches the caller before any promise: the planner's existing catch marks the notice `failed` and starts no timer, and the UI command answers `failed` with the error. The catch and the reply stay for the guarded (agent) path. The PTY path without a guard answers as before (the UI does not wait), and a write that throws there is now logged with `console.error`, the logger the service already uses; at HEAD it was an unhandled rejection that also stopped every later text of the session. The planner needs no change: a stream delivery without a guard is never "not sent", it throws. Using the PTY delivery would need the port change of section 15 of 0043, which stays open. `SessionService.sendText` documents the cases | `askDelivery.test.ts` "marks the notice failed when the write to the stream-json process throws, and holds the session for no line" (the planner over the real service; the next notice goes at once); `appModules.test.ts` "gives the user the error when the stream-json process of the target takes no more input" (a swarm agent on the real stream-json runtime whose input the swarm closed, with the fake CLI kept alive by `FAKE_CLAUDE_IGNORE_STDIN_CLOSE`; `StreamAgentRuntime.send` throws `not_running`); `PtySessionStream.test.ts` "throws a failed write to the caller of a text without a guard ..."; `PtySessionService.test.ts` "logs a write that throws for a text without a guard ..." (all failed first) |
| m2: the subagent refusal also hit stream-json targets, with an untrue reason | The command passes `subagentRunning: target.launchPath === 'pty' && sessions.subagentRunning(sessionId)`; `AgentTargetState` says so. 0043 sections 7 and 16 and the open questions below follow | `appModules.test.ts` "lets an agent type into a stream-json session while a subagent of it runs: no Enter reaches a dialog there" (the `SessionStart` as a payload file, the `SubagentStart` through the hook endpoint; failed first: refused for the subagent) |
| m3 and m7: stale entries, a `Stop` without the array, forged `SubagentStart` | 0043 section 16, Limits of the subagent bullet and the Forged state bullet: a stale agent (a `SubagentStop` that never comes, or one that comes before its `SubagentStart` and is still listed by a lagging `Stop`) is cleared only by a later `Stop` that leaves it out, or the exit, and an agent cannot start that turn; a `Stop` without `background_tasks` prunes nothing on purpose (the real CLI always sends the key, the fake's plain `Stop` does not); a forged `SubagentStart` blocks agent text to a terminal session until its next `Stop` with the list, or its exit, like a forged `PermissionRequest`, and leaves the user's typing alone | |
| m4: nothing checked that the guard refuses on a running subagent | none | `appModules.test.ts` "writes no Enter when a subagent of the target starts between the gate and the Enter": the test wraps the guard the command passes, and after the check before the text it posts a `SubagentStart` through the hook endpoint; the check before the Enter refuses, the reply is "the text was typed but not submitted" and no echo of the text appears. The reviewer's mutation is the entry "the guard lets a running subagent through"; run alone on this test it was KILLED |
| m5: the settle limit stated unverified CLI behaviour as fact | 0043 section 16: what the CLI does with a second agent text in that case is marked as not verified with the real CLI | |
| m6: record precision | The section 7 row of 0043 names the main-`Stop` rule, the workflow rule, "terminal sessions" for the subagent and the one-text rules, and lone surrogates. The command description now lists control, format and separator characters and lone surrogates (an escape, a tab, a newline, a bidirectional mark, a tag character, the line or paragraph separator), a newline for stream-json, and "(terminal sessions)" for the subagent and the earlier-text rules; both refusal texts of `agentTextRefusal` name lone surrogates and the line separator too. `pnpm parity` left `docs/parity.md` unchanged. The Verification table of Fix round 3 describes the mutation result in words | |

Mutation entries `i-m6-step3-fix4`:

- i-m6-step3-fix4 subagents: a workflow entry at the Stop prunes like a subagent entry
- i-m6-step3-fix4 subagents: an entry that is no subagent entry is skipped
- i-m6-step3-fix4 subagents: a Stop with a workflow entry ends every subagent
- i-m6-step3-fix4 typing: a failed stream write without a guard is caught
- i-m6-step3-fix4 typing: a failed write without a guard is not logged
- i-m6-step3-fix4 send text: a running subagent refuses a stream-json target
- i-m6-step3-fix4 send text: the guard lets a running subagent through

Repaired entry whose source text this round changed: "i-m6-step3-fix3 send text: the command does not ask for running subagents" (now the text with the launch-path check). Every `from` text of the `i-m6-step3-fix` prefixes occurs once in its file (checked by a script that reads the list as text without running it).

Files outside the brief's list: `core/session/agentText.ts` (the refusal texts and the doc of `AgentTargetState`, for the description and the PTY-only rule) and `core/session/types.ts` (the doc of `sendText`), both under `core/session`; `main/modules/askDelivery.test.ts`, the test of the planner over the real session service through `createNoticeDelivery`, where the planner test of m1 belongs; the Consequences line of 0043, which named the subagent rule for every target. Not changed: the fake CLIs, `SessionNoticePlanner.ts`, `core/inbox/delivery/types.ts`, `main/modules/ask.ts`, `HookItemMapper.ts`.

Open questions:

- Whether the agents of a workflow fire `SubagentStart` with an `agent_id` in the PTY, whether one can open a permission dialog there, and how a workflow appears in the `background_tasks` of a hook payload (a real-CLI probe would settle it; until then such an entry keeps every subagent).
- A stale subagent entry keeps agent text out of a terminal session until the user, the swarm or a notice starts a turn whose `Stop` leaves it out, or the session exits; whether an interrupt of a subagent fires `SubagentStop` is not probed.
- A typed notice whose PTY write fails later is still reported `notice` (logged now); the port change of section 15 of 0043 stays open.
- From Fix round 3, unchanged: a reminder for the dialog of a background subagent whose held request the main `Stop` closed; a rule for a target whose mode or isolation is wider than the caller's; marking a pane that holds text typed but not submitted; permission items of a run before an app restart. The stream-json case of the subagent limit of Fix round 3 is closed by m2.

Verification of this round:

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `docker-suite.sh` on `status.test.ts`, `PtySessionService.test.ts`, `PtySessionStream.test.ts`, `askDelivery.test.ts`, `appModules.test.ts` before the change | the new tests failed as described above; the test of m4 passed, as the code already refused there |
| `docker-mutate.sh` with the reviewer's guard mutation, on the test of m4 alone | KILLED |
| `docker-suite.sh` on the changed tests and `core/inbox/delivery` after the change | every file passes |
| `docker-suite.sh` on `core/session`, `core/hooks`, `core/inbox`, `appModules`, `m6Modules` and `askDelivery` after the change | every file passes |
| `docker-suite.sh --mutation 'i-m6-step3-fix4'` | every entry KILLED |
| `docker-suite.sh --mutation 'i-m6-step3-fix'` (the entries of every fix round) | every entry KILLED; none survived and none was skipped |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `pnpm parity` (host) | `docs/parity.md` unchanged (the table shows no description) |
| byte check for raw bidirectional and invisible characters over every changed and new file | the only hit is `e2e/tasksPane.spec.ts`, from HEAD |

Cleanup: my temporary directory `/tmp/agide-m6-s3fix5/` holds logs of the container runs, the script that checks the `from` texts, a copy of `docs/parity.md` and a parked copy of `status.ts`; see the report of this round for its removal. No process of mine is running.

End: 2026-12-04T14:18:55Z.
