# Coordination with sessions, isolation and review (i-coord, part 1)

The launch setting of amendment 4 of 0050, the denied read of the lock directory for srt sessions, the booking of free disk by
the check executor, and the real-Claude script.

## Built

### The launch setting

`launchSettings` in `core/session/launchArgs.ts` adds `crossSessionInbound: "refuse"` and the deny rule `ListAgents` while the launch input's `cliCrossSession` is not true. The deny list is built in one place: the deny rules of the app root, then the contributed deny rules, then `ListAgents`. The contributed `ask` and `allow` rules and every other key pass through. `crossSessionInbound` is written after the contributed keys, so a launch contribution cannot reopen the channel while the setting is off. `SendMessage` is not denied.

That a deny rule wins over an allow rule and over `--allowedTools` is assumed from the CLI's permission model and not measured here; no record or note in the repository states it.

Every Claude launch of a session goes through `PtySessionService.launch` and from there through `launchSettings`: PTY sessions, the stream-json runtime of swarm workers and reviewers, and task sessions. So one code path applies the rule to all of them. `PtySessionService` takes the option `cliCrossSession`, a function it calls at each launch; `main/modules/session.ts` passes one that reads `coord.cliCrossSession` from the profile settings through `resolveCoordSettings`. A changed profile setting applies to the sessions started after the change; a running session keeps the settings it was started with.

The summary helper (`summaryArgs` in `core/summary/summaryPrompt.ts`) runs `claude -p` with no tools and no session the user sees, but a print-mode process can receive messages of other sessions while it runs, and what it receives would enter the summary. Its `--settings` always carries `crossSessionInbound: "refuse"` beside `disableAllHooks`; the profile switch does not apply to it, since it is no session of the profile. The login of `claudeLogin` runs `claude auth` and starts no session.

### The denied read of the lock directory

`buildSrtSettings` takes the option `machineLockDirectory` and adds it to `denyRead` in both spellings. The resolved spelling comes from the resolved parent directory with `coord` appended, as for the database files, so an app root below a link (such as `/var` and `/private/var`) is covered before the directory exists. `SrtProvider` and `createIsolationProviders` carry the option. `main/modules/session.ts`, which creates the isolation providers, passes `machineLockDirectory(appRoot)`, so `<app root>/coord/` is denied for every srt session of every profile, that of the session's own profile included. A session of the local provider is kept from the directory by the deny rules of its file tools only; without a sandbox it runs as the user and can read and write the directory.

### The booking of free disk by a check

`review.checkDiskMiB` is a review setting: whole MiB from 1 up to `DISK_HOME_MAX_AMOUNT_MIB` (the most one lease of `disk-home` may reserve), default 2,048.

`ProcessCheckExecutor` takes two optional dependencies: `leases` (the `AppLeases` of the coord service) and `diskMiB`. A check run first takes its slot of `maxConcurrentChecks`, then the policy check, then acquires `disk-home` for `diskMiB` MiB as `review-check`. The booking covers the base check and the checkpoint check of the run and is released in a `finally` once the run and its cleanup are done: passed, failed, timed out, cancelled or thrown.

The request has its own abort signal, which a cancel of the check aborts only while the request waits. Once granted, a cancel or the quit stops the run's processes, and the lease ends only after the checkout, the temporary directory and the clones of the run are removed, so the next holder does not get the disk while they are still on it.

The reading of the setting and the request sit inside the guard of the booking. An error of the lease service (the lock directory cannot be read, for example) ends the run `not_run` with a fixed text that carries no error text, and the slot is freed.

While the run waits for the disk, the changeset's check status stays `checking`, as for a run that waits for a slot. The wait shows in the Resources pane as a `review-check` request on `disk-home`, and in the wait alert after `waitAlertMinutes`. The wait alert does not fire while `disk-home` is paused: the lease service holds the request back, and the alerts skip held-back requests. The check keeps its slot during the wait, so the review queue waits with it. After a wait the check log starts with a line that says how long the check waited and for how much disk.

The wait ends in every case:

- The grant: the check runs.
- A cancel of the check: the request leaves the queue and the run ends as cancelled.
- The lease service ends the request (a release in the Resources pane, the removal or switch-off of the resource, the app stopping): the run ends `not_run`, with a text that names these ends without picking one.
- `disk-home` is switched off before the run asks: the run goes ahead without a booking, as without a coord service.

A lease revoked while the check runs does not stop the check; it ends as it would, and the release at its end is a no-op.

`main/modules/review.ts` takes `coord` (only `appLeases`) and passes it with `diskMiB` to the executor. `main/modules.ts` hands `coord` to `reviewModule.init`; the coord module is initialised after swarm and before review. Without a coord service the executor runs as before.

The test of the review module for the booking does not assert that the check passed, since in the container the check of that setup ends `not_run` for the same reason as the known container failures of the file; it asserts the request, its amount, the wait and the release. The test without a coord service builds the module graph with a coord module whose service is left out, and asserts that the check ended and that the lease service saw no request.

### The real-Claude script

`scripts/e2e-real-coord.mjs`, started with `pnpm e2e:real-coord` (build, then the script). It starts the built app with a profile root in a temporary folder and PTY sessions in the shared folder `agide-smoke-cwd` of the real scripts: A with the default setting and B started after `coord.cliCrossSession` is turned on. The CLI runs with `--model haiku --max-budget-usd 0.25 --strict-mcp-config`; the CLI applies `--max-budget-usd` to print mode only (its `--help`, version 2.1.337), so the PTY sessions of the real scripts run without a budget cap, and the prompts keep them short. The sessions use the user's Claude config folder, so their transcripts, B's listing of the user's other sessions among them, stay in the user's `~/.claude/projects`.

Dialogs are accepted for the coordination tools the prompts name (`resource_acquire`, `resource_release`, `resource_lease_status`, `message_send`, `message_read`) and the CLI's agent and message tools; others are refused. The script prints of the listing only the lines of its own folder. The app is started inside the guarded block, and a failed close does not skip the removal of the scratch folders.

- (a) the launch settings of A carry `crossSessionInbound: "refuse"` and `ListAgents` beside the existing deny rules and hooks; B's carry neither.
- (b) in A, a ToolSearch answers without offering `ListAgents` (or a `ListAgents` call fails), and `SendMessage` to A's own subagent works. A run where A never looked for `ListAgents` fails with a message that says so.
- (d) in B, `ListAgents` answers.
- (c) the CLI names other sessions by the name in its listing (the folder name, a short number and a tag), not by session id. The script reads A's name from B's own listing: the entry that is not B's own line ("This session is …") and whose name starts with the name of the script's folder. Only the script's sessions run in that folder; when the listing shows more or fewer than one such entry, the check fails and says how many. B gets the exact name in its prompt, so the model chooses no target, and `input.to` must equal it; a name the CLI does not know is tried once more without its tag. B's result is kept as it is. A's transcript and screen must not show the nonce after a bounded wait (45 s). As the control, A is closed, A2 starts with the channel open and no prompt (its transcript path comes with SessionStart), B lists the sessions, the script takes A2's name the same way and B sends a nonce to it; A2's transcript must show it. (c) passes only when the control passes and A was not reached; a failed control or a reached A fails (c) with a `why` that says which. The result of the refusing half is kept before the control runs, and an error of the control ends only the control.
- (e) A acquires an exclusive user-defined resource, B's acquire queues, A releases with `resource_release`, B is told and holds the lease; A sends B a message whose body tries to forge the untrusted-data block, and B reads it.

The transcript reader skips the `api-request-blob` rows, which repeat the earlier `tool_use` parts after their results.

## Real Claude

Runs of the script with sends by the listed name, CLI 2.1.337, model Haiku:

| Check | Run 1 | Run 2 |
|---|---|---|
| ok, seconds | false, 314.4 | false, 254.3 |
| (a) launch settings | pass, 3.9 s | pass, 1.7 s |
| (b) ListAgents denied, subagent messaging | pass, 13.7 s | pass, 12.1 s |
| (d) listing with the setting on | pass, 5.8 s | pass, 5.8 s |
| (c) refusing session unreachable | no delivery: one send of B, the full 45-second wait without the nonce reaching A; the run then stopped in the control (A2's first prompt did not end within the step limit) | pass: refusing half 53.8 s, control 15.3 s |
| (e) coordination tools | pass, 46.8 s | FAIL, 160.6 s on the message half |

No permission dialog and no trust dialog appeared in any run.

Run 2 in detail:

- (d) the lines of the script's folder: "This session is agide-smoke-cwd-b5 [f04111] — the name other sessions use to message it ..." and "agide-smoke-cwd-a9 [e9bccd] · interactive · idle · started 17s ago" (A, the refusing session, listed with no mark).
- (c), the refusing half (53.8 s, the 45-second wait included): one entry of the folder besides B, `agide-smoke-cwd-a9 [e9bccd]`. B's `SendMessage` with `to` set to exactly that name answered `{"success":true,"message":"“Automated probe to agide-smoke-cwd-a9” → agide-smoke-cwd-a9 (another Claude session on this machine; in that session's inbox, not yet read by its Claude — a [Cross-session delivery notice] follows if that session holds it (usually a different permission mode) or refuses i` (cut at 300 characters). The nonce did not appear in A's transcript or on its screen within 45 seconds: A was not reached.
- (c), the control (15.3 s): A2 listed as `agide-smoke-cwd-f9 [101155]`, the one entry besides B once A was closed. B's send to that exact name answered the same kind of text, `{"success":true,"message":"“Automated probe to agide-smoke-cwd-f9” → agide-smoke-cwd-f9 (another Claude session on this machine; in that session's inbox, not yet read by its Claude — ...`, and the nonce appeared in A2's transcript.
- (e): the lease half passed. The message half failed: A answered both send prompts without a `message_send` call, so B had nothing to read.

An earlier run of the script, which sent the probe of (c) by session id, in detail for (a), (b) and (e):

- (a) A: `crossSessionInbound` refuse, `ListAgents` denied, the app root denied, hooks present. B: none of the two, the app root denied, hooks present. `SendMessage` denied in neither.
- (b) tools of A: ToolSearch, Agent, ToolSearch, SendMessage. ToolSearch for `ListAgents`: "No matching deferred tools found". SendMessage to the subagent: `success: true`, "Message queued for delivery to <agent id> at its next tool round".
- (e) A's `message_send` answered `delivered` for B; B read the message after its notice; the text starts with the preamble, the block has its nonce, the forged closing tag is inside the block, and the file named in the body is still there.

A send by session id, which earlier runs of the script tried, answers `{"success":false,"message":"No agent named '<session id>' is reachable.\nUse ListAgents to see everyone you can message."}` for a refusing and an open session alike, so it shows nothing about the refusal; the script sends by the listed name.

What the runs show, with CLI 2.1.337: the CLI lists a session launched with `crossSessionInbound: "refuse"` like any other, with no mark, and a `SendMessage` to its listed name succeeds for the sender, but the message does not arrive at the refusing session (two runs with no delivery); the same send to an open session reaches it (one run with a passing control). The sender's result says that a delivery notice follows when the receiver holds or refuses the message; the script does not read that notice. The message half of (e) depends on the model calling `message_send`: it passed in run 1 and in earlier runs of the script, and failed in run 2, where the model answered without the call.

## Decisions

- The summary helper refuses the messages of other sessions at every run, whatever the profile setting.
- The check status while a check waits for disk stays `checking`; the record names no status for the wait.
- A request that the lease service ends before the grant ends the run `not_run`; a resource that is switched off before the run asks lets the run go ahead unbooked; an error of the lease service ends the run `not_run` with a fixed text.
- One booking per run covers the base and the checkpoint check, taken after the run's slot, so a check that waits for disk holds its slot.
- A cancel withdraws a waiting request at once; a granted booking is released after the run's cleanup.

## Mutation entries

The entries of this note are in `scripts/mutation-checks.mjs` under the comment `i-coord launch`. Their names start with `i-coord launch:`, `i-coord srt:`, `i-coord check:`, `i-coord review:`, `i-coord modules:`, `i-coord settings:` and `i-coord summary:`, and they name their tests inline, some with a vitest `-t` filter. `pnpm mutation 'i-coord '` runs them with the entries of the other i-coord notes, and a fragment such as `pnpm mutation 'i-coord check'` runs a part. The `i-coord check` entries run the free disk tests of `ProcessCheckExecutor.test.ts`, which end a running check at its timeout and at a cancel, so the app signals the processes of the check: on a desktop session, run them in a container or as another user where you can.

## Coverage

No source file of its own; the tests and the script are new files. No coverage line.

## Verification

| Check | Result |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm check:colours` | exit 0 |
| `hygiene.sh` | exit 0; only the existing `example.invalid` addresses |
| `pnpm exec electron-vite build` | exit 0 |
| Host: launchArgs, launchContributions, settings, summaryEnv, the session and review module tests | exit 0, all pass |
| Container: `src/core/session src/core/isolation src/core/review src/core/summary src/main/modules/review.test.ts src/main/modules/session.test.ts` | only the known failures: agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep and the review module, the same tests as at HEAD for the files of this part; launchContributions, hostToolsGuard, summaryEnv and the new tests pass |

## Open points

- The refusal by name rests on two runs with no delivery and one passing control; a second run with a passing control would make it firmer.
- The CLI lists a refusing session with no mark, and a send to its listed name succeeds for the sender; the message does not arrive. The sender cannot tell, and no agent-side check can find a refusing session by its listing.
- The delivery notice that the CLI says follows a refused message was not read by the script.
- The message half of (e) fails when the model does not call `message_send`; a retry of the prompt is in the script and did not help in run 2.
- The wait for disk shows no status of its own on the changeset; if the review pane should say "waiting for disk", that is renderer work.
