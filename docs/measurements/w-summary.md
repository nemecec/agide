# Session summaries: generator, handlers, staleness, mark and Summarize action (w-summary)

Start: 2026-12-04T03:32:00Z
End: 2026-12-04T07:37:33Z

## Work

The worker step w-summary of record 0043 (section 4.7 and the w-summary row of section 5).

- `core/summary/ClaudeSessionSummarizer.ts` is the generator. A run reads the transcript of the session (`transcriptInput.ts`), writes the prompt to a file in a fresh temporary directory, runs `claude -p` there with an empty working directory and removes the directory in every case. Runs of one profile go one at a time through a promise queue; a second request for a session that has a run joins that run. The daily cap counts started runs per local day. A run that the CLI leaves a project directory for loses that directory when it is empty.
- `summaryProcess.ts` starts the CLI through `HostTools` (`require` for the binary, `run` for the process), so `core/summary` holds no `child_process`. `HostExecOptions` has no standard input, so `sh -c 'exec "$@" < "$0"'` reads the prompt file; the prompt is never on the command line.
- `summaryPrompt.ts` and `summaryEnv.ts`: model `haiku`, budget 0.05 USD, `--setting-sources user`, `--strict-mcp-config`, `--no-chrome`, `--tools ""`, `--no-session-persistence`, `--settings {"disableAllHooks":true}`, `--output-format json`. The environment is an allow list (home, user, temporary directory, locale, time zone, proxies, certificate variables) plus `CLAUDE_CONFIG_DIR` for a profile in directory mode. The prompt wraps the transcript in marker lines with a random marker and says that the text is data.
- `transcriptInput.ts`: reads the head and the tail of the file, keeps user and assistant text, and leaves out meta and side-chain entries, compact summaries, tool results, thinking and injected tag blocks; every entry and the whole input have a limit.
- `summaryText.ts`: the model text loses ANSI sequences, becomes one line, shows control, bidirectional and format characters as visible `\u{..}` escapes, and is cut at 400 code points without cutting inside an escape.
- `SummaryStore.ts` holds the staleness counters on the `session_summaries` table: a summary is stale from 3 turns or 50000 bytes of transcript after it was made. A turn is a `Stop` hook event of the session; `session.closed` forgets the counters and the summary.
- `createSummaryHandlers.ts` fills `session_summarize` and `session_summary_get`. Only a `ui` caller summarizes (an agent is `refused`); the session must exist and have a transcript (`not_found`); the cap answers `limit_reached` and a failed run `failed`. A saved summary emits `session.summary_changed`. `summaryCommands.ts` gained an optional `dispose` so the unregister call ends the subscription.
- `renderer/panes/tree/SessionSummaryMark.tsx`: the mark after a session leaf's title (tooltip with the text and "<age>, by <model>", popover with the text, the time and Refresh) and `SummarizeSessionButton` for the session bar of the terminal pane. `summaryRuns.ts` is one run store for the menu, the mark and the button, so a run that one of them starts disables the others. `summaryMenu.ts` adds "Summarize" to the context menu of session leaves. Text shows only as React text nodes and goes through `plainText` again.
- `scripts/e2e-real-claude-summary.mjs` runs the app's own summarizer once with the real CLI, then the probe runs: hooks off with a marker hook, and a control with the hook on.

## Differences from the record and the contracts

| Item | Record or contract | Built | Reason |
|---|---|---|---|
| Daily cap | 50 runs per day | counted in memory per local day | no table for it and a migration is not in the row; the count restarts with the app |
| Prompt delivery | not stated | prompt file read through a shell redirect | `HostExecOptions` has no standard input |
| Turn counter | turns since the summary | `Stop` hook events of the session | the only turn signal on the bus |
| Mark without a summary | draws nothing | draws nothing, except while a run goes on or after a refused or failed run | the reason of a failed first run needs a place |
| Glyph | a summary glyph | the status glyph of `INBOX_KIND_ICONS` | `ui/icons.ts` is not in the row |
| Provider variables | not stated | not passed to the run | the allow list holds none |
| `SummaryCommandHandlers` | `get` and `summarize` | optional `dispose` added | the handlers hold a bus subscription |

## Files outside my row that I touched

- `app/src/renderer/panes/TerminalPane.tsx`: an import and the line of `SummarizeSessionButton`, after the Resume button of the session bar.
- `app/src/renderer/panes/TreePane.tsx`: an import and a spread of `summaryMenuEntries(...)` after the swarm entries of the context menu.
- `leafDecorations.tsx` is unchanged: the c-m6 version already mounts the mark.
- `core/summary/summaryCommands.ts` (c-m6 file): the optional `dispose` and its call in the unregister function. `core/summary/types.ts` is unchanged; `index.ts` gained the exports of the new modules.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | one error, in `renderer/panes/inbox/TerminalDialogReminder.test.ts` (`linkNodeId: undefined` under `exactOptionalPropertyTypes`), a file of a sibling row; no error in a file of this row |
| `vitest run src/core/summary src/renderer/panes/tree` (host) | 20 files, 153 tests, all pass |
| `docker-suite.sh src/core/summary src/renderer/panes/tree` | 20 files, 153 tests, all pass |
| `docker-suite.sh` (whole suite) | 8 files fail, 13 tests: the known failures of HEAD (agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep, review) and `main/modules/m6Modules.test.ts` "answers not_built only from the commands whose builders come in step 3": it stops at `hook_approval_answer` (w-approvals), and expects `session_summarize` and `session_summary_get` to answer `not_built` too; the integration updates it (Open question 1) |
| `docker-suite.sh --coverage src/core/summary src/renderer/panes/tree` | all pass; coverage lines below |
| `pnpm check:colours` | no colour literal outside the allowlist |
| `node scripts/e2e-real-claude-summary.mjs` (real Claude, haiku, 0.05 USD per run) | exit 0, every check true; the integration ran it again with the wired build (`i-m6-step3.md`) |
| Mutation entries through `docker-mutate.sh` | every entry KILLED |

## Coverage lines for the integration

From `docker-suite.sh --coverage src/core/summary src/renderer/panes/tree` (statements, branches, functions, lines):

| File | Stmts | Branch | Funcs | Lines | Uncovered |
|---|---|---|---|---|---|
| core/summary (directory) | 98.51 | 93.29 | 95 | 98.66 | |
| ClaudeSessionSummarizer.ts | 100 | 93.47 | 100 | 100 | branches 37-79, 137 |
| SummaryStore.ts | 100 | 100 | 100 | 100 | |
| createSummaryHandlers.ts | 100 | 89.18 | 100 | 100 | branches 54, 71-75 |
| summaryCommands.ts | 81.81 | 100 | 71.42 | 80 | 20-21 (the `not_built` placeholder handlers) |
| summaryEnv.ts | 100 | 100 | 100 | 100 | |
| summaryProcess.ts | 87.5 | 33.33 | 66.66 | 87.5 | 26 (default binary lookup) |
| summaryPrompt.ts | 100 | 100 | 100 | 100 | |
| summaryText.ts | 100 | 85.71 | 100 | 100 | branch 8 |
| transcriptInput.ts | 98.64 | 96.49 | 100 | 100 | branches 54, 70 |
| transcriptLocation.ts | 100 | 100 | 100 | 100 | |
| index.ts | 0 | 0 | 0 | 0 | barrel |

The coverage configuration does not list `renderer/panes/tree`; its tests are `SessionSummaryMark.test.ts`, `summaryAge.test.ts`, `summaryMenu.test.ts` and `summaryRuns.test.ts`.

## Mutation entries for the integration

Each entry ran through `docker-mutate.sh <file> <from> <to> <tests>` and was KILLED. In the form of `scripts/mutation-checks.mjs`; every from text occurs once in its file.

```js
  { name: 'w-summary: daily cap off by one', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'if (this.started >= cap)', to: 'if (this.started > cap)', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: daily cap never resets', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'if (this.day !== today) {', to: 'if (this.day === \'\') {', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: run not counted against the cap', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: '    this.countRun();\n', to: '', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: runs of the profile not one at a time', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'const result = this.queue.then(() => this.runOnce(request));', to: 'const result = this.runOnce(request);', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: second request of a session starts a second run', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'if (joined !== undefined) return joined;', to: '', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: directory of the run is kept', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'rmSync(directory, { recursive: true, force: true });', to: 'void directory;', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: prompt file in the working directory', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'join(directory, \'prompt.txt\')', to: 'join(cwd, \'prompt.txt\')', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: project directory of the CLI is kept', file: 'src/core/summary/ClaudeSessionSummarizer.ts', from: 'for (const path of [join(directory, \'memory\'), directory]) rmdirSync(path);', to: 'void directory;', tests: ['src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: model text not cut to the limit', file: 'src/core/summary/summaryText.ts', from: 'if (length + size > limit) break;', to: 'if (length < 0) break;', tests: ['src/core/summary/summaryText.test.ts', 'src/core/summary/ClaudeSessionSummarizer.test.ts'] },
  { name: 'w-summary: bidirectional characters not escaped', file: 'src/core/summary/summaryText.ts', from: 'HIDDEN.test(char) ? escapeChar(char) : char', to: 'char', tests: ['src/core/summary/summaryText.test.ts'] },
  { name: 'w-summary: run gets a tool', file: 'src/core/summary/summaryPrompt.ts', from: '\'--tools\', \'\',', to: '\'--tools\', \'Bash\',', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: hooks left on', file: 'src/core/summary/summaryPrompt.ts', from: '{"disableAllHooks":true}', to: '{"disableAllHooks":false}', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: session persistence left on', file: 'src/core/summary/summaryPrompt.ts', from: '    \'--no-session-persistence\',\n', to: '', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: project settings read', file: 'src/core/summary/summaryPrompt.ts', from: '\'--setting-sources\', \'user\',', to: '\'--setting-sources\', \'user,project\',', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: MCP servers not strict', file: 'src/core/summary/summaryPrompt.ts', from: '    \'--strict-mcp-config\',\n', to: '', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: environment copied from the app', file: 'src/core/summary/summaryEnv.ts', from: 'ALLOWED.some((pattern) => pattern.test(key))', to: 'true', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: prompt on the command line, not on standard input', file: 'src/core/summary/summaryProcess.ts', from: '\'exec "$@" < "$0"\'', to: '\'exec "$@" < /dev/null\'', tests: ['src/core/summary/summaryProcess.test.ts'] },
  { name: 'w-summary: tool and injected context kept in the input', file: 'src/core/summary/transcriptInput.ts', from: 'if (parsed[\'isMeta\'] === true || parsed[\'isSidechain\'] === true || parsed[\'isCompactSummary\'] === true) return [];', to: '', tests: ['src/core/summary/transcriptInput.test.ts'] },
  { name: 'w-summary: whole injected block kept in the input', file: 'src/core/summary/transcriptInput.ts', from: 'return WHOLE_TAGGED_BLOCK.test(rest) ? \'\' : rest;', to: 'return rest;', tests: ['src/core/summary/transcriptInput.test.ts'] },
  { name: 'w-summary: input not limited', file: 'src/core/summary/transcriptInput.ts', from: 'budget: number = SUMMARY_INPUT_MAX_CHARS', to: 'budget: number = 100_000_000', tests: ['src/core/summary/transcriptInput.test.ts'] },
  { name: 'w-summary: transcript marker fixed', file: 'src/core/summary/summaryPrompt.ts', from: 'marker: string = randomBytes(12).toString(\'hex\')', to: 'marker: string = \'MARK\'', tests: ['src/core/summary/summaryEnv.test.ts'] },
  { name: 'w-summary: stale at one turn more than the record', file: 'src/core/summary/SummaryStore.ts', from: 'now.turns - at.turns >= SUMMARY_STALE_TURNS', to: 'now.turns - at.turns > SUMMARY_STALE_TURNS', tests: ['src/core/summary/SummaryStore.test.ts'] },
  { name: 'w-summary: stale at one byte more than the record', file: 'src/core/summary/SummaryStore.ts', from: 'now.transcriptBytes - at.bytes >= SUMMARY_STALE_TRANSCRIPT_BYTES', to: 'now.transcriptBytes - at.bytes > SUMMARY_STALE_TRANSCRIPT_BYTES', tests: ['src/core/summary/SummaryStore.test.ts'] },
  { name: 'w-summary: counters not renewed by a new summary', file: 'src/core/summary/SummaryStore.ts', from: 'turns_at = excluded.turns_at, transcript_bytes_at = excluded.transcript_bytes_at', to: 'turns_at = session_summaries.turns_at, transcript_bytes_at = session_summaries.transcript_bytes_at', tests: ['src/core/summary/SummaryStore.test.ts', 'src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: an agent starts a run', file: 'src/core/summary/createSummaryHandlers.ts', from: 'if (ctx.caller.kind !== \'ui\')', to: 'if (false)', tests: ['src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: every hook counts as a turn', file: 'src/core/summary/createSummaryHandlers.ts', from: 'event.hookEvent === \'Stop\'', to: 'true', tests: ['src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: summary kept after the session closed', file: 'src/core/summary/createSummaryHandlers.ts', from: 'else if (event.type === \'session.closed\') store.forget(event.sessionId);', to: '', tests: ['src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: summary posted as an inbox item', file: 'src/core/summary/createSummaryHandlers.ts', from: 'deps.events.emit({ type: \'session.summary_changed\', sessionId: input.sessionId });', to: 'deps.inbox.post({ folderId: null, kind: \'status\', source: \'app\', origin: \'summary\', message: view.summary, textAuthor: \'agent\' });\n        deps.events.emit({ type: \'session.summary_changed\', sessionId: input.sessionId });', tests: ['src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: transcript path from a session id with path characters', file: 'src/core/summary/transcriptLocation.ts', from: 'if (!SESSION_ID.test(sessionId)) return undefined;', to: '', tests: ['src/core/summary/transcriptLocation.test.ts'] },
  { name: 'w-summary: refusal of the cap shown as a failure', file: 'src/core/summary/createSummaryHandlers.ts', from: '{ cap: \'limit_reached\', no_input: \'not_found\', failed: \'failed\' }', to: '{ cap: \'failed\', no_input: \'not_found\', failed: \'failed\' }', tests: ['src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: profile directory not passed to the run', file: 'src/core/summary/createSummaryHandlers.ts', from: 'location.mode === \'directory\' ? location.path : undefined', to: 'undefined', tests: ['src/core/summary/createSummaryHandlers.test.ts'] },
  { name: 'w-summary: stale glyph drawn as current', file: 'src/renderer/panes/tree/SessionSummaryMark.tsx', from: 'const stale = view?.stale === true;', to: 'const stale = false;', tests: ['src/renderer/panes/tree/SessionSummaryMark.test.ts'] },
  { name: 'w-summary: mark drawn without a summary', file: 'src/renderer/panes/tree/SessionSummaryMark.tsx', from: 'if (view === null && !run.running && run.reason === undefined) return null;', to: '', tests: ['src/renderer/panes/tree/SessionSummaryMark.test.ts'] },
  { name: 'w-summary: mark not reloaded after a turn', file: 'src/renderer/panes/tree/SessionSummaryMark.tsx', from: 'event.hookEvent === \'Stop\') void load();', to: 'event.hookEvent === \'Never\') void load();', tests: ['src/renderer/panes/tree/SessionSummaryMark.test.ts'] },
  { name: 'w-summary: click on the mark selects the row', file: 'src/renderer/panes/tree/SessionSummaryMark.tsx', from: 'onClick={(event) => event.stopPropagation()} onKeyDown', to: 'onClick={() => undefined} onKeyDown', tests: ['src/renderer/panes/tree/SessionSummaryMark.test.ts'] },
  { name: 'w-summary: refresh while a run goes on', file: 'src/renderer/panes/tree/SessionSummaryMark.tsx', from: 'disabled={run.running} onClick={() => void startSummary(sessionId)} data-testid="session-summary-refresh"', to: 'onClick={() => void startSummary(sessionId)} data-testid="session-summary-refresh"', tests: ['src/renderer/panes/tree/SessionSummaryMark.test.ts'] },
  { name: 'w-summary: reason of a run shown as markup-capable text', file: 'src/renderer/panes/tree/summaryRuns.ts', from: 'reason: plainText(result.error.message)', to: 'reason: result.error.message', tests: ['src/renderer/panes/tree/summaryRuns.test.ts'] },
  { name: 'w-summary: second run started while one goes on', file: 'src/renderer/panes/tree/summaryRuns.ts', from: 'if (currentSummaryRun(sessionId).running) return;', to: '', tests: ['src/renderer/panes/tree/summaryRuns.test.ts'] },
  { name: 'w-summary: summarize entry for every leaf', file: 'src/renderer/panes/tree/summaryMenu.ts', from: 'node.surfaceType !== SURFACE_CLAUDE_SESSION', to: 'false', tests: ['src/renderer/panes/tree/summaryMenu.test.ts'] },
  { name: 'w-summary: age rounds a minute to just now', file: 'src/renderer/panes/tree/summaryAge.ts', from: 'if (elapsed < MINUTE)', to: 'if (elapsed <= MINUTE)', tests: ['src/renderer/panes/tree/summaryAge.test.ts'] },
  { name: 'w-summary: stale summary not named in the byline', file: 'src/renderer/panes/tree/summaryAge.ts', from: 'view.stale ? \', out of date\' : \'\'', to: '\'\'', tests: ['src/renderer/panes/tree/summaryAge.test.ts'] },
```

## Commands for the coordinator

The summary has no Playwright spec and no visual phase in this row: the e2e test of section 6 needed a seam that the row did not have (the module path takes no summarizer, and the fake CLI had no print mode). The integration (i-m6-step3) added a print mode to `core/inbox/fixtures/fake-claude-hooks.mjs` and the spec `e2e/sessionSummary.spec.ts`, which runs the app's own summarizer against the fake CLI through `AGIDE_CLAUDE_BIN`. The only run against the real CLI:

```
cd app && node scripts/e2e-real-claude-summary.mjs
```

It needs the `claude` CLI on the host and a login; it starts the real CLI for the summarizer and for each probe, one after the other (haiku, 0.05 USD budget each), in empty temporary directories that it removes. The app's own summarizer is the first run. For the integration, the whole-suite check stays `docker-suite.sh`, and the parity and build steps belong to the coordinator.

## Open questions

1. Closed by i-m6-step3: `main/modules/m6Modules.test.ts` expected `session_summarize` and `session_summary_get` to answer `not_built`. The integration wired `createSummaryHandlers(deps)` into `registerSummaryCommands` in `main/modules/inbox.ts` (`deps` is `{ db, events, inbox, tree, sessions, profile }`, and the returned handlers carry `dispose`) and replaced the `not_built` test by the test of the built handlers.
2. The daily cap lives in memory, so a restart of the app resets it, while 0043 and the user's answer say at most 50 runs a day. A persisted count needs a table or a migration in a module the row does not own. Recorded in section 16 of 0043 as open.
3. The mark draws while a run goes on and after a refused or failed run, while section 4.7 says a session without a summary draws nothing. The reason of a failed first run needs a place. Accepted by i-m6-step3 and recorded in section 16 of 0043.
4. `HostExecOptions` could take an `input` text or file, so the shell redirect in `summaryProcess.ts` goes away (`core/isolation/hostTools.ts` is not in the row).
5. `ui/icons.ts` could hold a summary glyph; the mark reuses the status glyph of `INBOX_KIND_ICONS`.
6. The `core/inbox/plainText.test.ts` markup grep could list `renderer/panes/tree` in `ROOTS`; `untrustedText.test.ts` in `core/summary` covers the summary files meanwhile.
7. The turn counter counts `Stop` hook events only. A session that never reports hooks goes stale by transcript size alone.
8. A real run of the app's own summarizer uses the profile's configuration directory for login; the probe runs of the script do not prove the trust-entry check non-vacuously (the trust file read is the one in use, the file holds a projects entry).

## Cleanup

The removal of my temporary directory `/tmp/agide-m6-step3/w-summary/` (mutation scripts and logs, suite and coverage logs, the generated entries, the real-run output) was denied by the permission system; the coordinator removes it. No process of mine is running and no project directory of the real runs is left in the Claude configuration directory.
