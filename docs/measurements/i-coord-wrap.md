# i-coord part 3a: module graph test, coverage lines, README

Part 3a of the integration of agent coordination (0050): the module graph test of the built slice, the coverage lines of the
slice in `app/vitest.config.ts`, and the coordination feature in `app/README.md`. The mutation entries (part 3b) are not in this
part.

## The module graph test

`app/src/main/modules/coordModuleGraph.test.ts` now describes the built module. The header comment says what the file checks in
the real module graph and that the rules of the handlers have their own tests beside the handlers.

| Case | State | Why |
|---|---|---|
| provides its service after swarm and right before review | kept | `main/modules.ts` builds `coord` between `swarm` and `review`, and `review` takes `coord` for the disk booking of a check |
| lists the built-in resources that are on by default for the user | kept | `DEFAULT_BUILTINS` in `core/coord/builtins.ts` is `disk-home` and `app-agents`; `docker-disk` waits for the user |
| registers every command, answering not_built | replaced by "registers every command with its built handler" | a table of valid inputs covers every id of `COORD_COMMANDS` (a guard compares the table with the registry, so a new command fails the case until it has an input); each command is registered and, invoked with the UI caller, answers ok or with an error code that is neither `not_built` nor `invalid_input` |
| (new) answers the reads of the user with the state of a new profile | added | `resource_list` answers the built-in resources, `coord_settings` answers `{ settings: DEFAULT_COORD_SETTINGS }`, `message_list` answers `{ messages: [], muted: [] }`, `coord_lease_log` answers `{ leases: [] }` |
| offers the agent tools to default and worker sessions and none to reviewers, and never the commands of the user | kept | the tool sets follow the `mcp` flags of the tables; no change in the built state |
| forwards the events of the services to the app bus | kept, message of the assertion reworded | the module runs the real measurer, whose first disk reading is asynchronous; the request is aborted in the same tick, before that reading, so it is rejected deterministically. The message now says "the first disk reading has not come in" in place of "no figure is measured" |

The answers of the UI caller, recorded once with a temporary print (removed again):

- ok: `resource_list`, `resource_set_paused`, `resource_define`, `resource_update`, `resource_delete` (of the resource the case
  defined), `resource_reorder`, `resource_set_builtin` (`docker-disk` off), `coord_settings`, `coord_settings_set` (empty
  change), `coord_lease_log`, `message_list`, `message_mute_sender`, and `resource_acquire` with the value
  `{ status: 'refused', reason: 'read_only' }` for `app-agents`.
- `not_found`: the lease commands on an unknown lease id (`resource_lease_status`, `resource_renew`, `resource_release`,
  `resource_lease_revoke`, `resource_queue_move`).
- `refused`: the agent-only message commands (`message_peers`, `message_send`, `message_read`), with "only an agent session sends
  and reads messages".

## Coverage lines

Added to `app/vitest.config.ts`:

- excludes, test support: `'src/core/coord/{leases/testing,lockdir/lockdirTestKit}.ts'` (w-leases, w-lockdir) beside the c-coord
  contracts, and `'src/renderer/panes/coord/testing/**'` (w-coord-ui) beside `src/renderer/testing/**`. The w-messages note names
  no test helper outside test files, and `core/coord/messages` holds none.
- thresholds: `'src/core/coord/messages/**'` 96/90/98/98 and `'src/main/modules/coordFacts.ts'` 100 in every column (w-messages),
  and `'src/renderer/panes/{coord/**,settings/ResourcesSection.tsx,settings/resources/**,tree/LeaseChip.tsx}'` 94/88/93/95
  (w-coord-ui). The leases and the lock directory have no line of their own: they fall under `'src/core/coord/**'`, unchanged.
  No existing threshold changed.

Check: one container run with the coverage narrowed to the files these thresholds name, so the project-wide thresholds are not
judged on files the run does not load:

```
docker-suite.sh --coverage --coverage.reporter=text \
  --coverage.include='src/core/coord/**' --coverage.include=src/main/modules/coordFacts.ts \
  --coverage.include='src/renderer/panes/coord/**' --coverage.include=src/renderer/panes/settings/ResourcesSection.tsx \
  --coverage.include='src/renderer/panes/settings/resources/**' --coverage.include=src/renderer/panes/tree/LeaseChip.tsx \
  src/core/coord src/main/modules/coord.test.ts src/main/modules/coordFacts.test.ts src/main/modules/coordModuleGraph.test.ts \
  src/renderer/panes/coord src/renderer/panes/settings src/renderer/panes/tree
```

All test files passed, and the log has no threshold failure. Measured:

| Path | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `src/core/coord` (top folder) | 98.01 | 92.06 | 98.91 | 99.88 |
| `src/core/coord/leases` | 99.07 | 93.83 | 100 | 99.53 |
| `src/core/coord/lockdir` | 100 | 99 | 100 | 100 |
| `src/core/coord/messages` | 97.98 | 95.32 | 100 | 99 |
| `src/main/modules/coordFacts.ts` | 100 | 100 | 100 | 100 |
| `src/renderer/panes/coord` | 94.86 | 86.73 | 95 | 95.89 |
| `settings/ResourcesSection.tsx` | 95.4 | 92.3 | 92.1 | 95.89 |
| `settings/resources` | 93.49 | 91.74 | 90.62 | 94.32 |
| `tree/LeaseChip.tsx` | 100 | 100 | 100 | 100 |

The renderer folders match the w-coord-ui figures column for column, so the renderer glob measures its 94.48/89.07/93.09/95.4
again. The lock directory was measured as it stood in the working tree during the review of w-lockdir.

## README

`app/README.md` gains a section "Coordination" before "Isolation providers": the agent tools and the user's commands, exclusive
and counted resources, folder scope, the acquire, offer and claim, how a lease ends (release, session end, the user, the question
at the end of a hold and under the idle rule, with the grace minutes), the built-in resources, the inbox alerts, the disk booking
of a review check with `review.checkDiskMiB` (range and default from `core/review/settings.ts`), the message scope from
`messageRelation`, the untrusted-data blocks, trusted senders, mute, cap, rate and retention, the Resources pane and the lease
chip, where the data lives (leases in memory; definitions, lease history and messages in the profile database; the lock
directory `<app root>/coord/` shared by the profiles of the machine), and a table of the `coord` settings with the defaults and
ranges read from `core/coord/settings.ts` and `WAIT_SECONDS_MAX`.

In "Test": the `pnpm coverage` line names the new threshold areas; a paragraph on the coordination tests with the stress
variables `AGIDE_STRESS_SEEDS`, `AGIDE_STRESS_SEQUENCES` and `AGIDE_STRESS_WEIGHTS` (read from `leaseStressContract.ts`) and the
tests that run in a Linux container only; `pnpm e2e:real-coord` in the list of real-Claude scripts, with its cost note. In the
module map: rows for `src/core/coord` and the coordination panes, and `coord` in the init order of `src/main/modules.ts`.

## Gate

| Check | Result |
|---|---|
| `pnpm typecheck` | exit 0 |
| host vitest `src/main/modules/coordModuleGraph.test.ts` | exit 0, 6 passed |
| `hygiene.sh` | exit 0; it lists the `example.invalid` lines of `ProcessCheckExecutor.test.ts`, not a file of this part |
| container `docker-suite.sh src/main/modules/coordModuleGraph.test.ts` | 1 file, 6 tests passed |
| container coverage run above | 62 files, all passed; no threshold failure |

## Open points

- The renderer glob has little room in functions (93.09 measured, 93 required) and lines (95.4 against 95). A new component
  without a unit test in `panes/coord` or `settings/resources` will fail it; `BuiltinOnDialog.tsx` and `CoordinationPane.tsx`
  are the weakest files.
- `SqliteMachineLocks.death.test.ts` is not gated in code: it runs on the host when a run names its folder. A skip outside the
  container would need a change in `core/coord/lockdir/**`, which is not a file of this part.
- If the w-lockdir review changes the coverage of `core/coord/lockdir`, the `'src/core/coord/**'` line still holds unless the
  folder falls below 99 lines on its own; the coverage run above should be repeated once after those fixes.

## Mutation entries

`scripts/mutation-checks.mjs` holds, after the `c-coord` entries and in this order, the blocks of w-leases, w-messages, w-lockdir
(the entries of its fix round only), w-coord-ui, i-coord-launch, i-coord-contract and i-coord-settings, each under a one-line
comment, and then the entries of part 4a for the coord module in the app graph (`i-coord module: ` and `i-coord handlers: `).
Their test lists (`W_LEASES_*`, `W_MESSAGES_*`, `W_LOCKDIR*`, `W_COORD_UI_TESTS`) sit after `C_COORD_STRESS`; the i-coord
notes name their tests inline. No name is used by two notes for different lists. Part 4a's entries reuse `W_LEASES_MODULE` and
`W_MESSAGES_HANDLERS` where their test list is that one file. `w-summary: hooks left on` now replaces `"disableAllHooks":true,`.

Several entries share a `from` with another entry and differ in `to` (for example the two `not_found` mutants of the check, the
parent of a swarm agent in `coordFacts.ts`, the two lock transactions of w-lockdir). The script applies each to the original
file on its own, so all of them apply.

Each prefix was run with `docker-suite.sh --mutation`, one run at a time. Source files of the slice were still edited during
the first round, so every prefix whose files changed after its run was run again on the final tree:

| Prefix | Result |
|---|---|
| `c-coord` | all killed, after the contract changes below |
| `w-leases ` | all killed |
| `w-messages ` | all killed |
| `w-lockdir ` | all killed |
| `w-coord-ui ` | all killed |
| `i-coord ` | all killed, including part 4a's |
| `i-coord module:` and `i-coord handlers:` alone | all killed |
| `w-summary: hooks left on` | killed |

Entries changed from the notes, `from`/`to` only:

- `c-coord leases: a session reads another holder's lease`: the old `from` now also occurs in `ownArchived`, so it names the whole
  test of `own`. The read of a forgotten lease has its own entry, `w-leases archive: another session reads a forgotten lease`.
- `w-leases module: a removed leaf stays a trusted sender`: the prune in `coord.ts` now returns early and writes through
  `profileSettings`; the entry makes it always return.
- `w-messages facts: a swarm agent has no parent`: the parent is now one expression for swarm agents and task sessions; the
  entry drops the swarm caller from it.
- `w-messages facts: a session closed within a turn is still known`: the destructuring changed; the entry reads the session
  from the snapshot.
- `w-coord-ui useCoordPaneData: an ended lease does not read the history`: its `to` broke the `else if` chain, so the suite did
  not load; the entry keeps the branch with a false condition.
- `w-coord-ui ResourcesSection: a refused removal is not shown in the Dialog`: the Dialog now shows `failureText(outcome)`.

Left out: `w-coord-ui coordCommands: a missing command shows the raw message` and `w-coord-ui ResourcesSection: a missing
switch-on command shows the general words`. The words for a command that is not built are gone from the source now that
`resource_set_builtin` exists, so there is nothing to mutate.

Two c-coord mutants were no longer noticed by the tests; the contract tests now notice them again:

- `c-coord leases: a request is granted at once ahead of an earlier waiter elsewhere` (the `waitsElsewhere` guard of the grant
  at once). In "grants no new request at once while a waiter of another profile was there first" the shared clock lets the
  other profile offer the resource to its waiter before the new request comes, so the lock held there refuses it as well; that
  case stays and checks that a new request does not get a resource that another profile holds under an offer. Two cases of
  `describeLeasesAcrossProfiles` have the guard as the only refusal:
  - "grants no new request for a free exclusive resource that an earlier waiter of another profile waits for in a set": the
    other profile waits for the desktop and the printer, the printer is held there, and a later request for the free desktop
    queues; the set is served first, and the later request gets the desktop after the set is released.
  - "grants no new request for an amount that fits while an earlier waiter of another profile waits for more": three runs wait
    next to two held, and a later request for one run, which fits, queues behind them.

  Both cases fail with the mutant in `InMemoryLeaseService.test.ts`, `SessionLeaseService.test.ts` and `machineLeases.test.ts`.
- `c-coord stress: a new request is raised to the last queued request only`. The `forget` and `readEnded` steps of the stress
  run changed the random sequences of the old default seeds. Seeds 1 to 40 at the default size were run against the mutant:
  only seed 27 with the default weights fails (sequence 83), the same in all three stress files. The default seeds are now 31
  and 27, so the default run has its old size, and every stress entry of the script is still killed. The directed case that
  `c-coord leases: a new request is raised to the last queued request only` uses stays the main guard; the seed is a second
  one that a change of the steps can move again.
