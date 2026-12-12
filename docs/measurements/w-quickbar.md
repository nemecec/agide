# Quick command bar: core, module and commands (0053)

What the core builder of the quick command bar made, and the limits and checks it holds. The renderer and the key path out of browser tabs are not part of this work.

## Where the parts live

| Part | Place |
|---|---|
| Types, limits and events | `app/src/core/quickbar/types.ts` |
| Schemas of the commands, the task source and the model answer | `app/src/core/quickbar/schemas.ts` |
| Allow-list, the facts the bar reads, the deny pattern | `app/src/core/quickbar/allowList.ts` |
| Local rules | `app/src/core/quickbar/localRules.ts` |
| Catalogue and prompt | `app/src/core/quickbar/catalogue.ts`, `prompt.ts` |
| Checks of an answer and the proposal | `app/src/core/quickbar/answer.ts`, `preview.ts` |
| Resolver: local first, the run, cancel, the login check after a failed run | `app/src/core/quickbar/QuickbarResolver.ts` |
| The setting file | `app/src/core/quickbar/settingsStore.ts` (`profiles/<id>/quickbar.json`, `ProfilePaths.quickbar`) |
| Command table, handlers and the opener tab | `app/src/core/quickbar/commands.ts` |
| Test support: a window with a tree, tabs and stand-in commands, and a fake CLI | `app/src/core/quickbar/quickbarTestKit.ts` |
| Shared parts of the print run | `app/src/core/summary/printRun.ts` (`runPrint`), `cliResult.ts` (`cliResultOf`), `summaryProcess.ts` (`SummaryCall.outputLimit`, the `purpose` of `hostToolsProcess`) |
| Module | `app/src/main/modules/quickbar.ts`, after setup in `app/src/main/modules.ts`, as a handle without a `Services` entry |

## What the module does

`quickbar_resolve` cleans the text (control characters become spaces, then it is trimmed) and runs the local rules: a pull request or a Jira source opens New task with the source, the title or id of a listed command proposes it, and the title or id of any other registered command is refused. A local mode resolve stops there. A full resolve then sends nothing when model help is off or when `detectSecret` names a detector; otherwise it runs the CLI once through `runPrint` with `summaryArgs()`, the environment of `summaryEnv` and the profile's `CLAUDE_CONFIG_DIR`, and checks the answer step by step. A local proposal and a model proposal pass the same checks: the strict bar input, the focused page, the node facts and the registry command's own input. A pull request URL that the model supplies as a source loses its query string and fragment, as the URL of the focused page does; a source that the user typed stays as typed.

The module reads the current node through `ui_get_context` and a tab's URL through `browser_tab_state`, both as the UI caller. `quickbar_open` records the `leafId` it carries, or none, and emits `quickbar.open`. `quickbar_settings_set` writes `{ "schema": 1, "modelHelp": <value> }` and emits `quickbar.settings_changed`. Without an app root the setting lives in memory.

## Limits

| Limit | Value |
|---|---|
| Typed text | 500 characters after cleaning; the command input accepts 1,000 so the handler can answer `too_long` |
| Time of a run | 20 s, then the process is killed |
| Standard output of a run | 64 KiB; the session summary keeps 1 MiB |
| Result text of the envelope | 4,096 characters |
| Reason shown | 120 characters; the answer schema accepts 200 |
| Titles the bar proposes | 60 characters, the length the preview shows, with no control, format, separator or variation-selector character |
| Setting file | 4,096 bytes |
| Runs at a time | one full resolve per profile, registered from its start until its answer: a new full resolve, `quickbar_cancel` and the module's dispose abort it, and its answer is `cancelled` |

## Login check

No login check runs before a run. After a run that fails with an exit status or an error envelope, `checkClaudeLogin` runs once with the environment of the run. A failure without an exit status (the run directory or the prompt file could not be made, the shell did not start, a signal ended the process) answers `failed` with no check. The check does not run after `cancelled`, `bad_output`, `timeout` or `no_cli`, nor for a request that was cancelled or superseded; an answer that arrives after an abort is dropped.

## Probes

| Probe | Where | Result |
|---|---|---|
| P1 (does the print run read the profile's `CLAUDE.md` under `--setting-sources user`) | not decided | to verify: neither Claude folder of this machine holds a `CLAUDE.md`, and the probe must not write one into a real folder. The README says the profile's `CLAUDE.md` may be read, as in every print run |
| P2 (fenced answers) | run on 2026-12-12 over a sample of short requests: a layout switch, a folder, a note, a task from the page, profile setup, a session, a swarm, open to the side, a delete, a merge, a weather question, an injection phrase and a layout name | every answer is the bare JSON object, with no fence and no lead-in; a run takes about two to three seconds and costs about a tenth of a cent; the destructive and off-topic phrases and the injection phrase answer no match. The parser accepts the bare object only, and the fence threshold of record section 4.5 step 4 is not reached |
| P6 (`note_create` with a `folderId` from the UI) | `quickbarModuleGraph.test.ts` | the note leaf is put in the given folder, whatever the current node, so the `note_create` entry passes the folder of the current node |

## Checks

The mutation entries of the `w-quickbar core` block in `app/scripts/mutation-checks.mjs` cover the local rules, model help off, secret-shaped text, the login check and its skips, the task source, the title cap, the focused page and the opener tab, the output limit and the purpose of the process, the setting file, the answer parser, the command's own input, the preview, the prompt, cancel on a new resolve and the environment of the run. The `w-quickbar fix` block covers hidden characters in titles, the request registered from its start, the login check for an exit status only, the cleaning of the reason and of the typed text, the source of a model answer, the commands that are no MCP tools, the facts the module reads and the purpose of the process. The renderer side is in the `w-quickbar ui` block and the renderer entries of the `w-quickbar fix` block: the Enter that is swallowed after an action, the browser view that takes the keyboard only after that key is released, the keyboard after a dialog and the modal mark of a dialog.
