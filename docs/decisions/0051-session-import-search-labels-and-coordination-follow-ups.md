# 0051 Session import, session search and labels, and coordination follow-ups

Status: accepted for build (2026-12-12), reviewed against the code at 2ad478b; built (slices 1 to 6, 2026-12-12 to 2026-12-15). Open (section 17): the shape script has no recorded run on the user's folders, P-i2 is measured in part, and P-i3 to P-i7, P-i10 and P-i11 have no recorded result. The user's decisions of 2026-12-06 and 2026-12-12 are in section 19.
Date: 2026-12-06, revised 2026-12-12
Proposed by: the main session (an agent), from the user's decisions of 2026-12-06 and a read-only survey of the code; reviewed by an agent that did not write it (0003) against the code at 2ad478b (0050 as built, 0052 profile setup, 0053 quick command bar); on 2026-12-12 the user asked to build it after the quick command bar, and the answers of section 18 follow their recommendations
Inputs: 0003, 0004, 0005, 0017, 0021, 0022, 0033, 0037, 0050, 0052, 0053; `docs/measurements/c-coord.md`; the code in `app/src/core/session` (`PtySessionService.ts`, `SessionStore.ts`, `launchArgs.ts`, `types.ts`, `agentText.ts`, `profileLaunch.ts`), `app/src/main/modules/session.ts`, `app/src/main/modules/setup.ts`, `app/src/core/profile` (`types.ts`, `profileEnv.ts`, `FileProfileStore.ts`, `FileProfileRegistry.ts`, `migration.ts`, `claudeLogin.ts`), `app/src/core/setup/copy` (`fsPort.ts`, `claudeJson.ts`, `links.ts`, `sources.ts`, `types.ts`), `app/src/core/summary` (`transcriptInput.ts`, `transcriptLocation.ts`, `printRun.ts`, `summaryText.ts`), `app/src/core/agents/transcriptFiles.ts`, `app/src/core/usage/SessionWatcher.ts`, `app/src/core/tasks` (`parseSource.ts`, `promptComposer.ts`, `TaskStartService.ts`, `TaskStartStore.ts`, `claudeTrust.ts`), `app/src/core/access` (`types.ts`, `SqliteAccessBroker.ts`), `app/src/core/coord` (`rules.ts`, `types.ts`, `messages/scope.ts`, `messages/createMessageHandlers.ts`, `lockdir/createMachineLocks.ts`, `lockdir/SqliteMachineLocks.ts`, `InMemoryLeaseService.ts`), `app/src/core/isolation` (`srtSettings.ts`, `agentWritable.ts`), `app/src/core/quickbar/allowList.ts`, `app/src/core/mounts` (`NodePathGuard.ts`, `desktopDialogs.ts`), `app/src/core/store/Store.ts`, `app/src/renderer/layout/LayoutHost.tsx`, `app/src/renderer/panes` (`TreePane.tsx`, `AgentHistoryPane.tsx`, `coord/CoordinationPane.tsx`), `app/src/renderer/dialogs`, `app/src/renderer/ui/Banner.tsx`; the shape of real transcripts and account files on the user's machine, read on 2026-12-06 (section 17 says which of these facts wait for the shape script)

## Context

On 2026-12-06 the user wrote:

> I'm currently using Claude from TUI and from desktop app. How can we make it easier to import those sessions to Agide? I guess agents can read the sessions from Claude but maybe we need to add something so it is easier to build up the relevant state inside Agide? Or maybe the tools are already there?

> I'm also using cswap and cdesk helper scripts to switch between Claude profiles

The helper scripts keep one Claude configuration folder per account (`cswap`) and one desktop-app data folder per account (`cdesk`). A session can therefore sit in the CLI's own folder, in a per-account folder, or, for the desktop app, in the CLI's own folder with its title and account only in the desktop folder. The user does not want to know any of this to import a session.

The user then decided the shape of the feature in later messages: it comes ahead of the apps of 0033; Agide finds the folders by itself in a short list of places that the user can change; sources are named by Claude account e-mail; the user chooses the target profile; Agide records every import and hides imported sessions by default; the dialog has a text search over titles; the sessions view needs text search and a lookup by Jira ticket or pull request with a relation (created, mentioned, review); the agent may attach the review label. Section 19 lists each decision with its date.

On 2026-12-06 the user also answered open points of the coordination slice (0050): a lock directory that cannot open gets a retry and a visible banner, and a swarm agent and the task session it started need a way to talk and report progress. Section 9 designs these follow-ups, since they change the code of 0050.

This record is an audit of what exists, the design, the contracts, the slices and builder tasks, the tests, the security rules, estimates in the units of 0005, risks, the probes that decide the open technical points, and the answered questions. It changes no code and no earlier record; the amendments it asks for are in section 10.

## Decision

### 1. Audit: what exists and what the import needs

Facts from the code at 2ad478b. Where something does not exist it says so.

| Area | What exists | What is missing |
|---|---|---|
| Session leaf | A leaf has `surfaceType: 'claude-session'` and `surfaceId` equal to the Claude session id (`LeafNode`, `core/tree/types.ts`). A session row stores `id, folderId, title, cwd, launchPath, permissionMode, createdAt` (`PersistedSession`, `SessionStore.ts`). | No profile id, branch, origin or "imported" mark on a row. |
| Start and resume | `session_create` makes the row, then the leaf (`main/modules/session.ts`). `resume(id)` needs a stored session in state `exited` and runs `claude --resume <id>` (`PtySessionService.resume`, `launchArgs.ts`). | `--fork-session` appears in no code, only in notes. The service loads its sessions from the store when it is built and has no method that registers a session without launching it. `create({ id })` with an id the service holds is refused by the service itself ("session id ... is in use", `PtySessionService.ts`). The module closes at start any stored session that has no leaf (`main/modules/session.ts`), so a row and its leaf must be made together. |
| Resume facts from probes | `--resume <id>` keeps the id and appends to the same transcript. It works from another working directory, because the CLI finds the session by id. `--fork-session` gives a new id and a new transcript. Live `--resume` processes on one id coexist and write to the same file. An unknown id exits 1 with "No conversation found". | 0004 did not probe these flags in the PTY; the stage-2 probes did (`notes/probes-stage2.md`, P7): `--resume <id> --fork-session --session-id <new>` forks into the chosen id and leaves the original unchanged, and `--resume <id> --session-id <new>` without `--fork-session` exits 1 with an error that names `--fork-session`. P-i1 re-checks this on the current CLI version. |
| Profile | A profile is a process with its own `app.db` under `profiles/<id>/data/`. `ProfileSettings.claudeConfig` is `{ mode: 'cli-default' }` or `{ mode: 'directory', path }`; `ProfileSettings.isolation.provider` names the isolation provider. For `directory` mode the launch sets `CLAUDE_CONFIG_DIR`; for `cli-default` it does not, and the CLI uses `~/.claude` and `~/.claude.json`. Since 0052 a fresh install's default profile is in `directory` mode with a Claude folder of its own (`profile/migration.ts`); only a profile migrated from milestone 1 data keeps `cli-default` or an inherited folder. The renderer sees the profile list (`profile_list`: id, name, colour, which is its own) and never `claudeConfig`. `ProfileStore.readSettings(id)` throws `not_owner` for another profile (`core/profile/types.ts`, `FileProfileStore.ts`), as 0022 says: only the owning process reads a settings file. | The Claude folder of a profile is derived in many places, each with its own rule: `main/modules/agents.ts`, `core/summary/createSummaryHandlers.ts`, `core/hooks/httpHookSettings.ts`, `core/session/profileLaunch.ts`, `core/tasks/claudeTrust.ts`, `core/isolation/agentWritable.ts`, `core/isolation/srtSettings.ts`, `core/setup/copy/sources.ts` and `core/summary/printRun.ts`. None of them looks at the isolation provider, whose values are `local`, `fake`, `srt`, `container`, `openshell` and `ssh`; the container provider mounts its own Claude folder, `<data dir>/isolation/container/claude`. The setup of 0052 lists other profiles' folders as `profilePaths(root, id).claude` (`main/modules/setup.ts`), which is wrong for a custom `directory` path and for `cli-default`. No accessor gives one profile the Claude folder and the provider of another. No code reads `oauthAccount` or `emailAddress`; 0022 and 0052 say the app reads only the exit code and `authMethod` of `claude auth status`. |
| Cross-profile data | One registry file per profile, `registry/<id>.json`, with liveness and an unread count; 0022 bars e-mail, names, paths and anything else from it and says nothing else crosses profiles at run time. The coordination slice added a machine-wide lock directory `<app root>/coord/` (0050). | A machine-wide place for data that every profile reads and writes and that holds an e-mail address. |
| Folder-reading layer | 0052 built a file-system port for reading Claude folders: `CopyFs` and `nodeCopyFs` (`core/setup/copy/fsPort.ts`), `claudeJsonPath` and `readJsonObject` with the cap `CLAUDE_JSON_MAX_BYTES` of 16 MiB (`claudeJson.ts`), `LOGIN_FILE_NAMES` and `sensitivePaths` (`links.ts`), `listSources` (`sources.ts`), and `COPY_MAX_BYTES` of 50 MiB (`types.ts`). | The port lives inside setup, is synchronous, and has no ranged read, no `O_NOFOLLOW` open and no exclusive streamed copy. |
| Transcripts | `readSummaryInput` reads 256 KiB at the head and 4 MiB at the tail with `O_NOFOLLOW`. `SessionWatcher` reads appended bytes from an offset, complete lines only, in a private method `readAppended` that keeps state per cursor and opens with `'r'`, without `O_NOFOLLOW`. `locateTranscript(configDir, sessionId)` finds `projects/*/<id>.jsonl` and follows links inside `projects`; `safeTranscriptPath` (`core/agents/transcriptFiles.ts`) resolves with `realpath` and requires a regular file under a real root. | No code extracts `cwd`, `gitBranch`, `version`, `entrypoint`, `pr-link`, `ai-title` or `custom-title`. No streaming line reader. No exported function for the folder name Claude derives from a working directory; the rule (every character that is not a letter or digit becomes `-`) is in `notes/probes-m4-swarm.md`, inline in `core/summary/printRun.ts` (0053), and repeated in tests and scripts. |
| References | `parseTaskSource` recognises a pull request or a Jira key, but only as a whole trimmed input, never inside text. `recognize` does the same for URLs. `task_starts` keeps the source of a task folder. | No `external_refs` index (0033 plans one, status proposed). No lookup of a session by reference. |
| Search in the UI | `AgentHistoryPane` has a search box over finished agents (`historyOf`, a lower-case substring match). | The tree has no text filter. No dialog has a search box and a result list. No `SearchField` component. |
| Persistence | `node:sqlite`, WAL, `foreign_keys`, `busy_timeout`; `migrate(db, module, list)` with a version per module, which throws when the file's version is newer than the build knows (`core/store/Store.ts`); interfaces in `core`, `Memory*` and `Sqlite*` implementations, wiring in `main/modules`. The lock directory has its own opener with modes and `BEGIN IMMEDIATE` (`core/coord/lockdir/SqliteMachineLocks.ts`). | Nothing machine-wide except the registry files and the lock directory. |
| Commands | The registry, the `ui` and `mcp` bindings, `mcpExempt` and the parity file (`docs/parity.md`). The renderer sends no path to a command; a path comes from a picker opened in main (`mount_create`, `Desktop.chooseMountPath`). The quick bar of 0053 proposes only ids of its closed allow-list and never an id that matches `QUICKBAR_DENY_PATTERN` (`core/quickbar/allowList.ts`). | A directory-only picker. |
| Inbox and access | The access broker turns an agent request into an inbox item (`approval`, origin `access:request`), waits for the user up to `access.waitSeconds`, then answers `pending`, and gives the decision through `access_request_result`. Scopes are `once`, `session`, `always`; open requests and new requests per session are capped; a request expires. Actions are `note.read`, `note.change`, `note.remove`, `mount.read`, `mount.write`, `resource.define`; target kinds `note` and `mount` (the table also allows `resource`). The broker's `prune` drops only its memory of a request; the request row with its `input` stays until inbox retention removes the item. | A generic proposal object (0033 mentions one). A new access action or target kind means a table rebuild, since actions and target kinds are SQL checks. |
| Messages | `MessageService.send` is synchronous and returns `{ messageId, recipients, results: { sessionId, outcome }[], outOfScope }` with `RecipientOutcome` `'delivered' \| 'limit_reached'` (`core/coord/types.ts`); the handler `message_send` calls it directly (`core/coord/messages/createMessageHandlers.ts`). | No outcome for a recipient that needs the user's yes. |
| Typing into a session | `session_send_text` lets an agent in the same folder type into another session; the text arrives as a `user` record behind `AGENT_TEXT_PREFIX` (`core/session/agentText.ts`). The app types its own notices into sessions with the fixed lines of `NoticeLines` (`core/coord/types.ts`: the lease lines and `MESSAGE_LINES`) and `askNoticeLine` (`core/inbox/askTypes.ts`). | Nothing that tells a reader of a transcript which `user` records the user typed. |
| Review ladder | Reviews swarm-agent changesets (`CaptureSubject` is a swarm agent); reviewer sessions have no tree leaf. | No pull request reference anywhere in `core/review`. The ladder cannot label a session as a review of a pull request. |
| Banner | `renderer/ui/Banner.tsx` and `Banner.css`; `Notices` in `renderer/layout/LayoutHost.tsx` shows layout banners at the top of the window. | A banner for a machine-wide fault. |

The audit gives these constraints for the design:

1. An imported session is a stored row in the state `exited` plus a leaf, and the existing Resume button starts it. The service needs one new method, `adopt`.
2. A profile is a process with its own database. Importing into a profile that is not the running one needs a handover between processes; the import log is the natural carrier (section 6).
3. The CLI finds a session by id inside the configuration folder it runs with. A session that sits in another folder has to be copied into the target profile's folder, or the profile's folder has to be the one it sits in.
4. Reading the account e-mail goes against a line of 0022 and 0052, and reading another profile's Claude folder and provider goes against the 0022 rule that only the owning process reads settings; each needs an amendment (section 10).
5. Folder reading reuses the port of 0052, moved to a shared place.

### 2. Slices and order

The build follows the user's word of 2026-12-12: the quick command bar first, then this record. It comes in slices. Each slice has a coherent test, a green gate, and its own commit. The shared files are `main/modules.ts`, `core/events/index.ts`, `docs/parity.md`, `scripts/mutation-checks.mjs` and `renderer/dialogs/dialogStore.ts`. Each shared file has one owner at a time: in a slice whose tasks run in parallel, one named task owns them for the whole slice and the other tasks hand it their lines; in a slice whose tasks run one after another, the running task owns them and hands them on when it is committed.

| Slice | Content | Tasks, owned files and owner of the shared files | Needs |
|---|---|---|---|
| 1 | Lock directory retry, state and banner (section 9.1); progress reports (the progress part of 9.2); allow rules at the launch of PTY sessions for `message_send`, `message_read` and `message_peers` (section 9.3) | In parallel. B1 (owner of the shared files): `core/coord/lockdir/**`, `SwitchableMachineLocks`, `main/modules/coord.ts`, the commands `coord_lockdir_retry` and `coord_lockdir_state`, the event `coord.lockdir_changed`, `core/tasks/promptComposer.ts`, `TaskStartService.ts` (`starterSessionId`), the swarm prompt line in `core/swarm/manager/PersistentSwarmManager.ts`, `core/coord/messages/messageLaunchContributor.ts`. B2: `renderer/panes/coord/useLockdirState.ts`, the banner in `Notices` of `renderer/layout/LayoutHost.tsx`, the header of `CoordinationPane`, the e2e specs | 0050 as built |
| 2 | c-import alone first: `core/import` types, zod schemas, the import and label commands registered as `not_built` (`session_label_add` with `mcp: false`), the events `import.jobs_changed` and `sessionrefs.changed`, the port interfaces including `core/claudefs/types.ts` and the signatures of `readClaudeLocation` and `claudeConfigDirOf`, contract tests. Then in parallel w-adopt (`core/session/**`, `main/modules/session.ts`, `projectFolderOf` replacing the inline rule of `core/summary/printRun.ts`), w-profile-facts (`core/profile/claudeLocation.ts`) and the shape script (`app/scripts/import-shapes.mjs`, section 17). The commands, event and getter of slice 1 are not part of c-import. | c-import owns the shared files for the whole slice | P-i1 before w-adopt |
| 3 | In parallel: w-sources (`core/claudefs`, moved from `core/setup/copy`; `core/import/sources` with the factory `createSourceHandlers` for the handlers of the places, sources, candidates and preview; `chooseDirectory` in `core/mounts/desktopDialogs.ts`, `main/desktop.ts` and its entry in `QuietDialogMethods` of `main/dialogHook.ts`) and w-import-log (`core/import/log`, the worker, the handlers of targets, run, stop and log, `main/modules/imports.ts`, the srt deny, the module order tests) | w-import-log owns the shared files for the whole slice | Slice 2; P-i2 and P-i9 before the worker's copy |
| 4 | w-import-ui (`renderer/dialogs/import/**`, e2e with a temporary HOME, `scripts/e2e-real-import.mjs`). This slice completes the user's first need. | w-import-ui | Slice 3 |
| 5 | One after another: w-refs (`core/sessionrefs`, `main/modules/sessionrefs.ts`, the extracted append reader, task-start labels, worker step 6), then w-tree-filter (`renderer/panes/tree`, `TreePane`, `matchesText`, the Labels dialog), then w-backfill (the background scan of older sessions) | The running task | Slice 4 for worker step 6 |
| 6 | One after another, since each touches access and coord: w-labels (access migration 2, `session_label_add` turned on for MCP, its allow rule), then i-coord2b (message reach) | The running task | Slice 5 |

Search inside conversations is not part of this record. It comes later, on top of the scan of section 4.

### 3. Sources: places, discovery, identity

#### 3.1 The places list

The user does not type paths and does not need to know how `cswap` or `cdesk` store things. Agide keeps a short list of places and looks inside them.

```ts
interface ImportPlace {
  readonly placeId: string;
  readonly path: string;                              // shown in the places editor only
  readonly kind: 'folder' | 'parent';
  readonly origin: 'default' | 'profile' | 'user';
  readonly enabled: boolean;
  readonly removed?: true;                            // a tombstone of a default or profile place
}
```

- A `folder` place is a Claude configuration folder or a desktop-app data folder. A `parent` place holds such folders below it: the scan goes down at most `PARENT_DEPTH` levels (3), stops going down at a folder of the right shape, never follows a symbolic link, never leaves the place, and reads at most `PARENT_ENTRIES` directory entries in all (20 000).
- The path of a place is resolved once with `realpath` when the place is read, so a `~/.claude` that is itself a link works; links below the resolved path are not followed.
- Default places, made on first use and shown in the list: the CLI's own folder `~/.claude` (kind `folder`, `placeId` `default:claude`), `~/.claude-swap-backup` (kind `parent`, `placeId` `default:swap`; this entry finds the per-account folders of `cswap` under `sessions/` and the desktop folders of `cdesk` under `desktop/`), and the Claude folder of every profile in `directory` mode (origin `profile`, `placeId` `profile:<profileId>`, its path computed from `readClaudeLocation` of section 5.4 each time). The file stores only what the user changed about a default or profile place (its `enabled` flag and its tombstone), keyed by these fixed ids. A place the user adds gets a random `placeId`.
- The user can add a folder from the dialog ("Add folder…", which opens a directory picker in main), switch any place off, and remove any place, defaults and profile places included (decision 2). A place that is switched off stays in the list so it can be switched on again. A removed default or profile place is stored as a tombstone (`removed: true`), so discovery does not make it again; a removed place the user added is deleted from the file. "Add folder…" on the path of a tombstoned place clears the tombstone. An added path that is a parent of Claude folders works as a `parent` place; Agide decides the kind by looking, not by asking.
- The list is stored once for the machine, in `<app root>/imports/places.json`, written atomically with mode 0600 and read by the main process only, with the checks of the registry in 0022 (skip links, other owners, oversized files; a zod schema; a bad file means the defaults). Each change reads the file again, applies that one change and writes the file; when processes of different profiles change the list at once, the last writer wins, and a change lost that way shows when the places editor opens again. The list is small and changes seldom, so the record accepts this and takes no lock file.
- Nothing is scanned until the import dialog opens. Closing the dialog stops a scan that is running.

#### 3.2 Shape tests

- A **Claude folder** has a `projects` directory (a real directory, not a link) with at least one `*/<uuid>.jsonl` file below it. Its account file, found with `claudeJsonPath` of the shared port (section 11.3), is read for the account but is not part of the test.
- A **desktop folder** has `claude-code-sessions/<accountUuid>/<org>/local_*.json` files. It holds no transcripts; it gives titles, archive flags and the account of the desktop sessions (section 3.3). The desktop app's CLI sessions write their transcripts to the CLI's own folder (read on 2026-12-06: most of the newest transcripts in `~/.claude/projects` had the entrypoint `claude-desktop`), so a desktop folder is metadata for transcripts that sit elsewhere. A `local_*.json` file is read with the cap `DESKTOP_META_MAX_BYTES` (1 MiB).
- The tests use `lstat` and `O_NOFOLLOW` reads through the shared port, count only regular files, and stop at the entry caps above. A folder that fails the tests is not shown.

#### 3.3 Account identity

The user names sources by account e-mail. The identity of a folder comes from its account file:

```ts
interface ImportSource {
  readonly sourceId: string;                          // hash of the real path of the folder
  readonly kind: 'claude' | 'desktop';
  readonly folderName: string;                        // last path segment, or `~/.claude`
  readonly account?: { readonly email: string; readonly organization?: string; readonly accountUuid: string };
  readonly sessionCount: number;
  readonly profileId?: string;                        // set when the folder is a profile's Claude folder
}
```

- The file is the one `claudeJsonPath` gives: `~/.claude.json` for `~/.claude`, `<folder>/.claude.json` for any other Claude folder. The account reader opens `.claude.json` only; never `.credentials.json`, a token store or the desktop `config.json`. `readJsonObject` of 0052 follows links (it uses `stat` and `readFile`), so the account reader uses a new function of the shared port, `readJsonObjectNoFollow(path, maxBytes)`: `lstat` first, a regular file of the user's uid, opened with `O_NOFOLLOW`, the cap `CLAUDE_JSON_MAX_BYTES`. It takes exactly the fields `emailAddress`, `organizationName` and `accountUuid` of `oauthAccount` and nothing else. The account reader accepts a malformed byte in the rest of the file; an account with one in its fields is not shown. Every other caller of the function refuses such a file. A `.claude.json` that is a link is refused: the source is listed without an account, with the note "account file is a link".
- A **source** is shown as the e-mail (large), the organisation (small) and the folder name such as `2-user_example.com` or `~/.claude` (small, since `cswap` uses numbers). A folder with no `oauthAccount` is shown by its folder name alone.
- A desktop folder gives each desktop session an account through the directory `claude-code-sessions/<accountUuid>/`, matched against the `accountUuid` of the Claude folders found. A transcript does not name its account, and the CLI's own folder holds sessions of more than one login, since the default login changes over time. So the account of a candidate is, in this order: the desktop metadata if the session has some; otherwise the folder's own account, marked "by folder". For the CLI's own folder that mark means the account the folder is signed in to at the time of the scan, which can differ for older sessions. The dialog says so in a tooltip, and the account warning of section 4.3 uses the same text.
- The e-mail is held in memory while the dialog is open and written to the import log (section 6). It does not go to the registry, to events, to logs, to error texts, to the renderer outside the import dialog, or to any agent (section 10, amendment 1). The `cswap` folder names hold the e-mail too, so error texts and log lines name a source by its `sourceId`, never by its path.

### 4. Listing and the scan

#### 4.1 What a candidate is

```ts
interface ImportCandidate {
  readonly sessionId: string;
  readonly sourceId: string;                    // hash of the real path of the Claude folder
  readonly title: string;
  readonly titleFrom: 'desktop' | 'custom' | 'ai' | 'summary' | 'prompt';
  readonly cwd: string;                         // the real path when the directory exists
  readonly recordedCwd?: string;                // cwd as the transcript names it; a page of candidates leaves it out
  readonly cwdExists: boolean;
  readonly gitBranch?: string;
  readonly entrypoint: 'cli' | 'desktop' | 'sdk' | 'unknown';
  readonly lastActiveAt: string;
  readonly sizeBytes: number;
  readonly account?: { readonly email: string; readonly organization?: string };
  readonly accountFrom: 'desktop' | 'folder';
  readonly archived?: boolean;                  // desktop metadata
  readonly maybeRunning: boolean;               // the transcript changed in the last two minutes
  readonly imports: readonly { at: string; targetProfileId: string; state: ImportState }[];
}
```

Only main transcripts count: files `projects/<folder>/<uuid>.jsonl`. Files in subfolders (subagent and workflow transcripts) are not candidates. A session id that appears in more than one source is listed once, from the source whose transcript is the largest; the other sources are named in a tooltip.

#### 4.2 The scan

For each transcript the scan reads the head and the tail and never the whole file:

- Head, 256 KiB: `sessionId`, `cwd`, `gitBranch`, `entrypoint`, `version`, the first timestamp, the first user prompt.
- Tail, 512 KiB, widened in steps to 4 MiB when no title record is found: the newest `custom-title` and `ai-title` records, the newest `last-prompt`, the last timestamp. The tail is enough because Claude Code writes these records again as the session goes on (in a session of about 5000 lines read on 2026-12-06, the newest `custom-title` records sit among the last 200; unverified until the shape script runs).
- Title, in this order: the desktop metadata title, then `customTitle`, then `aiTitle`, then a `summary` record (older CLI versions wrote titles that way), then the first user prompt cut to 120 characters. The order is meant to equal what the CLI's own list shows; section 17 says how this is checked.
- The desktop metadata (`local_*.json`: `title`, `cliSessionId`, `priorCliSessionIds`, `cwd`, `lastActivityAt`, `isArchived`) is joined on `cliSessionId`. A desktop session whose `cliSessionId` has `priorCliSessionIds` imports only the newest id; the earlier ids are shown in a tooltip and not imported.
- Reads use `O_NOFOLLOW | O_NONBLOCK`, accept regular files of the user's own uid only, cap one line at 1 MiB, and treat every byte as untrusted data (nothing from a transcript is executed, and titles are rendered as text after the escaping of section 14).
- Every shape is read defensively: an unknown record type is skipped, a missing field leaves the candidate's field empty or `unknown`, and a line that does not parse is skipped. The shapes the scanner expects are unverified until the user runs the shape script (section 17).
- Every title is cut to 4096 characters before the candidate is built, so one long title cannot make a page fail its schema.
- When the enumeration of a source stops at the entry cap, the source is marked incomplete. A session id that has several copies shows the metadata of the largest copy, found by an exact lookup for the ids that leave a command (the page, a preview, an enqueue, the job), while the order and the title search use the copy the scan met first; the two differ only for an id with several copies in an incomplete source.
- The scan has no cache. Each opening of the dialog reads the heads and tails again, bounded by the caps above, in small batches in main, and sends the candidates in pages of `PAGE` rows (200), newest first. A cache in this profile's database (a module `importscan`, keyed by path, size and modification time) is deferred; it is built when the timings of the shape script, or of the dialog on the user's machine, show that the first page takes more than 2 seconds or a full scan more than 10 seconds.

#### 4.3 The dialog

The dialog is a new dialog kind `import-sessions` in the dialog store, built like `NewSessionDialog`.

- **Sources.** A list of sources with a checkbox each: e-mail, organisation, folder name, session count. A link "Places…" opens the places editor (add folder, remove, switch off). All sources are on at first.
- **Filter.** A text box "Search titles" (`matchesText` of section 11.3, the match `historyOf` uses; search inside conversations is later), a checkbox "Hide sessions already imported" that is on at first, a checkbox "Hide archived desktop sessions" that is on at first (decision 12).
- **Table.** Title, working directory (last path segments, full path in a tooltip), last activity, account, an icon for CLI or desktop, a note "may be running", "folder is gone", "no transcript" or "archived". A desktop session whose transcript is missing or empty is listed with "no transcript" and cannot be selected. Rows are selectable; "Select shown" selects the rows the filter shows.
- **Target.** A select "Import into profile" with the profiles of the machine, the profile of this window first and preselected. Each entry shows the profile name and colour and, in small text, its login e-mail. A profile whose isolation provider cannot receive an import is listed as unavailable with the reason (section 5.4). When the account of a selected session differs from the login of the target profile the dialog shows a warning with the session's account and the profile's login. The warning does not block the import (the user decided to warn, not to refuse).
- **Warnings.** Before the button acts, `import_preview` gives the warnings of each selected session: `account_differs`, `folder_gone`, `may_be_running`, `already_in_target`, `from_agent_folder` and `wide_cwd` (sections 11.1 and 14). The dialog shows them in the footer. `folder_gone` and `wide_cwd` take the session out of the selection, `may_be_running` closes the mode "Continue the same session", and the others inform only. `already_in_target` is decided from the session store of the window's own profile, so the preview gives it only when that profile is the target; for another profile the worker of the target makes the check when it runs the job, and the row ends `failed` with that code. A session whose working directory is gone or whose transcript is empty cannot be selected. When `import_preview` or a refresh still names a session with `folder_gone`, the dialog removes it from the selection with a note in the footer and previews the rest before the button enables again. A session with `wide_cwd` is one whose directory the target profile refuses (section 11.1): the dialog takes it out of the selection, keeps its title with the reason in the footer, and previews the rest. The refusal belongs to the target, so a change of the target forgets it and the session can be selected again. A new read of the list forgets it too, and a session that comes back is not selected by itself. A status note names the sessions that left the selection, and the row says that the target profile refuses the folder. Every submission is computed at the moment of the call from the sources that are checked, the rows that are eligible by the latest facts and the confirmations given after the latest history, so a selection that was made under older facts cannot reach `import_run`.
- **Folder.** A select "Put into folder" with the folders of the target profile's tree and "New folder…" (title preselected as `Imported`). The target tree is the tree of the target profile; when it is not this window's profile the list is read when the job runs and the dialog offers only "New folder…" (section 5.3).
- **Mode.** "Continue as a copy (fork)" is the default; "Continue the same session" is under a disclosure and is disabled for a session that may be running.
- **Button.** "Import 7 sessions" starts the jobs of section 5. The dialog shows a strip of jobs with their state afterwards. A selected session that already has an import in the log and is shown because the filter is off asks once more in the footer: "2 of these have an earlier import."
- A link to make a new Agide profile for a source folder is deferred (section 19).

### 5. The import

An assistant session's transcript cannot be forked. An in-place import keeps its identity, and Resume goes through the assistant module to start fresh under the assistant's lifecycle rules (0054).

#### 5.1 Modes

| | Source folder is the target profile's folder | Source folder differs |
|---|---|---|
| Fork (default) | `claude --resume <id> --fork-session --session-id <new>`; the original is untouched | The transcript is copied into the target folder under the same id, then the same command; the copy is the fork's parent |
| In place | `claude --resume <id>`; the session continues in the original transcript | The transcript is copied, then `claude --resume <id>`; the original is untouched, and the copy and the original diverge from here on |

Fork is the default because live processes on one id write to the same file (probe), so a TUI session that is open and an Agide session on the same id would interleave. A fork leaves the original alone. In place is for a session that is not running and that the user wants to carry on in Agide only.

The stage-2 probe P7 measured the fork command in the PTY (section 1), and P-i1 measured it again on Claude Code 2.1.346 (`docs/measurements/import-probes.md`): the fork lands in the chosen id, carries the history over with the session id rewritten, leaves the original unchanged, and its transcript appears when the first prompt is accepted. If a later CLI refuses `--session-id` together with `--fork-session`, Agide starts the fork without a chosen id and learns the new id from the first `SessionStart` hook payload; that fallback is built only if the command fails.

#### 5.2 Adoption

The service gets one method:

```ts
adopt(input: {
  id: SessionId;                 // the id Claude will run with (for a fork, the new id)
  folderId: NodeId;
  cwd: string;
  title: string;
  permissionMode?: PermissionMode;
  forkFrom?: SessionId;          // first launch runs --resume <forkFrom> --fork-session --session-id <id>
  importId?: string;             // the import that made the session; stored in the row
}): SessionInfo                  // state 'exited', nothing launched
```

- It refuses an id that is already live or stored, and one that differs from a live or stored id only in letter case (the folder of a case-insensitive volume would hold one transcript for both). A fork whose child transcript already exists in the transcript folder of the launch's settings is refused with `invalid_input`: Claude would resume that conversation instead of forking. The check is an exact-name lookup, with no directory listing.
- The import worker gives every fork a new random id and never the id of a session that was closed. A closed session leaves its transcript and its archive behind, and a reused id would select that history after a profile-folder change or in the archive viewer.
- `buildLaunchArgs` takes `forkFrom`. `resume(id)` reads it from the row, builds `['--resume', forkFrom, '--fork-session', '--session-id', id]` and clears it once the transcript file of the new id exists in the profile's own Claude folder, found with `claudeConfigDirOf` of the own profile (checked when the session reaches `idle` and again when it exits); a launch that fails before the file exists keeps it, so a retry works. w-adopt codes against the signature of `claudeConfigDirOf` that c-import fixes in `core/import/types.ts`, with a fake in its tests, while w-profile-facts builds it.
- The session store gets migration 2 of module `session`: columns `fork_from TEXT` and `import_id TEXT`.
- Row and leaf are made in one step by `createSessionWithLeaf` in `main/modules/session.ts`, which `session_create` also uses, so the rule that a row without a leaf is closed at start does not remove an adopted session. The module gives it to the import module through its init result. The import worker calls that function; it does not call the service and the tree separately.
- The first user view of an imported leaf is the existing `exited` leaf with the Resume button. Import does not start the session. The user starts it, which is when Claude's folder-trust dialog may appear for a working directory that Agide did not create. The user answers it in the terminal; `TrustAutomation` answers only for folders the app created. P-i5 measures what the dialog shows.
- A candidate whose `cwd` does not exist cannot be imported (`launch()` refuses a missing directory). The dialog marks it "folder is gone" and leaves it unselectable.
- An imported session follows the directory rule of every session (0040 section 6, "Host-side programs", item 6). The session service asks it at each launch, before the provider prepares anything and with the provider that the profile uses at that moment. So Resume is refused in the data of the app under every provider, and in a directory that holds it, such as the home directory, under `srt` and `container`, also when the profile changed its provider after the import. The pane of the session shows the reason. A refused resume leaves the session as it is and sends no event.

#### 5.3 Jobs: handing the import to the target profile

The profile of a session is the process that owns its database, so a job always runs in the target profile's process.

- `import_run` writes one row per session to the import log (section 6) with state `pending` and the target profile id. It refuses a session id that does not match `^[A-Za-z0-9_-]{1,64}$` (so `../` never reaches a path), and a batch in which the directory of a session is gone (`folder_gone`), lies in the data of the app (`folder_in_app_data`) or holds that data while the provider of the target confines writes (`folder_refused`). If the target is the profile of this window the same process claims the rows at once.
- Every profile process polls `PRAGMA data_version` of the import database every 2 seconds (`IMPORT_POLL_MS`, 2000) for as long as it has `imports.db` open; the query reads a counter and costs next to nothing. A change means rows changed: the process claims its new `pending` rows, and an open import dialog refreshes its jobs strip. A target profile that is running therefore takes new rows within about 2 seconds. The dialog offers "Open profile X" (the existing `profile_open`) when the target is not running, and shows the rows as `pending` until its process takes them.
- One process runs per profile (the lock of 0022) and only that process claims its own rows, so a claim has no rival. The process selects its `pending` rows and claims each by id (`UPDATE ... SET state = 'running' WHERE import_id = ? AND state = 'pending'`, counted only when one row changed), and runs one job at a time. At start it puts its own `running` rows back to `pending`: a `running` row left behind can only come from a crash of the same process, and a time limit would take a long copy away from its own worker. A `running` or `pending` row whose target profile the registry reports as not live is shown as "waiting for profile X".
- The worker, per row:
  1. Check `source_session_id` and `new_session_id` against `^[A-Za-z0-9_-]{1,64}$` again, and refuse an id that begins with a hyphen, as adoption does (the job ends `invalid_id` before the copy): a forged row could choose either, and `new_session_id` reaches `--session-id`. Check that the source folder is one that the current discovery finds in the places list, with the same real path as the row, then find the transcript by id in it through the shared port: `projects` with `lstat` (a real directory), each project folder with `lstat` (a real directory), the file with `lstat` (a regular file of the user's uid), never following a link below the resolved place path. A profile that re-discovers a source folder of another profile reads that profile's folder through `readClaudeLocation` (section 5.4). The stored path is a hint and is not trusted.
  2. Read the transcript's head and tail again and the desktop metadata that the same discovery finds for the session, and take `cwd` and the title from them by the rules of section 4.2. The `source_cwd` and `source_title` of the row are for display only and never choose the working directory, so a forged row cannot choose where the session runs.
  3. Read the target folder with `claudeConfigDirOf`, which takes the profile's isolation provider into account (section 5.4). From the same read of the target's settings, check the directory of the session by the rule of `import_run`, as the transcript names it and where it lies: the job ends `failed` with `folder_in_app_data` or `folder_refused` before anything is copied and before a folder is made in the tree. When the adoption refuses the directory after the copy, the job ends with the same codes. A provider that changed between `import_run` and the job therefore counts.
  4. If the source folder and the target folder are the same real directory, no copy. Otherwise copy the main transcript to `<target>/projects/<folder-of-cwd>/<id>.jsonl` (the folder name from `projectFolderOf`): an exclusive temporary file in the destination directory (mode 0600, `O_EXCL`), streamed in chunks, size cap `IMPORT_COPY_MAX_BYTES` (256 MiB), then `link` to the final name, which fails when the name exists where `rename` would replace it, and `unlink` of the temporary file. Every directory component below the Claude folder is checked with `lstat` and refused when it is a link, because agent sessions can write the profile's Claude folder. P-i9 checks that the CLI accepts a copy with these modes. When the final name exists already:
     - with the same size, it is not copied again;
     - with another size and no stored session of the target profile with that id, it is the parent of an earlier fork, which Agide never writes to, and the source has grown since (decision 5 lets the user import it again). The worker replaces it: the same exclusive temporary file and checks, an `lstat` of the existing name (a regular file, not a link), then `rename` over it, which is atomic;
     - with another size and a stored session of the target profile with that id (an earlier in-place import that has run in Agide), the job fails with `source_changed`. The dialog explains it: "This session continues in Agide from an earlier import. Import it as a copy, or forget the earlier import first."
  5. `adopt` and the leaf, in the folder chosen in the dialog, or in a new folder when the target profile is not the dialog's own profile. A chosen folder is checked before the copy and once more after it: the job fails with `folder_gone` when the folder is not in the tree and with `folder_depth_limit` when it has no room for a leaf. A new folder is made after the copy, so a job that copies nothing leaves none. The id of the new session is chosen when the row is made and stored in it (`new_session_id`; the source id for a copy or an in-place import). The session row records the import that made it (`import_id`). A job that finds a stored session with that id and its own `import_id` counts the adoption as done, so a crash between adoption and `finish` is repaired by the next run and never makes a second leaf. A stored session with that id and another or no `import_id` (a session Agide started itself, shown with the filter off) fails the job with `already_in_target`.
  6. Call `scanTranscriptForRefs` of section 7.3, which writes the labels (from slice 5; before it, the step does nothing).
  7. Set the row to `imported` with the result session id and leaf id, or to `failed` with a reason code. `import.jobs_changed` goes out.
- The subagent and workflow subfolders of a session are not copied. P-i2 checks what a resumed session loses without them.

#### 5.4 Which profiles can receive an import

One profile cannot read another's settings through `ProfileStore.readSettings`. A main-only, read-only accessor of `core/profile` gives what the import needs and nothing else:

```ts
// core/profile/claudeLocation.ts, main process only
type ClaudeLocation =
  | { readonly ok: true; readonly claudeConfig: ProfileSettings['claudeConfig']; readonly provider: ProviderId }
  | { readonly ok: false; readonly reason: 'unreadable' | 'invalid' };
function readClaudeLocation(root: string, id: ProfileId): ClaudeLocation;
```

It reads `profilePaths(root, id).settings` with `readOwnRegularFile` (a regular file of the user's uid, no link, the cap `MAX_FILE_BYTES` of 64 KiB, which `FileProfileStore.ts` keeps private and exports for this function, as `FileProfileStore.readSettings` does), parses it with the profile’s `recoverSettings` rules and defaults, keeping the folder and isolation provider strict, and returns `claudeConfig` and `isolation.provider`. A missing, linked, foreign or oversized file answers `{ ok: false, reason: 'unreadable' }` and a file that does not parse `{ ok: false, reason: 'invalid' }`; it never throws. A profile whose location is not `ok` is listed as unavailable in the target select and gives no profile place.

It is used by `import_targets` (the login e-mail and the reason a profile is unavailable), by `claudeConfigDirOf` for a target profile, by the profile places of section 3.1, and by worker step 1. It never reaches the renderer or an agent. The setup of 0052 can move its list of other profiles' folders to it; this record does not require that.

The Claude folder that a session runs with depends on the profile's isolation provider. `claudeConfigDirOf(location, paths)`, in the same file `core/profile/claudeLocation.ts`, with `location` the `ok` result above and `paths` `{ home, profileData }` (the home directory and `profilePaths(root, id).data`), returns, for `local`, `srt` and `fake`, the profile's `claudeConfig` folder (the CLI's own for `cli-default`); for `container`, the folder that the container provider mounts, `<profileData>/isolation/container/claude`; for `openshell` and `ssh`, nothing. The first version imports into profiles whose provider is `local` or `srt`. A profile with another provider is listed in the target select as unavailable, with the reason. `container` stays unavailable in the first version: P-i11, which tests whether a copied session is found when the working directory inside the container has another path than on the host, needs Docker. The import uses this helper to find files. `profileLaunchSpec` stays the input of the launch, since it leaves the folder unset for `cli-default` on purpose and `launchEnv` sets `CLAUDE_CONFIG_DIR` only when it is set; this record does not change how sessions are launched. For the app's own environment the helper follows the launch: `profileEnv` removes `CLAUDE_CONFIG_DIR` from the launch environment, so the helper ignores the app's own variable too. The other readers of the folder listed in section 1 can move to the helper later; this record does not require it.

### 6. The import log

The log is the record the user asked for and the queue of section 5.3. It is machine-wide, in `<app root>/imports/imports.db` (SQLite, WAL, `busy_timeout`), so the filter "hide sessions imported into any profile" can answer for all profiles.

```sql
CREATE TABLE imports (
  import_id         TEXT PRIMARY KEY,
  source_session_id TEXT NOT NULL,
  source_folder     TEXT NOT NULL,      -- real path of the Claude folder
  source_email      TEXT,
  source_org        TEXT,
  source_cwd        TEXT NOT NULL,      -- display only; the worker reads cwd from the transcript
  source_title      TEXT NOT NULL,      -- display only
  target_profile    TEXT NOT NULL,
  new_session_id    TEXT NOT NULL,      -- chosen at enqueue; the source id unless the mode is fork
  mode              TEXT NOT NULL CHECK (mode IN ('fork','in-place')),
  target_folder_id  TEXT,               -- an existing folder of the target tree, when the target is this window's profile
  folder_title      TEXT,               -- the new folder to create, when one is asked for instead
  state             TEXT NOT NULL CHECK (state IN ('pending','running','imported','failed','cancelled')),
  requested_at      TEXT NOT NULL,
  finished_at       TEXT,
  result_session_id TEXT,
  result_leaf_id    TEXT,
  error             TEXT                -- a reason code; no path
);
CREATE INDEX imports_source ON imports (source_session_id);
CREATE INDEX imports_target ON imports (target_profile, state);
```

- A session counts as imported for the filter when a row exists with its `source_session_id` and state `pending`, `running` or `imported`, whatever the target profile. `failed` and `cancelled` rows do not hide it. Turning the filter off shows it again and a new import adds a new row.
- A row is never deleted when the user deletes the leaf. A fork's new session id is also looked up (`result_session_id`), so the fork does not appear as a new candidate in its own folder. A session that Agide started itself in a profile's folder is hidden for that profile by its row in `sessions`; one started by another profile is not known to this one and can appear in the list. That case is accepted (section 16).
- The store is opened by its own opener, built on the one of `core/coord/lockdir/SqliteMachineLocks.ts`: it creates `<app root>/imports/` with mode 0700 and the database with mode 0600, and migrates inside `BEGIN IMMEDIATE`, reading the schema version again inside the transaction. If the store cannot be opened, or its schema version is newer than the build knows (`migrate` throws), the dialog says why and the import is off in that build. Nothing else is affected.
- The dialog has a list "Imported before": title, account, when, target profile, mode, state. It shows only rows imported into this profile or from this profile's Claude folder, so the titles of other profiles' imports do not cross into this window. The hiding set of the filter stays global and needs only the source session ids (decision 5). Each row has a button "Forget" (`import_log_remove`): the row is deleted and the session shows in the list again. "Forget" deletes that one row of the log, with the e-mail, the title and the other fields stored in it, and nothing else: the imported leaf, the Agide session, the copied transcript and the original stay as they are. The effect is that the session does not count as imported, so the filter stops hiding it and it can be imported again. Only rows in the state `imported`, `failed` or `cancelled` can be forgotten; a `pending` or `running` row is stopped first (`import_stop`). The log holds e-mail addresses and titles, and nothing removes a row but the user.

### 7. Sessions view: filter, references, labels

#### 7.1 The filter bar

The tree gets a filter bar above it (a new component, `TreeFilterBar`, state in a small store like `agentsStore`; the search box of `AgentHistoryPane` is a plain input, so there is nothing to share but the match function).

- **Text.** A lower-case substring match over the leaf title, the title of each folder above it, and the working directory of a session. A leaf that matches is shown with the folders above it; a folder that matches shows its whole subtree. Escape clears the box. `matchesText` in `core` is shared with `historyOf` so they behave the same.
- **Reference.** A second box, "Ticket or pull request", takes a Jira key (`ABC-123`), a pull request URL, or `owner/repo#42`, parsed by a new free-text extractor (the existing parsers match whole inputs only). A relation chip row next to it offers `any`, `created`, `mentioned`, `review`; `review` is disabled when the box holds a Jira key.
- The filter changes what the tree shows and nothing else: the layout, the selection and the open surfaces stay.
- **Behaviour of the bar.** Valid criteria are sent after 200 ms, and a change of the tree or of the labels during that wait does not restart it. A change while a search is outstanding does not abort it: after a reply that succeeds one more search follows, and after a failed reply the next change searches again. A newer query cancels the older one, and only the reply to the latest query changes what the tree shows; while a query is pending the tree keeps showing the last settled result. A reference box that holds no reference shows a hint and no leaf, and a failed query shows its error and leaves the tree unfiltered. Escape clears the box that has the focus and nothing else. `session_refs_find` returns leaves only, so for a text-only query the renderer also shows every folder whose title matches, its subfolders and the folders above anything shown; with a reference or a relation set only the returned leaves and the folders above them show. While a filter is active drag and drop is off, and a request to create a node or to show a node that the filter hides clears the filter first. Clearing the filter restores the expansion the user had, including the toggles made while filtering; while a query is pending, the folders the user toggled keep the state of the result on screen. The reference box accepts a pull request URL with a trailing slash and with any case in scheme and host (`parseUserRef`); the transcript scan keeps its own grammar (`parseRef`).

#### 7.2 What a reference is, and the relations

A **reference** is a Jira key or a GitHub pull request. A **label** on a session is a reference with a relation and the record of who added it.

```ts
type Relation = 'created' | 'mentioned' | 'review';
interface Label {
  readonly refKind: 'jira' | 'pr';
  readonly refKey: string;                     // normalised: 'ABC-123' or 'owner/repo#42'
  readonly relation: Relation;
  readonly addedBy: 'user' | 'pr_link' | 'agent' | 'scan';
  readonly inUserMessage: boolean;
  readonly suppressed: boolean;
  readonly firstSeenAt: string;
}
```

| Relation | Meaning | Applies to |
|---|---|---|
| `created` | The session opened the pull request or created the ticket | pull request, Jira |
| `mentioned` | The reference occurs in the session | pull request, Jira |
| `review` | The session reviews the pull request | pull request only |

| Added by | Source | Strength |
|---|---|---|
| `user` | The user added or confirmed it | Final |
| `pr_link` | A `pr-link` record in the transcript (it carries the pull request number, URL and repository) | `created` for a pull request only when the same session also calls `gh pr create` or a create-pull-request tool; otherwise `mentioned` |
| `agent` | The agent attached it with `session_label_add` (section 8) | The agent's own claim, checked by the rule of section 8.1 |
| `scan` | The scanner's pattern rules over the text of the session | Everything else the scanner finds; a heuristic |

Rules of detection, applied in one pass over the transcript:

- Pull request: a URL `https://github.com/<owner>/<repo>/pull/<n>` or the short form `owner/repo#n`, with owner and repository each matching `[A-Za-z0-9_.-]{1,100}` and the number `[0-9]{1,9}`. `created` only from `pr_link` with the create call above. A pull request found anywhere else is `mentioned`. `scan` never sets `created`. It sets `review` in one case: a message that the user typed (`in_user_message`, below) whose first line begins with the word `review` (any case, or the slash command `/review`) and names the pull request by URL or as `owner/repo#n`, such as "Review <PR URL>", which is how the user starts a review session. The rule reads the first line only and is a heuristic; the user can remove the label by hand.
- Jira: `[A-Z][A-Z0-9_]{1,9}-[0-9]{1,7}` with a non-word character on each side, and the URL form `https://<site>.atlassian.net/browse/<KEY>`. Counted from user messages, from tool inputs and results of Jira tools or `jira` commands, and from Jira URLs. A stop list of common non-ticket prefixes (such as `UTF`, `ISO`, `SHA`, `CVE`, `RFC`, `HTTP`) removes noise. A setting "Jira project keys" narrows the accepted keys to the listed ones; empty means any key that passes the rules. `created` for a Jira key is `scan` only, from the result of a Jira create tool or command in the session.
- `ref_key` is normalised before it is stored or looked up: a Jira key in upper case; a pull request as `owner/repo#n` with owner and repository in lower case. Lookups match `ref_key` exactly, never with `LIKE`.
- Each reference is stored once per session and relation; the row keeps the strongest `added_by` (`user`, then `pr_link`, then `agent`, then `scan`). A label that the user removes stays as a row with `suppressed = 1`, so a later scan does not bring it back. A cap of `REFS_PER_SESSION` active rows per session (200) stops a transcript with many keys from filling the table: the oldest `scan` rows by first appearance stay and later ones are dropped. A row that stronger evidence supports (a hand edit, a `pr-link`, the task start) takes the slot of the newest unsuppressed `scan` row when the cap is reached; when no `scan` row is left to give up a slot, the row is stored beyond the cap. Suppressed rows take no active slot. The rows of a session never exceed twice the cap, and a write beyond that returns the typed result `capacity` (`set` and `upsert` return `{ status: 'ok' }` or `{ status: 'capacity' }`); a task start never fails because of it.
- For a `mentioned` row the store also keeps whether the reference occurred in text that the user typed (`in_user_message`): a `user` record whose content is text, not a `tool_result` block (the CLI stores tool results as `user` records), not marked `isMeta`, not a compaction summary (`isCompactSummary`), not a record of a side chain (`isSidechain`) (each flag counts when it has any truthy value), not text between the tags that the CLI injects and the `untrusted-data-<nonce>` tags that the app writes around agent-derived text in what it types into a swarm agent (the failed-check notice and the send-back of the review manager; `untrustedBlock` in `core/coord/untrusted.ts`) (`core/session/injectedText.ts`: a block runs from its first opening tag to the last closing tag of the same name in the record, because the text of a block can hold a closing tag that an agent wrote; blocks that overlap are one block; typed text between two blocks of the same tag is part of the block and does not count, so the user is asked; a record that starts with `<task-notification>` is not text of the user as a whole, since its result is whatever the background agent returned; the text on the two sides of a removed block is joined with a line break), not containing `AGENT_TEXT_PREFIX` anywhere (text another agent typed with `session_send_text` or sent to a swarm agent with `swarm_send`; every writer of agent text into a session uses this prefix, one of the notice templates below, or puts the agent-derived part inside an `untrusted-data` block), not containing a line that the app types into sessions anywhere (matched by the fixed templates, since the ids in them vary: the `noticeLine` of the `NoticeLines` of `core/coord/types.ts`, that is `offerLines`, `endLines`, `yieldLines`, `holdEndLines` and `MESSAGE_LINES`, `askNoticeLine` of `core/inbox/askTypes.ts`, which `core/inbox/ask/SqliteAskService.ts` types, and the lines of `ACCESS_NOTICE_LINES` of `core/access/types.ts`), and, for a session that another session started with `task_start`, not the first prompt, which the app composed. The prefix and the notice lines are looked for in the whole text of the record before any block is taken out, because an agent's text can hold a closing tag that widens a block over the prefix. The failed-check notice names the command of the project check outside its block: the command comes from the policy that is read at the base commit of the swarm, so an agent cannot choose it during a run. A slash command that the user types is written by the CLI as `<command-message>`, `<command-name>` and `<command-args>` tags and nothing else (the name is required and is one word without white space or `<`; the message and the arguments are optional; the order is message, name, arguments or name, message, arguments); for a record of exactly that shape the text is the command name and its arguments (`/review <PR URL>`), so `in_user_message` and the `review` rule apply to it. Whether the CLI writes the expansion of a command that a model runs through its own tool as a record of exactly that shape has not been measured; if it does, the arguments that the agent chose count as typed, with the effect of one `review` label on its own session under the cap. The same holds for hook feedback that the CLI writes as a `user` record without `isMeta`. Text that the IDE integration attaches (a selection, an opened file) is not in the tag list and counts as typed, since the user chose to attach it. Text that the user types after `!` is written as `<bash-input>` and does not count. The first prompt of a session that `swarm_start` created counts as text of the user: the agent that starts the swarm writes its goal, and the user approves the start. Section 8.1 and the `review` rule above use it.

#### 7.3 The index

```sql
-- module sessionrefs, per profile database
CREATE TABLE session_refs (
  session_id      TEXT NOT NULL,
  ref_kind        TEXT NOT NULL CHECK (ref_kind IN ('jira','pr')),
  ref_key         TEXT NOT NULL,          -- normalised: 'ABC-123' or 'owner/repo#42'
  relation        TEXT NOT NULL CHECK (relation IN ('created','mentioned','review')),
  added_by        TEXT NOT NULL CHECK (added_by IN ('user','pr_link','agent','scan')),
  in_user_message INTEGER NOT NULL DEFAULT 0,
  suppressed      INTEGER NOT NULL DEFAULT 0,
  first_seen_at   TEXT NOT NULL,
  PRIMARY KEY (session_id, ref_kind, ref_key, relation),
  CHECK (ref_kind = 'pr' OR relation <> 'review')
);
CREATE INDEX session_refs_key ON session_refs (ref_kind, ref_key);
CREATE TABLE session_ref_scan (
  session_id TEXT PRIMARY KEY, path TEXT NOT NULL, offset INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
  fingerprint TEXT,                     -- hash of the (at most 256) bytes before the offset
  identity TEXT                         -- device and inode of the transcript
);
CREATE TABLE session_ref_evidence (
  session_id TEXT PRIMARY KEY,
  evidence TEXT NOT NULL                -- JSON: what a scan needs to continue, see Evidence below
);
```

- **Imported sessions.** The worker (section 5.3, step 6) calls `scanTranscriptForRefs`, which writes the labels and sets `session_ref_scan.offset` to the size it read, so a later tail starts there. A session is not scanned for references before it is imported.
- **Sessions Agide runs.** The module has its own tailer, built on a free function `readAppendedFrom(path, offset, maxBytes, anchor?)` extracted from `SessionWatcher.readAppended`: it opens with `O_NOFOLLOW`, accepts a regular file only, keeps no state between calls, and returns complete lines and the new offset. `SessionWatcher` uses the same function. The tailer reads the appended bytes of a running session's transcript from `session_ref_scan.offset` and writes new labels. A session whose transcript is shorter than the stored offset, whose path changed, or whose fingerprint or identity differs from the checkpoint is read again from the start (Rebuild, below).
- **Sessions Agide has from before.** Sessions of this profile with no `session_ref_scan` row, or with a row that stops before the end of the transcript, are scanned in the background after the module starts, one at a time, so a lookup by ticket also finds sessions from before the feature. The same function does it. The pass takes the sessions that have exited and have a valid id, and that no scan has queued, newest creation time first. It tries each of them once, one after the other, with a turn of the event loop between two sessions. The file is `projects/<project folder>/<session id>.jsonl` under the configuration folder that the profile settings name when the pass starts; the project folder follows the real path of the session's working directory, or the stored working directory when the real path does not resolve. The file is checked as any transcript below the configuration folder (a link, a hard link or a file of another user is skipped). A session is scanned when it has no checkpoint row, or when its row is on that file and its offset is below the size of the file, so a scan that a quit cut off is completed at the next start and a transcript that grew while its session did not run is read from the stored offset. A row on another file belongs to the tailer, and a row at or beyond the size of the file is taken as complete. The scan reads with the Jira project list of the profile settings and the task-start flag of the session. A session whose transcript is missing or refused gets no row, and the next start of the profile tries it again. A session that runs when its turn comes is left to the tailer. A failure on one session is logged without details and the pass goes on. `stopPolling` and the close of the profile end the pass: no further session starts and the scan in progress is aborted. This backfill is the last part of slice 5.
- **Where the scans run.** Every scan reads in slices (at most 1 MiB, then a yield to the event loop), skips lines whose type cannot carry a reference without parsing them, and stops when the profile closes. If the timings of the shape script show that main stalls on files of the largest size, the scan moves to a worker thread.
- **Rebuild.** A rebuild recomputes the `scan` rows from the new transcript from offset 0, in order, with the cap applied as in a normal scan. Hand edits, suppressed rows, rows that a `pr-link` made and the task-start labels stay. Above the cap, which references beyond the cap survive a rebuild follows the new transcript's order. A rebuild that spans several slices commits the rows and the offset of each slice together, so an abort between two slices leaves a state that the next scan completes.
- **Reads and trust.** Agent sessions can write the profile's Claude folder, so every read below the configuration folder is untrusted. A launch keeps in memory the resolved configuration root that it started under. The tailer reads a running session's transcript under that root only: every directory below the root is checked with `lstat` on every read, the file is opened with `O_NOFOLLOW`, and the opened descriptor must be a regular file of the user's uid with a single link (the path guard of mounts refuses hard links in the same way). The usage `SessionWatcher` calls the same function without an anchor and follows linked folders. A hook reports the transcript path of a launch; the module treats it as a hint and checks it against the retained root by real path (two spellings of one directory are accepted when their device and inode agree) and against the session's file name. A hint that names a missing file stays pending while the file under the working directory of the launch is read. A malformed or refused hint is dropped. A resume clears the hint of the previous launch. One pure function makes this choice, and a table test covers every combination of hint and fallback.
- **Quit.** On a normal quit the module stops polling and keeps observing the exit events of the sessions that the session module ends. A worker then reads the appended bytes of each running session once more and commits them before the database closes: one pass, at most 2 MiB plus 512 bytes in all, at most `QUIT_SCAN_MS` (750 ms) of waiting, with the profile settings read when the pass starts. A crash or `SIGKILL` loses at most the last tick; those bytes are read when the session next runs.
- **Evidence.** `session_ref_evidence.evidence` holds what a scan needs to continue where it stopped: the pending Jira calls and `pr-link` records with their create calls (bounded), the provisional mentions that a `pr-link` made, the undated first-seen time of the session, and the task-start labels (at most `TASK_SOURCES_PER_SESSION` distinct sources, 8; a further source returns `capacity`). A task-start label that finds no free slot waits in the evidence and takes a slot when one opens.
- **The Jira project list.** The profile setting `sessionrefs.jiraProjectKeys` in the profile's `settings.json` narrows the Jira keys that a transcript scan accepts: at most 100 keys of the form `[A-Z][A-Z0-9_]{1,9}`, trimmed and upper-cased. An invalid value is dropped on read with one warning and does not stop the profile from opening; a write of an invalid value is refused. A key named by an explicit task source is accepted whatever the list says, because labels that the app writes follow the whole-reference syntax only.
- **Known limits.** At the cap with a task-start label waiting for a slot, which `scan` row survives can depend on where the poll boundaries fall. A removal that lands between two slices of a rebuild, on a reference that the rebuild has not found again, can be undone when the rebuild finds it. A scan that computes its rows away from the main thread (the quit worker) can overwrite an edit that lands before its commit. A late hook of an older launch can switch the index to the older file until a current hook arrives. An in-place rewrite that changes only bytes before the 256-byte window of the fingerprint is not detected. Unicode letters act as separators of a Jira key. A transcript with a link count above 1 is refused, so a copy of the Claude folder made with hard links (`cp -al`) stops the live indexing of every session whose transcript it links, without a message, until the extra links are removed; the labels that exist stay. A transcript that sits under another project folder than the one that the working directory of its session names is not found by the backfill, and its session has no labels until it runs again. A transcript that a tool rewrites in place or shortens while its session does not run keeps the labels of the old text until the session runs again. A transcript whose last line has no newline is read again from its checkpoint at every start and changes no label.
- **Task start.** `TaskStartService` writes the label when it starts the task, since at that moment it knows whether the instruction is empty; `TaskStartStore` does not keep the instruction, and nothing else is stored for it. A task folder started from a pull request with the default instruction (`DEFAULT_INSTRUCTION` of `core/tasks/promptComposer.ts`, used when the instruction is empty) gives its session a `review` label added by `scan`: that instruction asks the agent to read the pull request, name what looks risky and propose next steps, which is a review. With any other instruction the label is `mentioned`. A task started from a Jira key gives a `mentioned` label. The user can change either by hand. A typed "Review <PR URL>" gets `review` by the rule of section 7.2. The label is also kept as task-start evidence, so a rebuild of the `scan` rows restores it.
- **The review ladder.** It reviews swarm-agent changesets and carries no pull request, so it labels nothing. The idea that the ladder's own sessions get `review` automatically is dropped (section 19).
- Rows, the checkpoint and the evidence go when the session is removed (`deleteSession`). The leaf keeps its labels if the user renames it.

#### 7.4 Chips and hand edits

- A leaf shows at most 3 chips (`PR owner/repo#42 · review`, `ABC-123 · mentioned`) and "+n". A tooltip gives the relation and who added the label in words ("found in the transcript", "attached by the agent", "added by you"). References and titles are shown after the escaping of section 14.
- The leaf's context menu has "Labels…" (`session_labels_open`, a command with `ui: { menu: 'tree-node' }`, `mcp: false` and an `mcpExempt` reason), a small dialog that lists the labels of the session, lets the user remove any label (`session_label_remove`) and add one (`session_label_set`: reference and relation, added by `user`). The user can remove a label added by `pr_link` (the row becomes `suppressed`); the agent cannot.
- `session_refs_find` (UI only) returns the leaf ids that match a text, a reference and a relation. The filter bar calls it with a short delay.
- **Known limits of the filter.** Delete and Backspace act on the focused tree item and never from a button, link, input or menu, so a programmatic focus change while the tree holds the keyboard focus can aim the key at another item. A request to show a node that sits under a folder the user collapsed while filtering clears the whole filter. The reference box accepts a trailing slash for pull request URLs and not for Jira browse URLs. The file rows of a mount keep their own tab stops. A fold that the user toggles in the unfiltered view after a failed query is kept for the criteria of the last result. A store that notifies from inside an outer transaction can notify before the commit; no caller writes labels that way.

### 8. Agent labelling and message reach

Labelling by an agent and message reach can need the user's yes and have the same shape: an agent asks, the user answers, the app performs. They go through the existing access broker, which has the inbox item, the waiting, `access_request_result`, the scopes, the caps and the expiry. The change is one table rebuild (module `access`, migration 2) that adds the actions `session.label` and `message.reach` and the target kind `session`. It is more than changed SQL checks:

- The table allows the target kind `resource` already. Widening `AccessTarget.kind` in the code touches `keyedTarget`, `accessDedupeKey`, the row mapping of the request store and `openLabel`.
- SQLite cannot alter a check, so the migration creates the new table, copies the rows, drops the old one, renames the new one and recreates the indexes. No migration in the code does this (the only `DROP TABLE` is a data move in the review migrations). `access_requests` has a foreign key to `inbox_items`, so the builder checks which tables refer to `access_requests` and runs `PRAGMA foreign_key_check` as the migration's last step.
- At `perform` the broker checks that the target's leaf lies in the requester's folder (`inScope`). For the target kind `session` that check is replaced by a relation check: the target is the requester's own session (`session.label`) or a task session the requester started (`message.reach`). A task session that a swarm agent started can lie outside the swarm's folder.
- A call about a session joins an open request of the same requesting session, action and target session only with the same input. Another input is refused with the id of the open request, so an agent never reads the outcome of a different proposal.
- The new actions are added to `PERFORM_AT_DECISION`, so the app acts when the user decides, whether or not the agent is waiting.

#### 8.1 `session_label_add` (agent tool)

```ts
// input
{ ref: string; relation: 'review' }
// result
| { applied: true; labels: Label[] }
| { applied: false; access: 'pending'; requestId: string }     // read with access_request_result
| { applied: false; reason: 'not_a_reference' | 'cap_reached' | 'removed_by_user' }
```

- The tool acts on the caller's own session only. The agent cannot name another session.
- It adds `review` and nothing else. `created` and `mentioned` come from the scanner or from the user; the agent cannot add them, and it cannot remove a label added by `pr_link`.
- A `review` label that the user removed stays `suppressed` (section 7.2), and the tool refuses to add it again: `removed_by_user`.
- **Direct case.** The user asked the agent to review a pull request. The app checks one thing: the reference occurs in text that the user typed in this session (`in_user_message = 1`, defined in section 7.2, which excludes agent-typed text and app notices, after a catch-up read of the session's transcript, so a message sent a moment ago counts: `SessionRefsTailer.catchUp` waits behind the scan that runs and returns after at most three seconds, and the tool decides on what the store holds then). If it does, the label is attached, added by `agent`, and the tool answers `applied: true`; a typed `/review <PR URL>` already has the `review` row that `scan` added, and the tool answers `applied: true` from that row. A mention that the user removed does not count as text of the user.
- **Proposal case.** The reference does not occur in the user's text of this session. The tool files an access request `session.label` (target kind `session`, input the reference and the relation, scopes offered `once` only). The inbox item carries the fixed app line "proposes a label on its own session" (`itemText`, which may hold no agent text); the reference, the relation and the session title go in `detail`, which is shown as data. The user accepts or declines. On accept the app attaches the label, added by `user`; on decline nothing happens. A call that waits for the decision gets the error `refused` with the text "The user declined the label" and the message of the user; a call that stopped waiting reads the state `denied` with `access_request_result`. A second call for the same reference while the request is open answers `pending` with the same request id, whether the reference is spelled as a URL or in the short form. A call for another reference is refused with a text that tells the agent to read the open request with `access_request_result` and to propose again. A Jira key is `not_a_reference`: the label applies to pull requests.
- Limits: `LABELS_PER_SESSION` (20) counts the labels added by `agent` that the user has not removed; labels that the user accepted and the labels of the scan and of `pr_link` do not count. The cap applies at the call, in the direct case and in the proposal case. The broker's caps on open requests and new requests per session.
- Only sessions that have the app's tools have this tool. A resumed imported session gets them like any session Agide starts. Section 9.3 gives the tool its allow rule, added in slice 6 with the tool.
- The tool's description tells the agent when to use it ("when the user asked you to review a pull request") and that it must not label on a guess.

### 9. Coordination follow-ups

#### 9.1 Lock directory that cannot open

A profile whose lock directory cannot be opened runs alone with `NO_MACHINE_LOCKS` and a console warning (0050). The user decided: retry, and a visible banner. `createMachineLocks` (`core/coord/lockdir/createMachineLocks.ts`) returns `NO_MACHINE_LOCKS` when there is no profile (tests), when the lock directory and the data directory overlap, and when the open throws. A live `SqliteMachineLocks` reports later faults through `onError`. The design treats these cases differently.

- **State.** The coordination module keeps `{ available, since, reason, localLeases }` with `reason` one of `open_failed` (the open threw), `overlap` (the lock directory and the data directory overlap: a configuration fault that no retry changes) and `degraded` (a fault reported by a live instance). "No profile" sets no state; it is a test setup. `since` and `reason` are present exactly while `available` is false; `localLeases` is true while leases held across the switch exist. The event `coord.lockdir_changed` carries the state and no message text or path. The renderer reads the state at start with `coord_lockdir_state` (UI only, `mcpExempt`), since an open failure at module init happens before the renderer subscribes to the event, and follows the event afterwards. B1 builds the command, the event and the state.
- **Kinds of `onError` reports.** `onError(message, kind)` gets a kind with each message. `routine` leaves the state alone: the liveness file of this instance is gone or replaced and it takes a new one; the rows of this instance stay for the purge of another profile. `fault` sets `degraded`: a lock let go because its row could not be written; rows left for a later call by an error that is not busy; a waiting marker or a row left for a later call; a liveness check that failed. Busy errors are not reported, as in 0050. The warnings of `createMachineLocks` itself (the overlap and an open that throws) carry `fault`, since each leaves the profile without machine locks, but they do not choose the state: `createMachineLocks` also returns which case it met (`overlap` or `open_failed`), and the module sets the state, and so the banner text, from that.
- **Recovery.** `SqliteMachineLocks` gets an `onRecover()` callback, called once after a `fault`, at the first later ledger write that succeeds (a `tryLock`, `tryBook`, booking update, release, waiting marker or purge whose statement commits). It clears `degraded`. A fault of a liveness check is tracked for each instance whose file failed. It is cleared when a later check of that instance succeeds or when that instance is gone (its rows are removed, or its stray file is removed), and not by an unrelated write, so a liveness file that keeps failing does not make the state alternate between degraded and available. Each such fault is reported once, when the instance first fails. `onRecover` is called once, when no write fault and no liveness fault is outstanding.
- **Retry.** Only for `open_failed`: after 1 s, 5 s and 30 s, then every 60 s, until it opens or the profile closes. A permanent fault (such as a file in the ledger's place that is not a ledger of the lock directory) retries every 60 s for as long as the profile runs; the log keeps the first message and each change of message, and drops repeats. Retries are single-flight: a press of "Retry" while a retry runs joins it, and a press resets the schedule to 60 s after it. `overlap` is not retried; the banner tells the user to move the data directory. `degraded` is not retried either; the ledger's own cautious reads go on until `onRecover`.
- **A failed open leaves nothing behind.** Every failure path of the constructor of `SqliteMachineLocks` closes the liveness handle and the ledger when either is open and removes the own liveness file when this constructor created it, so a retry loop does not leak handles or files. The `lstatSync` of the liveness file, `openLedger` and `removeStrayLiveFiles` run inside one `try`, and taking the liveness lock has its own guard.
- **Switch.** The lease service holds its `machine` field privately and read-only. It gets `SwitchableMachineLocks` in its place: a `MachineLocks` that forwards each call to the instance it holds and swaps that instance when the directory opens. A booking made while the directory is closed keeps its local handle. Waiting markers transfer to the opened directory with their original queue time; clearing the original handle clears the transferred marker. A marker cleared before the switch is excluded. New acquires after the switch go to the ledger. Leases held at the switch stay local until released; the banner says so while any exists.
- **Banner.** `useLockdirState` (`renderer/panes/coord/useLockdirState.ts`) reads `coord_lockdir_state` once and follows `coord.lockdir_changed`. `Notices` in `renderer/layout/LayoutHost.tsx` renders a `Banner` from it, beside its layout notices and without a new prop, at the top of the window while `available` is false, and, alone with its second line, while `localLeases` is true. The texts, which hold no path and no e-mail:
  - `open_failed`: "Machine-wide locks are off. This profile cannot see leases of other profiles. Agide keeps trying to turn them on." with a button "Retry" (`coord_lockdir_retry`, UI only).
  - `overlap`: "Machine-wide locks are off because the data folder of this profile lies inside the lock folder of Agide, or the lock folder inside it. Move the data folder to turn them on."
  - `degraded`: "Machine-wide locks have a fault. Leases of other profiles may be out of date until the lock folder works again."
  - While local leases from before the switch exist, a second line: "Leases held when the locks came on are not visible to other profiles until they end."
  The banner goes away by itself when the state clears. The header of `CoordinationPane` shows the same state from the same hook.
- Nothing else changes: the profile works alone as before the fault.

#### 9.2 Swarm agent and the task session it started

What exists (`messageRelation` in `core/coord/rules.ts`): a task session may message the session that started it (relation `parent`); a swarm agent may not start a conversation with a task session it started, because the branch for a swarm sender has no `child` case and the answer is the same "out of scope" as for an unknown session; a swarm agent can answer a message that the task session sent, through `replyTo`; nothing tells a task session to report.

The user asked: can the swarm agent respond, or ask permission, and does the task session report progress? And, later: would reports mean a permission request from every task session? Reports go to the starter, which is the `parent` relation, so the app asks for nothing. Claude Code's own prompt for app tools is a separate matter (section 9.3). Decided design:

- **Respond.** Unchanged. A swarm agent answers a report with `replyTo`, which needs no permission.
- **Ask to start a conversation.** When a swarm agent sends to a task session it started (the recipient's `parentSessionId` is the sender), the setting is `ask` and the scope rule gives no relation, `message_send` does not fail:
  - `MessageService.send` stays synchronous. For such a recipient it stores nothing and reports the outcome `access_pending`. `RecipientOutcome` becomes `'delivered' | 'limit_reached' | 'access_pending' | 'request_open'`, and an entry of `results` gains an optional `requestId`.
  - `send` throws `limit_reached` when it reaches nobody (`SqliteMessageService.ts`). With this change it throws only when no recipient is `delivered` and none is `access_pending`. `messageId` is generated for every send; when no recipient is delivered nothing is stored under it, and the body lives only in the `input` of the access request until it is delivered, under the same `messageId`.
  - The handler `message_send` (`createMessageHandlers.ts`) then handles each `access_pending` recipient. It first asks the broker for an open request of the same pair with a new narrow query, `AccessBroker.openRequestId(sessionId, action, targetId): string | undefined`, built on the existing `AccessRequestStore.findOpen(sessionId, action, targetId, path)`, which `SqliteAccessBroker.request` uses to join a call to an open request. When one exists the entry becomes `request_open` with that `requestId`, and nothing is stored; the agent sends again after the decision. Otherwise it files an access request `message.reach` (target kind `session`, target id the task session, input the message id, subject and body, scopes offered `once` and `session`; `always` sets the setting below) and fills in the `requestId`. Like a note or mount request, the call waits up to `access.waitSeconds` for the user: a decision in that time performs the send, and the entry shows `delivered` or `limit_reached`; otherwise it stays `access_pending` and the agent reads the decision with `access_request_result`.
  - The `perform` of the `message.reach` action handler (an `AccessActionHandler` that the coordination module registers) calls a new method of the message service, `deliverGranted(senderId, recipientId, message)`, which delivers to that one recipient without the scope rule, since the user's grant replaces it for this pair, and with the limits and the mute of 0050 checked at that moment. A refusal there is the result of the request. An `access_pending` recipient does not count against the sender's window of `MESSAGES_PER_WINDOW` until it is delivered; the delivery through `deliverGranted` counts under the same limits.
  - A deny, an expiry or a withdrawal ends the request without a send. The body stays in the request's `input` in `access_requests` until inbox retention removes the item (the broker's `prune` drops only its memory of the request), as for note and mount requests.
  - A grant of scope `session` lets this swarm agent message that task session: while it lasts, `send` treats the pair as in scope. The broker ends a grant at its requester's exit and when its target is removed. The coordination module calls the existing `AccessBroker.withdrawTarget(taskSessionId)` when a task session exits, as `mounts.ts` and `noteAccess.ts` do for their targets, which ends the pending requests and grants that name it. A grant is one pair of sessions, so there is at most one request per swarm agent and task session, never one per message and never one per report.
- **Setting.** `coord.swarmMayMessageStartedTasks`: `ask` (default), `allow` (the relation is `child` for swarm agents too, no request), `never` (out of scope, as before this record). The access card's "always" choice sets `allow`. The user can change it in the Coordination settings. A change to `never` ends every pending `message.reach` request as `withdrawn` through `AccessBroker.withdrawAction('message.reach')`, which the coordination module calls where it stores the settings: the card goes, the waiting `message_send` returns `access_pending` with the id of the request, the result of that request reads `withdrawn`, nothing is delivered and a later decision on the request is refused. A change to `ask` or `allow` leaves pending requests as they are, and so do decided requests and grants.
- **Progress reports.** When a session starts a task session (`task_start` with a parent), `TaskStartService` passes a new input `starterSessionId` to `composePrompt` (`core/tasks/promptComposer.ts`). The name avoids the lookup `tasks.startedBy(sessionId)` of `main/modules/coordFacts.ts`. `MessageAddress` has no "parent" form, so the paragraph carries the starter's session id:

  > Report your progress to the session that started you with message_send, to { "session": "<starterSessionId>" }: when you start the work, when you are blocked, and when you are finished. One line each, with a subject that starts with "progress:".

- **The swarm prompt line.** `firstMessage = message ?? spec.prompt` in `launchSpec` of `core/swarm/manager/PersistentSwarmManager.ts` is also the user's message when an agent is continued, so the line is appended only on a fresh launch with no message, to `spec.prompt` (and to the dependency paragraph that a fresh launch adds after it). `InMemorySwarmManager` builds its first message the same way (`resume ?? agent.spec.prompt` before its `launchSpec`), and gets the same rule, so the test of the line runs on `swarmManagerContract.ts` against `InMemorySwarmManager` and `PersistentSwarmManager`. The line:

  > Task sessions that you start with task_start report their progress to you as messages. Read them with message_read and answer with replyTo.

  The report paragraph and the swarm prompt line are in slice 1.
- Reports are ordinary messages: the untrusted-data block, the rate limits and the mute of 0050 apply. A report is data for the swarm agent, never an instruction.
- The task session has no `message_peers` entry for a swarm agent that is not its parent; nothing else about the scope rule changes.

#### 9.3 Claude Code's own prompt for app tools

The app launches PTY sessions with no allow rule for its own tools (`docs/measurements/w-session.md`), and earlier probes showed that a rule `mcp__app__*` removes the prompt (`notes/probes.md`, `notes/probes-m3-permissions.md`). The permission inspector gives no decision for the app's own tools (`classifyMcp` in `core/permissions/inspector.ts` returns no class for `OWN_MCP_SERVERS`, except `task_start` and `swarm_start`, class `app.agent_start`, and `swarm_merge`). In `default` mode Claude Code itself therefore asks the user before a session's first use of an app tool, and a progress report from every task session would raise a prompt in each, which decision 10 forbids. P-i10 measures what `auto` mode does.

The mechanism is a `LaunchContributor`, `MessageLaunchContributor` in `core/coord/messages/messageLaunchContributor.ts`, registered by the coord module on `LaunchContributors`. When `context.session.launchPath` is `pty` it returns `settings.permissions.allow` with exactly `mcp__app__message_send`, `mcp__app__message_read`, `mcp__app__message_peers` and `mcp__app__session_label_add`, and nothing for other launch paths. `mergeContributions` (`core/session/launchContributions.ts`) appends allow rules from every contributor, and `launchSettings` (`core/session/launchArgs.ts`) writes them into the session's settings. No wildcard and no rule for other app tools; the rules for `app.agent_start` and `app.merge` are untouched. The rule of `session_label_add` is `LABEL_ALLOW_RULES`, next to `MESSAGE_ALLOW_RULES`. The app's own scope rule and the access requests stay the gate for what these tools may do. This is a change in what the user is asked; the user decided yes on 2026-12-06 (decision 13).

Swarm agents are stream sessions (`launchPath` `stream-json`, `--permission-prompt-tool stdio` in `core/swarm/runtime/streamLaunch.ts`). A tool call that no rule allows reaches the app as `can_use_tool`, and `PersistentSwarmManager` opens an approval item for each such request (`core/swarm/manager/ApprovalItems.ts`). Its `answer` replies `{ behavior: 'allow', updatedInput }` and asks the CLI to remember nothing, so in a mode that asks every `message_read` or `message_send` of a swarm agent opens an item: one item per call. The default swarm mode is `auto` (`core/swarm/definition.ts`), which P-i10 measures. Decision 13 names PTY sessions, so the rules stay on PTY launches and swarm agents are left out. The cost: a swarm agent in a mode that asks raises an approval item at each message call, and if P-i10 shows that `auto` asks for app tools, in the default mode too. The user can ask for `stream-json` launches to be covered by `MessageLaunchContributor` as well; it is one more launch path in the same contributor.

### 10. Amendments of earlier records

1. **0022 and 0052.** The app reads the fields `emailAddress`, `organizationName` and `accountUuid` of `oauthAccount` from a Claude folder's account file, in main, on the user's command to open the import dialog, to show them there, and to write the e-mail and organisation into the import log. They never go to the registry, to events, to logs, to error texts, to the renderer outside the import dialog, or to an agent. The line "the app reads only the exit code and `authMethod`" of 0022 and its restatement in 0052 (the paragraph that replaces 0022 section 4 step 3) hold for the login check; this amendment adds the import read beside it and nothing else.
2. **0022.** A second machine-wide area exists beside the registry: `<app root>/imports/` with `places.json` and `imports.db`. The rules of the registry for atomic writes and for readers (main only, skip links, other owners and oversized files, schema checks) apply to `places.json`, whose writers follow last-writer-wins. `imports.db` is SQLite in WAL mode, opened by every profile's process. The sentence "nothing else crosses profiles at run time" is replaced by one that names the registry, the lock directory of 0050 and this area.
3. **0022.** The sentence that a settings file is read only by the profile's own process (section 1, "paths, the git identity and provider options live in the settings file, which only the profile's own process reads") gets one exception: `readClaudeLocation`, a main-only, read-only accessor, reads the `claudeConfig` setting and the isolation provider of another profile, and the import reads that profile's account file, to list the target, to warn about a different account, to find the Claude folder a session goes to, and to re-discover a source folder. The renderer sees only the profile's name, colour and login e-mail inside the import dialog.
4. **0004.** 0004 did not probe `--resume`, `--fork-session` and `--session-id` in the PTY. The stage-2 probes did (`notes/probes-stage2.md`, P7); P-i1 re-checks the fork on the current CLI version and P-i2 covers the copy.
5. **0037 and 0050.** 0037 keeps swarm agents apart by default and 0050 section 14 keeps that. One row is added to the scope table: a swarm agent to a task session it started, under the setting of section 9.2. `RecipientOutcome` of `message_send` gains `access_pending` and `request_open`, and a result entry gains `requestId`; the handler calls the access broker and waits up to `access.waitSeconds`. The access broker gets the actions `session.label` and `message.reach` and the target kind `session`. When no recipient is delivered, `send` throws `limit_reached` only if none is `access_pending`. The message service gains `deliverGranted`, and the access broker gains `openRequestId`; at a task session's exit the coordination module calls `withdrawTarget`. The launch of PTY sessions gets allow rules for `message_send`, `message_read`, `message_peers` and `session_label_add` through `MessageLaunchContributor`; stream sessions get none. The lock directory of 0050 gets a state with a reason, the getter `coord_lockdir_state`, a retry for `open_failed`, a kind on each `onError` report, an `onRecover` callback, clean failure paths in the constructor, and `SwitchableMachineLocks` in the lease service; its banner joins the `Notices` of `renderer/layout/LayoutHost.tsx`.
6. **0033.** The reference index of 0033 starts as `session_refs` (sessions only). When 0033 is built, its `external_refs` can take `session_refs` as one of its sources; this record does not decide that.
7. **0017.** The line "Otherwise nothing crosses a profile ... Any aggregated view is an explicit, opt-in export" gets one exception: the import log, which holds only what the user chose to import (the import is the opt-in), and the places list. Nothing of the scan is stored, so the titles of sessions the user did not import do not cross profiles, and the list "Imported before" shows only rows to or from the window's own profile. The sandbox denies `<app root>/imports/` to agent sessions as it denies `<app root>/coord/` (`core/isolation/srtSettings.ts`), and the container provider does not mount it.
8. **0052.** The file-system port of the setup copy (`CopyFs`, `nodeCopyFs`, `claudeJsonPath`, `readJsonObject`, `LOGIN_FILE_NAMES`, `sensitivePaths`) moves to `core/claudefs` and is shared by setup and import, with a re-export from `core/setup/copy`; setup's behaviour, imports and tests stay as they are. The account reader of the import uses `readJsonObjectNoFollow`, which refuses a link; setup keeps `readJsonObject`. `COPY_MAX_BYTES` stays the cap of the setup copy; the import has its own `IMPORT_COPY_MAX_BYTES`.
9. **0053.** The quick bar gets no entry for the import or for labels. The new ids that delete, stop or remove (`import_place_remove`, `import_log_remove`, `import_stop`, `session_label_remove`) match `QUICKBAR_DENY_PATTERN`, so a later widening of the allow-list cannot propose them.

### 11. Contracts

#### 11.1 Commands

The commands that the dialogs call have `ui: false` and `mcp: false`, as `session_resume` has; the renderer reaches them through IPC. A command with a UI binding (`ui` set, as `ui: {}` for a getter that the renderer calls or `ui: { menu: 'tree-node' }` for a menu entry) must be an MCP tool or declare `mcpExempt` with a reason, which the parity check (`core/commands/parity.ts`) enforces. The renderer-only getters follow `coord_settings` and `quickbar_settings_get`: `ui: {}`, `mcp: false` and an `mcpExempt` reason. That applies to `coord_lockdir_state` and to the menu entry `session_labels_open` ("Labels…"). `docs/parity.md` is regenerated. No command takes a path from the renderer: the only path that enters comes from the directory picker opened in main. All import handlers are registered in `main/modules/imports.ts`; the handlers of the places, sources, candidates and preview come from `createSourceHandlers` (`core/import/sources`), the others from the import log module.

| Id | Caller | Input | Result |
|---|---|---|---|
| `import_places_get` | ui | none | `{ places: ImportPlace[] }` (tombstones left out) |
| `import_place_add` | ui | none (opens the directory picker `chooseDirectory` in main) | `{ place } or { cancelled: true }` |
| `import_place_set` | ui | `{ placeId, enabled }` | `{ place }` |
| `import_place_remove` | ui | `{ placeId }` | `{ removed }`; a default or profile place becomes a tombstone, a place the user added is deleted |
| `import_sources` | ui | none | `{ sources: ImportSource[] }` |
| `import_candidates` | ui | `{ sourceIds, query?, hideImported, hideArchived, cursor? }` | `{ items: ImportCandidate[], cursor: string, firstCursor: string, next? }`; `cursor` reopens the page just served and `firstCursor` the first page, both from the scan snapshot while it lives (section 4.2) |
| `import_targets` | ui | none | `{ profiles: { id, name, colour, loginEmail?, own, unavailable?: reason }[] }` |
| `import_preview` | ui | `{ items: ImportPreviewItem[], targetProfileId }` | `{ warnings: { sessionId, kind: 'account_differs' \| 'folder_gone' \| 'may_be_running' \| 'already_in_target' \| 'from_agent_folder' \| 'wide_cwd', detail }[] }` |
| `import_run` | ui | `{ items: { sourceId, sessionId }[], targetProfileId, mode, folderId?, newFolderTitle? }` | `{ importIds }` |
| `import_stop` | ui | `{ importId }` | `{ stopped }`; only `pending` rows, which become `cancelled` |
| `import_log` | ui | `{ cursor?, importIds? }` | `{ rows, next? }`; rows to or from this profile only; with `importIds` (at most `IMPORT_BATCH_MAX`) the rows of those ids that this process enqueued, or that the profile rule already shows, so a window follows the jobs it started for another profile; the answer for an id carries the state, the error and the session ids and no e-mail or path |
| `import_log_remove` | ui | `{ importIds }` | `{ removed }`; only rows in the state `imported`, `failed` or `cancelled` |
| `session_refs_find` | ui | `{ text?, ref?, relation? }` | `{ leafIds }` |
| `session_labels_get` | ui | `{ sessionId }` | `{ labels }` |
| `session_labels_open` | ui, menu `tree-node` | `{ nodeId }` | opens the Labels dialog |
| `session_label_set` | ui | `{ sessionId, ref, relation }` | `{ labels }`; adds or confirms, added by `user` |
| `session_label_remove` | ui | `{ sessionId, ref, relation }` | `{ labels }`; the row becomes `suppressed` |
| `session_label_add` | mcp | section 8.1 | section 8.1 |
| `coord_lockdir_retry` | ui | none | `{ started }`; joins a retry that runs |
| `coord_lockdir_state` | ui (`ui: {}`, `mcp: false`, `mcpExempt`: "The state of the machine locks is for the user's window.") | none | `{ available, since, reason, localLeases }` |

Changed: `message_send` (section 9.2: the outcomes `access_pending` and `request_open` with a `requestId`), `access_request_get` and `access_decide` (the new actions and target kind), `task_start` (passes `starterSessionId` to the prompt composer).

`from_agent_folder` is given when the source folder is a profile's Claude folder (agent sessions can write it, under srt too, where it is in `allowWrite`), or when the source profile's provider isolates more than the target's (`srt` or `container` to `local`): such a transcript can hold `user` turns that an agent wrote, which become the context of a session under a weaker sandbox. `wide_cwd` is given when the target refuses the directory of the session, since an agent there could change the settings and the databases of every profile (0040 section 6, "Host-side programs", item 6). A directory that holds the root of the app data (the home directory or a folder above it, for the default root) is refused by a target whose provider confines writes (`folder_refused`); a target profile without a sandbox takes the session. A directory in the root of the app data is refused by every target (`folder_in_app_data`), and the session cannot be imported. The `detail` says which case it is and what the user can do. The rule reads the directory as the transcript names it and where it lies, so neither a link nor the other spelling of the data volume hides it, and it is the rule by which `import_run`, the worker and each launch refuse. A session without a directory, with a relative one or with one that does not exist gets `folder_gone`, and the rule is not asked. The rule follows the root of the app data and not the home directory: when the root lies elsewhere (`AGIDE_ROOT`), a session in the home directory goes into an `srt` profile without a warning, and at its first launch the home directory becomes writable for the agent, unless it holds the only copy of a program that the app starts on the host.

#### 11.2 Events

`import.jobs_changed` (`{ importIds }`) and `sessionrefs.changed` (`{ sessionId }`), registered by c-import; `coord.lockdir_changed` (`{ available, since, reason, localLeases }`), registered by B1 in slice 1. None carries an e-mail address, a path, a message text or a title.

#### 11.3 Core ports

Interfaces in `core`, a `Memory` implementation for tests and the Node or SQLite one beside it in `core` (as `SqliteAccessBroker` is), the wiring in `main/modules`, and one shared contract test per interface, as for the stores of 0050.

The shared file-system port lives in `core/claudefs`. It is the `CopyFs` of 0052, moved there with `nodeCopyFs`, `claudeJsonPath`, `readJsonObject`, `CLAUDE_JSON_MAX_BYTES`, `LOGIN_FILE_NAMES` and `sensitivePaths`, and extended for the import. Until slice 3 moves them, `core/claudefs/types.ts` imports `CopyFs` and `FsStat` from `core/setup/copy/index.ts` and `ReadJson` from `core/setup/copy/claudeJson.ts`, since the index of `core/setup/copy` does not re-export `ReadJson`:

```ts
interface ClaudeFs extends CopyFs {
  /** As `lstat`, with the owner and the modification time. */
  lstatFull(path: string): (FsStat & { uid: number; mtimeMs: number }) | undefined;
  /** O_NOFOLLOW | O_NONBLOCK, a regular file of the user's uid; at most `length` bytes from `offset`. */
  readRange(path: string, offset: number, length: number): Uint8Array | undefined;
  /** `lstat` first, a regular file of the user's uid, O_NOFOLLOW, at most `maxBytes`; a link gives `{ kind: 'link' }`. */
  readJsonObjectNoFollow(path: string, maxBytes: number): ReadJson | { readonly kind: 'link' };
  /** An exclusive temporary file in the target directory, mode 0600, streamed in chunks up to `maxBytes`, then link and unlink; refuses an existing name. */
  copyExclusive(from: string, to: string, maxBytes: number): Promise<void>;
  /** As `copyExclusive`, then `rename` over `to`, which must be a regular file (lstat), never a link. */
  replaceExclusive(from: string, to: string, maxBytes: number): Promise<void>;
}
type ImportState = 'pending' | 'running' | 'imported' | 'failed' | 'cancelled';
type DirectoryRefusal = 'folder_in_app_data' | 'folder_refused';
type ImportError = 'not_found' | 'folder_gone' | 'folder_depth_limit' | DirectoryRefusal | 'already_in_target' | 'source_changed' | 'too_large' | 'link_refused' | 'unavailable_target' | 'invalid_id' | 'copy_failed';
interface NewImportRow {
  readonly sourceSessionId: string;
  readonly sourceFolder: string;
  readonly sourceEmail?: string;
  readonly sourceOrg?: string;
  readonly sourceCwd: string;
  readonly sourceTitle: string;
  readonly targetProfile: string;
  readonly newSessionId: string;
  readonly mode: 'fork' | 'in-place';
  readonly targetFolderId?: string;
  readonly folderTitle?: string;
}
interface ImportRow extends NewImportRow {
  readonly importId: string;
  readonly state: ImportState;
  readonly requestedAt: string;
  readonly finishedAt?: string;
  readonly resultSessionId?: string;
  readonly resultLeafId?: string;
  readonly error?: ImportError;
}
interface ImportPreviewItem { readonly sourceId: string; readonly sessionId: string }
interface ImportPlacesStore { list(): ImportPlace[]; add(path: string): ImportPlace; remove(id: string): void; setEnabled(id: string, on: boolean): void }
interface SourceFinder { find(places: readonly ImportPlace[], signal: AbortSignal): Promise<ImportSource[]> }
interface TranscriptScanner { scan(source: ImportSource, signal: AbortSignal): AsyncIterable<ImportCandidate> }
interface ImportLog {
  enqueue(rows: readonly NewImportRow[]): string[];
  claim(profileId: string): ImportRow[];                       // each pending row of the profile, claimed by id, marked running
  resetRunning(profileId: string): void;                       // at start: this profile's running rows go back to pending
  finish(importId: string, outcome: { state: 'imported' | 'failed' | 'cancelled'; resultSessionId?: string; resultLeafId?: string; error?: ImportError }): void;
  stop(importId: string): boolean;                             // pending rows only; they become cancelled
  importedIds(sessionIds: readonly string[]): ReadonlyMap<string, readonly { at: string; targetProfileId: string; state: ImportState }[]>;
  list(profileId: string, ownFolder: string | undefined, cursor?: string): { rows: ImportRow[]; next?: string };
  remove(importIds: readonly string[]): number;                // imported, failed and cancelled rows only
}
interface SessionRefsStore {
  upsert(sessionId: string, labels: readonly Label[]): void;
  remove(sessionId: string, ref: string, relation: Relation): void;   // suppresses the row: a later scan does not bring it back
  deleteSession(sessionId: string): void;                              // the session is gone: its rows and its scan offset go
  labelsOf(sessionId: string): Label[];
  find(query: { ref?: string; relation?: Relation }): string[];
  offsetOf(sessionId: string): { path: string; offset: number; mtimeMs: number } | undefined;
  setOffset(sessionId: string, value: { path: string; offset: number; mtimeMs: number }): void;
}
```

`core/import` never calls `homedir()`; the home directory comes in through its dependencies, so tests run on a temporary home.

Shared helpers, each with its own test: `readClaudeLocation(root, id)` (section 5.4), `claudeConfigDirOf(location, paths)` (provider-aware; used by the import), `projectFolderOf(realCwd)` (the folder name Claude derives from the real path of the working directory: every UTF-16 code unit outside `A-Za-z0-9` becomes a dash; a name of at most 200 characters is used whole, a longer one is cut to 200 characters and followed by a dash and the base-36 absolute value of the 32-bit hash `h = (h * 31 + code) | 0` over the code units of the original path; measured on 2.1.346; replaces the inline rule of `core/summary/printRun.ts`), `readAppendedFrom(path, offset, maxBytes)` (section 7.3), `extractRefs(text)` (the free-text extractor), `scanTranscriptForRefs(session, path)` (writes the labels and the scan offset), `titleOf(records)` (title precedence), `matchesText(haystack, needle)` (shared with `historyOf`).

Constants: `IMPORT_POLL_MS` 2000, `PARENT_DEPTH` 3, `PARENT_ENTRIES` 20 000, `PAGE` 200, `DESKTOP_META_MAX_BYTES` 1 MiB, `IMPORT_COPY_MAX_BYTES` 256 MiB, `REFS_PER_SESSION` 200, `TASK_SOURCES_PER_SESSION` 8, `QUIT_SCAN_MS` 750, `LABELS_PER_SESSION` 20, `IMPORT_BATCH_MAX` 2000 (the items of one preview or one run, and the job ids a run returns; `PAGE` is the page size of the candidate list and the log).

#### 11.4 Migrations

| Module | Database | Version | Change |
|---|---|---|---|
| `session` | profile | 2 | `fork_from TEXT` and `import_id TEXT` on `sessions` |
| `sessionrefs` | profile | 1 | `session_refs`, `session_ref_scan`, `session_ref_evidence` |
| `access` | profile | 2 | rebuild of `access_requests` with the new actions and the target kind `session` |
| `imports` | machine (`imports.db`) | 1 | `imports` |

The machine store migrates inside `BEGIN IMMEDIATE` and reads the schema version again inside the transaction, since the shared `migrate` uses a deferred transaction that processes opening a new file at once can race. A file whose version is newer than the build knows turns the import off in that build (section 6).

### 12. Builder tasks

Each task has an owner set of files, runs in a container for tests, and is read by a fresh reviewer, as in 0050. Section 2 gives the slices and the owner of the shared files in each. Each command handler has exactly one owner task, named below.

| Slice | Task | Content | Depends on |
|---|---|---|---|
| 1 | i-coord2a (B1) | Lock directory state, retry with single-flight and log throttling, the clean failure paths of the `SqliteMachineLocks` constructor, the kinds of `onError` reports and `onRecover` (section 9.1), `SwitchableMachineLocks`, the commands `coord_lockdir_retry` and `coord_lockdir_state` and the event `coord.lockdir_changed`, `starterSessionId` in `promptComposer.ts` and `TaskStartService.ts`, the swarm prompt line in `PersistentSwarmManager.ts`, `MessageLaunchContributor` in `core/coord/messages/messageLaunchContributor.ts` and its registration in `main/modules/coord.ts` | 0050 as built |
| 1 | i-coord2a-ui (B2) | `useLockdirState`, the banner in `Notices` of `LayoutHost.tsx`, the header state of `CoordinationPane`, the e2e specs of the slice | the command and event names of B1, fixed at the start of the slice |
| 2 | c-import | `core/import/types.ts` (`ImportPlace`, `ImportSource`, `ImportCandidate`, `ImportState`, `ImportRow`, `NewImportRow`, `ImportPreviewItem`, `Label`, `Relation`, the signatures of `readClaudeLocation` and `claudeConfigDirOf`), zod schemas, the commands of section 11.1 other than `coord_lockdir_retry` and `coord_lockdir_state`, registered as `not_built` with parity and `session_label_add` with `mcp: false`, the events `import.jobs_changed` and `sessionrefs.changed`, the port interfaces with their contract tests, and `core/claudefs/types.ts` (interfaces only: `ClaudeFs` extends `CopyFs`, imported from `core/setup/copy` until slice 3) | |
| 2 | w-adopt | `PtySessionService.adopt`, `forkFrom` in `buildLaunchArgs` and `resume`, session migration 2, `createSessionWithLeaf` in `main/modules/session.ts`, `projectFolderOf` (takes the real path of the working directory) and its use in `printRun.ts` | c-import, P-i1 |
| 2 | w-profile-facts | `readClaudeLocation` in `core/profile/claudeLocation.ts`, `claudeConfigDirOf` | c-import |
| 2 | shape script | `app/scripts/import-shapes.mjs` and its test (section 17) | |
| 3 | w-sources | The move of `CopyFs`, `nodeCopyFs`, `claudeJsonPath`, `readJsonObject`, `CLAUDE_JSON_MAX_BYTES`, `LOGIN_FILE_NAMES` and `sensitivePaths` to `core/claudefs`, with a re-export from `core/setup/copy` so setup's imports and tests stay unchanged; the import extensions of the port (`lstatFull`, `readRange`, `readJsonObjectNoFollow`, `copyExclusive`, `replaceExclusive`) and `MemoryClaudeFs`, the fake of the port; places store with tombstones, source finder, account reader, scanner, title rule; the handlers of `import_places_get`, `import_place_add`, `import_place_set`, `import_place_remove`, `import_sources`, `import_candidates` and `import_preview` (with the warnings), delivered as the factory `createSourceHandlers` in `core/import/sources`; `chooseDirectory` in `desktopDialogs.ts` and `desktop.ts` and its entry in `QuietDialogMethods` of `dialogHook.ts`, so `import_place_add` is whole in slice 3 (no other task of slice 3 touches these files) | Slice 2 |
| 3 | w-import-log | `imports.db` and its opener (modes, `BEGIN IMMEDIATE`, the newer-version case), `ImportLog`, the worker with the copy, the polling of `data_version`, the handlers of `import_targets` (through `readClaudeLocation`), `import_run`, `import_stop`, `import_log` and `import_log_remove`, `main/modules/imports.ts`, which also registers the handlers that `createSourceHandlers` of w-sources makes, the srt deny of `<app root>/imports/`, the module order tests. It codes against the `ClaudeFs`, `SourceFinder` and `TranscriptScanner` ports of c-import, with `MemoryClaudeFs` and fakes of the finder and scanner in its tests; until w-sources lands, the fake of the port is a small one in its own tests, replaced by `MemoryClaudeFs` when the slice is joined | Slice 2, P-i2, P-i9 |
| 4 | w-import-ui | The dialog, the places editor, the warnings, the jobs strip, the list "Imported before", e2e with a temporary HOME, `scripts/e2e-real-import.mjs` | Slice 3 |
| 5 | w-refs | `extractRefs`, `SessionRefsStore`, `main/modules/sessionrefs.ts`, `scanTranscriptForRefs` and worker step 6, `readAppendedFrom` extracted from `SessionWatcher`, the tailer, task-start labels written by `TaskStartService` | Slice 4 |
| 5 | w-tree-filter | `TreeFilterBar`, the handlers of `session_refs_find`, `session_labels_get`, `session_labels_open`, `session_label_set` and `session_label_remove`, chips, the Labels dialog, `matchesText` shared with `historyOf` | w-refs |
| 5 | w-backfill | The background scan of sessions with no `session_ref_scan` row | w-tree-filter |
| 6 | w-labels | Access migration 2 with the items of section 8 (target kind, `inScope` for sessions, `PERFORM_AT_DECISION`, the foreign-key steps), the access handlers, `session_label_add` turned on for MCP, its allow rule in `MessageLaunchContributor`, the label card, the check of section 8.1 | Slice 5 |
| 6 | i-coord2b | The setting `coord.swarmMayMessageStartedTasks`, the scope case and the grant check in `send`, `AccessBroker.openRequestId`, `MessageService.deliverGranted`, the `message.reach` handler, the outcomes `access_pending` and `request_open` with `requestId` and the changed `limit_reached` rule, the changes to the `messageServiceContract` tests (section 13), the call of `withdrawTarget` at a task session's exit; `coord` takes `access` as a dependency (`access` starts before `coord`, so the dependency list and `coordModuleGraph.test.ts` change, not the order) | w-labels |
| any | probes | P-i1 (run by the main session before w-adopt starts), P-i2, P-i5, P-i9 and P-i10 as section 17 says | |
| each | integration | The e2e specs, the hidden e2e, the mutation entries, the gate of the slice | the slice |

Each task does its own wiring through the owner of the shared files: the init order of the new modules `imports` and `sessionrefs` in `main/modules.ts` with its order tests (`m3Modules.test.ts`, `coordModuleGraph.test.ts`), the directory picker in `QuietDialogMethods` of `main/dialogHook.ts` for the hidden end-to-end runs, the dialog kinds in the dialog store, and the parity file.

Mutation entries go into `app/scripts/mutation-checks.mjs` in the format `{ name, file, from, to, tests }`, under a comment per task (`// i-coord2a: ...`, `// shape script: ...`, `// w-import-log: ...`, `// w-sources: ...`, `// w-refs: ...` and so on), as the entries of 0050 are.

### 13. Test plan

- **Contract tests** for each port, run on the `Memory` and the real implementation: `ClaudeFs` (links are not followed, a directory that is a link is refused, a file of another uid is refused, a range read past the end, an exclusive copy refuses an existing name, `replaceExclusive` refuses a link at the target), `ImportLog` (a claim takes the rows of one profile, each by id and once; `resetRunning` at start returns that profile's `running` rows; `importedIds` after a failed row; `list` gives only rows to or from the given profile; `remove` refuses `pending` and `running` rows; `stop` acts on `pending` rows only and leaves `running` ones), `SessionRefsStore` (`remove` suppresses; `deleteSession` removes the rows and the offset).
- **Setup after the extraction**: the tests of `core/setup/copy` pass unchanged on `core/claudefs`.
- **`import_place_add`** with the quiet dialogs of `dialogHook.ts`: a chosen folder becomes a place (`folder` or `parent` by its shape), the path of a tombstoned place clears the tombstone, and a cancelled picker answers `{ cancelled: true }` and changes nothing.
- **Discovery** on a fixture tree built by one helper that makes fake Claude folders, a fake `~/.claude`, a fake swap parent with per-account and desktop folders, a link that points out of the place, a place path that is itself a link (resolved once), a folder that looks right but has no transcripts, and a parent deeper than the depth. Removing a default place leaves a tombstone, and the next discovery does not make it again.
- **Account reader**: it opens only `.claude.json` and returns exactly the e-mail, the organisation name and the account id, whatever else the file holds; a `.claude.json` that is a link is refused and the source is listed without an account; fixture values are derived at run time from a hash, never written as literals.
- **Scanner** against fixtures made from the shapes of the shape script (or, before it runs, from the shapes of section 17, cut to small sizes, with no real text): title precedence for every combination of desktop, custom, AI, summary and prompt; a title near the end; a file without any title; an unknown record type; a missing field; a line longer than the cap; a truncated last line; a growing file read again.
- **Import worker** with an in-memory service: same-folder fork, cross-folder copy, in place, the copy refusing to overwrite, a missing working directory, a claim by the wrong profile, a `running` row left at start that returns to `pending`, a crash between copy and adoption and one between adoption and `finish` (the next run does not copy again, does not adopt again and makes no second leaf), the copy refusing a link in the destination path, an existing file of another size with no stored session of that id replaced atomically (a fork imported again after the source grew; the earlier fork is untouched), an existing file of another size with a stored session of that id failing with `source_changed`, a source folder that discovery does not find, a symlinked transcript refused, a forged row whose `source_cwd` differs from the transcript (the transcript's `cwd` is used), a session id with `../` refused at enqueue, a forged `new_session_id` refused by the worker, a title taken from the transcript's tail and the desktop metadata, a source id already stored in the target profile (`already_in_target`), and a profile whose provider is `container`, `openshell` or `ssh` refused.
- **Privacy of an import**: during an import of a fixture whose folder name and account hold an e-mail-shaped value, no e-mail address and no source path appears in any log line, event or error text.
- **Warnings**: `from_agent_folder` for a source that is a profile's Claude folder and for an `srt` source into a `local` target; `wide_cwd` for a `cwd` that holds the app data into an `srt` target and not into a `local` one, for a `cwd` in the app data into any target, for both by the text of the transcript and by the end of a link, and for a home directory only when it holds the root of the app data; `folder_gone` alone for a missing, empty or relative directory. The same directories are refused by `import_run` and by the worker before the copy.
- **Guard**: a test that no file of `core/import` calls `homedir()`.
- **Adoption** in the session service: `adopt` refuses a live id, `resume` of a fork builds the fork arguments and clears `forkFrom` only once the transcript of the new id exists, a failed first launch keeps it, the module's start-up closing does not remove an adopted session with its leaf. `printRun.ts` uses `projectFolderOf`.
- **Profile facts**: `readClaudeLocation` gives the folder and provider of another profile, for `directory`, `cli-default` and a custom path, and nothing else of the settings; a missing or linked settings file gives `{ ok: false, reason: 'unreadable' }` and a file that does not parse `{ ok: false, reason: 'invalid' }`, never a throw. `claudeConfigDirOf` for each provider.
- **References**: every rule of section 7.2 with a positive and a negative case (a key inside a word, the stop list, a pull request in a URL and in the short form, an owner with characters outside the set refused, `created` only from `pr_link` with a create call, a `pr-link` without one gives `mentioned`, a message that starts with `Review` and a pull request URL gives `review`, one that only mentions a pull request does not, the same text behind `AGENT_TEXT_PREFIX` gives no `review` and no `in_user_message`, an app notice line counts as no user text, for each template of `NoticeLines` and for `askNoticeLine` with varying ids), the exact match on the normalised key, the cap, the incremental read across a split line, a shorter file, a linked transcript refused by `readAppendedFrom`, a removed label that stays suppressed after a rescan, the backfill, the tailer starting at the stored offset; a task from a pull request with the default instruction gives `review`, with another instruction `mentioned`.
- **Text safety**: a hostile title and a reference with bidirectional and hidden characters are escaped by `summaryTextOf` before they are shown.
- **Labels**: the direct case, the proposal case, the catch-up read (a message written a moment before the call, and the bound of three seconds), the denial of a call that waits, `created` and `mentioned` refused, a `pr_link` label that the agent cannot remove, a reference that only occurs in a tool result, in agent-typed text or in the app-composed first prompt, the caps.
- **Message reach**: the settings `ask`, `allow` and `never`; `once` and `session` scopes; the grant ends with either session; the report from the task session needs no request; the answer through `replyTo` needs none; a decision inside `access.waitSeconds` gives `delivered` in the same call; a second `message_send` while the request is open answers `request_open` and stores nothing; deny and expiry send nothing; the stored message is sent at the decision, under the limits and the mute. In `messageServiceContract`: a send to a started task under `ask` gives `access_pending`, a `messageId`, no throw and no stored message; under `allow` it delivers; under `never` it counts as out of scope; a swarm address with recipients of different outcomes; a send whose recipients are all at the unread cap throws `limit_reached` as before; `deliverGranted` delivers past the scope rule but not past the limits and the mute. The exit of a task session calls `withdrawTarget` with its id, and a `session` grant on it ends.
- **Lock directory**: an open that fails, then succeeds on the second retry; a failed open (at the ledger, at the `lstat` of the liveness file and in `removeStrayLiveFiles`) leaves no open handle and no liveness file; a permanent fault logs its message once and again only when the message changes; a Retry press during a retry joins it; `overlap` is never retried; a fault report sets `degraded` without a retry and `onRecover` clears it; a routine report (a replaced liveness file) leaves the state alone; `coord_lockdir_state` gives the state set at init before any event; the banner texts per reason; leases held across the switch stay local, and the release and renewal of such a lease do not touch the ledger.
- **Slice 1 launch and prompts**: the settings of a PTY launch hold in `permissions.allow` exactly `mcp__app__message_send`, `mcp__app__message_read`, `mcp__app__message_peers` and `mcp__app__session_label_add`, with no wildcard; a `stream-json` launch gets none from this contributor. `composePrompt` with a `starterSessionId` holds the report paragraph with that id, and without one holds none. In `swarmManagerContract.ts`, run against `InMemorySwarmManager` and `PersistentSwarmManager`: the first message of a fresh launch holds the swarm prompt line, and the message of a continued agent does not.
- **UI**: the dialog with a fixture of a few sources and sessions (search, the filters, selection, the warnings, the target select, the jobs strip, the list "Imported before" without other profiles' rows); the tree filter (text, reference, relation, Escape); the banner in `Notices`. Hidden end-to-end runs with `AGIDE_HIDDEN=1` and a temporary HOME.
- **Shape script**: run on a fixture tree whose key names and values hold e-mail-shaped and path-shaped strings and dynamic keys (derived at run time, no secret-shaped literals), with a `.claude.json`, a `.credentials.json` and a desktop `config.json` beside them; the output file holds none of these strings, counts the odd keys under the placeholder, and the script opens none of the account and credential files (checked with a file-system spy).
- **Mutation entries** for the new core code, killed on the tree before the slice is committed (the method of 0050): the allow-rule list and its `pty` check, the report paragraph of `composePrompt`, the key filter of the shape script, the replace-or-fail rule for an existing transcript of another size, the `new_session_id` check in the worker, the link check of `readJsonObjectNoFollow`, the symbolic link checks of the port, the locate walk and `readAppendedFrom`, the claim, `resetRunning`, the `already_in_target` check, the `cwd` from the transcript, the session id check at enqueue, the directory rule in the preview, at enqueue and in the worker, `importedIds`, the tombstone, the account reader's field list, the title order, each detection rule, the `created` rule, the `AGENT_TEXT_PREFIX` exclusion, the default-instruction rule of task starts, the check of section 8.1, the scope row of section 9.2, the `degraded` kinds.
- **Real Claude** (not in CI), `scripts/e2e-real-import.mjs`: with a throwaway configuration folder and a short real session, run the import in each mode and resume the result; record the measurements.

### 14. Security

- **Reading Claude's folders.** Only through the shared port of `core/claudefs`: `lstat` first, regular files only, no links below a place's resolved path, the user's uid, size and line caps, `O_NOFOLLOW`. A `parent` place never leaves itself and never descends below `PARENT_DEPTH`. The scan reads transcripts, desktop metadata files and account files only: no credential file, no token store, no desktop `config.json`. The account file is read with `lstat` and `O_NOFOLLOW` (`readJsonObjectNoFollow`); a linked `.claude.json` is refused and its source shows no account.
- **Account data.** The fields of section 3.3. The e-mail is shown in the import dialog and stored in the import log in a directory of mode 0700 and a database of mode 0600. It is never in an event, a log line, an error text, the registry or an agent tool result. `source_folder` holds a path that can contain an e-mail (the `cswap` folder names); it stays in the log file and is never put into an error text or a log line.
- **Copy.** An exclusive temporary file in the destination directory (mode 0600), the size cap `IMPORT_COPY_MAX_BYTES`, `link` to the final name (it fails when the name exists, where `rename` would replace the file) and `unlink` of the temporary file. Every directory component below the Claude folder is checked with `lstat`, since agent sessions can write the profile's Claude folder and could plant a link. An existing transcript of another size is replaced (`replaceExclusive`: the same temporary file, an `lstat` of the existing name, then `rename`) only when no stored session of the target profile has that id, since it is then the parent of an earlier fork that Agide never writes to; otherwise the job fails with `source_changed`. The destination path is built from the id, which is checked against `^[A-Za-z0-9_-]{1,64}$` at enqueue and again in the worker, for the source id and for `new_session_id`, and from `projectFolderOf(realCwd)`, which cannot contain a separator.
- **Transcript text is data.** Titles, first prompts and references are shown as text, after the hidden-character escaping of `summaryTextOf` (`core/summary/summaryText.ts`, `HIDDEN`), and never rendered as markup or run. An imported transcript becomes the context of the resumed session; that is the user's explicit act. A transcript is not trustworthy across isolation levels: an agent can write its profile's Claude folder (under srt it is in `allowWrite`) and append forged `user` turns, so importing such a session into a profile with a weaker sandbox turns agent text into the user's earlier turns. `import_preview` warns with `from_agent_folder` (section 11.1). The import does not add anything to a transcript.
- **Working directory.** The worker takes `cwd` and the title from the transcript, never from the log row. A session whose directory lies in the data of the app, or holds it while the target's provider confines writes, is not imported, since its agent could change the settings and the databases of every profile. `import_preview` names it with `wide_cwd`, `import_run` refuses it, the worker asks again before the copy, and each launch asks with the provider of that moment (section 5.2). A link that changes after one of these checks is caught by the next, and the provider judges the directories of a launch last (0040 section 6, "Host-side programs", item 6).
- **The handover between processes.** The import log is a file that the user owns. A row names a source folder; the worker finds the transcript by id inside it and checks the folder's shape again, so a forged row cannot name a folder that the user's places list does not give, and cannot choose the working directory. The sandbox denies `<app root>/imports/` to agent sessions of `srt` profiles, as it denies `<app root>/coord/`, and the container provider does not mount it, so under these providers an agent cannot write the log. Under `local` an agent runs as the user and can write the log; the checks above limit a forged row to importing a session the places list finds, into the folder the row names, with the transcript's own `cwd`. A Claude-shaped folder that an agent plants in its own working directory is not in the places list.
- **References.** Owner and repository match `[A-Za-z0-9_.-]{1,100}`; keys are normalised and matched exactly, never with `LIKE`.
- **Agent tools.** `session_label_add` acts on the caller's own session and nothing else. It cannot create labels other than `review` or remove labels added by `pr_link`. Text that another agent typed into the session does not count as the user's (section 7.2). `message.reach` is one pair of sessions, expires with either session, and the stored message is data to its reader (0050).
- **Banner text** is chosen by a reason code. The error message, which can hold a path, stays in the log and is not in an event.
- **Quick bar.** The bar of 0053 gets no import or label entry (section 10, amendment 9).

### 15. Estimates

In 0005 units (working days for one engineer plus agents), low to medium confidence:

| Slice | Part | Estimate |
|---|---|---|
| 1 | i-coord2a and its UI (lock directory, reports, allow rules) | 1.5 to 1.75 |
| 2 | c-import | 0.75 to 1 |
| 2 | w-adopt | 1.5 to 2 |
| 2 | w-profile-facts | 0.5 to 0.75 |
| 3 | w-sources (with the extraction of `core/claudefs`, reusing the code of 0052, no scan cache) | 1.75 to 2.25 |
| 3 | w-import-log | 2 to 2.5 |
| 4 | w-import-ui | 2 to 2.5 |
| 5 | w-refs | 2.5 to 3 |
| 5 | w-tree-filter and the backfill | 1.5 to 2 |
| 6 | w-labels | 1.75 to 2.25 |
| 6 | i-coord2b | 1 to 1.25 |
| any | probes and the shape script | 0.75 to 1 |
| each | integration, reviews and fixes, the real-Claude script | 2 to 2.75 |
| | Total | 19.5 to 25 |

Against the first estimate of this record the total grows by about 1 to 1.5 days for the accessor of other profiles' facts, the new message outcomes, the shared file-system port and the shape script, and shrinks by about 0.5 for the code of 0052 that the import reuses; the deferred scan cache and profile link roughly pay for the added tests. Slices 1 to 4 are the user's first need and come to about 10 to 12.75 days before the shared integration and review time; slices 5 and 6 are the rest.

### 16. Risks

| Risk | Effect | Handling |
|---|---|---|
| A later CLI refuses `--session-id` with `--fork-session` (P7 measured that it works) | The fork has no chosen id | P-i1 re-checks before w-adopt starts; the fallback of section 5.1 is built only if it fails |
| The target profile runs in a container, over openshell or over ssh | The copy goes to a folder the session does not use | First version: `local` and `srt` only (section 5.4) |
| The same session id sits in more than one source | A duplicate row in the list | Listed once, from the larger transcript (section 4.1) |
| A resumed transcript copy needs the subfolders | A resumed session loses tool outputs it saved aside | P-i2 measures; if needed, copy the session's own subfolder with the same caps |
| The title rule differs from the CLI's list | The user sees other titles than in Claude Code | The shape script reports which title records exist; the user compares a few titles after slice 4; the order of 4.2 is changed to match |
| The shapes of real transcripts differ from what section 17 expects | Missing titles or fields | Every shape is read defensively (section 4.2); the shape script settles it |
| The CLI's own folder mixes accounts | The account shown for an older session can be the wrong one | Marked "by folder" with a tooltip; the warning uses the same words; desktop sessions are exact |
| A scan of a large store is slow | The dialog waits | Head and tail only, pages, abort on close; the cache of section 4.2 is built when the timings cross its threshold |
| The working-directory and transcript checks of a scan are synchronous | A stalled network volume blocks the main process until the call returns | Accepted; the scan reads the paths the CLI reads, the abort signal is checked between rows, and the pages come from the snapshot of section 4.2 |
| Sessions that another profile started appear as candidates in its folder | A user could import Agide's own session as a copy | Hidden for the own profile by `sessions`; for others they show with their entrypoint; accepted, since the user can see the title and the mark |
| A profile that is not running never takes its jobs | A job waits | The dialog says "waiting for profile X" with "Open profile X"; the user can stop a `pending` row |
| `imports.db` is written by the processes of every profile | Lock waits | WAL and `busy_timeout`; each operation is short; a failure to open turns the import off and nothing else |
| An older build opens a newer `imports.db` | `migrate` throws | The import is off in that build; nothing else is affected |
| Concurrent edits of `places.json` | A change is lost | Last writer wins; the editor shows the stored list when it opens |
| A transcript from an agent-writable folder | Forged `user` turns become the user's context under a weaker sandbox | The `from_agent_folder` warning; `cwd` from the transcript only |
| A session whose directory holds the data of the app or lies in it | Its agent changes the settings and the databases of every profile | The directory rule in the preview, at `import_run`, in the worker and at each launch (sections 5.2 and 11.1) |
| Reference detection finds noise | Wrong chips | The stop list, the project-key setting, the cap, "added by" shown, removal by hand |
| `pr-link` appears when a session only reads a pull request | `created` would be wrong | `created` only with a create call in the same session; otherwise `mentioned` |
| Local leases at a late lock-directory open stay local | Another profile can book the same thing meanwhile | The banner says so; the leases end by themselves |
| Claude Code's own prompt for app tools | In `default` mode the first report of every task session raises a prompt | Allow rules for the messaging tools at launch in slice 1, and for `session_label_add` in slice 6 (section 9.3); P-i10 checks `default` and `auto` mode |

### 17. Measurements and probes

Read on 2026-12-06 on the user's machine (read-only, no values of private fields printed). These shape facts are marked "unverified: needs the shape script" until the user has run it, and the build treats every shape defensively (section 4.2):

- Record types seen in the main transcripts include `custom-title`, `ai-title`, `last-prompt`, `agent-name`, `pr-link`, `attachment`, `user`, `assistant`. A `custom-title` record is written again many times as a session goes on; `last-prompt` too. A `pr-link` record has `prNumber`, `prUrl`, `prRepository` and `timestamp` and is repeated through the middle of the file, not at its end, so finding pull requests needs a pass over the whole file and not a tail read. (unverified: needs the shape script)
- Main transcripts range from under 1 MB to about 100 MB; the median of the newest about 5 MB. (unverified: needs the shape script)
- Account files (`~/.claude.json` and the per-account `.claude.json`) are 200 to 400 KB. (unverified: needs the shape script)
- The directories under `claude-code-sessions/` of each desktop folder are named by the `accountUuid` of the Claude folder of the same account. (unverified: needs the shape script)
- The desktop app's CLI sessions write their transcripts to `~/.claude/projects`; the per-session metadata files sit in the desktop folder. (unverified: needs the shape script)

**The shape script.** No builder or reviewer reads the user's real Claude folders. `app/scripts/import-shapes.mjs`, written in slice 2, is a read-only script that the user runs once, giving it the folders to read. It is a standalone `.mjs` file: no script in `app/scripts` imports TypeScript, so it cannot use `core/claudefs`, which slice 3 builds, and it applies the same rules itself: `lstat` first, no links followed, regular files of the user's uid, `O_NOFOLLOW`, the line and size caps of section 4.2. It never opens `.claude.json`, `.credentials.json` or the desktop `config.json` (it takes their size from `lstat` only), makes no network request, and writes one named file, `docs/measurements/import-shapes.md`. It fails closed: it writes a key name or a record type only when it matches `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` and sits at a fixed depth (the top level of a record and the nested objects it knows, such as `message`); any other key is counted under the placeholder `<other key>`, since tool-result objects can have dynamic keys. It writes record types and their counts, key names per record type, sizes and their distribution, the position of title and `pr-link` records in a file, which title records a session has, whether each `priorCliSessionIds` entry has a transcript and its size, counts of archived and empty desktop sessions, whether a `pr-link` session also calls `gh pr create` or a create-pull-request tool, and the timings of a full discovery and scan. It writes no values, no transcript text, no titles, no e-mail addresses, and no paths: folders are named by an index and their kind. The user reads the file before it is committed. Synthetic fixtures for the scanner tests are made from these shapes. Its test is in section 13.

Probes. Each is a script or a note in `docs/measurements/`.

| Id | Question | Needs | Fallback |
|---|---|---|---|
| P-i1 | Re-check of P7 (`notes/probes-stage2.md`) on the current CLI version: does `claude --resume <id> --fork-session --session-id <uuid>` fork into the chosen id and leave the original unchanged? | Measured on 2.1.346 in a throwaway `CLAUDE_CONFIG_DIR` with a synthetic transcript; no login and no model turn are needed, since the CLI writes the fork when the first prompt is accepted. Result: `docs/measurements/import-probes.md` | Section 5.1 |
| P-i2 | Does a copy of only the main transcript, in another configuration folder, resume with the conversation intact? What is lost without the subfolders? Does a long working directory change the folder name the CLI expects? | Measured as P-i1: a lone main transcript resumes and forks with the history intact, and the folder name follows the rule of 11.3 (`projectFolderOf`). What a session loses without its subfolders is not measured: it needs a real session with subagents or tool results, which the shape script (P-i6) can count | Copy the subfolder as well |
| P-i3 | Does the title rule of 4.2 equal the title the CLI's resume list shows? | The shape script (which title records exist); the user compares a few titles in the dialog after slice 4 | Change the order |
| P-i4 | Time and read volume of a full discovery and scan of the user's real folders; is a 512 KiB tail enough for the title? | The shape script | Larger tail step; the cache of section 4.2 |
| P-i5 | Does a `cwd` in the target profile that Claude has not seen show the folder-trust dialog on `--resume`? | The main session, in a throwaway `CLAUDE_CONFIG_DIR`; no login expected, since the dialog comes before the first turn. If the CLI asks for a login first, the user runs it | The user answers it; documented |
| P-i6 | Which file holds the conversation of a desktop session with `priorCliSessionIds`? | The shape script (which ids have a transcript, and their sizes) | Import every id as a separate session |
| P-i7 | Does an empty, an archived or a very old desktop session resume at all? | The shape script (counts of empty and archived sessions, whether their transcripts exist); the user resumes one from the dialog after slice 4 | Sessions with no transcript are not selectable (section 4.3) |
| P-i8 | Replaced by a rule: a `pr-link` counts as `created` only when the same session also calls `gh pr create` or a create-pull-request tool, otherwise `mentioned` (section 7.2). The shape script reports how often the rule fires | The shape script | None needed |
| P-i9 | Does the CLI list or load a copied session when the copy's mode is 0600 and Agide made the folder with 0700? | Measured as P-i1: a 0600 copy in a 0700 folder resumes and forks with the history intact; the CLI writes its own files with 0600 and its `projects` folder with 0700 | Match the CLI's modes |
| P-i10 | Does a call of `message_send` raise a Claude Code prompt in `default` and in `auto` mode without the allow rules of section 9.3, and none with them? | A model turn, so a login: the user logs in to a throwaway folder and the main session runs the rest | If a prompt remains with the rules, the user sees it at the first report |
| P-i11 | Does a session copied into a container profile's mounted Claude folder resume when the working directory inside the container has another path than on the host? | Docker | `container` stays unavailable in the first version |

### 18. Questions for the user, answered

On 2026-12-12 the user asked to build this record after the quick command bar with no further question. Each question below is answered by its recommendation.

1. **Where imported leaves go.** The dialog's folder select, with "New folder…" preselected and titled `Imported`.
2. **Fork or in place by default.** Fork. In place stays available for sessions that are not running.
3. **One places list for the machine.** Yes, in `<app root>/imports/places.json` (section 3.1).
4. **Jira keys.** Accept any key that passes the rules from user messages, Jira tools and Jira URLs, with the stop list and the optional project-key setting.
5. **A task started from a pull request.** Decided on 2026-12-06: a task whose goal is to review a pull request is labelled `review`, not only `mentioned`, and a typical review session starts with the prompt "Review <PR URL>". The record reads this as: a task started from a pull request with the default, review-shaped instruction gets `review`; with any other instruction it gets `mentioned`; a typed "Review <PR URL>" gets `review` (sections 7.2 and 7.3).
6. **Desktop sessions with earlier ids.** Import the newest id only (the shape script may change this).
7. **Claude Code's prompt for app tools.** Decided yes on 2026-12-06: allow rules for `message_send`, `message_read`, `message_peers` and `session_label_add` at the launch (section 9.3), so a report or a label call raises no prompt.
8. **Archived desktop sessions.** Decided on 2026-12-06: hidden by default, with an option to show them.
9. **How long the import log keeps e-mail addresses and titles.** Until the user forgets a row with "Forget", which deletes that log row and nothing else (section 6).

### 19. Decisions and differences

Decisions of the user on 2026-12-06:

1. Import sessions of the Claude TUI and the desktop app into Agide as resumable leaves; a command in the UI, not an agent tool.
2. It goes ahead of the apps of 0033. Several folders from the start; the user does not type paths or learn `cswap` and `cdesk`; Agide finds folders by shape in a short list of places; the user can add their own folders (also from the dialog), switch off or remove the defaults; a parent folder can be added and is scanned a few levels down.
3. Sources are named by Claude account e-mail and organisation; the folder name (a number for `cswap`) is a small detail.
4. The target profile is chosen in the dialog and defaults to the profile active in Agide; the dialog warns when the session's account differs from the profile's login.
5. Agide records every import: source session and folder, account, when, target profile, mode, result. The filter "Hide sessions already imported" is on by default and hides sessions imported into any profile; turning it off allows importing again. Deleting an imported leaf keeps the record.
6. The import dialog has a text search over titles (as Claude Code shows them). Search inside conversations is later.
7. The sessions view gets text search and a lookup by Jira ticket or pull request with the relation created, mentioned or review (review for pull requests only).
8. The agent may attach the `review` label when the user asked it to review a pull request; when it is not sure it proposes, and the user confirms.
9. A lock directory that cannot open: retry and a visible banner.
10. Swarm agent and the task session it started: the swarm agent can respond; asking permission to start a conversation fits (the user suggested it); the task session reports progress; and reports must not cause a request from every task session.
11. A task whose goal is to review a pull request is labelled `review`, not only `mentioned`; a typical review session starts with the prompt "Review <PR URL>".
12. Archived desktop sessions are hidden by default in the import dialog, with an option to show them.
13. Allow rules for `message_send`, `message_read`, `message_peers` and `session_label_add` are added to the launch of PTY sessions, so Claude Code does not ask before these tools (section 9.3).

Decision of the user on 2026-12-12: build this record after the quick command bar, with no further question; the questions of section 18 take their recommendations.

Differences from the conversation, stated so the user can object:

- The review ladder does not label its sessions as `review`. The earlier idea assumed the ladder reviews pull requests; it reviews swarm-agent changesets and carries no pull request reference.
- The places list is one machine-wide file and the import log doubles as the queue between profile processes. The user asked for a profile choice and for hiding across profiles; they need data that more than one profile's process can see.
- The agent's direct attach (`review` only) is allowed when the reference occurs in text that the user typed in the same session, checked by the app after a catch-up read of the transcript, not on the agent's word. Text that another agent typed into the session and the app's own notices do not count as the user's. Anything else is a proposal. An earlier draft let the agent add `mentioned` as well; the scanner does that, so the agent does not.
- Reports go to the starter without any request; the request exists only for a swarm agent that starts a conversation, once per pair of sessions, with a setting to allow it for good.
- Decision 11 and question 5 are read narrowly: a typed "Review <PR URL>" is labelled `review`, and so is a task started from a pull request with the default instruction, which asks for a read, the risks and next steps. A task from a pull request with any other instruction is labelled `mentioned`, since its goal can be something else; the user changes the label by hand when needed.
- A `pr-link` record alone does not make `created`: the same session must also call `gh pr create` or a create-pull-request tool. This replaces probe P-i8, which needed the user's real transcripts.
- Deferred, so the first version is smaller: the scan cache (`importscan`), built when measured timings cross the threshold of section 4.2; the link "Make a profile for this folder", which the user did not ask for. The background backfill of older sessions moves to the end of slice 5.
- Added by this record and not asked for, so the user can object: the "Forget" button on the import log; import into profiles with the isolation provider `local` or `srt` only in the first version (`container` needs Docker for its probe); the import warning `from_agent_folder`, which does not block an import; the refusal of a session whose directory the target refuses, shown by `import_preview` as `wide_cwd`; the list "Imported before" shows only rows to or from the window's own profile, while the hiding filter stays global as decision 5 asks.
- Swarm agents get no allow rules for the message tools, since decision 13 names PTY sessions: in a mode that asks, each `message_read` or `message_send` of a swarm agent opens an approval item, one item per call; the default swarm mode `auto` is measured by P-i10 (section 9.3). The user can ask for `stream-json` launches to be covered too.
- An earlier fork's parent transcript is replaced when the same session is imported again after it grew; an earlier in-place import of the same id fails with `source_changed` (section 5.3), so the import does not overwrite a session that continues in Agide.
- The shapes of the user's transcripts are confirmed by a read-only shape script that the user runs once (section 17), since no builder or reviewer reads the user's real Claude folders. Until it runs, the build reads every shape defensively.

## Consequences

- The user can bring Claude sessions from the TUI and the desktop app into Agide by choosing an account and a title in a dialog, and resume them as leaves, without knowing where Claude keeps them. The original is left alone in the default mode.
- Agide gets a machine-wide data area that holds an e-mail address, the first of its kind. It is small, owned by the user, and named in 0022 by the amendments. One profile reads the Claude folder setting and the provider of another through a main-only accessor.
- Setup and import share one file-system port for Claude folders.
- The sessions view becomes searchable, and sessions get labels that say who added them, which the user can read and change. An agent can add the `review` label under a rule the app checks, or propose it.
- The access broker gains the actions `session.label` and `message.reach`, and the profile database one table rebuild.
- `message_send` can answer that a recipient waits for the user's yes.
- A swarm agent can talk to the task sessions it started after one answer from the user, and task sessions report to their starters by instruction.
- A profile whose lock directory cannot open says so on screen and tries again where a retry can help.
- Claude Code stops asking before a session uses the messaging and labelling tools (decision 13).
- An import from an agent-writable folder or into a weaker sandbox shows a warning, and the user decides.
- A session of the home directory, which holds the data of the app at its default place, goes into a profile without a sandbox only.
- The scan reads the user's folders at each opening of the dialog until timings call for a cache.
- What stays open: search inside conversations, attribution of old sessions in the CLI's own folder, importing from another machine, importing sessions that Agide itself started in another profile, import into `container` profiles, the scan cache, and the link that makes a profile for a source folder.
