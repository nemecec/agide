# Questions from agents: ask service, notice planner, module, card (w-ask)

Start: 2026-12-03T22:24:34Z
End: 2026-12-03T23:26:36Z

## Work

The worker step w-ask of record 0043 (section 4.4, the w-ask row of section 5 and its seams in the amendment table, the error mapping of section 14).

- `SqliteAskService` (`core/inbox/ask/SqliteAskService.ts`) on the `inbox_asks` table of migration 2. The question is the inbox item (kind `input`, origin `mcp:inbox_ask`, urgency `high`, agent text); the row holds the options, the switch for free text, the wait, the time limit, the call state, the answer, the delivery and the tool use id. It passes `describeAskServiceContract` with the planner below and the scripted session port.
  - Open limit: an ask counts while its item is not done and it has no answer, so a dismissed ask frees its place and a snoozed one still counts. The count is a join in the table, so it holds over a restart.
  - Option labels are stored cleaned of escape sequences, control and format characters (`cleanLine`); a label that cleans to nothing becomes the option id. The card reads the same cleaned labels from the item payload.
  - A waiting call returns at the time limit less `ASK_RETURN_MARGIN_MS`, at the abort of the call's signal (`closed`), at the end of its session (`closed`), at a dismissal (`dismissed`) and at the answer (`answered`, delivery `in_call`). The answer and its in-call delivery are one write.
  - An answer without an open call is announced through the planner (`queued`, then `notice`, `stdin`, `context` or `failed`). A late report of the planner changes the row only while it is still `queued`, so a read answer stays `read`.
  - `inbox_ask_result` of the asking session reads the answer, cancels its queued notice and marks it `read` once. Another session gets `not_found`.
  - At start no call of an earlier run counts as waiting (`closed`); answers that were queued are announced again at the next idle of their session.
  - An item resolved in any way other than `answered` ends the unanswered ask: its notice is cancelled and a waiting call returns `dismissed`.
  - `sessionClosed` (beyond the interface): a closed session never runs again, so its ask items get the mark `sessionClosed: true` in their payload, its open questions are withdrawn (the items resolve `superseded`), its queued answers become `failed`, and its other answers that the agent did not take (`notice`, `stdin`, `failed`) send an ask event so the card shows the close. An answer to a question with the mark, which the user reopened, is `failed` at once; the mark is in the database, so this holds after a restart of the app too.
  - The item's payload carries a copy of the delivery (`delivery`), written with every change of the row's delivery and, for an answer, before the item resolves. The card of a done or reopened item reads it. Every change of the copy is followed by an `inbox.ask_changed` event; the mark is followed by one for each answer that the agent did not take, and the inbox list (`useInbox`) reads the items again on that event, so a card opened later starts from the current delivery.
- `SessionNoticePlanner` (`core/inbox/delivery/SessionNoticePlanner.ts`): the shared `NoticeDelivery` for asks and access requests. Notices are kept per session in arrival order; a notice of the same record keeps its place. An idle session gets one line per idle: the fixed notice line, typed into a PTY session or written as a user message to a stream-json session. The other notices of the session go as context with the `UserPromptSubmit` of the turn that line starts, or wait for the next idle. A line that starts no turn (the session is still idle `LINE_TURN_LIMIT_MS` after it) frees the session for the next line. A line the port refuses is reported `failed` and the next notice is tried. The planner builds no text: the owner passes the notice and context lines, which the app makes from its own record id (`askNoticeLine`, `askContextLine`).
- Handlers (`core/inbox/askCommands.ts`, below the contract part): `inbox_ask` for MCP callers only, the link checked against the caller's folder, the tool use id of the call copied into the input, the call's signal passed on; `inbox_ask_result` for MCP callers only; `inbox_answer` for the user (the registry refuses MCP callers, because the command is `mcp: false`). Service errors map as section 14 says: `invalid` to `invalid_input`, `invalid_state` to `failed` with the service's message, `not_found` and `limit_reached` unchanged.
- `main/modules/ask.ts`: `createNoticeDelivery` returns the planner over the session service (`typeLine` and `writeUserMessage` both go through `sendText`, which types into a PTY and writes a user message to a stream-json session); `createAskService` returns the SQLite service on the app database; `createNoticeContributor` registers on the hook endpoint. Session events: an exit closes the session's waiting calls, a close marks its queued answers failed, a change to idle delivers its pending answers. The ask events go to the bus. The link check (`linkCheck`) is `requireInScope` on the tree service when the module gets `tree` in its deps; until `main/modules.ts` passes it, the check walks the tree through `ui_list_tree` with the same rule.
- `renderer/panes/inbox/AskCardActions.tsx`: for items of origin `mcp:inbox_ask`. Option buttons are toggles (`aria-pressed`); a text field "Your answer" (at most `ASK_ANSWER_TEXT_MAX` characters) when free text is allowed; Send calls `inbox_answer` with the option id and the text; "Withdraw question" dismisses the item. Labels go through `plainText` of the review views, so markup stays text and hidden characters show as `\u{XXXX}` escapes; the question is shown by `ItemCard` as text. A refusal shows as a notice on the card. A question with an answer, open or done, shows a hint that names the delivery and no controls: the hint starts from the delivery in the item's payload and follows the `inbox.ask_changed` events of this ask, and a later step of the delivery never gives way to an earlier one that arrives late. For an item with the mark `sessionClosed`, an answer that did not reach the agent (`queued`, `notice`, `stdin`, `failed`) shows "The session was closed; no agent will read this answer"; `failed` without the mark keeps "The session could not be told; the agent can still read the answer with inbox_ask_result". `ItemCard` renders the component for open and done items. A payload that does not read as an ask (an option id outside `[a-z0-9_-]`) shows a warning and no controls.
- `e2e/inboxAsk.spec.ts` (fake CLI of the hooks contract): an answer in the open call; a `wait: false` question answered through the typed notice and read with `inbox_ask_result`; a busy session whose answer goes to the next prompt as context; agent markup, escape sequences and a bidi override shown as text; a withdrawal that returns `dismissed` to the waiting call.
- `e2e/inboxAsk.spec.ts` also opens the done card of the `wait: false` question: it shows "Waiting for the session to read it", then "Read by the agent" after the read, and after Reopen it offers no answer controls.
- `scripts/e2e-real-claude-ask.mjs`: real Claude (haiku) through the built app: `pty-call`, `pty-later`, `approval` (skipped while `hook_approval_answer` answers `not_built`), `stream-call` (a one-agent swarm, stream-json, answered in the call) and `stream-later` (a one-agent swarm that asks with `wait: false`; the answer reaches it as a stdin notice).

## Differences from the record and the contracts

| Item | Record or contract | Built | Reason |
|---|---|---|---|
| Lines per idle | the planner delivers the queued notices of an idle session | one line per idle; the rest go as context with the turn that line starts, or wait | each typed line starts a turn; several lines would start several turns that the agent answers one by one |
| Tool calls of an exited or closed session | the ask module calls `AppMcpServer.abortCalls` | the ask module does not call it; the session module's `mcp.revoke` at exit and close aborts the calls. The `mcp` dep of the module is optional and unused until `main/modules.ts` stops passing it | a second call does nothing; the module test checks that the calls are aborted |
| Link scope | the tree service | `requireInScope` on `tree` from the deps; through the command `ui_list_tree` while `main/modules.ts` passes no `tree` | `main/modules.ts` belongs to the integration |
| Asks and the `inbox_post` rate | asks count towards the post rate | they do not | the rate counter is local to `registerInboxCommands`, a file of another row |
| `AskService.sessionClosed` | not in the interface | an extra method of the SQLite service; it also withdraws the session's open questions (`superseded`) | an exit keeps answers for a resume; a close does not |
| Delivery hint after the answer | the card shows the delivery | the ask service copies the delivery (and the mark of a closed session) into the item's payload; the card reads it and follows the events; the inbox list reads the items again on each ask event | no command of the UI reads an ask record, and this step adds no command |
| Lines per idle that start no turn | not in the record | after `LINE_TURN_LIMIT_MS` with the session still idle, the next line goes | a line that the terminal drops would otherwise hold every later notice of the session until another status change |
| Card styles | a stylesheet | inline styles with tokens | the row owns the component file only |

## Files outside my row that I touched

In the build: none in production code. In fix round 1: `renderer/panes/inbox/ItemCard.tsx`, the exception of the fix brief (see Fix round 1). In fix round 2: `renderer/panes/inbox/useInbox.ts`, the exception of that brief (see Fix round 2). New test files next to files of my row: `main/modules/askModule.test.ts` and `renderer/panes/inbox/AskCardActions.test.ts`. In `core/inbox/askCommands.ts` the import lines at the top changed for the handlers; the schemas and the registration are unchanged. `docs/parity.md` is unchanged: no command id or binding changed.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | passes (an earlier run in the step showed errors in `renderer/panes/TreePane.tsx` and `renderer/panes/inbox/InboxViewBar.test.ts`, files of other rows then in progress) |
| `vitest run` on `core/inbox/ask`, `core/inbox/delivery` and `renderer/panes/inbox/AskCardActions.test.ts` (host) | all pass |
| `docker-suite.sh` on `main/modules/askModule.test.ts`, `m6ModuleGraph.test.ts`, `askDelivery.test.ts`, `core/inbox/ask`, `core/inbox/delivery` (working tree) | all pass |
| `docker-suite.sh` (whole suite, working tree) | the failures are the known Linux failures of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), files of other rows in progress (`editor/symbols`, `notes/markdown`, `notes/mdastFacts`, `DiffToolbar`, `TerminalPane`, and `appModules`, where `docs/parity.md` lacks the new `hooks_settings` commands), `m6Modules` "answers not_built" (Open question 1), and the new resume test of `askModule`, which waited only the default second under that load; it now waits for the idle status with a longer limit and passes on the working tree |
| `pnpm check:colours` | no colour literal outside the allowlist |
| Mutation entries through `docker-mutate.sh` | all KILLED (table below) |

## Coverage lines for the integration

No new exclusion. Coverage of the files of this row from their own tests (`docker-suite.sh --coverage` on the test files of the row, limited to these files):

| File | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `core/inbox/ask/SqliteAskService.ts` | 99.28 | 96.26 | 100 | 100 |
| `core/inbox/delivery/SessionNoticePlanner.ts` | 100 | 100 | 100 | 100 |
| `core/inbox/askCommands.ts` | 93.18 | 100 | 84.21 | 92.1 |
| `main/modules/ask.ts` | 92.1 | 90 | 93.33 | 96.66 |
| `renderer/panes/inbox/AskCardActions.tsx` | 98.3 | 94.91 | 100 | 100 |

The uncovered lines of `askCommands.ts` are the `not_built` handlers of the contract part. The uncovered line of `ask.ts` is the stream-json port of the planner, which the real-Claude case `stream-later` runs (`stream-call` answers in the call and does not reach it). The table is from the build; neither fix round ran coverage.

## Mutation entries

Each entry ran through `docker-mutate.sh <file> <from> <to> <tests>` on a copy of HEAD with the files of this row (so the work in progress of the other rows does not decide). `\n` in a cell stands for a newline. Test sets: S = `src/core/inbox/ask/SqliteAskService.test.ts`, C = `src/core/inbox/ask/askCommands.test.ts`, P = `src/core/inbox/delivery/SessionNoticePlanner.test.ts`, M = `src/main/modules/askModule.test.ts`, R = `src/renderer/panes/inbox/AskCardActions.test.ts`. Paths are relative to `app/src`.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| w-ask service: result without the session check | `core/inbox/ask/SqliteAskService.ts` | `if (row === undefined \|\| row.session_id !== caller.sessionId) throw new AskError('not_found'` | `if (row === undefined) throw new AskError('not_found'` | S |
| w-ask service: no open-question limit | `core/inbox/ask/SqliteAskService.ts` | `if (this.openCount(caller.sessionId) >= ASK_OPEN_PER_SESSION)` | `if (false)` | S |
| w-ask service: a dismissed question still counts as open | `core/inbox/ask/SqliteAskService.ts` | `WHERE a.session_id = ? AND a.answered_at IS NULL AND i.state <> 'done'` | `WHERE a.session_id = ? AND a.answered_at IS NULL` | S |
| w-ask service: the notice carries agent text | `core/inbox/ask/SqliteAskService.ts` | `noticeLine: askNoticeLine(askId),` | `` noticeLine: `${askNoticeLine(askId)} ${row.options}`, `` | S |
| w-ask service: the call returns at the limit and not before it | `core/inbox/ask/SqliteAskService.ts` | `Math.max(0, timeoutMs - ASK_RETURN_MARGIN_MS)` | `timeoutMs` | S |
| w-ask service: the signal does not close the call | `core/inbox/ask/SqliteAskService.ts` | `if (signal.aborted) onAbort();\n      else signal.addEventListener('abort', onAbort, { once: true });` | `if (signal.aborted) onAbort();` | S |
| w-ask service: a withdrawn or answered question takes an answer | `core/inbox/ask/SqliteAskService.ts` | `throw new AskError('invalid_state', 'the question is already answered or withdrawn');\n    if (answer.choice === undefined` | `void 0;\n    if (answer.choice === undefined` | S |
| w-ask service: an answer names an option that does not exist | `core/inbox/ask/SqliteAskService.ts` | `!options.some((option) => option.id === answer.choice)` | `false` | S |
| w-ask service: free text is taken where none is allowed | `core/inbox/ask/SqliteAskService.ts` | `answer.text !== undefined && row.allow_free_text !== 1` | `false` | S |
| w-ask service: an answer in the call is not recorded in_call with the answer | `core/inbox/ask/SqliteAskService.ts` | `waiter === undefined ? 'queued' : 'in_call'` | `waiter === undefined ? 'queued' : 'queued'` | S |
| w-ask service: a call of an earlier run stays waiting | `core/inbox/ask/SqliteAskService.ts` | `UPDATE inbox_asks SET call_state = 'closed' WHERE call_state = 'waiting'` | `UPDATE inbox_asks SET call_state = 'closed' WHERE 0` | S |
| w-ask service: only a dismissal ends an unanswered question | `core/inbox/ask/SqliteAskService.ts` | `if (event.item.resolution === 'answered') return;` | `if (event.item.resolution !== 'dismissed') return;` | S |
| w-ask service: a prompt takes the queued answers of every session | `core/inbox/ask/SqliteAskService.ts` | `SELECT * FROM inbox_asks WHERE session_id = ? AND delivery = 'queued'").all(sessionId)` | `SELECT * FROM inbox_asks WHERE delivery = 'queued' AND ? IS NOT NULL").all(sessionId)` | S |
| w-ask service: a closed session keeps its answers queued | `core/inbox/ask/SqliteAskService.ts` | `        this.options.delivery.cancel(askId);\n        this.setDelivery(askId, 'failed');` | `        this.options.delivery.cancel(askId);` | S |
| w-ask service: a late delivery report overwrites read | `core/inbox/ask/SqliteAskService.ts` | `if (this.row(askId)?.delivery === 'queued') this.setDelivery(askId, delivery);` | `this.setDelivery(askId, delivery);` | S |
| w-ask service: option labels are stored uncleaned | `core/inbox/ask/SqliteAskService.ts` | `label: cleanLine(option.label) \|\| option.id` | `label: option.label` | S |
| w-ask service: a read answer keeps its queued notice | `core/inbox/ask/SqliteAskService.ts` | `    if (row.answered_at !== null) {\n      this.options.delivery.cancel(askId);\n` | `    if (row.answered_at !== null) {\n` | S |
| w-ask service: an ending session closes the calls of every session | `core/inbox/ask/SqliteAskService.ts` | `if (this.row(askId)?.session_id === sessionId) waiter.settle` | `if (askId !== '') waiter.settle` | S |
| w-ask planner: a busy session gets the notice typed | `core/inbox/delivery/SessionNoticePlanner.ts` | `if (state?.status !== 'idle') return;` | `if (state === undefined) return;` | P |
| w-ask planner: several lines per idle | `core/inbox/delivery/SessionNoticePlanner.ts` | `    if (this.sent.has(sessionId)) return;\n` | (removed) | P |
| w-ask planner: an idle after a line sends nothing more | `core/inbox/delivery/SessionNoticePlanner.ts` | `    this.sent.delete(sessionId);\n` | (removed) | P |
| w-ask planner: a stream-json session gets the line typed | `core/inbox/delivery/SessionNoticePlanner.ts` | `if (state.launchPath === 'pty') this.sessions.typeLine` | `if (state.launchPath !== undefined) this.sessions.typeLine` | P |
| w-ask planner: a prompt takes the notices of every session | `core/inbox/delivery/SessionNoticePlanner.ts` | `filter((notice) => notice.sessionId === sessionId)` | `filter((notice) => notice.sessionId !== '')` | P |
| w-ask planner: a failed line is not reported | `core/inbox/delivery/SessionNoticePlanner.ts` | `      notice.onDelivered('failed');\n` | (removed) | P |
| w-ask planner: the typed line is the context line | `core/inbox/delivery/SessionNoticePlanner.ts` | `this.sessions.typeLine(sessionId, notice.noticeLine)` | `this.sessions.typeLine(sessionId, notice.contextLine)` | P |
| w-ask commands: the signal is not passed | `core/inbox/askCommands.ts` | `ctx.signal ?? NO_CANCEL` | `NO_CANCEL` | C |
| w-ask commands: the link is not checked against the folder | `core/inbox/askCommands.ts` | `if (input.link?.nodeId !== undefined) await deps.linkInScope(caller, input.link.nodeId);` | (removed) | C |
| w-ask commands: the tool use id is not copied | `core/inbox/askCommands.ts` | `ctx.toolUseId === undefined ? input : { ...input, toolUseId: ctx.toolUseId }` | `input` | C |
| w-ask commands: the user calls the agent tools | `core/inbox/askCommands.ts` | `if (caller.kind !== 'mcp') throw new CommandError('invalid_input'` | `if (caller.kind === undefined) throw new CommandError('invalid_input'` | C |
| w-ask commands: a second answer is reported as refused | `core/inbox/askCommands.ts` | `error.code === 'invalid_state' ? 'failed' : error.code` | `error.code === 'invalid_state' ? 'refused' : error.code` | C |
| w-ask module: an idle session gets no pending answers | `main/modules/ask.ts` | `event.session.status === 'idle'` | `event.session.status === 'busy'` | M |
| w-ask module: a closed session keeps its answers queued | `main/modules/ask.ts` | `ask.sessionClosed(event.sessionId);` | `ask.sessionEnded(event.sessionId);` | M |
| w-ask module: a link outside the folder is accepted | `main/modules/ask.ts` | `if (at.id === caller.folderId) return;` | `return;` | M |
| w-ask card: an option sends its label | `renderer/panes/inbox/AskCardActions.tsx` | `...(choice === undefined ? {} : { choice })` | `...(choice === undefined ? {} : { choice: payload.options.find((option) => option.id === choice)?.label })` | R |
| w-ask card: labels show hidden characters raw | `renderer/panes/inbox/AskCardActions.tsx` | `{plainText(option.label)}` | `{option.label}` | R |
| w-ask card: events of other questions change the card | `renderer/panes/inbox/AskCardActions.tsx` | `event.type === 'inbox.ask_changed' && event.askId === itemId` | `event.type === 'inbox.ask_changed'` | R |
| w-ask card: a bad option id is offered | `renderer/panes/inbox/AskCardActions.tsx` | `typeof id === 'string' && OPTION_ID.test(id)` | `typeof id === 'string'` | R |
| w-ask service: an answer delivered in the call or read is announced again | `core/inbox/ask/SqliteAskService.ts` | `AND answered_at IS NOT NULL AND delivery IN ('none', 'queued')` | `AND answered_at IS NOT NULL` | S |

Some entries of the first run survived. Most named code that did nothing, and that code is now removed:

- the call state `returned` in the write of an in-call answer: the settle of the call sets it right after;
- `call_state <> 'waiting'` in the query of pending answers: an answer of an open call is `in_call`, which the delivery filter leaves out (a new entry covers that filter);
- the caller check in the handler of `inbox_answer`: the registry refuses MCP callers of an `mcp: false` command, and there are no other caller kinds;
- the `abortCalls` calls at exit and close: the session module's `revoke` aborts the calls first.

The idle trigger of the module survived as well; it now has a module test: an answer given while the session was exited is typed after the resume.

## Commands for the coordinator

- e2e: `cd app && pnpm build && AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inboxAsk.spec.ts`
- Real Claude (after the integration of the hook endpoint and the module wiring): `cd app && pnpm build && node scripts/e2e-real-claude-ask.mjs`; single cases by name, for example `node scripts/e2e-real-claude-ask.mjs pty-later` or `node scripts/e2e-real-claude-ask.mjs stream-later`.
- Mutation entries: add the table above to `scripts/mutation-checks.mjs` with the prefix `w-ask `, then `node scripts/mutation-checks.mjs 'w-ask '`.
- Visual phase: none of this row; the ask card shows in the inbox phase when a fixture posts an `mcp:inbox_ask` item.

## Open questions

1. `main/modules/m6Modules.test.ts` ("answers not_built from every command whose builder has not filled the handler") lists `inbox_ask`, which now waits for an answer and so times out there. The integration removes the ask commands from that list.
2. Closed in fix round 1: `ItemCard` renders `AskCardActions` for done items too, and the delivery is in the item payload (see Fix round 1 for what remains).
3. Asks do not count towards the `inbox_post` rate (section 4.4): the counter is local to `registerInboxCommands` in `inboxCommands.ts`. A shared counter passed to both registrations would close this.
4. `main/modules.ts` passes no tree to the ask module, so the link check goes through `ui_list_tree`. The module takes an optional `tree` since fix round 1 and then uses `requireInScope`; the integration passes `tree`, removes `mcp` from the call, and can then make `tree` required, drop `mcp` from the deps type and delete the `ui_list_tree` path of `linkCheck`.
5. A notice is typed into an idle PTY. If the user is typing a prompt in that terminal at that moment, the notice line joins the user's text. The planner cannot see a half-typed prompt; a check of the terminal's input line before typing would need the session service.
6. Access notices of a closed session belong to w-access; the planner keeps them until their owner cancels them.

## Cleanup

Not done: the permission system denied the removal of `/tmp/agide-m6-workers/w-ask/` (the copy of the tree, the mutation runner, its entries and the logs); the coordinator removes it. The container runs removed their own folders.

## Fix round 1

Start: 2026-12-04T00:19:51Z
End: 2026-12-04T01:03:57Z

The findings of the independent review of w-ask, each with a test written first and seen failing (or, for a missing test, a mutation that the new test kills).

| Finding | Change | Test |
|---|---|---|
| The delivery of a sent answer never shows in the real UI: an answered item is done, and `ItemCard` rendered `AskCardActions` only for open items; a reopened answered question offered the controls again | The ask service copies the delivery into the item's payload (`payload.delivery`) with every change of the row's delivery, and for an answer before the item resolves, so the list that the resolve refreshes already has it. `ItemCard` renders `AskCardActions` for every item, in front of the open and done actions. The card starts from the stored delivery, follows `inbox.ask_changed`, takes a later delivery from a refreshed item, and never lets an earlier step replace a later one. A question with an answer shows the hint and no controls, open or done. No command was added | `AskCardActions.test.ts`: an `ItemCard` of a done answered question shows "Waiting for the session to read it", then "Read by the agent" on the event, and an item read earlier does not take it back; a reopened answered question offers no controls; a refreshed item moves the hint. `SqliteAskService.test.ts`: the item carries the delivery at resolve, after the notice, after the read and for an answer in the call. `e2e/inboxAsk.spec.ts` (not run): the done card of the `wait: false` question, the read, and the reopened card |
| An open question of a closed session stays answerable and its answer stays `queued` | `sessionClosed` resolves the session's open ask items `superseded` (the existing subscriber treats this as a withdrawal), and an answer to one of its questions that the user reopens is `failed` at once (in the same run in this round; after a restart too since fix round 2) | `SqliteAskService.test.ts`: withdrawn at close, a second answer refused, a reopened question's answer `failed`, nothing left on the planner |
| No test protects the `flush` in `deliverPending` | none | `SqliteAskService.test.ts`: an idle session gets the first notice typed, a later answer given while busy is typed at the next idle |
| No test checks that the notice contributor answers `UserPromptSubmit` only | none | `askModule.test.ts`: a `PermissionRequest` while an answer is queued gets no context and the answer stays `queued` |
| A typed line that starts no turn holds every later notice of the session | The planner frees the session `LINE_TURN_LIMIT_MS` after a line when no idle came in between; the timer of a line is cleared at the next idle, so an earlier line's limit never frees the session after a later line | `SessionNoticePlanner.test.ts`: the next notice goes at the limit; a busy session gets nothing at the limit and the next notice at its idle; a line is timed from when it was sent |
| Asks do not count towards the `inbox_post` rate | not changed: the counter is local to `registerInboxCommands` in `inboxCommands.ts`, a file of another row | open question 3 |
| The link check reads the whole tree through `ui_list_tree`; the unused `mcp` dep | `linkCheck(commands, tree?)`: `requireInScope` on `tree` when the module gets it in its deps, else the command path with the same rule. `tree` and `mcp` are optional in the deps type, so `main/modules.ts` compiles unchanged; the integration passes `tree` and drops `mcp` | `askModule.test.ts`: the same cases through the tree service and through the command |
| No real run of the stdin path of a stream-json session | `scripts/e2e-real-claude-ask.mjs` gains `stream-later`: a one-agent swarm asks with `wait: false`, runs `sleep 25`, the script answers during the sleep, and the case passes when the deliveries include `returned/stdin` and `returned/read` and the reply carries the option id | not run (needs `pnpm build`); syntax checked with `node --check`. See open question 7 |
| `m6Modules.test.ts` times out on `inbox_ask` in its `not_built` list | not changed: the test is a contract file | open question 1 |

### Files outside my row that I touched

- `renderer/panes/inbox/ItemCard.tsx`, the exception of the fix brief: `<AskCardActions item={item} />` moved from the open branch of the footer to the line in front of the `item.state === 'done'` choice. The w-access fixer edited other regions of the same file at the same time; their lines are unchanged by me.
- `SqliteAskService` writes `inbox_items.payload` (a `json_set` of the key `delivery`, and since fix round 2 of the key `sessionClosed`) on the shared database. The inbox service reads the payload from the table on every read, so no cache goes stale; the write emits no inbox event. The card follows the ask events, and since fix round 2 the inbox list reads the items again on them.

### Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | passes (an earlier run in this round failed in `main/modules/hooks.ts`, a file of w-hooks then in progress) |
| `vitest run` on `core/inbox/delivery`, `core/inbox/ask`, `core/inbox/InMemoryAskService.test.ts`, `core/inbox/askLines.test.ts`, `renderer/panes/inbox/AskCardActions.test.ts` (host) | all pass |
| `docker-suite.sh` on the files above and `main/modules/askModule.test.ts`, `m6ModuleGraph.test.ts`, `askDelivery.test.ts` | all pass |
| `docker-suite.sh` (whole suite, working tree) | failures: the known Linux failures of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), `appModules` (parity rows of the `hooks_settings` commands), `m6Modules` "answers not_built" (open question 1), and `core/notes/markdown.test.ts` "scanMarkdown time" (a timing check of committed code that ran slow under the load of the parallel runs); none in the files of this row |
| `pnpm check:colours` | no colour literal outside the allowlist |
| Mutation entries through `docker-mutate.sh` on a copy of the working tree | all KILLED (table below); "an older delivery takes the hint back" survived at first because the stale item in its test carried the same delivery, so the effect did not run; the test now gives the stale item an earlier delivery, and the entry is KILLED |

Not run, for the coordinator: `cd app && pnpm build && AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inboxAsk.spec.ts` and `cd app && pnpm build && node scripts/e2e-real-claude-ask.mjs` (or `... stream-later`). Coverage was not rerun.

### Mutation entries for the integration

New entries, and the entries of the table above whose from text changed in this round (those rows above are updated in place). Test sets as above; I = `src/renderer/panes/inbox/AskCardActions.test.ts` for a mutation of `ItemCard.tsx`.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| w-ask service: deliverPending does not flush | `core/inbox/ask/SqliteAskService.ts` | `    this.options.delivery.flush(sessionId);\n` | (removed) | S |
| w-ask service: a closed session keeps its open questions | `core/inbox/ask/SqliteAskService.ts` | `    this.options.inbox.resolveSessionItems(sessionId, ['input'], 'superseded', [ASK_ITEM_ORIGIN]);\n` | (removed) | S |
| w-ask service: an answer to a reopened question of a closed session is queued (changed in fix round 2) | `core/inbox/ask/SqliteAskService.ts` | `if (this.sessionWasClosed(askId)) {` | `if (false) {` | S |
| w-ask service: the item does not carry the delivery | `core/inbox/ask/SqliteAskService.ts` | `    this.mirror(askId, delivery);\n    this.emit(askId);` | `    this.emit(askId);` | S |
| w-ask service: the item gets the delivery after it resolves | `core/inbox/ask/SqliteAskService.ts` | `    this.mirror(askId, delivery);\n    this.options.inbox.resolve(askId, 'answered');` | `    this.options.inbox.resolve(askId, 'answered');\n    this.mirror(askId, delivery);` | S |
| w-ask service: an answer in the call is not recorded in_call with the answer (changed) | `core/inbox/ask/SqliteAskService.ts` | `waiter === undefined ? 'queued' : 'in_call'` | `waiter === undefined ? 'queued' : 'queued'` | S |
| w-ask service: a closed session keeps its answers queued (changed) | `core/inbox/ask/SqliteAskService.ts` | `        this.options.delivery.cancel(askId);\n        this.setDelivery(askId, 'failed');` | `        this.options.delivery.cancel(askId);` | S |
| w-ask planner: a line that starts no turn holds the session | `core/inbox/delivery/SessionNoticePlanner.ts` | `setTimeout(() => this.flush(sessionId), LINE_TURN_LIMIT_MS)` | `setTimeout(() => undefined, LINE_TURN_LIMIT_MS)` | P |
| w-ask planner: the limit of an earlier line frees the session | `core/inbox/delivery/SessionNoticePlanner.ts` | `    clearTimeout(this.sent.get(sessionId));\n` | (removed) | P |
| w-ask planner: an idle after a line sends nothing more (rerun) | `core/inbox/delivery/SessionNoticePlanner.ts` | `    this.sent.delete(sessionId);\n` | (removed) | P |
| w-ask module: the notice contributor answers PermissionRequest | `main/modules/ask.ts` | `events: ['UserPromptSubmit'],` | `events: ['UserPromptSubmit', 'PermissionRequest'],` | M |
| w-ask module: the tree check accepts every node | `main/modules/ask.ts` | `(caller, nodeId) => requireInScope(tree, caller, nodeId)` | `() => undefined` | M |
| w-ask module: a link outside the folder is accepted (rerun) | `main/modules/ask.ts` | `if (at.id === caller.folderId) return;` | `return;` | M |
| w-ask card: a done question shows no delivery | `renderer/panes/inbox/ItemCard.tsx` | `        <AskCardActions item={item} />\n        {item.state === 'done' ? (` | `        {item.state === 'done' ? (` | I |
| w-ask card: the stored delivery is not read | `renderer/panes/inbox/AskCardActions.tsx` | `...(isSent(delivery) ? { delivery } : {})` | `...{}` | R |
| w-ask card: a refreshed item does not move the hint | `renderer/panes/inbox/AskCardActions.tsx` | `  useEffect(() => move(payload.delivery ?? 'none'), [payload.delivery]);\n` | (removed) | R |
| w-ask card: an older delivery takes the hint back | `renderer/panes/inbox/AskCardActions.tsx` | `STEP[next] > STEP[current]` | `true` | R |
| w-ask card: events of other questions change the card (changed) | `renderer/panes/inbox/AskCardActions.tsx` | `event.type === 'inbox.ask_changed' && event.askId === itemId` | `event.type === 'inbox.ask_changed'` | R |

### Open questions of this round

1. Unchanged: `main/modules/m6Modules.test.ts` lists `inbox_ask`, `inbox_ask_result` and `inbox_answer` as `not_built`; the integration removes them.
2. Unchanged: asks do not count towards the `inbox_post` rate (section 4.4, the security row "An ask floods the inbox" of section 7). One per-session post-rate counter shared by `registerInboxCommands` (`inboxCommands.ts`, another row) and `createAskHandlers`, with a unit test of an ask refused at the rate limit, closes it.
3. For the integration: `main/modules.ts` passes `tree` to the ask module and drops `mcp`; then `tree` can become required and the `ui_list_tree` path of `linkCheck` can go. Record 0043 (amendment table, row of `inbox_ask`) still says the ask module wires `AppMcpServer.abortCalls`; the session module's revoke does it, as the differences table above says.
4. Closed in fix round 2: the inbox list reads the items again on `inbox.ask_changed` too.
5. `PtySessionService.sendText` types asynchronously, so a typed write that fails later is reported `notice`, not `failed`. Reporting it needs a port change in `delivery/types.ts` (a contract file) and in the session service.
6. Closed in fix round 2: the close is a mark in the items' payload, which outlives a restart. The planner still keeps notices of sessions the port does not know (access notices of closed sessions, open question 6 of the build).
7. A swarm agent ends at a successful result that leaves it no queued message (`PersistentSwarmManager.onResult` checks `runtime.isBusy`). The stdin notice is written when the session's status turns idle at that same result; whether it is queued on the runtime before the manager checks `isBusy` depends on the order of the two listeners of the runtime's result event. `stream-later` shows which happens: if the deliveries end in `failed` or stay `queued`, stream-json sessions never take a notice after their call returned, and section 4.4's stream-json column needs a decision (keep the agent while a notice is queued, or answer stream-json asks only in the call).
8. The review found that after revoke `HttpAppMcpServer` (c-m6) never answers the held request of an aborted call; the client waits until its own limit. Not in this row.

## Fix round 2

Start: 2026-12-04T01:25:31Z
End: 2026-12-04T01:38:02Z

The findings of the second review, each with a test written first and seen failing on the code of fix round 1.

| Finding | Change | Test |
|---|---|---|
| The card starts from the delivery copy of the list read it was mounted from; `mirror` emits no inbox event and `useInbox` refreshed on `inbox.item_changed` only, so a card opened again after a read showed "Waiting for the session to read it" | `useInbox` reads the list again on `inbox.ask_changed` as well (the ask service writes the copy before it emits the event). No command was added and no schema changed | `AskCardActions.test.ts`: a pane on the real `useInbox` shows the card of a typed notice, closes it, gets the read as an ask event only, opens the card again and shows "Read by the agent" |
| A `failed` answer of a closed session said that the agent can still read it | The ask service marks the items of a closed session with `sessionClosed: true` in the payload. The card shows "The session was closed; no agent will read this answer" for an item with the mark whose answer did not reach the agent (`queued`, `notice`, `stdin`, `failed`); `context`, `in_call` and `read` keep their texts. `failed` without the mark keeps its text, which holds for a live session whose write was refused. At the close, the session's answers that are `notice`, `stdin` or `failed` send an ask event, so the card (and the list) learns of the mark | `AskCardActions.test.ts`: the closed text for `failed` and `notice` with the mark, the old text without it, every delivery's text with the mark, and the mark read only when it is `true`. `SqliteAskService.test.ts`: at close, the typed notice keeps `notice` and gets the mark, the queued answer becomes `failed` with the mark, another session's item has no mark, and the card of each unread answer of the session gets an event |
| `closedSessions` lived in memory, so after a restart the answer to a reopened question of a closed session stayed `queued` | The in-memory set is gone; `announce` reads the mark from the item, which is in the database. I did not add a session lookup port: in the module tests and the contract suite, questions come from sessions that the session service does not know (`s7`, `s8`), and with such a port their answers would be `failed`; the mark records only a close that the app saw | `SqliteAskService.test.ts`: a question of a session closed before a restart is reopened and answered in the new run; the answer is `failed`, nothing waits on the planner, and the item carries `delivery: 'failed'` and the mark |
| Counts in prose; the script header claimed that two Claude processes run at once | The note says "the same cases"; the header of `scripts/e2e-real-claude-ask.mjs` says that one Claude process runs at a time, because the PTY session closes before a swarm starts and each swarm ends before the next one starts (both checked in the script) | `node --check scripts/e2e-real-claude-ask.mjs` |
| Missing test: a typed notice whose PTY write fails asynchronously is reported failed | not changed: it needs a port change in `core/inbox/delivery/types.ts`, a contract file | open question 1 of this round |

### Files outside my row that I touched

- `renderer/panes/inbox/useInbox.ts`, the exception of this brief: the condition of the refresh in `useInbox` names `inbox.ask_changed` next to `inbox.item_changed`, with a comment line. The rest of the file is w-inbox-ui's work; I changed no other line.
- `SqliteAskService` writes the key `sessionClosed` into `inbox_items.payload` of the session's ask items (one `UPDATE ... json_set`), next to the key `delivery` of fix round 1.

### Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | passes |
| `vitest run` on `core/inbox/ask`, `core/inbox/delivery`, `core/inbox/InMemoryAskService.test.ts`, `core/inbox/askLines.test.ts`, `renderer/panes/inbox/AskCardActions.test.ts`, `renderer/panes/inbox/useInbox.test.ts` (host) | all pass |
| `docker-suite.sh` on the files above and `main/modules/askModule.test.ts`, `m6ModuleGraph.test.ts`, `askDelivery.test.ts` (working tree) | all pass |
| `docker-suite.sh` (whole suite, working tree) | failures: the known Linux failures of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), `appModules` (parity rows of the `hooks_settings` commands) and `m6Modules` "answers not_built" (open question 1 of the build); none in the files of this row |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| Mutation entries through `docker-mutate.sh` on a copy of the working tree | all KILLED (table below), each by a failing test and not by an install or compile error |

Not run, for the coordinator: `cd app && pnpm build && AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inboxAsk.spec.ts` and `cd app && pnpm build && node scripts/e2e-real-claude-ask.mjs` (or `... stream-later`). The e2e spec is unchanged in this round. Coverage was not rerun.

### Mutation entries for the integration

New entries, and the entries of the tables above whose from text changed in this round (those rows above are updated in place). Test sets as above; for the mutation of `useInbox.ts` the test set is R.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| w-ask service: a closed session's items get no mark | `core/inbox/ask/SqliteAskService.ts` | `WHERE id IN (SELECT item_id FROM inbox_asks WHERE session_id = ?)` | `WHERE 0 AND ? IS NOT NULL` | S |
| w-ask service: the items of every session get the mark | `core/inbox/ask/SqliteAskService.ts` | `WHERE session_id = ?)")` | `WHERE ? IS NOT NULL)")` | S |
| w-ask service: an answer to a reopened question of a closed session is queued (changed) | `core/inbox/ask/SqliteAskService.ts` | `if (this.sessionWasClosed(askId)) {` | `if (false) {` | S |
| w-ask service: a typed notice of a closed session does not tell its card | `core/inbox/ask/SqliteAskService.ts` | `      } else {\n        this.emit(askId);\n      }` | `      }` | S |
| w-ask service: the close tells only the cards of queued answers | `core/inbox/ask/SqliteAskService.ts` | `delivery NOT IN ${REACHED}` | `delivery IN ('none', 'queued')` | S |
| w-ask service: a closed session keeps its answers queued (changed) | `core/inbox/ask/SqliteAskService.ts` | `        this.options.delivery.cancel(askId);\n        this.setDelivery(askId, 'failed');` | `        this.options.delivery.cancel(askId);` | S |
| w-ask service: a closed session keeps its open questions (rerun) | `core/inbox/ask/SqliteAskService.ts` | `    this.options.inbox.resolveSessionItems(sessionId, ['input'], 'superseded', [ASK_ITEM_ORIGIN]);\n` | (removed) | S |
| w-ask card: a closed session's answer says the agent can still read it | `renderer/panes/inbox/AskCardActions.tsx` | `if (sessionClosed && !REACHED.has(delivery)) return` | `if (false) return` | R |
| w-ask card: a closed session takes back a read answer | `renderer/panes/inbox/AskCardActions.tsx` | `!REACHED.has(delivery)` | `true` | R |
| w-ask card: the mark of a closed session is not read | `renderer/panes/inbox/AskCardActions.tsx` | `...(sessionClosed === true ? { sessionClosed } : {})` | `...{}` | R |
| w-ask card: a mark that is not true counts | `renderer/panes/inbox/AskCardActions.tsx` | `sessionClosed === true ?` | `sessionClosed ?` | R |
| w-ask card: the hint ignores the mark | `renderer/panes/inbox/AskCardActions.tsx` | `{deliveryText(delivery, payload.sessionClosed)}` | `{deliveryText(delivery)}` | R |
| w-ask list: an ask event does not refresh the inbox list | `renderer/panes/inbox/useInbox.ts` | `event.type === 'inbox.item_changed' \|\| event.type === 'inbox.ask_changed'` | `event.type === 'inbox.item_changed'` | R |

### Open questions of this round

1. Unchanged: `PtySessionService.sendText` types asynchronously, so a typed write that fails later is reported `notice`, not `failed`. Reporting it needs a port change in `core/inbox/delivery/types.ts` (a contract file; for example `typeLine` returning a promise that the planner awaits before it reports) and in the session service.
2. Unchanged from fix round 1: `m6Modules.test.ts` lists the ask commands as `not_built`; asks do not count towards the `inbox_post` rate; `main/modules.ts` passes no `tree` to the ask module; record 0043 still says the ask module wires `AppMcpServer.abortCalls`; `stream-later` (open question 7 of fix round 1) is not run.
3. The list of every inbox pane reads its items again on each ask event (the 30 ms debounce of `useInbox` groups a burst). Ask events come with each change of a call or a delivery, so the extra reads are few; an `inbox_ask_get` command would let the card read its own record without that, at the price of a parity change.
4. Not checked: whether the agent sessions of a swarm emit `session.closed` when the swarm ends. If they do, their open `wait: false` questions are withdrawn and their unread answers show the closed text.

### Cleanup

Not done: the permission system denied the removal of `/tmp/agide-m6-fix2/w-ask-fix/` (the mutation runner, its logs and the suite logs); the coordinator removes it. The container runs removed their own folders.
