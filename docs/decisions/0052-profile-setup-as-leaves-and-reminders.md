# 0052 Profile setup as tree leaves and inbox reminders, an own-folder default profile, and copying from a Claude folder

Status: accepted (2026-12-07, the user answered "Go" to the proposal below)
Date: 2026-12-07
Proposed by: the main session, from the user's first start of the app
Inputs: 0016, 0017, 0021, 0022, 0033, 0050; `app/src/renderer/panes/SetupPane.tsx` and its tests, `app/src/main/modules/profile.ts`, `app/src/core/profile`, the inbox and tree services

## Context

The user set up a new profile for the first time on 2026-12-07 and said:

> "Open login terminal" opens the terminal behind the setup dialog window so it is not really visible and not intuitive.

Earlier the same day the user asked for Agide to run on its own copies of the Claude login and settings, so that it does not touch `~/.claude`, `~/.claude.json` or the default Keychain entry, since the CLI default moves when the account is switched with cswap. The user then proposed that setup be a leaf in the tree, and then that the setup steps be reminders in the inbox, tied to leaves in the tree:

> I would like to have some sort of reminder / bookmark for people, in case they skip some of setup initially. Also, this allows people to set things up in the order they see fit.

Findings in the code that this record builds on:

- The setup card is a popover anchored to the profile name in the title bar. "Open login terminal" creates a folder and a terminal session and never closes the popover or focuses the new leaf, while task start focuses its leaf. The terminal therefore stays behind the popover.
- The default profile adopts the CLI's login (`cli-default`) and uses the tool credentials of the environment (`inherit`). Only profiles with isolated tool credentials show the setup card.
- The settings of a profile have a step for git identity (`profile_set_git`). The settings for an ssh key exist in the schema and in the generated files (`toolFiles.ts`) and have no command and no view. GitHub login has no command and no view either.
- A tree leaf can sit at the top level. The inbox has the kind `reminder`, the state machine `new`, `seen`, `snoozed`, `done`, a link to a tree node, a dedupe key, and a low urgency that never notifies and never counts as unread.

## Decision

### 1. Summary

1. Setup is a folder of leaves at the top of the profile's tree. Each step has its own leaf, and the steps are independent: the user does them in any order.
2. Each step that is not done has a reminder in the inbox. The reminder links to the step's leaf. The leaf stays in the tree as the bookmark after the reminder is dismissed.
3. The app checks the steps by itself and resolves the reminder and marks the leaf when a step is done. The setup popover is removed.
4. The `default` profile of a fresh app root gets its own Claude folder and isolated tool credentials, like every other new profile.
5. A step copies settings from an existing Claude folder into the profile's own folder, as a copy of files the user ticks, with further copies available from the same leaf.

### 2. Amendment of 0022

0022 section 1 ("Default profile and the existing login") says the default profile adopts the Claude login the app sees. That applies only to an app root that holds data of milestone 1 (the migration copies at least one milestone 1 file or directory). The migration of a fresh root, one without such data, writes the default profile as `{ mode: 'directory', path: profiles/default/claude }` with `tools: { mode: 'isolated' }`, and ignores `CLAUDE_CONFIG_DIR` of the environment. The store that runs without an app root (tests and `AGIDE_USER_DATA`) is unchanged.

Using the CLI's own login stays possible as an explicit choice: the user edits `profiles/<id>/settings.json` and sets `claudeConfig` to `{ "mode": "cli-default" }`. The README says so. A choice in the new-profile form is a follow-up.

0022 section 4 step 3 (the setup pane in a new profile's window) is replaced by section 3 to 6 of this record. The login still runs in a terminal session with the profile's `CLAUDE_CONFIG_DIR`; the app still reads only the exit code and `authMethod` of `claude auth status`.

### 3. Steps

| Step id | Title | Required | Done when | Surface |
|---|---|---|---|---|
| `login` | Sign in to Claude | yes | `claude auth status` with the profile's environment exits 0 | the leaf starts a login terminal and opens it beside itself |
| `git` | Set the git identity | yes | `settings.tools.git` is set | name and e-mail fields |
| `copy` | Copy settings from a Claude folder | no | the setup state file holds `copy`, written when an apply writes an entry | source choice, checklist, result |
| `github` | Sign in to GitHub | no | `gh auth status` with the profile's environment exits 0 | a button that signs in with the browser (the one-time code and the address show in the leaf), and the command for the user's own Terminal as a fallback, with a copy button and a check button |
| `ssh` | Choose an ssh key | no | `settings.tools.ssh` is set and its socket and public key paths exist; this does not establish that the agent holds the key | agent socket and public key file fields |

A step has one of three states: `done`, `open`, `skipped`. After seeding, `skipped` is a step that is not done and has no open reminder: the user dismissed it, deleted its leaf, or the reminder is gone. The exception is a lost login (the check fails and the latest login reminder was resolved with `acted`): that step is `open` and gets its reminder posted again. The `copy` step does not exist for a profile whose `claudeConfig` is `cli-default`: it has no leaf and no reminder, since there is no folder of its own to copy into. The overall state `allSet` holds when the required steps are done. Nothing is removed from the tree by the app when everything is done.

GitHub and plugins: the app has no terminal for a command other than `claude`. The `github` step signs in without one: the app runs `gh auth login --hostname github.com --git-protocol https --web --insecure-storage --skip-ssh-key --clipboard=false` as a child process with the profile's environment and no standard input. gh writes the one-time code and the address to standard error and waits for the browser, and the leaf shows both. Cancel ends only that child. The command with `GH_CONFIG_DIR` and the profile’s `GIT_CONFIG_GLOBAL` for the user's own Terminal stays as the fallback. The plugin list of the `copy` step shows shell commands with `CLAUDE_CONFIG_DIR` set, for the user to run in their own Terminal. A terminal leaf for such commands is a follow-up.

A task started from a pull request in a profile where `gh` is not signed in fails with the code `gh_not_signed_in`, and the dialog that shows the error offers "Set up GitHub", which opens the `github` leaf.

### 4. Tree, leaves and reminders

- The folder is titled "Set up <profile name>" and is created at the top of the tree. Its children are one leaf per step, in the order of the table, of the surface type `profile-setup` (constant `SURFACE_PROFILE_SETUP`) with the step id as `surfaceId`. The leaf title is the step title. The login terminal is a normal session leaf in the same folder. The service knows it by its working directory, which is the login directory of the profile, so another session in the setup folder is not taken for it and starts no poll of the login.
- The setup folder is the folder that the setup service made. The service records the id of the tree node in `setup.json` when it creates the folder, and finds the folder by that id alone, so a rename, a move below another folder and the removal of its leaves leave it the setup folder. No title makes a folder the setup folder, since an agent can give the folder of its own scope any title. A step leaf that the user moves into another folder does not take the setup along. When the folder is deleted, the next action that needs one creates another folder and records it. An id that cannot be written holds until the app ends, and the service writes it again at the next status or check that finds another id in the file. When the app ends before that, the next start knows the folder that the file names, or, when the file names none, goes by the step leaves as below. A folder that the user reuses for other work stays the setup folder until it is deleted.
- A profile can have no recorded folder: an earlier version of the app set it up, or `setup.json` is damaged, was rewritten by an older build, or comes from a newer one (a `schema` above 1, whose `folderId` is not read). There the setup folder is the one folder that holds step leaves at the start of the app, and only while it holds one. Its id is not recorded, since the user can have moved a step leaf into the folder of an agent: once the user removes the step leaves from a folder, no later step leaf or login terminal goes there. When no folder or more than one holds step leaves, the profile has no setup folder until an action needs one and creates it. The check that finds a lost sign-in creates it too, for the step leaf that its reminder names.
- A step has one leaf. When the service creates the setup folder, it moves the step leaves that lie in other folders into it, and when an action needs the leaf of a step that lies elsewhere, the leaf moves back into the setup folder. Its id stays, so the reminder keeps its link. A profile in which an earlier version made two leaves for a step keeps the second one where it lies.
- The surface type is not offered by the tree's "add" menus.
- A reminder is an inbox item: `kind: 'reminder'`, `urgency: 'low'`, `source: 'app'`, `origin: 'setup'`, `folderId: null`, `linkNodeId` the step's leaf, `message` the step title, `details` one sentence of what the step does, `textAuthor: 'app'`, `payload: { step }`, `dedupeKey: 'setup:<step id>'`. Low urgency never notifies and does not count toward the badge. The items show in the inbox pane.
- Every reminder that links a leaf has an Open button. It focuses the leaf and, in the Session layout where the inbox and the surface host share a tab group, brings the step view to the front. Later is the existing snooze. Dismiss resolves the item with `dismissed` and the step becomes `skipped`; the leaf stays.
- The app resolves a reminder with `acted` when its step is done. A leaf shows a done chip in that case. The git and ssh leaves offer Change, and the copy leaf offers further copies.
- Deleting a step leaf resolves its open reminder with `dismissed`, unless the setup folder holds a leaf of that step. Deleting the setup folder does so for every step.
- If the `login` check fails later for a step whose latest reminder was resolved with `acted`, the app posts a new reminder "Sign in to Claude again" and recreates the leaf if it is missing. This is the only step that is re-posted.
- The command `setup_open` (the quick command bar of 0053 proposes it as "Open Set up <profile>" and, with a step, as "Open the setup step <step>"; no application menu entry offers it) focuses the first open step, recreating the folder, the missing leaves and the reminders of every step that is not done, `skipped` ones included. With a `step` it touches only that step: it recreates the leaf (and the folder when missing), posts the reminder again when the step is pending, and focuses the leaf. The answer carries the status and the `focusedNodeId`. When no leaf opens, the quick bar explains that the profile uses environment sign-ins that every setup step is complete, or that the requested step does not apply to the profile.
- The reminder column that links to the leaf is cleared by the database when the leaf is removed, so the module listens to the tree's removal events and dismisses the reminders by their dedupe key.

### 5. Seeding and checks

- On its first start, a profile with isolated tool credentials gets the folder, the leaves and the reminders of the steps that are not done. The file `profiles/<id>/setup.json` (mode 0600, atomic writes, schema 1) holds the marker `seededAt` (ISO time), the record of the copy step and `folderId`, the id of the setup folder (section 4). It is a file of its own, and `settings.json` is not changed by setup: the settings schema refuses keys it does not know, so a build older than this one still opens a profile that this build has seeded. With the marker present, later starts neither create nor repeat anything. The checks of the steps run on every start, resolve what is done, and re-post the login reminder as in section 4. A `setup.json` written by a newer build (a `schema` above 1) counts as seeded and this build never rewrites it. A file that cannot be read in any other way reads as empty, so the profile is seeded again and the file is replaced on the next write. A step that the profile does not have (the `copy` step under `cli-default`) has no reminder: an open one from before a change of the setting is dismissed.
- The first start focuses the `login` leaf, or the first open step when the login is done. The request is held until the window can show it, and applies only if the current node is unset or unchanged since setup started.
- A profile that is not isolated (the milestone 1 default) has no setup.
- The login check and the GitHub check spawn their tools with injected runners, so tests run without the real binaries. The checks run at start, after a step action, when a login session of the profile exits, on "Check again", and every few seconds while a login session of the profile is running.
- The module `setup` comes last in the module order, after `files`: it needs the profile service, the tree, the inbox, the sessions and the command registry.

### 6. The copy step

The profile’s target `.claude.json` is read through an opened configuration directory, as a regular file owned by the user, without following a file link or waiting on a special file, within the configured byte limit. A refused target produces `unreadable_target`; a copy never merges its contents. Hard links and resolved user-linked configuration directories are accepted. Source link rules are unchanged.

Sources offered: `~/.claude` when it exists, the Claude folder named by `CLAUDE_CONFIG_DIR` of the environment when it differs, the Claude folders of the other profiles of this app, and a path the user types. The source is never modified.

What is offered for copying, as an allow-list; nothing else is read or copied:

| Item | How |
|---|---|
| `settings.json` | copied as is; the preview names the environment variables it defines (names only; names that look like a secret are marked) and says that hook paths move when their regular target exists in the profile |
| `CLAUDE.md` | copied |
| `skills`, `commands`, `agents`, `hooks` | copied as directories |
| user-level MCP servers | the entries of `mcpServers` in the source's `.claude.json`, merged into `<profile claude dir>/.claude.json`; each server is ticked on its own; the preview shows name and transport and marks environment values, headers, header helpers, credential-bearing addresses anywhere in the entry, uninspected arguments and paths into the source; values are never shown in the app |
| plugins | not copied: they store absolute paths into the source folder; the preview lists the marketplaces and plugins and builds commands for supported sources; a remote source with a revision, path or headers gets a manual-add note because those options are not preserved |

Never copied: the login, `.claude.json` apart from the ticked servers, `projects`, `history.jsonl`, `sessions`, caches, `plugins`, `shell-snapshots`, `ide`, and everything else not in the table.

Rules of the copy:

- No existing file or entry in the target is overwritten unless the user ticks "Replace what exists". The result lists copied, skipped and replaced entries beside the selection form. An empty copy keeps the step pending and explains how to change the selection. A profile `settings.json` that is a symbolic link is kept and listed as skipped even with "Replace what exists".
- Settings are written after the selected content. A source hooks reference is rewritten only when its target entry exists below real directories in the destination. Missing, skipped and linked destination entries leave the reference in place and contribute to the warning.
- Shell words retain source spans and quote states. Plain shell script arguments, env program arguments, test words, unrelated variable arguments and trailing comments can be rewritten. Assignments and negation before a program preserve its file-test and shell-flag rules. Short option groups ending in `c` or `e` receive the command-text check, with the file-test and shell-flag exceptions. A shell with a command-string option, env split-string options, interpreter program text, continuations, unsupported expansions, globs and folder references remain for manual review. Shell keywords matter in command position. Single-quoted HOME forms are literal. Commands with sibling args and commands below mcpServers take program paths without shell escaping. File permission rules rewrite only double-slash and home forms; Bash rules also accept ordinary absolute paths and keep spaces as plain text. Results list missing files with copy advice and remaining settings locations with manual-edit advice.
- Preview retains both the typed source and its resolved folder. The view submits the typed source. The engine remembers the preview and resolves the source again before applying; a different source or a retargeted link requires another preview.
- A linked settings file requires a preview of its environment names before it can be copied. Without that preview, apply refuses it and offers manual review and copying or a regular settings file. The engine accepts selected link ids for a fresh preview under the same traversal and size rules.
- The source path is resolved (`..`, relative parts and links) before anything is read, and the resolved path is used for reads. The typed spelling also participates in path rewriting.
- A symbolic link under a copied item is followed only when its real path lies inside the real path of that item and it ends at a regular file or a directory. Every other link is an outside link, also one that points to another place inside the source (`skills/all -> ..`) and an item that is itself a link: the preview lists it (the link name and the folder it points to) and the user can tick it, one by one. A ticked link is copied as a copy of what it points to; a link inside that content that leaves it again is not followed and is reported as skipped. A link is refused, and cannot be ticked, when its target lies under one of these paths or contains one of them: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/Library/Keychains`, the app root, the `.credentials.json` and `.claude.json` of the source and of every other Claude folder the app knows (the CLI folder, the folder `CLAUDE_CONFIG_DIR` names, the Claude folders of the profiles under the app root, `profiles/<id>/claude`) with `~/.claude.json`, and the `projects`, `history.jsonl`, `sessions` and `shell-snapshots` of the source. The paths are compared as real paths of the volume (the case on disk; folded on macOS), and the home folder is both the one of the environment and the one of the account. The walk also skips any visited path under a refused path, except that a source which lies inside the app root (the folder of another profile) is walked, and a link from it into the app root is refused. A file named `.credentials.json` or `.claude.json` is never copied, wherever the walk reaches it; the name is compared with the case folded exactly when the path comparison folds it (macOS by default). A second app root, such as a copy of the app's folder, and a Claude folder that a profile names outside the app root are not known to the engine, because the settings of a profile are read only by its own process (0022): a ticked link into them copies what lies there, and only the login files are held back by name. A hard link is a second name for a file and is read like any file. A ticked link of an item that is not ticked is ignored; an id that is unknown or refused is an error and nothing is copied. Anything else that is not a regular file or a directory is skipped and reported. The copy stops with an error above fixed limits on files and bytes (50 MiB, 5000 files).
- The merge into `.claude.json` is refused while a session of this profile runs, because the CLI rewrites that file; the view says to close the login terminal first. The write is atomic with mode 0600.
- An apply that writes an entry writes `copy = { appliedAt, source }` to `setup.json` and resolves the reminder with `acted`.
- This does not weaken 0001 and 0018: the app never reads, stores or forwards a Claude login. MCP entries are configuration that the user ticks one by one, and the app writes them from one of the user's folders into another.

### 7. Contracts

Paths are relative to `app/src`. Builders keep to these names and say where they deviate.

- `core/setup/types.ts`: `STEP_IDS`, `StepId`, `StepState`, `StepStatus { id, title, required, state, detail?, leafId?, itemId? }`, `SetupStatus { needed, folderId?, steps, allSet }`.
- `core/setup/` also holds the pure parts: the step table, `computeSteps`, the seeding plan, the reminder builder, and the copy engine under `core/setup/copy/` (source discovery, preview, apply) with the file system and the clock injected.
- `core/profile/paths.ts` names `setup.json`; `core/setup` reads and writes it through a state store (a file store, and an in-memory one for a run without an app root). The profile settings schema is unchanged by setup. `core/profile/migration.ts` changes as in section 2; `schemas.ts` and `types.ts` do not change.
- `core/surfaces/types.ts`: `SURFACE_PROFILE_SETUP`.
- `core/events`: `SetupEvent` `{ type: 'setup.changed'; status: SetupStatus }`, in the `AppEvent` union.
- `main/modules/setup.ts` with `init(ctx, deps)` returning the `SetupService`; `main/context.ts` and `main/modules.ts` list it; the module-order test names it.
- Commands (none is an MCP tool, each states `mcpExempt` that agents do not set up profiles, 0017): `setup_status`, `setup_open` (menu `app`; an optional `step` limits it to that step: only that leaf is recreated and focused and only that reminder is posted again), `setup_check`, `setup_login_start`, `setup_github_info` (answers the command, the folder and `inAppLogin`), `setup_github_login_start`, `setup_github_login_cancel`, `setup_set_ssh`, `setup_copy_sources`, `setup_copy_preview` (its answer lists `outsideLinks`), `setup_copy_apply` (its input has `outsideLinks`, the ticked ones). The shapes are in `core/setup/types.ts` and `core/setup/copy/types.ts`. `profile_setup_status` is removed by the renderer part; `profile_set_git` stays. The events are `setup.changed` (the whole status) and `setup.github_login` (`state` of `waiting`, `done`, `failed`, `cancelled`, and while waiting the code and the address).
- `core/isolation/hostTools.ts`: `HostTools.execFile` returns the child process, so a caller that must end a long run (the GitHub sign-in) can read its output while it runs and end it by its own handle. The spawn site stays the one the guard test allows. `main/modules/setup.ts` passes a spawner built on it to the service as `githubSpawn`; without one the sign-in answers `failed` and `inAppLogin` is false.
- Renderer: `renderer/panes/setup/` with a step view per step and a shared header; `SurfacePane` shows it for `SURFACE_PROFILE_SETUP`; the tree gets an icon for it; `SetupPane.tsx`, its css and tests are removed; the title bar shows the profile name without the popover.

### 8. Tests

- Core: a folder that an agent gave the title of the setup folder gets no step leaf and no login session; the setup folder is found after a rename, a move, the removal of its leaves and a restart; a profile without a recorded folder, whose folder counts only while it holds a step leaf; a new folder takes in the step leaves of other folders; the deletion of a leaf keeps the reminder of a step that has its leaf in the setup folder; an id that could not be written is written later, with the file store over several starts; a session of an agent in the setup folder is not the login terminal; seeding leaves `settings.json` byte for byte as it was; step states from injected checks; the seeding plan; the marker makes a second start a no-op; a deleted leaf dismisses its reminder; the login re-post; `skipped` stays skipped across starts; the default profile of a fresh root is `directory` and `isolated`, of a root with milestone 1 data is unchanged, of the in-memory store is unchanged.
- Copy: allow-list only; symbolic link rules; limits; no overwrite without the flag; the rewrite of `hooks` paths; the merge into `.claude.json` keeps unrelated keys and is refused while a session runs; names only in the preview and no value of an env variable or a header anywhere in the output.
- Module graph: the module order; the reminders are low urgency and do not count toward the unread count; the parity table is regenerated.
- End to end, hidden: a new isolated profile on a temporary root shows the folder, the leaves and the reminders, focuses the login leaf, signs in through the fake CLI and the step turns done and its reminder resolves, a dismissed reminder keeps its leaf, and the command `setup_open` recreates it.

### 9. Security

- The setup commands are not MCP tools. The folder is created at the top level, outside the folder scope of agents that run in other folders, and the login terminal starts only in the folder that the service recorded (section 4), so an agent cannot draw it into its own scope by a title, a move or a leaf. The limits: in a profile without a recorded folder, a folder of an agent into which the user moved the step leaves counts as the setup folder until they are gone (section 4); and an agent that runs without a sandbox can write `folderId` into `setup.json` or change the database, which takes effect at the next start. A sandboxed agent cannot, because a launch whose writable directories touch the app data is refused. When the user moves the setup folder below another folder, the sessions of that folder have the login terminal in their scope. The login terminal is a session in the setup folder, and like any session it can use the app tools within its folder: it can list, rename and remove the step leaves, and removing one dismisses its reminder. The leaves hold no credentials.
- The copy reads only the allow-listed names of a source folder the user chose and writes only into the profile's own Claude folder.
- Values of settings, environment variables and MCP entries never reach the renderer; the preview carries names and flags.
- The login terminal is an ordinary session leaf with the profile's login, as before.

### 10. Builder tasks

| Task | Owns | Estimate |
|---|---|---|
| `w-setup-core` | `core/setup`, `core/profile` (settings key, migration, defaults), `core/surfaces/types.ts`, `core/events`, `main/modules/setup.ts` and its entries in `main/modules.ts`, `main/context.ts`, `main/modules/profile.ts` (removal of `profile_setup_status`), tests, the note `docs/measurements/w-setup.md` | 1.5 to 2 days |
| `w-setup-host` | `core/isolation/hostTools.ts` (the child handle) and its tests, the allow-list entry if the guard needs one, `main/modules/setup.ts` (the `githubSpawn` wiring) | 0.25 day |
| `w-setup-ui` | `renderer/panes/setup`, `SurfacePane`, tree icons and the add menu filter, title bar and `ProfileIdentity`, the removal of `SetupPane` and of `profile_setup_status`, the `gh_not_signed_in` code and the dialog action, e2e specs, README | 1 to 1.5 days |

A fresh read-only reviewer reads the whole slice after both parts, in the manner of 0050.

### 11. Risks and open points

- The start check runs `claude auth status` and `gh auth status` at every start; they are short and do not block the window, since they run after the modules start.
- The re-post of a lost login needs the earlier login reminder, resolved with `acted`, to still exist; the inbox purges done items after the retention time, 90 days by default, so a login lost after that shows the step as skipped.
- Focusing the login leaf on a first start races the window; the module holds the request until the renderer asks for the status.
- Claude Code's treatment of an enabled plugin whose marketplace is missing is not measured. The copy step copies `settings.json` as is and lists the plugin commands; a later measurement decides whether the preview should warn about `enabledPlugins`. The command names `claude plugin marketplace add <source>` and `claude plugin install <plugin>@<marketplace>` match the help output of CLI 2.1.337; running them is not measured.
- `--clipboard=false` on `gh auth login` is accepted by the help of gh 2.105.0; its effect on the output was not measured in a second run.
- A terminal leaf for arbitrary commands would let the `github` step and the plugin commands run inside the app. It is not part of this slice.
- A choice of the CLI's own login in the new-profile form is not part of this slice.

## Consequences

The first start of Agide on a fresh machine creates a `default` profile that owns its Claude folder and tool credentials and opens on a setup folder instead of a popover. A user who skips a step finds it in the inbox and in the tree until it is done or dismissed, and a lost login brings the sign-in reminder back. The CLI's own folder is never touched unless the user chooses it by editing the settings.


### Tool file maintenance

The profile gitconfig starts with the app block between complete marker lines, including the credential helper reset. Session helpers and conditional includes follow it and retain their effect across starts. Startup removes every app block and prepends the generated block. Marker lines accept LF, CRLF and EOF anywhere in the file. Generated keys inside the block belong to the app. A user's empty `helper =` inside the app block cannot be distinguished from the app's helper reset and is removed when the block is regenerated. When the app sets an identity, startup also removes name and email from plain user sections outside the block; without an app identity, session identity stays. Foreign keys inside a block move behind it as whole logical entries with their section headers. The reader accepts implicit boolean keys with comments and checks the resulting text for lost foreign keys and section context before writing. A file the reader cannot parse stays untouched and receives repair advice. A generated file without markers converts to this layout. A Git-compatible lock serializes updates; brief contention receives retries, and status reports a lock only after observing it persist. BOMs, links, non-text files, unreadable files and files over 1 MiB remain untouched. Setup checks parsing and the last value of each generated key against settings; foreign entries and byte differences do not cause a reminder. SSH public key and socket paths escape percent signs so ssh reads literal paths.

An unavailable Claude status check has no sign-in verdict. The setup service retains the last result and shows a retry instruction. Exit codes 126 and 127 have no verdict. A completed login step offers Check again when a detail accompanies its retained result. Missing SSH paths and Git file problems create reminders after seeding. A user dismissal persists with the step while its file problem exists and clears when the check finds the problem gone. A lock under observation does not clear a dismissal. App dismissals for removed steps, leaves or folders store no repair choice. Completion reflects the file checks. A settings file that will be written requires a preview with a resolved path and byte hash. Invalid JSON is copied as previewed bytes; omitted and dangling links are skipped. Settings that cannot be read or exceed the settings byte limit at both preview and copying are listed as unreadable and skipped while the selected content is copied; settings that become readable require a successful preview before writing. Invalid, empty and array settings produce manual-edit advice only when their text names the source folder. Selecting a settings.json link refreshes its names preview, preserves selections made during the refresh, and rejects a changed resolved target or content hash during copying; both describe the same file read, and apply writes the checked bytes. Preview and apply accept the engine’s file limit for link selections.

Hook commands move only when they are simple command lists. Shell program options, eval, xargs, interpreter program text and assignments containing a source path stay for manual editing. Ordinary quoted arguments, variables and comments are accepted. File permission rules, including deny rules for the hooks folder, move with the copied hooks; Bash permission paths remain plain text. Copy advice names only files present in the source; places covered by the missing-file list are excluded from manual-edit advice. Existing regular hook targets can be used without selecting hooks.

Shell flags apply to a script path only when every intervening word begins with `-` or `+`. Assignment prefixes include `+=`; redirection operands do not identify the program. Command text attached to a short `c` option stays in place and appears in manual-edit advice. Invalid JSON is scanned with decoded JSON escapes for source references. Missing-hook advice describes only settings successfully written to the profile. A refreshed checklist retains selected items, servers and permitted links offered by that preview, including choices made during the read. Selected settings present in the preview but absent during copying appear as skipped with a missing-source explanation.
