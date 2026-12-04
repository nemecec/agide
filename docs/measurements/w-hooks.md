# Hook transport over HTTP, gate recorder and loopback entry (w-hooks)

Start: 2026-12-03 22:24:31 UTC
End: 2026-12-03 23:40:27 UTC

## Work

The worker step w-hooks of record 0043 (section 4.1, section 5), as amended by 0046 decision 1.

- `core/hooks/HttpHookEndpoint.ts`: the hook route `POST /hooks/<session>` on the app's MCP listener. It extends `InMemoryHookEndpoint`, so the rules of the contract (token per session, the path session, unknown events, the `UserPromptSubmit` reply wait, the first non-empty `PermissionRequest` reply) stay in one place. The socket adds: `Origin` and `Host` checked and the token compared in constant time on the headers, before the body is read (a wrong token gets 401 while the body is still open); a declared length above the limit gets 413 on the headers, a streamed body as soon as it passes the limit; non-POST gets 405; the listeners see the requests of a session in arrival order, even when an earlier body is slower to arrive; a body still open at the read deadline (`HOOK_BODY_WAIT_MS`, a few seconds after the headers) gets 408, so it holds back the later requests of its session no longer; an error answer to a request whose body is still open reads and drops the rest of the body up to that deadline, then closes the connection; a client that closes its request aborts the request's signal. The run of `describeHookEndpointContract` posts over a real socket (`HttpHookEndpoint.test.ts`).
- `core/mcp/requestGuard.ts` and `HttpAppMcpServer.ts`: the browser checks (`Origin`, `Host`) are shared by the MCP route and the hook route (`guardHookRequest`, `isHookRequest`); the server takes extra routes (`addRoute`) before its MCP guard and reports its port (`listeningPort`).
- `core/hooks/GateRecorder.ts`: `SessionGateRecorder` keeps the gate of each launch in memory (taken from the `gate.json` that the permissions contributor writes through the launch context) and computes the inspector's `agide_gate` record from the `PreToolUse` payload with the same `runGate` the command inspector uses. The record is the one the command inspector writes on the `inbox-dir` path (tested for each call of the inspector table). A payload's own `agide_gate` is dropped and replaced.
- `core/hooks/httpHookSettings.ts`: the `http` entries of the settings file (30 s, 10 s for `UserPromptSubmit`, the approval wait plus 60 s for `PermissionRequest`, no `onFailure`), the routing rule (`http` unless the profile chose `inbox-dir`, no endpoint serves the route, or the session is a Bash-sandbox session with `bashSandboxLoopback` off), the loopback entry in the form the build chose, and `readUserSandbox` (the user's own `sandbox.enabled` from `settings.json` of the profile's Claude directory or `~/.claude`). `core/hooks/hookSettingsView.ts`: the answer type of `hooks_settings`, shared by main and the renderer, with the facts of the next launch (`userSandbox`, `providerNetwork`) and `launchesBashSandbox`, the rule of the launch for a Bash-sandbox session.
- `core/session/launchArgs.ts`: `http` entries for every event except `SessionStart` and `SessionEnd`, which stay command hooks into the hook directory; a contribution never replaces an `http` entry; the loopback entry added to the sandbox of the contribution or, when only the user's settings turn the sandbox on, to a copy of the user's sandbox; `--settings` takes a file path.
- `core/session/PtySessionService.ts`: chooses the transport per launch, issues the hook grant with the MCP endpoint's host header, writes the settings into the 0600 session file `settings.json` under `http` (the token is in no argument and no variable), removes that file after the first `SessionStart` (as it does `mcp.json`), takes `http` requests of its sessions and drops payload files of other events than `SessionStart` and `SessionEnd` under `http`, feeds the gate recorder, and revokes the grant at exit, at a failed launch and at close.
- `core/isolation`: `hookDelivery` in `HostEnvironment.ts` and `FakeProvider.ts` follows the routing of the target; `Local`, `Srt` and `Container` providers list `http`.
- `core/permissions`: `inspectCommand.ts` writes no record file when the gate has no `inboxDir`; `launchContributor.ts` writes the gate without `inboxDir` under `http` and leaves the app's `http` `PreToolUse` entry in place; `policyBuilder.ts` exports `isBashSandboxed` and `withLoopbackEntry`.
- `main/modules/hooks.ts`: the `HttpHookEndpoint` on the MCP listener's port with its route, the gate recorder beside it (`gateRecorderOf`), the launch facts beside it (`provideHookLaunchFacts`), and the user commands `hooks_settings` and `hooks_settings_set` (UI only, not agent tools). `main/modules/session.ts` passes the endpoint, the profile's hook settings, the Bash-sandbox rule, the user's sandbox and the gate recorder to the session service, and gives the hooks module the facts of the next launch (the user's sandbox, the network capability of the profile's provider).
- `renderer/panes/settings/PermissionsSection.tsx`: the loopback row ("Let hooks reach Agide on 127.0.0.1", a `Switch` with the risk text of the form written), shown when the next launch of the profile is a Bash-sandbox session by the rule of the launch (`launchesBashSandbox` over the facts of `hooks_settings` and the edited Bash sandbox setting), saved with the section.
- `scripts/e2e-real-claude-hooks.mjs`: the real-CLI checks of 0046 decision 1 (below).
- The stand-ins of the CLI that the e2e specs and the visual check run (`e2e/fixtures/fake-claude-m3.mjs`, `src/core/agents/fixtures/fake-claude-agents.mjs`, `scripts/lib/visual/fakeClaude.mjs`) read `--settings` as a path or inline JSON and post the `http` entries through `src/core/hooks/fixtures/fakeHookClient.mjs` (fix round 1).

## Real-CLI checks (0046 decision 1)

Claude Code 2.1.336, Haiku, `--max-budget-usd 0.25`, an empty temporary working directory, `--setting-sources user`, `--strict-mcp-config`, one process at a time. The script starts the hook receiver and the probe listeners on loopback, writes the session's settings file with `http` entries and the Bash sandbox, and asks the model to run tagged `curl` commands: one through the sandbox proxy (`--noproxy ''`, since the sandbox sets `NO_PROXY` for localhost and 127.0.0.1) and one direct (`--noproxy '*'`). `-p` runs deny every permission prompt (`--permission-prompt-tool stdio`), so a sandbox network prompt shows as a denied request. Cost: about half a cent per `-p` run; a few cents in total. The TUI cases (`removal-tui`, `hold-tui`) run without `--max-budget-usd`, which the CLI takes only with `-p`; their cost is bounded by the single prompt each sends, a command that runs one `curl` or prints a line, after which the script types `/exit`.

| Case | Setup | Result |
|---|---|---|
| `port` | `allowedDomains: ["127.0.0.1:<receiver port>"]` | every hook arrived, no prompt; the sandboxed `curl` through the proxy reached the receiver port (200); the second listener's port was refused through the proxy (403 "Connection blocked by network allowlist") and by a direct connect (`curl` exit 7), also as `localhost:<port>` |
| `empty` | `allowedDomains: []` | `localhost:<port>` and `127.0.0.1:<port>` refused for both listeners; the hooks did not arrive, with no prompt |
| `host` | `allowedDomains: ["127.0.0.1"]` | every loopback port reached through the proxy; a direct connect still refused; `localhost` refused |
| `merge` | an `allowedDomains` entry in a second settings source (the project settings, as a stand-in for the user's) and one in `--settings` | the second source loaded, but its entry was not in effect: the list of `--settings` replaces the other source's list |
| `removal` (`-p`) and `removal-tui` | the `SessionStart` command hook deletes the settings file | later hooks still arrived (in the TUI more than 60 s later) |
| `hold-tui` | a `PermissionRequest` held 20 s, then 900 s, then allowed | the tool ran after the allow; with 900 s, `PermissionRequest` at +9.0 s and `PostToolUse` at +917.2 s |
| `app` (fix round 1) | the settings file as the app's `launchSettings` writes it (loaded from the sources through vite): command hooks into the hook directory for `SessionStart` and `SessionEnd`, the `http` entries with the app's timeouts, a contribution's `PreToolUse` command beside the `http` `PreToolUse` entry, the profile's Bash sandbox with the loopback entry `127.0.0.1:<receiver port>` | `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `Stop` arrived over `http`; payload files of the command hooks in the hook directory; the contribution's `PreToolUse` command ran; the sandboxed `curl` through the proxy reached the receiver port (200); no prompt; cost 0.005 USD |

Every check of 0043 section 4.1 holds, so the build writes the port form (`LOOPBACK_ENTRY_FORM = 'port'` in `httpHookSettings.ts`). Because the list of `--settings` replaces the user's list, the launch copies the user's sandbox into the settings file when only the user's settings turn the sandbox on. Because the CLI keeps its hooks after the file is gone, the session service removes `settings.json` after the first `SessionStart`, which takes the token off the disk.

Command: `node scripts/e2e-real-claude-hooks.mjs [port|empty|host|merge|removal|removal-tui|hold-tui|app ...]` (environment: `HOLD_SECONDS`, default 900; `WORK_ROOT`; `CLAUDE_BIN`). The script is outside the default test command.

## Differences from the record and the contracts

| Item | Record or contract | Built | Reason |
|---|---|---|---|
| `--settings` of `inbox-dir` sessions | the settings file | inline JSON as before; the file only under `http` | inline settings of `inbox-dir` hold no secret, and the fakes and probes of earlier milestones parse inline JSON |
| Routing on the hook target | `hookDelivery` decides from the profile setting | the session service decides (`hookRouting`) and passes `HookTarget & HookRouting`; `routingOf` reads it, `inbox-dir` for a target without routing | `HookTarget` (contract file `core/isolation/types.ts`) has no field for it; the environment has neither the profile settings nor the Bash-sandbox state |
| Transport in the launch context | not stated | `HookLaunchContext extends LaunchContext` with `hookTransport`; the permissions contributor reads it | `LaunchContext` (contract file) has no field for it |
| Gate recorder access | the hooks module | `gateRecorderOf(endpoint)` beside the module's endpoint | the module's service is the endpoint (contract of `main/modules.ts`) |
| Endpoint class | the real endpoint | `HttpHookEndpoint extends InMemoryHookEndpoint` | one implementation of the contract rules; the c-m6 module tests that expect an `InMemoryHookEndpoint` keep passing |
| User commands | not stated | `hooks_settings`, `hooks_settings_set` (UI only, `mcpExempt`) | the loopback row needs to read and store `hooks.bashSandboxLoopback` |
| Loopback entry of the user's sandbox | the launch reads `sandbox.enabled` | it also copies the user's `sandbox` object into the settings file and adds the entry | the `merge` check: the file's list replaces the user's |
| Settings file lifetime | not stated | removed after the first `SessionStart` | the `removal` checks; the token leaves the disk |
| Launch facts in `hooks_settings` | the loopback row shows for Bash-sandbox profiles | `hooks_settings` also reports `userSandbox` and `providerNetwork`; the session module provides them (`provideHookLaunchFacts`) | the row follows the rule of the launch: it shows for a sandbox that comes only from the user's settings and hides under srt, whose sessions are not Bash-sandbox sessions |
| Body of a hook request | not stated | a read deadline (`HOOK_BODY_WAIT_MS`) with 408; an error answer reads and drops an open body up to the deadline, then closes | a client that holds its body open held back every later hook of its session; closing at once reset clients that were still writing (the 413 tests were flaky on macOS for that reason) |

## Files outside my row that I touched

- `app/scripts/e2e-real-claude-hooks.mjs` (new): the real-CLI checks that 0046 decision 1 assigns to w-hooks. 0043 section 9 places them in `scripts/e2e-real-claude-ask.mjs`, which belongs to w-ask and needs the approval broker; a script of its own runs them without either.
- `app/src/core/session/fixtures/fake-claude.mjs`: takes `--settings` as a path or inline JSON and posts `http` entries in event order (test support of the session tests).
- `app/src/core/permissions/fixtures/fake-claude-gate.mjs`: the same for the permission tests.
- `docs/parity.md` is unchanged. It needs the rows of `hooks_settings` and `hooks_settings_set` when the integration regenerates it (`appModules.test.ts` fails until then).

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass (earlier runs showed type errors in renderer files of the siblings; they were gone at the last runs) |
| `vitest run src/core/hooks src/core/mcp src/renderer/panes/settings/PermissionsSection.test.ts` (host, explicit) | 11 files, 115 tests pass; `HttpHookEndpoint.test.ts` alone after the last tests: 28 pass |
| `vitest run src/core/permissions/inspectCommand.test.ts` (host) | pass. This file is under `core/permissions`, which is not in the list of host directories; it is a pure temporary-directory test. Every later run of `core/permissions` went through `docker-suite.sh` |
| `docker-suite.sh src/core/session src/core/permissions src/core/isolation src/core/hooks src/core/mcp src/main/modules` | the first run: `PtySessionHttpHooks.test.ts` failed (its fake CLI had no `FAKE_CLAUDE_RECORD`; fixed); the other failures were the known `core/isolation` files of HEAD, `main/modules/review.test.ts` (known), `appModules.test.ts` (parity, open question 3) and `m6Modules.test.ts` (open question 6) |
| `docker-suite.sh src/core/session/PtySessionHttpHooks.test.ts` | 12 tests pass |
| `docker-suite.sh src/core/isolation/hookDelivery.test.ts src/core/hooks src/core/session/PtySessionHttpHooks.test.ts src/main/modules/hooksModule.test.ts` | 8 files, 86 tests pass |
| `docker-suite.sh src/main/modules/hooksModule.test.ts src/main/modules/m6Modules.test.ts src/main/modules/m6ModuleGraph.test.ts` | `hooksModule` and `m6ModuleGraph` pass; `m6Modules` fails one test (open question 6) |
| `docker-suite.sh` (whole suite) | 446 files pass, 12 fail: the known files of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`); `appModules.test.ts` (`docs/parity.md` lacks the rows of the new commands, open question 3); `m6Modules.test.ts` (w-ask's `inbox_ask` is built, open question 6); `renderer/panes/TerminalPane.test.ts` (9 tests, a `TypeError` in w-access's `AccessGrantsChip.tsx`); `core/notes/markdown.test.ts` and `mdastFacts.test.ts` (time-ratio tests, under the load of the parallel runs of the siblings). None of them is in a file of this step |
| `docker-suite.sh --coverage` (my directories, the known `core/isolation` files of HEAD excluded) | 49 files, 758 tests pass; the rows are below. A first coverage run with those files had one more failure, `PtySessionProvider.test.ts` (the step list held a `removeSessionFile` of `mcp.json`): the removal after `SessionStart` is on HEAD and that test uses no hook endpoint, so it is an ordering race of the test, not of this step; it passed in every other run |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| Mutation entries below | every one KILLED |
| `node scripts/e2e-real-claude-hooks.mjs ...` (host, real CLI) | the table of the real-CLI checks above |

## Coverage lines for the integration

No file of this step needs a threshold or an exclude. `core/hooks/hookSettingsView.ts` holds the answer type of `hooks_settings` and `launchesBashSandbox`, which `PermissionsSection.test.ts` covers; its coverage was not measured again after fix round 1. The rows of my files in the container (Linux):

| File | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `core/hooks/HttpHookEndpoint.ts` | 98.64 | 87.23 | 100 | 100 |
| `core/hooks/GateRecorder.ts` | 93.33 | 94.11 | 100 | 100 |
| `core/hooks/httpHookSettings.ts` | 100 | 96.55 | 100 | 100 |
| `core/mcp/HttpAppMcpServer.ts` | 92.66 | 83.33 | 94.59 | 95.16 |
| `core/mcp/requestGuard.ts` | 84.37 | 70.96 | 77.77 | 88 |
| `core/session/PtySessionService.ts` | 93.35 | 89.17 | 89.55 | 97.15 |
| `core/session/launchArgs.ts` | 100 | 95.65 | 100 | 100 |
| `core/permissions/inspectCommand.ts` | 100 | 100 | 100 | 100 |
| `core/permissions/policyBuilder.ts` | 96.29 | 92.85 | 87.5 | 95.45 |
| `core/isolation/FakeProvider.ts` | 94.66 | 90.9 | 95 | 95.52 |
| `main/modules/hooks.ts` | 86.36 | 50 | 87.5 | 89.47 |
| `renderer/panes/settings/PermissionsSection.tsx` | 86.53 | 91.17 | 75 | 89.13 |

`core/isolation/HostEnvironment.ts` was at 95 / 71.42 / 100 / 94.11 with its `http` branch uncovered; `hookDelivery.test.ts` came after that run and covers the branch (not measured again). The uncovered lines of `requestGuard.ts` (the guard of the MCP route) and of `PermissionsSection.tsx` (the outward selects and the load error) were uncovered on HEAD too; those of `main/modules/hooks.ts` are the in-memory fallback for a server that is not `HttpAppMcpServer` and the store error of `hooks_settings_set`.

## Mutation entries for the integration

Prefix `w-hooks `. Each entry is `name`, `file`, `from`, `to`, `tests` (paths relative to `app/`, as in `scripts/mutation-checks.mjs`); the tests are the files named, run by path. Entries of the build whose from text changed in fix round 1 are listed there under the prefix `w-hooks-fix `: the token check on the headers and the streamed limit.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| w-hooks endpoint: arrival order of a session not kept | `src/core/hooks/HttpHookEndpoint.ts` | `const previous = this.arrivals.get(guard.sessionId) ?? Promise.resolve();` | `const previous = Promise.resolve();` | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks endpoint: a declared length above the limit read | `src/core/hooks/HttpHookEndpoint.ts` | `if (Number.isFinite(declared) && declared > HOOK_BODY_MAX_BYTES) {` | `if (Number.isFinite(declared) && declared > HOOK_BODY_MAX_BYTES * 8) {` | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks endpoint: the path session ignored in favour of the payload's | `src/core/hooks/HttpHookEndpoint.ts` | `result = this.receive({ sessionId: guard.sessionId,` | `result = this.receive({ sessionId: String(JSON.parse(text).session_id),` | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks guard: an Origin accepted | `src/core/mcp/requestGuard.ts` | `if (req.headers.origin !== undefined) return { status: 403, reason: 'origin not allowed' };` | (empty) | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks loopback: the entry written with bashSandboxLoopback off | `src/core/hooks/httpHookSettings.ts` | `if (input.bashSandbox && !input.settings.bashSandboxLoopback) return { transport: 'inbox-dir', loopbackInSandbox: false };` | (empty) | src/core/hooks/httpHookSettings.test.ts, src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks loopback: the port form with a port other than the listener's | `src/core/hooks/httpHookSettings.ts` | `` `${url.hostname}:${url.port}` `` | `` `${url.hostname}:${Number(url.port) + 1}` `` | src/core/hooks/httpHookSettings.test.ts, src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks session: payload files of other events accepted under http | `src/core/session/PtySessionService.ts` | `if (typeof event !== 'string' \|\| !FILE_EVENTS_UNDER_HTTP.has(event)) return;` | `if (typeof event !== 'string') return;` | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks session: a claimed agide_gate kept | `src/core/session/PtySessionService.ts` | `const { agide_gate: _claimed, ...payload } = request.payload;` | `const payload = request.payload;` | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks session: the token in the arguments | `src/core/session/PtySessionService.ts` | `const settingsPath = delivery.kind === 'http' ?` | `const settingsPath = false ?` | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks session: the hook grant not revoked at exit | `src/core/session/PtySessionService.ts` | `signal: string \| null): void {\n    this.options.hookEndpoint?.revoke(entry.info.id);` | `signal: string \| null): void {` | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks session: the user's own sandbox not a Bash-sandbox session | `src/core/session/PtySessionService.ts` | `const bashSandbox = userSandbox \|\| (this.options.bashSandbox?.(info, capabilities) ?? false);` | `const bashSandbox = this.options.bashSandbox?.(info, capabilities) ?? false;` | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks launch: the user's sandbox not copied | `src/core/session/launchArgs.ts` | `const sandboxBase = (rest['sandbox'] as Readonly<Record<string, unknown>> \| undefined) ?? input.userSandbox;` | `const sandboxBase = rest['sandbox'] as Readonly<Record<string, unknown>> \| undefined;` | src/core/session/launchArgs.test.ts, src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks gate: a gate of another session taken | `src/core/hooks/GateRecorder.ts` | `if (isGate(gate) && gate.sessionId === sessionId) this.gates.set(sessionId, gate);` | `if (isGate(gate)) this.gates.set(sessionId, gate);` | src/core/hooks/GateRecorder.test.ts |
| w-hooks inspector: a record file written without an inbox directory | `src/core/permissions/inspectCommand.ts` | `if (typeof gate.inboxDir !== 'string') return run.stdout;` | (empty) | src/core/permissions/inspectCommand.test.ts |
| w-hooks contributor: the http PreToolUse entry replaced | `src/core/permissions/launchContributor.ts` | `...(command === undefined \|\| http ? {} : { replacesBaseHooks: ['PreToolUse' as const] }),` | `...(command === undefined ? {} : { replacesBaseHooks: ['PreToolUse' as const] }),` | src/core/permissions/modeRules.test.ts |
| w-hooks contributor: the gate names the inbox directory under http | `src/core/permissions/launchContributor.ts` | `JSON.stringify(http ? policy.gate : { ...policy.gate, inboxDir: context.hookDir })` | `JSON.stringify({ ...policy.gate, inboxDir: context.hookDir })` | src/core/permissions/modeRules.test.ts |
| w-hooks environment: the http routing ignored | `src/core/isolation/HostEnvironment.ts` | `if (routing.transport !== 'http') return { kind: 'inbox-dir', dir: target.inboxHostDir };` | `if (true) return { kind: 'inbox-dir', dir: target.inboxHostDir };` | src/core/isolation/hookDelivery.test.ts |
| w-hooks environment: the loopback flag dropped | `src/core/isolation/HostEnvironment.ts` | `dir: target.inboxHostDir, loopbackInSandbox: routing.loopbackInSandbox }` | `dir: target.inboxHostDir, loopbackInSandbox: false }` | src/core/isolation/hookDelivery.test.ts |

`\n` in a from or to text is a line break. The first run left survivors: the token check on the headers, and the declared and streamed limits, because `InMemoryHookEndpoint.receive` checks the token and the size again once the whole body is in. Tests now show what the checks on the socket add: a 401 and a 413 that arrive while the body is still open. Run with `docker-mutate.sh`, a few at a time: every entry is KILLED.

## e2e specs and visual phase

My row has neither. Since fix round 1 the stand-ins that `e2e/milestone3.spec.ts`, `e2e/agents.spec.ts` and the visual check run read the settings file and post the `http` entries (unit coverage: `src/core/hooks/fakeClaudeHttpHooks.test.ts`). The coordinator runs (they were not run in this step):

- `cd app && pnpm e2e`; for the specs whose stand-ins changed alone, after `pnpm build`: `pnpm exec playwright test e2e/milestone3.spec.ts e2e/agents.spec.ts`
- `cd app && pnpm visual-check` (the seeded busy and waiting states and the approval cards come from `/hook` lines that the visual stand-in now posts over `http`)
- `cd app && pnpm parity` to regenerate `docs/parity.md`
- `cd app && node scripts/e2e-real-claude-hooks.mjs port empty app` on each CLI upgrade (open question 4)

## Open questions

1. Resolved in fix round 1. `e2e/fixtures/fake-claude-m3.mjs`, `src/core/agents/fixtures/fake-claude-agents.mjs` and `scripts/lib/visual/fakeClaude.mjs` read `--settings` with `JSON.parse` or ran `sh -c <hook.command>` for every entry, so under the default `http` transport they crashed on the path or ran `sh -c undefined` for the `http` entries. They now read a path or inline JSON and post the `http` entries through `src/core/hooks/fixtures/fakeHookClient.mjs`. The e2e specs and the visual check still need the coordinator's run.
2. Contract gaps that the build works around: `HookTarget` (`core/isolation/types.ts`) has no routing, so the session service passes `HookTarget & HookRouting`; `LaunchContext` (`core/session/launchContributions.ts`) has no `hookTransport`, so the service passes `HookLaunchContext`. An amendment could add `transport` and `loopbackInSandbox` to `HookTarget` and `hookTransport` to `LaunchContext`.
3. `docs/parity.md` needs the rows of `hooks_settings` and `hooks_settings_set` (`pnpm parity`); `appModules.test.ts` fails until then. I left the file unchanged, as the brief says.
4. For the integration (0043 section 4.1 and 0046 decision 1; the files are not in my row). Section 10 of 0043 still reads "open: the w-hooks real-CLI checks decide the form of the entry" and "open: a w-hooks test against the real CLI" for the removal of the settings file. Proposed text: Claude Code 2.1.336 passed every check of section 4.1 (`port`, `empty`), so the build writes the port form `127.0.0.1:<port>`; the CLI keeps its hooks after the settings file is removed (`removal`, `removal-tui`), so the file is removed after the first `SessionStart`; a held `PermissionRequest` of 900 s ran the tool after the allow (`hold-tui`); the list of `--settings` replaces the list of another settings source (`merge`), so the launch copies the user's sandbox into the file; the settings file that `launchSettings` writes passed (`app`). The tree has no single script that runs on each CLI upgrade: 0004 and 0009 name the probe scripts as re-run on each upgrade. The integration adds `node scripts/e2e-real-claude-hooks.mjs port empty app` to that set where the set is listed (`probes/RESULTS.md` or `app/README.md`), so a release that reads the port form as host-wide, or that drops it so hooks fail open, shows in the `port` and `empty` results.
5. Container provider: the loopback entry is the authority of the hook URL, `host.docker.internal:<port>`. Whether the CLI's Bash sandbox inside the container lets that through was not checked.
6. `m6Modules.test.ts` "answers not_built from every command whose builder has not filled the handler" times out: w-ask has built `inbox_ask`, which now waits for an answer. Not caused by this step; the test's list needs the integration's update.
7. Resolved in fix round 1: `hooks_settings` reports the user's sandbox and the network capability of the profile's provider, and the row follows the rule of the launch.
8. The mode chip text of section 4.9 depends on the form; `hooks_settings` returns `loopbackForm` for the builder of the chip (w-approvals).
9. `PtySessionProvider.test.ts` checks the provider steps right after the launch record; the removal of `mcp.json` after `SessionStart` (on HEAD) can come first. Waiting for the `SessionStart` hook before the check would remove the race.
10. A profile with its own Bash sandbox and a user whose own settings also turn the sandbox on: the profile's `sandbox` goes into the settings file and its list replaces the user's list (the `merge` check), so the user's allowed hosts do not apply in those sessions. This was so before this milestone (the permissions contributor writes the profile's sandbox), and copying the user's hosts into a profile's strict allowlist would widen the profile's policy. 0043 section 4.1 speaks of copying the user's entries only for the sandbox that comes from the user's settings. A decision for the record, if the user's hosts should apply there too.
11. The `merge` check used the project settings as a stand-in for the user's settings: a temporary `CLAUDE_CONFIG_DIR` has no login, and the user's own `settings.json` is not mine to change. For a session whose sandbox comes only from the user's settings the result does not depend on it: the launch writes the user's list plus the loopback entry into the file, which is the same set whether the CLI merges the two lists or takes the file's. For a session whose profile brings its own Bash sandbox (question 10) it does: if the CLI merges a user-source list with the list of `--settings`, the user's hosts also apply under the profile's strict allowlist; if it replaces it, they do not. The only evidence for "replaces" is the project-source stand-in.

## Cleanup

Not removed, for the coordinator: `/tmp/agide-m6-workers/w-hooks` (the working directories of the real-CLI runs, the logs of the container runs and of the mutations, about 0.5 MB; my `rm -rf` of it was refused, and I did not retry it in another form; no process holds it), and the transcripts that the real CLI wrote for those runs in the projects directory of the Claude configuration, one directory per case, named `-private-tmp-agide-m6-workers-w-hooks-cli-*` (outside my temporary folder).

## Fix round 1

Start: 2026-12-04 00:19:50 UTC
End: 2026-12-04 01:08:47 UTC

The review of the step found a major problem and minor ones and listed missing tests. Each fix started with a test that failed (or, for a missing test, a mutation that the new test kills). What took long: the container runs, and a flake of the 413 tests on macOS that the new endpoint tests made visible.

### Per finding

| Finding | Change | Test |
|---|---|---|
| The stand-ins of the e2e specs and the visual check break under `http` (major) | `e2e/fixtures/fake-claude-m3.mjs`, `src/core/agents/fixtures/fake-claude-agents.mjs` and `scripts/lib/visual/fakeClaude.mjs` read `--settings` as a path or inline JSON and post the `http` entries through the new `src/core/hooks/fixtures/fakeHookClient.mjs`: in event order, each post after the answer to the one before (as the CLI waits for a hook), a `PermissionRequest` posted without holding back later posts; the agents stand-in waits for its posts before it exits at `/exit`. No other fake or script in the tree reads `--settings` that way (`fake-claude.mjs`, `fake-claude-gate.mjs` and `fake-claude-hooks.mjs` already did; the scripts that start the real CLI write their own settings) | `src/core/hooks/fakeClaudeHttpHooks.test.ts`: each stand-in against a recording loopback server, with the settings as a file and inline, the `SessionStart` command hook, the token and the session of each post, the order, and the held `PermissionRequest`. Failed before the change (the path given to `JSON.parse`, no posts). The wait at `/exit` has its own case since the integration i-m6-step2 ("runs SessionEnd and waits for the answers to its pending posts before it exits") |
| Head-of-line blocking per session (minor) | `HttpHookEndpoint` reads a body up to `HOOK_BODY_WAIT_MS` after the headers and answers 408 after that, which ends the turn of the request in the session's queue. An error answer to a request whose body is still open no longer closes the connection at once: it reads and drops the rest of the body up to the same deadline, then closes the socket. This also bounds how long a request without a token can keep a connection | `HttpHookEndpoint.test.ts`: a later `Stop` is served while an earlier body of the session stays open, and the open one gets 408 (failed before: the `Stop` waited for the socket of the earlier request); a slow body that ends in time is read; a refused request with an open body (401) and a held body (408) have their connection closed by the server after the deadline |
| The 413 tests flaked on macOS (found while fixing the previous finding; not in the review) | The cause was the immediate close after a 413 while the client still wrote: the client saw `ECONNRESET` in place of the answer. With the bounded read before the close the answer arrives. The test client now resolves once the answer is in and its body is written, as a client that reads an early answer does (it hit `EPIPE` when the test stopped the server under it) | repeated host runs of `HttpHookEndpoint.test.ts` without a failure, where the build's version failed in several of them |
| No test constrains the revocation at a failed launch or at the `inbox-dir` fallback (minor) | none in the code | `PtySessionHttpHooks.test.ts`: a provider whose command cannot be built after the settings file is written, and an environment that answers `inbox-dir` to an `http` routing; in both the issued token then gets 401. Entries `w-hooks-fix session: no revoke at a failed launch` and `w-hooks-fix session: no revoke at the inbox-dir fallback` are KILLED (they were r6 and r7 of the review) |
| The note: paths of the mutation table, counts in prose, the TUI cases without a budget (minor) | The table names paths relative to `app/` (`src/...`); the counts are gone from the prose of the earlier sections; the real-CLI section says that the TUI cases run without `--max-budget-usd` and what bounds their cost | none |
| The loopback row does not follow the rule of the launch (minor) | `hooks_settings` reports `userSandbox` and `providerNetwork`, which the session module provides (`provideHookLaunchFacts` in `main/modules/hooks.ts`); `launchesBashSandbox` in `core/hooks/hookSettingsView.ts` applies the rule of the launch (the user's sandbox, or the profile's Bash sandbox under a provider without an allowlist of its own); the row shows from it, with the edited Bash sandbox setting | `PermissionsSection.test.ts`: no row under srt with the Bash sandbox on, a row for a sandbox that comes only from the user's settings with the profile's setting off (both failed before); `hooksModule.test.ts`: the facts for the local provider without a user sandbox, then for srt with `sandbox.enabled` in the profile's Claude directory |
| 0043 section 10 and the probe run on each CLI upgrade (minor) | Not changed: both are outside my row. Open question 4 carries the text for section 10 and the scripts to add | none |
| Missing test: a real-CLI run against the settings file that the app generates | New case `app` of `scripts/e2e-real-claude-hooks.mjs`: it loads `launchSettings`, `httpHookEntries` and `loopbackEntry` from the sources through vite's server-side loader and runs the CLI against their output | a run on Claude Code 2.1.336, recorded in the table of the real-CLI checks: every kind of hook arrived, no prompt, 0.005 USD |
| Missing test: the merge of `allowedDomains` with the user's own source | Not run, see open question 11: it needs a change of the user's own settings or a configuration directory without login, and the launch writes the same set under either behaviour of the CLI | none |

### Files outside my row that I touched

- `app/e2e/fixtures/fake-claude-m3.mjs`, `app/src/core/agents/fixtures/fake-claude-agents.mjs`, `app/scripts/lib/visual/fakeClaude.mjs`: named by the brief of this round.
- `app/src/core/hooks/fixtures/fakeHookClient.mjs` (new) is inside the row (`core/hooks/**`): the code the stand-ins share. It starts no process, so the spawn guard needs no row for it.
- `app/scripts/e2e-real-claude-hooks.mjs` (created in the build, disclosed above): the `app` case and the budget comment.
- `docs/parity.md` is unchanged; the description of `hooks_settings` changed too, so `pnpm parity` also updates that row.

### Mutation entries for the integration

Prefix `w-hooks-fix `, the same form as the table above. Every entry is KILLED (`docker-mutate.sh`). The unchanged endpoint entries of the build (arrival order, path session, `Origin`) were run again against the changed tests and are KILLED.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| w-hooks-fix endpoint: the token not checked on the headers | `src/core/hooks/HttpHookEndpoint.ts` | `if (grant === undefined \|\| !tokensEqual(guard.token, grant.token)) return this.refuse(req, res, 401);` | (empty) | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks-fix endpoint: a streamed body read past the limit | `src/core/hooks/HttpHookEndpoint.ts` | `if (size > HOOK_BODY_MAX_BYTES) return settle(() => reject(new BodyTooLarge()));` | `if (size > HOOK_BODY_MAX_BYTES * 8) return settle(() => reject(new BodyTooLarge()));` | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks-fix endpoint: no read deadline for a body | `src/core/hooks/HttpHookEndpoint.ts` | `const deadline = setTimeout(() => settle(() => reject(new BodyTimeout())), waitMs);` | `const deadline = setTimeout(() => settle(() => reject(new BodyTimeout())), waitMs * 100);` | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks-fix endpoint: a refused connection kept open | `src/core/hooks/HttpHookEndpoint.ts` | `const linger = setTimeout(() => req.socket.destroy(), this.bodyWaitMs);` | `const linger = setTimeout(() => undefined, this.bodyWaitMs);` | src/core/hooks/HttpHookEndpoint.test.ts |
| w-hooks-fix session: no revoke at a failed launch | `src/core/session/PtySessionService.ts` | `      await environment?.releaseSession(info.id).catch(() => undefined);\n      this.options.hookEndpoint?.revoke(info.id);` | `      await environment?.releaseSession(info.id).catch(() => undefined);` | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks-fix session: no revoke at the inbox-dir fallback | `src/core/session/PtySessionService.ts` | `    if (delivery.kind !== 'http' && grant !== undefined) hooks?.revoke(info.id);` | (empty) | src/core/session/PtySessionHttpHooks.test.ts |
| w-hooks-fix row: the profile setting alone shows the loopback row | `src/renderer/panes/settings/PermissionsSection.tsx` | `launchesBashSandbox(hooks, settings)` | `settings.network.bashSandbox` | src/renderer/panes/settings/PermissionsSection.test.ts |
| w-hooks-fix rule: the user's sandbox ignored | `src/core/hooks/hookSettingsView.ts` | `return facts.userSandbox \|\| isBashSandboxed(permissions, { network: facts.providerNetwork });` | `return isBashSandboxed(permissions, { network: facts.providerNetwork });` | src/renderer/panes/settings/PermissionsSection.test.ts |
| w-hooks-fix facts: the provider's network not reported | `src/main/modules/session.ts` | `    providerNetwork: providerOf().capabilities.network,` | `    providerNetwork: 'none' as const,` | src/main/modules/hooksModule.test.ts |
| w-hooks-fix facts: the user's sandbox not reported | `src/main/modules/session.ts` | `    userSandbox: readUserSandbox(profileLaunchSpec(deps.profile.settings(), paths, process.env).claudeConfigDir) !== undefined,` | `    userSandbox: false,` | src/main/modules/hooksModule.test.ts |
| w-hooks-fix stand-in m3: http entries run as commands | `e2e/fixtures/fake-claude-m3.mjs` | `      if (hook.type === 'http') {` | `      if (false) {` | src/core/hooks/fakeClaudeHttpHooks.test.ts |
| w-hooks-fix stand-in visual: http entries run as commands | `scripts/lib/visual/fakeClaude.mjs` | `      if (hook.type === 'http') poster.post(hook, payload, { held: event === 'PermissionRequest' });` | `      if (false) poster.post(hook, payload, { held: event === 'PermissionRequest' });` | src/core/hooks/fakeClaudeHttpHooks.test.ts |
| w-hooks-fix stand-in agents: http entries run as commands | `src/core/agents/fixtures/fake-claude-agents.mjs` | `      if (hook.type === 'http') poster.post(hook, payload, { held: event === 'PermissionRequest' });` | `      if (false) poster.post(hook, payload, { held: event === 'PermissionRequest' });` | src/core/hooks/fakeClaudeHttpHooks.test.ts |
| w-hooks-fix stand-ins: the settings path parsed as JSON | `src/core/hooks/fixtures/fakeHookClient.mjs` | `  return JSON.parse(value.trim().startsWith('{') ? value : readFileSync(value, 'utf8'));` | `  return JSON.parse(value);` | src/core/hooks/fakeClaudeHttpHooks.test.ts |
| w-hooks-fix stand-ins: a held PermissionRequest holds back later posts | `src/core/hooks/fixtures/fakeHookClient.mjs` | `      if (held) void chain.then(send);` | `      if (false) void chain.then(send);` | src/core/hooks/fakeClaudeHttpHooks.test.ts |
| w-hooks-fix stand-ins: posts not in event order | `src/core/hooks/fixtures/fakeHookClient.mjs` | `      else chain = chain.then(send);` | `      else void chain.then(send);` | src/core/hooks/fakeClaudeHttpHooks.test.ts |

The order entry survived at first: on loopback, posts that go out together arrive in order. The test now delays the answer to the first event, as the app delays `UserPromptSubmit` for its reply contributors, and checks that the next post waits for it; the entry is KILLED since.

### Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run` on `src/core/hooks` (the pure files: `HttpHookEndpoint`, `GateRecorder`, `httpHookSettings`, `hookSettings`, `InMemoryHookEndpoint`), `src/core/mcp`, `src/renderer/panes/settings/PermissionsSection.test.ts` (host, explicit) | 11 files, 123 tests pass |
| `docker-suite.sh` on `src/core/hooks src/core/session src/core/permissions src/core/isolation/hookDelivery.test.ts src/core/isolation/hostToolsGuard.test.ts src/core/mcp src/main/modules/hooksModule.test.ts src/main/modules/m6ModuleGraph.test.ts src/renderer/panes/settings src/core/agents` | 52 files pass, 612 tests pass, 1 skipped (the held-request case of the m3 stand-in, which has no `/hook` line) |
| `docker-suite.sh` (whole suite) | 454 files pass, 9 fail: the known files of HEAD (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), `appModules.test.ts` (`docs/parity.md` lacks the rows of the hook settings commands, open question 3) and `m6Modules.test.ts` (open question 6). None is a file of this row |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| `node scripts/e2e-real-claude-hooks.mjs app` (host, real CLI 2.1.336) | the `app` row of the real-CLI table |
| Mutation entries of this round | KILLED |

Not run, for the coordinator: `pnpm build`, `pnpm e2e` (with `e2e/milestone3.spec.ts` and `e2e/agents.spec.ts`), `pnpm visual-check`, `pnpm parity`, coverage on macOS (the new code of `HttpHookEndpoint.ts` is covered by the new socket tests; `fakeHookClient.mjs` is test support).

### Cleanup of this round

Not removed, for the coordinator: my temporary directory `/tmp/agide-m6-fix/w-hooks-fix` (logs of the container and mutation runs, the mutation wrapper, the report of the real-CLI run, a backup copy of a test file; no process holds it). My `rm -rf` of it was refused by the permission system, and I did not retry it in another form. The real CLI wrote the transcript of the `app` run into the projects directory of the Claude configuration, `-private-tmp-agide-m6-fix-w-hooks-fix-cli-app-cwd`, outside my temporary directory; it is left for the coordinator.

