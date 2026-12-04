# Inbox views, folder scope, purge and notification click (w-inbox-ui)

Start: 2026-12-03T22:24:00Z
End: 2026-12-03T23:10:37Z

## Work

The worker step w-inbox-ui of record 0043 (sections 3, 4.6, 4.9 and 4.11 and the w-inbox-ui row of section 5), amended by 0046.

- Store: `purgeDone(olderThan)` on `InboxService`, `SqliteInboxService` and `InMemoryInboxService`. It deletes done items that finished before the cutoff and keeps open and snoozed items. The asks of a purged item go with it through the cascade; the asks of open items stay. `ItemQuery` gains `sources` and `text`. `text` is a case-insensitive substring of message and details (`core/inbox/views/matchText.ts`); the SQLite service applies it to the rows after the SQL filter and before the limit, so it folds case as the in-memory service does and `%` is plain text. The contract suite `inboxServiceContract.ts` covers the new fields and the purge for both stores.
- Views: `core/inbox/views/createViewHandlers.ts` fills `inbox_views_list`, `inbox_view_save`, `inbox_view_delete` and `inbox_open_item`. The built-in views are listed first, then the stored ones by position, name and id. A built-in id is refused for save and delete, a folder that is not a folder is refused, a save and a delete emit `inbox.views_changed`, and a view goes with its folder. `inbox_open_item` emits `ui.inbox_open_item`; an item with `focusLink` in its payload and a linked node that exists emits `ui.focus_node` in its place, and the inbox does not open. `core/inbox/views/viewQuery.ts` turns a view and the pane's folder into the `inbox_list` query (a built-in view follows the pane's folder, a saved view keeps its own) and `core/inbox/views/rowOrder.ts` orders and groups rows by project.
- `inbox_list` takes `minUrgency`, `sources`, `text` and `folderId`. An agent that names a folder is held to its own scope (`out_of_scope`, `not_found`); without `folderId` it lists its own folder as before.
- `InboxNotifier`: `onOpen` produces `onClick` on every notification, and the reminder of origin `hooks:terminal_dialog` skips the one-per-minute throttle and does not use up the minute of its session. Only that exact origin is exempt.
- Purge schedule: `core/inbox/retention.ts` (`startRetention`) purges once at start and every 24 hours with the `retentionDays` setting read at each run; a failing run is reported and the schedule goes on. `main/modules/inbox.ts` starts it, passes `onOpen` (a click runs `inbox_open_item` as the user) and ticks the scheduler on resume through `Desktop.onResume`, and `dispose` stops both. `main/desktop.ts` implemented `onResume` and the notification click at HEAD; the fix round keeps shown notifications referenced (see Fix round 1).
- Pane: `InboxPane.tsx` shows the views as tabs (`InboxViewBar.tsx`), the rows grouped by project (a heading only when there is more than one group), the card and the peek. A pane with `config.folderId` shows that folder only and names it. `config.viewId` picks the first view. A menu on the bar saves the shown filter as a view, edits a saved view and deletes it; the form (`ViewDialog`) has name, kinds, states, urgency, text and sort. `ProjectSummaryEditor.tsx` edits the project summary of the card; a save reaches the cards of every pane. Enter on a row selects it and moves focus into the actions of the card; keys typed in a field or with a modifier are not shortcuts.
- Opening an item (`ui.inbox_open_item`): `LayoutHost` brings the tab of the chosen inbox pane to the front (a pane that holds the item, else a pane without a folder scope; when neither exists, which includes a layout whose only inbox panes are scoped to other folders, a new pane on All is added) and the pane selects the item. When the shown view does not hold it, the pane tries All, then Done, and returns to the view it had when none holds it. In standalone mode (`#pane=agide/inbox`) the pane listens itself.
- Folder menu: "Open inbox for this folder" on a folder row (`renderer/panes/tree/inboxMenu.ts`) adds an inbox pane with `config {folderId, title}` next to the main surface, or brings the pane of that folder to the front. A failure shows as the notice of the tree pane. The tab title of a folder pane is derived from the tree at render time (see Fix rounds 2 and 3); the layout is not written when a folder is renamed.
- Text rules: item text, titles and summaries render as React text nodes only; `core/inbox/plainText.test.ts` still passes with the new files.
- `e2e/inbox.spec.ts`: added specs for saved views, the folder pane from the folder menu and the click on a notification.

## Differences from the record and the contracts

| Item | Record or contract | Built | Reason |
|---|---|---|---|
| Group order under the sort `project` and `time` | 0043 section 4.6 names the sorts | rows are always grouped by project; the sort orders the rows inside a group, and the groups follow their first row, except `project`, which orders them alphabetically; "No project" is last | 0021 shows rows grouped by project under every sort |
| Opening an item in a layout whose panes do not show it | "opens the item"; "else a new pane on 'All'" when no pane holds it | the pane tries All, then Done, and goes back to its own view when none holds the item; a layout in which no inbox pane holds the item and none is unscoped gets a new pane on All (fix rounds 1 and 2) | a folder pane cannot show an item of another folder, and section 4.6 asks for the new pane |
| `ItemQuery`, `InboxService` | contract file `core/inbox/types.ts` | `ITEM_SOURCES`, `sources`, `text` and `purgeDone` added | the row names the new query fields and `purgeDone`; the types are the only place they can be declared |
| `onResume` in `main/desktop.ts` | w-inbox-ui implements it | implemented at HEAD; the notifications are now kept referenced until clicked or closed | a collected notification can lose its click handler |
| `Desktop.onResume` | optional in `main/context.ts` until implemented | still optional | `main/context.ts` is not mine; see Open questions |
| Asks of purged items | not stated | `purgeDone` removes done items only, so the asks of a done item go with it through the cascade and the asks of open items stay | an ask has no use once its item is done |
| Test ids of the filter | not stated | `inbox-filter-open` stays on the view All and `inbox-filter-done` on Done | the existing specs and other rows use them |
| Card key | not stated | the card of the pane has the key `<item id>:<summary version>` | a saved project summary makes the card load its context again |

## Files outside my row that I touched

- `core/inbox/types.ts` (contract file): the query fields and `purgeDone`, as the row asks for them.
- `renderer/layout/LayoutHost.tsx`: the call of `useOpenInboxItem(dock, layout)` and the call of `useFolderInboxTitles(layout)`, whose result is the layout that the layout context hands to the pane tabs and pane bodies (the dock engine keeps the stored layout, see Fix round 3). The layout host owns the dock and the pane tabs, so the tab of a pane can only be brought to the front and titled there.
- `renderer/panes/TreePane.tsx`: one entry in the folder menu and the icon import. The row names "the folder menu entry in `renderer/panes/tree/`"; the menu itself is built in the pane file.
- New files beside the row: `core/inbox/views/{matchText,rowOrder,viewQuery}.ts` with tests, `core/inbox/retention.ts` with its test, `renderer/panes/inbox/InboxViews.css`, `renderer/panes/tree/inboxMenu.ts` with its test, `main/modules/inboxWiring.test.ts`.
- `main/desktop.ts` (the row owns it): see Fix round 1.
- `docs/parity.md` is unchanged: no command id, input or binding changed in the registry.

## Verification

| Step | Command | Result |
|---|---|---|
| 1 | `pnpm typecheck` (host) | passes. One earlier run failed in files of other rows with "Cannot find name 'node:path'" while other work was going on in the tree; the next run of the same command passed |
| 2 | `vitest run` (host) on `core/inbox/views`, `inboxCommands`, `InboxNotifier`, `retention`, `InMemoryInboxService`, `SqliteInboxService`, `plainText`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/inbox`, `renderer/panes/tree/inboxMenu.test.ts`, `renderer/layout` | all pass |
| 3a | `docker-suite.sh` on `src/core/inbox`, `src/main/modules/inboxWiring.test.ts`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/inbox`, `renderer/panes/tree`, `renderer/layout` | one failure, `plainText.test.ts` found `innerHTML` in my new `InboxViewBar.test.ts`; fixed (`replaceChildren`) and the file passes on the host; the run was repeated in the fix round on the same paths and passed |
| 3b | `docker-suite.sh` (whole suite) | only failures that are not mine: the known Linux failures of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`) and files of other rows in progress: `appModules` (`docs/parity.md` is out of date after another row's command; I did not run `pnpm parity`, which belongs to the coordinator), `m6Modules` ("answers not_built ..." times out at 30 s, alone as well; the list in that test still holds the view commands, which now answer, and the integration removes them from it) and `TerminalPane` (`AccessGrantsChip` of w-access reads `grants.length` of an answer the fake api does not give). No failure in a file of this row |
| 4 | `pnpm check:colours` | no colour literal outside the allowlist |
| 5 | the mutation checks of the table below through `docker-mutate.sh` | all KILLED; the first run of "purge keeps open items" survived (the finish time is null for an open item, so the clause was redundant at the SQL level); I added a test with an open row that carries a finish time, and the rerun is KILLED |

## Mutation entries for the integration

Each entry is `docker-mutate.sh <file> <from> <to> <tests>`; names carry the prefix `w-inbox-ui`. Test sets: SQ = `src/core/inbox/SqliteInboxService.test.ts`, IM = `src/core/inbox/InMemoryInboxService.test.ts`, NO = `src/core/inbox/InboxNotifier.test.ts`, VH = `src/core/inbox/views/createViewHandlers.test.ts`, CM = `src/core/inbox/inboxCommands.test.ts`, RT = `src/core/inbox/retention.test.ts`, WI = `src/main/modules/inboxWiring.test.ts`, RO = `src/core/inbox/views/rowOrder.test.ts`, VQ = `src/core/inbox/views/viewQuery.test.ts`, MN = `src/renderer/panes/tree/inboxMenu.test.ts`, PN = `src/renderer/panes/InboxPane.test.ts`, UI = `src/renderer/panes/inbox/useInbox.test.ts`.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-inbox-ui purge keeps open items` | `src/core/inbox/SqliteInboxService.ts` | `WHERE state = 'done' AND done_at < ?` | `WHERE done_at < ?` | SQ |
| `w-inbox-ui purge cutoff is exclusive` | `src/core/inbox/SqliteInboxService.ts` | `AND done_at < ?` | `AND done_at <= ?` | SQ |
| `w-inbox-ui memory purge keeps open items` | `src/core/inbox/InMemoryInboxService.ts` | `item.state === 'done' && (item.doneAt ?? '') < cutoff` | `(item.doneAt ?? '') < cutoff` | IM |
| `w-inbox-ui memory purge cutoff is exclusive` | `src/core/inbox/InMemoryInboxService.ts` | `(item.doneAt ?? '') < cutoff` | `(item.doneAt ?? '') <= cutoff` | IM |
| `w-inbox-ui sqlite text filter` | `src/core/inbox/SqliteInboxService.ts` | `const matches = items.filter((item) => matchesText(item, query.text));` | `const matches = items;` | SQ |
| `w-inbox-ui sqlite sources filter` | `src/core/inbox/SqliteInboxService.ts` | `inList('source', query.sources);` | (empty) | SQ |
| `w-inbox-ui text matches details` | `src/core/inbox/views/matchText.ts` | `(item.details ?? '').toLowerCase().includes(needle)` | `false` | IM, SQ |
| `w-inbox-ui reminder skips throttle` | `src/core/inbox/InboxNotifier.ts` | `if (item.origin !== TERMINAL_DIALOG_ORIGIN) {` | `if (true) {` | NO |
| `w-inbox-ui throttle exemption is exact` | `src/core/inbox/InboxNotifier.ts` | `if (item.origin !== TERMINAL_DIALOG_ORIGIN) {` | `if (!item.origin.startsWith('hooks:')) {` | NO |
| `w-inbox-ui notification click` | `src/core/inbox/InboxNotifier.ts` | `...(onOpen === undefined ? {} : { onClick: () => onOpen(item.id) }),` | (empty) | NO |
| `w-inbox-ui click opens its own item` | `src/core/inbox/InboxNotifier.ts` | `onClick: () => onOpen(item.id)` | `onClick: () => onOpen('other')` | NO |
| `w-inbox-ui open item focuses the link only on focusLink` | `src/core/inbox/views/createViewHandlers.ts` | `focusLink && item.linkNodeId !== undefined` | `item.linkNodeId !== undefined` | VH |
| `w-inbox-ui built-in view cannot be saved over` | `src/core/inbox/views/createViewHandlers.ts` | the line `if (BUILTIN_IDS.has(input.id)) throw ... cannot be replaced` | (empty) | VH |
| `w-inbox-ui built-in view cannot be deleted` | `src/core/inbox/views/createViewHandlers.ts` | the line `if (BUILTIN_IDS.has(input.id)) throw ... cannot be deleted` | (empty) | VH |
| `w-inbox-ui agent list stays in scope` | `src/core/inbox/inboxCommands.ts` | `if (caller.kind === 'mcp' && input.folderId !== undefined) requireInScope(tree, caller, input.folderId);` | (empty) | CM |
| `w-inbox-ui retention runs at start` | `src/core/inbox/retention.ts` | `  run();` followed by `  return () => {` | `  return () => {` | RT |
| `w-inbox-ui retention days are read` | `src/core/inbox/retention.ts` | `options.retentionDays() * DAY_MS` | `90 * DAY_MS` | RT |
| `w-inbox-ui module uses the retention setting` | `src/main/modules/inbox.ts` | `retentionDays: () => resolveInboxSettings(profile.settings().inbox).retentionDays,` | `retentionDays: () => 100000,` | WI |
| `w-inbox-ui resume ticks the scheduler` | `src/main/modules/inbox.ts` | `const offResume = ctx.desktop?.onResume?.(() => scheduler.tick());` | `const offResume = undefined as (() => void) \| undefined;` | WI |
| `w-inbox-ui no project group comes last` | `src/core/inbox/views/rowOrder.ts` | `names.sort((a, b) => Number(a === NO_PROJECT) - Number(b === NO_PROJECT));` | (empty) | RO |
| `w-inbox-ui project sort orders groups` | `src/core/inbox/views/rowOrder.ts` | `if (sort === 'project') names.sort(` | `if (false) names.sort(` | RO |
| `w-inbox-ui built-in view follows pane folder` | `src/core/inbox/views/viewQuery.ts` | `view.builtin ? paneFolder` | `false ? paneFolder` | VQ |
| `w-inbox-ui folder pane is reused` | `src/renderer/panes/tree/inboxMenu.ts` | `matches: (instance) => instance.config?.['folderId'] === folderId,` | `matches: () => false,` | MN |
| `w-inbox-ui pane returns to its view` | `src/renderer/panes/InboxPane.tsx` | `setViewId(wanted.origin);` | `setViewId('done');` | PN |
| `w-inbox-ui enter moves into the card actions` | `src/renderer/panes/InboxPane.tsx` | `[data-testid="inbox-actions"] button:not(:disabled)` | `[data-testid="inbox-card"]` | PN |
| `w-inbox-ui open request prefers the unscoped pane` | `src/renderer/panes/inbox/useInbox.ts` | `typeof instances[id]?.config['folderId'] !== 'string'` | `true` | UI |
| `w-inbox-ui open item shows the pane tab` | `src/renderer/panes/inbox/useInbox.ts` | `dock.current?.getPanel(instanceId)?.api.setActive();` | (empty) | UI |

The table holds the exact texts that ran; the script that ran them was removed at the cleanup.

## Coverage lines for the integration

No new exclusion. Every new production file has a test file: `matchText.ts` through the store contract and the views tests, `retention.ts`, `rowOrder.ts`, `viewQuery.ts`, `createViewHandlers.ts`, `inboxMenu.ts`, `InboxViewBar.tsx`, `ProjectSummaryEditor.tsx`, `useInbox.ts` and `InboxPane.tsx`. The wiring in `main/modules/inbox.ts` is covered by `inboxWiring.test.ts` in the real module graph. `LayoutHost.tsx` and `TreePane.tsx` are covered by the e2e specs only. Coverage was not measured here.

## Commands for the coordinator

- e2e (after `pnpm build`): `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inbox.spec.ts`
- Mutation entries: add the table above to `scripts/mutation-checks.mjs` with the prefix `w-inbox-ui`, then `node scripts/mutation-checks.mjs 'w-inbox-ui'`.
- No visual phase belongs to this row. The old and new specs share the test ids `inbox-filter-open` and `inbox-filter-done`.
- I did not run the e2e specs (they need `pnpm build` and a display), so the new specs typecheck but have not run.

## Open questions

1. `Desktop.onResume` is still optional in `main/context.ts` although `main/desktop.ts` implements it; the integration can make it required. The module calls it with `?.` until then.
2. The e2e spec of the notification click calls `onClick` of the recorded notification in the main process. A real click goes through Electron's `Notification` and `window.focus`, which the quiet desktop skips.
3. Closed: a layout in which no inbox pane can show the item (none, or only folder panes that do not hold it) gets a new pane on All when a notification is clicked (fix rounds 1 and 2).
4. Whether dockview keeps a hidden inbox pane mounted was not checked. The open request is kept in a store until the pane of that instance takes it, so the item opens in both cases.
5. The inbox pane saves a view with the pane's folder when the pane has one; a view saved from an unscoped pane has no folder. There is no control to move a view to another folder.

## Cleanup

`/tmp/agide-m6-workers/w-inbox-ui/` and the docker logs that my first runs wrote next to `docker-suite.sh` are removed (checked by listing the paths). Nothing of mine is left. The directories `run-*` and `mut-*` in the container `agide-suite` belong to runs of other rows that were going on; I did not touch them.

## Fix round 1

Start: 2026-12-04T00:20:00Z
End: 2026-12-04T00:48:00Z

The tests of the click with no inbox pane, the pane titles, the folder menu message, `tasks.changed` and the held notifications failed before their fixes. The tests for the text filter before the limit, the retention stop, the guard on the linked node and the helpers of `inboxMenu.ts` guard behaviour that was correct or were written with it, and each has a mutation entry that ends KILLED.

| Finding | Change |
|---|---|
| e2e saved-views spec read `views.views` | `inbox_views_list` answers an array; the spec reads it as one |
| Notification click with no inbox pane (major) | `useOpenInboxItem` adds an inbox pane on All through `openAllInbox` (`renderer/panes/tree/inboxMenu.ts`: `planOpenAllInbox`, which brings an existing unscoped pane to the front and otherwise adds `inbox-all`) and then requests the item on the new instance id; a failed add requests nothing. New e2e spec closes every inbox pane, clicks the notification and expects a pane without scope with the card |
| Text filter before the limit | New case in `inboxServiceContract.ts`: an older match behind newer rows that do not match, limit 1. Both stores run it |
| Dispose and the retention timer | `inboxWiring.test.ts` runs the module on fake timers: one run a day while the app runs, none after `dispose` |
| Notification garbage collection | `main/desktop.ts` keeps each shown notification in a set until its click or close; `main/desktop.test.ts` mocks Electron and checks the release on both. No real Electron notification was clicked after a forced collection |
| Files outside the Owns column | The brief of this round accepted the lines in `LayoutHost.tsx` and `TreePane.tsx`. `core/inbox/types.ts` and `core/inbox/retention.ts` were not named in it; they stay open questions for the coordinator and for section 14 of record 0043 (Open questions) |
| Folder menu failure | `TreePane.tsx` shows the returned message in the tree notice and clears it when the pane opens; a `TreePane.test.ts` case covers both |
| Stale tab title | Replaced in fix round 2: `planInboxTitleSync`, `syncFolderInboxTitles` and `useInboxPaneTitles` no longer exist; the title is derived at render time and not written to the layout |
| The note | The sentence on `inbox_open_item`, the counts and the docker step are corrected above |
| Guard on the linked node | `createViewHandlers.test.ts` opens an item whose node the tree no longer has, through a tree that forgets it; removing the guard is KILLED |
| Failing first list (missing test) | `useInbox.test.ts`: the hook stays unloaded with no items and loads at the next answer |

Also from the brief of this round: `main/modules/inbox.ts` passes `events: ctx.events` to `registerTaskCommands`, so `tasks.changed` reaches the app bus; `inboxWiring.test.ts` shows the event after `task_create`. The test failed before the change.

Not changed, with the reason: a sources control in the view dialog and moving a saved view to another folder are in no record text; the question stays open (Open questions, 5).

### Files outside my row touched in this round

`LayoutHost.tsx` (one more hook call, replaced in fix round 2) and `TreePane.tsx` (the message of the folder entry). `core/inbox/types.ts` is not touched again.

### Verification of the round

| Step | Command | Result |
|---|---|---|
| 1 | `pnpm typecheck` (host) | passes; an earlier run failed in `SessionNoticePlanner.test.ts` of a sibling that was being written |
| 2 | `vitest run` (host) on `core/inbox/views`, `inboxCommands`, `InboxNotifier`, `retention`, `InMemoryInboxService`, `SqliteInboxService`, `plainText`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/inbox`, `renderer/panes/tree/inboxMenu.test.ts`, `renderer/panes/TreePane.test.ts`, `renderer/layout` | all pass |
| 3a | `docker-suite.sh` on `src/core/inbox`, `src/main/modules/inboxWiring.test.ts`, `src/main/desktop.test.ts`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/inbox`, `renderer/panes/tree`, `renderer/panes/TreePane.test.ts`, `renderer/layout` | all pass, `plainText.test.ts` included |
| 3b | `docker-suite.sh` (whole suite) | failures only in the known Linux files of HEAD, `appModules` (`docs/parity.md` lacks the rows of the `hooks_settings` commands) and `m6Modules` (its `not_built` list names commands that are built now). No failure in a file of this row |
| 4 | `pnpm check:colours` (host) | no colour literal outside the allowlist |
| 5 | the mutation entries below through `docker-mutate.sh` | all KILLED |

### Mutation entries for the integration

Names carry the prefix `w-inbox-ui-fix`. Test sets: SQ = `src/core/inbox/SqliteInboxService.test.ts`, WI = `src/main/modules/inboxWiring.test.ts`, DT = `src/main/desktop.test.ts`, UI = `src/renderer/panes/inbox/useInbox.test.ts`, MN = `src/renderer/panes/tree/inboxMenu.test.ts`, TP = `src/renderer/panes/TreePane.test.ts`, VH = `src/core/inbox/views/createViewHandlers.test.ts`.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-inbox-ui-fix text filter before limit` | `src/core/inbox/SqliteInboxService.ts` | `const limited = query.limit !== undefined && !filtersText;` | `const limited = query.limit !== undefined;` | SQ |
| `w-inbox-ui-fix dispose stops retention` | `src/main/modules/inbox.ts` | the line `      stopRetention();` | (empty) | WI |
| `w-inbox-ui-fix task events reach the bus` | `src/main/modules/inbox.ts` | `tree, events: ctx.events, onScheduleChanged` | `tree, onScheduleChanged` | WI |
| `w-inbox-ui-fix notification is held` | `src/main/desktop.ts` | the line `      held.add(shown);` | (empty) | DT |
| `w-inbox-ui-fix notification released on click` | `src/main/desktop.ts` | the line `        held.delete(shown);` | (empty) | DT |
| `w-inbox-ui-fix notification released on close` | `src/main/desktop.ts` | the line `      shown.on('close', () => held.delete(shown));` | (empty) | DT |
| `w-inbox-ui-fix no pane adds a pane` | `src/renderer/panes/inbox/useInbox.ts` | `void openAllInbox().then(` | `void Promise.resolve<{ instanceId: string } \| { message: string }>({ message: 'x' }).then(` | UI |
| `w-inbox-ui-fix no pane requests the item` | `src/renderer/panes/inbox/useInbox.ts` | `requestOpenItem(opened.instanceId, itemId);` | `requestOpenItem(opened.instanceId, 'other');` | UI |
| `w-inbox-ui-fix all inbox reuses the unscoped pane` | `src/renderer/panes/tree/inboxMenu.ts` | `matches: isUnscopedInbox })` | `matches: () => false })` | MN |
| `w-inbox-ui-fix all inbox instance id` | `src/renderer/panes/tree/inboxMenu.ts` | `first.op === 'add' ? first.path.split('/')[2] : first.value` | `first.op === 'add' ? first.path.split('/')[2] : undefined` | MN |
| `w-inbox-ui-fix folder menu shows the message` | `src/renderer/panes/TreePane.tsx` | `.then((message) => setError(message ?? null))` | `.then(() => undefined)` | TP |
| `w-inbox-ui-fix folder menu clears the message` | `src/renderer/panes/TreePane.tsx` | `setError(message ?? null)` | `message === undefined ? undefined : setError(message)` | TP |
| `w-inbox-ui-fix open item guard on a gone node` | `src/core/inbox/views/createViewHandlers.ts` | `item.linkNodeId !== undefined && tree.get(item.linkNodeId) !== undefined` | `item.linkNodeId !== undefined` | VH |

The call of `useFolderInboxTitles` in `LayoutHost.tsx` is covered by the mutation entries of Fix round 3.

### Commands for the coordinator

- e2e (after `pnpm build`): `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inbox.spec.ts`. The new specs (a click with no inbox pane, the folder rename, the corrected saved-views spec) typecheck and have not run.
- Mutation entries: add both tables to `scripts/mutation-checks.mjs`, then `node scripts/mutation-checks.mjs 'w-inbox-ui'`.

### Open questions

1. `core/inbox/types.ts` (a contract file) gained `ITEM_SOURCES`, `sources`, `text` and `purgeDone`; section 14 of record 0043 should list them. I did not edit the record.
2. `Desktop.onResume` is still optional in `main/context.ts`; the integration can make it required.
3. A real notification click, the focus of the window and the effect of the held-notification set after a forced collection need a check with Electron before the integration.
4. Whether dockview keeps hidden inbox panes mounted is unchecked; the request store covers both cases.
5. A view saved from an unscoped pane has no folder, there is no control to move it, and the view dialog has no sources control.
6. `m6Modules.test.ts` must drop the view commands from its `not_built` list; `docs/parity.md` needs `pnpm parity` after the `hooks_settings` rows. Both belong to the integration.

### Cleanup

`/tmp/agide-m6-fix/w-inbox-ui-fix/` is removed at the end of the round; see the report for the result.

## Fix round 2

Start: 2026-12-04T01:25:32Z
End: 2026-12-04T01:36:35Z

Each change below had a test that failed before it.

| Finding | Change |
|---|---|
| Notification click when only folder panes exist (major) | `pickInboxInstance` no longer falls back to the first inbox pane. It returns a pane that holds the item, else a pane without a folder scope, else nothing, so `useOpenInboxItem` goes through `openAllInbox` and the item opens in a new pane on All. The test that asserted the fallback is replaced by tests for the case without a holding pane and the case with one: no pane when only folder panes exist and none holds the item, and the folder pane when it holds it. `useInbox.test.ts` also runs the whole click in a layout with one folder pane: a pane on All is added and asked for the item, the folder tab is not brought to the front, and a folder pane that holds the item is still used. A new e2e spec does the same with a real folder pane opened from the folder menu |
| Tab title written to the layout on every folder rename (minor) | The renderer no longer writes titles. `useFolderInboxTitles(layout)` (`useInbox.ts`) reads the folder names from `ui_list_tree` at start and follows `tree.node_renamed` of folders; `withFolderInboxTitles` (`inboxMenu.ts`) returns the layout with those names in the titles of the inbox panes of folders, and the same object when nothing changes. `LayoutHost.tsx` gave that layout to the dock engine only, which left the visible tab on the stored title (corrected in Fix round 3). A rename by an agent through `ui_rename_node` therefore adds no layout revision and no history entry, `layout_undo` keeps undoing the user's last layout change, and a layout edit of the user is not made stale. The title that `planOpenFolderInbox` stores at creation stays as the fallback for a folder whose name is not known. The e2e spec of the rename now also checks that the layout revision does not change. Limits: the title in a saved layout other than the one on screen is the one stored at creation, and a pane of a folder that was renamed while no window was open shows the right name only after the first `ui_list_tree` answer |
| Row of the note about files outside the Owns column (minor) | Corrected in the Fix round 1 table: the brief accepted the lines in `LayoutHost.tsx` and `TreePane.tsx`; `types.ts` and `retention.ts` stay open questions |
| Held notifications leave the set only on click or close (minor) | `main/desktop.ts` keeps the newest `HELD_NOTIFICATION_LIMIT` notifications and drops the oldest past it. The trade-off is in the code comment: a banner that times out into Notification Center emits no close, so the set cannot be released by events alone; an older notification dropped from the set may lose its click handler after a collection |

Missing tests of the review: the click in a layout of folder panes only (added); the `useFolderInboxTitles` call in `LayoutHost.tsx` (the hook has unit tests; the wiring had no test, which Fix round 3 adds); an agent rename while the user edits the layout (the renderer no longer writes on a rename, and the unit test asserts that no `layout_apply` or `layout_get` follows a folder rename, which is the cause of the stale revision and of the undo step).

### Files outside my row touched in this round

`renderer/layout/LayoutHost.tsx`: the title hook replaces the title-sync hook (its result reaches the tabs only from Fix round 3). `renderer/panes/TreePane.tsx` and the contract files are not touched.

### Verification of the round

| Step | Command | Result |
|---|---|---|
| 1 | `pnpm typecheck` (host) | passes |
| 2 | `vitest run` (host) on `renderer/panes/inbox`, `renderer/panes/tree`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/TreePane.test.ts`, `renderer/layout`, `main/desktop.test.ts`, `core/inbox/views`, `inboxCommands`, `InboxNotifier`, `retention`, `plainText`, `InMemoryInboxService`, `SqliteInboxService` | all pass except `renderer/panes/inbox/AskCardActions.test.ts` (one case), a file of w-ask that was being changed at the time; the container run of the same paths a few minutes later (3a) still showed that case failing |
| 3a | `docker-suite.sh` on `src/core/inbox`, `src/main/modules/inboxWiring.test.ts`, `src/main/desktop.test.ts`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/inbox`, `renderer/panes/tree`, `renderer/panes/TreePane.test.ts`, `renderer/layout` | all pass except the same `AskCardActions.test.ts` case of w-ask |
| 3b | `docker-suite.sh` (whole suite) | failures in the known Linux files of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), `appModules`, `m6Modules` and `core/notes/markdown.test.ts` (a timing test of the notes work, "grows in proportion to the text", not of this row). `AskCardActions.test.ts` passed in this run. No failure in a file of this row |
| 4 | `pnpm check:colours` (host) | no colour literal outside the allowlist |
| 5 | the mutation entries below through `docker-mutate.sh` | all KILLED |

### Mutation entries for the integration

Names carry the prefix `w-inbox-ui-fix2`. Test sets: UI = `src/renderer/panes/inbox/useInbox.test.ts`, MN = `src/renderer/panes/tree/inboxMenu.test.ts`, DT = `src/main/desktop.test.ts`. The entries `w-inbox-ui-fix rename follows folders only`, `title sync only for the folder`, `title sync skips a current title` and `title sync writes only a change` of fix round 1 are removed from the table above; the code they mutated no longer exists.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-inbox-ui-fix2 pick has no folder-pane fallback` | `src/renderer/panes/inbox/useInbox.ts` | `?? ids.find((id) => typeof instances[id]?.config['folderId'] !== 'string');` | `?? ids.find((id) => typeof instances[id]?.config['folderId'] !== 'string') ?? ids[0];` | UI |
| `w-inbox-ui-fix2 titles: rename event wins over the first answer` | `src/renderer/panes/inbox/useInbox.ts` | `setNames((seen) => ({ ...folders, ...seen }));` | `setNames((seen) => ({ ...seen, ...folders }));` | UI |
| `w-inbox-ui-fix2 titles: only folder renames` | `src/renderer/panes/inbox/useInbox.ts` | `event.type === 'tree.node_renamed' && event.node.kind === 'folder'` | `event.type === 'tree.node_renamed'` | UI |
| `w-inbox-ui-fix2 titles: only folders of the tree` | `src/renderer/panes/inbox/useInbox.ts` | `.filter((node) => node.kind === 'folder')` | `.filter(() => true)` | UI |
| `w-inbox-ui-fix2 titles: inbox panes only` | `src/renderer/panes/tree/inboxMenu.ts` | `instance.type !== INBOX_PANE || name === undefined ||` | `name === undefined ||` | MN |
| `w-inbox-ui-fix2 titles: a current title is not changed` | `src/renderer/panes/tree/inboxMenu.ts` | `|| instance.config['title'] === inboxTitle(name)) return [id, instance];` | `) return [id, instance];` | MN |
| `w-inbox-ui-fix2 titles: same layout when nothing changes` | `src/renderer/panes/tree/inboxMenu.ts` | `return changed ? { ...layout, instances } : layout;` | `return { ...layout, instances };` | MN |
| `w-inbox-ui-fix2 held notifications are capped` | `src/main/desktop.ts` | `if (held.size <= HELD_NOTIFICATION_LIMIT) break;` | `if (held.size <= HELD_NOTIFICATION_LIMIT + 1) break;` | DT |
| `w-inbox-ui-fix2 held notifications drop the oldest` | `src/main/desktop.ts` | the line `        held.delete(oldest);` | (empty) | DT |

All entries ran through `docker-mutate.sh` and ended KILLED.

### Commands for the coordinator

- e2e (after `pnpm build`): `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inbox.spec.ts`. The new spec (a click when the only inbox pane is a folder pane) and the changed spec of the folder rename typecheck and have not run.
- Mutation entries: add the tables of both rounds to `scripts/mutation-checks.mjs`, then `node scripts/mutation-checks.mjs 'w-inbox-ui'`.

### Open questions

1. `core/inbox/types.ts` (contract file) and the new `core/inbox/retention.ts` were not named in the briefs; section 14 of record 0043 should list them. I did not edit the record.
2. A real notification click, the focus of the window and the effect of the capped held set after a forced collection need a check with Electron before the integration.
3. Whether dockview keeps hidden inbox panes mounted is unchecked; the request store covers both cases.
4. The titles are derived in `LayoutHost` and reach `PaneTab` through the layout context (Fix round 3). Deriving them in `PaneTab` from `useTreeNodes()`, as `SurfaceHostTab` does for surface hosts, would drop the hook and the derived layout; that is the layout owner's decision.

### Cleanup

`/tmp/agide-m6-fix2/w-inbox-ui-fix/` was not removed in round 2 (the removal was denied) and is listed for the coordinator.

## Fix round 3

Start: 2026-12-04T01:51:41Z
End: 2026-12-04T02:00:00Z

Each change below had a test that failed on the code of round 2.

| Finding | Change |
|---|---|
| The visible tab of a folder inbox kept the old name after a rename (major) | `LayoutHost.tsx` hands the layout with the derived titles to the layout context (`shown`), so `PaneTab` (`titleOf(view.layout, api.id)`) and `PaneBody` read the folder's current name. `DockEngine` receives the stored layout (`value.view`): its panel titles equal the stored titles, `engineShows` finds no difference on a rename, and `engine.fromJSON` does not rebuild the dock, so no pane is mounted again for a rename. The title bar and the notices read the stored view. The panel title that dockview holds for such a pane stayed at the stored one, and dockview's own tab element reads it: it sets the tab's `aria-label` from `panel.title`, so the accessible name kept the old name (corrected by the integration i-m6-step2: the engine sets the derived title on the panel through `setTitle`, without a rebuild or a layout write) |
| The note claimed e2e coverage for the call, a count in prose and an open question that understated the need (minor) | The sentences of the earlier sections are corrected (Work, files, mutation notes, round 2 rows, open question 4); the count is removed |

Tests that cover the tab title:

- `renderer/layout/LayoutHost.test.ts` renders `LayoutHost` with the dock engine replaced by a fake that keeps what `fromJSON` receives and renders one `PaneTab` per panel. It checks the words of the tab at start, after `tree.node_renamed` of the folder (the other tabs stay), for a title stored under an older name, and that a rename causes no `fromJSON` call and no `layout_apply`. The fake engine fires no layout change, so the `layout_apply` check covers direct writes only; the `fromJSON` check covers the arrangement path.
- The hook tests of `useFolderInboxTitles` and the helper tests of `inboxMenu.ts` are unchanged.
- The e2e spec of the rename (`e2e/inbox.spec.ts`, "renames the tab of a folder inbox when the folder is renamed") has not run; it adds the check in a real window and is not the only cover.

Not tested: the `live` guard in `useFolderInboxTitles` (`if (!live || !result.ok)` to `if (!result.ok)` survives). A late answer after unmount only sets state of an unmounted component, which React ignores, so no test can tell the two apart.

### Files outside my row touched in this round

`renderer/layout/LayoutHost.tsx` (the exception of the brief) and the new `renderer/layout/LayoutHost.test.ts`. No contract file, `PaneTab.tsx`, `DockEngine` model file or protected file is touched.

### Verification of the round

| Step | Command | Result |
|---|---|---|
| 1 | `pnpm typecheck` (host) | passes |
| 2 | `vitest run` (host) on `renderer/layout`, `renderer/panes/inbox`, `renderer/panes/tree`, `renderer/panes/InboxPane.test.ts`, `renderer/panes/TreePane.test.ts`, `core/inbox/views` | all pass |
| 3a | `docker-suite.sh` on `src/renderer/layout`, `src/renderer/panes/inbox`, `src/renderer/panes/tree`, `InboxPane.test.ts`, `TreePane.test.ts`, `src/main/desktop.test.ts`, `src/core/inbox` | all pass |
| 3b | `docker-suite.sh` (whole suite) | failures only in the known Linux files of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), `appModules` and `m6Modules`. No failure in a file of this row |
| 4 | `pnpm check:colours` (host) | no colour literal outside the allowlist |
| 5 | the entries below through `docker-mutate.sh` | all KILLED |

The new test file failed on the round 2 code (the visible tab kept the stored title, and a rename rebuilt the dock) before the change.

### Mutation entries for the integration

Prefix `w-inbox-ui-fix3`. Test set: LH = `src/renderer/layout/LayoutHost.test.ts`.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-inbox-ui-fix3 tabs read the derived layout` | `src/renderer/layout/LayoutHost.tsx` | `<LayoutContext.Provider value={shown}>` | `<LayoutContext.Provider value={value}>` | LH |
| `w-inbox-ui-fix3 engine keeps the stored layout` | `src/renderer/layout/LayoutHost.tsx` | `<DockEngine view={value.view}` | `<DockEngine view={shown.view}` | LH |
| `w-inbox-ui-fix3 titles come from the tree` | `src/renderer/layout/LayoutHost.tsx` | `const tabLayout = useFolderInboxTitles(value?.view.layout);` | `const tabLayout = value?.view.layout;` | LH |

The entries of Fix round 2 stay as listed there.

### Commands for the coordinator

- e2e (after `pnpm build`): `AGIDE_HIDDEN=1 pnpm exec playwright test e2e/inbox.spec.ts`; the specs have not run.
- Mutation entries: add the tables of all rounds to `scripts/mutation-checks.mjs`, then `node scripts/mutation-checks.mjs 'w-inbox-ui'`.

### Open questions

1. Open questions 1 to 3 of Fix round 2 stand; question 4 is rewritten above.

### Cleanup

The removal of `/tmp/agide-m6-fix3/w-inbox-ui-fix/` (it holds the log `suite.txt` of the whole-suite run) was denied by the permission system and is listed for the coordinator. `/tmp/agide-m6-fix2/w-inbox-ui-fix/` is not mine and still exists.
