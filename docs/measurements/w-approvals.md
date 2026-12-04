# Held approvals, terminal-dialog reminder and mode source (w-approvals)

Start: 2026-12-04T03:32:03Z. End: 2026-12-04T08:54:58Z.

## Work

- `core/hooks/approvals/HeldApprovalBroker.ts`: the `HookApprovalBroker` of 0043 section 4.2. It listens on the hook endpoint before the session service does, notes each `PermissionRequest` of a PTY session, and holds the request once the hook mapper has posted its approval item. The request stays open until the first of: a card answer (`hook_approval_answer`), the matching `PostToolUse` or a `Stop`/`StopFailure` of the session (the answer came in the terminal), the CLI closing the request (the signal), or the `hooks.approvalWaitMinutes` that the session launched with (see Fix round 1). The first answer wins; a later one answers `not_waiting`. The only replies are the user's decision, built from the behaviour and the user's message alone, and `{}` at the limit. A close that no `PostToolUse` or `Stop` follows within 2 s is reported to the dismissed listeners. Stream-json sessions are never held: they answer through `can_use_tool`.
- `core/hooks/approvals/launchWait.ts`: the endpoint view that reports each grant of a session's hook token to the broker, which then keeps the wait of that launch for the session's requests.
- `core/hooks/approvals/closeSignal.ts`: the close signal. The session service gets a view of the endpoint that adds a request made by the app after such a close, with the event `PermissionRequest` and the payload `hook_event_name: agide:PermissionRequestClosed`. The service passes it through `statusAfterHook` (waiting to idle, `core/session/status.ts`) and as `session.hook` to the mapper, which resolves the item `superseded`.
- `core/hooks/approvals/terminalDialogReminder.ts`: the reminder at the limit, with every field of section 4.2 (origin `hooks:terminal_dialog`, kind `input`, urgency `high`, source `app`, dedupe key per session, app text only: the session title, a tool name that is a plain identifier, the class label from the app's record on the item, the minutes). A second expiry updates the open reminder. It resolves on the matching `PostToolUse`, a later `PreToolUse` or `PermissionRequest`, `UserPromptSubmit`, `Stop`, `StopFailure`, the `idle_prompt` notification, `SessionEnd` and `session.exited`.
- `core/hooks/approvals/approvalPort.ts`, `heldItem.ts`, `hookCommandHandlers.ts`: the broker's port to the inbox, the helpers the card and the mapper share, and the handlers of `hook_approval_answer` (broker errors mapped to `not_found`, `refused`, `invalid_input`) and `session_set_mode` (the permission module's `resolveMode`, so bypass needs the confirmation and a provider that qualifies).
- `core/hooks/mode/modeRule.ts` and `SessionModeSource.ts`: `permission_mode` of authenticated `http` requests only (the source subscribes to the endpoint, never to `session.hook`, so payload files of `inbox-dir` are no source); a report at or below the rank of the launch mode is stored for the next launch, a looser one is shown and never stored; the launch mode is set at creation and at each resume; `session.mode_reported` goes on the bus when the reported mode changes.
- `core/inbox/HookItemMapper.ts`: the hold (`hold.expiresAt`) and the class of the call (from the inspector record of an ask, else from `GateRecorder.record`) on the item of a held request; the close signal; `SessionEnd` with a reason outside the ordinary ones as a failure item when the app did not end the process (a reason that is not a short identifier shows as `other`, since the item is app text; either order of the hook and the exit; a signal, or exit code 143 or 137, counts as the app's end); `SubagentStop` for subagents seen at `SubagentStart`, always for stream-json sessions and by the `subagentItems` policy for PTY sessions; other `Notification` types by the `otherNotifications` policy (off by default, `auth_success` never); the bypass alert (origin `hooks:mode_bypass`, urgency `high`, app text); stale held items resolved at start.
- Wiring: `main/modules/hooks.ts` creates the broker, adds it as a contributor and emits `hooks.approval_changed`; it returns the broker and the gate recorder beside the endpoint (`HooksModuleHandle`). `main/modules.ts` passes them on. `main/modules/session.ts` hands the session service the endpoint view with the close signal and the launch waits, starts the mode source, fills `reportedMode` in the answer of `session_get`, and registers the handlers. `main/modules/inbox.ts` gives the mapper the broker, the reminders and the gate recorder, connects the broker's port, and passes `session.exited` and `session.mode_reported` to the mapper.
- Renderer: `HookApprovalActions` (primary "Allow once", "Deny", a Disclosure with the deny message field limited to 500 characters, a Hint with the class and one with the wait left; the buttons go when `hooks.approval_changed` reports another state or the wait ends), `TerminalDialogReminder` (primary "Open terminal" through `ui_focus_node`, quiet "Done", Hint "Closes when the session goes on"), `ModeChip` in the session bar. `ItemCard.tsx`: for held approvals the "answer in the session" Notice is gone and "Open session to answer" is secondary; for the reminder the generic Done is left out.
- `e2e/hookApprovals.spec.ts`: allow and deny from the card reach the fake CLI's hook reply; a `PostToolUse` first leaves the card without buttons and releases the request with `{}`; an expiry with a wait of a minute, set before the launch, posts the reminder, "Open terminal" asks the app to focus the session's leaf (`ui.focus_node`; the window of the spec shows the inbox pane alone), and the next `PostToolUse` resolves it; the mode chip shows a looser report, still after a reload, and keeps it on request. All cases launch in the mode `default`. It passes (Fix round 1).
- `scripts/e2e-real-claude-ask.mjs`, the approval case: see "Real CLI" below.

## Real CLI

Why the CLI asked for no permission before: the profile's default mode is `auto` (`core/permissions/defaults.ts`), and the auto classifier allows a plain `echo` into the working directory, so no `PermissionRequest` fired. The approval case now creates its own session with `permissionMode: 'default'`, in which every Bash command asks.

The case runs in a copy of the tree under the temporary directory of this step, built there (`pnpm install --frozen-lockfile`, `pnpm build`), with haiku and `--max-budget-usd 0.25`, one Claude process at a time; the app launches the CLI with `--setting-sources user` and `--strict-mcp-config`. Result of the last run, `node scripts/e2e-real-claude-ask.mjs approval`, exit 0, 92 s:

| Check | Result |
|---|---|
| Allow from the card | the held item answered, the hook reply allowed the call (the terminal shows "Allowed by PermissionRequest hook"), `approval.txt` written, reply "done" |
| Deny with a message | answered, `denied.txt` not written, the agent's reply is the message: "Use the release script instead" |
| Expiry with `approvalWaitMinutes` 1 | the approval item resolved `expired` after a minute; the reminder: kind `input`, urgency `high`, author `app`, message "Approvals: a permission dialog waits in its terminal", details "Bash, no action class recorded. Agide stopped waiting after 1 minute; answer the dialog in the session's terminal.", payload with `focusLink: true`; Enter in the terminal ran the command, and the reminder closed `superseded` |
| Mode report | `session.mode_reported` default (launch default), then acceptEdits after a Shift+Tab; the stored mode stayed default; `session_set_mode` kept acceptEdits |

Notes from the runs:
- The first run never started a Claude process and hung before the session was made; it was stopped. Its cause is not known; the next runs started normally.
- Some runs timed out at the script's limit of 180 s for the whole timeline: Haiku turns took minutes (52 s from the typed prompt to `UserPromptSubmit`, 45 s from `PreToolUse` to `PermissionRequest`), and once the typed prompt stayed in the CLI's input box. The case now gives each turn a limit of its own and presses Enter when the prompt was not submitted after 20 s. A diagnostic run between them (a script in the temporary copy, not in the tree) showed the hold, the card answer and the `PostToolUse` in order.
- "no action class recorded": the profile of the run has no gate for the session, so `GateRecorder.record` returns nothing.
- The Claude processes ran one at a time, each a few short Haiku turns.
- Since Fix round 1 the case sets the wait of a minute before it creates the session, because the broker keeps the wait of the launch; that version was not run against the real CLI (see Fix round 1).

## Differences from the record and the contracts

- The close signal travels through an endpoint view (`withCloseSignals`) that the session module hands to `PtySessionService`, since the service and its hook path belong to w-hooks. A small seam in the service (a call that runs the close through `statusAfterHook` and emits `session.hook`) would be cleaner; see Open question 2. The synthetic request names the event `PermissionRequest` because the service takes only the events of the `http` transport.
- `ModeChip` lives in its own file, `renderer/panes/session/ModeChip.tsx`, rendered from a line in `TerminalPane.tsx`, beside `AccessGrantsChip`; the record names the chip "in `TerminalPane.tsx`".
- `SessionInfo.reportedMode` is filled in the answer of `session_get` by the session module from the mode source (`SessionModeSource.withReport`), not by `PtySessionService`, which is not this row's. The chip takes the report from `session_get` and from `session.mode_reported`. See Open question 3 for the launch mode after a reload.
- The mode chip names the hook transport from the profile's hook settings and launch facts (`hooks_settings`, `permissions_options`), or `http` once a report came. The transport of a session that launched under other settings is not available per session.
- "Keep for next launch" is offered for a looser report other than `bypassPermissions`; for that one the popover says Agide does not keep it from a report, since `session_set_mode` would need the bypass confirmation.
- The resolution of the reminder and of a closed approval is `superseded`; the item model has no `done` resolution.

## Files outside my row that I touched

- `src/core/hooks/approvals/heldItem.ts` and the new tests are new files inside my directories.
- `src/renderer/panes/session/ModeChip.tsx` and `ModeChip.test.ts`: new files (see above).
- `src/renderer/panes/inbox/ItemCardHookApproval.test.ts`: a new test of the `ItemCard` branches of this row.
- `src/renderer/panes/inbox/ItemCard.tsx` (a contract file of c-m6): the branches of a held approval (no "cannot answer" notice, "Open session to answer" without the primary variant) and of the terminal-dialog reminder (no Done button). The integration records the edit in section 16 of 0043.
- `scripts/e2e-real-claude-ask.mjs`: the approval case, its lines in the header comment, its prompts, and `runs('approval')` removed from the condition of the shared PTY session, since the case now starts its own session.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `vitest run` on the pure test files of this row (host: `core/hooks/approvals`, `core/hooks/mode`, `core/inbox/HookItemMapper.test.ts`, the renderer tests of the cards, `ItemCardHookApproval.test.ts`, `ModeChip.test.ts`) | 12 files, 168 tests, all pass |
| `docker-suite.sh` on `core/hooks`, `core/session/status.test.ts`, `core/inbox`, `renderer/panes/inbox`, `renderer/panes/session` and the module tests `m6Modules`, `appModules`, `inbox`, `hooks` | 61 files; one test fails: `m6Modules.test.ts` "answers not_built only from the commands whose builders come in step 3" (Open question 1) |
| `docker-suite.sh` (whole suite) | 12 files fail, 23 tests: the known failures of HEAD, `m6Modules.test.ts` (Open question 1), and timing checks (`notes/markdown`, `notes/mdastFacts`, `notes/SqliteNoteService`, the time limit of `review/capture/CheckClones`) that ran while the mutation runs loaded the container; run again alone they pass (4 files, 447 tests) |
| `docker-suite.sh --coverage` on the test files of this row | 13 files, 185 tests, all pass; coverage lines below |
| `pnpm check:colours` | no colour literal outside the allowlist |
| Mutation entries through `docker-mutate.sh` | every entry KILLED |
| `node scripts/e2e-real-claude-ask.mjs approval` (real Claude, from a temporary built copy) | exit 0, every check true (above) |
| `e2e/hookApprovals.spec.ts` | not run in the build round; run and passed in Fix round 1 |

## Coverage lines for the integration

These lines are from the build round; the coverage run was not repeated in Fix round 1, so `launchWait.ts` and the changed lines are not in them.

From `docker-suite.sh --coverage` over the test files of this row (statements, branches, functions, lines):

| File | Stmts | Branch | Funcs | Lines | Uncovered |
|---|---|---|---|---|---|
| core/hooks/approvals (directory) | 92.85 | 85.03 | 90.9 | 96.11 | |
| HeldApprovalBroker.ts | 91.11 | 78.87 | 88.23 | 96.19 | 87 (the unsubscribe of `connect`), 244-246 (pruning past the kept ended approvals) |
| approvalPort.ts | 100 | 100 | 100 | 100 | |
| closeSignal.ts | 83.33 | 0 | 77.77 | 81.81 | 12, 16 (delegated `addContributor`, default clock) |
| heldItem.ts | 94.11 | 92 | 100 | 100 | branches 15, 26 |
| hookCommandHandlers.ts | 92.3 | 90 | 100 | 90.9 | 25 (an error that is not an `ApprovalError` is passed on) |
| terminalDialogReminder.ts | 100 | 91.66 | 100 | 100 | branches 46, 56, 83 |
| core/hooks/mode (directory) | 93.47 | 96.66 | 84.61 | 97.14 | |
| SessionModeSource.ts | 92.5 | 95.83 | 80 | 96.66 | 56 (`dispose`) |
| modeRule.ts | 100 | 100 | 100 | 100 | |
| core/inbox/HookItemMapper.ts | 94.47 | 74.89 | 100 | 98.19 | 241-242, 357 |
| core/session/status.ts | 100 | 93.75 | 100 | 100 | branch 19 |
| renderer/panes/session/ModeChip.tsx | 95.91 | 95.77 | 83.33 | 95.65 | 55, 59 (the catch of the settings reads) |
| renderer/panes/inbox/ItemCard.tsx | 68.75 | 58.33 | 33.33 | 75.6 | other branches of the card, covered by the tests of their rows |

The coverage configuration does not list `HookApprovalActions.tsx` and `TerminalDialogReminder.tsx`; their tests are `HookApprovalActions.test.ts`, `TerminalDialogReminder.test.ts` and `ItemCardHookApproval.test.ts`.

## Mutation entries for the integration

Each entry ran through `docker-mutate.sh <file> <from> <to> <tests>` and was KILLED. In the form of `scripts/mutation-checks.mjs`; every from text occurs once in its file. They cover the mutation targets of section 6 for this row (a held approval answered after `closed`, the expiry reply turned into an allow, a reported higher mode stored, `inbox-dir` payloads accepted as a mode source, the reminder not posted at the expiry) and the section 7 rows on approvals and the mode.

```js
  { name: "w-approvals broker: a held approval answered after closed", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "const waiting = helds.filter((held) => held.approval.state === 'waiting');", to: "const waiting = helds;", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals broker: the expiry reply turned into an allow", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "this.end(held, 'expired', {});", to: "this.end(held, 'expired', { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals broker: the reminder not posted at the expiry", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "this.port?.expired(held.approval, held.waitMinutes);", to: "", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals port: the expiry not handed to the reminder", file: "src/core/hooks/approvals/approvalPort.ts", from: "expired: (approval, waitMinutes) => void deps.reminders.post(approval, waitMinutes),", to: "expired: () => undefined,", tests: ["src/core/hooks/approvals/approvalPort.test.ts"] },
  { name: "w-approvals broker: no grace after a close", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "}, this.closeGraceMs);", to: "}, 0);", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals broker: a PostToolUse after the close does not cancel the refusal", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "        clearTimeout(held.grace);\n        held.grace = undefined;\n        this.live.delete(held);", to: "        this.live.delete(held);", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals broker: the deny message limit not checked", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "decision.message.length > HOOK_DENY_MESSAGE_MAX", to: "decision.message.length > HOOK_DENY_MESSAGE_MAX * 4", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals broker: a PostToolUse of another call ends the wait", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "return this.goneOn(sessionId, (held) => held.key === keyOf(sessionId, hash));", to: "return this.goneOn(sessionId, () => true);", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts"] },
  { name: "w-approvals port: stream-json sessions held", file: "src/core/hooks/approvals/approvalPort.ts", from: "isPty: (sessionId) => deps.sessions.get(sessionId)?.launchPath === 'pty',", to: "isPty: () => true,", tests: ["src/core/hooks/approvals/approvalPort.test.ts"] },
  { name: "w-approvals commands: not waiting answered as failed", file: "src/core/hooks/approvals/hookCommandHandlers.ts", from: "not_waiting: 'refused'", to: "not_waiting: 'failed'", tests: ["src/core/hooks/approvals/hookCommandHandlers.test.ts"] },
  { name: "w-approvals mode: a reported higher mode stored", file: "src/core/hooks/mode/modeRule.ts", from: "return { store: !looser, looser,", to: "return { store: true, looser,", tests: ["src/core/hooks/mode"] },
  { name: "w-approvals mode: inbox-dir payloads accepted as a mode source", file: "src/core/hooks/mode/SessionModeSource.ts", from: "    else if (event.type === 'session.closed') {", to: "    else if (event.type === 'session.hook' && reportedModeOf(event.payload as Record<string, unknown>) !== undefined) this.report(event.sessionId, reportedModeOf(event.payload as Record<string, unknown>)!);\n    else if (event.type === 'session.closed') {", tests: ["src/core/hooks/mode"] },
  { name: "w-approvals mode: the bypass alert dropped", file: "src/core/hooks/mode/modeRule.ts", from: "alert: reported === 'bypassPermissions' && launchMode !== 'bypassPermissions'", to: "alert: false", tests: ["src/core/hooks/mode", "src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mode: a resume keeps the old launch mode", file: "src/core/hooks/mode/SessionModeSource.ts", from: "else if (event.type === 'session.status_changed' && event.previous === 'exited') this.launched(event.session.id, event.session.permissionMode);", to: "", tests: ["src/core/hooks/mode"] },
  { name: "w-approvals reminder: an unrelated PostToolUse resolves it", file: "src/core/hooks/approvals/terminalDialogReminder.ts", from: "return requestHash(tool, payload['tool_input']) === (reminder.payload as Partial<TerminalDialogPayload> | undefined)?.requestHash;", to: "return true;", tests: ["src/core/hooks/approvals/terminalDialogReminder.test.ts"] },
  { name: "w-approvals reminder: Stop does not resolve it", file: "src/core/hooks/approvals/terminalDialogReminder.ts", from: "      case 'Stop':\n", to: "", tests: ["src/core/hooks/approvals/terminalDialogReminder.test.ts"] },
  { name: "w-approvals reminder: a second reminder per session", file: "src/core/hooks/approvals/terminalDialogReminder.ts", from: "      dedupeKey: terminalDialogKey(approval.sessionId),\n", to: "", tests: ["src/core/hooks/approvals/terminalDialogReminder.test.ts"] },
  { name: "w-approvals reminder: a tool name of any text shown", file: "src/core/hooks/approvals/terminalDialogReminder.ts", from: "const tool = TOOL_NAME.test(approval.toolName) ? approval.toolName : 'A tool';", to: "const tool = approval.toolName;", tests: ["src/core/hooks/approvals/terminalDialogReminder.test.ts"] },
  { name: "w-approvals reminder: the agent text of the item as the message", file: "src/core/hooks/approvals/terminalDialogReminder.ts", from: "const title = leaf?.title ?? info?.title ?? 'A session';", to: "const title = this.deps.inbox.get(approval.itemId)?.message ?? 'A session';", tests: ["src/core/hooks/approvals/terminalDialogReminder.test.ts"] },
  { name: "w-approvals status: the close signal leaves the session waiting", file: "src/core/session/status.ts", from: "return current === 'waiting' ? 'idle' : undefined;", to: "return undefined;", tests: ["src/core/session/status.test.ts"] },
  { name: "w-approvals mapper: the close signal ignored", file: "src/core/inbox/HookItemMapper.ts", from: "return this.closedInTerminal(sessionId, payload);", to: "return;", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mapper: the close signal of another session resolves the item", file: "src/core/inbox/HookItemMapper.ts", from: "item.sessionId !== sessionId || ", to: "", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mapper: unheld approvals dropped at start", file: "src/core/inbox/HookItemMapper.ts", from: "if (item.origin === HOOK_APPROVAL_ORIGIN && isHeld(item.payload))", to: "if (item.origin === HOOK_APPROVAL_ORIGIN)", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mapper: the hold not written into the item", file: "src/core/inbox/HookItemMapper.ts", from: "...(hold === undefined ? {} : { hold: { expiresAt: hold.expiresAt } }),", to: "", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mapper: an exit by SIGTERM counted as a failure", file: "src/core/inbox/HookItemMapper.ts", from: "const appEnded = signal !== null || (exitCode !== null && SIGNAL_EXIT_CODES.has(exitCode));", to: "const appEnded = signal !== null;", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mapper: subagents of terminal sessions report without the policy", file: "src/core/inbox/HookItemMapper.ts", from: "if (!appAgent && this.deps.subagentItems !== true) return;", to: "", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mapper: unknown notifications post without the policy", file: "src/core/inbox/HookItemMapper.ts", from: "if (this.deps.otherNotifications !== true) return;", to: "", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals card: buttons stay after the request closed", file: "src/renderer/panes/inbox/HookApprovalActions.tsx", from: "if (state !== 'waiting' || waitLeft === undefined) return null;", to: "if (waitLeft === undefined) return null;", tests: ["src/renderer/panes/inbox/HookApprovalActions.test.ts"] },
  { name: "w-approvals card: the answer note shown for held approvals", file: "src/renderer/panes/inbox/ItemCard.tsx", from: "!accessRequest && !heldApproval && (", to: "!accessRequest && (", tests: ["src/renderer/panes/inbox/ItemCardHookApproval.test.ts"] },
  { name: "w-approvals chip: bypassPermissions kept from a report", file: "src/renderer/panes/session/ModeChip.tsx", from: "{looser && reported !== 'bypassPermissions' && info.permissionMode !== reported && (", to: "{looser && info.permissionMode !== reported && (", tests: ["src/renderer/panes/session/ModeChip.test.ts"] },
```

Added in Fix round 1, each KILLED through `docker-mutate.sh`:

```js
  { name: "w-approvals card: Allow once sends the typed deny message", file: "src/renderer/panes/inbox/HookApprovalActions.tsx", from: "...(behavior === 'deny' && note !== '' ? { message: note } : {})", to: "...(note !== '' ? { message: note } : {})", tests: ["src/renderer/panes/inbox/HookApprovalActions.test.ts"] },
  { name: "w-approvals chip: a stricter report counted as looser", file: "src/renderer/panes/session/ModeChip.tsx", from: "MODE_RANK[reported] > MODE_RANK[launch]", to: "MODE_RANK[reported] !== MODE_RANK[launch]", tests: ["src/renderer/panes/session/ModeChip.test.ts"] },
  { name: "w-approvals chip: a status event drops the report of session_get", file: "src/renderer/panes/session/ModeChip.tsx", from: "resumed || previous?.reportedMode === undefined ? event.session : { ...event.session, reportedMode: previous.reportedMode }", to: "event.session", tests: ["src/renderer/panes/session/ModeChip.test.ts"] },
  { name: "w-approvals broker: the wait read from the current setting, not from the launch", file: "src/core/hooks/approvals/HeldApprovalBroker.ts", from: "const waitMinutes = this.launchWaits.get(sessionId) ?? this.options.waitMinutes();", to: "const waitMinutes = this.options.waitMinutes();", tests: ["src/core/hooks/approvals/HeldApprovalBroker.test.ts", "src/core/hooks/approvals/heldApprovalHttp.test.ts"] },
  { name: "w-approvals launch wait: the grant does not record the wait of the launch", file: "src/core/hooks/approvals/launchWait.ts", from: "      broker.launched(sessionId);\n", to: "", tests: ["src/core/hooks/approvals/launchWait.test.ts", "src/core/hooks/approvals/heldApprovalHttp.test.ts"] },
  { name: "w-approvals launch wait: the revoke keeps the wait of the ended launch", file: "src/core/hooks/approvals/launchWait.ts", from: "      broker.forget(sessionId);\n", to: "", tests: ["src/core/hooks/approvals/launchWait.test.ts"] },
  { name: "w-approvals mapper: a SessionEnd reason of any text shown as app text", file: "src/core/inbox/HookItemMapper.ts", from: "const reason = given !== undefined && END_REASON.test(given) ? given : 'other';", to: "const reason = given ?? 'other';", tests: ["src/core/inbox/HookItemMapper.test.ts"] },
  { name: "w-approvals mode: session_get carries no report", file: "src/core/hooks/mode/SessionModeSource.ts", from: "return reportedMode === undefined ? info : { ...info, reportedMode };", to: "return info;", tests: ["src/core/hooks/mode"] },
```

The earlier entry "w-approvals chip: bypassPermissions kept from a report" was run again after the chip test changed: KILLED.

## Commands for the coordinator

- e2e (needs `pnpm build`): `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/hookApprovals.spec.ts`
- Visual check: the inbox card of a held approval (Allow once, Deny, the message disclosure, the wait hint), the reminder card, and the mode chip in the session bar with its popover, in light and dark.
- Real CLI (needs `pnpm build`, a few cents): `node scripts/e2e-real-claude-ask.mjs approval`. Its approval case changed in Fix round 1 (the wait is set before the launch) and was not run since. The other cases of the script were not run in this step.

## Open questions

1. Closed by i-m6-step3, which replaced the test by the test of the built handlers: `main/modules/m6Modules.test.ts` "answers not_built only from the commands whose builders come in step 3" failed at `hook_approval_answer`, which answers `not_found` for an unknown item; `session_set_mode` answers `not_found` for an unknown session. The test is not this row's; the integration drops these commands from its list or expects `not_found`.
2. A seam in `PtySessionService` for the close signal and for the hook settings of each launch, in place of the endpoint views (`withCloseSignals`, `withLaunchWaits`): the service's owner decides. The launch-wait view relies on the service reading the hook settings and granting the token in one synchronous step; a callback with the settings the launch wrote would not depend on that order.
3. `session_get` carries the latest report since Fix round 1, so a reloaded or second window shows a looser or `bypassPermissions` report. It does not carry the launch mode: after a stricter report is stored, a reloaded chip takes the stored mode as the launch mode and shows no difference (before the reload it shows "Mode acceptEdits, the session reports default"). A `launchMode` field in `SessionInfo` (a contract file of 0043) would close this; the integration decides.
4. Closed by the fix round of i-m6-step3: a forged payload file in the hook directory could name `agide:PermissionRequestClosed` as it can name `Stop`. The session service now drops a payload file that names it, under every transport.
5. File ownership: `renderer/panes/session/ModeChip.tsx` with its test, and `core/hooks/approvals/launchWait.ts` with its tests, are this row's new files; `main/modules/session.ts` (w-hooks' wiring of the endpoint) carries the views and the `session_get` change, and `renderer/panes/inbox/ItemCard.tsx` carries the branches of the held approval and the reminder. The integration records them in section 16 of 0043.

## Cleanup

The temporary directory of this step held the built copy of the tree, its `node_modules`, the app data and working directory of the real runs, and the logs. Its removal was refused by the permission system and is left to the coordinator: `/tmp/agide-m6-step3/w-approvals/`. The real runs used the working directory `agide-smoke-cwd` inside it, so the CLI's folder-trust answer for that path is now in the user's Claude configuration. No process of the runs is left.

## Fix round 1

Start: 2026-12-04T09:16:48Z. End: see the last line of this section.

Findings of the independent review and what changed:

| Finding | Change | Test (failed before the change, or under the mutation) |
|---|---|---|
| The mode chip spec launched in `auto` (the profile's default), so the `acceptEdits` report was stored | `startSession` of `e2e/hookApprovals.spec.ts` creates every session with `permissionMode: 'default'`, as the real-CLI case does | the spec ran after `pnpm build`: the mode case passed. The expiry case failed at "the session terminal is shown": the spec's window shows the inbox pane alone (`#pane=agide/inbox`), where no tree takes `ui.focus_node`. The case now records the `ui.focus_node` events in the window and expects the session's leaf after "Open terminal". The next run: every case passed |
| The broker read the current `approvalWaitMinutes` for each request, while the CLI's `PermissionRequest` entry timeout is written at the launch | The broker keeps the wait of each session's launch: `launchWait.ts` wraps the endpoint that the session service gets, and each `grant` of a session's hook token calls `broker.launched(sessionId)`, which records the current setting; `revoke` calls `broker.forget`. A request uses the recorded wait, and the current setting only for a session whose grant the broker did not see. `PtySessionService` reads the hook settings and grants the token in the same synchronous step of a launch (no `await` between them), so the recorded wait is the one whose entry timeout the settings file carries. Design choice: the launch value alone, not the minimum of the launch value and the current setting, since `hooks_settings_set` says the settings apply to sessions that start or resume afterwards; a lower setting therefore also waits for the next launch | `HeldApprovalBroker.test.ts`: a session launched with a wait of a minute, the setting raised to 15, the request released with `{}` at a minute, the reminder with the launch wait, and the client close at the old entry timeout reports no refusal; a resume takes the setting of its own launch. `heldApprovalHttp.test.ts` does the same over the real socket. `launchWait.test.ts` checks the grant and the revoke |
| A forged `SessionEnd` payload file could show any text as app text | `HookItemMapper` shows the reason only when it matches `^[a-z_]{1,40}$`, else `other` | a mapper test with a sentence as the reason |
| The reported mode lived in a module-level map of one window | `SessionModeSource.withReport` fills `SessionInfo.reportedMode`; `session_get` returns it (`main/modules/session.ts`; its description names the reported mode). `ModeChip` has no module-level cache: it takes the report from `session_get` and from `session.mode_reported`, keeps it across status events, and drops it at a resume | `SessionModeSource.test.ts` (the report on the session info, gone after a resume), `ModeChip.test.ts` (a `bypassPermissions` report from `session_get` with no event, kept across a status event, gone at a resume), and the e2e mode case reloads the window and still sees the report |
| R5: Allow once with a typed deny message | no code change: the card already sends the message with a deny only | `HookApprovalActions.test.ts`: types a message, clicks Allow once, expects `{ itemId, behavior: 'allow' }` |
| R6: a stricter report counted as looser | no code change | `ModeChip.test.ts`: a stricter report shows "Kept for the next launch" and no keep button |
| Counts in the note and the script comments | rephrased in this note and in the header and a comment of `scripts/e2e-real-claude-ask.mjs` | |
| File ownership of `ModeChip.tsx` and the endpoint view | unchanged; the integration records them (Open questions 2 and 5) | |
| Missing test: the broker over the real `HttpHookEndpoint` socket | `heldApprovalHttp.test.ts`: the broker, the session service's view of the endpoint (`withLaunchWaits(withCloseSignals(...))`) and the mode source over `HttpAppMcpServer` and `HttpHookEndpoint` on loopback with real timers: the hold and the deny with the user message, a socket close that nothing follows turning into the close signal after the grace time, a `PostToolUse` within the grace time leaving no signal, the launch wait releasing the request before a later setting, a forged `agide:PermissionRequestClosed` answered 400, another session's token answered 401, and the mode taken from an authenticated request only | |

The real-CLI approval case now sets the wait of a minute before it creates its session (with the launch wait, a setting made between the turns would not apply to the running session). It was not run against the real CLI in this round, since the round names no real-CLI run; the command is in "Commands for the coordinator".

Files outside the Owns column that this round touched, as the brief allows: `main/modules/session.ts` (the launch-wait view and `session_get`), `e2e/hookApprovals.spec.ts` and `scripts/e2e-real-claude-ask.mjs` (this row's spec and case). New files in this row's directory: `core/hooks/approvals/launchWait.ts`, `launchWait.test.ts`, `heldApprovalHttp.test.ts`. `main/modules/hooks.ts` and `main/modules/inbox.ts` needed no change: the broker's `waitMinutes` option stays the current setting, which `launched` records. No contract file, `scripts/mutation-checks.mjs`, `vitest.config.ts`, `package.json`, `docs/parity.md` or `m6Modules.test.ts` changed.

Verification of this round:

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | no error |
| `vitest run` on the pure test files of this row (host: `core/hooks/approvals`, `core/hooks/mode`, `core/inbox/HookItemMapper.test.ts`, `HookApprovalActions.test.ts`, `TerminalDialogReminder.test.ts`, `ItemCardHookApproval.test.ts`, `ModeChip.test.ts`) | 14 files, 180 tests, all pass |
| `pnpm build`, then `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/hookApprovals.spec.ts` | first run: 4 passed, the expiry case failed at the terminal check (above); after the spec change: 5 passed (1.2 min) |
| `docker-suite.sh` on `core/hooks`, `core/session/status.test.ts`, `core/inbox`, `renderer/panes/inbox`, `renderer/panes/session` and the module tests `m6Modules`, `appModules`, `inbox`, `hooksModule`, `inboxWiring`, `m6ModuleGraph` | 66 files, 807 tests; one fails: `m6Modules.test.ts` "answers not_built only from the commands whose builders come in step 3" (Open question 1) |
| `docker-suite.sh` (whole suite) | 8 files, 13 tests fail: the known failures of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and `m6Modules.test.ts` (Open question 1); `appModules.test.ts` passes |
| `docker-mutate.sh` on the entries added in this round and the chip's bypass entry | every one KILLED |
| `pnpm check:colours` | no colour literal outside the allowlist |

Cleanup of this round: the removal of its temporary directory `/tmp/agide-m6-s3fix/w-approvals-fix/` (copies of source files taken for local mutation checks, the mutation outputs and the suite logs) was refused by the permission system and is left to the coordinator. `pnpm build` wrote `app/out`; Playwright's `app/test-results` is left as the run left it. No process of the runs is left.

What took long: finding why the expiry case of the spec failed (the inbox-pane window has no tree to take the focus request). Not finished: the real-CLI approval case was not run again.

End: 2026-12-04T09:39:45Z.
