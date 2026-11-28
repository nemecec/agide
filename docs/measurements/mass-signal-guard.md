# Mass signal incident and the guard on signals

Date: 2026-11-28

## What happened

A full run of the unit tests with coverage, started with a `PATH` that held only a link named `node` and no system directory, was followed about 46 seconds later by a SIGTERM to almost every process of the user on that Mac. The launchd log named signal 15 for several of them. The machine did not reboot and no logout was logged. That pattern is `kill(-1, SIGTERM)`: only a signal to pid -1 reaches applications that launchd started separately. The runs before it, also with the system directories on the `PATH`, did not cause it.

The line that sent the signal is not found. The tests send signals on purpose (to themselves, to their own group and to their parent) and run real processes, and no source file holds a literal -1.

## What changed

- `core/isolation/safeSignal.ts` is the one place that sends a signal to a pid or to the group a leader leads. A number sends only when it is an integer above 1. 0 (the caller's group), 1 (launchd), -1 (every process of the user), a fraction, NaN and a non-number send nothing.
- Every site of the app that sent `-pid` or a computed pid now uses it: the agent runtime, the swarm manager's termination of an orphan, the check's process runner and the sweep of processes that a check left, the srt and container providers, the fake provider and the test launcher helper. The stand-in script of the fake srt has the same condition inline, as `swarm/fixtures/standIn.mjs` already had.
- `core/isolation/refuseMassSignals.setup.ts` runs in every test process (`setupFiles` of vitest) and wraps `process.kill`: a signal other than 0 to 0, 1, -1 or a non-pid throws. Signal 0 only probes and goes through; a signal that is left out is SIGTERM in Node and is refused for those targets.
- Tests: `safeSignal.test.ts`, `refuseMassSignals.test.ts` and `swarm/manager/systemProcessesPid.test.ts`. They replace `process.kill` or inject a stand-in first, so that a defect in the guard cannot send a real signal. Mutation entries with the prefix `mass-signal ` break each condition.

## Limits

The wrapper guards `process.kill` of the test process, not `process._kill`, which no code calls. A shell or program that a test starts sends its own signals (`kill -TERM 0`, `kill -7 $PPID`) and is not covered. The guard on pid 1 closes one way to reach -1; it is not shown to be the way that happened.

A Seatbelt profile with `(deny signal)` and `(allow signal (target self))` stops signals to other processes, and a probe with SIGCONT confirmed it. It also stops the group kills of grandchildren that the signal tests rely on, so it is not a wrapper for the whole suite. It is a way to run one suspect file safely.

## Rules for runs on a desktop session

- A `PATH` for a restricted run always keeps `/usr/bin:/bin:/usr/sbin:/sbin` after the directory that holds the `node` link.
- The suites that send signals (`core/isolation`, `core/review/capture`, `core/swarm`) run in a container or another user where that is possible, and on the desktop only after the guard above is in place.
- A group signal in new code goes through `safeSignal.ts`.
