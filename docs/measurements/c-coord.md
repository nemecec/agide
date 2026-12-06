# Coordination contracts (c-coord)

End: 2026-12-06

## Work

The contract step c-coord of record 0050, as its section 7 row says, with the additions of section 14 that the brief named: the yield request, the trust setting, the CLI channel setting and the port of the machine lock directory.

- Types and rules (`core/coord`): `types.ts` (definitions, leases, holders, views, the service interfaces, the ports, the notice lines and record ids, the message types, `CoordError`, the `coord.*` events, the id patterns and the fixed texts), `schemas.ts` (the resource definition with the rules of the SQL checks, every tool input), `rules.ts` (the counted books, the hold limits, the expiry, the renewal, the message scope table and the text of a `message_read` result), `builtins.ts` (`disk-home`, `app-agents`, `docker-disk`), `untrusted.ts` (the untrusted-data block with a nonce, moved from the swarm, with the re-export in `core/swarm/manager/inputs.ts`).
- Settings: `settings.ts` with `ProfileSettings.coord` in `core/profile/{types,schemas}.ts`: the bounds of 5.10, `messages`, `trustedSenders` (leaf ids, at most `TRUSTED_SENDERS_MAX`, duplicates dropped on resolve, `pruneTrustedSenders` drops the entries of removed leaves) and `cliCrossSession` (default false). `launchArgs` is not touched; i-coord reads the setting.
- Migration 1 of module `coord` (`coordMigrations.ts`): the SQL of 5.7 with the column `yield_grace_minutes`.
- Commands (`commands.ts`): the commands of 5.8 in a table per factory, `LEASE_COMMANDS` and `MESSAGE_COMMANDS`, with the ui, mcp and exempt flags; handlers that answer `not_built`; `registerCoordCommands` takes the handlers of both factories; `toCommandError`.
- Yield request (amendment 2): `ResourceDefinition.yieldGraceMinutes` (default 2, `null` for no grace), `Lease.yieldAskedAt`. The idle rule and the hold maximum ask first through `NoticeDelivery` (record id `yield:<lease id>`, source `coord`) and wait the grace, counted from `yieldAskedAt`. The question has a fixed line of each kind: `yieldLines` says that another session waits and is sent only when a request waits (the idle rule, or the hold maximum with a waiter); `holdEndLines` says only that the hold ends and is sent at the hold maximum when nothing waits. A release grants the waiter. A renewal after the waiter line keeps the lease for at most `defaultHoldMinutes` and the holder is asked again at the next expiry; a renewal after the hold-end line follows the ordinary rule of 5.3. When the waiter of a waiter question goes away before the reply, the question is withdrawn: the notice is cancelled, `yieldAskedAt` is cleared and the lease stays. A waiter that comes during a hold-end question changes nothing. No reply ends the lease `idle` or `max_hold` at the end of the grace. A failed delivery of the question counts as no reply: the lease ends at the end of the grace. The end of a lease, a renewal and a withdrawal cancel a question that still waits to be typed, and a renewal clears the kind of the question, so a later renewal follows the ordinary rule. A set takes the shortest grace of its parts; a `null` grace on any part ends it at once. Nothing is asked at a session end or a user release.
- A request that ends while its `resource_acquire` call waits (revoked, or a resource removed) is answered `refused` with reason `ended`, the ended lease and a message that names why; never `queued`. A queued or offered request that ends after its call returned (the user's revoke, a resource removed, a lapsed claim) gets the end line; the session's own release and the end of the session send none.
- No waiting while holding holds for app runs too: a run that holds a lease may add one only when it is granted at once, else `AppLeases.acquire` rejects with `refused`; a run that already waits is refused any other request, with a message that says it waits.
- When the hold maximum or the idle rule finds the holder exited or unknown, the lease ends `session_ended` with no end line. A refused renewal that stores a reported use emits `coord.lease_changed`.
- A held or offered lease whose resource definition is gone counts as removed before `resourceRemoved` is called: the sweep, `renew` and `status` end it `resource_removed` with the end line. `renew` then throws `CoordError` with the code `not_found`; `status` returns the ended lease. No expiry is computed over the remaining parts or over none.
- A failed offer stays as it is: its claim window starts only at delivery, so the offer lapses at the end of `offerMinutes` and goes to the next request, and the session can claim it through `resource_lease_status` until then. A failed question has no such path: the holder keeps the resource while a waiter waits, so it ends with the grace.
- Trust (amendment 1): a message of a trusted sender carries the fixed line of `trustedSenderLine` before its untrusted-data block, outside it. The message contract tests that the trusted message is still inside the block, that the line approves nothing, and that trust does not widen the scope.
- Machine lock port (amendment 3): `machineLocks.ts` (`MachineLocks`, `MachineBooking`, `MachineEntry`, `NO_MACHINE_LOCKS`), `InMemoryMachineLocks.ts` (a directory shared by instances, with `kill` for a process that dies), `machineLocksContract.ts` with `describeMachineLocksContract`. The port has a waiting marker with the queue time of its request (`markWaiting`, read by other instances as `elsewhere().waiting` and `waitsAhead`, purged with a dead instance), a write result `MachineWrite` that can answer `busy` for `setOutstanding` and `setExpiry` only (`markWaiting`, `clear` and `release` always complete), and the lease service books the parts of a set sorted by resource id. The lease service takes the port from `createMachineLocks` in the module (`NO_MACHINE_LOCKS` until w-lockdir); `someoneWaits`, the idle rule, the hold maximum and the renewal past the maximum count a waiter of another profile, and no request is granted, at once or from the queue, while a request of another profile has an earlier queue time for one of its resources (ties by instance id). Among queued requests that share a resource, the one in front never has a later queue time than the one behind it: a new request takes the request time, raised to the latest queue time of the queued requests that share a resource with it, so a clock that steps back keeps one order; a request the user moves to the front takes the earliest queue time of the queued requests that share a resource with it, and its marker is written again with it. A request that a local reason holds back (its resource paused in the profile, measured with no figure, or gone) has no marker while the reason lasts, so the rules of other profiles do not count it. In its own profile it keeps its place but holds up no later request and counts as a waiter for no local rule, so a holder is never asked or ended for it; a pause pumps the queue. A resume, the first figure or the sweep marks it again with its queue time, and it is served by its place. A `busy` write marks the lease's rows stale; the sweep and every renewal, a refused one included, write them again until done, and a claim writes the expiry. `describeLeasesAcrossProfiles` runs two services of one process over one directory; `kill` closes the connections of an instance. The lock directory makes its own random instance id per process: the registry keeps its id private, and the profile id, the pid and the data directory are what the factory can reach.
- In-memory services with contract suites: `InMemoryLeaseService` with `describeLeaseServiceContract`, `InMemoryMessageService` with `describeMessageServiceContract`; the fakes (`FakeClock`, `FakeMeasurer`, `FakeResources`, `FakeCoordWorld`).
- Session facts: `SessionInfo` gains the optional `statusSince` and `backgroundTasks` (`core/session/types.ts`). `PtySessionService` fills `statusSince` on every status change and `backgroundTasks` from the `background_tasks` list of the latest `Stop` payload, and drops the count when the process exits and when it is resumed. The stub module maps them to `CoordSessionInfo` (`idleSince` is `statusSince` while the session is idle; an unknown count counts as 0, which the comment in `coord.ts` and section 14 explain, with probe P88 to settle it).
- Message facts: `main/modules/coordFacts.ts` (owned by w-messages) gives the title, the status and the leaf of each session (the leaf is found in the tree by its `claude-session` surface id) and the folder test. It already receives `swarm` and `tasks`, so w-messages fills the parent and the swarm there alone.
- Message scope answers: an unknown session and a known session out of scope get the same code (`out_of_scope`) and text, and so do an unknown swarm and a swarm none of whose agents the caller may message. The result names the recipients in scope (`delivered` or `limit_reached`) and counts the others (`outOfScope`), with no session ids. An `agent` or `role` filter narrows over the agents in scope only: an agent out of scope and one that does not exist both answer `not_found`, and `outOfScope` counts the whole swarm whatever the filter. A swarm agent that addresses its own swarm reaches the siblings it may message, never itself. Only the unread messages inside retention count against the cap.
- Factory seams: `core/coord/messages/createMessageService.ts` (w-messages, with `db` in `MessageServiceDeps`, which the module passes as `ctx.db`) and `core/coord/lockdir/createMachineLocks.ts` (w-lockdir); the module calls both and names no class of another step. Migration 1 of module `coord` holds the message tables too, so w-leases runs it before it calls either factory.
- Wiring: `Services.coord` between `swarm` and `review` in `main/context.ts` and `main/modules.ts`, with `swarm` (the module service, with its runtime) and `tasks` in the deps; the stub module `main/modules/coord.ts`; `CoordEvent` in `AppEvent`; `messaging` in the swarm definition.
- Renderer: `CoordinationPane` (an empty state), `LeaseChip` (called in `leafDecorations.tsx` for session leaves) and `ResourcesSection` (called in `SettingsPanel.tsx`), each asking `resource_list` once; `PANE_ICONS.coord` (`Boxes`, "Resources"); `agide/coord` (title "Resources") in `core/blocks/firstParty.ts` and `paneComponents.tsx`; the `agide/coord` glyph in `renderer/layout/tabModel.ts`.
- Visual check: the `coord` entry of `scripts/visual-check.mjs` and `scripts/lib/visual/phaseCoord.mjs`, which opens the pane, shoots `17-coord-stub` and notes "phase coord: not built yet".
- `docs/parity.md` from `pnpm parity`: the commands of 5.8.
- Amendments of section 4, in place with a pointer to 0050: 0037 (the `messaging` field in the schema of section 1, the threat row of section 13), 0041 (the `review-check` holder under the review settings, `coord` as item 12a of the module order), 0040 (section 8.2, `check.resources` later), 0043 (a row of the security table of section 7, the module order), 0022 (a row of the threat table of section 7 with the text of amendment 4), 0047 (the module order). Not repeated: the `NoticeDelivery` and `ACCESS_ACTIONS` rows, applied in 093c5db. Not changed: 0037 section 8 and section 3.2, which the table leaves unchanged. 0044 and 0049 are not edited, though section 4 names them in the module order row.

## Tests

- Unit tests of the pure rules: `rules.test.ts`, `untrusted.test.ts`, `settings.test.ts` (bounds, defaults, the trusted list), `schemas.test.ts`, `commands.test.ts` (flags, tool sets, `not_built`, the notice lines).
- `coordMigrations.test.ts`: every accepted and refused row of 5.7.
- Contracts with the fake clock and the fake sessions: `InMemoryLeaseService.test.ts` (the lease contract and the leases across profiles), `InMemoryMessageService.test.ts`, `InMemoryMachineLocks.test.ts`; they cover section 8.
- `main/modules/coordModuleGraph.test.ts`: the key order of `Services`, the built-ins, every command registered and answering `not_built`, the tool lists of the default, worker and reviewer sets, the events on the app bus. `m3Modules.test.ts` has `coord` in the init order.
- `renderer/panes/coord/coordStubs.test.ts`: each stub calls once.
- The lease stress (`leaseStressContract.ts`, `describeLeaseStress`, wired in `InMemoryLeaseService.stress.test.ts`): see the next section.

## Lease stress

`describeLeaseStress(name, machine, options)` runs seeded random sequences of 20 to 60 operations over two or three profiles on one lock directory: requests of sessions, of the user and of app runs, releases, renewals, revokes, session ends and silent exits, claims, moves to the front, pauses, removals with and without the announcement, restores, disk figures that come and go, profile deaths, clock steps back and time that passes. The harness (`StressMachine`) gives a profile with its service, app leases, world, measurer and resources, and kills an instance; the optional `queue()` hook gives the queue with the queue times, which the in-memory service gives through `queued()`. A session-backed lease service passes the same stress through its own wiring.

The stress reads holders from its own model and the rows of the lock directory, never from a service view: a view asks the lock directory, which purges dead instances, and that read would hide a service that forgets to purge.

The clock of the stress runs its timers on monotonic time and moves only `now()` on a step back. With `FakeClock`, timers due before the new time would wait for the clock to catch up again, so the sweep would stop for the length of the step and every check of liveness would fail for that reason alone.

After every operation and every timer the stress checks:

- Safety: an exclusive resource has one holder on the machine; a counted resource's bookings fit its capacity; a measured disk keeps its floor; a session that is gone holds nothing.
- Rows: the ledger and lock rows match the held leases; no waiting marker is left for a request that no longer waits.
- Order: among queued requests that share a resource, the one in front has no later queue time; a grant never passes a waiting request with an earlier queue time, here or in another profile; a held-back request is never granted; a move to the front takes the earliest queue time of the requests that share a resource with it.
- Answers: a request that fits, is not held back, and shares no resource with a waiting request of its profile or a live marker of another is granted at once; an ended request is told; a holder is asked to yield only when a request waits; a renewal is refused past the maximum only when a request waits; `resource_acquire` answers match the lease state; nothing throws but `CoordError`.
- Liveness: after a quiet stretch, no request that is free and first is left unserved and no lease holds a resource whose definition is gone; for every fourth sequence, with the user and the app gone, every lease ends within the holds and the graces.

A failure is shrunk to a short list of operations and reported with its seed and sequence number.

The default run takes a few seconds on the host: seeds 31 and 34, 150 sequences each with the default and the focused weights. Environment variables raise it: `AGIDE_STRESS_SEEDS` (comma-separated seeds), `AGIDE_STRESS_SEQUENCES` (sequences per seed and weight set) and `AGIDE_STRESS_WEIGHTS` (`default` or `focused` alone). A long run in the container:

```sh
docker exec -u node -w /home/node/<copy>/app -e AGIDE_STRESS_SEEDS=11,22,33,303,101,202,404 -e AGIDE_STRESS_SEQUENCES=30000 -e AGIDE_STRESS_WEIGHTS=focused agide-suite \
  node node_modules/vitest/vitest.mjs run --testTimeout=0 src/core/coord/InMemoryLeaseService.stress.test.ts
```

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| `yield_grace_minutes` | not in the SQL of 5.7 | a column, `DEFAULT 2`, `NULL` or 1 to 60 | amendment 2 needs it stored with the definition |
| `docker-disk` | a limit, value not given | `limitMiB` 51,200 | an open question below |
| A built-in that is off | not stated | its row is absent | `DEFAULT_BUILTINS` lists the ones on by default |
| The migration | migration 1 in the row | written and tested; the stub module does not run it | the stores are w-leases' |
| The command tables | one table | a table per factory | w-leases and w-messages own one each |

The other differences are now in the record itself: sections 5.1 to 5.13 and 6 show the current contracts, and section 14 of 0050 has a row for each change of the plan (the trusted line, the grace, holders that cannot be asked, the yield question, its answers, the grace of a set, a request that ends during the wait and its reason `ended`, the end line for requests, the result of `message_send` with the narrowing of a swarm address, waiters and fairness across profiles, the queue time, requests held back in their own profile, the app's runs and no waiting while holding, the writes of the lock directory, the order of a set's locks, the session facts and the `yield_grace_minutes` column).

## Differences from the brief

- `definition.test.ts` of the swarm is edited (the default of `messaging` and a new case), though it is not in the row's ownership; it tests the edited `definition.ts`.
- The module graph test is written now, in `main/modules/coordModuleGraph.test.ts`; its cases about `not_built` change when the builders fill the handlers.
- A host-side mutant was equivalent and is not an entry: dropping the check of `elsewhere(...).held` in `fits` of `InMemoryLeaseService` changes nothing, since `take` asks the machine for the lock and the request stays blocked in the queue either way. The entry on the machine lock itself replaces it.
- `docs/blocks.md` is regenerated: the new pane type is part of the generated list, and its test fails otherwise. The row did not list it; section 7 now does.
- `renderer/layout/tabModel.ts` gains the `agide/coord` glyph, and `core/session/{types.ts,PtySessionService.ts}` the session facts; section 7 of 0050 now lists them in the c-coord row.
- The `coord` service is not yet passed to `reviewModule.init`: it needs a new field in `main/modules/review.ts` and the call in `main/modules.ts`, and section 7 now gives that line to i-coord.
- `FakeSessionService` does not fill `statusSince` or `backgroundTasks`; nothing reads them from it yet.
- A `busy` answer cannot change what another profile reads: while a write that raises the outstanding amount waits for its retry, the other profile sees the old, lower figure. The lease service writes again at the next sweep (a second at most) and at every renewal, and the booking that met the `busy` answer ran in the transaction that caused it, before the report, so its decision is the one it would make if the holder had reported a moment later.
- The drop of the background task count at resume cannot be told apart in a test from the drop at exit, which comes first; the resume drop has no mutation entry of its own.
- A request moved to the front takes the earliest queue time of the queued requests that share a resource with it, those held back by a local reason included.

## Ownership per file after c-coord

One owner per file for the later steps; no file is edited by more than one of the parallel steps (w-leases, w-messages, w-lockdir, w-coord-ui). c-coord's own edits come before them, and i-coord's after.

| File | Owner |
|---|---|
| `core/coord/leases/**` | w-leases |
| `main/modules/coord.ts`, `main/modules/coord.test.ts` | w-leases |
| `core/coord/messages/**` (`createMessageHandlers.ts`, `createMessageService.ts`, the stored service) | w-messages |
| `main/modules/coordFacts.ts` | w-messages |
| `core/coord/lockdir/**` (`createMachineLocks.ts`, the SQLite directory) | w-lockdir |
| `renderer/panes/coord/**`, `renderer/panes/settings/ResourcesSection.tsx`, `renderer/panes/settings/resources/**`, `renderer/panes/tree/LeaseChip.tsx`, `e2e/coordination.spec.ts`, `e2e/coordBackend.ts`, `scripts/lib/visual/phaseCoord.mjs` | w-coord-ui |
| `core/review/capture/ProcessCheckExecutor.ts`, `core/review/settings.ts`, `main/modules/review.ts`, `main/modules.ts` (the `coord` argument of `reviewModule.init`) | i-coord |
| `core/session/launchArgs.ts`, `core/session/PtySessionService.ts` and `main/modules/session.ts` (carrying `coord.cliCrossSession` to `launchSettings`) | i-coord |
| `core/isolation/srtSettings.ts` (the denied read of `<app root>/coord/`), and `SrtProvider.ts` and `defaultProviders.ts` when the directory must be passed in | i-coord |
| `main/modules/coordModuleGraph.test.ts`, `scripts/mutation-checks.mjs`, `vitest.config.ts`, `package.json`, `scripts/e2e-real-coord.mjs`, `app/README.md` | i-coord |
| the contract files (`core/coord/{types,schemas,settings,commands,coordMigrations,untrusted,rules,builtins,machineLocks,InMemoryMachineLocks,machineLocksContract,InMemoryLeaseService,leaseServiceContract,InMemoryMessageService,messageServiceContract,fakes,index}.ts`) | c-coord; later steps change them only for a fix the review asks for |

## Mutation entries

In `scripts/mutation-checks.mjs`, after the editor entries, with the test lists `C_COORD_*` (`C_COORD_SESSION` runs the PTY hook test, in the container only; `C_COORD_STRESS` runs the stress test alone, with its default seeds). Every entry was checked first with `docker-mutate.sh` from a copy in the scratch directory; each tail showed failed tests, no failed suite.

| Entry (`c-coord ...`) | Result |
|---|---|
| rules: a fixed capacity ignores the leases of other profiles | killed |
| rules: a measured disk ignores its floor | killed |
| rules: a renewal past the maximum passes while a request waits | killed |
| rules: the answer to a yield request holds for as long as asked | killed |
| rules: siblings message each other without messaging swarm | killed |
| rules: a session messages itself | killed |
| rules: a trusted sender gets no app line | killed |
| untrusted: a quote in an attribute is not escaped | killed |
| untrusted: the body is not cleaned | killed |
| settings: a removed leaf stays a trusted sender | killed |
| settings: the list of trusted senders has no bound | killed |
| leases: a session waits while it holds | killed |
| leases: a later request overtakes a waiting one | killed |
| machine: a lock that another profile holds is given again | killed |
| commands: the user's revoke is offered as a tool | killed |
| leases: an offer never lapses | killed |
| leases: the holder gets no grace after the question | killed |
| leases: a null grace still asks first (re-targeted) | killed |
| leases: an open background task does not keep a lease | killed |
| leases: a release sends an end notice | killed |
| leases: a session reads another holder's lease | killed |
| leases: a resource of another folder is granted | killed |
| messages: a muted sender still sends | killed |
| messages: every known sender is trusted | killed |
| messages: notices are not coalesced | killed |
| machine: a killed instance keeps its locks | killed |
| migration: a grace of more than an hour is stored | killed |
| migration: a session holder without a session id is stored | killed |
| schemas: a measured resource in processes is accepted | killed |
| leases: a failed question ends the lease at once | killed |
| messages: no rate limit | killed |
| messages: the rate window counts the recipients not reached | killed |
| messages: a dropped recipient replies | killed |
| leases: a hold end with nobody waiting claims a waiter | killed |
| leases: a hold end with a waiter asks the hold-end question | killed |
| leases: a waiter question stays when the waiter goes | killed |
| leases: a renewal after the hold-end question is capped | killed |
| leases: a waiter in another profile is not seen | killed |
| machine: a waiting marker is not visible | killed |
| leases: dispose ends the app holders before it stops | killed |
| leases: the parts are booked in request order | killed |
| leases: a released app lease keeps its abort listener | killed |
| session: the Stop count is not kept | killed |
| session: the status time is not kept | killed |
| messages: a recipient out of scope is reached (re-targeted at the filter of the agents in scope) | killed |
| leases: leaving the queue keeps the waiting markers | killed |
| leases: a grant leaves the queue without clearing its markers | killed |
| leases: an end leaves the queue without clearing its markers | killed |
| lines: the hold-end question claims a waiter | killed |
| leases: an end keeps a question that waits to be typed | killed |
| leases: a renewal keeps a question that waits to be typed | killed |
| leases: a renewal keeps the kind of the answered question | killed |
| leases: a set takes the longest grace | killed |
| leases: a request that ended during the wait answers queued | killed |
| messages: an unknown session answers not_found | killed |
| messages: an unknown swarm answers not_found | killed |
| messages: old unread messages count against the cap | killed |
| leases: a request is granted at once ahead of an earlier waiter elsewhere | killed, after a case for a new request with no local queue was added |
| leases: the queue grants ahead of an earlier waiter elsewhere | killed |
| machine: a later waiter elsewhere goes first | killed |
| machine: a tie goes to the larger instance id | killed |
| machine: a dead waiter still goes first | killed |
| leases: the sweep does not write busy rows again | killed |
| leases: a renewal without a reported use writes nothing | killed |
| leases: a busy write is forgotten | killed |
| session: the count outlives the process | killed |
| leases: a request that ended during the wait answers paused | killed |
| leases: a move to the front keeps the queue time of the request (re-targeted) | killed |
| leases: a move to the front keeps the old marker | killed, after a case with a request held back in its profile was added |
| leases: a clock step back orders a request before the one in front of it | killed |
| leases: a held-back request keeps its marker | killed |
| leases: a pause does not hold a request back | killed |
| leases: a missing figure does not hold a request back | killed |
| leases: a resume does not mark the request again (re-targeted) | killed |
| leases: the sweep does not mark a request at its first figure | killed |
| leases: the order across profiles reads the request time | killed |
| leases: the marker carries the request time | killed |
| leases: the end of the wait in the call clears the marker | killed, after a case with an abort between two sweeps was added |
| leases: a busy expiry write is not retried | killed |
| leases: a claim does not write the expiry | killed |
| leases: a refused renewal does not write the reported use (re-targeted) | killed |
| leases: a request that ends after its call returned is not told | killed |
| leases: the end line goes to a request whose call still waits | killed, after the case of a request that ended during the wait checked that no end line goes out |
| leases: the own release of a request is told | killed |
| leases: an app run waits while it holds | killed |
| messages: a filter narrows over agents out of scope | killed |
| messages: outOfScope counts only the agents the filter names | killed |
| messages: an agent out of scope answers out_of_scope by name | killed |
| messages: a swarm address reaches the sender too | killed |
| leases: a held-back request blocks the queue behind it | killed |
| leases: a held-back request counts as a waiter | killed |
| leases: a pause does not pump | killed, after a case where a pause frees the request behind a held-back set was added |
| leases: an app run that waits takes another lease | killed |
| leases: a move to the front takes the time of every queued request | killed |
| leases: a clock step back raises to the first queued request | killed |
| leases: a request for a removed resource is not held back | killed |
| leases: only a measured disk is held back without a figure | killed |
| messages: outOfScope counts the agents the filter leaves out | killed |
| leases: a gone holder gets an end line | killed |
| leases: a refused renewal is not announced | killed |
| leases: a clock step back orders a request before the one in front of it | killed, re-targeted at the loop that raises a new request |
| leases: a new request is raised to the last queued request only | killed by the directed cases of one order after a move and a clock step back |
| leases: a lease whose definition is gone is not ended by the sweep | killed |
| leases: a renewal of a lease whose definition is gone computes over the rest | killed |
| leases: a status of a lease whose definition is gone claims it | killed |
| stress: a request is granted at once ahead of an earlier waiter elsewhere | killed by the stress alone |
| stress: the queue grants ahead of an earlier waiter elsewhere | killed by the stress alone |
| stress: a later waiter elsewhere goes first | killed by the stress alone |
| stress: a dead waiter still goes first | killed by the stress alone, after the stress stopped reading service views, whose reads purge dead instances |
| stress: a held-back request blocks the queue behind it | killed by the stress alone |
| stress: a held-back request counts as a waiter | killed by the stress alone |
| stress: a request for a removed resource is not held back | killed by the stress alone |
| stress: leaving the queue keeps the waiting markers | killed by the stress alone |
| stress: a grant leaves the queue without clearing its markers | killed by the stress alone |
| stress: an end leaves the queue without clearing its markers | killed by the stress alone |
| stress: a move to the front keeps the queue time of the request | killed by the stress alone |
| stress: a move to the front takes the time of every queued request | killed by the stress alone |
| stress: a move to the front keeps the old marker | killed by the stress alone |
| stress: a clock step back raises to the first queued request | killed by the stress alone |
| stress: a new request is raised to the last queued request only | killed by the stress alone |
| stress: a lease whose definition is gone is not ended | killed by the stress alone |

## Coverage

Measured in the container with `docker-suite.sh --coverage --coverage.include='src/core/coord/**'` on `src/core/coord`, `coordModuleGraph.test.ts` and the renderer stub test, with the contract files, the stress contract and the fakes excluded (the stress test runs in the measurement):

| Path | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `src/core/coord` (with the factory stubs) | 97.27 | 92.29 | 98.86 | 100 |
| `InMemoryLeaseService.ts` | 96.91 | 90.19 | 100 | 100 |
| `InMemoryMessageService.ts` | 96.02 | 90.9 | 100 | 100 |
| `InMemoryMachineLocks.ts` | 97.5 | 97.61 | 96.55 | 100 |
| the factory stubs (`leases/`, `messages/`, `lockdir/`) | 100 | 100 | 100 | 100 |

Threshold: `'src/core/coord/**': { statements: 96, branches: 90, functions: 98, lines: 99 }`, unchanged. `index.ts` holds re-exports only and counts as 0 in the run. The stub module `main/modules/coord.ts` is judged under `src/main/modules/**` with the whole suite; w-leases replaces it.

## Gate

| Command | Result |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm parity` | exit 0; `docs/parity.md` gains the commands of 5.8 and the new `message_send` text |
| `pnpm check:colours` | exit 0 |
| `hygiene.sh` | exit 0; after the test paths moved to `/home/u`, it prints only the line of 0040 that was there before |
| vitest of the touched files on the host (`src/core/coord`, the module graph and m3 tests, the renderer stubs, `tabModel.test.ts`, `definition.test.ts`, `src/core/blocks`, `src/core/profile`) | exit 0, all passed; the session tests ran in the container only |
| fix-round mutations with `docker-mutate.sh` | all killed by failed tests, no failed suite; every c-coord from-text occurs once in its file |
| container suite of `src/core/coord src/main src/renderer src/core/profile src/core/events src/core/swarm src/core/blocks src/core/session`, run once at the end of the fix round | exit 0; the only failures are the known Linux-only ones of `main/modules/review.test.ts` (srt and the real review graph) |
| `pnpm exec electron-vite build` | exit 0 |
| hidden e2e: `tree.spec.ts`, `titleBar.spec.ts` (settings), `workspace.spec.ts`, `layout.spec.ts` (the dock) | exit 0, all passed |
| `pnpm visual-check --hidden --only coord` | exit 0; `17-coord-stub` shows the Resources empty state in the dock, and its tab now has the Boxes glyph |

## Open questions

- The default limit of `docker-disk`: 51,200 MiB is a guess; Docker Desktop's disk size can be read from its settings file, which w-leases could use.
- Consecutive renewals after a waiter question: a holder that answers every waiter question with a renewal keeps the lease, and the waiter has no fixed time of service against it; the user can revoke from the pane, and a holder that does not answer ends at the grace. Should there be a limit on consecutive renewals after a waiter question?

## Proposal: w-lockdir

A builder step in parallel with w-leases, owning `core/coord/lockdir/**`.

- Build `SqliteMachineLocks` that implements `MachineLocks` of `core/coord/machineLocks.ts` over a directory shared by the profiles of the machine (under the app root, next to the registry): one lock file per exclusive resource, held by an exclusive transaction of `node:sqlite` that the operating system gives up when the process dies (P89, M10), and a ledger database for counted resources with a row per booking that carries the instance id, written in `BEGIN IMMEDIATE`.
- A waiting marker per waiting request: a committed row of kind `waiting` with the instance id and the queue time of its request (`waitingSince`: the request time, never earlier than the queue time of the request in front of it, and earlier after a move to the front), read by other instances through `elsewhere().waiting` and `waitsAhead` and purged with a dead instance; `waitsAhead` purges first, so a dead waiter blocks nobody.
- The metadata of a lock (pid, profile, expiry) written inside the open exclusive transaction of its lock file is invisible to other processes until that transaction ends, so `entries()` reads a separate committed row per lock, written beside the lock and purged with its instance.
- `markWaiting`, `MachineWaiting.clear` and `MachineBooking.release` always complete: they wait with a busy timeout and try again until the write is done or the instance dies. Only `setOutstanding` and `setExpiry` answer `busy` when another process holds the ledger (`SQLITE_BUSY`); the lease service marks the rows stale and writes them again at every sweep and every renewal until done.
- The directory, that of the profile's own instance included, is not readable to an agent session: i-coord adds it to the denied reads of srt sessions beside the profile databases.
- The lease service books the parts of a set sorted by resource id, so the profiles take the locks of the same set in one order.
- A liveness lock per instance; `purgeDead` and every `tryBook` and `elsewhere` take the liveness lock of each instance with rows and remove the rows of the instances whose lock they get.
- Pass `describeMachineLocksContract` and `describeLeasesAcrossProfiles` with two in-process instances over one directory, where `kill` closes an instance's connections; a test of its own kills a real child process that holds the locks and checks that another process gets them.
- The instance id is a random id that the lock directory makes per process; the registry keeps its own id private. The factory reaches the profile id, the pid and the data directory.
- Measure the cost of `elsewhere` per call, since `fits` calls it for every part on every pump.
- Not in the step: leases on another machine (5.13, second bullet).

## Seams for the next builders

- w-leases: replace the stub `main/modules/coord.ts`; call `resourceRemoved` in the same step as the removal of a definition (the lease service ends an orphaned lease on its own too, but only at the sweep or the holder's next call); pass `describeLeaseStress` as well as the contract; run migration 1 of module `coord`, which holds the message tables too, before it calls either factory; a session-backed lease service that passes `describeLeaseServiceContract` (the harness takes `machine` and `clock`); `CoordSessions.info` already maps `statusSince` and the `Stop` count of PTY sessions (`SessionInfo`); stream-json sessions fill no count, so w-leases forwards the `background_tasks` runtime event in `main/modules/coord.ts`, reading `SwarmModuleService.runtime` and keeping the latest count per session (section 7 of 0050); until then swarm agents count no background task; the `Measurer` polls (`diskPollSeconds`, `dockerPollSeconds`); `ResourceSource` from the stored definitions; the handlers in `core/coord/leases/createLeaseHandlers.ts` (deps `leases`, `resources`, `settings`); the wait and floor alerts; `pruneTrustedSenders` when a leaf is removed.
- w-messages: the handlers in `core/coord/messages/createMessageHandlers.ts` (deps `messages`, `settings`); a stored message service returned by `createMessageService` that passes `describeMessageServiceContract`; `main/modules/coordFacts.ts`, which already gives the title, the status, the leaf and the folder test and receives `swarm` and `tasks`: the parent session comes from the task starts (`startedBy`), and `MessageFacts.swarm` from the swarm service (`callerSessionId`, the agents, the definition's `messaging`); `renderMessageRead` makes the result text.
- w-lockdir: the port above, returned by `createMachineLocks`; the module already calls it.
- w-coord-ui: the renderer stubs, `phaseCoord.mjs`; `coord-pane` is the test id of the pane.
- i-coord: the launch setting of amendment 4 in `launchSettings`, with `coord.cliCrossSession` carried by `PtySessionService` and `main/modules/session.ts`; the denied read of `<app root>/coord/` in `srtSettings.ts`; `coord` passed to `reviewModule.init` (`main/modules.ts`, `main/modules/review.ts`); the check executor books through `Services.coord.appLeases` as `review-check`; `review.checkDiskMiB`; the module graph test's `not_built` cases change once the handlers exist.

## Files touched

- New: `app/src/core/coord/**` (with `messages/createMessageService.ts` and `lockdir/createMachineLocks.ts`), `app/src/main/modules/coord.ts`, `app/src/main/modules/coordFacts.ts`, `app/src/main/modules/coordModuleGraph.test.ts`, `app/src/renderer/panes/coord/{CoordinationPane.tsx,coordStubs.test.ts}`, `app/src/renderer/panes/tree/LeaseChip.tsx`, `app/src/renderer/panes/settings/ResourcesSection.tsx`, `app/scripts/lib/visual/phaseCoord.mjs`, this note.
- Edited: `app/src/core/swarm/{definition.ts,definition.test.ts,manager/inputs.ts}`, `app/src/core/events/index.ts`, `app/src/core/profile/{types,schemas}.ts`, `app/src/core/blocks/firstParty.ts`, `app/src/main/{context.ts,modules.ts}`, `app/src/main/modules/m3Modules.test.ts`, `app/src/renderer/panes/{paneComponents.tsx,tree/leafDecorations.tsx}`, `app/src/renderer/dialogs/SettingsPanel.tsx`, `app/src/renderer/ui/icons.ts`, `app/src/renderer/layout/{tabModel.ts,tabModel.test.ts}`, `app/src/core/session/{types.ts,PtySessionService.ts,PtySessionHttpHooks.test.ts}`, `app/scripts/{visual-check.mjs,mutation-checks.mjs}`, `app/vitest.config.ts`, `docs/parity.md`, `docs/blocks.md` (generated by `pnpm blocks-docs`), `docs/decisions/{0021,0022,0037,0040,0041,0043,0047,0050}-*.md`.
