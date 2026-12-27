# Profile setup: core, module and commands (0052)

What the builder measured and decided while implementing sections 3 to 9 of record 0052. The renderer is not part of this work.

## Where the parts live

| Part | Place |
|---|---|
| Pure rules: step table, step states, login re-post, seeding plan, reminder text | `app/src/core/setup/steps.ts`, `plan.ts`, `reminders.ts` |
| Orchestration: seeding, listeners, held focus request, login poll | `app/src/core/setup/SetupService.ts` |
| Checks and process runners | `app/src/core/setup/runners.ts` |
| In-app GitHub sign-in: argument list, output parser, process owner | `app/src/core/setup/githubLogin.ts` |
| Copy engine | `app/src/core/setup/copy/` |
| Module and commands | `app/src/main/modules/setup.ts` |
| State file of a profile: seeding marker and copy record | `app/src/core/setup/stateStore.ts`, `app/src/core/profile/paths.ts` |
| Fresh-root default profile | `app/src/core/profile/migration.ts` |

## Commands

All commands have `mcp: false` and an `mcpExempt` entry. Input and output shapes are in `app/src/core/setup/types.ts` and `app/src/core/setup/copy/types.ts`.

| Command | Input | Output |
|---|---|---|
| `setup_status` | none | `SetupStatus` |
| `setup_open` | `{ step?: StepId }` | `SetupOpenResult` |
| `setup_check` | `{ steps?: ('login' or 'github')[] }` | `SetupStatus` |
| `setup_login_start` | none | `SetupLoginStartResult` |
| `setup_github_info` | none | `SetupGithubInfo` |
| `setup_github_login_start` | none | `GithubLoginProgress` |
| `setup_github_login_cancel` | none | `{ cancelled: boolean }` |
| `setup_set_ssh` | `{ agentSocket, publicKeyFile }` | `{ saved: true }` |
| `setup_copy_sources` | none | `CopyListing` |
| `setup_copy_preview` | `{ source }` | `CopyPreview` |
| `setup_copy_apply` | `{ source, items, mcpServers, outsideLinks, replace }` | `CopyResult` |

Events: `setup.changed` carries the whole `SetupStatus`. `setup.github_login` carries `GithubLoginProgress`: `state` (`waiting`, `done`, `failed`, `cancelled`) and, while waiting, `code` and `url`.

## Real `gh auth login` probe

One probe, run with an empty `GH_CONFIG_DIR`, a scratch `HOME`, `GH_BROWSER` and `BROWSER` set to `/usr/bin/true`, `TERM=dumb` and no stdin. gh 2.105.0.

Arguments: `auth login --hostname github.com --git-protocol https --web --insecure-storage --skip-ssh-key`.

Output, both streams captured separately:

- stdout: empty.
- stderr: one blank line, then `! One-time code (XXXX-XXXX) copied to clipboard`, then `Open this URL to continue in your web browser: https://github.com/login/device`.
- The process kept running and waited for the browser step. It did not exit on its own within the observation time.
- Nothing was written to the config directory while it waited, so no `hosts.yml` exists before the sign-in completes.
- SIGTERM ended the process. The config directory was still empty afterwards.

The code is eight characters in two groups of four, upper case letters and digits. The parser takes the code and the URL from stderr and also from stdout, because the stream is a gh implementation detail.

Findings:

- gh copied the code to the system clipboard in the probe although the argument list had no `--clipboard`. The in-app command passes `--clipboard=false`, which the help of gh 2.105.0 lists as a valid form (`-c, --clipboard[=true|false]`). The effect of that flag on the output line was not probed again, because only one probe was allowed. The parser does not need the clipboard line.
- `gh auth status` with an empty config directory exits 1. That is the check of the `github` step.
- `--insecure-storage` writes the token to `hosts.yml` in the profile's own gh folder. Without it gh would use the system credential store, which is shared by every profile.

## Where the in-app sign-in runs

Every process spawn of the app goes through `core/isolation/hostTools.ts`, and `hostToolsGuard.test.ts` allow-lists the spawn sites. `HostTools.execFile` and `execFileBuffer` return the child process of Node's `execFile`, so a caller can read the streams of a long run while it runs and end it by its own handle. A program that is not found starts no child: the callback gets the error and the return value is undefined. The spawn site is the one in `hostTools.ts`, which the guard test allows.

`main/modules/setup.ts` builds the `githubSpawn` of `SetupService` on that. It starts the program `gh` through `hostTools().execFile` (the trusted PATH of the host code and a working directory that holds nothing), with the arguments and the environment the service gives it, a timeout of 15 minutes and a `maxBuffer` of 64 KiB. Standard input is closed at once. Data events of standard error and standard output go to the service in arrival order, and the exit code comes from the callback of `execFile` (0 on success, the numeric code of a failed exit, none when a signal or a spawn error ended the child). Cancel and the end of the app end the child by `child.kill()` on its own pid; no process group is signalled. A `gh` that is not found makes the spawner throw, and the service answers `failed` with the message that asks the user to check that gh is installed. `SetupModuleOptions.githubSpawn` replaces the spawner for tests, and `githubTimeoutMs` shortens the timeout so a test can see the child ended by it.

`setup_github_info` answers `inAppLogin: true` in the app. The module graph test runs the real spawner against a stand-in `gh` shell script on the search path: the code and the address reach the bus, cancel ends the stand-in by its pid, the timeout ends it, and an exit code 0 followed by a passing `gh auth status` resolves the reminder.

## `claude plugin` commands

The commands the preview builds. The app shows them for the user to run in their own Terminal with `CLAUDE_CONFIG_DIR='<target>'`; the apply step never runs them:

- `claude plugin marketplace add <source>`
- `claude plugin install <plugin>@<marketplace>`

Marketplace sources with credentials or a query string get a note instead of a command. Plugins installed for a project get a note.

## `.claude.json` location

A Claude folder that is the value of `CLAUDE_CONFIG_DIR` holds `.claude.json` inside it. `~/.claude` has `~/.claude.json` beside it. The copy reads the `mcpServers` object of that file for the source and merges the ticked servers into `.claude.json` inside the target folder: temporary file with mode 0600, then rename. Preview and result carry server names and marks (`env`, `headers`, `url-credentials`), never values.

## Setup state file

The seeding marker, the record of the copy step and the id of the setup folder live in `profiles/<id>/setup.json`: mode 0600, written atomically, `{ schema: 1, seededAt?, copy?: { appliedAt, source }, folderId? }`. `settings.json` is not changed by setup. The settings schema refuses keys it does not know, so a build older than the setup slice, started on a profile this build has seeded, opens it. A missing file reads as empty. A file that cannot be read, is too large, is a link, is not valid JSON or fails the schema with `schema` 1 or no `schema` also reads as empty, is left as it is, and is replaced at the next write; the profile is then seeded again, which creates only what is missing. A JSON object whose `schema` is a number above 1 was written by a newer build: it reads as seeded (its `seededAt`, or a fixed marker when that is not a readable time), so nothing is seeded again, and this build never writes the file; its `folderId` is not read, and the copy record and the folder id of a run stay in memory for that run. A run without an app root keeps the state in memory.

`copy.source` is the real path of the folder the settings were copied from.

## Steps that do not exist

The `copy` step exists for a profile with isolated tool credentials and a Claude folder of its own (`claudeConfig` mode `directory`). For a profile whose `claudeConfig` is `cli-default` it has no leaf and no reminder, is not in the status steps and does not count for `allSet`. When a profile changes to `cli-default`, the next reconcile dismisses the open copy reminder. When a profile changes to the tools of the environment (`tools.mode` `inherit`), it has no steps, and the next reconcile (`setup_status`) dismisses every open setup reminder and posts none again. The leaves stay until the user deletes them. A profile whose tools change back to isolated has every step skipped: the app dismissed the reminders while the tools were the environment's, and a dismissed reminder reads as a skip, so a login that is lost afterwards is not posted again either. `setup_open` brings the steps back. `setup_copy_sources`, `setup_copy_preview` and `setup_copy_apply` answer `refused` for such a profile and for one without isolated tools. `setup_github_info` and `setup_github_login_start` answer `invalid_input` for a profile without isolated tools, like the other setup commands.

## `setup_open` with a step

Without a step the command recreates the folder, the missing leaves and the reminders of every step that is not done, skipped ones included, and focuses the first of them. With a step it touches only that step: it creates the leaf (and the folder when missing) whatever the state of the step, posts the reminder when the step is not done and has none, and focuses the leaf. The other steps keep their leaves and reminders, and a skipped step stays skipped. The result carries `focusedNodeId`. A step the profile does not have gives the status and no focus.

## Copy source and symbolic links

The source path is resolved with `realpath` before anything is read; the resolved path is the one the preview reports, the hooks rewrite uses and the copy record keeps. A source that resolves to the profile's own Claude folder is refused.

A link in a copied item is followed without a tick when its real path lies inside the real path of the item, `<real source>/<item>`, and it ends at a regular file or a directory. Every other link is an outside link: one that leaves the source, one that leads elsewhere inside the source (such as `skills/sibling -> ../agents`), and an item that is itself a link (such as `commands -> agents`). The preview lists it in `outsideLinks` as `{ id, item, name, targetDir, refused? }`: `id` is `<item>/<path of the link inside the item>` (the item's name when the item itself is the link), `targetDir` is the real folder the link leads to (the folder that holds the file for a link to a file) with the home folder written as `~`, also for a folder inside the source.

The sensitive paths are `.ssh`, `.aws`, `.gnupg`, `.config/gh`, `Library/Keychains`, `.claude/.credentials.json` and `.claude.json` of the home folder of the environment and of the home folder of the account (`os.userInfo().homedir`), the app root, the login and the account file (`.credentials.json` and `.claude.json`) of the source, of the folder `CLAUDE_CONFIG_DIR` names and of the Claude folder of each other profile, and `projects`, `history.jsonl`, `sessions` and `shell-snapshots` of the source, which the copy never reads. The Claude folder of another profile is `profiles/<id>/claude` below the app root: only a profile's own process reads its settings (0022), so a folder that the `claudeConfig` of another profile names elsewhere is neither offered as a source nor on this list, and its login files are held back by name wherever the walk reaches them. Each is resolved to its real path when it exists, and kept as written as well. On macOS the comparison ignores the case of letters, and `realpath` answers the case of the names on disk, so `~/.SSH` is `~/.ssh`. `refused: 'sensitive'` is set when the target lies inside a sensitive path or holds one, so a link to `~`, `~/.config`, `~/Library`, `~/.claude`, the parent of the app root or the source itself cannot be ticked, while a link to `~/.claude/skills` can. As a second guard, the walk skips every real file and directory inside a sensitive path with the reason `sensitive`, whichever way it was reached; for a source inside the app root (the folder of another profile) the app root does not count for paths inside that source, while its login and account file do. As a third guard, the walk skips a regular file named `.credentials.json` or `.claude.json` at any depth, also when a link of another name leads to it. The name is compared with the letter case folded exactly when the path comparison folds it (macOS by default), for the file's own name and for the name of the real file a link leads to: on that volume `.Credentials.json`, `.CREDENTIALS.JSON` and `.Claude.json` are the login files and are skipped as `sensitive`, and on a volume that keeps case they are other files and are copied.

`setup_copy_apply` takes the ids the user ticked in `outsideLinks` (default none). A ticked link is copied as content, a regular file or a directory, and counts against the file and byte limits. An id that no link of the ticked items has, and the id of a refused link, are errors and nothing is copied. Inside a ticked outside folder, a link is followed when it stays inside that folder. Every link the walk does not follow is skipped and reported in the result: `outside-link` for an unticked link or a link that leaves a ticked folder, `sensitive` for a refused one. The preview lists the outside links of the items in `outsideLinks` and not again among the skipped entries of the item. A link to a missing target, a device, a socket or a pipe is skipped and reported.

A source path with `..` is resolved by the system `realpath`, so every part before the `..` must exist.

Limits: the walk and the copy are separate steps. A source file that is replaced by a link between them is read through that link. A hard link is another name for the same file, so the rules by path do not see it: a hard link inside an item to a login file is read like any file (unless its own name is one of the login names). A second app root, such as another Agide folder with a stable copy of the app's data, is not known to the engine: a ticked link into it copies what lies there, the tool folders of its profiles included (their `gh` and `aws` folders), and only the login files are held back, by name.

## Hooks paths in `settings.json`

With `settings.json` and `hooks` ticked together, each place that names the source hooks folder is changed to name `<target>/hooks`. The forms are the real source path, the path as typed with `..` resolved, and, when the source lies below the home folder, `~/...`, `$HOME/...` and `${HOME}/...`. A longer name that starts with the source folder, such as `.claude-other`, matches nothing, and neither does a path after a `-` that is part of a longer name (`a-$HOME/.claude/hooks/x`); a path after the `-` of the shell's default value form (`${NAME:-$HOME/.claude/hooks/a.sh}`, and likewise after `:+`, `:?` and `:=`) is a place like any other. The form without the colon (`${NAME-...}`) is not recognised. The result counts the places left that name the source folder in any of those forms.

The shell commands of the file are the strings below a key named `command` at any depth, except below a key named `mcpServers`, and the top-level settings `apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport` and `otelHeadersHelper`. The `command` of an MCP server starts a program without a shell. Every other string, such as a permission rule, an `env` value or an MCP server's `command`, gets the target path as it is. The target path often holds a space (`~/Library/Application Support/agide`), so in a command the replacement follows the shell quoting of the string. The string is scanned from its start for single quotes, double quotes and a backslash that escapes the next character outside single quotes. Inside quotes the target path is written as it is. Outside quotes each character the shell treats specially (space, tab, `'`, `"`, `\`, `$`, backtick, `;`, `&`, `|`, `<`, `>`, `(`, `)`, `*`, `?`, `[`, `]`, `{`, `}`, `~`, `#`, `!`) gets a backslash in front. A place that follows a backslash, and a place where the path cannot be written (a newline in it, the enclosing quote character, or inside double quotes a `$`, backtick or backslash), stays as it is and counts as left. The scanner does not follow command substitution, backticks, here-documents and `$'...'` strings: when the target path holds a character the shell treats specially, a command that contains `$(`, a backtick, `<<` or `$'` keeps every place and counts them as left. When nothing is changed the file is copied byte for byte. A `settings.json` above 1 MiB is not read: the preview carries no variable names and no count of source references for it, and the copy skips it as `unreadable`, also when `hooks` is not ticked and nothing would be rewritten.

## Dispose

`SetupService.dispose` sets a flag. A check that runs at that point, the start sequence, a `setup_open` that waits behind a check, a login terminal that is starting and a GitHub sign-in whose check runs at that point stop at the flag: no timer is scheduled, the poll does not start, nothing is focused or opened beside a leaf, nothing is written to the inbox or the tree and nothing is announced afterwards.

## Fresh-root default profile

A root without profile data gets a profile named `default` with the `directory` Claude folder `profiles/default/claude` and `isolated` tools, built in the staging folder that is renamed to `profiles/`. A root that holds data of the first milestone gets a `default` profile with environment tools and the home Claude folder.

## Open points

- The effect of `--clipboard=false` on the output of `gh auth login` was not measured in a second run.
- The `claude plugin` commands that the copy preview builds match the help output of the installed CLI; running them was not measured.


## Profile Git settings, December 2026

A real Git invocation in a temporary home with system configuration disabled returned the profile identity from `git config --global user.email`. Replacing `include.path` preserved that identity. A credential helper for another host returned its fixture username after a tool-file update. A session edit of the generated identity was replaced by the profile identity at that update. The probe used local files and no network.
