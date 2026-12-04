# i-m6-step2: integration of step 2 of milestone 6

Start: 2026-12-04T02:08:21Z. End: 2026-12-04T02:52:17Z.

Record: `docs/decisions/0043-milestone-6-architecture-and-contracts.md` (section 5, the amendment table, step 4 of the order, section 6, section 14). Slices: w-hooks, w-access, w-ask, w-tasks-ui and w-inbox-ui, with their notes in `docs/measurements/`.

## Work

- Wiring (`app/src/main/modules.ts`): the ask and access modules get the tree service; the ask module gets no `mcp`. In the ask module (`main/modules/ask.ts`), `tree` is required, the `ui_list_tree` path of the link check is gone, and `linkCheck(tree)` is exported for the module test. The module order matches section 5: profile, tree, mcp, hooks, permissions, session, layout, theme, inbox, delivery, ask, access, then the rest.
- `Desktop.onResume` stays optional: `main/desktop.ts` implements it, but the desktop doubles of `profileMain.test.ts` and `inbox.test.ts` leave it out. The doc comment in `main/context.ts` says so.
- Parity: `pnpm parity` added only the rows of `hooks_settings` and `hooks_settings_set` (bound, not tools, exempt). `access_decide`, `access_grant_revoke`, `access_grants_list`, `access_request_get`, `inbox_answer`, `hook_approval_answer`, `hooks_settings_set` and `session_summarize` are exempt; `inbox_ask`, `inbox_ask_result` and `access_request_result` are tools. The parity test and the `mcpExempt` reasons hold: no agent can answer, widen or reach its own request, the grant commands or the settings commands.
- Contract tests (`main/modules/m6Modules.test.ts`, `m6ModuleGraph.test.ts`, `askModule.test.ts`): `not_built` stays only for `hook_approval_answer`, `session_set_mode`, `session_summarize` and `session_summary_get`, and a test checks that the built step-2 commands do not answer `not_built`. New cases: an agent session made by `session_create` lists `inbox_ask`, `inbox_ask_result` and `access_request_result` and none of the exempt commands; an `access:request` item is answered only through `access_decide` (an agent's `inbox_resolve`, `access_decide`, `inbox_answer` and `hook_approval_answer` fail; the UI's `inbox_answer` and `hook_approval_answer` do not decide it; seen and snoozed keep it pending; a resolution `approved` through `inbox_resolve` withdraws it and the call returns `denied` with reason `failed`); a session posts `UserPromptSubmit` and `Stop` over `http` to the hook endpoint, which is an `HttpHookEndpoint`; the hooks module gets the MCP server and is initialized before the session module, which comes before inbox, ask and access; ask and access get the tree.
- Barrels: `core/hooks/index.ts`, `core/access/index.ts` and `core/inbox/index.ts` export the new modules of the slices.
- Mutation (`app/scripts/mutation-checks.mjs`): the entries of the slice notes (the last version of each, with the carried items), with the slice prefix, and the entries of this step (`-int` and `i-m6-step2` names). Dropped: "w-ask module: a link outside the folder is accepted" (the code it mutated is gone with the `ui_list_tree` path) and "w-inbox-ui-fix3 engine keeps the stored layout" (equivalent after the title fix). The container run marked these entries BROKEN, and they are corrected: "w-access: the module keeps grants after session exit" removed the first branch of an `if`/`else if` and left a syntax error (now `if (false)`); "w-access-fix: the card reads a session answer without a value" relied on an unhandled error, which the script counts as BROKEN, so a new test in `AccessRequestActions.test.ts` checks the card's text and scopes for a session answer without a value.
- Section 6 targets against the entries: every target of step 2 has an entry. The targets without one belong to step 3: a held approval answered after `closed`, the expiry reply turned into an allow, a reported higher mode stored, `inbox-dir` payloads as a mode source, the reminder not posted at the expiry (w-approvals) and a summary posted as an inbox item (w-summary). The `notifications/cancelled` targets are covered by the existing c-m6 entries.
- Markup grep: `core/inbox/plainText.test.ts` also scans `core/access`, `renderer/panes/session`, `renderer/panes/tree/SessionSummaryMark.tsx`, `main/modules/ask.ts` and `main/modules/access.ts` (section 7). The tasks pane has a grep of its own. A planted `innerHTML` in `AccessGrantsChip.tsx` fails it (entry "i-m6-step2 markup grep: the access chip writes markup").
- Records: section 15 of 0043 (the notes of this step), the rows of section 10 that the w-hooks real-CLI checks settled, the not-verified list of the consequences, and the ask row of the amendment table (the session module's revoke aborts the calls, not the ask module). `app/README.md` names `scripts/e2e-real-claude-ask.mjs` and `scripts/e2e-real-claude-hooks.mjs`, and says to run `node scripts/e2e-real-claude-hooks.mjs port empty app` on each CLI upgrade.

### Carried review items

| Slice | Item | Done |
|---|---|---|
| w-access | an ordinary update of the item (seen, snoozed, woken) ended the pending request as dismissed | `SqliteAccessBroker.ts` returns when the item has no resolution; tests "keeps a pending request and its waiting call when its item is marked seen, snoozed or woken" and "announces a new request once, with its call waiting" (failed first) |
| w-access | a refused `once` decision of an ended session named the ended session | test "says that the target moved when a once decision is refused although the session has ended meanwhile" |
| w-access | the dismiss title did not say which later calls the quiet deny refuses | `accessCard.ts` names the note, the mount or the notes of a removal per action; `accessCard.test.ts` |
| w-access | note: the mutation table heading and the replaced entry | corrected in `w-access.md` |
| w-hooks | the agents stand-in at `/exit` had no test of its wait for pending posts | `fakeClaudeHttpHooks.test.ts` "the agents stand-in at /exit" |
| w-hooks | note: counts in prose, the `hookSettingsView` sentence, `fakeHookClient`, question 11 | corrected in `w-hooks.md` |
| w-hooks | `req.resume()` on an error answer has no mutation entry | left open: Node drains the body at the end of the response, and the line guards the streamed-limit path only |
| w-ask | a reopened, unanswered question of a closed session offered an answer no agent can read | `AskCardActions.tsx` shows the closed hint and only "Withdraw question"; test "offers no answer for a reopened, unanswered question of a closed session, only its withdrawal" (failed first) |
| w-tasks-ui | the reminder dialog against the real store | `main/reminderDialogStore.test.ts`: an ended daily rule renamed, a catch-up change that keeps the next due time, an enabled one-off that has fired, a zone change that sends the full timing |
| w-tasks-ui | note: a from text that was not unique, inexact to texts, counts | corrected in `w-tasks-ui.md` |
| w-inbox-ui | the tab of a renamed folder's inbox pane kept the old accessible name: dockview reads `panel.title`, which only `api.setTitle` changes | `LayoutHost.tsx` sets the title of each shown panel whose title moved; `LayoutHost.test.ts` and `e2e/inbox.spec.ts` check the tab's name (failed first) |
| w-inbox-ui | note: the fix round 3 row | corrected in `w-inbox-ui.md` |

## Verification

| Command | Result |
|---|---|
| `pnpm parity` after the wiring | only the `hooks_settings` and `hooks_settings_set` rows added |
| `pnpm parity` at the end | `docs/parity.md` unchanged |
| `docker-suite.sh` with the module tests (`m6Modules`, `m6ModuleGraph`, `askModule`, `accessModule`, `appModules`, `hooksModule`) | all pass |
| `docker-suite.sh src/core/hooks/fakeClaudeHttpHooks.test.ts` | pass, one skipped (macOS only) |
| host `vitest run` on `src/core/access`, `src/renderer/layout`, `AskCardActions.test.ts`, `AccessRequestActions.test.ts`, `plainText.test.ts`, `electronFree.test.ts`, `main/reminderDialogStore.test.ts` (explicit files) | all pass |
| `docker-suite.sh --mutation 'w-hooks\|w-access\|w-ask\|w-tasks-ui\|w-inbox-ui\|i-m6-step2'` | 266 KILLED, 2 BROKEN (corrected above), none SURVIVED or SKIPPED |
| `docker-suite.sh --mutation` on the corrected and new entries | 3 KILLED |
| `docker-suite.sh --coverage` (slice directories and module tests; then settings, tree, MCP and hook delivery) | all pass; the table below |
| `pnpm build`, then `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/accessRequests.spec.ts` | 5 passed (after the spec fix below) |
| `e2e/inboxAsk.spec.ts` | 5 passed (after the spec fix below) |
| `e2e/tasksPane.spec.ts` | 9 passed |
| `e2e/inbox.spec.ts` | 12 passed |
| `e2e/milestone3.spec.ts` | 4 passed |
| `e2e/agents.spec.ts` | 4 passed |
| `e2e/permissions.spec.ts` | 5 passed |
| `e2e/tree.spec.ts` | 4 passed |
| `e2e/layout.spec.ts` (the only `layout*` spec) | 4 passed |
| `e2e/review.spec.ts`, once | 8 passed (the case at line 193 passed this time) |
| `pnpm visual-check --hidden --only tasks` | every shot of the tasks phase taken; the list shot checked by eye |
| `node scripts/e2e-real-claude-ask.mjs` (CLI 2.1.336, Haiku) | `pty-call` in_call; `pty-later` queued, notice, read; `stream-call` in_call; `stream-later` queued, stdin, read; `approval` not ok: the CLI asked for no permission, so no `PermissionRequest` reached the app (the command needs `hook_approval_answer` of step 3) |
| `pnpm typecheck` (host) | clean |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `docker-suite.sh` (whole suite) | 12 failed tests in 7 files, the known Linux failures: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`. A first run also failed `electronFree.test.ts`: the reminder dialog test sat in `core` and imported renderer code; it moved to `main` |

The w-hooks real-CLI `app` case was not run again: this step did not change the hooks wiring.

The whole suite and the coverage runs report unhandled errors ("database is not open") from `main/modules/mountsModule.test.ts`: a mount watcher event after the store closes. The same errors come on a copy of HEAD in the container, so they are not from this step.

### Coverage

The coverage runs of `docker-suite.sh --coverage`; for each file, the run that loads its tests. The barrels (`index.ts`), `main/context.ts` (types) and `main/desktop.ts` (Electron, covered by the e2e specs) have no unit tests. `LayoutHost.tsx` and `TreePane.tsx` are covered in part by unit tests and in full by the e2e specs. No harness exclusion was added; the notes name none.

| File (under `app/src/`) | % Stmts | % Branch | % Funcs | % Lines | Uncovered lines |
|---|---|---|---|---|---|
| `core/access/AccessGrants.ts` | 100 | 100 | 100 | 100 | |
| `core/access/AccessRequestStore.ts` | 100 | 100 | 100 | 100 | |
| `core/access/SqliteAccessBroker.ts` | 96.51 | 92.67 | 100 | 99.62 | 497 |
| `core/access/accessCard.ts` | 100 | 83.33 | 100 | 100 | 97,105-117 |
| `core/access/accessTestHook.ts` | 78.18 | 78.94 | 54.16 | 81.63 | 52-53,57-62,77 |
| `core/access/createAccessHandlers.ts` | 96.66 | 95.45 | 100 | 95.65 | 25 |
| `core/access/fakeAccessAction.ts` | 75 | 71.42 | 71.42 | 81.81 | 32,43 |
| `core/access/index.ts` | 0 | 0 | 0 | 0 | |
| `core/hooks/GateRecorder.ts` | 93.33 | 94.11 | 100 | 100 | 37 |
| `core/hooks/HttpHookEndpoint.ts` | 95.37 | 87.5 | 89.65 | 100 | ...16,143-144,168 |
| `core/hooks/hookSettingsView.ts` | 100 | 100 | 100 | 100 | |
| `core/hooks/httpHookSettings.ts` | 100 | 96.55 | 100 | 100 | 95 |
| `core/hooks/index.ts` | 0 | 0 | 0 | 0 | |
| `core/inbox/InMemoryInboxService.ts` | 93.38 | 92 | 93.02 | 97.93 | 61,250 |
| `core/inbox/InboxNotifier.ts` | 96.29 | 97.14 | 100 | 100 | 36 |
| `core/inbox/SqliteInboxService.ts` | 95 | 94.44 | 95.23 | 99.26 | 390 |
| `core/inbox/SqliteTaskStore.ts` | 95.95 | 92.76 | 100 | 97.24 | 182-183,265-266 |
| `core/inbox/ask/SqliteAskService.ts` | 98.67 | 95.65 | 100 | 100 | ...45,259,321,351 |
| `core/inbox/askCommands.ts` | 93.18 | 100 | 84.21 | 92.1 | 51-53 |
| `core/inbox/delivery/SessionNoticePlanner.ts` | 100 | 100 | 100 | 100 | |
| `core/inbox/inboxCommands.ts` | 89.28 | 85.13 | 82.14 | 91.04 | ...32,257-258,273 |
| `core/inbox/index.ts` | 0 | 0 | 0 | 0 | |
| `core/inbox/retention.ts` | 100 | 83.33 | 100 | 100 | 36 |
| `core/inbox/taskCommands.ts` | 98.19 | 86.84 | 100 | 98.85 | 28 |
| `core/inbox/types.ts` | 100 | 100 | 100 | 100 | |
| `core/inbox/views/createViewHandlers.ts` | 95 | 91.66 | 100 | 96.77 | 37 |
| `core/inbox/views/matchText.ts` | 100 | 100 | 100 | 100 | |
| `core/inbox/views/rowOrder.ts` | 100 | 85 | 100 | 100 | 24,52 |
| `core/inbox/views/viewQuery.ts` | 100 | 100 | 100 | 100 | |
| `core/isolation/ContainerProvider.ts` | 94.44 | 85.71 | 95.65 | 98.59 | 57 |
| `core/isolation/FakeProvider.ts` | 80 | 63.63 | 75 | 85.07 | 139-153,171 |
| `core/isolation/HostEnvironment.ts` | 82.5 | 42.85 | 78.57 | 88.23 | 45-47,96 |
| `core/isolation/LocalProvider.ts` | 88.09 | 59.37 | 100 | 94.59 | 68-69 |
| `core/isolation/SrtProvider.ts` | 89.69 | 65.51 | 90 | 96.38 | 104-105,110 |
| `core/mcp/HttpAppMcpServer.ts` | 88.66 | 79.16 | 86.48 | 92.74 | ...04,114,159,164 |
| `core/mcp/requestGuard.ts` | 81.25 | 67.74 | 77.77 | 88 | 20,43,58 |
| `core/permissions/inspectCommand.ts` | 100 | 100 | 100 | 100 | |
| `core/permissions/launchContributor.ts` | 77.77 | 100 | 50 | 87.5 | 15 |
| `core/permissions/policyBuilder.ts` | 96.29 | 92.85 | 87.5 | 95.45 | 51 |
| `core/session/PtySessionService.ts` | 94.68 | 91.23 | 92.53 | 97.56 | ...55,470-471,644 |
| `core/session/launchArgs.ts` | 100 | 95.65 | 100 | 100 | 66,72 |
| `main/context.ts` | 0 | 0 | 0 | 0 | |
| `main/desktop.ts` | 0 | 0 | 0 | 0 | 7-78 |
| `main/modules.ts` | 97.05 | 100 | 75 | 100 | |
| `main/modules/access.ts` | 100 | 100 | 100 | 100 | |
| `main/modules/ask.ts` | 100 | 100 | 100 | 100 | |
| `main/modules/hooks.ts` | 88 | 50 | 88.88 | 90.9 | 23,88 |
| `main/modules/inbox.ts` | 90 | 88.88 | 85.71 | 90 | 40-43,89,124 |
| `main/modules/session.ts` | 85.45 | 75.53 | 84 | 88.81 | ...71-372,380-385 |
| `renderer/layout/LayoutHost.tsx` | 62.06 | 33.33 | 50 | 63.38 | ...05-111,158-193 |
| `renderer/panes/InboxPane.tsx` | 94.44 | 90.9 | 88.57 | 97.75 | 213-218 |
| `renderer/panes/TreePane.tsx` | 53.62 | 44.91 | 56.81 | 57.85 | ...07,214-220,236 |
| `renderer/panes/inbox/AccessRequestActions.tsx` | 93.93 | 85.52 | 100 | 94.91 | 87-88,102 |
| `renderer/panes/inbox/AskCardActions.tsx` | 98.73 | 96.25 | 100 | 100 | 41,122,157 |
| `renderer/panes/inbox/InboxViewBar.tsx` | 88.7 | 84.21 | 76.66 | 95.65 | 74,174 |
| `renderer/panes/inbox/ItemCard.tsx` | 82.6 | 91.01 | 61.9 | 82.05 | 61-63,138,167-187 |
| `renderer/panes/inbox/ProjectSummaryEditor.tsx` | 96 | 91.66 | 100 | 100 | 22 |
| `renderer/panes/inbox/format.ts` | 100 | 98.24 | 100 | 100 | 133 |
| `renderer/panes/inbox/useInbox.ts` | 99.19 | 97.91 | 100 | 100 | 189 |
| `renderer/panes/session/AccessGrantsChip.tsx` | 100 | 100 | 100 | 100 | |
| `renderer/panes/settings/PermissionsSection.tsx` | 86.53 | 94.11 | 75 | 89.13 | 44,108-110,121 |
| `renderer/panes/tasks/ConfirmDelete.tsx` | 91.66 | 80 | 75 | 90.9 | 29 |
| `renderer/panes/tasks/ReminderDialog.tsx` | 91.11 | 94.59 | 81.81 | 94.44 | 57,79 |
| `renderer/panes/tasks/ReminderList.tsx` | 83.33 | 100 | 83.33 | 83.33 | 34 |
| `renderer/panes/tasks/TaskDialog.tsx` | 84.37 | 80 | 71.42 | 85.18 | 49,55,72-77 |
| `renderer/panes/tasks/TaskRow.tsx` | 90.62 | 86.04 | 81.81 | 90.9 | 49,95 |
| `renderer/panes/tasks/TasksPane.tsx` | 89.65 | 80.51 | 95 | 93.15 | 54,90-92,217 |
| `renderer/panes/tasks/openTasksPane.ts` | 90.9 | 90 | 100 | 100 | 26 |
| `renderer/panes/tasks/reminderModel.ts` | 97.53 | 94.02 | 100 | 98.46 | 98 |
| `renderer/panes/tasks/taskForm.ts` | 100 | 95.65 | 100 | 100 | 71,73 |
| `renderer/panes/tasks/taskModel.ts` | 100 | 100 | 100 | 100 | |
| `renderer/panes/tasks/useTasks.ts` | 90 | 77.27 | 90.9 | 94.87 | 50,80 |
| `renderer/panes/tree/inboxMenu.ts` | 92.3 | 87.09 | 100 | 100 | 35,47,49,57 |

## Files outside my list

| File | Why |
|---|---|
| `app/src/main/modules/ask.ts`, `askModule.test.ts` | the wiring: `tree` required, `mcp` and the `ui_list_tree` path removed (w-ask open question) |
| `app/src/main/context.ts` | doc comment of `onResume` only |
| `app/src/core/access/SqliteAccessBroker.ts`, `SqliteAccessBroker.test.ts` | carried w-access item: an ordinary item update ended the request |
| `app/src/core/access/accessCard.ts`, `accessCard.test.ts` | carried w-access item: the quiet deny named in the dismiss title |
| `app/src/renderer/panes/inbox/AccessRequestActions.test.ts` | carried w-access item, and the test behind the corrected mutation entry |
| `app/src/renderer/panes/inbox/AskCardActions.tsx`, `AskCardActions.test.ts` | carried w-ask item: a closed session's reopened question |
| `app/src/renderer/layout/LayoutHost.tsx`, `LayoutHost.test.ts` | carried w-inbox-ui item, a defect the e2e run showed: the tab kept the old name |
| `app/src/core/hooks/fakeClaudeHttpHooks.test.ts` | carried w-hooks item |
| `app/src/main/reminderDialogStore.test.ts` (new) | carried w-tasks-ui item |
| `app/src/core/inbox/plainText.test.ts` | section 7: the markup grep covers the new card and chip files |
| `app/e2e/accessRequests.spec.ts` | defect of the whole: after a deny the spec clicked the stale row; it now waits until the denied row leaves |
| `app/e2e/inboxAsk.spec.ts` | defect of the whole: the `wait: false` case asked with options and no `allowFreeText`, which defaults to false with options, then typed into the text field; the spec never ran before |
| `app/e2e/inbox.spec.ts` | carried w-inbox-ui item: the renamed tab's name |
| `docs/measurements/w-access.md`, `w-hooks.md`, `w-ask.md`, `w-tasks-ui.md`, `w-inbox-ui.md` | the note corrections of the carried items and the corrected mutation entries |

## Open items

- Asks do not count towards the `inbox_post` rate (0043 section 4.4 and section 7). The fix needs one per-session counter shared by `inboxCommands.ts` and the ask handlers, and the module wiring; recorded in section 15 for step 3.
- The contract gap of `HookTarget` and `LaunchContext` (section 15): the session service passes intersection types.
- The approval case of `scripts/e2e-real-claude-ask.mjs` waits for `hook_approval_answer` (step 3). In this run the CLI ran the `echo` command without a permission dialog or a `PermissionRequest`, so the case did not reach the card. Step 3 checks why before it relies on the case.
- The merge of `allowedDomains` for a profile with its own Bash sandbox (w-hooks questions 10 and 11), and the loopback entry inside the container provider (question 5).
- The tasks pane has no entry point in production code.
- A typed notice whose write fails later is reported `notice` (w-ask); after a revoke, `HttpAppMcpServer` does not answer the held request of an aborted call (c-m6).
- `taskStoreStubs.test.ts` (c-m6) is kept with the w-tasks-ui rewrite: it checks that the store methods run.
- The access contract: `access_request_get` has no end of the wait, and the result of a performed action does not outlive a restart.
- `req.resume()` in `HttpHookEndpoint` has no mutation entry (see the carried items).
- A real notification click with Electron, and whether dockview keeps hidden inbox panes mounted (w-inbox-ui).
- The unhandled errors of `mountsModule.test.ts` on Linux (committed notes and mounts code).

## Cleanup

Not removed: my temporary folder `/tmp/agide-m6-int/i-m6-step2/` (logs of the runs, the generator and check scripts of the mutation entries, backups of the files of the planted checks, which are restored) and the screenshot folder of the visual check, `agide-visual-9bJRrZ` under the system temporary directory. The permission system refused my `rm -rf` of both, and I did not retry it in another form; no process holds them. The container folder of each of my runs is removed by `docker-suite.sh`, and the folder of the HEAD copy by my own command.

Left for the coordinator, not removed (not mine):

- `/tmp/agide-m6-workers/` (`w-access`, `w-ask`, `w-hooks`, `w-tasks-ui`, and `review-w-access`, `review-w-ask`, `review-w-hooks`, `review-w-inbox-ui`, `review-w-tasks-ui`)
- `/tmp/agide-m6-fix/` (`w-access-fix`, `w-hooks-fix`, `review-w-access`, `review-w-hooks`, `review-w-tasks-ui`)
- `/tmp/agide-m6-fix2/` (`w-ask-fix`, `w-inbox-ui-fix`, `review-w-ask`, `review-w-tasks-ui`)
- `/tmp/agide-m6-fix3/w-inbox-ui-fix`
- in the projects directory of the Claude configuration: `-private-tmp-agide-m6-fix-w-hooks-fix-cli-app-cwd` and the `-private-tmp-agide-m6-workers-w-hooks-cli-*` directories (`empty`, `hold20`, `hold900`, `host`, `merge`, `port`, `removal`, `removal-tui`). The real-Claude ask run of this step wrote into `-private-var-folders-...-T-agide-smoke-cwd`, the directory that every real-Claude script shares; it is left in place.
- in the container `agide-suite`, `/home/node`: `mut-60942-5903` and `mut-63014-19244`. `run-28414-19595` was the folder of my own mutation run (process 28414) and is gone at its end.
