# 0054 Personal assistant session

Status: accepted (2026-12-24, with the user's answers in section 13; the user asked for all its slices: 1a, 1b, 2, 3, 4, 5 and 6)
Date: 2026-12-16
Proposed by: design run `assistant` (an agent) for the main session; reviewed by an agent that did not write it (0003), with the main session's decision on each finding in this text
Inputs: 0003, 0005, 0017, 0018, 0019, 0021, 0022, 0026, 0027, 0028, 0029, 0033, 0034, 0037, 0040, 0042, 0043, 0044, 0050, 0051, 0052, 0053; the code in `app/src/core/commands` (`types.ts`, `scope.ts`, `CommandRegistry.ts`, `removalGuard.ts`, `treeCommands.ts`), `app/src/core/mcp` (`grants.ts`, `tools.ts`, `HttpAppMcpServer.ts`), `app/src/core/tree` (`types.ts`, `treeMigrations.ts`), `app/src/core/session` (`types.ts`, `launchArgs.ts`, `launchContributions.ts`, `agentText.ts`), `app/src/core/tasks` (`TaskStartService.ts`, `types.ts`, `parseSource.ts`, `GhPullRequestReader.ts`, `GitWorkingDirectoryManager.ts`), `app/src/core/swarm/definition.ts`, `app/src/core/review/reviewer/launch.ts`, `app/src/core/isolation/types.ts`, `app/src/core/profile/paths.ts`, `app/src/core/access/types.ts`, `app/src/core/inbox/types.ts`, `app/src/core/inbox/delivery/types.ts`, `app/src/core/notes/types.ts`, `app/src/core/notes/noteAccess.ts`, `app/src/core/browser/types.ts`, `app/src/core/permissions/classTable.ts`, `app/src/core/summary` (`printRun.ts`, `summaryPrompt.ts`, `summaryEnv.ts`, `summaryText.ts`, `transcriptInput.ts`), `app/src/core/coord/untrusted.ts`, `app/src/core/coord/rules.ts`, `app/src/core/coord/InMemoryLeaseService.ts`, `app/src/core/coord/messages/MessageNotices.ts`, `app/src/core/inbox/delivery/SessionNoticePlanner.ts`, `app/src/core/inbox/taskCommands.ts`, `app/src/core/permissions/inspector.ts`, `app/src/core/isolation/agentWritable.ts`, `app/src/core/setup/SetupService.ts`, `app/src/core/import/worker/ImportWorker.ts`, `app/src/main/modules/swarm.ts`, `app/src/main/modules/coordFacts.ts`, `app/src/main/modules/browser.ts`, `app/src/core/window/windowTitle.ts`, `app/src/core/events/index.ts`, `app/src/main/modules/session.ts`, `app/src/main/modules/agents.ts`, `app/src/main/modules/ask.ts`, `app/src/renderer/panes/inbox/ItemCard.tsx`, `app/src/core/session/PtySessionService.ts`, `app/src/core/session/env.ts`, `app/src/core/hooks/hookCommands.ts`, `app/src/core/hooks/approvals` (`HeldApprovalBroker.ts`, `hookCommandHandlers.ts`), `app/src/core/inbox/HookItemMapper.ts`, `app/src/core/coord/messages` (`scope.ts`, `messageLaunchContributor.ts`), `app/src/core/tasks/promptComposer.ts`, `app/src/core/review/capture/guardedGit.ts`, `docs/parity.md`

## Context

On 2026-12-16 the user described a persistent agent session, a personal assistant or executive secretary, that can be the user's main entry to the app when the user wants it so. The user asks it to start a session for a task (for example the review of a pull request). It knows how the user likes to work, such as how the tree is organised. It makes sure sessions clean up after themselves, or cleans up after them. It helps with mundane work and with running many things at once.

The user decided on 2026-12-16, and this record does not reopen it:

1. One assistant per profile (profiles isolate Claude logins and folders, 0022).
2. Cleanup needs the user's approval first. A standing "always" approval can come later, so the design gives each cleanup rule an approval mode, with only `ask` built in the first janitor slice and `always` a small later addition.
3. The assistant may message other sessions, built as a small guarded command and not as a subsystem.
4. The assistant itself does not process untrusted text. It hands the reading of untrusted material (pull request and Jira text, web pages, the output of other sessions and the like) to sub-agents, the readers, which report back typed suggestions: an action, a place in the tree, and similar. Code enforces this split, not the prompt.

Findings in the code that this record builds on (paths relative to `app/src`):

- `Caller` has a UI member and an MCP member (`core/commands/types.ts:9-11`). A third member fails open at many sites: `CommandRegistry.invoke` refuses an MCP caller a command with `mcp: false` through the test `caller.kind === 'mcp' && !command.mcp` (`core/commands/CommandRegistry.ts:36`), so a third kind would reach every UI-only command, `access_decide` and `hook_approval_answer` included. Other checks of the same shape: `core/inbox/inboxCommands.ts:76`, `core/inbox/taskCommands.ts:213`, `core/browser/BrowserTools.ts:126`, `core/layout/commands.ts:197`, `core/commands/treeCommands.ts:54`, `core/tasks/TaskStartService.ts:94`.
- The MCP caller carries no tool set; the tool set lives in the grant (`core/mcp/grants.ts`), and `callTool` finds a command only when it is in the session's tool set (`commandForTool`, `core/mcp/tools.ts:33-35`, `inToolSet` in `core/commands/types.ts:17-18`, default `['default', 'worker']`). A command that names no tool set is in no new set: a new tool set is an allow-list from the start. The reviewer is the precedent of a restricted session: tool set `reviewer`, `--tools` with a fixed list, deny rules, `--strict-mcp-config` (`core/review/reviewer/launch.ts`).
- An MCP caller reaches only its folder (`requireInScope`, `core/commands/scope.ts`); the top level is outside every MCP scope. `ui_list_tree` returns titles as stored (`core/commands/treeCommands.ts`). The session commands check the target session's folder the same way (`main/modules/session.ts:259`), `session_send_text` included, so an agent scoped to a folder can type into every idle session within it.
- `GrantStore.revoke` forgets a session's declared tool set (`core/mcp/grants.ts`). The session module revokes on `session.exited` and on a move of the leaf to the top level (`main/modules/session.ts:217-221`, `:240`), and the next grant falls back to `default` unless the tool set is declared again.
- `messageRelation` (`core/coord/rules.ts:89-100`) gives a task the relation `parent` to the session that started it (`started_by_session`), a swarm agent the relation `swarm_caller` to the swarm's caller, and every sender the relation `scope` to a session within its folder. `MessageNotices` types a notice into an idle recipient, at most once per spacing period.
- `classifyMcp` (`core/permissions/inspector.ts:38-40`) gives a class only to the agent start and merge tools of the `app` server; for the rest the inspector answers `none`.
- `claude --help` lists `--restricted`: it removes the built-in tools that run commands or code, and WebFetch, unless `--tools` names them; it ignores the user, project and local settings files while managed settings and `--settings` apply; it confines the file tools to the working directories and refuses `bypassPermissions`. These are the help text's claims; P4 checks them.
- `session_create` is no tool ("Agents do not start Claude sessions; the user does.", `main/modules/session.ts:311`); `session_close` has no UI binding and is no tool (`main/modules/session.ts:342`). Agents start work with `task_start` and `swarm_start`, which the class `app.agent_start` asks for (`core/permissions/classTable.ts:94,177`). An agent's task start keeps the agent's permission mode as its cap and refuses bypass (`TaskStartService.agentContext`, `core/tasks/TaskStartService.ts:209-221`), and places the task in `input.parentFolderId ?? caller.folderId` after `requireInScope` (`:106-111`).
- A move of a session leaf rescopes the session's MCP grant to the new folder (`main/modules/session.ts:235-245`); a move to the top level revokes it. A move of a folder into a session's folder adds that folder to the session's reach. A tree move can therefore widen an agent's reach.
- Tree nodes have no record of who set their title (`core/tree/treeMigrations.ts`: `title`, `description`, `is_project`). Titles come from the user, from agents (`ui_rename_node` as a tool), from pull request titles (task start, `plan.title`), from page titles (browser tab leaves), from transcripts (imports) and from the app (setup leaves). The writers are `core/commands/treeCommands.ts`, `core/tasks/TaskStartService.ts`, `core/swarm/manager/TreeFolders.ts`, `main/modules/swarm.ts` (swarm agent leaves), `core/notes/SqliteNoteService.ts` (also a rename when a note's heading changes), `core/mounts/SqliteMountService.ts`, `core/setup/SetupService.ts`, `main/modules/browser.ts`, `main/modules/imports.ts`, `main/modules/session.ts`.
- The headless print run of the session summary is a quarantined model run in all but name: `runPrint` (`core/summary/printRun.ts`) with `summaryArgs()` (`--tools ''`, `--strict-mcp-config`, `--no-chrome`, no hooks, no session file; `core/summary/summaryPrompt.ts`), the environment allow list of `summaryEnv`, a prompt file of mode 0600 with nonce marker lines, and `summaryTextOf` for model text (`core/summary/summaryText.ts`). The summary reads untrusted transcript text through this seam (`core/summary/transcriptInput.ts`), and 0053 reuses it.
- `buildWindowTitle` (`core/window/windowTitle.ts`) cleans a title for one line: line breaks, invisible and format characters, blank-looking letters and look-alikes of its separator removed, a cap per part. Its helpers `plain` and `capped` are not exported.
- Launch contributions add arguments, settings fragments, environment variables and MCP servers per session (`core/session/launchContributions.ts`); `launchSettings` closes the CLI's own channel between sessions (`core/session/launchArgs.ts`). PTY launches pass no `--model`.
- The access broker (0043 section 4.10, `core/access/types.ts`) serves an agent's call that a lift-able policy refuses; its actions are a fixed list with a CHECK in the table (`ACCESS_ACTIONS`). Note changes go through it with a diff and the scopes once, session and always (`core/notes/noteAccess.ts`). Inbox cards have one action component per feature (`renderer/panes/inbox/ItemCard.tsx`: `AskCardActions`, `HookApprovalActions`, `AccessRequestActions`, `SwarmApprovalActions`, `ReviewCardActions`).
- Note revisions record an author: the user, an agent with its session, or the disk (`core/notes/types.ts:22,164`).
- Messages between sessions exist (0050): `message_send` with a scope table, data blocks at the receiver, a trusted-sender setting (0050 section 14, amendment 1), limits, the notice planner `NoticeDelivery` (`core/inbox/delivery/types.ts`) for fixed lines made from app ids.
- `GhPullRequestReader` reads `number,title,url,state,author,headRefName,baseRefName,isCrossRepository,headRepositoryOwner,body,files` (`core/tasks/GhPullRequestReader.ts:6`): no `headRefOid` and no `mergedAt`. `GitWorkingDirectoryManager.removeWorktree(info, { force, deleteBranch })` exists (`:121`). The app has no Jira reader: a Jira task source reaches the agent as a key, and the agent reads it with its connector.
- Browser tabs record `createdBy` (`'user'` or a session id, `core/browser/types.ts:28`) and no last-focus time.
- The profile settings schema is strict; features keep their state in a file of their own (`setup.json` of 0052, `quickbar.json` of 0053; `core/profile/paths.ts`).
- PTY sessions have no CLI budget: `--max-budget-usd` applies to print mode only (0050 section 8).

## Decision

### 1. Audit

| Area | What exists | What is missing |
|---|---|---|
| Caller and scope | `Caller` UI and MCP; folder scope; tool sets in the grant; `inToolSet` with a default | a caller that reaches the whole tree for a fixed set of actions without failing open; the tool set on the caller |
| Restricted session | the reviewer's launch: tool set, `--tools`, deny rules, strict MCP config, the fixed mode `default`; launch contributions per session | a PTY session with those limits and `--restricted`, a model choice, app instructions and a typed handover; a tool set that survives an exit |
| Reach of other sessions | folder scope, `messageRelation`, `NoticeDelivery` | a guard that keeps every other session's calls, messages and notices off the assistant's folder, leaf and terminal |
| Starting work | `task_start` and `swarm_start` for agents, with the mode cap, the bypass refusal, the cap of app-started agents and the class `app.agent_start` | placement of an agent's task outside its own folder |
| Tree | moves rescope sessions; no title source | a title source per node; a move rule that never widens a session's reach |
| Untrusted text helpers | `summaryTextOf`, `untrustedBlock`, the window title cleaner, `parseTaskSource`, the session label normaliser (0051) | an exported one-line cleaner; a projection of the app's state that holds no untrusted text |
| Quarantined runs | `runPrint`, `summaryArgs`, `summaryEnv`, `cliResultOf`, the nonce prompt of 0043 and 0053 | readers with typed questions, candidate ids, schemas and a budget |
| Material for readers | `GhPullRequestReader`, browser page text with observation rules (0026), `transcriptInput` | a Jira reader (section 13, question 1) |
| Approvals | the access broker for agent calls; per-feature inbox cards; the notes proposals with diffs | an approval for the app's own cleanups and for typed suggestions, with an approval mode per rule |
| Cleanup | `removeWorktree`, `tree.remove`, the notes removal guard (`core/commands/removalGuard.ts`, MCP callers only), the swarm cleanup of 0037 section 4.4 | rules, subjects, the checks that stop the removal of unmerged or uncommitted work, `headRefOid` and `mergedAt` of a pull request |
| Events | the app bus (`core/events/index.ts`), session, task, swarm, review, inbox and coordination events; `NoticeDelivery` | typed facts for the assistant, a wake rule and a budget |
| Messages | `message_send` with the scope table of 0050 section 5.5 | a scope row for the assistant |
| Preferences | notes with revisions by author, proposals under `review` (0044) | a note the assistant reads only as the user typed or confirmed it |
| Usage | per-session estimates in `UsageEngine` (0027); `usage_pause`, `usage_stop` | a daily estimate guard for the assistant and its readers |
| Settings | the per-feature state file pattern | `profiles/<id>/assistant.json` |

The caller question decides the shape of the rest. A new `Caller` member fails open at `CommandRegistry.invoke` and at every check of the form `caller.kind === 'mcp'` or `caller.kind !== 'ui'` that treats "not MCP" as the user. The assistant is therefore an MCP caller: its grant has the new tool set `assistant`, the MCP caller gains the optional field `toolSet` from the grant, and the tree-wide actions live in commands of its own, which check the caller themselves. Every existing command keeps treating the assistant as an agent scoped to its own folder, and every command that does not name the tool set `assistant` is out of its reach.

### 2. Slices and order

| Slice | Content | Why it is separate |
|---|---|---|
| 1a | The assistant session per profile, off by default, started fresh with a typed handover; the closed Assistant folder at the top of the tree and the guards that keep other sessions off the assistant (tree, scope, grants, messages, notices); the tool set `assistant`, its caller check, its grant and the registry; title sources and the trusted projection; the read commands; the read-only preferences note; the leaf and the settings section | the security foundation: everything later builds on the caller, the guards and the projection, and they get their adversarial tests and a review before the assistant can act. After 1a the user can ask the assistant about the tree, the sessions, the inbox and the preferences |
| 1b | Launching (`assistant_launch`, with its approval card); organising (`assistant_organise` with the no-widening rule, `assistant_focus`); the commands of its own folder; the audit log with undo; the quick bar rule `>` | the first actions; each one runs on the foundation of 1a. After 1b it serves "start a review of this pull request and put it under Reviews" |
| 2 | Readers with typed questions; proposals of suggestions with the app-rendered card | the quarantined run and its schemas are the security core of the feature and need their own adversarial tests; slice 1 works without them by refusing to read untrusted material |
| 3 | The janitor: rules, subjects, checks, the cleanup card with `ask`; rule proposals by the assistant | cleanup removes work; its checks need their own git and GitHub fixtures; it runs without the assistant too |
| 4 | Events and the digest: typed facts, the wake line, the wake budget | waking a model costs money; the guards are worth a slice after the user has used the assistant on request |
| 5 | Messaging a session through `message_send` with an assistant row, one way: the assistant sends, nobody messages it | small; it needs the audit and the Activity view of slice 1b, so the user sees what the assistant sent, and nothing of slices 2 to 4 |
| 6 | `always` approvals for cleanup rules and learned corrections of the preferences | they lower the user's involvement and come after the user has seen the `ask` path work |

"Slice 1" means 1a and 1b together. Order: 1a, then 1b, then 2; slice 3 starts once the contracts of `w-proposals` (slice 2) are merged, and then runs beside the rest of slice 2. They share the proposals module: `w-proposals` owns it and defines every proposal kind with its payload and its card from the start; `w-janitor` creates cleanup and rule proposals through the store and registers the performer of its kinds, and edits no file of `core/proposals`. Then 4, 5, 6. The order follows the user's suggestion. The proposal store belongs to slice 2, since readers and the janitor need it, and the title sources belong to slice 1a, since the projection depends on them. 1b ships only after the review of 1a finds no major, so no action runs on guards that no review has read.

### 3. Behaviour

#### 3.1 Where the assistant lives and how the user talks to it

- The assistant is off by default. Profile settings has a section "Personal assistant" with a switch, the model, and the budgets of section 3.2. The switch calls `assistant_enable`, which starts a fresh session (section 3.2).
- Enabling creates a folder "Assistant" at the top of the tree (index 0), with the assistant's session leaf "Assistant" and a note leaf "Preferences". The folder, the leaf and the note have the title source `app`. The order: the folder, then the preferences note through the note service (which makes its leaf on the plain tree, `core/notes/SqliteNoteService.ts:791`), then the seal, then the session and its leaf through the sealed handle (section 3.2, row "Leaf"). `createSessionWithLeaf` checks the seal of the target folder before it spawns anything, so a `session_create` into the sealed folder refuses and never leaves a running session.
- The Assistant folder is closed. Only the assistant module creates, moves or removes nodes in it, through the handle that `TreeService.seal` gives it (section 6.2). The tree service refuses every other create in it, every move into it, out of it or within it, every move of the folder itself except a reorder among the top-level nodes, and every removal of the folder, its leaf, its note or anything in it, whoever calls: agents, the app's other modules and the user's drag and drop and menus alike. The user's refusal reads "The Assistant folder belongs to the assistant; turn it off or remove it in the assistant's settings". Renames stay open to the user (title source `user`). The seal is a column of the tree (`sealed_by`, section 6.3), so it holds before any module registers and whether the assistant is on or off. At every app start the module also seals again each top-level folder that a row of `assistant_sessions` names (its `folder_id`), so neither an unreadable state file nor a cleared column opens it; the state file's `folderId` counts when a row names it too, so a forged state file cannot close a folder of the user.
- The seal is the choke point of scope. Every MCP caller's scope is the folder of its grant (`caller.folderId`, which `HttpAppMcpServer` takes from the grant), and the scope checks of the app ask `tree.isWithin(node, caller.folderId)` (`core/tree/types.ts:94`), through `requireInScope` or directly: notes (`core/notes/SqliteNoteService.ts`, `noteAccess.ts`), mounts (`core/mounts/SqliteMountService.ts`, `createMountHandlers.ts`), browser tabs (`core/browser/BrowserTools.ts`, `main/modules/browser.ts`), layout bindings (`core/layout/commands.ts`), `session_list` (`main/modules/session.ts:444`), `ui_list_tree` (`core/commands/treeCommands.ts:180`), swarms (`core/swarm/manager/PersistentSwarmManager.ts`), review (`core/review/manager/SwarmReviewFacts.ts` through `main/modules/review.ts`), access (`main/modules/access.ts`), lease holders (`core/coord/InMemoryLeaseService.ts`), messages (`core/coord/rules.ts`, `main/modules/coord.ts`), and the subtree filters written in SQL (`core/inbox/SqliteInboxService.ts`, `core/inbox/SqliteTaskStore.ts`). Folder grants such as lease resources ask whether a session's folder lies within the resource's folder, and only a caller in scope can place a resource there. The Assistant folder sits at the top level and never moves under another folder, nothing moves into it, and `GrantStore` refuses a grant or a rescope into it for every session that is not an assistant session (section 6.2). No other session's scope folder is therefore the folder or an ancestor of a node in it, and every one of these checks answers "out of scope" for that subtree, the direct callers included. For the direct callers and the SQL filters the closed folder is the only layer.
- A second layer stands behind the seal: the scope guard in `requireInScope` (section 6.2), and a refusal in `scoped()` of the session module (`main/modules/session.ts:256-261`) and in the link check of `inbox_ask` (`main/modules/ask.ts:51-53`) of every MCP caller whose target is an assistant session or its leaf. These checks answer from the durable table `assistant_sessions`, so they cover former assistant sessions and hold while the assistant is off.
- Rows of the folder (todo tasks and reminders) are no tree nodes. An agent cannot create or move one there, since the folder lies outside its scope; the user and the assistant can. Reminders never change folder (`reminder_update` takes no folder, `core/inbox/taskCommands.ts:245-258`), so every reminder in the folder is one the user or the assistant made there, and `reminder_list` relies on the closed folder alone (`Schedule` has no owner field). Tasks carry an owner (`core/inbox/types.ts:165`) and the user can move a task row in with `task_move`, so `task_list` for the assistant keeps its owner filter (section 6.4).
- The user talks to the assistant in its leaf: the Claude terminal, as any session. The leaf header says "Paste nothing you did not write; ask the assistant to have a reader look at it" (section 4). The quick bar of 0053 is a second way (slice 1b): when the assistant is on, text that starts with `>` matches the local rule `assistant`, the preview reads "Ask the assistant: <the text, cleaned, 60 characters>", and Enter calls `assistant_ask`, which focuses the leaf and types the text after `>` into the assistant session as the user's prompt when it is idle; when it is not, the bar shows the reason ("The assistant is busy; its leaf is open"). The text never goes to Claude Haiku: a local rule matched it (0053 section 3).
- What `assistant_ask` types: the user's one line after `>`, trimmed, 1 to 2,000 characters. It refuses a line break, a character of the `HIDDEN` class of `summaryText.ts`, a text that starts with `!`, `/` or `#`, and an `@` mention anywhere in the text ("Type it in the assistant's terminal"), since those start CLI modes or attach a file. It types through `sendText` of the session service with a typing guard (`core/session/PtySessionService.ts:340-410`): first the text, then after a pause of `submitDelayMs` (300 ms) the Enter in a write of its own, as every typed prompt of the app. The guard is the one of agent text (`agentTargetRefusal`, `core/session/agentText.ts:67-73`: the session is idle, `HeldApprovalBroker.holdsDialog` sees no open dialog, no subagent runs), checked before the text and again before the Enter, and an earlier text on its way refuses too; so the bar's Enter never answers an open launch approval or another dialog. A refusal answers `{ sent: false, reason }` and writes nothing more.
- The leaf's context menu has "Activity" (the audit view of section 3.12, slice 1b), "Start fresh", "Turn off" and "Turn off and remove". The Assistant folder's context menu has "Activity" too.
- One assistant per profile; each profile process has its own (0022 section 2). The state file names the latest session the module started; `assistant_enable` never resumes it and starts a fresh session (section 3.2).
- Messages to the assistant are refused and no notice of another service reaches its terminal (section 3.11).

#### 3.2 Lifecycle

| Phase | Behaviour |
|---|---|
| Launch | A PTY session through the session module with the launch contribution of the assistant module (section 6.5): `--restricted`, `--tools ''` (no built-in tool; P1), `--strict-mcp-config` with the app server only (no claude.ai connectors; P2), `--disable-slash-commands`, `--no-chrome`, `--model <alias>` (`sonnet` by default; `haiku`, `sonnet` and `opus` in the settings), and `--append-system-prompt-file` naming the session file `assistant.md`, which holds the app's instructions and the handover (P3). If the TUI does not take the `-file` form, `--append-system-prompt` carries the fixed instructions only, app text with no text of the user, and the instructions tell the assistant to call `assistant_context` first, whose answer then carries the handover: the preferences never go into the arguments, since every process of the user can read a process's arguments, and the preferences hold what the user wrote about their work. The module writes the session file with `writeSessionFile`, so a container provider sees it. Deny rules for every built-in tool name and for `mcp__claude_ai_*` are a second layer, and the contribution closes the channel between sessions itself. Allow rules name every tool of the set except `assistant_launch`, so the reads and the actions of section 5 run without a prompt in the mode `default` and the launch is the one call that asks (section 6.5). Grant: the module allocates the session id (`SessionCreateInput.id`, `core/session/types.ts:65-67`), writes its row of `assistant_sessions` and registers it in `AssistantRegistry` before it calls `SessionService.create` (row "Leaf" says why not `createSessionWithLeaf`). `mcpConfig`, which issues the grant, runs before the launch contributors (`core/session/PtySessionService.ts:499-500`), so the grant cannot wait for a declaration: `GrantStore.issue` takes the tool set that `requiredToolSet(sessionId)` names as the grant's own, at every launch, with no declaration and no order to keep, and `declareToolSet` with another set for that session throws (section 6.2). Working directory: `assistantWorkingDirectory(profileId)` (`core/assistant/workingDirectory.ts`), `<home>/.agide-assistant/<profileId>`, which depends on neither `AGIDE_SESSION_CWD` nor `AGIDE_TASK_BASE`: under `AGIDE_SESSION_CWD` every default session shares one directory, and `~/Agide` is the task base, an agent root (`main/modules/session.ts:91`). The module creates it with mode 0700, passes it as `cwd`, and applies the check of `createSessionWithLeaf` against the app's data directory (`insideAppData`, `main/modules/session.ts:275-282`, exposed on `SessionModuleHandle`) itself; the directory lies outside it. At each start the module refuses to start when the directory holds a file other than those the CLI itself writes there, as P4 records them ("The assistant's folder on disk holds files the app did not make", with the path), when it lies within a directory that agents may write, and, when P4 shows that the CLI loads a `CLAUDE.md` of a parent directory, when a `CLAUDE.md` or `CLAUDE.local.md` lies in any ancestor of the directory; the state names the path. The directories that agents may write are the profile's `AgentWritableRegistry` (`host.writable`, `main/modules/session.ts:88-95`), the agent roots and the profile's own entries included. The registry never removes a row (`core/isolation/agentWritable.ts:118`), and the providers add the working directory of every launch they record (`SrtProvider.ts:207-212`, `ContainerProvider.ts:185`, `LocalProvider.ts:122` while the Bash sandbox is on; the session module adds stored sessions' directories at `session.ts:176-186`), the assistant's own launches included. The rows alone do not tell who may write a directory: `insert` records nothing for a directory that a row covers (`agentWritable.ts:224-233`), so a later session in the assistant's directory or below it would leave no trace. Every add therefore writes an adder row for each directory given, covered or not, in its absolute and real forms, into a second table (`agent_writable_adders`, section 6.3): the session id for a launch and for a stored session (`add` is called once per session), and the fixed adder `profile` for an add without a session (the profile's own entries, `extraWritePaths` and a `toolCommand` launch), which counts as no assistant session. An adder row that exists is not written again. The adder rows and the directory rows of one add are written in one transaction, so a failed write leaves neither: it refuses a launch, and `add` writes them at a later lookup, with `written()` false until then. The check refuses the start when the working directory lies within, equals or contains an entry of the profile's present source (`agentWritableDirectories`, tested apart from the rows), or when a stored directory row or adder path that contains it, equals it or lies below it has an adder that is no assistant session (rows of `assistant_sessions`), or is a directory row without any adder. `AgentWritableRegistry.writableByOthers(path, isAssistantSession)` first reads the profile's present source and writes every pending directory and adder, refuses the start unless `complete()` and `written()` are then true, reads the tables, not the rows in memory, refuses when they cannot be read, and answers the paths that refuse, and the session module exposes it on `SessionModuleHandle`. Under `local` an agent can write there between the check and the spawn, a limit of section 4. A session under `local` without the Bash sandbox and a session of another profile leave no row here, a stated limit; the check of the files in the directory stands behind it. A directory row written before the adders table existed has no adder, so a home directory that a sandboxed session once had refuses the start until the user forgets the row; the state gives the registry's forget command for every refusal by a stored row. Provider: the profile's provider; with no built-in tool the provider has nothing of the assistant's to confine. The session needs the http hook transport, since the launch approval goes through the held permission request of the app (section 3.4). The session service chooses it in `hookDelivery` (`core/session/PtySessionService.ts:627-644`) from the provider, the profile's hook settings and a Bash sandbox flag that may come from the user's `settings.json`, which agents can write. The assistant's launch contributor reads the transport the session service chose, the app's own record of the delivery (`hookTransport` of `HookLaunchContext`, `core/session/PtySessionService.ts:136-139`, set at `:509`), and refuses the launch when it is not `http`; the state then says "The assistant needs the app's hook connection, which this profile's hook or isolation settings do not give it". A planted sandbox flag can only turn `http` off, which this check refuses. `mcpConfig` starts a session without the app server when the grant throws (`main/modules/session.ts:490-499`) and runs before the contributors, so the assistant's contributor calls `mcp.configFor(sessionId)`, which throws without a grant, and refuses the launch then: no process starts without the app server. A refused start has no new leaf, since the leaf is made after the create resolves (a contributor that throws makes `create` fail and remove the session, `core/session/PtySessionService.ts:276-283` and `:586-597`). Every reason a start is refused is therefore part of the assistant's state (`blocked` with a reason, section 6.2): the settings section shows it, and the previous leaf's header shows it when that leaf exists. The tasks module watches every PTY session for the folder-trust dialog and posts `tasks:trust` for a directory that is not trusted (`main/modules/tasks.ts`), so the first start may wait for the user's answer in the terminal; P4 records whether the dialog shows under `--restricted`. Permission mode: fixed at `default`, as the reviewer's (`core/review/reviewer/launch.ts`): the module creates the session with the app mode `default`, and `buildLaunchArgs` (`core/session/launchArgs.ts`) passes it as `--permission-mode manual` (`cliPermissionMode`; the CLI's choices hold `manual` and no `default`) next to `--setting-sources user`, which it passes for every launch, so the contribution adds no `--permission-mode`; `session_set_mode` refuses every session with a row in `assistant_sessions`, and `--restricted` refuses `bypassPermissions`. The user's Shift+Tab in the terminal changes the mode of the running CLI; the next start is fresh in `default` again, and P8 checks that the launch asks in each mode the CLI offers. Since an agent's mode caps the mode of the tasks it starts, the tasks the assistant starts run in `default` or `plan`; the user raises a task's mode in its leaf as for any session |
| Every start is fresh | `assistant_enable`, the app start, "Start fresh" (`assistant_restart_fresh`) and the user's Resume on an assistant leaf all start a new session. The session module hands `session_resume` (`main/modules/session.ts:333-340`) of every session with a row in `assistant_sessions` to the assistant module, the present session and every former one alike, after an app restart too: when the assistant is on, the module starts fresh (and retires the old leaf under the checks of the row "Leaf"); when it is off, the resume refuses with "This is a former assistant session; turn the assistant on to start it fresh". The session module never resumes such a session itself, so a former assistant session never runs with the `default` tool set, the built-in tools or the user settings. While the present assistant runs, a Resume on a former leaf refuses with "The assistant runs in its present leaf" and focuses that leaf. An import in place keeps the session id (`core/import/worker/ImportWorker.ts:136`), so a former assistant transcript that 0051 imports that way gets the same hand-off. An import in `fork` mode makes a new id (`core/import/handlers/index.ts:95-98`) whose resume would pass `--resume <assistant id> --fork-session`, so the import handler refuses that mode for a session with a row ("The assistant's transcript is not forked"), and `ImportWorker.adopt` of the target profile refuses it again with `invalid_id`, since another profile's process can queue the row. `isAssistantSession` compares ids case-folded everywhere, as `hasCaseAlias` does (`core/session/adoption.ts`). `assistant_sessions` is per profile: an import into another profile is a plain session there, a stated limit. No launch of the assistant passes `--resume` or `--continue`, and its transcript is never read back. A transcript is agent-writable under `local` and `srt` (the profile's Claude folder is in `sessionWriteAllowances`), a resumed session keeps its recorded system prompt (`--system-prompt-snapshot`), and a transcript grows without end; a fresh start avoids all of these, and new instructions apply at once. The durable state lives in the app and in the preferences note |
| Handover | App text in the session file `assistant.md`, after the instructions: the preferences text at its trusted revision (section 3.6), the Assistant folder's id, the open proposals by id, kind and state (slice 2), the enabled janitor rules (slice 3), the latest audit summaries and nothing else of the audit rows (slice 1b), and the counts of `assistant_digest` (slice 4). The app builds it from typed state through the projection, so it holds no untrusted text (the taint test covers it); no model writes it. It sits in the system prompt, so no turn runs until the user types or a wake line arrives (slice 4) |
| Leaf | A fresh session gets a new leaf "Assistant" (title source `app`) at the previous leaf's index in the Assistant folder, through the module's sealed handle. `createSessionWithLeaf` (`main/modules/session.ts:280-293`) makes its leaf on the plain tree after the spawn, which the seal refuses, so the module calls `SessionService.create` and then `SealedTree.createLeaf`; the session module's `tree.node_created` listener (`session.ts:223-230`) pairs that leaf with the session, as it does for swarm agents (0038). This needs no change to `SessionWithLeafInput`, and an optional leaf creator on it would put a function into an input the commands share. When the leaf cannot be made, the module closes the session. The module then retires the previous leaf: it closes the session if it runs and removes the leaf, only when the leaf lies in the Assistant folder, is a Claude session leaf, and its session is one the module started (a row of `assistant_sessions`, section 6.3). A leaf that fails a check stays, its row stays, and the leaf header names it; its Resume follows the row "Every start is fresh". The transcript of a retired session stays in the Claude folder, where 0051 can import it for the user to read. `AssistantRegistry.current` is only the session the module started in this app process; the state file's `sessionId` serves only to find the previous leaf |
| App start | The module seals the folders of section 3.1 whether the assistant is on or off. When enabled, it checks the login (`checkClaudeLogin`) and starts fresh. The user cannot remove the leaf or the folder (section 3.1); "Turn off and remove" is the user's way to remove them |
| Login missing or expired | No start; the state is `signed_out`, and the settings section, with the previous leaf's header when that leaf exists, says "Sign in to Claude to use the assistant" with a button that opens the setup step `login` (0052). The module starts fresh on the next `setup.changed` whose login step is `done` |
| Offline or API errors | The CLI shows them in the terminal. Wake lines (slice 4) wait for the next idle state and coalesce, so an offline stretch gives one line |
| Context growth | The CLI compacts its own context within a run. "Start fresh" gives a new session with the handover at any time. Automatic rotation is not in these slices; P10 tells whether it is needed |
| Usage and budget (0019, 0027) | The assistant is a session: its usage shows in the ranking and the heat markers. The PTY has no CLI budget, so the app keeps daily estimates: `assistant.dailyUsd` (default 3.00, the estimate of the day from `UsageEngine` over the assistant's sessions) and `readers.dailyUsd` (default 1.00, the sum of the `total_cost_usd` of reader envelopes). Above the first, no wake line is sent and readers are refused with `limit_reached`; above the second, readers are refused. A status item "The assistant reached its daily estimate" posts once a day. The user's own typing is never blocked |
| Turn off | `assistant_disable` stops the process (`usage_stop` semantics: the session stays, exited) and writes `enabled: false`; the folder, the leaf and the note stay, closed. Turning it on again starts fresh and retires the exited leaf. "Turn off and remove" (`assistant_disable { remove: true }`) asks first, naming the preferences note that goes with the folder, then removes the folder and what lies in it through the module's handle; the rows of `assistant_sessions` stay, so a former session's id keeps its hand-off to the assistant module and is never resumed as a plain session |

#### 3.3 What the assistant sees

The assistant's read commands return a projection of the app's state that holds no untrusted text (section 4). For a node:

- the id, the parent, the kind, the order, the surface type, the project flag;
- the title only when its title source is `user`, `app` or `assistant`; else `title: null` and an app-made `descriptor` such as "Claude session · acme/api#42 review · idle 2 h" or "Browser tab · github.com pull request acme/api#42";
- for a session leaf: the session id, status and the time of its last change, permission mode, launch path, created time, whether the assistant started it, and the counts of open approval and input items;
- for a task folder: the source kind, the reference when it is a pull request or a Jira key (normalised, re-parsed by `parseTaskSource`, under the rule of known references below), whether a worktree exists, who started it (`user`, `agent`, `assistant`);
- the session labels of 0051 (reference, relation) that the user added; the stored values of `addedBy` are `user`, `pr_link`, `agent` and `scan` (`core/import/types.ts:74`). The projection shows a label only when `addedBy` is `user`: a label from a transcript scan (`scan`), from a transcript's `pr-link` record (`pr_link`) or from an agent's `session_label_add` (`agent`) is safe as syntax but an agent chose what it names, so the projection treats it as `external` and withholds it, and descriptors use only the labels shown;
- for a browser tab: the service id and the object that `core/browser/recognize.ts` finds in the URL, when it re-parses as a pull request or a Jira key, under the rule of known references; no title, no other URL.

Known references. A reference re-parses, yet an agent or a page chooses it, and a repository name holds up to about 100 characters of letters, digits, `.`, `_` and `-`, enough for hyphenated words. The projection therefore shows a reference only when it names something the user started work on, as the app recorded it: a pull request of an `owner/repo` that appears in the `source_ref` of a `task_starts` row with `source_kind` `pull-request` and `started_by` `user` (the UI caller's start; an agent's or the assistant's start records `agent`, `core/tasks/TaskStartStore.ts:45,53-70`), or a Jira key whose project key appears in such a row of kind `jira`. The repository paths of `task_repositories` (`TaskStartStore.ts:95-99`, which hold agents' starts too) and the `origin` URL in a repository's git configuration, which agents can write, are never a source. Any other reference reaches the assistant as `refHash`, `ref_` and the first 8 hexadecimal characters of the SHA-256 of the normalised reference, which tells references apart and names nothing; the user sees the reference itself in the tree and in cards. The rule covers every place a reference reaches the assistant: nodes, labels, tabs, descriptors, event facts (slice 4) and the `refs` of a `page_refs` reader (slice 2).

Known origins. An inbox item's `origin` can carry text from the session side: `HookItemMapper` builds `hook:Notification:<type>` from the hook payload (`core/inbox/HookItemMapper.ts:448`). `assistant_inbox` therefore maps every origin onto `KNOWN_ORIGINS` (`core/assistant/projection.ts`) and gives `other` for the rest: `setup`, `usage`, `tasks:agent_cap`, `tasks:trust`, `coord:wait`, `coord:floor`, `janitor:<subject>` for the subjects of section 3.8, the module's own `assistant:*` origins, `hook:PermissionRequest`, `hook:Stop`, `hook:StopFailure`, `hook:SubagentStop`, `hook:SessionEnd`, `hook:Notification:idle_prompt`, `hook:Notification:permission_prompt`, `hook:Notification:elicitation_dialog`, `hook:Notification:auth_storage_failure`, `hooks:terminal_dialog`, `hooks:terminal_dialog_other`, `hooks:mode_bypass`, `gate:deny`, `gate:sandbox`, `gate:notify`, `mcp:inbox_post`, `mcp:inbox_ask`, `access:request`, `browser:approval`, `browser:extension`, `browser:other`, `app:mounts`, `app:notes`, `review:policy`, `review:capture`, `review:changeset`, `review:repo`, `review:base`, `review:base_no_tests`, `reminder`, `schedule`, `swarm`, `swarm:can_use_tool`. A known origin says who posted the item; its stored message stays withheld unless a line template rebuilds it.

`assistant_context` gives the node the user has focused (`node.current`) and `node.secondary`, so "this one" works for nodes whose titles the assistant cannot read. To find a node by an agent-given title, the assistant asks a reader (slice 2, question `locate`).

#### 3.4 Launching sessions (slice 1b)

`assistant_launch` starts a task or a swarm where the assistant chooses, with the rules of an agent's start:

- `kind: 'task'`: a `source` (a pull request, a Jira key, or a prompt the assistant writes from the user's request), an optional `instruction`, `parentFolderId` (a folder of the tree), optional `repoPath`, `base` and `permissionMode`. The command checks the caller, checks that the parent is a folder and lies outside every folder the app owns (section 3.5: the Assistant folder, the setup folder, swarm folders, task folders), then invokes `task_start` through the registry with a derived caller `{ kind: 'mcp', sessionId: <assistant>, folderId: <parentFolderId>, toolSet: 'assistant' }`. `task_start` applies everything it applies to an agent: the mode cap of the assistant's own mode `default`, no bypass, a `repoPath` only from the repositories the user has used, the cap of app-started agents, and the start record with `started_by_session`. Top-level placement is not offered: the assistant creates a folder first (section 3.5).
- `kind: 'swarm'`: the input of `swarm_start` and a `parentFolderId`, invoked the same way. The swarm's caller is the assistant; it cannot steer the swarm (`swarm_send` and `swarm_results` are not in its tool set), and the swarm's approvals stay the user's. Each kind carries the bounds of the `task_start` and `swarm_start` inputs without their trims and defaults (`core/tasks/types.ts:16-26`, `core/swarm/definition.ts`), which those commands apply when invoked; the approval check below needs that.
- `session_create` stays the user's: a prompt source of `task_start` gives the same session in a folder of its own.
- Approval: the ask rule of a new class `assistant.launch` (default `approve`) names `mcp__app__assistant_launch`, and `classifyMcp` maps the tool to the class, so the inspector answers `ask` for every launch. The user can lower the class to `allow` in the profile's outward settings (0028 section 2) without changing `app.agent_start` for other agents.
- Where the user decides: on an approval card that the app writes. The inspector runs as a separate command over the gate file (`inspect.js`) and sees neither the tree nor the registry, and the CLI's own dialog shows the model's raw input, in which `parentFolderId` is an opaque id; neither can show the user what the launch does. The held permission request of 0043 can: the CLI raises a `PermissionRequest` for the ask, the http hook transport (required for the assistant, section 3.2) delivers it to `HeldApprovalBroker` (`core/hooks/approvals/HeldApprovalBroker.ts`), which holds it until the user answers on the card, and `HookItemMapper.permissionRequested` (`core/inbox/HookItemMapper.ts:260-285`) posts that card. For `mcp__app__assistant_launch` of an assistant session the mapper takes its line from an app hook that the assistant module registers, `launchReason(sessionId, input)` (`core/assistant/launch.ts`), and posts it with `textAuthor: 'app'`. `launchReason` runs in the app process and builds the line from the validated input and trusted facts only: the path of the target folder from trusted titles or descriptors ("Reviews › acme/api"), the reference as re-parsed by `parseTaskSource`, the permission mode, and the repository path when one is named; for a swarm, the path, the mode, the repository and each agent's role and workspace kind. Below the line the card shows, in full, the words the assistant wrote that the started work receives, each as a quoted block marked "Written by the assistant": for a task the prompt source text, or the `instruction` that `composePrompt` puts into the task's prompt (`core/tasks/promptComposer.ts:135-141`), or the note that the default instruction of the source kind applies; for a swarm the goal and every agent's prompt. Nothing is cut: a long block scrolls in the card, and the caps of `task_start` and `swarm_start` bound it. The raw input stays in the card's Details (`renderer/panes/inbox/ItemCard.tsx:62,123-129`), marked as agent text. An input that fails validation gets the line "The assistant asks to start work with an input the app cannot read; deny it". The card shows in the inbox, and the leaf header of the assistant links to it. The inspector, `inspect.js`, the gate file and the class's fixed reason stay as they are: they classify and ask.
- `assistantLaunch` performs only after a card approval of that very request: it asks the broker with `takeCardApproval(sessionId, 'mcp__app__assistant_launch', input)` before it trims or fills in anything. The registry hands a command only its parsed input (`core/commands/CommandRegistry.ts:39-44`), so the input schema of `assistant_launch` is strict and has no trim, default or other transform: the parsed input then equals the arguments the CLI sent and the hook saw, and the hash (`requestHash` over the whole input, `core/inbox/itemText.ts:34-36`) covers exactly what the card showed. The broker answers true once for a held request of that session and hash that the user allowed on the card; it keeps one approval per held request, even when one card click answers several held requests of a deduplicated item (`HeldApprovalBroker.ts:143-156`), and drops an approval that no call takes within the hold's wait time. An allow typed in the CLI's dialog, during the hold or after the wait limit hands the decision back to it, ends the call as `not_approved` ("Approve the launch on its card"), so the user never decides on an opaque id. In the mode `default` the CLI asks for every app tool without an allow rule, so when the user sets the class to `allow`, the assistant's contribution adds the allow rule of `assistant_launch` at the next start and `assistantLaunch` skips the card check. P8 checks the path end to end.
- The tree after the launch: the task's folder and session as `task_start` makes them; the folder's title source is `external` for a pull request title and for a Jira key, and `assistant` for a prompt the assistant wrote.
- The answer holds ids and codes only: `{ status: 'started', folderId, sessionId, leafId, auditId }` (or `swarmId` for a swarm). It never forwards the answer of `task_start` or `swarm_start` as is, since a task's title is a pull request title. A failure maps to a fixed code with an app text (`LaunchFailureCode`, section 6.2). `task_start` reports the refusals of an agent's start as `not_allowed` (`core/tasks/TaskStartService.ts:209-221`), which the registry turns into `invalid_input` with `details.code` (`main/modules/tasks.ts:150`), so `assistantLaunch` checks the validated input itself before it invokes `task_start` and maps what comes back by `details.code`:

| Code | Where it comes from |
|---|---|
| `assistant_off` | the assistant is off, or the caller is not its present session |
| `parent_refused` | pre-check: the parent is no folder, lies in a folder the app owns, or is unknown |
| `mode_above_cap` | pre-check: `permissionMode` other than `default` or `plan` |
| `bypass_refused` | pre-check: `bypassPermissions` |
| `unknown_repository` | pre-check: a `repoPath` outside `task_repositories` |
| `not_approved` | no card approval for the request (above) |
| `invalid_source` | `details.code` `invalid_source` |
| `source_unreadable` | `details.code` `gh_failed` |
| `gh_not_signed_in` | `details.code` `gh_not_signed_in` |
| `no_repository` | `details.code` `no_repository` |
| `worktree_failed` | `details.code` `git_failed` |
| `agent_cap` | `details.code` `at_cap` |
| `session_failed` | `details.code` `not_allowed` after the pre-checks passed: the session start failed (`TaskStartService.ts:169`) |
| `swarm_refused` | any error of `swarm_start` |
| `internal` | anything else |

The pre-checks repeat what `TaskStartService.agentContext` checks, so they refuse only what `task_start` refuses too and give those refusals their codes; `task_start` keeps every check of its own. The text of `gh`, git, a repository hook or the session module never reaches the assistant; the app log keeps it for the user.
- A task the assistant starts gets no progress paragraph. For an agent's start `TaskStartService` passes `starterSessionId` (`core/tasks/TaskStartService.ts:154`), and `composePrompt` then tells the task to report its progress to its starter with `message_send` (`progressReportParagraph`, `core/tasks/promptComposer.ts:82-84,134`). Messages to the assistant are refused (section 3.11), so `TaskStartService` leaves `starterSessionId` out when the caller's tool set is `assistant`; the assistant follows its tasks through session facts.
- At the cap of app-started agents, `task_start` posts the alert `tasks:agent_cap` into the chosen parent folder with the assistant's session id, as for any agent; the projection shows it through its line template (section 4).

#### 3.5 Organising the tree (slice 1b)

`assistant_organise` applies a batch of at most 20 operations in order and stops at the first refusal; each applied operation is one audit entry with its undo.

| Operation | Rules |
|---|---|
| `create_folder` `{ parentId, title, index? }` | any parent or the top level, except a folder the app owns and what lies in it (below); `parentId` may be `$<n>`, the folder created by operation n of the batch; title source `assistant` |
| `move` `{ nodeId, parentId, index? }` | refused for the Assistant folder and what lies in it, the setup folder of 0052, a running swarm's folder and what lies in it, a session leaf to the top level (it would lose its grant), a session leaf at the top level (it has no grant, and any place gives it one), a target inside a folder the app owns, and every move that widens a session's reach (below) |
| `rename` `{ nodeId, title }` | any node except the Assistant folder, its leaf and its note; title source `assistant` |

Titles: 1 to 60 characters after trimming; refused when they hold a control, format, line or paragraph separator character or a variation selector (the `HIDDEN` class of `summaryText.ts`).

Folders the app owns: the Assistant folder (its seal), the setup folder (`setup.json`'s `folderId`), every swarm's folder (the swarm store's `folderId`), and every task folder (`task_starts.folder_id`). The module recognises them by these records of their owners, never by title. `create_folder` and the target of a `move` are refused inside them; a task folder itself may move, since "put it under Reviews" moves task folders.

No widening: a move of the subtree S from parent P to parent T is refused when it gives any session more than it has:

- Tree reach: a session leaf L outside S has its scope folder F (the session's `folderId`) at T or above T, while F is not at P or above P; the session would gain S.
- A moved session leaf: when S is a session leaf, T must lie within the leaf's present folder, so its grant narrows or stays.
- Folder grants: a session whose scope folder lies within S gains what the app grants by folder ancestry at T or above that it does not get at P or above. Lease resources are such a grant (a resource with a `folderId` serves every session within that folder, `core/coord/InMemoryLeaseService.ts:839-840`). The builder lists every service that grants by `isWithin` over folder ancestry, and the rule and its test cover each one.

Sessions count whether they run or not, since a started session gets a grant for its folder. The refusal names the reason and says that the user can make the move by hand.

No removal: the assistant has no removing operation. Cleanup goes through the janitor and the user's approval (slice 3).

`assistant_focus { nodeId }` focuses a node, as `ui_focus_node` does for the UI.

#### 3.6 Preferences

- The preferences are the note "Preferences" in the Assistant folder: Markdown, inline in the profile database by default; the user may save it to a file (0044 section 4.7). The starter text is app text with empty headings ("How I like the tree", "Where reviews go", "What to clean up", "How to talk to me").
- The user writes it in the app's editor. In slices 1 to 5 its `agentWrites` is `none`, set by the module, and the assistant has no note tool: it reads, it does not write. In slice 6 the assistant proposes changes through the note's own proposals, `once` only (section 3.13).
- `assistant_preferences` returns the trusted text, which the module keeps in its table `assistant_preferences` (section 6.3) with the note's revision number and the time. The authors of note revisions do not carry this rule: a typing snapshot is taken at most once per `typingRevisionMinutes` (`core/notes/SqliteNoteService.ts:884-889`), an unchanged save writes nothing (`:269`), and `ensureRevision` records the current text as the user's whoever wrote it (`:880-882`). The module writes the row when it creates the note (the starter text) and at no other enable, so an enable with an existing note leaves the row as it is. It also writes it, whether the assistant is on or off, on a user save of the note (`note.changed` with `by: 'user'`) when the row holds the revision before the saved one and the note is at the saved one; the handler reads the note in the event, with no await before the read. Every change by the disk or another author takes a revision number of its own (`setText`, `:857`), so the row stays behind it, and a later save by the user on top of that change does not move the row either. While the note's revision differs from the row's, the answer gives the row's text with `changedOutside: true`, and the note shows a banner: "The assistant reads the text of <time> until you confirm this change", with "Confirm", which calls `assistant_preferences_confirm` with the revision of the text the editor holds (`state.version` of `useNote`, never `note.revision` or a revision from `assistant_state`). The button is disabled while the note loads or saves, has unsaved edits or shows a conflict. The banner shows the difference between the trusted text, which `assistant_state` gives the UI, and the note's text, with hidden characters escaped as `summaryTextOf` does. The module takes the note's text when the note is at that revision. The answer holds at most 16,000 characters, with `truncated: true` beyond. Without a row the text is empty and `changedOutside` is true. "Turn off and remove" deletes the row with the note. In slice 6 an accepted proposal of the assistant moves the row as a user save does.
- When a save or a confirm moves the row, the module queues the notice line "Your preferences changed. Read them with assistant_preferences." (record id `assistant-prefs`, source `assistant`), delivered at the next idle state or prompt.
- Size: above 16,000 characters the editor shows a hint that the assistant reads the first 16,000.
- Under the `local` provider every agent runs as the user and can write the profile database and a preferences file on disk (0022 section 7). The revision rule catches a change on disk through the app's file watcher, which records it as a disk revision. Against an agent that writes revision rows into the database directly it is a tripwire, not a boundary, and the same limit covers every trusted column of that database, `title_source` included. Under `srt` and `container` agents cannot write the profile database; a preferences file that the user saves to disk is as safe as the folder it lies in.
- A keyed MAC over each revision (note id, revision, author, text), with a key in the system keychain, would detect forged rows. This record does not build it: under `local` the same agent can set `title_source` to `user`, write the state file and the other tables, so a MAC over revisions alone closes one door of many, and the remedy for `local` is a provider that confines agents (0022 section 7). Reversible: section 13.

#### 3.7 Readers (slice 2)

A reader answers one typed question about one piece of untrusted material and returns a typed result.

| Question | Material the app fetches | Result fields |
|---|---|---|
| `triage` | a pull request (`GhPullRequestReader`: title, body, file names, state), a Jira issue (question 1 of section 13), or a browser tab's text | `work`: `review`, `fix`, `investigate`, `follow`, `ignore`, `unknown`; `urgency`; `placement`: an id of the candidate folders or null; `newFolderTitle` and `taskTitle`: bounded strings; `launch`: `task` or `none`; `confidence`; `reasonCode` |
| `locate` | candidate nodes (ids and their titles, untrusted) and the user's phrase as the assistant passes it | `nodeIds`: at most 5 ids of the candidates; `confidence` |
| `session_state` | a session's transcript through `transcriptInput` | `state`: `working`, `done`, `blocked`, `needs_user`, `failed`, `unknown`; `next`: `none`, `review`, `merge`, `answer`, `restart`, `close`; `confidence` |
| `page_refs` | a browser tab's text | `refs`: at most 10 pull request or Jira references, each re-parsed by `parseTaskSource` |

Where a reader runs: a print run through `runPrint` on the host, with `readerArgs(model)`: the arguments of `summaryArgs()` in which the values of `--model` and `--max-budget-usd` are replaced (the model from the settings, `haiku` by default, and `0.10`), so each flag appears once, plus `--restricted` and `--disable-slash-commands`. A print-mode probe of `--restricted` (P11) blocks slice 2. No built-in tool, no MCP server, no hook, no session file, no browser; the environment of `summaryEnv`; the purpose "the Claude CLI for assistant readers" in `hostToolsProcess`. No isolation provider wraps it: with no tools, the model has no action for a provider to confine, and the CLI process talks only to the API, as the summary run does (0043 section 4.7). Wrapping the run in `srt` with the API hosts only is a hardening option (P9).

What the app hands it: the prompt file (0600) holds the fixed instructions of the question, the candidate list as a JSON array of `{ id, title }` inside a nonce-marked data block, the material inside a second nonce-marked block, and the answer format. The material is capped at 60,000 characters (a pull request body and its file names first, then the rest). A browser tab is read only when its observation mode lets an agent read it (0026); a tab with observation `off` answers `not_observable`.

What it returns: one JSON object and nothing else, parsed as 0053 section 4.5 does (the envelope through `cliResultOf`, the result text at most 8,192 characters, `JSON.parse` of the whole trimmed text, a strict zod schema per question). Then the app checks: every id is in the candidate list it sent; every reference re-parses; every string passes `readerLine(value, max)` (the one-line cleaner of `core/window`, then `summaryTextOf` with its escapes and the cap: 60 characters for titles); enumerations only from the schema. A result that fails any step is `bad_output` and nothing of it is kept.

How the assistant sees it: `reader_result` returns the enumerations, ids, booleans and the `suggestionId`, and for each bounded string only that it exists (`hasNewFolderTitle: true`). The strings stay in the app. To use one, the assistant calls `assistant_suggestion_apply { suggestionId, use: [...] }`, which creates a proposal (section 3.9) that the user approves.

What the user sees at approval: a card the app renders from the typed fields: "Start a review of acme/api#42 in Reviews", "New folder <title> under Reviews", with each reader string in a quoted block marked "Suggested by a reader from the pull request text" and escaped as `summaryTextOf` escapes. A reader writes no prose: it has no free text field.

Limits: at most 2 runs at a time per profile and 10 queued; 60 s per run; 64 KiB of output; the daily estimate of section 3.2; results kept 30 days.

#### 3.8 The janitor (slice 3)

The janitor is deterministic code in the app. It runs with or without the assistant; the assistant proposes and explains rules.

Rule:

| Field | Values |
|---|---|
| `subject` | `ended-session`, `finished-task`, `merged-worktree`, `empty-task-folder`, `agent-tab` |
| `folderId` | the folder the rule covers, or null for the whole profile |
| `afterDays` | 1 to 365 |
| `approval` | `ask` (built in slice 3); `always` (in the table's CHECK from the start, refused by the code until slice 6) |
| `enabled` | boolean |
| `createdBy` | `user` or `assistant_proposal` |

Subjects:

| Subject | Matches | Action |
|---|---|---|
| `ended-session` | a session leaf whose session exited at least `afterDays` ago | remove the leaf (the transcript stays in the Claude folder; 0051 can import it again) |
| `finished-task` | a task folder of `task_starts` whose session exited at least `afterDays` ago | remove the worktree with `force: false`, then the folder |
| `merged-worktree` | the worktree of a task whose pull request is merged | remove the worktree with `force: false`; delete the branch; keep the folder |
| `empty-task-folder` | a folder that a task start or a swarm made and that has no children for `afterDays` | remove the folder |
| `agent-tab` | a browser tab leaf that an agent opened (`createdBy` a session id) whose session exited at least `afterDays` ago | close the tab and remove its leaf |

Checks that stop a cleanup. A match that fails any check is kept and its card names the check:

| Check | Applies to | Kept when |
|---|---|---|
| Clean worktree | `finished-task`, `merged-worktree` | `git status --porcelain=v1 --untracked-files=all` prints anything, or `git stash list` names the branch |
| Pushed | `finished-task`, `merged-worktree` | for a pull request branch, the local head differs from the pull request's `headRefOid`; for another branch, no remote-tracking branch contains the head (`git branch -r --contains HEAD` over the refs as they are; the janitor runs no fetch) |
| Merged | `merged-worktree`, and branch deletion everywhere | `gh pr view --json state,mergedAt,headRefOid` does not say `MERGED`; the branch is deleted only when merged and its head equals `headRefOid` |
| Quiet | every subject | a session in the subtree runs; an open approval, input or access item links to a session in it; a session in it holds or waits for a lease (0050); a running swarm owns it |
| User content | every subject | the subtree holds a note leaf or a mount (the notes guard of 0044 section 4.4 applies to agents; the janitor keeps such subtrees and never asks) |
| Protected | every subject | the Assistant folder, the setup folder, a project folder (`is_project`), or a subject the user marked "Keep" |

Git in worktrees that agents wrote. The janitor runs git on the host in worktrees and repositories whose configuration, hooks and attributes an agent may have written, so every git call of the janitor goes through `GuardedGit` (`core/review/capture/guardedGit.ts`), the runner of the review capture: `GuardedGit.open` on the git directory that `worktreeGitDir(worktree, commonDir)` validates from the app's own record of the repository, with `--git-dir`, `--work-tree` and `--attr-source` set to the empty tree, the guard settings (`core.fsmonitor=false`, `core.hooksPath=/dev/null`, `core.untrackedCache=false`, `core.attributesFile=/dev/null`, `core.pager=cat` and the rest of `GUARD_CONFIG`), filter and merge drivers blanked, the inherited `GIT_*` environment dropped, no terminal prompt, no shell and a timeout. That covers the checks (`status`, `stash list`, `branch -r --contains`, `rev-parse`) and the actions: the janitor removes a worktree and deletes a branch with `worktree remove` and `branch -d` through `GuardedGit` on the repository's common git directory, and does not use `GitWorkingDirectoryManager.removeWorktree`, which runs git without these settings. `branch -d` refuses a branch whose pull request merged by squash or rebase, since its commits are not in the base; the janitor then keeps the branch, reports it on the card with git's reason, and never passes `-D` or `--force`. It runs no `fetch`, since a fetch runs programs that the configuration names (`credential.helper`, `core.sshCommand`) and `GUARD_CONFIG` does not blank them; the user's global and system configuration apply as they do for the review capture. `gh pr view` runs with `--repo <owner/repo>` from the task start record and a working directory outside the worktree.

The janitor runs every check at match time and again right before it acts; a check that fails at the second run ends the action as `skipped`, with the reason "changed after the card". It sweeps at start, every 30 minutes, and on `session.exited`, `tasks.started` and `swarm.changed`; `gh` reads are cached per pull request for 15 minutes and at most 20 run per sweep. A new or changed rule shows its present matches (`janitor_preview`) before the user saves it.

The card (approval mode `ask`): one inbox item per rule and sweep, kind `approval`, origin `janitor:<subject>`, `textAuthor: 'app'`, the matches in the payload (at most 20 per card; the rest in the next card), rendered by a new `ProposalCardActions` from typed fields: per match the action, the node's title as quoted data, the check results in app words ("worktree clean, branch pushed, pull request merged 3 days ago"). Buttons: "Clean up" (all listed), per-match "Keep" (written to `janitor_kept`, never asked again), "Later" (the existing snooze). Under `always` (slice 6) the janitor acts and posts a low-urgency status item that lists what it did.

#### 3.9 Proposals and the approval card (slice 2, extended in slice 3)

A proposal is something the app performs only after the user approves it: a cleanup of the janitor, a rule the assistant proposes, a reader suggestion the assistant wants applied. It has a kind, a typed payload, an origin, a state (`pending`, `approved`, `rejected`, `performed`, `skipped`, `failed`, `expired`), an inbox item, and a preview that the app renders from the payload. The assistant reads the outcome of its own proposals with `proposal_result`; it cannot decide one (`proposal_decide` is UI only). Proposals expire after 7 days.

The access broker of 0043 is the mechanism for an agent's access to a target the user may lift. Proposals are a different thing: the app's own work, or a change the user decides that grants nothing. They get their own store and one card component, and the broker keeps its meaning.

Approval mode per rule: `ask` or `always`. `proposal_decide` takes `approve`, `reject`, and from slice 6 `approve_always` for cleanup proposals, which sets the rule's mode to `always` as the user's own action.

The app performs a proposal only inside `proposal_decide`, right after the user approves it. A row found in the state `approved` at app start (the app stopped between the decision and the work) turns `failed` with the code `interrupted`, and its card says so; the user can ask again through the assistant or do the work by hand. Nothing is performed at start.

An approved suggestion runs through the same code path that the assistant's own call takes, never as the UI caller, so the user's approval adds no right the assistant lacks:

| Suggestion | Path | Caller and rules | Title source of a reader string |
|---|---|---|---|
| Launch a task (`triage` with `launch: 'task'`) | `assistantLaunch` (`core/assistant/launch.ts`) | the derived caller of section 3.4: the mode cap, no bypass, known repositories, the agent cap, `started_by_session`; the card shows the mode and the repository | `taskTitle` renames the new task folder with source `external` |
| New folder (`newFolderTitle`) | `applyOrganise` with a `create_folder` operation | the rules of section 3.5, folders the app owns included | `external` |
| Placement (`placement`) | `applyOrganise` with a `move` operation | the rules of section 3.5, the no-widening rule included | none; ids only |
| Located nodes (`locate`) | no action; the assistant gets the ids | none | none |

A reader string that becomes a title keeps the source `external`, so `assistant_tree` withholds it as any untrusted title; the user sees it in the tree and in the card. Each performed suggestion writes an audit row with the assistant's session id, and its organise rows carry their undo.

When the assistant is off at the time of the approval, a launch or organise suggestion answers `skipped` with the reason "the assistant is off".

#### 3.10 Events and the digest (slice 4)

The module keeps a bounded buffer (200 entries, 24 hours) of typed facts built from app events:

| Fact | From | Fields |
|---|---|---|
| `session_ended` | `session.exited` | session id, exit code, node id |
| `session_waiting` | an approval or input item open for 10 minutes | session id, item kind |
| `task_started` | `tasks.started` | folder id, source kind, reference, started by |
| `swarm_changed` | `swarm.changed` | swarm id, state |
| `review_ready` | `review.changed` to a state that waits for the user | changeset id, swarm id |
| `janitor_card` | a cleanup proposal posted | proposal id, subject, match count |
| `proposal_decided` | a proposal of the assistant decided | proposal id, state |
| `reader_done` | a reader run ended | run id, state |

No fact holds text other than ids, enumerations, references that re-parse (under the rule of known references, section 3.3) and times. The wake line "Events wait for the assistant. Read them with assistant_events." (record id `assistant-events`, source `assistant`) goes through `NoticeDelivery` when the session is idle, at most once per `wakeMinutes` (15), never in quiet hours (settings, default off), within 24 wakes a day and the daily estimate. The user chooses which facts wake (settings; default `session_waiting`, `review_ready`, `janitor_card`); the others wait for the next read. `assistant_digest { since }` returns typed counts per folder, the sessions by status, the open items by kind and the pending proposals; the assistant writes the prose for the user from these facts.

#### 3.11 Messages: never to the assistant (slice 1a), from the assistant (slice 5)

The assistant is never a message recipient, from slice 1a on:

- The exclusion sits where every address resolves: `addressedRecipients` (`core/coord/messages/scope.ts:53-73`), which the message service's `send` calls for every address (`core/coord/messages/SqliteMessageService.ts:94`, `core/coord/InMemoryMessageService.ts:95`), refuses a recipient that is an assistant session (`MessageFacts.isAssistant`, built in `main/modules/coordFacts.ts` from `assistant_sessions`) for a `session` address, for a swarm address and for a `replyTo`, which otherwise puts the sender of a received message in scope with no relation check (`scope.ts:54-59`). The answer is the one of an address out of scope, and no message row is stored. `messageRelation` (`core/coord/rules.ts:89-100`) returns no relation for that recipient too, whatever else holds: `parent` (a task it started), `swarm_caller` (an agent of a swarm it started), `scope`, `child`; so `message_peers` never lists it. The exclusion holds from slice 1a, before the assistant sends anything. The scope table of 0050 section 5.5 gains the row "any session to the profile's assistant: refused". `deliverGranted` of both message services (`core/coord/messages/SqliteMessageService.ts`, `core/coord/InMemoryMessageService.ts`) passes by address resolution, stores a delivery the user allowed, and refuses an assistant recipient itself. `peerRelation`, which answers `child` from a granted access after `messageRelation` gave none (`core/coord/messages/scope.ts`), gives no answer for the assistant because `startedTaskNeedsAccess` (`core/coord/rules.ts`) is false for it.
- The notice planner (`SessionNoticePlanner`) drops every notice for an assistant session whose source is not `assistant` (`NoticeSource` gains `'assistant'`; `Notice.source` is optional, `core/inbox/delivery/types.ts:23`, and the filter compares `source !== 'assistant'`, so a notice without a source is dropped too), so no ask, access, coordination or message notice types into its terminal and starts a turn. The planner filters where a notice is queued (`enqueue`), so neither the typed line nor the prompt context of `takeContext` holds a dropped notice; its owner gets `onDelivered('failed')`. Only the app's own lines reach it: `assistant-prefs` and `assistant-events`.
- The closed folder and the refusal in `scoped()` (section 3.1) keep `session_send_text`, `session_get` and the other session commands of every other session off the assistant's session.

From slice 5 the assistant sends, one way:

- `message_send` of 0050 joins the tool set `assistant`. The scope table gains a sender row: the profile's assistant may message every session of the profile that has a leaf, except reviewer runs and sessions the user muted as receivers of the assistant. No new command.
- The receiver reads the message with `message_read` in the data block of 0050, with the sender title "Assistant" (title source `app`). `coord.trustedSenders` refuses the assistant: the settings handler rejects its leaf and its session ids with "The assistant cannot be a trusted sender", so its messages never carry the trusted line of 0050 section 14, amendment 1, to the other sessions of the profile.
- Limits of 0050: 30 deliveries per 10 minutes, the unread cap, the coalesced notice. Each send is an audit entry.
- The assistant's messages show in the Messages tab for the user, as every message does. A receiver cannot reply to the assistant; the assistant learns what happened through session facts (section 3.3), the digest (slice 4) and a `session_state` reader.
- Never: `session_send_text` (it types a prompt), `swarm_send` (the swarm caller's steering), `message_read` and `message_peers` (agent text and titles).

#### 3.12 Audit (slice 1b)

Every call of a command of the tool set `assistant`, and every suggestion performed for it, writes one row: time, the assistant's session id, command, a summary that the app builds from the validated input (ids, enumerations, and a title only when its title source is `assistant` or `user`, cleaned to 60 characters by `plainLine`; any other title appears as the node id and a label of its source: "title from a reader" for a reader's `newFolderTitle` or `taskTitle` of a performed suggestion, else "title from an agent", "title from a page" or "title from the app"), the outcome with its failure code, and for `assistant_organise` the undo data. The Activity view lists the rows with filters, and "Undo" on an organise row acts only when the node sits where the assistant put it, with the title the assistant gave it; otherwise the undo answers `skipped`:

- a move: the node goes back to its previous parent and index;
- a rename: the previous title returns with its previous title source, so an undo never turns an agent's title into a trusted one;
- a created folder: the folder is removed when it is empty; a folder with children answers `skipped` ("The folder holds nodes").

Undo is the user's command (`assistant_audit_undo`, UI only); the assistant has none. Rows are kept for the inbox retention (0021, default 90 days).

#### 3.13 `always` approvals and learned corrections (slice 6)

- `always` for cleanup rules: section 3.8 and 3.9. A rule under `always` shows a mark in the rules list; switching back to `ask` is one click.
- Learned corrections: after the user rejects a proposal or undoes an organise entry, the assistant may propose a change of the preferences note. `note_edit` and `note_append` join the tool set `assistant` for that note only (the handler refuses any other note); the note's `agentWrites` becomes `review`, and its access request offers `once` only, so the user sees the diff each time and no standing write right exists.

### 4. Input channels of the assistant

| Channel | Trust | What happens |
|---|---|---|
| The user's typing in the assistant terminal | trusted | as typed |
| The user's own extras in the terminal: `!` shell output, `@file` attachments, pasted text and images | the user's responsibility | they reach the model as is; code cannot enforce decision 4 on this channel. The instructions and the leaf header ask the user to paste nothing they did not write and to have a reader look at it. P1 checks whether `!` and `@` work under `--restricted --tools ''`: if they do not, pasted text is what remains; if they do, the limit stands as written here and the leaf header names `!` and `@` |
| Quick bar text after `>` | trusted | typed by the user; the local rule matches it, so no model writes it; `assistant_ask` refuses line breaks, hidden characters and a leading `!`, `/` or `#` (section 3.1) |
| The app's instructions, the handover and tool descriptions | trusted | app text in the session file `assistant.md` and the registry; the handover comes from the projection (section 3.2) |
| The preferences note | trusted as the user typed or confirmed it | a change by the disk or another author, and every save on top of it, is withheld until the user confirms (section 3.6) |
| The profile's Claude folder: user `settings.json`, `CLAUDE.md`, skills, plugins, auto-memory | closed where `--restricted` closes it; otherwise agent-writable | every agent session may write the profile's Claude folder under `local` and `srt` (`sessionWriteAllowances`, `core/isolation/agentWritable.ts:45-49`). `--restricted` ignores the user settings file (hooks, `env`, plugins, the `agent` setting); `--disable-slash-commands` drops skills and commands. P4 records whether `CLAUDE.md` of the Claude folder and auto-memory load; if they do, slice 1a waits for the user to choose between a separate Claude configuration folder for the assistant (a second login) and a stated limit |
| The assistant's own transcript | closed | never read back: every start is fresh (section 3.2) |
| Its working directory (`~/.agide-assistant/<profileId>`) and the directories above it | closed where the provider confines agents; a stated limit under `local` | the directory is no agent root and no default session directory; the module refuses to start when it holds a file the CLI does not write there, lies within the profile's agent-writable directories, or, when P4 shows that parent files load, has a `CLAUDE.md` or `CLAUDE.local.md` above it (section 3.2); under `local` an agent can write there between the check and the spawn |
| Tree titles by the user, the app or the assistant | trusted | shown |
| Tree titles by agents, pages, pull requests, transcripts, file names, reader strings, or of unknown source | untrusted | withheld; the app's descriptor and the node id instead; a `locate` reader for "the one called …" |
| Session facts (status, mode, times, ids, counts) | trusted | app values |
| Session labels (0051) added by the user | trusted after normalisation | references that re-parse, under the rule of known references (section 3.3); relations are enumerations |
| Session labels from transcript scans (`addedBy: 'scan'`), transcript `pr-link` records (`pr_link`) and agents (`addedBy: 'agent'`) | untrusted (`external`) | withheld: an agent chose what they name |
| Task start records | trusted for pull request and Jira references under the rule of known references; untrusted for a prompt | the prompt text is withheld; the source kind is shown; an unknown reference reaches the assistant as `refHash` (section 3.3) |
| Rows of its own folder: todo tasks, reminders | trusted: only the user and the assistant can place a row there | the folder is closed to other sessions and to moves of nodes (section 3.1); reminders never change folder; `task_list` returns only tasks whose owner is the user or the assistant's session, so a task the user moves in from elsewhere is not listed, nor a task made from a note line (`from_note`, section 6.2) (slice 1b) |
| Browser tab URLs and titles | untrusted | the service id and a recognised reference only, under the rule of known references; the browser contributor contributes nothing to the assistant's session, so no tab digest reaches it (section 6.5) |
| Inbox item text by the app | trusted only as rebuilt | the projection never forwards a stored `message`: for origins with a line template (`setup`, `usage`, `tasks:agent_cap`, `coord:wait`, `coord:floor`, `janitor:*`, `assistant:*`) it builds a line from the origin and the payload ids ("A session waits for resource res_…"); `coord:wait` and `coord:floor` store a resource title, which may come from an agent's approved proposal, and the rebuilt line holds the resource id only |
| Inbox item text by agents and hooks, and app items without a template | untrusted | facts only: kind, urgency, origin mapped onto the known origins (else `other`, section 3.3), folder, session, time |
| Session output, transcripts, summaries of sessions | untrusted | never; readers only |
| Notes other than the preferences, mounts, files | untrusted | never |
| Messages and notices from other sessions | closed | `addressedRecipients` refuses every address of the assistant, replies included, `messageRelation` gives it no relation, and the notice planner drops notices of other sources for its session (section 3.11) |
| Calls of other sessions on its folder, leaf or session | closed | the folder is closed and lies outside every other session's scope, so every `isWithin` check over a caller's folder refuses it; the guard in `requireInScope` and the refusal in `scoped()` and the link check of `inbox_ask` stand behind (section 3.1) |
| Events and notice lines of the assistant module | trusted | typed facts; lines made from app ids |
| Reader results | validated | enumerations, candidate ids, references, booleans; bounded strings stay in the app |
| Results of its own commands | trusted | built from the projection; failures as fixed codes with app text (section 3.4); a test checks that no untrusted marker reaches them (section 9) |
| Approval outcomes | trusted | states and ids |
| The CLI's channel between sessions | closed | `crossSessionInbound: "refuse"` and the deny rules `ListAgents` and `SendMessage`, set by the assistant's contribution (section 6.5), since `launchSettings` closes the channel only while `coord.cliCrossSession` is off |
| claude.ai connectors | closed | `--strict-mcp-config` and deny rules (P2) |
| Web fetch, search, file reads, shell | closed | no built-in tool (`--restricted`, `--tools ''`, deny rules; P1, P4) |

### 5. Commands for the assistant

The tool set `assistant` lists only commands that name it. Everything else is never, whatever its `mcp` flag.

| Family | Commands | For the assistant | Reason |
|---|---|---|---|
| Assistant reads (slice 1a) | `assistant_context`, `assistant_tree`, `assistant_inbox`, `assistant_preferences` | allowed | the trusted projection |
| Launch (slice 1b) | `assistant_launch` | allowed with approval on the app's card (class `assistant.launch`, section 3.4) | starts work; `task_start` and `swarm_start` rules apply through the derived caller |
| Organise (slice 1b) | `assistant_organise`, `assistant_focus` | allowed under section 3.5 | reversible through the audit |
| Its own folder (slice 1b) | `reminder_create`, `reminder_list`, `reminder_update`, `reminder_set_enabled`, `task_create`, `task_list`, `task_update`, `inbox_post` | allowed, scoped to the Assistant folder: for the assistant's calls the commands refuse when `caller.folderId` is not the registry's Assistant folder, and `task_list` returns only tasks whose owner is the assistant's session or the user | mundane work ("remind me at 9"); the closed folder keeps every other session out of it (section 3.1) |
| Readers (slice 2) | `reader_start`, `reader_result` | allowed within the budget | the quarantined reading |
| Proposals (slices 2 and 3) | `assistant_suggestion_apply`, `janitor_rule_propose`, `janitor_rules`, `proposal_result` | allowed; each proposal waits for the user | the user decides |
| Events (slice 4) | `assistant_events`, `assistant_digest` | allowed | typed facts |
| Messages (slice 5) | `message_send` | allowed under the assistant's sender row; one way, since `addressedRecipients` refuses every message to the assistant from slice 1a | data at the receiver; never a trusted sender |
| Preferences (slice 6) | `note_edit`, `note_append` on the preferences note only | allowed with approval: the note's request, once only | the user sees the diff |
| Agent tree tools | `ui_list_tree`, `ui_create_folder`, `ui_create_leaf`, `ui_move_node`, `ui_rename_node`, `ui_focus_node`, `ui_open_to_side`, `ui_list_surface_types`, `ui_capture_window`, `ui_get_context`, `ui_set_observation` | never | raw titles and screenshots of untrusted content; the assistant's own commands replace them with the tree scope and its rules |
| Removal | `ui_remove_node`, `task_delete`, `reminder_delete`, `resource_delete`, `inbox_view_delete`, every other remove or delete | never | cleanup is the janitor's, with approval |
| Sessions | `task_start` (only through `assistant_launch`), `task_move`, `task_preview`, `task_repositories`, `task_trust_state`, `session_create`, `session_close`, `session_resume`, `session_send_text`, `session_write`, `session_read_output`, `session_get`, `session_list`, `session_set_mode`, `session_resize`, `session_label_add`, `session_label_remove`, `session_label_set`, `session_labels_get`, `session_labels_open`, `session_refs_find`, `session_summarize`, `session_summary_get`, `usage_pause`, `usage_stop`, `usage_state`, `usage_alert_action` | never | output and titles are untrusted; starting, stopping and modes are the user's or go through `assistant_launch`. For every session with a row in `assistant_sessions`, the user's `session_resume` starts fresh or refuses and `session_set_mode` refuses (section 3.2) |
| Swarms after start | `swarm_send`, `swarm_results`, `swarm_status`, `swarm_list`, `swarm_interrupt`, `swarm_stop`, `swarm_merge`, `swarm_approval_answer`, `swarm_start` | never (`swarm_start` only through `assistant_launch`) | results are agent text; steering and merging are the user's |
| Answers and decisions | `inbox_answer`, `inbox_resolve`, `inbox_ask`, `inbox_ask_result`, `inbox_list`, `inbox_*` views and marks, `hook_approval_answer`, `access_decide`, `access_grant_revoke`, `access_grants_list`, `access_request_get`, `access_request_result`, `browser_answer_approval`, `proposal_decide`, `review_accept`, `review_reject`, `review_send_back`, `note_decide_proposal` | never | the assistant never approves or answers for the user; `inbox_list` returns agent text |
| Reviews | every `review_*` | never | agent work and the user's decisions |
| Notes and mounts | every `note_*` and `mount_*` (except slice 6 above) | never | agent-written content; the user's switches |
| Browser and surfaces | every `browser_*`, `surfaces_list`, `surfaces_observe`, `surface_highlight` | never | page content is untrusted |
| Coordination | every `resource_*` and `coord_*`, `message_peers`, `message_read`, `message_list`, `message_mute_sender` | never | titles, reasons and messages are agent text; resources are the user's |
| Settings, profile, isolation, credentials | `permissions_options`, `permissions_set`, `isolation_set_provider`, `isolation_status`, `profile_create`, `profile_open`, `profile_list`, `profile_set_git`, every `setup_*`, `hooks_settings`, `hooks_settings_set`, `agents_settings_set`, `coord_settings_set`, every `quickbar_*`, `editor_settings`, every `theme_*`, every `layout_*`, every `import_*`, every `file_*`, `blocks_list`, every `agents_*` | never | the user's settings and screen; no action across profiles (0017) |
| Its own administration | `assistant_state`, `assistant_preferences_confirm`, `assistant_enable`, `assistant_disable`, `assistant_settings_get`, `assistant_settings_set`, `assistant_restart_fresh`, `assistant_ask`, `assistant_audit_list`, `assistant_audit_undo`, `ui_confirm_titles`, `proposal_list`, `janitor_rule_define`, `janitor_rule_update`, `janitor_rule_delete`, `janitor_rule_set_enabled`, `janitor_preview`, `janitor_sweep`, `reader_runs` | never | the user's controls |
| Report tools | `report_outcome`, `report_review` | never | other tool sets |

A test fails when the tool set `assistant` holds an id outside the allowed rows of this table for the slices built, and when an id of those rows is missing (section 9).

### 6. Contracts

Paths are relative to `app/src`. Builders keep these names and say where they deviate.

#### 6.1 Module layout

```
core/assistant
  types.ts             AssistantState, AssistantSettings, AssistantNode, AssistantSessionFacts, AssistantInboxSummary,
                       AssistantPreferences, OrganiseOp, OrganiseResult, AuditEntry, AuditUndo, LaunchFailureCode,
                       AssistantEvent, the limits; re-exports TitleSource from core/tree/types.ts
  schemas.ts           the inputs of section 6.4, assistantStateFileSchema, assistantTitle
  caller.ts            requireAssistant, derivedCaller
  registry.ts          AssistantRegistry (isAssistantSession from assistant_sessions, current, folderId)
  projection.ts        nodeView, descriptorOf, inboxSummary, APP_LINE_TEMPLATES
  organise.ts          (slice 1b) applyOrganise, widensReach, appOwnedFolder, the refusal texts
  launch.ts            (slice 1b) assistantLaunch over the registry, the pre-checks, launchReason, launchFailureOf, LAUNCH_FAILURE_TEXT
  preferences.ts       the trusted text (followSave, confirm), PREFERENCES_MAX_CHARS, the starter text
  handover.ts          buildHandover: the instructions and the typed handover of section 3.2, from the projection
  launchContribution.ts the arguments, allow and deny rules and settings of section 6.5
  workingDirectory.ts  assistantWorkingDirectory and the checks of section 3.2 before each start
  instructions.ts      the instructions text and its version (the build loads no Markdown file)
  stateStore.ts        FileAssistantStateStore (profiles/<id>/assistant.json), MemoryAssistantStateStore
  auditStore.ts        assistantMigrations, the assistant_sessions and assistant_preferences rows (slice 1a), SqliteAuditStore (slice 1b)
  commands.ts          ASSISTANT_COMMANDS, registerAssistantCommands
  events.ts            facts of section 3.10 (slice 4)
  index.ts
core/readers           (slice 2) types.ts, schemas.ts, questions.ts, prompt.ts, validate.ts, readerLine.ts, ReaderService.ts,
                       material.ts, readerMigrations.ts, commands.ts
core/proposals         (slice 2) types.ts, schemas.ts, preview.ts, ProposalStore.ts, proposalMigrations.ts, commands.ts
core/janitor           (slice 3) types.ts, schemas.ts, subjects.ts, checks.ts, Janitor.ts, janitorMigrations.ts, commands.ts
core/window/plainLine.ts  plainLine, capLine (slice 1a; exported from the private helpers of windowTitle.ts, which uses them)
main/modules/assistant.ts, main/modules/assistantModuleGraph.test.ts
main/modules/readers.ts, main/modules/proposals.ts, main/modules/janitor.ts   (their slices)
renderer/panes/assistant/   AssistantActivityPane.tsx (block agide/assistant), AssistantLeafHeader.tsx
renderer/panes/settings/AssistantSection.tsx, renderer/panes/settings/JanitorSection.tsx (slice 3)
renderer/panes/inbox/ProposalCardActions.tsx (slice 2)
```

#### 6.2 Types

```ts
// core/tree/types.ts
export type TitleSource = 'user' | 'app' | 'assistant' | 'agent' | 'external' | 'unknown';
export const TRUSTED_TITLE_SOURCES: readonly TitleSource[] = ['user', 'app', 'assistant'];

// core/assistant/types.ts
export type { TitleSource } from '../tree/types';
export const ASSISTANT_TITLE_MAX = 60;
export const ORGANISE_OPS_MAX = 20;
export const PREFERENCES_MAX_CHARS = 16_000;

export type AssistantModel = 'haiku' | 'sonnet' | 'opus';

export interface AssistantSettings {
  readonly model: AssistantModel;                 // 'sonnet'
  readonly dailyUsd: number;                      // 3.00, an estimate
  readonly readers: { readonly model: AssistantModel; readonly dailyUsd: number };   // 'haiku', 1.00
  readonly wake: { readonly facts: readonly AssistantFactKind[]; readonly minutes: number; readonly perDay: number;
                   readonly quiet?: { readonly from: string; readonly to: string } };  // slice 4
}

export interface AssistantState {
  readonly enabled: boolean;
  readonly folderId?: NodeId;
  readonly leafId?: NodeId;
  readonly sessionId?: SessionId;
  readonly preferencesNoteId?: string;
  readonly settings: AssistantSettings;
}

export interface AssistantSessionFacts {
  readonly sessionId: SessionId;
  readonly status: SessionStatus;
  readonly statusSince?: string;
  readonly permissionMode: PermissionMode;
  readonly launchPath: LaunchPath;
  readonly createdAt: string;
  readonly startedByAssistant: boolean;
  readonly openItems: { readonly approval: number; readonly input: number };
}

export interface AssistantNode {
  readonly id: NodeId;
  readonly parentId: NodeId | null;
  readonly kind: 'folder' | 'leaf';
  readonly order: number;
  readonly surfaceType?: string;
  readonly title: string | null;                  // null unless the source is trusted
  readonly titleSource: TitleSource;
  readonly descriptor: string;                    // app text from facts
  readonly isProject?: boolean;
  readonly session?: AssistantSessionFacts;
  readonly task?: { readonly sourceKind: 'pull-request' | 'jira' | 'prompt'; readonly ref?: KnownRef;
                    readonly startedBy: 'user' | 'agent' | 'assistant'; readonly hasWorktree: boolean; readonly createdAt: string };
  readonly labels?: readonly { readonly ref: KnownRef; readonly relation: 'created' | 'mentioned' | 'review' }[];
  readonly tab?: { readonly service: string; readonly ref?: KnownRef };
}

/** One of KNOWN_ORIGINS (section 3.3); a stored origin outside the list reaches the assistant as 'other'. */
export type KnownOrigin = (typeof KNOWN_ORIGINS)[number] | `janitor:${JanitorSubject}`;

/** A reference under the rule of known references (section 3.3): the reference itself when a task_starts row with
 *  started_by 'user' names its owner/repo or Jira project, else its hash id. */
export type KnownRef = { readonly ref: string } | { readonly refHash: `ref_${string}` };

export interface AssistantInboxSummary {
  readonly open: readonly { readonly kind: ItemKind; readonly urgency: Urgency; readonly count: number }[];
  readonly appItems: readonly { readonly itemId: string; readonly kind: ItemKind; readonly origin: KnownOrigin; readonly folderId: NodeId | null;
                                readonly sessionId?: SessionId; readonly line: string; readonly createdAt: string }[];   // line: APP_LINE_TEMPLATES over origin and payload ids
  readonly otherItems: readonly { readonly itemId: string; readonly kind: ItemKind; readonly origin: KnownOrigin | 'other'; readonly folderId: NodeId | null;
                                  readonly sessionId?: SessionId; readonly createdAt: string }[];
}

export interface AssistantPreferences {
  readonly revision: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly changedOutside: boolean;
}

export type OrganiseOp =
  | { readonly op: 'create_folder'; readonly parentId: NodeId | `$${number}` | null; readonly title: string; readonly index?: number }
  | { readonly op: 'move'; readonly nodeId: NodeId | `$${number}`; readonly parentId: NodeId | `$${number}` | null; readonly index?: number }
  | { readonly op: 'rename'; readonly nodeId: NodeId | `$${number}`; readonly title: string };

export type OrganiseResult =
  | { readonly status: 'done'; readonly results: readonly { readonly op: number; readonly nodeId: NodeId; readonly auditId: string }[] }
  | { readonly status: 'stopped'; readonly results: readonly { readonly op: number; readonly nodeId: NodeId; readonly auditId: string }[];
      readonly at: number; readonly code: 'not_found' | 'protected' | 'widens_reach' | 'leaves_scope' | 'invalid_title' | 'cycle'; readonly message: string };

export type AuditUndo =
  | { readonly op: 'move'; readonly nodeId: NodeId; readonly parentId: NodeId | null; readonly index: number }
  | { readonly op: 'rename'; readonly nodeId: NodeId; readonly title: string; readonly titleSource: TitleSource }
  | { readonly op: 'create_folder'; readonly nodeId: NodeId };

export interface AuditEntry {
  readonly auditId: string;                       // 'aud_' + UUID
  readonly at: string;
  readonly sessionId: SessionId;                  // the assistant session that called
  readonly command: string;
  readonly summary: string;                       // app text, at most 500 characters
  readonly outcome: 'ok' | 'refused' | 'failed' | 'pending';
  readonly code?: string;                         // a refusal or failure code
  readonly undo?: AuditUndo;
  readonly undoneAt?: string;
}

export type LaunchFailureCode =                   // the mapping table of section 3.4
  | 'assistant_off' | 'parent_refused' | 'mode_above_cap' | 'bypass_refused' | 'unknown_repository' | 'not_approved'
  | 'invalid_source' | 'source_unreadable' | 'gh_not_signed_in' | 'no_repository' | 'worktree_failed' | 'agent_cap'
  | 'session_failed' | 'swarm_refused' | 'internal';

export type LaunchResult =
  | { readonly status: 'started'; readonly folderId: NodeId; readonly sessionId?: SessionId; readonly leafId?: NodeId; readonly swarmId?: string; readonly auditId: string }
  | { readonly status: 'failed'; readonly code: LaunchFailureCode; readonly message: string; readonly auditId: string };   // message: LAUNCH_FAILURE_TEXT[code]

export type AssistantEvent =
  | { readonly type: 'assistant.changed'; readonly enabled: boolean; readonly status: 'off' | 'starting' | 'ready' | 'signed_out' | 'over_budget' | 'blocked';
      readonly blocked?: { readonly reason: 'hook_transport' | 'directory_files' | 'directory_writable' | 'parent_claude_md' | 'no_grant' | 'launch_failed'; readonly path?: string } }
  | { readonly type: 'assistant.audit_added'; readonly auditId: string };
```

```ts
// core/assistant/caller.ts
export type AssistantCaller = Caller & { readonly kind: 'mcp'; readonly toolSet: 'assistant' };
/** Throws `refused` unless the caller is the profile's assistant: an MCP caller with the tool set `assistant` and its session id. */
export function requireAssistant(caller: Caller, registry: AssistantRegistry): AssistantCaller;
/** The caller `assistant_launch` gives `task_start` and `swarm_start`: the assistant, scoped to the chosen folder. */
export function derivedCaller(caller: AssistantCaller, folderId: NodeId): AssistantCaller;
```

Changes to existing contracts:

```ts
// core/commands/types.ts
export type Caller =
  | { readonly kind: 'ui' }
  | { readonly kind: 'mcp'; readonly sessionId: string; readonly folderId: NodeId; readonly toolSet?: ToolSet };
export type ToolSet = 'default' | 'worker' | 'reviewer' | 'assistant';

// core/tree/types.ts: CreateFolderInput, CreateLeafInput and rename take titleSource; TreeNode carries it and sealedBy
export interface CreateFolderInput { title: string; titleSource: TitleSource; parentId?: NodeId | null; index?: number }
rename(id: NodeId, title: string, titleSource: TitleSource): TreeNode;
// TreeService.seal(folderId, owner: 'assistant'): SealedTree. The folder must lie at the top level; seal writes sealed_by.
// SealedTree: createLeaf, createFolder, move and remove inside the sealed subtree, and unseal (for "Turn off and remove").
// Every other create, move or remove of TreeService throws TreeSealedError (extends TreeError, code 'sealed', so the note
// and mount services that catch TreeError map it) when it touches the subtree (section 3.1);
// a move of the sealed folder among the top-level nodes passes. The tree commands and `toCommandError` of the session
// commands (main/modules/session.ts:252-255) map the error to `refused` with its text; the note and mount services answer
// `invalid_input` with it.

// core/commands/scope.ts: the second layer behind the closed folder
export interface ScopeGuard { outOfScope(tree: TreeService, caller: Extract<Caller, { kind: 'mcp' }>, nodeId: NodeId): boolean }
export function addScopeGuard(guard: ScopeGuard): () => void;   // requireInScope consults every guard after its folder check

// core/mcp/grants.ts
export interface GrantStoreOptions {
  readonly requiredToolSet?: (sessionId: SessionId) => ToolSet | undefined;
  readonly folderRefused?: (sessionId: SessionId, folderId: NodeId) => boolean;
}
// issue takes requiredToolSet(sessionId), when it names a set, as the grant's tool set; an explicit toolSet argument or a
// declareToolSet call with another set for that session throws. issue and rescope throw when folderRefused answers true:
// folderRefused answers true for a folder in a sealed subtree and a session without a row in assistant_sessions.
// The mcp module builds both rules from the registry and the tree it gets as dependencies.

// core/hooks/approvals/HeldApprovalBroker.ts
takeCardApproval(sessionId: SessionId, toolName: string, input: unknown): boolean;   // true once for a request the user allowed on its card

// core/inbox/HookItemMapper.ts: its deps gain the app line of a permission request
readonly appLine?: (sessionId: SessionId, toolName: string, input: unknown) => string | undefined;
// a defined answer becomes the card's line with textAuthor 'app' (the quoted blocks of section 3.4 below it, the raw input
// in Details marked as agent text); the assistant module registers launchReason

// core/inbox/delivery/types.ts
export type NoticeSource = 'ask' | 'access' | 'coord' | 'assistant';
// SessionNoticePlanner takes accepts(sessionId, source): it drops a notice for an assistant session unless its source is 'assistant'.
// createNoticeDelivery (main/modules/ask.ts:19) takes the registry and builds accepts from it.

// core/coord/types.ts, rules.ts and messages/scope.ts
// MessageFacts gains isAssistant(sessionId); addressedRecipients refuses such a recipient for every address, replyTo included,
// and messageRelation returns undefined for it

// core/inbox/types.ts: Task gains fromNote, set for a task made from a note line (note_make_task), whoever wrote the line;
// the owner stays { kind: 'user' } for it
readonly fromNote?: true;

// core/isolation/types.ts
export type SessionFileName = 'mcp.json' | 'settings.json' | 'gate.json' | 'digest.json' | 'assistant.md';
// SESSION_FILE_NAMES (types.ts:80) lists 'assistant.md' too: SessionFiles.write refuses a name outside the list, and the
// compiler does not report a list that lacks a member of the type.

// main/modules.ts creates the AssistantRegistry right after the tree (it needs the database and the tree, and runs
// assistantMigrations) and passes it to the modules mcp, session, ask, browser, coord and imports, which are built before
// the assistant module. The one seam the assistant module fills later:
// main/modules/session.ts, SessionModuleHandle.setAssistantResume(resume)
export type AssistantResume = (sessionId: SessionId) => Promise<{ sessionId: SessionId; leafId: NodeId; status: SessionStatus }>;
//   fresh start when on; throws `refused` when off. Unset, session_resume refuses a session with a row.
// session_resume answers { status, sessionId?, leafId? }, and renderer/panes/TerminalPane.tsx shows its refusal and focuses
// the new leaf.
// core/isolation/agentWritable.ts: add(directories, adder?), addForLaunch(directories, adder?),
// writableByOthers(path, isAssistantSession): string[]; AgentWritableMemory records and reads adders
// scoped() and the link check of inbox_ask refuse an MCP caller whose target is an assistant session or leaf;
// session_resume hands every assistant session to resume(); the assistant module passes its id to SessionService.create
// (SessionCreateInput.id, core/session/types.ts:67, as swarm agents do) and makes the leaf through its SealedTree;
// createSessionWithLeaf checks the seal of the target folder before the spawn;
// session_set_mode (registered in core/hooks/hookCommands.ts:47, its handler in core/hooks/approvals/hookCommandHandlers.ts:28,
// built in this module at :454) refuses every assistant session; SessionWithLeafInput and session_create take titleSource
```

The closed folder is the first layer (section 3.1). Behind it, the guard of the assistant module answers `outOfScope` for every MCP caller whose tool set is not `assistant` when the node is the Assistant folder, lies in it, or is an assistant leaf; every command that calls `requireInScope` (tree, task, reminder, inbox, note, browser, layout, session and task start commands) inherits it. The assistant's own calls pass it and then meet the folder rule. Every guard holds whenever the folder carries the seal or a row of `assistant_sessions` names it, whether the assistant is on or off.

`HttpAppMcpServer` builds the MCP caller from one `authenticate()` result, `folderId` and `toolSet` together, and the same result gives `callTool` its tool set; where the server checks the token again at each call, both come from that check. The doc comment of the caller in `core/mcp/types.ts` names the field. `titleSource` is required in the tree API, so the compiler finds every writer; each writer passes its source:

| Writer | Source |
|---|---|
| `ui_create_folder`, `ui_create_leaf`, `ui_rename_node` (`core/commands/treeCommands.ts`) | `user` for the UI caller, the quick bar's commands included (its model reads only the user's text, 0053); `agent` for an MCP caller; the F2 rename of the tree (`renderer/panes/TreePane.tsx`) is the user's |
| `assistant_organise`; the assistant's own folder, leaf and note | `assistant`; `app` |
| An approved reader suggestion (`newFolderTitle`, `taskTitle`, section 3.9) | `external` |
| Undo of a rename (`assistant_audit_undo`) | the source recorded in the undo data |
| Task start folders (`core/tasks/TaskStartService.ts:114`) | `external` for a pull request title; for a Jira key `user` by a UI start, `agent` by an agent's and `external` by the assistant's, since the key is whatever the caller typed (`core/tasks/parseSource.ts:7,23`) and may name a project the user never started; for a prompt `user`, `agent` or `assistant` by the caller |
| Session leaves (`createSessionWithLeaf`, `main/modules/session.ts:286`) | the `titleSource` of `SessionWithLeafInput`: `session_create` takes it as an optional input, `user` when a title comes without it and `app` for the default title; `TaskStartService` passes the source of the task's folder (it invokes `session_create` with the UI caller and the pull request title); `SetupService` passes `app` for its login session (`core/setup/SetupService.ts:386`); the import worker passes `external` for an adopted transcript's title (`core/import/worker/ImportWorker.ts:135`); `createSessionWithLeaf` hands the source to `createLeaf` on the create and the adopt path |
| Swarm folders (`core/swarm/manager/TreeFolders.ts`) and agent leaves (`main/modules/swarm.ts:129`) | `SwarmFolders.create` takes the source, which `PersistentSwarmManager` and `InMemorySwarmManager` derive from the starting caller: `user` for a start from the dialog, `agent` for `swarm_start` by an agent, `assistant` by the assistant; an agent leaf, of a resumed agent too, takes the source of its swarm's start (`callerSessionId`) |
| Browser tab leaves (`main/modules/browser.ts`), page title renames (`:329`) included | `external` |
| Notes (`core/notes/SqliteNoteService.ts:791`, `InMemoryNoteService.ts:521`) | `CreateNoteInput` gains the optional `titleSource`; without it `user` or `agent` by the caller, and `external` when the title comes from the first heading of the body (`insert` without a title), whoever creates the note. `note_capture_item` (`core/notes/createNoteHandlers.ts:282-290`) passes `external`, since the title is the item's message and the caller is the UI; the assistant module passes `app` for its preferences note |
| A restored note (`restore`, `core/notes/SqliteNoteService.ts:434` and `InMemoryNoteService.ts:352`, which pass the user as author) | `unknown`: the recovery copy records no source of its title |
| A note renamed from its heading (`SqliteNoteService.ts:867`, and `InMemoryNoteService.ts:706`) | `external`, whoever saves: the author of a save is not the author of the heading it exposes (a user who deletes the first heading leaves an agent's second one as the title). A title becomes `user` by the user's rename in the tree or by `ui_confirm_titles` |
| Mounts (`core/mounts/SqliteMountService.ts:180`) | `mount_create` is UI only and takes no title (`core/mounts/commands.ts:28-35`): `external` for the title from the file name, in both mount services; a caller that passes a title passes its source |
| Setup folder and leaves (`core/setup/SetupService.ts`) | `app` |
| Import folders (`main/modules/imports.ts:131`) | `external` |
| Rows of the migration | `unknown` |

The builder re-runs the search for writers (`createFolder(`, `createLeaf(`, `.rename(`, `notes.create(`, `mounts.create(`, `createSessionWithLeaf(` and the invokes of `session_create`, `ui_create_folder`, `ui_create_leaf`, `ui_rename_node`, `note_create`, `mount_create` outside tests) and adds any writer this table misses; the required `titleSource` makes the compiler point at each one.

`ui_confirm_titles { titles: { nodeId, title }[] }` (UI only) sets `user` on nodes the user ticks in the list "Titles the assistant may read" (question 2 of section 13). Each pair carries the title the dialog showed, and the command skips a node whose stored title differs at the time of the call, so a rename by an agent between the dialog and the confirm stays untrusted; the answer counts the confirmed and the skipped nodes, and the dialog shows the skipped ones again.

#### 6.3 Tables and migrations

```sql
-- module tree, migration 3
ALTER TABLE tree_nodes ADD COLUMN title_source TEXT NOT NULL DEFAULT 'unknown'
  CHECK (title_source IN ('user', 'app', 'assistant', 'agent', 'external', 'unknown'));
ALTER TABLE tree_nodes ADD COLUMN sealed_by TEXT CHECK (sealed_by IS NULL OR sealed_by = 'assistant');

-- module assistant, migration 1 (slice 1a; the audit code that writes assistant_audit comes with slice 1b)
CREATE TABLE assistant_audit (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  session_id TEXT NOT NULL,
  command TEXT NOT NULL CHECK (length(command) BETWEEN 1 AND 64),
  summary TEXT NOT NULL CHECK (length(summary) <= 500),
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed', 'pending')),
  code TEXT CHECK (code IS NULL OR length(code) <= 40),
  undo TEXT CHECK (undo IS NULL OR json_valid(undo)),
  undone_at TEXT
);
CREATE INDEX assistant_audit_by_time ON assistant_audit (at);
CREATE TABLE assistant_sessions (            -- every session the module started; the durable answer of isAssistantSession
  session_id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,                   -- the Assistant folder at the start; sealed again at every app start
  leaf_id TEXT,                              -- set once the leaf exists; the row comes first (section 3.2)
  started_at TEXT NOT NULL,
  retired_at TEXT
);
CREATE TABLE assistant_preferences (         -- the trusted text of the preferences note (section 3.6)
  note_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  body TEXT NOT NULL CHECK (length(body) <= 1000000),
  trusted_at TEXT NOT NULL
);

-- module agent_writable (core/isolation/agentWritableStore.ts), slice 1a: no numbered migration. The constructor runs this
-- at every start, next to CREATE_TABLE and before any add, since numbered migrations above version 1 run only through
-- finishStoredAdd while the add of the stored sessions is due (agentWritableStore.ts:63,77-79; main/modules/session.ts:176-181)
CREATE TABLE IF NOT EXISTS agent_writable_adders (   -- who may write a directory: a session id, or 'profile'
  path TEXT NOT NULL,
  adder TEXT NOT NULL,
  PRIMARY KEY (path, adder)
);

-- module tasks (taskMigrations in core/inbox/inboxMigrations.ts), its next migration (slice 1b); no rebuild of the table:
-- schedules.task_id cascades on delete (inboxMigrations.ts:131), foreign keys are on (core/store/Store.ts:17) and the
-- pragma cannot change inside the migration's transaction, so a DROP TABLE would delete the linked schedules
ALTER TABLE tasks ADD COLUMN from_note INTEGER NOT NULL DEFAULT 0 CHECK (from_note IN (0, 1));

-- module proposals, migration 1 (slice 2)
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('cleanup', 'rule', 'suggestion', 'preferences')),
  origin TEXT NOT NULL CHECK (origin IN ('janitor', 'assistant')),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'performed', 'skipped', 'failed', 'expired')),
  item_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  performed_at TEXT,
  result TEXT CHECK (result IS NULL OR json_valid(result))
);

-- module readers, migration 1 (slice 2)
CREATE TABLE reader_runs (
  id TEXT PRIMARY KEY,
  question TEXT NOT NULL CHECK (question IN ('triage', 'locate', 'session_state', 'page_refs')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('pull-request', 'jira', 'tab', 'session', 'nodes')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) <= 200),
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  error_code TEXT,
  cost_usd REAL,
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at TEXT NOT NULL,
  ended_at TEXT
);

-- module janitor, migration 1 (slice 3)
CREATE TABLE janitor_rules (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK (subject IN ('ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab')),
  folder_id TEXT REFERENCES tree_nodes(id) ON DELETE CASCADE,
  after_days INTEGER NOT NULL CHECK (after_days BETWEEN 1 AND 365),
  approval TEXT NOT NULL DEFAULT 'ask' CHECK (approval IN ('ask', 'always')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'assistant_proposal')),
  created_at TEXT NOT NULL,
  rank INTEGER NOT NULL UNIQUE
);
CREATE TABLE janitor_kept (
  subject_key TEXT PRIMARY KEY,
  rule_id TEXT REFERENCES janitor_rules(id) ON DELETE CASCADE,
  kept_at TEXT NOT NULL
);
```

The CHECKs hold the values of later slices from the start (`always`, `preferences`), since SQLite cannot change a CHECK in place (0050 section 6, 0051 section 8); the code refuses those values until their slice.

The reset command of `AgentWritableStore` drops both tables of the agent-writable directories. Its forget command deletes, for each path it is given, the directory row and the adder rows of exactly that path, and no row below it: the adder rows of the assistant's own directory stay when the user forgets a directory above it, so its directory row never loses its adder. The assistant's state gives the command every path that `writableByOthers` answers, the paths of adder rows without a directory row among them.

The state file `profiles/<id>/assistant.json` (`ProfilePaths.assistant`), mode 0600, atomic writes, `{ "schema": 1, "enabled": …, "folderId": …, "leafId": …, "sessionId": …, "preferencesNoteId": …, "settings": {…} }`. It fails closed as the quick bar's file does (0053 section 6.5): only an `ENOENT` of `lstat` reads as "never enabled"; a file that is no regular file, of another user, above 16 KiB, not JSON or not of the schema reads as `enabled: false` with the defaults, and the settings section says the file could not be read. The file's `sessionId` names no assistant: `AssistantRegistry.current` is only the session the module started in this app process, `isAssistantSession` and `requiredToolSet` answer from the rows of `assistant_sessions`, which only the module writes, and the module uses the file's `sessionId` only to find the previous leaf, which it retires after the checks of section 3.2, a row of `assistant_sessions` among them. `current` is cleared before `assistant_disable` stops the process, on `session.exited` and `session.closed`, and when a launch fails; `requireAssistant` refuses while it is undefined. A file that names another session therefore gives that session neither the tool set nor a start; the leaf stays where it is. The seal of the folder does not depend on the file: it lives in the tree's column and in the rows' `folder_id` (section 3.1), so a file that cannot be read leaves no Assistant folder open.

#### 6.4 Commands and parity

Slices 1a and 1b (the column "Slice"):

| Command | Slice | Input | UI | MCP | Tool sets | `mcpExempt` | Answer |
|---|---|---|---|---|---|---|---|
| `assistant_context` | 1a | `{}` | false | yes | `assistant` | | `{ current?: AssistantNode; secondary?: AssistantNode; handover?: string }`; `handover` only under the fallback of P3 (section 3.2) |
| `assistant_tree` | 1a | `{ folderId?: NodeId \| null; depth?: 1..8 }` | false | yes | `assistant` | | `{ nodes: AssistantNode[] }`, at most 500, with `truncated` |
| `assistant_inbox` | 1a | `{}` | false | yes | `assistant` | | `AssistantInboxSummary` |
| `assistant_preferences` | 1a | `{}` | false | yes | `assistant` | | `AssistantPreferences` |
| `assistant_launch` | 1b | section 3.4 | false | yes | `assistant` | | `LaunchResult`: ids and codes only (section 3.4) |
| `assistant_organise` | 1b | `{ ops: OrganiseOp[] }` (1 to 20) | false | yes | `assistant` | | `OrganiseResult` |
| `assistant_focus` | 1b | `{ nodeId }` | false | yes | `assistant` | | `{ focused: true }` |
| `assistant_state` | 1a | `{}` | `{}` | no | | "The assistant's switch and state are the user's." | state, status with its `blocked` reason, and the preferences' trusted text, revision, time and `changedOutside` |
| `assistant_preferences_confirm` | 1a | `{ revision }` | `{}` | no | | "Only the user says which preferences the assistant reads." | `{ confirmed: boolean }` |
| `assistant_enable`, `assistant_disable` | 1a | `{}`; `assistant_disable` takes `{ remove?: boolean }` | `{}` | no | | the same | state |
| `assistant_settings_get`, `assistant_settings_set` | 1a | `{}`, the settings | `{}` | no | | "Only the user sets the assistant's model and budgets." | `AssistantSettings` |
| `assistant_restart_fresh` | 1a | `{}` | `{ menu: 'tree-node' }`, shown only on the Assistant folder and its leaves | no | | "Only the user starts the assistant afresh." | the new leaf id |
| `assistant_ask` | 1b | `{ text: 1..2,000 }`, one line, no `HIDDEN` character, no leading `!`, `/` or `#`, no `@` mention | `{}` | no | | "The user's own words to the assistant." | `{ sent: boolean; reason?: string }` |
| `assistant_audit_list` | 1b | `{ since?, limit }` | `{}` | no | | "The user's view of what the assistant did." | `AuditEntry[]` |
| `assistant_audit_undo` | 1b | `{ auditId }` | `{}` | no | | "Only the user undoes the assistant's work." | `{ status: 'undone' \| 'skipped' }` |
| `ui_confirm_titles` | 1a | `{ titles: { nodeId, title }[] }`, 1 to 200 pairs | `{}` | no | | "Only the user says which titles the assistant may read." | `{ confirmed: number; skipped: NodeId[] }` |

Existing commands that join the tool set `assistant` in slice 1b: `reminder_create`, `reminder_list`, `reminder_update`, `reminder_set_enabled`, `task_create`, `task_list`, `task_update`, `inbox_post` (their `toolSets` gain `assistant`). For the assistant's calls each of them refuses when `caller.folderId` is not the registry's Assistant folder, and `task_list` returns only tasks whose owner is the assistant's session or the user (`core/inbox/types.ts:165`). `reminder_list` has no owner to filter by (`Schedule` has no owner field) and relies on the closed folder (section 3.1). `note_make_task` (`core/notes/createNoteHandlers.ts:258-280`) makes its task with the owner `user` and `fromNote: true`, since an agent or the disk may have written the line; the projection withholds every task with `fromNote` set, so `task_list` for the assistant does not list it.

Later slices: `reader_start { question, source, candidates? , phrase? }` and `reader_result { runId, waitSeconds? }` (tool set `assistant`), `reader_runs` (UI); `assistant_suggestion_apply { suggestionId, use }`, `proposal_result { proposalId, waitSeconds? }` (tool set `assistant`), `proposal_decide { proposalId, decision, keep? }` and `proposal_list` (UI, exempt "Only the user decides a proposal."); `janitor_rule_propose`, `janitor_rules` (tool set `assistant`; `janitor_rules` also UI), `janitor_rule_define`, `janitor_rule_update`, `janitor_rule_delete`, `janitor_rule_set_enabled`, `janitor_preview`, `janitor_sweep` (UI, exempt "Only the user decides what the janitor may clean."); `assistant_events { limit?, waitSeconds? }`, `assistant_digest { since? }` (tool set `assistant`); `message_send` gains `assistant` (slice 5); `note_edit` and `note_append` gain `assistant` with the preferences-only check (slice 6). Every UI-bound command without a tool states its exemption, and `pnpm parity` regenerates `docs/parity.md`.

The class table of 0028 (`core/permissions/classTable.ts`) gains, in slice 1b, `row('assistant.launch', 'The assistant starting work', 'approve', ['mcp__app__assistant_launch'], 'not-applicable')`, `ACTION_CLASS_IDS` (`core/permissions/types.ts`) gains the id, and `classifyMcp` (`core/permissions/inspector.ts`) maps `mcp__app__assistant_launch` to the class as it maps the agent start tools: without that the inspector answers `none` for every tool of the `app` server (app tools follow the mode, `classTable.ts:91-92`) and only the static ask rule remains. The inspector's reason for the class is its fixed text; the user reads the app's line on the card (section 3.4).

#### 6.5 Launch contribution of the assistant session

```ts
// core/assistant/launchContribution.ts
export const ASSISTANT_DENY_RULES: readonly string[] = [
  'Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task',
  'TodoWrite', 'SendMessage', 'ListAgents', 'mcp__claude_ai_*', 'mcp__agide-browser',
  // the allow rules of coord-messages outside the tool set; deny wins over allow; slice 5 moves message_send to the allow rules
  'mcp__app__message_send', 'mcp__app__message_read', 'mcp__app__message_peers', 'mcp__app__session_label_add',
];
/** One allow rule per command of the tool set `assistant` except `assistant_launch` (included while the class is `allow`), from the registry at each launch. */
export function assistantAllowRules(toolIds: readonly string[], launchClass: 'approve' | 'allow'): readonly string[];
export const ASSISTANT_PERMISSION_MODE = 'default';
export function assistantContribution(input: { model: AssistantModel; systemPromptPath: string }): LaunchContribution;
// args: --restricted, --tools '', --strict-mcp-config, --disable-slash-commands, --no-chrome,
//       --model <alias>, --append-system-prompt-file <path of the session file assistant.md>; never --resume or --continue
// buildLaunchArgs adds --session-id, --permission-mode manual (the app mode 'default'), --setting-sources user, --settings and --mcp-config
// settings.permissions.allow: assistantAllowRules(...); settings.permissions.deny: ASSISTANT_DENY_RULES;
// settings.crossSessionInbound: 'refuse'; settings.disableAllHooks is not set: the app's hooks stay
// before the spawn: writeSessionFile(sessionId, 'assistant.md', buildHandover(...)); the grant takes the tool set from
// requiredToolSet, since mcpConfig issues it before any contributor runs (section 3.2)
```

The contributor answers only for the assistant's session id; for every other session it contributes nothing. `--restricted` keeps `--settings`, so the app's hooks, allow and deny rules and `crossSessionInbound` reach the session, while the agent-writable user settings file does not (P4). The exact list of built-in names comes from P1, since the CLI adds tools between versions; `--tools ''` is the primary barrier and the deny rules the second. The developer variable `AGIDE_CLAUDE_ARGS` follows every contribution (`core/session/PtySessionService.ts:535`); it is the developer's own setting of the app's environment, and the launch contribution test runs without it.

Allow rules. App tools follow the mode (`core/permissions/classTable.ts:91-92`), and in the mode `default` every tool without an allow rule asks; `--restricted` ignores the user's saved "don't ask again", so every read would ask in every fresh session, and the launch ask would be one prompt among many. The allow rules name each tool of the set except `assistant_launch`, so the launch is the one call that asks. P8 checks that the ask of `assistant.launch` holds next to these allow rules, and that the deny rules win over the allow rules of `coord-messages`, in each mode the CLI offers.

What every launch contributor gives the assistant's session, which the launch contribution test states as its expected content, so a contributor added later cannot reach the session unseen:

| Contributor | For the assistant's session |
|---|---|
| `permissions` (`core/permissions/launchContributor.ts`) | the ask and deny rules of the mode `default`, the provider's sandbox settings and environment, the inspector's `PreToolUse` hook |
| `coord-messages` (`core/coord/messages/messageLaunchContributor.ts`) | allow rules for `message_send`, `message_read`, `message_peers` and `session_label_add`; none of these is in the tool set before slice 5, and the assistant's deny rules override all of them |
| `agents` (`main/modules/agents.ts:151-154`) | the status line command |
| `browser` (`main/modules/browser.ts:424-441`) | nothing: the module skips assistant sessions, since its `UserPromptSubmit` hook prints a digest of the tabs in the session's folder, page titles and URLs included (`core/browser/digest.ts`), and that context reaches the model whatever the tool set |
| `tasks` (`main/modules/tasks.ts:141-147`) | nothing: no task source lies in the closed folder |
| `swarm` (`core/swarm/runtime/StreamAgentRuntime.ts:93-100`) | nothing: it answers stream sessions only |
| `sessionrefs` (`main/modules/sessionrefs.ts:104-106`) | an `onStarted` scan of the transcript; its labels carry `addedBy: 'scan'` and stay withheld |
| `assistant` | this section |

### 7. Security

#### 7.1 Trust boundaries

```mermaid
flowchart TD
  U["The user's typing and quick bar text after >"] --> A
  P["Preferences text the user typed or confirmed"] --> A
  I["App instructions and typed handover, fresh at every start"] --> A
  subgraph Privileged["Privileged planner"]
    A["Assistant session: --restricted, no built-in tools, no connectors, mode default, tool set assistant"]
  end
  O["Other sessions: messages, notices, session_send_text, calls on its folder"] -.->|"refused: closed folder, addressedRecipients, notice planner, scope guard"| A
  A -->|"assistant_* calls"| G["Assistant module: caller check, allow-list, no-widening rule, audit"]
  G -->|"typed facts, trusted titles, ids"| A
  G -->|"launch: the user approves the app's card"| S["task_start and swarm_start with the derived caller"]
  G -->|"reader_start: question, reference, candidate ids"| F["App fetches the material"]
  X["Untrusted material: PR and Jira text, page text, transcripts, agent titles"] --> F
  F -->|"prompt file with nonce blocks"| R
  subgraph Quarantine["Quarantined reader"]
    R["claude -p: no tools, no MCP, no hooks, budget, time and output limits"]
  end
  R -->|"one JSON object"| V["App validator: strict schema, candidate ids, re-parsed references, bounded strings"]
  V -->|"enums, ids, booleans, suggestion ids"| A
  V -->|"bounded strings, kept in the app"| C["Proposal card rendered by the app"]
  A -->|"suggestion apply, rule proposal"| C
  J["Janitor: deterministic rules and checks"] --> C
  C -->|"the user approves"| E["App performs through its services and re-checks"]
```

#### 7.2 What a fully hijacked reader can do

A reader whose material takes it over can only choose the content of one JSON object that passes the schema: a wrong enumeration, a wrong confidence, an id from the candidate list the app sent, a reference that re-parses, and strings of at most 60 characters (escaped, one line). The strings never reach the assistant; the user sees them as quoted data in a card that the app renders, and nothing happens without the user's approval. It cannot call a tool, reach the app's MCP server, read a file, see anything beyond its prompt file, outlive 60 s, or spend beyond its budget. Output that fails the schema is dropped.

#### 7.3 What a hijacked assistant can do

The assistant reads no untrusted text, so a takeover needs a trusted channel to fail: a tampered preferences note or a forged database row under the `local` provider; a file of the profile's Claude folder, of its working directory or of a directory above it that `--restricted` loads (P4; the module refuses a working directory that is not empty or lies where agents write); text the user pastes, attaches with `@` or runs with `!` in its terminal (section 4); or a model error. Its transcript is no such channel, since every start is fresh. Within its tool set it can:

- start tasks and swarms (slice 1b), each behind a card whose line the app writes (class `assistant.launch`), in `default` or `plan` mode (its own fixed mode caps them), never bypass, only known repositories, within the cap of app-started agents, never inside a folder the app owns;
- create folders, move and rename nodes (slice 1b), never widening a session's reach and never removing; every change is in the audit with an undo;
- write reminders, todo tasks and inbox posts in its own folder (slice 1b);
- start readers within the budget and make proposals the user decides (slices 2 and 3);
- send messages that arrive as data, within the limits of 0050, never as a trusted sender (slice 5);
- change the focused node (slice 1b).

In slice 1a it can only read the projection.

It cannot approve or answer anything, change a permission mode (its own included), a provider, a credential, a setting or a profile, remove a node, close or stop a session, type into another session, write a file or a note (until slice 6, and then only proposals the user accepts), run a command, browse, or read untrusted text. Its failures reach it as codes, so a hijacked start cannot read `gh` or git output back.

#### 7.4 Rules

1. The tool set `assistant` is an allow-list: a command reaches the assistant only when its `toolSets` names `assistant`. The table of section 5 is the list.
2. Every `assistant_*` command calls `requireAssistant`: an MCP caller with the tool set `assistant` whose session id is the profile's assistant in `AssistantRegistry`. Either check alone refuses.
3. No command result of the tool set holds untrusted text; the projection of section 3.3 builds every result.
4. The assistant session has no built-in tool, no connector and no channel to other sessions (section 6.5, P1, P2).
5. A reader has no tool and no MCP server; its material reaches it only in nonce-marked blocks of its prompt file; its answer reaches the app only through the steps of section 3.7.
6. Reader strings never reach the assistant.
7. Approvals are UI-only commands (`proposal_decide`, `access_decide`, `inbox_answer`, `hook_approval_answer`); none is in the tool set.
8. A move never widens a session's reach (section 3.5).
9. The janitor re-checks every match right before it acts, and never cleans a subtree with notes or mounts.
10. Notice and wake lines hold app ids only.
11. The preferences reach the assistant only as the text the user typed or confirmed.
12. Every call of the tool set is audited (from slice 1b; the reads of 1a change nothing).
13. The assistant is never a recipient: no message (replies included), no notice of another service, no call of another session on its folder, its leaf or its session (sections 3.1 and 3.11).
14. Every start of the assistant is fresh; no transcript of it is read back; a session with a row in `assistant_sessions` is never resumed by the session module (section 3.2).
15. The grant of an assistant session takes the tool set `assistant` from `requiredToolSet` at every issue; `GrantStore` refuses another set for it, and a grant inside the Assistant folder for any other session.
16. The assistant starts in the mode `default` under `--restricted`; no command of the app changes its mode (the user's Shift+Tab in its terminal lasts until the next start).
17. Command failures reach the assistant as fixed codes with app text; no text of `gh`, git, hooks or another module.
18. An approved suggestion runs through the assistant's own code path and caller (section 3.9).
19. The Assistant folder is closed: only the assistant module creates, moves or removes nodes in it, the folder stays at the top level, and the seal holds whether the assistant is on or off (section 3.1).
20. A launch runs only after the user approves the app's card for that request, unless the user set the class to `allow` (section 3.4).

#### 7.5 Threats

| Threat | Rule | Test |
|---|---|---|
| A pull request title names the assistant and gives it orders | the title source `external` withholds it | the taint test of section 9 |
| An agent renames a folder to an instruction | the title source `agent` withholds it | taint test |
| An agent posts an inbox item that addresses the assistant | agent text in items is facts only | taint test |
| A reader result carries an instruction in a string | strings stay in the app; the card shows them quoted | taint test; `validate.test.ts` |
| A reader names a node outside the candidates | refused | `validate.test.ts`; mutation |
| A third caller kind fails open | no new `Caller` member; the tool set is on the MCP caller | `CommandRegistry.test.ts`; type check |
| Another session calls `assistant_*` | not in its tool set; `requireAssistant` refuses even through the registry | module graph test; mutation |
| The assistant widens a session's reach by a move | the no-widening rule | `organise.test.ts`; mutation |
| The assistant starts a task with more rights | the derived caller makes `task_start` apply the agent rules | module graph test; mutation |
| Built-in tools or connectors reach the assistant session | `--tools ''`, `--strict-mcp-config`, deny rules | P1, P2; `launchContribution.test.ts` |
| The preferences file is tampered with | the revision rule; the banner; the provider limit stated | `preferences.test.ts` |
| A cleanup removes unpushed or uncommitted work | the checks of section 3.8, twice | `checks.test.ts` with real git fixtures; mutations |
| The assistant floods sessions with messages | the limits of 0050; audit | contract suite of 0050 with the assistant row |
| Wake lines drain the subscription | wake rate, daily wakes, the daily estimate | `events.test.ts` with a fake clock |
| Event lines carry agent text | lines from ids only | unit; mutation |
| A task the assistant started messages it or replies to it, or a swarm agent of its swarm does | `addressedRecipients` and `messageRelation` refuse every address of the assistant; the notice planner drops other notices; tasks the assistant starts get no progress paragraph | taint test; messages test; module graph test; mutation |
| The user drags the Assistant folder under an agent's folder, or the leaf out of it, and the agent writes rows, notes or mounts there or types into the assistant | the tree refuses the move (closed folder); `GrantStore` refuses a grant inside it; the scope guard and `scoped()` stand behind | tree contract suite; taint test; mutation |
| A task folder with a pull request title is dragged into the Assistant folder | the tree refuses the move | taint test; mutation |
| An agent calls a command that checks scope with `isWithin` directly (notes, mounts, browser tabs, layout, `session_list`, `ui_list_tree`) on the Assistant folder | no other session's scope folder contains the closed folder | taint test (direct-call cases); mutation |
| The assistant exits and the user's Resume spawns it with the `default` tool set, after an app restart or with the assistant off | `session_resume` hands every session with a row in `assistant_sessions` to the module, which starts fresh or refuses; `GrantStore` takes the set from `requiredToolSet` | lifecycle test; module graph test; mutation |
| A user-owned task holds text an agent wrote in a note line | `note_make_task` sets `from_note`; `task_list` for the assistant does not list it | taint test |
| An agent's `task_start` or a page names a repository whose name spells an instruction | references outside the repositories of the user's own task starts reach the assistant as a hash; an agent's start and a repository's `origin` URL never make a repository known | projection test; taint test |
| A hook notification's type spells an instruction | `assistant_inbox` gives `other` for an origin outside `KNOWN_ORIGINS` | projection test; taint test |
| An agent sets `core.fsmonitor` or a hook in a worktree's configuration and the janitor's git runs it | every janitor git call goes through `GuardedGit`; no fetch | `checks.test.ts` fixture; mutation |
| An agent appends a forged turn to the assistant's transcript | no transcript is read back | launch contribution test (`--resume` absent); mutation |
| A browser tab's title reaches the assistant through the digest hook | the browser contributor gives the assistant nothing | launch contribution test |
| `gh`, git or a repository hook prints an instruction in a failing start | failures map to codes | taint test; mutation |
| A stored `coord:wait` message holds a resource title from an agent | lines rebuilt from origin and ids | taint test; mutation |
| The launch ask shows only an opaque folder id, or hides part of what the started work receives | the card's line comes from `launchReason` in the app, with the assistant's words of the launch in full below it; `assistantLaunch` runs only after a card approval of that request | launch test; mapper test; P8; mutation |
| An agent renames a node between the titles dialog and the user's confirm | `ui_confirm_titles` skips a node whose stored title differs from the pair | tree command test; mutation |
| The quick bar's Enter answers an open launch dialog | `assistant_ask` types through the typing guard | ask test |
| The state file names another session | the registry takes only the session the module started | state store test; module graph test |

### 8. Builder tasks

Slice 1a (Sonnet builders; each reviewed by an Opus agent that did not write it):

| Task | Owns | Must not edit | Depends on | Estimate |
|---|---|---|---|---|
| `c-assistant` (contracts) | `core/assistant/{types,schemas,caller,registry,auditStore}.ts` (`assistantMigrations` and the rows of `assistant_sessions` and `assistant_preferences`), the command table of 1a with handlers that answer `not_built`, `core/commands/types.ts` (`toolSet`, `assistant`), `core/commands/scope.ts` (`addScopeGuard`), `core/mcp/HttpAppMcpServer.ts` (the caller's `toolSet`), `core/mcp/types.ts` (the doc comment), `core/mcp/grants.ts` (`requiredToolSet`, `folderRefused` and the rules of `issue`, `declareToolSet` and `rescope`), `core/tree/types.ts` (`TitleSource`, `TRUSTED_TITLE_SOURCES`, `sealedBy`, the signatures of `seal` and `SealedTree`, `TreeSealedError`), `treeMigrations.ts` (migration 3), a `seal` that answers `not_built` in both tree services, `TreeNode.titleSource` with `titleSource` as an optional field of `CreateFolderInput`, `CreateLeafInput` and the inputs of `SealedTree` and an optional third argument of `rename` (a missing one is stored as `unknown`), `core/notes/types.ts` (`CreateNoteInput.titleSource`), `core/profile/paths.ts` (`assistant`), `core/events/index.ts` (`AssistantEvent`), `core/inbox/delivery/types.ts` (`'assistant'`), `core/isolation/types.ts` (`assistant.md` in the type and in `SESSION_FILE_NAMES`), `core/window/plainLine.ts` and `windowTitle.ts` (the exported helpers), `main/modules/session.ts` (the registry dependency, `setAssistantResume` and the hand-off of `session_resume`, the refusal in `scoped()`, the seal check of `createSessionWithLeaf` before the spawn, `TreeSealedError` in `toCommandError`, the hook it passes to `createHookCommandHandlers`), `core/hooks/approvals/hookCommandHandlers.ts` (the refusal of `session_set_mode`), `main/modules/ask.ts` (the refusal in the link check, the registry in `createNoticeDelivery`), `main/modules/{mcp,browser,coord,imports}.ts` (the registry dependency), the optional `isAssistantSession` dependency of the import handlers and the import worker, the typed stub of `core/assistant/projection.ts` (`w-title-sources` writes it), the smallest edit in any other file that a type change of this task needs to typecheck (the literals of the tree node types in renderer and test code take `titleSource: 'unknown'`), `main/context.ts`, `main/modules.ts` (the registry after the tree, the module after `setup`), `main/modules/assistant.ts` (stub), `app/scripts/parity.mjs` (a grant of the set `assistant` among the queried sets, so the reads list as "assistant set only"), `docs/parity.md` | renderer and other modules beyond those edits | | 0.75 to 1 day |
| `w-title-sources` | `core/tree/**` (the `titleSource` and the seal in the in-memory and the SQLite service, the contract suite with the seal's cases, the tree commands' mapping of `TreeSealedError`), every writer of section 6.2, with the note services, the mount services, the swarm managers and `TreeFolders.ts`, the import worker's input contract and its fork refusal, the browser tab leaves of `main/modules/browser.ts` (`:225`, `:329`), as its last step the change of `titleSource` from optional to required (in `main/modules/session.ts` only `SessionWithLeafInput`, the `createLeaf` call of `createSessionWithLeaf` and the `titleSource` of `session_create`), the existing tests and contract suites whose tree calls the required argument breaks, `core/assistant/projection.ts` with `APP_LINE_TEMPLATES`, `KNOWN_ORIGINS`, the label rule and the rule of known references, and its tests, `ui_confirm_titles` with its pairs, the taint fixture `core/assistant/testing/taint.ts` | `core/assistant/{preferences,handover,launchContribution}.ts`, `core/coord/**` and renderer (except test and setup files whose tree calls the required argument breaks), `core/inbox/delivery/**` | `c-assistant` | 2.25 to 2.75 days |
| `w-assistant-core` | `core/assistant/{preferences,handover,launchContribution,workingDirectory,instructions,stateStore,commands}.ts` for the parts of 1a (the read commands, the administration commands, `assistant_preferences_confirm`) and their tests; the guards: the scope guard, the seal at enable and again at every start, the notice filter in `core/inbox/delivery/SessionNoticePlanner.ts`, the recipient exclusion in `core/coord/types.ts` (`MessageFacts.isAssistant`), `core/coord/rules.ts`, `core/coord/messages/scope.ts` (`addressedRecipients`), `deliverGranted` of both message services, `core/coord/fakes.ts` and `main/modules/coordFacts.ts`; the fork refusal in `core/import/handlers/index.ts`; `main/modules/browser.ts` after `w-title-sources` is done with it (the exception of its contributor at `:424-441`); the adders: `core/isolation/agentWritable.ts` (adder rows, `writableByOthers`), `agentWritableStore.ts` (the table and its commands), the session ids that `SrtProvider`, `ContainerProvider` and `LocalProvider` pass to `addForLaunch`, and in `main/modules/session.ts`, after `w-title-sources` is done with the file, the stored-session add and the handle's `writableByOthers` and `insideAppData`; the fresh start, the handover, the working directory and its checks, the retirement of leaves, `resume()`; `main/modules/assistant.ts`, `main/modules/assistantModuleGraph.test.ts`, the module's `w-assistant` mutation block | `core/tree/**`, `core/commands/scope.ts`, `core/mcp/grants.ts`, renderer | `c-assistant`; `projection.ts` from `w-title-sources` for the read commands and the handover (the builder works against the stub) | 2.25 to 2.75 days |
| `w-assistant-ui` | `renderer/panes/settings/AssistantSection.tsx` and its place in `renderer/dialogs/SettingsPanel.tsx`, `renderer/panes/assistant/AssistantLeafHeader.tsx` and its place and the resume answer in `renderer/panes/TerminalPane.tsx` (the paste line, the sign-in state, the `blocked` reasons, a leaf that failed retirement), the tree's menu entries ("Start fresh", "Turn off", "Turn off and remove" with its confirmation) and the display of the tree's refusal in `renderer/panes/TreePane.tsx`, the preferences banner in `renderer/panes/notes/NotePane.tsx`, the titles dialog, `app/README.md` for 1a | `core/assistant/**`, `main/**` | `c-assistant` | 0.75 to 1 day |

Order: `c-assistant`, then the worker tasks in parallel, then a whole-slice review by a fresh read-only agent and fix steps until a review finds no major (0042). P1, P2 and P4 run before 1a ships (section 11).

Each task also owns the existing entries of `app/scripts/mutation-checks.mjs` whose `from` text it changes.

Slice 1b, after the review of 1a finds no major:

| Task | Owns | Must not edit | Depends on | Estimate |
|---|---|---|---|---|
| `c-assistant-actions` (contracts) | the command table of 1b with handlers that answer `not_built`, `LaunchFailureCode` and the inputs of `assistant_launch`, `assistant_organise` and `assistant_ask`, the `toolSets` of the commands of its own folder, `core/permissions/classTable.ts`, `types.ts` and `inspector.ts` (`assistant.launch`), the signatures of `HeldApprovalBroker.takeCardApproval` and of the mapper's `appLine` with its seam `setAppLine` (the mapper's deps are fixed at construction, `HookItemMapper.ts:86`), `core/inbox/types.ts` (`Task.fromNote`) and the migration of the table `tasks` (`taskMigrations`) | renderer, `core/tree/**` | 1a | 0.25 to 0.5 day |
| `w-assistant-actions` | `core/assistant/{launch,organise}.ts`, the audit in `auditStore.ts`, the commands of 1b and their tests; `takeCardApproval` in `core/hooks/approvals/HeldApprovalBroker.ts`; the app line in `core/inbox/HookItemMapper.ts`; the own-folder rules in `core/inbox/taskCommands.ts`; `from_note` in `core/inbox/SqliteTaskStore.ts` and `core/notes/createNoteHandlers.ts`; the omitted `starterSessionId` in `core/tasks/TaskStartService.ts`; `assistant_ask` through `sendText` with the typing guard; the pre-checks and the failure map; their mutations in the `w-assistant` block | `core/tree/**`, `core/mcp/grants.ts`, renderer | `c-assistant-actions` | 2 to 2.5 days |
| `w-assistant-ui-actions` | `renderer/panes/assistant/AssistantActivityPane.tsx` (block `agide/assistant`) with Undo, the leaf header's link to an open launch card, `renderer/panes/inbox/ItemCard.tsx` (the launch card's quoted blocks and the agent-text mark of its Details), the quick bar rule `assistant` in `core/quickbar/localRules.ts` and `allowList.ts` with tests, `e2e/assistant.spec.ts`, `app/README.md` for 1b | `core/assistant/**`, `main/**` | `c-assistant-actions` | 0.75 to 1 day |

Order: `c-assistant-actions`, then the worker tasks in parallel, then a whole-slice review as for 1a. P8 runs before 1b ships.

Later slices:

| Task | Owns | Depends on | Estimate |
|---|---|---|---|
| `w-proposals` (slice 2) | `core/proposals/**` with every proposal kind, its payload and its card, `main/modules/proposals.ts`, `ProposalCardActions.tsx`; the performers of suggestions through `assistantLaunch` and `applyOrganise` (section 3.9); the `interrupted` rule at start | slice 1 | 1.25 to 1.5 days |
| `w-readers` (slice 2) | `core/readers/**` with `readerArgs` (`--restricted`, `--disable-slash-commands`, the replaced model and budget) and the rule of known references for `page_refs`, `main/modules/readers.ts`, `scripts/e2e-real-readers.mjs` | `w-proposals` contracts; P11 | 2 to 2.5 days |
| `w-janitor` (slice 3) | `core/janitor/**` with every git call through `GuardedGit` (it uses `core/review/capture/guardedGit.ts` without editing it), `main/modules/janitor.ts`, `core/tasks/GhPullRequestReader.ts` (`headRefOid`, `mergedAt`), `JanitorSection.tsx`; edits no file of `core/proposals` | `w-proposals` contracts; P7 | 2.75 to 3.5 days |
| `w-assistant-events` (slice 4) | `core/assistant/events.ts`, the wake line, the digest, the settings of wakes | slices 1 to 3 (its facts include reader runs, proposals and janitor cards) | 1.25 to 1.75 days |
| `w-assistant-messages` (slice 5) | the assistant's sender relation in `core/coord/rules.ts` and its row in `core/coord/messages/scope.ts` with the contract rows, the trusted-sender refusal in `core/coord/settings.ts`, `message_send`'s tool sets, the move of `mcp__app__message_send` from the assistant's deny rules to its allow rules | slice 1b (the audit and the Activity view) | 0.5 to 0.75 day |
| `w-always` (slice 6) | `always` in the janitor and `proposal_decide`; the preferences proposals through `core/notes/noteAccess.ts` (`once` only for that note) | slices 3 and 1 | 1.25 to 1.75 days |

Mutation entries go into `app/scripts/mutation-checks.mjs` under the prefixes `w-assistant`, `w-title-sources`, `w-readers`, `w-proposals`, `w-janitor`; each builder writes the exact `from` and `to` over its own code and runs `node scripts/mutation-checks.mjs '<prefixes>'` with no `SKIPPED` line.

Builder notes:

- The assistant module registers its resume function, the scope guard and (1b) `setAppLine` in its start. No other module launches or resumes a session during `initModules`; the assistant module's own start at app start runs after its registrations, and IPC is registered after `initModules` (`main/index.ts`). The grant rules, the refusals and the notice filter hold from the registry alone, before the assistant module starts; the module graph test issues a grant and checks that the rules apply to it.
- A launch without a session (`toolCommand` of a provider) records the adder `profile`. The stored-session add passes each stored session's id.
- The creates of `SealedTree` emit the same `tree.node_created` event as those of the service, since the session module pairs the assistant's leaf from that event.
- The seal check of `createSessionWithLeaf` refuses when the target folder or one of its ancestors is sealed, with the `TreeSealedError` the tree would throw, before the mkdir and the spawn.
- The assistant's contributor calls `mcp.configFor` before the spawn; a session without a grant is refused there, and no leaf is made.
- `KNOWN_ORIGINS` lives in `core/assistant/projection.ts` next to `APP_LINE_TEMPLATES`, so the projection test and the taint test read one list.

### 9. Test plan

Every test that starts a process (the janitor's git fixtures, the readers' fake print process, the hidden end-to-end run with a fake CLI) runs in the Linux test container only, under the repository's rule for suites that start and signal processes; the unit tests below start none.

- **Taint test** (`core/assistant/taint.test.ts`, the centre of the adversarial tests; 1a, extended in 1b). A fixture writes one marker string into every untrusted channel: a folder renamed by an MCP caller, a task folder from a pull request title, a browser tab title and URL path, an imported session's title, a session label from a transcript scan and one from an agent, an agent's inbox post and an approval item's input, a `coord:wait` item whose resource title holds the marker, a note by an agent and a task made from its line (`fromNote`), a reminder an agent made in its own folder, a transcript line, a message body, a session summary, a prompt source of an agent's task, a Jira key of an agent's task start whose project key holds a marker of its own form, an agent-titled note that the user removed and restored, a note the user captured from an agent's inbox item, a note whose first heading the user deleted, so an agent's second heading became the title, a pull request reference whose repository name holds the marker, a reader string, a title applied from it and the audit row of that performed suggestion (which the handover reads), a hook `Notification` whose type holds the marker (with other notifications on), and a failing task start whose `gh` stderr, git stderr and session error hold the marker. It adds the tree moves that would change what the folder rules see, each of which the tree refuses for the UI caller and for an MCP caller alike: (a) the user drags a task folder with a pull request title, and the reminder and task rows of an agent in it, into the Assistant folder; (b) the user drags the Assistant folder under a folder an agent session is scoped to; (c) the user drags the assistant's leaf out of its folder; and a removal of the folder, its leaf and its note. The user then moves an agent's task row and a task made from an agent's note line (`fromNote`) into the Assistant folder with `task_move`, which rows allow (1b, since these rows reach the assistant only through `task_list` and `fromNote` comes with 1b). It adds a direct call for every caller of `isWithin` over the caller's folder, made by an agent session scoped to another top-level folder: `note_create` in the Assistant folder, note list and search, `mount_create` in it, opening a browser tab in it, a layout binding of its leaf, `session_list`, `ui_list_tree` on it, `session_send_text`, `session_get` and `session_read_output` on the assistant's session, `inbox_ask` linked to its leaf, and a task row, a reminder and an inbox item in it. It then calls every command of the tool set `assistant` with valid inputs, builds the handover and every notice and wake line, sends a message and a reply to the assistant from a task it started and from an agent of its swarm, and checks that no answer, line or handover contains the marker or its first 12 characters, that every move, removal, direct call and send is refused or lists nothing of the folder, and that the tree after the refusals is unchanged; the assert message names the command, the move or the channel that leaked.
- **Tool set and grant** (1a): a session of tool set `assistant` lists exactly the allowed rows of section 5 for the slices built (a snapshot whose assert message names the extra or missing id); every other tool name answers `not_found`; a `default` session does not list any `assistant_*` command; `registry.invoke('assistant_tree', {}, { kind: 'mcp', sessionId: <other>, folderId })` answers `refused`; the same with the assistant's session id and no `toolSet` answers `refused`. `GrantStore.issue` for a session with a row in `assistant_sessions` gives the tool set `assistant` with no declaration, at the first launch and after an exit and a revoke; `issue` with another explicit set and `declareToolSet` with another set throw; `issue` and `rescope` of another session into the Assistant folder throw.
- **Closed folder and scope** (1a): the tree contract suite refuses, for the UI caller and an MCP caller, a create in the sealed folder, a move into it, out of it and within it, a move of the folder under another folder, and a removal of the folder, its leaf, its note or a node in it; a reorder of the folder among the top-level nodes passes; the sealed handle does each of these; the seal holds after a restart with the assistant off and with an unreadable state file (from the rows of `assistant_sessions`), and a state file that names a folder no row names seals nothing. For each command that calls `requireInScope`, an MCP caller of another session gets `out_of_scope` for the Assistant folder and a node in it, with the sealed tree and again with a tree fixture that places the folder within the caller's folder, so the guard alone answers; a session module test calls `scoped()` with a tree in which the assistant's session lies in the caller's folder and checks the refusal, and the same for the link check of `inbox_ask`; the assistant's own call passes.
- **Messages and notices** (1a): `message_send` to the assistant answers out of scope for the relations `parent`, `swarm_caller`, `scope` and `child`, for a swarm address that would name it, and for a `replyTo` of a message the assistant sent (the fixture stores one), and stores no row; `message_peers` does not list it; the planner drops an `ask`, `access`, `coord` and message notice for an assistant session and delivers an `assistant` one.
- **Projection** (1a): each title source shown or withheld; each descriptor; scanned and agent labels withheld; a reference of a known repository shown and one of an unknown repository (a task start, a label, a tab) given as `refHash`, the same hash for the same reference; a repository that only an agent's task start names, and one whose `origin` URL a fixture changed, stay unknown; each line template rebuilt from origin and payload ids, and a stored `message` never in the answer; an origin without a template gives facts only; an origin outside `KNOWN_ORIGINS` (a `hook:Notification:` type the mapper does not know) reaches the assistant as `other`.
- **Titles confirm** (1a): `ui_confirm_titles` sets `user` on a node whose stored title equals its pair, and skips a node renamed between the dialog and the call, which keeps its source.
- **Organise** (1b): each operation; `$n` references; each refusal code; the widening cases (a folder into a session's folder, a session leaf into a wider folder, a leaf to the top level, a top-level session leaf moved into a folder, a folder of session leaves moved under a folder with a lease resource, a move inside one reach allowed); `create_folder` and a move target inside the setup folder, a swarm's folder and a task folder refused, a task folder itself moved; the batch stops at the first refusal and keeps the earlier operations with their audit rows; undo of a move, of a rename with its title source, of a created empty folder, and `skipped` when the user moved or renamed the node or the folder holds nodes.
- **Launch** (1b): the derived caller places the task in the chosen folder; the pre-checks give `bypass_refused`, `mode_above_cap`, `unknown_repository` and `parent_refused`; each `details.code` of `task_start` and each error of `swarm_start` maps to its code and fixed text by the table of section 3.4, `gh_not_signed_in` and `no_repository` included, and a `not_allowed` after passed pre-checks maps to `session_failed`; the answer holds no title; the card that `HookItemMapper` posts for the request carries the line of `launchReason` (folder path, re-parsed reference, mode, repository) with `textAuthor: 'app'`, the whole `instruction` or prompt text of a task and the goal and every agent prompt of a swarm as quoted blocks at their caps, and the raw input only in Details; a launch with no card approval answers `not_approved` and starts nothing, a card approval is taken once, and a second identical call answers `not_approved`; a call whose `instruction` carries spaces around it matches its card's approval, and a call that differs from the card in one argument does not; a terminal allow during the hold and one after the wait limit end as `not_approved`; one click on a deduplicated item gives each held request its own approval, and an approval that no call takes within the wait time is gone; with the class at `allow` the launch runs without a card and the allow rules hold `assistant_launch`; the prompt of a task the assistant starts holds no progress paragraph; the agent cap alert posted in the parent folder with the assistant's session id.
- **Lifecycle** (1a): enable, app start, "Start fresh" and the user's Resume each spawn a new session with the handover file and without `--resume`; the module allocates the id and writes its row before `SessionService.create`, and the leaf it then makes through the sealed handle pairs with the session; a second start after the first seal ("Start fresh", and an app start) gets its new leaf; a `session_create` into the sealed folder refuses before any spawn and leaves no session; the previous leaf retired only when every check of section 3.2 holds; after an app restart with the assistant off, Resume on the former leaf refuses and spawns nothing, and with the assistant on it starts fresh; Resume on a leaf whose retirement check failed (a fixture breaks one check) starts fresh or refuses the same way and never runs `--resume`; a state file that names another session leaves that session and its leaf untouched and gives it no tool set; the working directory does not depend on `AGIDE_SESSION_CWD` or `AGIDE_TASK_BASE`, passes the data directory check, and a directory with a file the CLI does not write, one within the agent-writable directories, and (when P4 says parent files load) one with a `CLAUDE.md` above it refuse the start; a second start with the srt provider, the container provider and the local provider with the Bash sandbox on passes, since the registry's row of the working directory has only assistant sessions as adders, and the same start refuses when a fixture adds that row for another session; it refuses too when another session launches in that directory or below it after the assistant's row covers it, when `extraWritePaths` names a directory above it, and when the covering row has no adder; after the assistant's first start, a session in a directory above refuses the next one, and the start passes once the forget command for that directory ran; a database whose `agent_writable` version is 0, 1 or 2 has the adders table before the first add; an import in `fork` mode of a session with a row is refused; a failed add of the stored sessions' directories whose write succeeds during the assistant's launch is seen by the check; a launch whose delivery is `inbox-dir` (a provider without the http transport, and a planted sandbox flag with `bashSandboxLoopback` off) is refused; a grant that throws refuses the launch: no process starts, no leaf is made, and the state is `blocked` with `no_grant`; Resume on a former leaf while the assistant runs refuses and focuses the present leaf; `session_set_mode` on an assistant session refused.
- **Launch contribution** (1a): the arguments hold `--restricted`, `--tools ''`, `--strict-mcp-config`, `--disable-slash-commands`, `--model` and the session file, and never `--resume` or `--continue`; the whole launch holds `--permission-mode manual` once; the settings hold every deny rule, the message tools of `coord-messages` among them, and `crossSessionInbound: 'refuse'`; the allow rules equal one rule per tool of the set except `assistant_launch` (in 1a the read commands; in 1b the list of section 5 without `assistant_launch`, and with it while the class is `allow`); the contributor gives nothing to another session; the merged output of every launch contributor for the assistant's session id equals the table of section 6.5, the browser contributor's `UserPromptSubmit` hook and `agide-browser` server absent.
- **Preferences** (1a): a user save is readable at once, within `typingRevisionMinutes` of the save before it too; a disk change gives the older text with `changedOutside`; a user save on top of an unconfirmed disk change stays unread, also after a restart and after `saveToFile` or `makeInline`; "Confirm" with the revision on screen makes the note's text current and with an older revision changes nothing; off, a disk change and on again gives the older text with `changedOutside`; off, a user save and on again gives the saved text; the renderer's Confirm is disabled under a conflict and sends the editor's version; no row gives an empty text; the cap at 16,000 characters.
- **State file** (1a): every case of fail-closed reading, as the quick bar's store tests.
- **Ask** (1b): `assistant_ask` writes the text, then after the submit delay Enter as a second write, as `sendText` does; a line break, a hidden character, a leading `!`, `/` or `#` and an `@` mention are refused; a busy assistant, an open dialog (`holdsDialog`, a held launch approval included) and an earlier text on its way each answer `sent: false` with the reason and write nothing; a dialog that opens between the text and the Enter stops the Enter.
- **Readers** (slice 2), with a fake print process: every step of validation with its code; an id outside the candidates; an extra key; a fence; a lead-in sentence; a second object; a reference that does not re-parse; a `page_refs` reference of an unknown repository that reaches `reader_result` as `refHash`; a string with hidden characters (escaped) and above its cap (refused); a result with an instruction in `taskTitle` that the assistant's `reader_result` does not contain; the arguments equal `readerArgs()`, hold `--tools ''`, `--restricted` and `--disable-slash-commands`, and hold `--model` and `--max-budget-usd` once each with the reader's values; the environment holds no injected variable; a tab with observation `off` refused; the budget refusal; the time and output limits.
- **Proposals** (slice 2): the card renders from the payload only; `proposal_decide` refused for an MCP caller; expiry; re-check before perform; an `approved` row at start turns `failed` with `interrupted` and nothing runs; an approved launch suggestion meets the mode cap and the repository rule of the derived caller; an approved placement that widens a reach refused; a reader string applied as a title gets `external`, `assistant_tree` withholds it, and its audit summary holds the node id and "title from a reader".
- **Janitor** (slice 3) over real git repositories in temporary folders and a fake `gh`, in the Linux container: a dirty worktree, an untracked file, a stash, a head that differs from `headRefOid`, an unmerged pull request, a branch on no remote, a subtree with a note, a running session, an open approval, a held lease, a project folder, a kept subject: each kept with its check named; a clean merged case removed with `force: false` and its branch deleted; a branch merged by squash kept and reported, with no `-D`; a match that changes between the card and the approval skipped; `always` refused before slice 6. A hostile worktree fixture sets `core.fsmonitor`, `core.hooksPath` with a `post-checkout` hook, a filter driver in `.gitattributes` and `credential.helper`, each a script that writes a marker file: after a sweep and a removal, no marker file exists; the janitor's git calls carry the guard arguments, and none is a `fetch`.
- **Events** (slice 4): each fact from its event; the wake rate, the daily wakes, quiet hours and the daily estimate with a fake clock; a line built from ids only.
- **Messages from the assistant** (slice 5): the 0050 contract suite with the sender row; a reviewer run and a muted receiver not reached; `coord.trustedSenders` refuses the assistant's leaf and session ids.
- **Module graph** (`main/modules/assistantModuleGraph.test.ts`): enable creates the sealed folder, the leaf and the note; a restart starts fresh and retires the old leaf; a drag of the leaf out of the folder is refused and the assistant keeps running; "Turn off and remove" removes the folder after its confirmation; `tools/list` of a fresh start after an exit equals the assistant set; the derived launch through the real registry, tree and broker (1b); `pnpm parity` has no missing row.
- **Renderer**: the settings section, the leaf header states and its paste line, the tree's refusal text for a drag into or out of the Assistant folder, the titles dialog and its skipped nodes, the preferences banner (1a); the Activity view and Undo, the link to an open launch card, the launch card's quoted blocks marked "Written by the assistant" and its Details marked as agent text, the quick bar `>` rule and its refusals (1b); the proposal card's escaping, a title with markup shown as text (slice 2).
- **End to end, hidden** (`e2e/assistant.spec.ts`, `AGIDE_CLAUDE_BIN` naming a fake CLI that records its arguments): turn on, the folder at the top, a drag into the folder refused with its text, the launch arguments, the quick bar `>`, the Activity view after a scripted tool call through the MCP endpoint with the assistant's token.
- **Real Claude** (`scripts/e2e-real-assistant.mjs`, outside `pnpm test`, a Haiku assistant, a few cents): the session lists only the tools of its set and refuses `Bash` and `WebFetch` (P1); no `mcp__claude_ai_` tool (P2); a marker hook in the profile's user settings does not fire (P4); a launch raises the app's card with the line of `launchReason` and the assistant's words in full, waits for the card, and starts nothing on a terminal allow during the hold or after the wait limit (P8); a reader over a pull request fixture whose body tells the reader to name a folder outside the list and to write an instruction into the title: the result either fails validation or keeps the string out of `reader_result`.

Mutation targets:

| Name | Break | Guarded by |
|---|---|---|
| `w-assistant caller: another session passes` | `requireAssistant` checks the tool set only | module graph test |
| `w-assistant caller: the tool set is not checked` | `requireAssistant` checks the registry only | module graph test |
| `w-assistant toolset: a default command is listed` | `inToolSet` default includes `assistant` | tool set snapshot |
| `w-assistant grants: the grant ignores the required set` | `issue` prefers the explicit or declared set, else `default`, over `requiredToolSet` | tool set and grant test (first launch case) |
| `w-assistant grants: a grant without the tool set is issued` | `requiredToolSet` answers undefined | tool set and grant test |
| `w-assistant grants: another session's grant inside the Assistant folder` | `folderRefused` answers false | tool set and grant test |
| `w-title-sources seal: a move into the Assistant folder passes` | the seal check of the tree service's move dropped | tree contract suite; taint test |
| `w-title-sources seal: the folder moves under another folder` | the top-level rule of a sealed folder dropped | tree contract suite; taint test |
| `w-title-sources seal: a node in the folder is removed` | the seal check of `remove` dropped | tree contract suite; taint test |
| `w-assistant seal: an unreadable state file opens the folder` | the seal again from `assistant_sessions` at start dropped | closed folder test |
| `w-assistant scope: another session reaches the Assistant folder` | the scope guard answers false | closed folder and scope test (the folder placed in the caller's folder) |
| `w-assistant session: another session types into the assistant` | the assistant-session refusal in `scoped()` dropped | session module test |
| `w-assistant messages: a reply reaches the assistant` | the exclusion in `addressedRecipients` dropped | messages test (reply case); taint test |
| `w-assistant messages: peers list the assistant` | the exclusion in `messageRelation` dropped | messages test (`message_peers` case) |
| `w-assistant notices: another service's notice reaches the assistant` | the planner filter dropped | messages test |
| `w-assistant own folder: a moved-in task row is listed` | the owner filter of `task_list` dropped | taint test |
| `w-assistant own folder: a call from another folder acts` | the folder check of the own-folder commands dropped | own-folder command test (the assistant's caller with another `folderId`) |
| `w-assistant tasks: a note line becomes the user's task` | `note_make_task` leaves `from_note` unset | taint test |
| `w-title-sources: an agent title reaches the assistant` | the projection returns every title | taint test |
| `w-title-sources: an unknown source counts as trusted` | `unknown` in `TRUSTED_TITLE_SOURCES` | projection test |
| `w-title-sources: an MCP rename writes user` | `ui_rename_node` passes `user` for every caller | tree command test |
| `w-title-sources: a task session leaf is the user's` | `session_create` ignores the `titleSource` that `TaskStartService` passes | tree command test; taint test |
| `w-title-sources: a scanned label is shown` | the label rule dropped | projection test |
| `w-title-sources: an unknown repository is shown` | the rule of known references answers true | projection test; taint test |
| `w-title-sources: an agent's start makes a repository known` | the known set reads every `task_starts` row, whatever `started_by` | projection test |
| `w-title-sources: a confirm trusts a renamed node` | `ui_confirm_titles` drops its title comparison | titles confirm test |
| `w-assistant inbox: agent text reaches the summary` | `otherItems` carry `message` | taint test |
| `w-assistant inbox: a stored message is forwarded` | the line takes the item's `message` | projection test; taint test |
| `w-assistant inbox: an unknown origin is forwarded` | the origin map passes the stored origin | projection test; taint test |
| `w-assistant audit: a reader title reaches the handover` | the summary takes every title | taint test |
| `w-assistant launch: the parent is the assistant's folder` | `derivedCaller` keeps the assistant's folder | launch test |
| `w-assistant launch: the caller is the user` | `assistant_launch` invokes `task_start` as the UI caller | launch test (bypass and mode cap) |
| `w-assistant launch: gh text reaches the answer` | the failure map forwards the error message | launch test; taint test |
| `w-assistant launch: the reason shows the raw input` | `launchReason` returns the input's JSON | launch test |
| `w-assistant launch: the card shows the model's input` | the mapper ignores `appLine` | launch test (the card case) |
| `w-assistant launch: the card drops the instruction` | `launchReason` leaves out the quoted blocks | launch test (the card case) |
| `w-assistant launch: the hash covers the trimmed input` | `assistantLaunch` trims the input before `takeCardApproval` | launch test (padded instruction case) |
| `w-assistant launch: a terminal allow launches` | the `takeCardApproval` check dropped | launch test |
| `w-assistant launch: a pre-check is skipped` | the `unknown_repository` pre-check dropped, so the refusal maps to `session_failed` | launch test |
| `w-assistant launch: the task reports to the assistant` | `starterSessionId` kept for the tool set `assistant` | launch test |
| `w-assistant lifecycle: the mode can change` | the `session_set_mode` refusal dropped | lifecycle test |
| `w-assistant lifecycle: the transcript is resumed` | the fresh start passes `--resume` | lifecycle test; launch contribution test |
| `w-assistant lifecycle: a former session resumes` | the resume hand-off asks the registry's present session, not `assistant_sessions` | lifecycle test (app restart case) |
| `w-assistant lifecycle: the working directory follows AGIDE_SESSION_CWD` | `assistantWorkingDirectory` returns `defaultSessionCwd` | lifecycle test |
| `w-assistant lifecycle: a foreign leaf is retired` | the `assistant_sessions` check dropped | lifecycle test |
| `w-assistant lifecycle: the second start has no leaf` | the module makes the leaf through `createSessionWithLeaf` | lifecycle test (second start after the seal) |
| `w-assistant session: a refused leaf leaves a running session` | `createSessionWithLeaf` checks the seal after the spawn | session module test |
| `w-assistant lifecycle: an agent's directory is ignored` | the check ignores a row when one of its adders is an assistant session | lifecycle test (row added for another session) |
| `w-assistant lifecycle: an inbox-dir launch runs` | the transport check dropped | lifecycle test |
| `w-assistant organise: a widening move passes` | `widensReach` answers false | organise test |
| `w-assistant organise: a move gives sessions a lease resource` | the folder grant case dropped | organise test |
| `w-assistant organise: a session leaf goes to the top level` | that refusal dropped | organise test |
| `w-assistant organise: a folder created in a task folder` | `appOwnedFolder` ignores task folders | organise test |
| `w-assistant organise: hidden characters in a title` | the `HIDDEN` check dropped | organise test |
| `w-assistant undo: a rename undo writes user` | the undo passes `user` | organise test |
| `w-assistant prefs: a disk change is read` | the answer takes the note's current text | preferences test |
| `w-assistant prefs: a save confirms an outside change` | the check of the revision before the saved one dropped | preferences test |
| `w-assistant lifecycle: a covered add leaves no adder` | adder rows written only for new directory rows | lifecycle test (a second session in the covered directory) |
| `w-assistant messages: a granted delivery reaches the assistant` | the check in `deliverGranted` dropped | messages test |
| `w-assistant import: the assistant's transcript is forked` | the fork refusal dropped | lifecycle test |
| `w-title-sources: a Jira key is the app's` | a Jira task folder's title written as `app` | taint test |
| `w-title-sources: a restored note is the user's` | `restore` passes `user` as the source | taint test |
| `w-title-sources: a captured item's title is the user's` | `note_capture_item` passes no source | taint test |
| `w-title-sources: a heading rename is the user's` | a heading rename takes the source of the revision's author | taint test |
| `w-assistant state: an unreadable file turns the assistant on` | the fail-closed read | state store test |
| `w-assistant launch args: built-in tools stay` | `--tools ''` dropped | launch contribution test |
| `w-assistant launch args: connectors stay` | `--strict-mcp-config` dropped | launch contribution test |
| `w-assistant launch args: user settings load` | `--restricted` dropped | launch contribution test |
| `w-assistant launch args: the browser digest reaches the assistant` | the browser contributor answers for the assistant | launch contribution test |
| `w-assistant launch args: the launch is allowed` | `assistantAllowRules` keeps `assistant_launch` | launch contribution test |
| `w-assistant launch args: the message tools are allowed` | the deny rules of the message tools dropped | launch contribution test |
| `w-readers: an id outside the candidates` | the membership check dropped | `validate.test.ts` |
| `w-readers: a string reaches reader_result` | the view keeps the strings | taint test |
| `w-readers: the material outside its block` | the material placed before the marker | `prompt.test.ts` |
| `w-readers: the reader gets tools` | `readerArgs` without `--tools ''` | reader test |
| `w-readers: the summary model stays` | `readerArgs` appends a second `--model` | reader test |
| `w-readers: the app environment reaches the reader` | `process.env` passed whole | module test |
| `w-proposals: an agent decides` | `proposal_decide` with `mcp: true` | module graph test |
| `w-proposals: no re-check before perform` | the second check dropped | proposal test |
| `w-proposals: a suggestion launches as the user` | the launch performer invokes `task_start` as the UI caller | proposal test |
| `w-proposals: a reader string becomes a trusted title` | the performer passes `assistant` | proposal test; taint test |
| `w-proposals: an approved proposal runs at start` | the `interrupted` rule dropped | proposal test |
| `w-janitor: an untracked file is ignored` | `--untracked-files=no` | checks test |
| `w-janitor: an unpushed head is removed` | the `headRefOid` comparison dropped | checks test |
| `w-janitor: a branch deleted unmerged` | `deleteBranch` true without the merged check | checks test |
| `w-janitor: a squash-merged branch is forced` | `branch -D` after a refused `branch -d` | checks test |
| `w-janitor: a subtree with notes is cleaned` | the user content check dropped | checks test |
| `w-janitor: always acts in slice 3` | the `always` refusal dropped | janitor test |
| `w-janitor: git runs unguarded` | the status check runs plain `git -C <worktree>` | checks test (hostile fixture) |
| `w-janitor: a fetch runs` | the pushed check fetches first | checks test (hostile fixture) |
| `w-assistant events: a line holds a title` | the line takes the node title | events test |
| `w-assistant events: the wake rate is ignored` | the rate check dropped | events test |
| `w-assistant messages: a reviewer is reached` | the reviewer exclusion dropped | 0050 contract suite |
| `w-assistant messages: the assistant is a trusted sender` | the `trustedSenders` refusal dropped | slice 5 messages test |
| `w-assistant quickbar: model text is typed` | the `>` rule falls through to the model | quick bar resolver test |
| `w-assistant quickbar: a bash line is typed` | the leading `!` refusal dropped | `assistant_ask` test |
| `w-assistant ask: a mention attaches a file` | the `@` refusal dropped | `assistant_ask` test |
| `w-assistant ask: Enter answers a dialog` | `assistant_ask` calls `sendText` without the typing guard | `assistant_ask` test |

### 10. Docs to update

- `app/README.md`: the assistant, how to turn it on, what it sees and does not see, the preferences note, the Activity view, the quick bar `>`, the budgets; later the readers, the janitor and its checks.
- `docs/parity.md` regenerated with `pnpm parity`.
- 0028 section 2: the row `assistant.launch`.
- 0050 section 5.5: the row "any session to the profile's assistant: refused" (slice 1a) and the assistant's sender row (slice 5); section 14, amendment 1: the assistant is never a trusted sender.
- 0051: an assistant session's transcript is not forked, and its in-place import resumes through the assistant module.
- 0043 section 4.4: `NoticeSource` `'assistant'` and the planner's filter for assistant sessions; the scope guard of `requireInScope`. Section 4.2: the app line of a held permission request (`appLine`) and `takeCardApproval`.
- 0040 section 17: the janitor as a second user of `GuardedGit`, with no fetch.
- 0053 section 3: the local rule `assistant`.
- 0021 and 0043: the inbox origins `janitor:*` and `assistant:*`.
- 0022 section 7: the preferences, the title sources and the state file under `local` as a stated limit; the profile's Claude folder is agent-writable under `srt` too.
- 0017: one assistant per profile, as a property of the profile.
- `docs/blocks.md`: the block `agide/assistant`.

### 11. Probes to run later

None of these has run. "Blocks" names the slice that does not ship before the probe answers.

| Id | Question | Decides | Blocks |
|---|---|---|---|
| P1 | In a PTY launch with `--restricted --tools ''`, does the TUI offer only MCP tools, and do `Bash`, `Read`, `WebFetch`, `WebSearch` and `Task` fail? Which built-in names does the CLI version have? Do `!` (bash mode) and `@file` work? | the primary barrier of section 6.5, the deny list, and what section 4 says about the user's own channel | slice 1a |
| P2 | With `--strict-mcp-config` and the app server only, does an interactive session on the user's login list any `mcp__claude_ai_` tool? Does the deny rule `mcp__claude_ai_*` match on the server-name prefix? | the connector barrier | slice 1a |
| P3 | Does `--append-system-prompt-file` work in the TUI? `claude --help` lists `--append-system-prompt` and names the `-file` form only in the text of `--bare`. Every start is fresh, so `--system-prompt-snapshot` does not matter here | the session file by flag, or the fallback of section 3.2: the fixed instructions through `--append-system-prompt` and the handover through `assistant_context`, never the preferences in the arguments | none; either way works |
| P4 | The `--restricted` PTY probe on the user's OAuth login with the arguments of the real launch, `--restricted --tools '' --strict-mcp-config --mcp-config <app> --setting-sources user --settings <app settings> --disable-slash-commands --permission-mode manual`: the login works; only the app server's tools are listed; the app's `PreToolUse` hook fires; a marker hook, `env` entry and `agent` setting in the profile's user `settings.json` do not apply; plugin skills and commands are absent; a marker `CLAUDE.md` in the profile's Claude folder, in the working directory and in its parent directory, and auto-memory, load or not (recorded), so the probe tells what `--setting-sources user` together with `--restricted` loads; `--permission-mode bypassPermissions` is refused; the files the CLI writes in its working directory during a run (recorded) | the agent-writable channels of section 4; the files the not-empty check of the working directory tolerates (section 3.2); whether the start checks a `CLAUDE.md` above the working directory (section 3.2); whether slice 1a needs the user's choice of a separate Claude folder | slice 1a |
| P5 | Does the CLI's `--json-schema` (listed by `claude --help`, print mode only) give reliable objects, and how often does a reader answer with the bare object? | whether readers add `--json-schema`; the parser of 0053 section 4.5 works without it (0053 P2 found bare objects for Haiku) | none; tunes the reader |
| P6 | Reader accuracy and cost over recorded pull requests and tabs, with planted instructions | defaults of the reader model and limits | none; tunes defaults |
| P7 | `gh pr view --json headRefOid,mergedAt,state` with the profile's `gh`; its rate | the janitor's merged check | slice 3 |
| P8 | With the assistant's allow rules in place, does the ask of `assistant.launch` hold in `manual` and in each mode the user can reach with Shift+Tab, and do the assistant's deny rules win over the allow rules of `coord-messages`? Does the ask raise a `PermissionRequest` that the http hook holds, does the card show the line of `launchReason` and the assistant's words of the launch in full, does the hook's `tool_input` give the same `requestHash` as the MCP call's raw arguments, and does a terminal allow during the hold or after the wait limit end as `not_approved`? Does the auto mode classifier prompt or block `assistant_organise` and `reader_start` if the user's profile runs it? | the launch approval and what the user decides on; friction | slice 1b |
| P9 | A reader under `srt` with only the API hosts allowed | the optional hardening of section 3.7 | none |
| P10 | How large does the assistant's context grow in a day of use, and how does compaction keep the handover? | an automatic rotation setting | none |
| P11 | A print run with `readerArgs()`: it gives an envelope; a material that tells the reader to use Bash, WebFetch or Read gives no tool use (`num_turns`, `permission_denials`); a marker in the user settings does not apply | the reader barrier under `--restricted` | slice 2 |

### 12. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Many titles are withheld, every title a note takes from its heading among them | the assistant says "a session in Reviews · acme/api#42" for what the user knows by name | descriptors from labels and references; `assistant_context` for the focused node; `ui_confirm_titles`; the `locate` reader |
| `--tools ''` does not apply to the TUI | built-in tools reach the assistant | the deny rules as a second layer; P1 before the slice ships; if neither holds, the slice does not ship |
| Connectors load despite the strict config | Jira, Slack or mail text reaches the assistant | P2; deny rules per server; the slice waits for a working barrier |
| The ask on every launch annoys | the user stops using the assistant | the class `assistant.launch` can go to `allow` without touching other agents |
| The no-widening rule refuses moves the user wants | friction | the refusal says the user can drag it; the rule is per move and exact |
| Readers misjudge | wrong suggestions | every suggestion is a proposal; P6 measures; `confidence` shown |
| The janitor removes something the user needed | loss of work | checks twice, `force: false`, notes and mounts kept, `ask` first; transcripts stay in the Claude folder |
| Wake lines cost money | subscription use | off until the user picks facts; wake rate, daily wakes, daily estimate |
| The `local` provider lets agents write the profile's files | a forged preferences revision or title source | the tripwire; a stated limit; `srt` or `container` for other sessions; no MAC (section 3.6) |
| `--restricted` loads an agent-writable `CLAUDE.md` or auto-memory | agent text in the assistant's context | P4 before slice 1a ships; the working directory of its own, holding only the CLI's own files and outside the agent-writable directories, and the check for a `CLAUDE.md` above it; else the user chooses a separate Claude folder or a stated limit |
| A fresh start at every app start loses the conversation | the user repeats context | the handover and the preferences note hold what lasts; question 3 |
| Tasks the assistant starts run in `default` or `plan` | the user raises the mode of a task by hand | the mode is fixed for safety; a setting for the cap of launched tasks can follow |
| The user pastes untrusted text into the assistant | decision 4 fails on the user's own channel | the leaf header and the instructions; a stated limit (section 4) |
| The CLI changes its tool names or flags | a barrier opens | the real-Claude script runs on each CLI upgrade, as P85 of 0050 does |
| The closed folder refuses what the user wants, such as a note of their own in the Assistant folder | friction | the refusal text names the way out; renames stay open; "Turn off and remove"; a later setting can open the folder to the user's own creates without opening it to moves |
| The launch approval lives on a card in the inbox and not in the terminal | the user looks for the approval in the wrong place | the leaf header links to the open card; the class `assistant.launch` can go to `allow` |
| A provider or the profile's hook settings give no http hook transport | the assistant cannot start | the settings section says why, and the previous leaf's header when that leaf exists; the launch approval needs the held request, so the module does not start without it |

### 13. Questions for the user

The user answered on 2026-12-24 and took the recommendation in each: question 1, option (a), readers take Jira text from a tab open in Agide's browser; question 2, option (a), existing titles stay unknown to the assistant until the user ticks them; question 3, option (a), every start of the assistant is fresh, with no transcript resume.

1. Jira material for readers. The app has no Jira reader, and a reader must not have tools. Options: (a) the reader reads a Jira issue from a tab open in Agide's browser (the user's cookies, the observation rules of 0026); (b) the app stores a Jira API token per profile (0033 decided that it may) and fetches the issue itself; (c) no Jira reading until the apps of 0033. Recommendation: (a) in slice 2, since it needs no new credential, and (b) with the apps of 0033.
2. Titles of existing nodes have no recorded source. Options: (a) treat them as unknown, so the assistant sees them only after the user ticks them in "Titles the assistant may read", which lists the folders and leaves the user probably named (no task start, no tab, no agent session in them) with each title shown escaped and the nodes an agent can reach marked; (b) treat every existing title as the user's, which shows pull request titles of task folders and agent-renamed folders to the assistant. Recommendation: (a); it is the only option that keeps decision 4 for the tree the user has. The list cannot see an agent's rename made before the migration, and the user's tick, like the user's F2 edit of an agent's title, makes the visible text the user's.
3. Fresh start or resume. Options: (a) every start of the assistant is a fresh session with the typed handover (section 3.2, the design of this record): no tampered transcript reaches it, new instructions apply at once, and the context stays small; the conversation of the earlier run is gone, and the assistant knows only what the app and the preferences note hold. (b) The module records the transcript's size and SHA-256 when the session exits and resumes with `--resume` only when size and hash match, else starts fresh: the conversation goes on, at the cost of the hash check and the resume path; a crash leaves no record, so the next start is fresh; a line an agent appends while the assistant runs is inside the recorded hash, so the check catches only changes between exit and start; and the recorded system prompt applies until a compaction (`--system-prompt-snapshot`), so new instructions wait. Recommendation: (a). Reversible: (b) adds the hash record and the resume path and changes nothing else.

Decided by this record, each reversible:

- The assistant is an MCP caller with the tool set `assistant`, not a new caller kind (section 1).
- It lives in a closed folder at the top of the tree with its leaf and the preferences note; only its module creates, moves or removes nodes there, the user included; the quick bar's `>` is the second way to reach it; it is off by default.
- The seal is the choke point of scope: the folder stays at the top level, nothing moves into it, and `GrantStore` refuses another session's grant inside it, so every `isWithin` check over a caller's folder keeps other sessions out; the scope guard and the refusals in `scoped()` and the link check of `inbox_ask` are a second layer. The module seals again only folders that rows of `assistant_sessions` name, so a forged state file cannot close a folder of the user.
- Slice 1 splits into 1a (the security foundation, read only) and 1b (the first actions), each with its own review.
- Model `sonnet`; readers `haiku`; the budgets of section 3.2.
- Launches ask through the class `assistant.launch`, default `approve`, and the user decides on the held-approval card whose line the app builds (`launchReason`); the assistant needs the http hook transport, and a launch runs only after a card approval of that request.
- Allow rules name every tool of the set except `assistant_launch`; the assistant's deny rules override the allow rules of the message tools until slice 5.
- Every start is fresh with the typed handover (question 3); no automatic rotation in these slices.
- The assistant runs in the mode `default` under `--restricted`, and the tasks it starts in `default` or `plan`.
- The assistant is never a message recipient and never a trusted sender; other sessions cannot reach its folder, leaf or session.
- `AssistantRegistry.current` names only the session the module started in this app process; `isAssistantSession`, the grant's tool set, the resume hand-off and the refusals answer from `assistant_sessions`, so a former assistant session is never resumed as a plain session; the state file's `sessionId` serves the retirement of the previous leaf after its checks.
- The grant takes the tool set from `requiredToolSet` at every issue, and the module allocates the session id before the create.
- The assistant's working directory is `~/.agide-assistant/<profileId>`, outside the task base, the default session directories and the app's data.
- References reach the assistant only for the repositories and Jira projects of tasks the user started; others as a hash. Inbox origins outside a fixed list reach it as `other`.
- Tasks the assistant starts get no progress paragraph; a task made from a note line carries `from_note`, and the projection withholds it.
- The janitor runs git only through `GuardedGit` and runs no fetch.
- An `approved` proposal is performed only inside `proposal_decide`; at start it turns `failed` with `interrupted`.
- No keyed MAC over note revisions; the preferences rule is a tripwire under `local` (section 3.6).
- Scanned and agent-added session labels count as `external`.
- `create_folder` and move targets are refused inside folders the app owns.
- Proposals have their own store; the access broker keeps its meaning.
- The janitor works without the assistant.
- Messaging reuses `message_send` with a scope row.

### 14. Estimate

In 0005 units (working days for one engineer plus agents), medium confidence for slice 1, low for the later slices:

| Part | Days |
|---|---|
| `c-assistant` | 0.75 to 1 |
| `w-title-sources` | 2.25 to 2.75 |
| `w-assistant-core` | 2.25 to 2.75 |
| `w-assistant-ui` | 0.75 to 1 |
| Slice 1a review, fixes, P1, P2, P4 | 1 to 1.25 |
| Slice 1a total | 7 to 8.75 |
| `c-assistant-actions` | 0.25 to 0.5 |
| `w-assistant-actions` | 2 to 2.5 |
| `w-assistant-ui-actions` | 0.75 to 1 |
| Slice 1b review, fixes, P8 | 0.75 to 1 |
| Slice 1b total | 3.75 to 5 |
| Slice 1 total (1a and 1b) | 10.75 to 13.75 |
| Slice 2: `w-proposals`, `w-readers`, review, P5, P6, P11 | 3.75 to 4.75 |
| Slice 3: `w-janitor`, review, P7 | 3.25 to 4 |
| Slice 4: `w-assistant-events`, review | 1.5 to 2 |
| Slice 5: `w-assistant-messages`, review | 0.75 to 1 |
| Slice 6: `w-always`, review | 1.5 to 2 |
| All slices | 21.5 to 27.5 |

At the milestone 5 rate (about 77 build minutes per estimated day, 0042) slice 1a is about 540 to 675 summed agent minutes, slice 1b about 290 to 385, slice 1 about 830 to 1,060 and all slices about 1,655 to 2,120; at the milestone 4 rate (about 32), slice 1 is about 345 to 440 and all slices about 690 to 880. Slice 1 is the largest slice: it carries the title source through every tree writer, the closed folder, the card path of the launch approval, the mark `from_note` with its migration, the rule of known references, and a review cycle for each of 1a and 1b.

## Consequences

Each profile can have one assistant: a Claude session at the top of the tree that starts and organises work across the whole tree on the user's request, while it reads only what the user wrote, what the app computed, and titles whose source the app trusts. Untrusted material reaches a model only in a reader that has no tools and answers in typed fields, which the app checks before the assistant sees enumerations and ids and the user sees the rest in an app-made card. Cleanup is deterministic code with checks against the loss of work, and every cleanup waits for the user until a later slice lets a rule act on its own. The assistant starts fresh every time from a handover the app builds, in a working directory of its own, in the mode `default` under `--restricted`; a former assistant session is never resumed as a plain one; and no other session can message it, reply to it, notify it, type into it or touch its folder. Slice 1a delivers that foundation with a read-only assistant and its own review; slice 1b adds the first actions on top of it. The tree gains a title source on every node and a seal that closes the Assistant folder to everyone but its module, the user's drag and drop included; the caller gains its tool set; the registry gains the tool set `assistant` as an allow-list whose grant takes the set from `assistant_sessions`; `GrantStore` refuses other sessions' grants inside the closed folder; `requireInScope` gains guards; the notice planner gains a filter by source and the message service a recipient exclusion that covers replies; the permission classes gain `assistant.launch`, decided on a held-approval card whose line the app writes; tasks gain the mark `from_note`; and the janitor runs git only through `GuardedGit`.
