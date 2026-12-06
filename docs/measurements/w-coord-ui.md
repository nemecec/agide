# Coordination UI (w-coord-ui)

The interface of 0050 sections 5.8 to 5.11 and 14: the Resources pane, the Resources section of the profile settings with its
Dialogs, the lease chip on session leaves, the end-to-end tests against a fake backend and the `coord` visual phase.

## Built

### Pane (`renderer/panes/coord`)

- `coordModel.ts` holds the pure rules: amounts (MiB below a GiB, GiB with one decimal), ages and times until, the meter of each
  measure source (disk, Docker's disk, app-started, fixed capacity) with its level (danger at nothing left, warning below a tenth
  of the frame) and its words, holder names (out of scope gives `OUTSIDE_SCOPE_HOLDER`, the user "You", app labels in words),
  the words of each end reason, the state of an exclusive resource, the order of resources, holders, the queue and the history,
  and the chip's state for a session.
- `coordCommands.ts` calls the commands and reads their answers (`readResources`, `readLeases`, `readMessages`, `readMuted`,
  `readSettings`). A list or an object that holds it are both read; `readMuted` answers `[]` when the answer holds no list; the
  settings are read only when they have their shape.
  `failureText` gives words for each failure code and keeps the handlers' own messages, which name ids and callers, out of the
  view.
- `useCoordResources.ts` is one shared feed of `resource_list` for the pane, every chip and the settings section: one read with
  the first view, a new read after `coord.resource_changed`, `coord.lease_changed` and `coord.figure_changed`, none after a
  message, and every 30 seconds so the age of a figure moves on. A newer read wins over an older answer. The feed stops with the
  last view.
- `useCoordPaneData.ts` reads the history (`coord_lease_log`, again after a lease ends), the messages and the muted senders
  (`message_list`, again after `coord.message_sent`) and the settings (again after `coord.settings_changed` and after a view of
  this window saves them through `setCoordSettings`), each with its own error and its own ticket, so an older answer never
  replaces a newer one. It maps sessions to their leaves from the tree.
- `CoordinationPane.tsx` has a toolbar (New resource, the Hold for me menu) and the tabs Resources, Messages and History. The
  menu lists only the resources the service would give the user: none while the user waits for one or holds as many leases as
  Agide allows, and while the user holds one, only those that are free. A `held` or `limit` refusal is put in words.
- `ResourcesTab.tsx` is the table with the kind chip, the meter with the figure and its age, holders and the queue length.
  `ResourceMeterBar.tsx` draws a bar and gives the same facts in words. The floor is a hatched part with a tick where it starts.
  A figure older than three poll intervals of the settings (at least two minutes) is dimmed on a dashed track, and the words say
  that it may be out of date. A measured resource without a figure says "No figure: the last reading failed, or none was taken
  yet." without a bar, since the measurer drops the figure when a reading fails. The agents the app starts have a bar only while
  the list gives how many more may start; without that the bar would look full. The empty state, which offers a new resource,
  shows only after the list was read without error.
- `ResourceDetail.tsx` is the Card:
  - holders oldest first, with the reason as text, since, the expiry and the reported use. Release goes through
    `ReleaseDialog.tsx` with an optional message; the user's own hold goes through `resource_release`;
  - the queue by position with Move to front (not on the head) and Cancel, through the same Dialog. The buttons stay on one
    line and sit at the right, so the Cancel buttons line up;
  - the Release Dialog has a title and a description true for each case: a cancelled request, a counted lease whose amount
    comes back, and an exclusive lease that goes to the next request or becomes free. A refusal shows in the Dialog. When the
    lease leaves the holders and the queue while the Dialog is open, it says "That lease already ended." and its button only
    closes it. While the confirmed call runs, its own lease leaving the list does not count, so a release that succeeds shows no
    alert. When the call is refused and the lease is gone after the list is read again, the words say that it ended. The first
    focus is the message; when the row that opened the Dialog is gone, focus goes to the Holders or the Queue heading;
  - the leases that ended recently;
  - the paused switch, and Hold for me / Release my hold / Stop waiting, with the hand of `COORD_ICONS.hold`.

  The user's hold asks `resource_acquire` with `waitSeconds: 0` and says whether it was granted or queued, with the position.
- `MessagesTab.tsx` lists the messages as data (the body in a Disclosure as plain text), with mute and trust per sender in a row
  menu and a Muted chip on a muted sender. Trust reads `coord_settings` just before it sends `coord_settings_set
  { trustedSenders }`, since the list is sent whole and another view may have changed it. Off messages and an empty list have
  notices of their own.
- `HistoryTab.tsx` lists ended leases with why each ended and the user's message.
- Agent text is always plain text (`plainText` of the review pane); long text is cut, with the full text in a Tooltip
  (`AgentText.tsx`). Titles of sessions out of scope never reach the pane: the name is `OUTSIDE_SCOPE_HOLDER`.
- `coord.css` uses tokens only.

### Settings (`renderer/panes/settings`)

- `ResourcesSection.tsx` is the table of definitions, with the order buttons, Change and the switch or Remove each in a column
  of its own so they line up. It has:
  - Move up and Move down (`resource_reorder`);
  - Change… (not for the agents the app starts);
  - a switch for each built-in, named "Use" and the title, with the state On or Off shown next to it. Off asks in a Dialog
    that names the holders and the queue it ends, says that its floor or limit and the user's other changes are not kept and
    that the resource can be switched on again here, then calls `resource_delete`. On asks in a Dialog
    (`resources/BuiltinOnDialog.tsx`) and calls `resource_set_builtin`; a refusal shows in that Dialog in words;
  - Remove with a Dialog for the user's own resources. Both Dialogs name the leases that end: "Your hold ends", "The lease of A
    ends", "The leases of A and B end", the waiting requests, who is told, and the other resources of a lease that ends with it.
    Refusals show in the Dialog. When the row that opened a Dialog is gone, focus goes to the first control of the row now at its
    place;
  - buttons for a new resource and for the coordination settings.
- `resources/definitionModel.ts` turns the form into a definition through `resourceDefinitionInputSchema`, words each zod issue
  ("Required", "At least N", "A whole number", "A full path that starts with /" and the schema's own messages) and computes the
  changes of an edit (`null` clears a maximum or the advice). A new resource may not take the id of a built-in ("This id belongs
  to a built-in resource; switch it on in the list"): `resource_define` would switch the built-in on in its place.
- `resources/ResourceDialog.tsx` defines or changes a resource. An edit locks the id, the kind, the unit and "Measured by"; a
  built-in also locks the folder and the title. An id that exists already is named at its field. The limit of Docker's disk
  starts from `DOCKER_DISK_LIMIT_MIB`, and the help says that this is a suggestion to start from, not a measurement.
- `resources/CoordSettingsDialog.tsx` covers `waitSeconds`, `claimSeconds`, `offerMinutes`, `diskPollSeconds`,
  `dockerPollSeconds`, `waitAlertMinutes`, `messages.retentionDays`, `messages.enabled`, the trusted senders (chosen from the
  session leaves) and `cliCrossSession` with its explanation; `resources/settingsModel.ts` checks the input with
  `coordSettingsSchema`. The section reads `coord_settings` when it opens the Dialog; the Dialog sends only the keys that
  changed (`messages` per key) with `coord_settings_set` and makes no call when nothing changed.
- `resources/RemoveResourceDialog.tsx`; `resources/useTreeChoices.ts` gives the folders and session leaves of the tree. It reads
  `ui_list_tree` itself and takes an answer without nodes as an empty tree, so the settings panel opens in every test of it.

### Chip (`renderer/panes/tree/LeaseChip.tsx`)

The lock glyph of `COORD_ICONS.holds` with "Holds N", ", waits" added, or the clock of `COORD_ICONS.waits` with "Waits". The
resources are in its accessible name and title. It reads the holders and the queue of each resource from the shared feed, not
the `sessions` field of `resource_list`. It is not focusable, so the tree keeps its keyboard order.

### Tests

- Unit tests in jsdom: `coordModel.test.ts`, `CoordinationPane.test.ts`, `useCoordResources.test.ts` (the shared feed and the
  tickets of the pane's data), `useCoordPaneData.test.ts`, `coordCommands.test.ts` (the readers and the words of each failure),
  `tree/LeaseChip.test.ts`, `testing/fakeCoordBackend.test.ts` (the fake's rules), `untrustedText.test.ts` (no source of
  these views writes markup), `definitionModel.test.ts`, `settingsModel.test.ts`, `ResourcesSection.test.ts`.
- `ui/Dialog.test.ts` covers the focus after a Dialog closes: back to the opener, or to `fallbackFocus` when the opener is gone.
- `coord/testing/fakeCoordBackend.ts` is the stand-in for the commands, excluded from coverage with its installer
  `coord/testing/installCoord.ts`: inputs pass the contract's schemas and it follows the rules and answer shapes of the real
  handlers that the views show:
  - acquire refuses with `held` and `limit`;
  - a revoke of an ended lease is `refused`, of a lease no longer kept `not_found`; the release of an ended own lease answers
    the lease;
  - each resource numbers its queue from 1; a move answers the lease, a pause the definition, a removal `{ removed }`, a
    reorder `{ resources }`, and a reorder takes some of the ids;
  - define of an id that exists answers `invalid_input`, define of a built-in id restores the built-in, and update keeps a
    built-in's title and measure;
  - the user's acquire answers `too_large` above `maxAmount`; a move of an unknown lease answers `not_found`, of a lease that
    does not wait `refused`;
  - `message_list` answers `{ messages, muted }` and `message_mute_sender` `{ sessionId, muted }`; `coord_settings_set`
    prunes trusted senders whose leaf is gone (`pruneTrustedSenders`), and `coord_settings` and `resource_set_builtin` answer
    in the shapes of the real handlers. The e2e wrapper `e2e/coordBackend.ts` also announces `coord.settings_changed` with
    the changed keys after a `coord_settings_set` that changed a resolved setting.
- `e2e/coordBackend.ts` routes the page's coordination commands to that fake, as `extensionsBackend.ts` does.
  `e2e/coordination.spec.ts` (hidden window) covers:
  - the empty state;
  - holders and the queue, a move to the front of the second entry, a refused release shown in the Dialog, a release with a
    message, and the history that keeps it;
  - Hold for me;
  - a definition with the schema's messages;
  - the settings round trip;
  - the chip on a real session leaf, which goes when the lease ends.
- `scripts/lib/visual/phaseCoord.mjs` takes the shots described under Verification.

## Where the build differs from the record

- The table of definitions orders with Move up and Move down buttons, which work with the keyboard and need no drag library;
  the order is the rank. Section 5.11 says so.
- The measure's folder is a text field for a full path, since no command opens a folder chooser for the renderer; section 5.11
  says so.
- A built-in asks before it is switched off and before it is switched on; the record has a plain switch.
- `renderer/ui/Dialog.tsx` has an optional `fallbackFocus`, with its test, for the focus after a Dialog whose opener is gone.

## Verification

| Check | Result |
| --- | --- |
| `pnpm typecheck` | exit 0 |
| `pnpm check:colours` | exit 0 |
| `hygiene.sh` | exit 0, nothing flagged |
| `pnpm parity` | exit 0 |
| host vitest of `panes/coord`, `panes/settings`, `panes/tree`, `dialogs`, `layout` and `ui/Dialog.test.ts` | exit 0 |
| `electron-vite build` | exit 0 |
| hidden e2e `coordination` | exit 0 |
| `pnpm visual-check --hidden --only coord` | exit 0 |

What the shots show:

- `17-coord-empty`: the pane's empty state with New resource.
- `17-coord-resources`: the table of resources. Free disk shows the bar with the hatched floor and its tick, and "404 MiB
  available of 4.1 GiB free, 724 MiB reserved, floor 3.0 GiB, 300 MiB used by holders, measured just now, almost full". Docker's
  disk has a figure measured hours ago: its bar is dimmed on a dashed track and the words end in "may be out of date". The
  agents the app starts show "1 running" in words, without a bar; E2E desktop is "Held" by Builder with 2 waiting; Test device
  is "Free". The tree shows the lock on "Holds 1" (Builder) and "Holds 1, waits" (Tester) and the clock on "Waits" (Checker).
- `17-coord-detail`: the Card of E2E desktop. It shows the advice, then Builder's reason as text with the markup visible and
  cut at the end, since and the expiry, and Release. Below are the queue by position (only Cancel on the head, Move to front
  and Cancel on one line for the others, the Cancel buttons lined up at the right), the long title and the long reason cut, the
  leases that ended recently, the paused switch and Hold for me, with the hand on both Hold for me buttons.
- `17-coord-release-dialog`: the release Dialog for Builder with the typed message, and a description that says the first
  request in the queue is offered the lease.
- `17-coord-release-refused`: the same Dialog with the refusal in words inside it.
- `17-coord-messages`: the note that messages are data, two rows with the sent time, the sender, a Muted chip on the muted
  sender, the subject with `<script>` shown as text, and the row menus.
- `17-coord-history`: the ended leases, newest first, with "Released" and "Ended by you" with "Your message: I need the device
  for a demo".
- `17-coord-settings-section`: the Resources section of the profile settings with the table: the id and its chips on one line,
  and the order buttons, Change, and the switch with "On" or Remove each in a column of its own, lined up from row to row.
- `17-coord-builtin-off-dialog`: the Dialog that asks before a built-in goes off. It says that the floor or limit and the
  other changes are not kept and that the resource can be switched on again in the Resources settings, then "The lease of
  Tester ends; the session is told." right below.
- `17-coord-define-errors`: the definition Dialog with "Required" at the title, the id rule at the id, and "A counted resource
  that nothing measures has a capacity" at the capacity, each with the error glyph as well as the colour.
- `17-coord-settings-dialog`: the settings Dialog with the defaults and the help text under each field, and the focus ring on
  the first field.

The pane's tab reads "Resources".

## Mutation entries for the integration

The w-coord-ui entries are in `scripts/mutation-checks.mjs` under the comment `w-coord-ui`, with the test list `W_COORD_UI_TESTS`: the jsdom tests of the pane, the lease chip and the Resources settings, `ui/Dialog.test.ts` and the test of the fake backend. `pnpm mutation 'w-coord-ui '` runs them; these tests start no processes, so they run on the host as well as in a container. A mutant that removes `data-autofocus` from the message field of the Release Dialog survives and has no entry: the message field is the first focusable element of the Dialog, so the first focus is the same without it. The test of the first focus stays.

## Coverage lines for the integration

Container run of the coordination tests, the tree and the dialogs with the coverage limited to the files of this step
(`coord/testing/**` excluded):

| Folder | Statements | Branches | Functions | Lines |
| --- | --- | --- | --- | --- |
| all of them | 94.48 | 89.07 | 93.09 | 95.4 |
| `panes/coord` | 94.84 | 86.68 | 95 | 95.88 |
| `settings/ResourcesSection.tsx` | 95.4 | 92.3 | 92.1 | 95.89 |
| `settings/resources` | 93.49 | 91.74 | 90.62 | 94.32 |
| `tree/LeaseChip.tsx` | 100 | 100 | 100 | 100 |

`vitest.config.ts` excludes `'src/renderer/panes/coord/testing/**'` from coverage and has the threshold
`'src/renderer/panes/{coord/**,settings/ResourcesSection.tsx,settings/resources/**,tree/LeaseChip.tsx}'` at statements 94,
branches 88, functions 93 and lines 95. The weakest files are the cancel paths of `BuiltinOnDialog.tsx` and
`RemoveResourceDialog.tsx` and the refusal paths of `CoordinationPane.tsx`; the end-to-end tests cover the Dialogs in the window.

## Open points

- The renderer glob has little room in functions and lines: a new component without a unit test in `panes/coord` or
  `settings/resources` fails it.
- The chip could count the leases in the `sessions` field of `resource_list` in place of the holders of each resource; the
  result is the same today, since the user's list holds every resource.
