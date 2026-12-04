# Tasks pane, task and reminder store and commands (w-tasks-ui)

Start: 2026-12-03T22:24:32Z
End: 2026-12-03T22:56:32Z

## Work

The worker step w-tasks-ui of record 0043 (the w-tasks-ui row of section 5).

- Store (`core/inbox/SqliteTaskStore.ts`): the `not_built` stubs of `deleteTask`, `moveTask` and `updateReminder` are real.
  - `deleteTask(id)` removes the task; its due reminder goes with it through the cascade.
  - `moveTask(id, { folderId?, beforeTaskId? })`: the target folder is the task's own when `folderId` is absent. A `beforeTaskId` equal to the task is `invalid`, and one outside the target folder is `invalid`. In one transaction it sets `folder_id` and `updated_at`, moves the task's due reminder to the same folder, writes dense positions for the target folder and renumbers the source folder when the folder changed.
  - `updateReminder(id, patch)`: refuses the due reminder of a task and every kind except `reminder`. The new timing goes through the same validation as creation. `next_due_at` is recomputed only when `dtstart`, `tzid` or `rrule` change. A rule with no occurrence left is refused for an enabled reminder and stored as no next time for a disabled one.
  - `setScheduleEnabled` has no task check of its own; the command `reminder_set_enabled` refuses the due reminder of a task before it calls the store (see Fix round 1).
- Commands (`core/inbox/taskCommands.ts`): real handlers for `task_delete`, `task_move`, `reminder_update` and `reminder_set_enabled`.
  - An agent may delete a task only when it is an agent task of its own session (`refused` otherwise); the user may delete any task. An agent may move only tasks in its folder scope, to a folder and before a task that are in scope too.
  - An agent's reminder commands check the schedule's folder against the scope. The agent schedule limit is unchanged.
  - `reminder_set_enabled` and `reminder_delete` refuse the due reminder of a task for every caller (`invalid_input`, with the text that points at the task's due time), like `reminder_update`, and refuse a schedule whose kind is not `reminder`.
  - `tasks.changed { folderId }` is emitted for every folder a change touches (the source and the target of a move) when the deps carry an event bus (`events`).
- Pane (`renderer/panes/tasks`): `TasksPane` with a header that holds the Open and Done filter (a segmented control) and a toolbar with the buttons New task and New reminder, the list of tasks, the create dialog, the due chip (overdue in the warning tone), done, reorder by buttons and by Alt+Up and Alt+Down, delete after a confirmation, a disclosure with the reminders, and the reminder dialog. The folder of the pane comes from its config or the bound tree node; there is no scope selector.
  - Reminder dialog: a preset (once, daily, weekdays, weekly or monthly) or a custom rule. The error of a custom rule shows as text under the field and Save does not send it; the failure text of the store shows when the dialog accepted a rule that the store refuses. The dialog shows the next two times of the rule in the reminder's zone. For a reminder that exists, a form that keeps start, zone and rule skips the check for a time from now on, as the store does, so a reminder with no time left can change its title, details or catch-up. The update then leaves start, zone and rule out of `reminder_update`, so a rule stored with the `RRULE:` prefix keeps its text.
  - Pure models carry the logic: `taskModel` (grouping, scope, move requests), `taskForm` (form to create and patch, with the due time sent only when it changed), `reminderModel` (preset to rule, validation, preview). `useTasks` loads through the commands and refreshes after each change and on `tasks.changed`.
  - Task text is data: every title, note and agent text is a React text node; `plainText.test.ts` scans the pane's source for markup injection.
  - `openTasksPane.ts` plans the layout patch that opens the pane (`agide/tasks`) for the tree menu; `TaskNoteLinks` is untouched.
- `e2e/tasksPane.spec.ts`: the specs are listed under Commands. `scripts/lib/visual/phaseTasks.mjs`: the tasks phase with states `15-*`.

What took long: the order of a move against its source and target folders (renumbering both and keeping the reminder's folder in step), and keeping a reminder edit from moving `next_due_at` when only the title changed.

## Differences from the record and the contracts

| Item | Record or contract | Built | Reason |
|---|---|---|---|
| `task_move` without a folder | not stated | the task stays in its folder | a move inside a folder is the reorder case |
| `tasks.changed` emission | the event is typed | emitted by the handlers when `events` is passed | `main/modules/inbox.ts` passes no bus yet; see Open questions |
| Pane refresh | refresh on `tasks.changed` | refresh after the pane's own commands and on `tasks.changed` | the pane works without the bus wiring |
| `taskStoreStubs.test.ts` | asserts `not_built` | asserts that the methods run | the stubs are gone |

## Files outside my row that I touched

`src/core/inbox/taskStoreStubs.test.ts` (rewritten, since it asserted the `not_built` answers that this row removes; the coordinator may delete it, the store and command tests cover the same ground). New test files next to my own sources: `core/inbox/SqliteTaskStore.test.ts`, `core/inbox/taskCommands.test.ts` and the tests and models under `renderer/panes/tasks`. `docs/parity.md` is unchanged (no command id or binding changed).

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | build run: one error, in a file of a sibling row: `renderer/panes/TreePane.tsx` (`PANE_ICONS`); no error in a file of this row |
| `vitest run` on `core/inbox/SqliteTaskStore.test.ts`, `core/inbox/taskCommands.test.ts`, `core/inbox/taskStoreStubs.test.ts` and `renderer/panes/tasks` (host, explicit files) | all pass |
| `docker-suite.sh` on the same files | all pass |
| `docker-suite.sh` on my tests plus the neighbours in `core/inbox` and `renderer/panes` | all pass |
| `docker-suite.sh` (whole suite) | the failing files are the known ones (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and the sibling files of Open questions 2 to 5; none is a file of this row |
| `pnpm check:colours` | no colour literal outside the allowlist |
| Mutation entries through `docker-mutate.sh` | every entry KILLED, none SURVIVED or SKIPPED |

## Mutation entries for the integration

Each entry runs `docker-mutate.sh <file> <from> <to> <tests>` and is KILLED. Core tests: `src/core/inbox/SqliteTaskStore.test.ts src/core/inbox/taskCommands.test.ts`. Renderer tests: `src/renderer/panes/tasks`. The table holds name, file, from and to; a from text shown cut at a line end is the first line of the code it names.

| Name | File | From | To | Tests | Result |
|---|---|---|---|---|---|
| `w-tasks-ui-task-delete-other-session` | `src/core/inbox/taskCommands.ts` | `task.owner.sessionId === caller.sessionId` | `true` | core | KILLED |
| `w-tasks-ui-task-delete-user-task` | `src/core/inbox/taskCommands.ts` | `if (caller.kind === 'mcp' && !(task.owner.kind === 'agent'` | `if (false && !(task.owner.kind === 'agent'` | core | KILLED |
| `w-tasks-ui-task-move-target-scope` | `src/core/inbox/taskCommands.ts` | `if (to !== undefined) scoped(caller, to);` | `if (to !== undefined) void to;` | core | KILLED |
| `w-tasks-ui-task-move-before-scope` | `src/core/inbox/taskCommands.ts` | `if (beforeTaskId !== undefined) taskInScope(caller, beforeTaskId);` | (empty) | core | KILLED |
| `w-tasks-ui-task-move-source-scope` | `src/core/inbox/taskCommands.ts` | `const task = taskInScope(caller, taskId);\n        if (to !== undefined) scoped(caller, to);` | `const task = tasks.getTask(taskId)!;\n        if (to !== undefined) scoped(caller, to);` | core | KILLED |
| `w-tasks-ui-agent-schedule-limit` | `src/core/inbox/taskCommands.ts` | `.length >= AGENT_SCHEDULE_LIMIT` | `.length > AGENT_SCHEDULE_LIMIT` | core | KILLED |
| `w-tasks-ui-reminder-scope` | `src/core/inbox/taskCommands.ts` | `scoped(caller, schedule.folderId);` | `void schedule;` | core | KILLED |
| `w-tasks-ui-tasks-changed-event` | `src/core/inbox/taskCommands.ts` | `events?.emit({ type: 'tasks.changed', folderId: folder })` | `void folder` | core | KILLED |
| `w-tasks-ui-move-default-folder` | `src/core/inbox/SqliteTaskStore.ts` | `to.folderId === undefined ? task.folderId : to.folderId` | `to.folderId === undefined ? null : to.folderId` | core | KILLED |
| `w-tasks-ui-move-position` | `src/core/inbox/SqliteTaskStore.ts` | `order.splice(before ? order.indexOf(before.id) : order.length, 0, id);` | `order.splice(order.length, 0, id);` | core | KILLED |
| `w-tasks-ui-move-renumber-source` | `src/core/inbox/SqliteTaskStore.ts` | `if (target !== task.folderId) this.writePositions(` | `if (false) this.writePositions(` | core | KILLED |
| `w-tasks-ui-move-reminder-folder` | `src/core/inbox/SqliteTaskStore.ts` | `'UPDATE schedules SET folder_id = ? WHERE task_id = ?'` | `'UPDATE schedules SET folder_id = ? WHERE task_id = ? AND 0'` | core | KILLED |
| `w-tasks-ui-move-place-in-other-folder` | `src/core/inbox/SqliteTaskStore.ts` | `if (before && before.folderId !== target) throw new TaskError(` | `if (false) throw new TaskError(` | core | KILLED |
| `w-tasks-ui-move-before-itself` | `src/core/inbox/SqliteTaskStore.ts` | `if (to.beforeTaskId === id) throw new TaskError(` | `if (false) throw new TaskError(` | core | KILLED |
| `w-tasks-ui-reminder-update-recompute` | `src/core/inbox/SqliteTaskStore.ts` | `if (dtstart !== schedule.dtstart \|\| tzid !== schedule.tzid \|\| rrule !== schedule.rrule) {` | `if (false) {` | core | KILLED |
| `w-tasks-ui-reminder-update-always-recompute` | `src/core/inbox/SqliteTaskStore.ts` | the same condition | `if (true) {` | core | KILLED |
| `w-tasks-ui-reminder-update-task-reminder` | `src/core/inbox/SqliteTaskStore.ts` | `if (schedule.taskId !== undefined) throw new TaskError(` | `if (false) throw new TaskError(` | core | KILLED |
| `w-tasks-ui-reminder-update-disabled-past` | `src/core/inbox/SqliteTaskStore.ts` | `if (found === undefined && schedule.enabled) throw` | `if (found === undefined) throw` | core | KILLED |
| `w-tasks-ui-reminder-update-validation` | `src/core/inbox/SqliteTaskStore.ts` | `const rule = this.timing(dtstart, tzid, rrule);` | `const rule = undefined as RuleSpec \| undefined;` | core | KILLED |
| `w-tasks-ui-row-alt-for-move` | `src/renderer/panes/tasks/TaskRow.tsx` | `if (event.altKey && (event.key === 'ArrowUp' \|\| event.key === 'ArrowDown'))` | `if ((event.key === 'ArrowUp' \|\| event.key === 'ArrowDown'))` | renderer | KILLED |
| `w-tasks-ui-row-key-target` | `src/renderer/panes/tasks/TaskRow.tsx` | `if (event.target !== event.currentTarget) return;` | `if (false) return;` | renderer | KILLED |
| `w-tasks-ui-patch-sends-unchanged-due` | `src/renderer/panes/tasks/taskForm.ts` | `if (form.due !== before.due)` | `if (true)` | renderer | KILLED |
| `w-tasks-ui-move-request-up` | `src/renderer/panes/tasks/taskModel.ts` | `if (direction === -1) return { folderId: task.folderId, beforeTaskId: neighbour.id };` | `if (direction === 1) return { folderId: task.folderId, beforeTaskId: neighbour.id };` | renderer | KILLED |
| `w-tasks-ui-move-request-folder` | `src/renderer/panes/tasks/taskModel.ts` | `candidate.folderId === task.folderId;` | `true;` | renderer | KILLED |
| `w-tasks-ui-scope-waits-for-tree` | `src/renderer/panes/tasks/taskModel.ts` | `if (!treeLoaded) return { ready: false, folderId: undefined };` | `if (false) return { ready: false, folderId: undefined };` | renderer | KILLED |
| `w-tasks-ui-own-reminders-only` | `src/renderer/panes/tasks/useTasks.ts` | `reminder.taskId === undefined && reminder.kind === 'reminder'` | `true` | renderer | KILLED |
| `w-tasks-ui-delete-asks-first` | `src/renderer/panes/tasks/TasksPane.tsx` | `onDelete={() => setDialog({ kind: 'confirm', target: { kind: 'task', task } })}` | `onDelete={() => void act('task_delete', { taskId: task.id })}` | renderer | KILLED |
| `w-tasks-ui-rule-error-sent` | `src/renderer/panes/tasks/reminderModel.ts` | `return { ok: false, field: 'rule', message: error instanceof Error ? error.message : String(error) };` | `rule = undefined;` | renderer | KILLED |

## Coverage lines for the integration

No new exclusion. Lines measured in the container over my own tests: `SqliteTaskStore.ts` 93.1, `taskCommands.ts` 91.46, the folder `renderer/panes/tasks` 94.78 (`taskModel.ts` 100, `taskForm.ts` 100, `reminderModel.ts` 98.36, `useTasks.ts` 94.87, `TasksPane.tsx` 93.15, `TaskRow.tsx` 90.9, `TaskDialog.tsx` 85.18, `ReminderList.tsx` 83.33, `openTasksPane.ts` 100). The renderer threshold of `vitest.config.ts` names its own list of files and does not include these; the macOS CI judges the whole.

## Commands for the coordinator

- e2e (after `pnpm build`): `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/tasksPane.spec.ts`. The specs: create, due chip and done; overdue; reorder; edit keeps the reminder; delete asks first; reminder preset and custom rule error; reminder edit, disable, enable and delete; agent text as text with agent-only delete; live update from an agent's create (needs the bus wiring of Open question 1).
- Visual (after `pnpm build`): `pnpm visual-check --hidden --only tasks`. Shots `15-*` land under the run's output folder.
- Mutation entries: add the entries above to `scripts/mutation-checks.mjs` with the prefix `w-tasks-ui`, then `node scripts/mutation-checks.mjs 'w-tasks-ui'`.
- Delete `src/core/inbox/taskStoreStubs.test.ts` if the store and command tests are enough.

## Open questions (of the build; the fix round adds its own below)

1. `main/modules/inbox.ts` calls `registerTaskCommands(ctx.commands, { tasks, tree, onScheduleChanged })` without `events`. Add `events: ctx.events` so that `tasks.changed` reaches the renderer; until then only the last e2e spec depends on it, and the pane refreshes after its own changes.
2. `main/modules/m6Modules.test.ts` ("answers not_built from every command whose builder has not filled the handler") still lists `task_delete`, `task_move`, `reminder_update` and `reminder_set_enabled`; they are built now. In the container the test timed out first, on a command of a sibling row.
3. `main/modules/appModules.test.ts` fails because `docs/parity.md` lacks the `hooks_settings` rows of a sibling row; run `pnpm parity` at the integration.
4. `renderer/panes/TerminalPane.test.ts` fails in `AccessGrantsChip` (`grants` undefined) with the test's fake API, a sibling's component.
5. `core/notes/markdown.test.ts` ("scanMarkdown time") fails on timing while other runs shared the container; it is outside this row.
6. `typecheck` reports `PANE_ICONS` in `renderer/panes/TreePane.tsx`, a sibling file.

## Cleanup

The permission system refused the removal of `/tmp/agide-m6-workers/w-tasks-ui/`, so it stays for the coordinator or the user to remove (the mutation script and log, the suite logs and the coverage log; no process uses it). The container copies of the runs were removed by the scripts.

## Fix round 1

Start: 2026-12-04T00:19:50Z
End: 2026-12-04T00:38:00Z

Each finding that changed code got a test that failed first (or, for a missing test, a mutation that SURVIVED before), then the fix. The findings about `taskStoreStubs.test.ts`, the entry point and the note statements changed no behaviour and have no test.

| Finding | Change |
|---|---|
| `reminder_set_enabled` could switch off the due reminder of a task | The command refuses a schedule with a `taskId` (`invalid_input`, text points at the task's due time), through one helper `ownScheduleInScope` that also guards `reminder_delete`. Both tool descriptions say so. Test in `taskCommands.test.ts`: the user and an agent are refused for both commands, and the due reminder is still enabled and due after a task edit. The earlier build report said the reminder commands refused it; the code did not, and now it does. |
| The pane could not rename a past one-off reminder | `checkTiming` and `checkForm` take the stored timing of an existing reminder; a form that keeps start, zone and rule needs no occurrence from now on (the store's rule), and the preview line is left out when no time is left. The rule is still parsed. Tests in `reminderModel.test.ts` and `TasksPane.test.ts` (rename of a past one-off, and a changed past start is still refused). |
| No test for dropping a stale `task_list` answer | `TasksPane.test.ts` holds the answer for the first folder, switches the pane to another folder and releases the first answer last. |
| `updateReminder` refusal of a kind other than `reminder` untested | `SqliteTaskStore.test.ts` inserts an `agent_run` schedule directly and expects `invalid`. |
| `taskStoreStubs.test.ts` rewritten outside the row | Stays as rewritten: at HEAD it asserts `not_built`, which is no longer true, so restoring it would fail. See open question 1. |
| No entry point opens the tasks pane | Not in this row (the tree folder menu belongs to another row). See open question 2. |
| Note statements that did not match the code | Corrected above: `reminder_set_enabled` goes through its own handler to `setScheduleEnabled`; the due chip uses the warning tone; the preset list has no yearly; the counts are gone from prose. |
| TaskDialog submit guard mutation survived | An equivalent mutant (the pane checks the form again), no change. |

### Mutation entries for the integration (fix round 1)

Each entry is KILLED through `docker-mutate.sh`. Core tests: `src/core/inbox/SqliteTaskStore.test.ts src/core/inbox/taskCommands.test.ts`. Renderer tests: `src/renderer/panes/tasks`.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-tasks-ui-fix-set-enabled-task-reminder` | `src/core/inbox/taskCommands.ts` | `if (schedule.taskId !== undefined) throw new CommandError('invalid_input'` | `if (false) throw new CommandError('invalid_input'` | core |
| `w-tasks-ui-fix-set-enabled-handler` | `src/core/inbox/taskCommands.ts` | `ownScheduleInScope(caller, reminderId);\n        const updated = guarded(() => tasks.setScheduleEnabled` (a newline and eight spaces between the lines) | `scheduleInScope(caller, reminderId);\n        const updated = guarded(() => tasks.setScheduleEnabled` | core |
| `w-tasks-ui-fix-delete-task-reminder` | `src/core/inbox/taskCommands.ts` | `ownScheduleInScope(caller, reminderId);\n        guarded(() => tasks.deleteSchedule` (a newline and eight spaces between the lines) | `scheduleInScope(caller, reminderId);\n        guarded(() => tasks.deleteSchedule` | core |
| `w-tasks-ui-fix-reminder-update-kind` | `src/core/inbox/SqliteTaskStore.ts` | `if (schedule.kind !== 'reminder') throw new TaskError(` | `if (false) throw new TaskError(` | core |
| `w-tasks-ui-fix-stale-response` | `src/renderer/panes/tasks/useTasks.ts` | `if (mine !== latest.current) return;` | (empty) | renderer |
| `w-tasks-ui-fix-dialog-submit-stored` | `src/renderer/panes/tasks/ReminderDialog.tsx` | `checkForm(form, Date.now(), reminder)` | `checkForm(form, Date.now())` | renderer |
| `w-tasks-ui-fix-dialog-timing-stored` | `src/renderer/panes/tasks/ReminderDialog.tsx` | `checkTiming(form, Date.now(), reminder)` | `checkTiming(form, Date.now())` | renderer |
| `w-tasks-ui-fix-dialog-preview-empty` | `src/renderer/panes/tasks/ReminderDialog.tsx` | `timing.ok && timing.next.length > 0 && <Hint` | `timing.ok && <Hint` | renderer |

### Verification of the fix round

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | clean for this row after the changes; the last run reports one error in a sibling file: `core/inbox/delivery/SessionNoticePlanner.test.ts` (`LINE_TURN_LIMIT_MS` not exported yet) |
| `vitest run` on the store, command and stubs tests and `renderer/panes/tasks` (host, explicit files) | all pass |
| `docker-suite.sh src/core/inbox src/renderer/panes/tasks` | all pass |
| `docker-suite.sh` (whole suite) | failing files: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review` (the known ones), `main/modules/appModules` (parity rows of the hooks settings commands missing) and `main/modules/m6Modules` (its `not_built` list names commands that are built now); none is a file of this row |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| mutation entries above | all KILLED |

### Files outside my row that I touched

None. The commit already holds the contract files; `taskStoreStubs.test.ts` keeps the rewrite of the build.

### Open questions (fix round)

1. `src/core/inbox/taskStoreStubs.test.ts` belongs to c-m6 and the build rewrote it. At HEAD it asserts `not_built`, which no longer holds. The coordinator either keeps the rewrite or deletes the file at the integration (the store and command tests cover the same ground).
2. The app has no entry point for the tasks pane: `openTasksPane` and `planOpenTasksPane` have no caller in production code, and the pane opens only from a layout file or the development hash `#pane=agide/tasks` (used by the e2e spec). The integration should wire `openTasksPane` into the tree folder menu (`renderer/panes/tree/`, another row's files) or another entry point, and cover it in e2e.
3. The last spec of `e2e/tasksPane.spec.ts` (live update from an agent's `task_create`) depends on `main/modules/inbox.ts` passing `events: ctx.events` to `registerTaskCommands`; the w-inbox-ui fixer does that at the request of this note. The unit tests of this row pass an event bus of their own and do not depend on it. The coordinator runs `pnpm build` and then `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/tasksPane.spec.ts`, and `pnpm visual-check --hidden --only tasks`.
4. Open questions 2 and 3 of the build still hold (`m6Modules.test.ts` list, `appModules.test.ts` parity rows). Questions 4 to 6 of the build were failures of sibling files at that time and did not show in the fix-round runs.

### Cleanup

The temporary directory `/tmp/agide-m6-fix/w-tasks-ui-fix/` is removed at the end of the round; the earlier directory of the build under `/tmp/agide-m6-workers/` is for the coordinator.

## Fix round 2

Start: 2026-12-04T01:25:31Z
End: 2026-12-04T01:36:00Z (written about 30 seconds before the last `date -u` reading of the round; the measured end was not kept)

Each behaviour finding got a test that failed first, then the fix.

| Finding | Change |
|---|---|
| The dialog could not rename an ended reminder whose rule is stored with the `RRULE:` prefix | `checkTiming` compares the stored rule without the prefix, as `presetOfRule` and the parser read it. The new `reminderUpdateInput` leaves start, zone and rule out of the `reminder_update` input while they are the stored ones, so the store neither computes the next time again nor sees the dialog's rule text as another rule. The pane sends `reminder_update` through it. Tests: `reminderModel.test.ts` (prefix and which timing fields are sent) and `TasksPane.test.ts` (rename of an enabled ended rule stored with the prefix); the earlier pane tests that expected the full values now expect the timing left out. |
| `reminder_set_enabled` and `reminder_delete` accepted any schedule kind | `ownScheduleInScope` also refuses a schedule whose kind is not `reminder` (`invalid_input`), like `updateReminder`. Test in `taskCommands.test.ts` inserts an `agent_run` row and expects the refusal for set_enabled on and off and for delete, for the user and an agent. |
| Note: scope selector and tabs | The pane description (Work, Pane) names the header filter, the toolbar buttons and the reminders disclosure. |
| Note: every finding got a test | The sentence of fix round 1 names the findings that changed code. |
| Note: mutation entries described in prose | The handler entries of fix round 1 hold the exact from and to text with the newline and indentation. The `unchanged-*` entries of fix round 1 are gone: the code they mutate was replaced, and the entries below take their place. |

The missing test of the review for the rename of an enabled one-off that has fired takes the same path as the ended rule and the disabled one-off, and is covered by those tests. The integration i-m6-step2 added `main/reminderDialogStore.test.ts`, which runs the dialog's form through `reminder_update` on the real store for these cases.

### Mutation entries for the integration (fix round 2)

Each entry is KILLED through `docker-mutate.sh`. Core tests: `src/core/inbox/SqliteTaskStore.test.ts src/core/inbox/taskCommands.test.ts` (passed as separate arguments). Renderer tests: `src/renderer/panes/tasks`. File of the renderer entries: `src/renderer/panes/tasks/reminderModel.ts` unless named.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-tasks-ui-fix2-kind-check` | `src/core/inbox/taskCommands.ts` | `if (schedule.kind !== 'reminder') throw new CommandError(` | `if (false) throw new CommandError(` | core |
| `w-tasks-ui-fix2-prefix-compare` | `src/renderer/panes/tasks/reminderModel.ts` | `(stored.rrule === undefined ? null : bareRule(stored.rrule)) === rrule` | `(stored.rrule ?? null) === rrule` | renderer |
| `w-tasks-ui-fix2-input-omits-timing` | `src/renderer/panes/tasks/reminderModel.ts` | `return keepsTiming(stored, dtstart, tzid, rrule) ? {` | `return false ? {` | renderer |
| `w-tasks-ui-fix2-input-sends-changed` | `src/renderer/panes/tasks/reminderModel.ts` | `return keepsTiming(stored, dtstart, tzid, rrule) ? {` | `return true ? {` | renderer |
| `w-tasks-ui-fix2-pane-uses-input` | `src/renderer/panes/tasks/TasksPane.tsx` | `reminderUpdateInput(reminder.id, values, reminder)` | `{ reminderId: reminder.id, ...values }` | renderer |
| `w-tasks-ui-fix2-unchanged-always` | `src/renderer/panes/tasks/reminderModel.ts` | `\|\| keepsTiming(stored, form.start, form.tzid, rrule))` | `\|\| true)` | renderer |
| `w-tasks-ui-fix2-unchanged-never` | `src/renderer/panes/tasks/reminderModel.ts` | `\|\| keepsTiming(stored, form.start, form.tzid, rrule))` | `\|\| false)` | renderer |
| `w-tasks-ui-fix2-unchanged-start` | `src/renderer/panes/tasks/reminderModel.ts` | `stored.dtstart === start && ` | (empty) | renderer |
| `w-tasks-ui-fix2-unchanged-zone` | `src/renderer/panes/tasks/reminderModel.ts` | `stored.tzid === tzid && ` | (empty) | renderer |
| `w-tasks-ui-fix2-unchanged-rule` | `src/renderer/panes/tasks/reminderModel.ts` | ` && (stored.rrule === undefined ? null : bareRule(stored.rrule)) === rrule;` | `;` | renderer |

The `\|\|` in the table is the escaped pipe of Markdown; the text is two vertical bars.

### Verification of fix round 2

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | clean |
| `vitest run` on the store, command and stubs tests and `renderer/panes/tasks` (host, explicit files) | all pass |
| `docker-suite.sh src/core/inbox src/renderer/panes/tasks` | all pass |
| `docker-suite.sh` (whole suite) | failing files: the known ones (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), `main/modules/appModules` (parity rows), `main/modules/m6Modules` (`not_built` list), `core/notes/markdown` (timing, outside this row) and `renderer/panes/inbox/AskCardActions` (a sibling file in progress); none is a file of this row |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| mutation entries above | all KILLED |

### Files outside my row that I touched

None.

### Open questions (fix round 2)

1. The open questions of fix round 1 still hold: `taskStoreStubs.test.ts` (c-m6 file, decision of the coordinator), the missing entry point for the tasks pane, and the e2e spec that needs `events: ctx.events` in `main/modules/inbox.ts`.
2. A reminder dialog that stays open while an agent changes the same reminder sends only the fields the user changed, so title and details of the agent's change can be overwritten, but the timing of the agent now survives a rename. Not judged further.
