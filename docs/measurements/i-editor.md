# Editor integration (i-editor)

Start: 2026-12-05T16:13:46Z
End: 2026-12-05T17:48:42Z

## Work

The step i-editor of record 0047, section 6, after w-monaco, w-files, w-threads, w-review-ui and w-editor of 0044.

- Parity table: `pnpm parity` reports ok and `docs/parity.md` is unchanged; the file commands, `review_thread` and `review_file_text` are in it as UI commands with a reason. `main/modules/editorModuleGraph.test.ts` keeps the cases that no builder changed and gains one that reads the parity table: every file command, `review_thread` and `review_file_text` is a bound UI command with a reason and no tool, `review_comment` is gone, and none of them is a gap.
- `scripts/mutation-checks.mjs`: the entries of the builders (prefixes `w-monaco `, `w-files `, `w-threads `, `w-review-ui `) and the entries of this step (prefix `i-editor `). The section 7 targets and the entries that cover them are listed below. The constants of the builders sit above the comment that documents `mutations`.
- `renderer/zodJitless.ts` (new) and its import as the first line of `renderer/main.tsx`: see "Policy violations".
- `vitest.config.ts`: the excludes of w-monaco and threshold lines for `src/renderer/editor/**` and `src/renderer/panes/files/**`.
- `package.json`: `check:bundle` and `e2e:real-review-threads`.
- `e2e/editor.spec.ts` and `scripts/lib/visual/phaseEditor.mjs`, both on the real module graph: real mounts through the quiet dialogs of the hidden run, a real swarm on the stream-json fake CLI. Neither uses `e2e/filesBackend.ts` or `e2e/notesBackend.ts`.
- Mounted-file routing: already wired by w-editor. `MountFileView` and `MountRows` send a code file to `openFilePane` and keep Markdown and text files in the mount's own view, which shows them with the note body. Nothing was wired here; `e2e/editor.spec.ts` checks both routes, and `e2e/mounts.spec.ts` already had a case.
- `scripts/e2e-real-review-threads.mjs`: see "Real Claude".

## E2E cases (`e2e/editor.spec.ts`)

Every case loads the window again after the listener for `securitypolicyviolation` is added with `page.addInitScript`, so the listener sees the document from its first script, and checks that the start logged no violation.

1. Monaco is not requested before the first editor; opening a mounted `main.ts` requests the Monaco chunks and the editor worker. The editor background is the value of `--agide-surface-content` in the light and the dark theme and follows the switch. No violation in the document, no console refusal, every request is `file:`.
2. A Trojan-source file shows the Unicode highlight and the control character marks. A code file with links shows no detected link: the count is read every 250 ms for four seconds after the file opens. With links on, Monaco's link detector asks the worker as soon as a model is set (its debounce applies to edits only), and on this build the answer comes within tens of milliseconds; the four seconds cover a slow worker. Monaco gives no sign that the detector is off, so a bounded read is the check; with `links: true` the read finds three links. A Markdown file with an `<img onerror>`, a `javascript:` link, a `command:` link and an image opens in the mount's view: no element that loads or runs, the HTML shown as text, the image as "[image: ...] URL", the links dead; title, URL and window count unchanged, no violation, no request outside `file:`.
3. Routing: a mounted Markdown file opens rendered in the mount's view and opens no file pane; a mounted code file opens in the file pane, read-only with Save off.
4. A worktree agent of a real swarm: "Open files" from the agent's tree menu opens its worktree; the file is read-only with reason `agent_working`; `file_write` with the right hash through `window.api` is refused in main with `agent_working` and the file is unchanged; after `swarm_stop` the banner goes, an edit is saved to the worktree, and `file_user_edits` lists the path. A file of 6 MB in the worktree (over `EDITOR_LIMITS.fileMaxBytes`) shows "This file is too large to open" and no editor.
5. A changeset whose only change removes trailing spaces (the fake CLI writes the line without them) shows a change in the review diff, opened from the agent's "Review work".

Hand mutants on the host, each after a build, then reverted: `links: false` to `links: true` in `renderer/editor/options.ts` fails case 2 ("Monaco detects no link", received 3); `ignoreTrimWhitespace: input.ignoreTrimWhitespace ?? false` to `ignoreTrimWhitespace: true` in the same file fails case 5 (received 0 marks); without the `./zodJitless` import in `main.tsx` case 1 fails at the start (`script-src eval`).

## Policy violations

zod 4 tests whether the page allows code generation the first time an object schema is made, with `new Function("")`. Under the page's policy that test is a `script-src` violation at the start of the page, before any editor (w-monaco, finding 1). `renderer/zodJitless.ts` sets `z.config({ jitless: true })`, and `main.tsx` imports it first, so it runs before any module that makes a schema (a statement in `main.tsx` itself would run after all its imports). zod's parsers then do not use generated code. The renderer has no `zod` import other than `zodJitless.ts`; the schemas come from `core` and `shared` modules that `main.tsx` imports. The built renderer holds one copy of zod (one chunk with its probe). The bundle scan still lets the empty-string `Function(...)` call of zod pass, since the code is in the bundle though it no longer runs; w-monaco's note stays right.

The listener of the spec is on the document. A violation inside a worker fires on the worker's global scope and the listener does not see it; worker code is covered by the bundle scan (`pnpm check:bundle`). The scan matches `new Function(` and a `Function(` call by the name `Function`, so it passes zod's use through an alias (`e=Function` in the index chunk of this build); the worker chunks of this build hold no such alias.

`e2e/notes.spec.ts` and `e2e/review.spec.ts` dropped console messages that contained `unsafe-eval`, for the zod violation. With jitless zod that violation is gone, the filters are removed, and both specs pass without them.

## Mutation entries

Entries of the builders that no longer matched the code, because later commits changed it (the flush of `CodeEditor` and the focus rework of the composer), were corrected by name:

| Entry | Change |
|---|---|
| w-monaco editor: an external value is reported as a change | `from` is the current guard `if (applying.current \|\| onChange === undefined) return;` |
| w-review-ui dwell: a closed changeset takes dwell marks | `from` is `enabled: interactive && current && !sincePrevious,` |
| w-review-ui composer: a text area that joins the page later is not focused | `from` is the `observer.observe(node);` line |
| w-review-ui composer: Escape does not store the pending text | `from` includes the following `if` line, so it is unique |
| w-review-ui composer: Cancel keeps the typed text on screen | `from` is the three lines of the cancel path |
| w-review-ui composer: Cancel keeps the typed text for a later store | `from` is the four lines of the cancel path |
| w-monaco retry: a refused editor does not listen for free slots | the note's mutant (inverting `!waiting`) made the editors retry in a loop and the run broke without failed tests; the mutant now drops the subscription to released slots and is killed |

The w-review-ui name that carried "(moved from HunkView ...)" lost that suffix. The `HunkView` entry "pane: Escape does not close the comment box" was already moved as "pane: Escape does not leave the thread composer" (`ThreadComposer.tsx`); no entry named `FileView`.

New entries of this step:

| Entry | File | From | To | Tests | Result |
|---|---|---|---|---|---|
| i-editor parity: file_write is a tool | `core/files/commands.ts` | `mcp: false,` before the `mcpExempt` of `file_write` | `mcp: true,` | `editorModuleGraph.test.ts` | killed |
| i-editor parity: file_read is a UI command without a reason | `core/files/commands.ts` | `    mcpExempt: "the user's editor",\n` | nothing | `editorModuleGraph.test.ts` | killed |
| i-editor retry: an editor that has its model listens for free slots | `renderer/editor/useSlotRetry.ts` | `if (models === undefined \|\| !waiting) return;` | `if (models === undefined) return;` | `useSlotRetry.test.ts` (new) | killed, 1 of 2 tests failed |
| i-editor files: a worktree path that leaves its root is read beside the guard | `core/files/NodeFileService.ts` | the `readText(guarded, path, ...)` line of `readWorktree` | a `../` path read from the folder above the worktree | `NodeFileService.test.ts` | killed, 3 of 51 tests failed |

The guard entry for `!waiting`: in `CodeEditor.test.ts` and `DiffView.test.ts` the mutant makes every editor that releases a model while it has one build again in a loop, and the test file ends in errors without a failed assertion (broken). The new `useSlotRetry.test.ts` runs the hook alone, so the mutant fails on the assertion "an editor that has its model does not listen". `CodeEditor.test.ts` and `DiffView.test.ts` gained a case each that an editor or diff with its models does not listen for released slots and builds nothing again; they pass and are not the tests of the entry.

Section 7 targets and the entries that cover them: the old-side anchor check, the second text match, the outdated draft, a resolved or foreign thread, a reply that resolves, the untrusted blocks, cutting the user's text, the quoted path, the replies in the claim, `review_get` threads for a session caller and the superseded anchor are c-editor and w-threads entries; `ignoreTrimWhitespace`, `suppressMouseDown` and the key stop are c-editor and w-monaco entries; the run-state check, `.git` and `expectedSha256` are w-files entries; the dwell ratio of rung E is a w-review-ui entry. The mount delegation for a worktree path that leaves its root: the w-mounts entries ("guard: containment check dropped" and the ones beside it) show that the guard contains a path; the new `i-editor files` entry shows that `NodeFileService` hands a worktree path to the guard and reads nothing beside it (the case in `NodeFileService.test.ts`: the worktree of another agent beside it is not reached by name nor by `../`). "Main trusting the renderer's flag": no file command takes a read-only or run-state value from the renderer (the inputs are strict and hold a root reference, a path, the text and the hash), so the target has no code to mutate; section 13 of the record says so.

Results through the container, with the scratch copy of the script:

| Prefix | Result |
|---|---|
| `w-files ` | 47 killed |
| `w-monaco ` | 95 killed, 1 broken (the retry entry, then corrected and killed alone through `docker-mutate.sh`) |
| `w-threads ` | 53 killed |
| `w-review-ui ` | 64 killed |
| `i-editor ` | 4 killed (scratch copy); the two new ones also through `docker-mutate.sh`, with the counts above |

The from-check over the real script after the entries were applied: every `from` is found once and every test file exists, for the `w-` and `i-editor ` entries. The only problems left are in older `w-access` entries whose `tests` hold `-t` arguments; they are not of this step.

## Coverage

Measured in the container (`docker-suite.sh --coverage` on `src/renderer/editor`, `src/renderer/panes/files`, `src/core/editor`, `src/core/files`, Linux):

| Folder | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| `renderer/editor` (without the excluded files) | 98.08 | 94.64 | 95.42 | 99.28 |
| `renderer/panes/files` | 96.00 | 91.88 | 93.24 | 99.07 |
| `core/editor` | 96.49 | 92.53 | 100 | 98.78 |
| `core/files` | 95.76 | 85.67 | 97.92 | 97.95 |

Lines added to `vitest.config.ts`:

- exclude `src/renderer/editor/{monacoModules,monacoWorkers,index,types}.ts` (w-monaco: the Monaco entry points that only the bundle loads, and files of types and re-exports);
- `src/renderer/editor/**`: statements 97, branches 93, functions 94, lines 98 (w-monaco proposed 95, 90, 90, 96; the measured figures are higher);
- `src/renderer/panes/files/**`: statements 95, branches 90, functions 92, lines 98.

`core/editor` and `core/files` stay under `src/core/**`; `src/renderer/panes/review/**` stays at its line, as w-review-ui says. w-files and w-threads asked for none.

## Real Claude

`scripts/e2e-real-review-threads.mjs`, modelled on `e2e-real-notes.mjs` and `lib/realClaude.mjs` (whose `cleanEnv` is the environment scrub). The scratch directory, the repository and the app launch are made inside `try`, so the cleanup in `finally` runs on every path. One Haiku worktree agent in a temporary repository writes `discount.ts`; the policy raises `check.none` to rung C so that the person decides, and the reviewer runs on Haiku with `usdPerRun 0.25` and a few turns. When the changeset waits for the person, the script makes a line thread on the rate line and a file thread, and sends back. It checks that the second changeset changed the rate line and added a comment at the top, and that both threads hold an agent reply.

Launch flags: every 200 ms the script reads the process list and records each Claude process below the app (the `claude` binary, the CLI script run by node, or a process with `--output-format stream-json`). A subcommand that starts no session passes (`claude auth status`, which the app runs for the plan indicator). Every other process needs `--model` Haiku, `--max-budget-usd` at most 0.25, `--setting-sources user`, `--strict-mcp-config`, and an `--mcp-config` file whose servers are the app's own on the loopback address. The script requires at least one worker launch and one reviewer launch.

The `--mcp-config` of a launch names the app's MCP server under its names `app` and `agide-browser` (`McpServerName` in `core/mcp/types.ts`; `agide-browser` is added to every session that has a grant). The check accepts these names on the loopback address and nothing else; section 7 of the record now says so.

Runs after the change, all after the clean build:

| Run | Result | Why |
|---|---|---|
| 1 | not ok, 66.8 s | `claude auth` (no flags) was counted as an agent; every launch named `agide-browser` beside `app` |
| 2 | not ok, 47.3 s | the same `claude auth` process; the server check then accepted the app's two endpoints |
| 3 | ok, 49.2 s | five processes: `claude auth` (passes as a subcommand), two worker launches (`--session-id`, then `--resume`; budgets 0.25 and 0.245) and two reviewer launches (budgets 0.18 and 0.178), all Haiku with `--setting-sources user`, `--strict-mcp-config` and the app's servers |

Run 4, after the review asked for every occurrence of each flag, every value of every `--mcp-config`, and cleanup steps of their own (after a clean build): `ok: true`, 46.0 s. Every session launch carries `--model haiku` and `--max-budget-usd` twice: once from the swarm runtime (the agent's remaining budget) and once from `AGIDE_CLAUDE_ARGS` of `lib/realClaude.mjs` (0.25); both values keep the rule. The parsing was tried first on sample command lines with node in the scratch directory: a line that keeps every rule passes; a second `--model opus`, a second `--max-budget-usd 5`, a second `--setting-sources user,project`, a second `--mcp-config` value or flag naming another server, an unreadable config, a missing `--strict-mcp-config` or `--max-budget-usd`, and a subcommand other than `auth` each fail; node running the CLI script and `claude auth status` pass.

In run 3 the worker spent 0.011 USD in seven turns, the reviewer reservation was 0.18 USD, and both threads hold a reply with state `done`; the second changeset starts with a comment and has `rate = 0.1`.

`e2e-real-review-ladder.mjs` makes its scratch directory and launches the app before its `try`, the same pattern; it is not of this step and is unchanged.

## Open question for the owner

The worker's call of `report_outcome` in `acceptEdits` mode raises an approval card ("worker wants to run Report Outcome"), which the script answers with Allow. This follows from the current rules: the worker launch has no `--allowedTools`, `acceptEdits` approves only edits, and the reviewer launch has `allowedTools: [REPORT_REVIEW_TOOL]`. The launch is unchanged. Allow `mcp__app__report_outcome` for the worker, or keep the approval?

## Gate

First round:

| Command | Result |
|---|---|
| `docker-suite.sh src/main/modules src/renderer/editor src/renderer/panes/review src/renderer/panes/files src/core/review src/core/editor src/core/files` | 142 files passed, 3 failed with 8 tests, all known: `ProcessCheckExecutor` (1), `ProcessSweep` (2), `main/modules/review` (5) |
| `pnpm visual-check --hidden --only editor` | exit 0, seven shots; looked at: code light and dark, Trojan-source marks, the mounted Markdown with dead links and the image as text, the agent menu, the worktree read-only banner, the unsaved edit after the stop |

After the fixes of the review:

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | exit 0 |
| `pnpm parity` (host) | ok, `docs/parity.md` unchanged |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `hygiene.sh` (host) | nothing found |
| host vitest: `useSlotRetry`, `CodeEditor`, `DiffView`, `NodeFileService`, `editorModuleGraph` tests | 5 files, 101 tests passed |
| `docker-suite.sh src/renderer/editor src/core/files src/main/modules` | 55 files passed, 1 failed with 5 tests, the known `main/modules/review` |
| `electron-vite build`, then `pnpm check:bundle` | exit 0; renderer bundle ok, 94 files, 7322 KB |
| hidden e2e: `editor`, `files`, `review`, `reviewLadder`, `notes`, `mounts`, `theme`, `tasksPane`, `app` (`--workers=1`) | 55 passed in 3.0 minutes |
| `node scripts/e2e-real-review-threads.mjs` after the build | see "Real Claude": ok on the third run, 49.2 s |
| last round: `pnpm typecheck`, `electron-vite build`, hidden e2e `editor`, `notes`, `review` (the last two without the `unsafe-eval` filter), the real-Claude script | exit 0; exit 0; 23 passed; ok, 46.0 s |

Observations from the screenshots, not changed here: the entries "Open swarm" and "Open files" of the agent's tree menu have no icon, unlike the others; the folder of a swarm with one agent reads "1 of 4 agents running".

## Differences from the brief and the record

- The jitless setting is in its own module that `main.tsx` imports first, not a statement in `main.tsx`: imports run before the statements of a module, and the schemas are made at import time.
- The `!waiting` entry is tested by a new hook test, `useSlotRetry.test.ts`; in the editor tests the mutant loops and the run ends without a failed assertion.
- The real-Claude check accepts the app's two MCP endpoints (`app`, `agide-browser`); section 7 says "the app server only".
- The record's row, sections 7, 8 and 13 now describe the routing (wired by w-editor, Markdown in the mount's view), the policy rule from the first script with jitless zod, the cases of a code file, a mounted Markdown file and a note with what each spec checks, the new e2e cases, the section 7 targets without code of their own, and the app's MCP server under its names `app` and `agide-browser`.

## Files touched

- `app/package.json`
- `app/e2e/editor.spec.ts` (new)
- `app/scripts/lib/visual/phaseEditor.mjs`
- `app/scripts/mutation-checks.mjs`
- `app/scripts/e2e-real-review-threads.mjs` (new)
- `app/src/main/modules/editorModuleGraph.test.ts`
- `app/src/renderer/main.tsx` (the first import)
- `app/src/renderer/zodJitless.ts` (new)
- `app/src/renderer/editor/useSlotRetry.test.ts` (new)
- `app/src/renderer/editor/CodeEditor.test.ts`, `app/src/renderer/editor/DiffView.test.ts` (one case each)
- `app/src/core/files/NodeFileService.test.ts` (one case)
- `app/vitest.config.ts`
- `docs/decisions/0047-editor-and-review-gui-architecture-and-contracts.md`
- `docs/measurements/i-editor.md` (new)

No builder source file was changed; `main.tsx` is the renderer entry, changed as the review asked.
