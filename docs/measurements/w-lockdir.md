# Machine lock directory (w-lockdir)

End: 2026-12-06

The lock directory that the profiles of one machine share, of record 0050: the w-lockdir row of section 7, section 5.13 and
amendment 3 of section 14 with its rows, against the port `core/coord/machineLocks.ts` and probe M10 (P89).

## Built

- `lockdir/SqliteMachineLocks.ts`: the `MachineLocks` port over `node:sqlite` in one directory, `<app root>/coord/` (mode 0700, every file 0600).
  - `lock-<resource id>.sqlite`, one per exclusive resource: a lock is a `BEGIN EXCLUSIVE` transaction held open on its own connection with busy timeout 0, so another process is refused at once and the operating system ends the transaction when the holder dies (M10). Two instances of one process are refused as well, since SQLite checks the locks of all connections of a process. Lock files are never removed: a holder of a removed file and a holder of its new file would both hold the lock.
  - `live-<instance id>.sqlite`: the liveness lock of an instance, an empty file (no table, so nothing is written) held in a `BEGIN EXCLUSIVE` transaction for the instance's life. On Linux SQLite keeps an empty `-journal` beside it (and beside a held lock file) while the transaction is open; a close removes it, and after a kill the purge removes it with the liveness file. A probe is a read-only connection, kept open per other instance, that reads `PRAGMA user_version` with busy timeout 0. Dead means only: the file is missing (`lstat` answers ENOENT), or the read succeeds. A busy read is alive, and so is every other failure (no descriptor left, a file that cannot be opened, an I/O error): it goes to `onError` and the file stays. `user_version` compiles without the schema, so the statement is prepared once even while the owner holds the file. At most once a second, at the start of a call, an instance checks that its own liveness file is still there with the same inode; if not, it takes a new one and tells `onError`.
  - `ledger.sqlite` (WAL, `synchronous = NORMAL`, `application_id` "AGLD"): one table `machine_entries` with a row per counted booking, per waiting marker and per lock, each with the resource id, the kind, the amount, the outstanding amount, the profile id, the instance id, the pid, the expiry and, for a marker, the queue time; nothing else. The metadata row of a lock is written after the lock is taken and deleted before it is let go.
  - The purge: `tryBook` (inside its `BEGIN IMMEDIATE` transaction, before `fits` sees the sums), `elsewhere`, `waitsAhead` and `purgeDead` probe every other instance that has rows and delete the rows of the dead ones, then remove their liveness files and any `-journal` beside them. When the delete cannot be written (the ledger is busy), `elsewhere` and `waitsAhead` leave the dead ids out of their reads (`instance_id NOT IN (SELECT value FROM json_each(?))`). `entries()` does not purge, so the stress can see a service that forgets to. At open, a liveness file older than a minute whose lock is free is removed (an instance that died without rows); a younger one may belong to an instance that is starting and stays.
  - The bound on waits: `STALL_BUDGET_MS` (1,500 ms) per episode, `TRY_WAIT_MS` (100 ms) as the busy timeout of one try. The episode starts at the first busy try and ends at the next write that succeeds; once the budget is spent every try uses busy timeout 0, so a frozen process costs one budget in all, not one per call. Then:
    - `tryLock` closes its lock connection and answers `undefined` (also when the row insert fails for another reason, which goes to `onError`); `tryBook` answers `undefined`.
    - `markWaiting` answers its handle at once; a marker that could not be written is kept and inserted at a later call. `clear` of a marker not yet written drops it.
    - `clear` and `release` free the file lock at once (`afterRelease` runs in a `finally`); a delete that could not be written goes to a pending list.
    - Every later call starts with one try of busy timeout 0 that writes the pending markers and deletes in one transaction.
    - `dispose` makes that one try, one more for the delete of its own rows (a failure goes to `onError` and the rows wait for the purge of another instance), then closes everything.
    - A read that meets a busy ledger answers cautiously: `elsewhere` answers held, waiting and infinite amounts, `waitsAhead` answers true.
    - `setOutstanding` and `setExpiry` use busy timeout 0 and answer `busy`.
    Within one process two instances never meet a busy ledger, since no ledger transaction stays open across calls.
  - Files are never opened with `fs`: closing any descriptor of a file ends every POSIX lock that the process holds on it, those of SQLite's connections included. SQLite creates the files and the code narrows their mode with `chmod`.
  - `abandon()` closes every connection and leaves the rows and the liveness file, as the death of the process does. It is what the in-process harnesses call for `kill`.
  - A ledger path that holds a database of another kind (an `application_id` that is not ours, or tables other than `machine_entries`) is refused and left as it was. A lock directory, a lock file or a liveness file that is a symbolic link is refused. Resource ids and instance ids are checked before they become file names.
  - The file imports node modules and types only, so a child process of the tests loads it with `--experimental-strip-types`.
- `lockdir/createMachineLocks.ts`: `createMachineLocks` opens `SqliteMachineLocks` at `machineLockDirectory(profile.root)` with the profile id, a random instance id per call (one call per profile process) and `process.pid`. Without a profile it returns `NO_MACHINE_LOCKS`. A directory that cannot be opened (it overlaps the data directory, a file of another kind holds the ledger's place, the disk refuses) leaves the profile alone on the machine with a warning through the optional `onError` dep (default `console.warn`); the app starts either way. `machineLockDirectory(root)` is also what `main/modules/session.ts` passes to the isolation providers for the denied read of srt sessions (`i-coord-launch.md`).
- Test support: `lockdir/lockdirTestKit.ts` (temporary lock directories, instances of one process, a child node process that loads the directory from its source and prints lines), excluded from coverage.

## Tests

- `SqliteMachineLocks.test.ts`: `describeMachineLocksContract` over two in-process instances (`kill` is `abandon`); the modes of the directory and its files, an existing 0755 directory narrowed; resource ids and instance ids that are not ones; a second instance with an id that a live one holds; a symbolic link as the directory; the liveness files (removed at a stop in order, removed with a purge, the old and young stray files, a live old one kept, a dangling entry skipped); the probe of an instance that stopped in order is dropped; the busy answers of `setOutstanding` and `setExpiry` for ledger and lock rows while another connection holds the ledger, in under 50 ms, and the writes after; the outstanding amount kept between none and the amount; a child process that holds the ledger for 600 ms while a marker waits through several tries and is written in the call; a ledger held for long: one budget in all, then every call at once (a refused lock with its file lock let go, no booking, the markers and deletes kept and written at the next call, the rows of a dead instance left out of the reads), a marker cleared before it was written, `dispose` within the budget, a busy read answered cautiously; injected failures (triggers that fail an insert or a delete): the file lock let go when its row cannot be written, a release that frees its lock and deletes its row later, a marker kept for a later call; a liveness file that cannot be read counts as alive and stays; an empty liveness file and no journal, the journal of a dead instance removed; a new liveness file when its own is gone; symbolic links in place of a lock file or a liveness file; `dispose` frees the locks and a held lock is refused in under 50 ms; a damaged lock file; a check that throws inside a booking; rows of an instance id with no liveness file and of an id that is a path, purged without touching the file outside; a stopped instance answers nothing; `createMachineLocks`: alone without a profile, the directory beside the profiles shared by two profiles with random ids, nothing in the data directory, a profile database at the ledger's path left untouched while the profile runs alone, the ledger mark, a profile named `coord`, overlapping directories, a file in the directory's place, the default warning.
- `SqliteMachineLocks.death.test.ts` sends SIGKILL, SIGSTOP and SIGCONT to its own child processes, each by its pid, and runs in `pnpm test` and in CI. A child holds a lock, a booking and a marker; the parent sees them, kills the child, takes the lock at the first call, in less than one budget (`STALL_BUDGET_MS`), and finds the rows and the liveness file gone. A second case: one child holds the lock, a second child is refused, the first is killed, the second gets the lock (both children are killed in a `finally`). A third case: a child holds the ledger and is stopped with SIGSTOP for `STOPPED_MS` (six budgets); the first call waits less than `SLOW_RUNNER_MS` (three budgets), a 10 ms timer of the main thread stalls less than `SLOW_RUNNER_MS`, not for as long as the child is stopped, later calls answer within half a budget, and after SIGCONT the marker is written. The child scripts keep their instance in a timer: a connection that the garbage collector closes lets its lock go.
- `machineLeases.test.ts`: `describeLeasesAcrossProfiles` over two `InMemoryLeaseService`s of one process on one SQLite directory, with random instance ids; the contract advances the fake clock by a second in two cases, so their result does not depend on the order of the random ids.
- `machineLeases.stress.test.ts`: `describeLeaseStress` over the same wiring; each sequence gets a directory of its own, and the directory and connections of a sequence go when the next starts.

## Cost of `elsewhere`

Measured on the host with a scratch script (Node 22.22.3, macOS, while container runs of other builders went on), 20,000 calls each over 12 resources, the other instances holding a lock, six bookings and four markers each:

| Other live instances | Rows | `elsewhere` | `waitsAhead` | `tryBook` and release | `markWaiting` and clear |
|---|---|---|---|---|---|
| none | 4 | 4.8 µs | 3.3 µs | 95 µs | 77 µs |
| 2 | 26 | 23.8 µs | 21.5 µs | 98 µs | 74 µs |
| 5 | 58 | 48.5 µs | 41.3 µs | 141 µs | 78 µs |

A call costs about 5 µs plus about 9 µs per other live instance, which is the probe of its liveness file. A failed `tryLock` costs about 35 to 45 µs, a lock taken and let go about 300 µs (a connection opened and closed). A pump that checks 20 parts with two other profiles spends about half a millisecond in `elsewhere`, which a pump can carry. If many profiles run at once, the port could let a pump purge once and then read without purging (`elsewhere(resourceId, { purge: false })` or a `snapshot()` per pump); that is not built.

## Lease stress

Default run (seeds 31 and 34, 150 sequences each, both weight sets) over the SQLite directory: passes, about 20 s on the host and in the container (the in-memory directory takes a few seconds).

Long run in the container (`AGIDE_STRESS_SEEDS=11,22,33,303,101,202,404`, `AGIDE_STRESS_SEQUENCES=30000`, `AGIDE_STRESS_WEIGHTS=focused`, `machineLeases.stress.test.ts`): exit 0, every seed passed with no invariant failure, in 12,731 s (about 3.5 hours; a seed took 1,206 to 2,825 s while the container also ran the runs of other builders).

Short run in the container (`AGIDE_STRESS_SEEDS=55,66,77`, `AGIDE_STRESS_SEQUENCES=2000`, both weight sets): exit 0, every seed passed, 311 s.

## Other measurements

All in the container:

- A multi-process checker, seeds 707 and 808, 5 processes, 3,000 steps each: no failure. Seed 707: 14,956 steps, 79 kills sent (77 landed), 155 processes in all; seed 808: 14,963 steps, 75 kills sent (74 landed), 145 processes; at most 6 of 6 booked; no rows left. It reported 14 and 10 stray liveness files at its end, not checked further: most likely files of killed processes that held no rows, which a later open removes once they are a minute old.
- With the descriptors of the process exhausted (EMFILE), a holder of 4 of 6 stays alive to the prober and no booking of 4 more goes through, with an `onError` message.
- A ledger held by a process stopped with SIGSTOP for 5 s cost a marker 1,617 ms, the largest gap of a 10 ms timer was 1,620 ms, and a clear after it took 0.1 ms.

## Where the build differs from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Ledger databases | one ledger database per counted resource (the first form of 5.13) | one ledger database for every resource, which also holds the waiting markers and the lock rows; section 5.13 and section 7 say so | one purge and one read per call |
| A profile without a profile id (tests) | not stated | `NO_MACHINE_LOCKS` | the module has no app root then |
| A lock directory that cannot be opened | not stated | the profile runs alone with a warning (`onError`, default `console.warn`) | a broken directory must not stop the app |
| `MachineLocksDeps` | `profile`, `dataDir` | adds the optional `onError`; `dataDir` refuses a lock directory that overlaps the data directory | the module passes nothing and gets `console.warn`; the profile database never lies in the lock directory |
| Writes of the lock directory | always complete | one budget of about 1.5 s per episode, then at once; markers and deletes left for a later call; section 14 says so | a stopped process must not freeze the other profiles |
| Stray liveness files | not stated | removed at open when older than a minute and free | instances that die with no rows would leave them |

## Mutation entries

The w-lockdir entries are in `scripts/mutation-checks.mjs` under the comment `w-lockdir`, with the test lists `W_LOCKDIR` and `W_LOCKDIR_ALL`; `pnpm mutation 'w-lockdir '` runs them. `W_LOCKDIR_ALL` adds `machineLeases.test.ts` and the death test, which signals only its own children, each by its pid, so these entries run on the host as well as in a container. The `finally` around `afterRelease` has no entry: `deleteRow` catches every error of the write, so only a throwing `onError` reaches it, and the mutant is equivalent for every other case.

## Coverage

Measured in the container with `docker-suite.sh --coverage --coverage.include='src/core/coord/lockdir/**'` on `src/core/coord/lockdir`, with the test kit and the test files excluded (the stress test runs in the measurement):

| Path | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `src/core/coord/lockdir` | 100 | 99 | 100 | 100 |
| `SqliteMachineLocks.ts` | 100 | 98.9 | 100 | 100 |
| `createMachineLocks.ts` | 100 | 100 | 100 | 100 |

The one branch left is the rollback guard of a write transaction when SQLite has already ended the transaction itself. The directory falls under the threshold `'src/core/coord/**'` (statements 96, branches 90, functions 98, lines 99) and has no line of its own; `lockdirTestKit.ts` is in the coverage exclusions. The figures were taken before the last fixes of the review of this step, which added a test for each branch they wrote; a coverage run after those fixes is still to be made.

## Gate

| Command | Result |
|---|---|
| `pnpm typecheck` | exit 0 |
| `hygiene.sh` | exit 0, nothing in the files of this step |
| host vitest: `SqliteMachineLocks.test.ts`, `machineLeases.test.ts`, `machineLeases.stress.test.ts`, `InMemoryMachineLocks.test.ts`, `src/core/coord/leases` | exit 0, all passed |
| container: `docker-suite.sh src/core/coord/lockdir src/core/coord/leases` | all passed |
| mutations with `docker-mutate.sh`, one at a time | every entry killed |

## Open points

- A banner for a profile that runs alone: today `NO_MACHINE_LOCKS` with a warning in the log only (section 5.13 of 0050).
- A check of the file system type: the directory must lie on a local disk, since a network file system may not keep the locks; nothing checks it today (section 5.13 of 0050).
- While a budget is spent, a marker that could not be written is not seen by other profiles, so they may go first for that moment; and a row whose delete waits makes them more cautious. Both end at the first call after the ledger is free.
- `elsewhere().held` reads the committed lock rows. A holder that died shows as held until a purge, which `elsewhere` itself runs first, so the answer is never stale for a dead process; a live process between taking a lock and writing its row shows as free for that moment and `tryLock` still refuses.
- A coverage run of `core/coord/lockdir` on the current code.

## Seams

- Every call of the port is synchronous. While another profile holds the ledger, the calls of one episode wait at most `STALL_BUDGET_MS` (1.5 s) in all, one try at most `TRY_WAIT_MS` (100 ms), and then answer at once. `tryLock` and `tryBook` may then answer `undefined` for a free resource, and `elsewhere` answers cautiously, so the request waits in its queue until a later pump.
- The lease service calls `machine.dispose()` when it stops, as `InMemoryLeaseService.dispose` does.
- A process that holds an instance must keep it reachable: a connection that the garbage collector closes lets its lock go. The lease service holds its instance for the profile's life.
- The lock directory makes no request to any server and reads nothing outside `<app root>/coord/`.
