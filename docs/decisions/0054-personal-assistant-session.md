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

- `Caller` has a UI member and an MCP member (`core/commands/types.ts:9-11`). A third member fails open at many sites: `CommandRegistry.invoke` refuses an MCP caller a command with `mcp: false` through the test `caller.kind === 'mcp' && !command.mcp` (`core/commands/CommandRegistry.ts:36`), so a third kind would reach every UI-only command, `access_decide` and `hook_approval_answer` included. Other checks of the same shape: `core/inbox/inboxCommands.ts:76`, `core/inbox/taskCommands.ts:213`, `core/browser/BrowserTools.ts:126`, `core/layout/commands.ts:197`, `core/commands/treeCommands.ts:54`, `core/tasks/TaskStartService.ts`.
- The MCP caller carries no tool set; the tool set lives in the grant (`core/mcp/grants.ts`), and `callTool` finds a command only when it is in the session's tool set (`commandForTool`, `core/mcp/tools.ts:33-35`, `inToolSet` in `core/commands/types.ts:17-18`, default `['default', 'worker']`). A command that names no tool set is in no new set: a new tool set is an allow-list from the start. The reviewer is the precedent of a restricted session: tool set `reviewer`, `--tools` with a fixed list, deny rules, `--strict-mcp-config` (`core/review/reviewer/launch.ts`).
- An MCP caller reaches only its folder (`requireInScope`, `core/commands/scope.ts`); the top level is outside every MCP scope. `ui_list_tree` returns titles as stored (`core/commands/treeCommands.ts`). The session commands check the target session's folder the same way (`main/modules/session.ts:259`), `session_send_text` included, so an agent scoped to a folder can type into every idle session within it. A session whose leaf lies at the top level is in no agent's folder, for these commands, messages, leases, inbox items and the browser digest (`folderOf` of the session module).
- `GrantStore.revoke` forgets a session's declared tool set (`core/mcp/grants.ts`). The session module revokes on `session.exited` and on a move of the leaf to the top level (`main/modules/session.ts:217-221`, `:240`), and the next grant falls back to `default` unless the tool set is declared again.
- `messageRelation` (`core/coord/rules.ts:89-100`) gives a task the relation `parent` to the session that started it (`started_by_session`), a swarm agent the relation `swarm_caller` to the swarm's caller, and every sender the relation `scope` to a session within its folder. `MessageNotices` types a notice into an idle recipient, at most once per spacing period.
- `classifyMcp` (`core/permissions/inspector.ts:38-40`) gives a class only to the agent start and merge tools of the `app` server; for the rest the inspector answers `none`.
- `claude --help` lists `--restricted`: it removes the built-in tools that run commands or code, and WebFetch, unless `--tools` names them; it ignores the user, project and local settings files while managed settings and `--settings` apply; it confines the file tools to the working directories and refuses `bypassPermissions`. Print runs with CLI 2.1.358 on 2026-12-24 confirm the removed command tools, the ignored hooks, `env` and `agent` of the settings files, the rules of `--settings` and the confined `Read`. Managed settings, the refusal of `bypassPermissions` and the behaviour in the terminal are the help text's claims; section 11 says which probe checks what.
- `session_create` is no tool ("Agents do not start Claude sessions; the user does.", `main/modules/session.ts:311`); `session_close` has no UI binding and is no tool (`main/modules/session.ts:342`). Agents start work with `task_start` and `swarm_start`, which the class `app.agent_start` asks for (`core/permissions/classTable.ts:94,177`). An agent's task start keeps the agent's permission mode as its cap and refuses bypass (`TaskStartService.agentContext`, `core/tasks/TaskStartService.ts`), and places the task in `input.parentFolderId ?? caller.folderId` after `requireInScope` (`:106-111`).
- A move of a session leaf rescopes the session's MCP grant to the new folder (`main/modules/session.ts:250-266`); a move to the top level revokes it, and a return to a folder gives no new one before the session's next start. A move of a folder into a session's folder adds that folder to the session's reach. A tree move can therefore widen an agent's reach.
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
| Quarantined runs | `runPrint`, `summaryArgs`, `summaryEnv`, `cliResultOf`, the nonce prompt of 0043 and 0053 | readers with typed questions, candidate ids, schemas and a budget; a run in which the CLI attaches no file that the text names; the cost of a run, which `cliResultOf` does not read |
| Material for readers | `GhPullRequestReader`, `readSummaryInput` over a transcript, browser page text for an agent in the tab's folder (0026) | a tab's text for a reader, which has no folder; a Jira reader (section 13, question 1) |
| Approvals | the access broker for agent calls; per-feature inbox cards; the notes proposals with diffs | an approval for the app's own cleanups and for typed suggestions, with an approval mode per rule |
| Cleanup | `removeWorktree`, `tree.remove`, the notes removal guard (`core/commands/removalGuard.ts`, MCP callers only), the swarm cleanup of 0037 section 4.4 | rules, subjects, the time a session ended or a folder became empty, the checks that stop the removal of unmerged or uncommitted work, `headRefOid` and `mergedAt` of a pull request |
| Events | the app bus (`core/events/index.ts`), session, task, swarm, review, inbox and coordination events; `NoticeDelivery` | typed facts for the assistant, a wake rule and a budget |
| Messages | `message_send` with the scope table of 0050 section 5.5 | a scope row for the assistant |
| Preferences | notes with revisions by author, proposals under `review` (0044) | a note the assistant reads only as the user typed or confirmed it |
| Usage | per-session totals in `UsageEngine` (0027), with no figure per day; `usage_pause`, `usage_stop` | a daily estimate guard for the assistant and its readers |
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

"Slice 1" means 1a and 1b together. Order: 1a, then 1b, then 2; slice 3 starts once the contracts of slice 2 (`c-proposals-readers`) are merged, and then runs beside the rest of slice 2. That task defines every proposal kind with its payload and wires the modules of proposals, readers and janitor; `w-proposals` owns the store and every card; `w-janitor` creates cleanup and rule proposals through the store and registers the performers of its kinds, and maintains the required cleanup identity in `core/proposals/{types,schemas}.ts`. Then 4, 5, 6. The order follows the user's suggestion. The proposal store belongs to slice 2, since readers and the janitor need it, and the title sources belong to slice 1a, since the projection depends on them. 1b ships only after the review of 1a finds no major, so no action runs on guards that no review has read.

### 3. Behaviour

#### 3.1 Where the assistant lives and how the user talks to it

- The assistant is off by default. Profile settings has a section "Personal assistant" with a switch, the model, the buttons "Titles the assistant may read…" and "Turn off and remove…", and the budgets of section 3.2 from the slice on that uses them: the readers' model and estimate in slice 2, the assistant's estimate in slice 4. The switch calls `assistant_enable`, which starts a fresh session (section 3.2).
- Enabling creates a folder "Assistant" at the top of the tree (index 0), with the assistant's session leaf "Assistant" and a note leaf "Preferences". The folder, the leaf and the note have the title source `app`. The order: the folder and its seal in one tree operation, then the preferences note through the note service and the sealed handle, then the checks of a start (the login and the working directory), then the session and its leaf through the sealed handle (section 3.2, row "Leaf"). `createSessionWithLeaf` checks the seal of the target folder before it spawns anything, so a `session_create` into the sealed folder refuses and never leaves a running session.
- The Assistant folder is closed. Only the assistant module creates, moves or removes nodes in it, through the handle that `TreeService.seal` gives it (section 6.2). The tree service refuses every other create in it, every move into it, out of it or within it, every move of the folder itself except a reorder among the top-level nodes, and every removal of the folder, its leaf, its note or anything in it, whoever calls: agents, the app's other modules and the user's drag and drop and menus alike. The user's refusal reads "The Assistant folder belongs to the assistant; turn it off or remove it in the assistant's settings". Renames stay open to the user (title source `user`). The seal is a column of the tree (`sealed_by`, section 6.3), so it holds before any module registers and whether the assistant is on or off. At every app start the module also seals again each top-level folder that a row of `assistant_sessions` names (its `folder_id`), so neither an unreadable state file nor a cleared column opens it; the state file's `folderId` counts when a row names it or the folder carries the seal, so a forged state file cannot close a folder of the user. A first enable that stops at the login has made the folder and no row; the module finds that folder by its seal.
- The seal is the choke point of scope. Every MCP caller's scope is the folder of its grant (`caller.folderId`, which `HttpAppMcpServer` takes from the grant), and the scope checks of the app ask `tree.isWithin(node, caller.folderId)` (`core/tree/types.ts:94`), through `requireInScope` or directly: notes (`core/notes/SqliteNoteService.ts`, `noteAccess.ts`), mounts (`core/mounts/SqliteMountService.ts`, `createMountHandlers.ts`), browser tabs (`core/browser/BrowserTools.ts`, `main/modules/browser.ts`), layout bindings (`core/layout/commands.ts`), `session_list` (`main/modules/session.ts:444`), `ui_list_tree` (`core/commands/treeCommands.ts:180`), swarms (`core/swarm/manager/PersistentSwarmManager.ts`), review (`core/review/manager/SwarmReviewFacts.ts` through `main/modules/review.ts`), access (`main/modules/access.ts`), lease holders (`core/coord/InMemoryLeaseService.ts`), messages (`core/coord/rules.ts`, `main/modules/coord.ts`), and the subtree filters written in SQL (`core/inbox/SqliteInboxService.ts`, `core/inbox/SqliteTaskStore.ts`). Folder grants such as lease resources ask whether a session's folder lies within the resource's folder, and only a caller in scope can place a resource there. The Assistant folder sits at the top level and never moves under another folder, nothing moves into it, and `GrantStore` refuses a grant or a rescope into it for every session that is not an assistant session (section 6.2). No other session's scope folder is therefore the folder or an ancestor of a node in it, and every one of these checks answers "out of scope" for that subtree, the direct callers included. For the direct callers and the SQL filters the closed folder is the only layer.
- A second layer stands behind the seal: the scope guard in `requireInScope` (section 6.2), and a refusal in `scoped()` of the session module (`main/modules/session.ts:256-261`) and in the link check of `inbox_ask` (`main/modules/ask.ts:51-53`) of every MCP caller other than the assistant whose target is an assistant session or its leaf. These checks answer from the durable table `assistant_sessions`, so they cover former assistant sessions and hold while the assistant is off.
- Rows of the folder (todo tasks and reminders) are no tree nodes; they follow the seal. An agent cannot create or move one there, since the folder lies outside its scope. `task_move` refuses a destination in a sealed folder, the folder itself or any node in it, for a task from outside it, whoever calls, the user included (`core/inbox/taskCommands.ts:223-243`). A due reminder moves with its task (`core/inbox/SqliteTaskStore.ts:248-262`), so it stays out too, and no command changes the folder of a standalone reminder. `note_make_task` refuses for a note in a sealed folder, because it makes the task in the note's folder from a line that the disk may have written (`core/notes/createNoteHandlers.ts:258-280`). Every task and reminder in the folder therefore holds only what the user typed or the assistant wrote. So `task_list`, `task_update` and the reminder commands need no filter for the assistant, and it sees the tasks of former assistant sessions too. `task_move` and `note_make_task` answer `refused` with the text of `TreeSealedError` and change nothing; both refusals ship with the seal in slice 1a, so slice 1b finds no row that needs a check.
- The user talks to the assistant in its leaf: the Claude terminal, as any session. The leaf header says "Paste nothing you did not write" (section 4); from slice 2 on it goes on with "; ask the assistant to have a reader look at it". The quick bar of 0053 is a second way (slice 1b). Text whose first character after leading spaces is `>` belongs to the local rule `assistant`, whether the assistant is on or off. The rule takes the text as typed, before the bar replaces control characters and applies its limit of 500 characters, and checks the part after `>` with `askTextRefusal` (section 6.2). The field cannot hold a line break, so the bar refuses a paste of several lines behind `>` with the same reason and leaves its text as it is. It answers with a proposal or with the reason of the refusal, and never with a model run; a `>` with nothing after it answers `none` while the user types and its reason on Enter. The field and `quickbar_resolve` take up to 4,000 characters (`QUICKBAR_INPUT_MAX`), so a prompt above 2,000 shows its reason and is not cut; other text keeps the limit of 500 (`QUICKBAR_TEXT_MAX`, checked in the resolver over the cleaned text) and answers `too_long` above it. The preview reads "Ask the assistant: <the text, cleaned, 60 characters>". Enter calls `assistant_ask`, which brings the leaf to the front and types the text into the assistant session as the user's prompt when it is idle (an ask of the user reveals the tab of the leaf, and the keyboard goes back to its position before the bar opens, as after every action of the bar); when it answers `sent: false`, the bar shows the reason. `assistant_ask` stands in no allow-list of the bar, so the model never sees it and a model answer that names it is refused, and `runProposal` runs it only from a proposal of the rule `assistant`.
- What `assistant_ask` types: the user's one line, trimmed, 1 to 2,000 characters. `askTextRefusal` refuses a line break, a character of the `HIDDEN` class of `summaryText.ts`, a text that starts with `!`, `/` or `#`, and a text that holds an `@` ("Type it in the assistant's terminal"), since those start CLI modes or attach a file. The command types through `sendText` of the session service with a typing guard (`core/session/PtySessionService.ts`): first the text, then after a pause of `submitDelayMs` (300 ms) the Enter in a write of its own, as every typed prompt of the app. The guard is `typingRefusal` on the handle of the session module, the rule of every text that the user does not type in the terminal (0043 section 16, `core/session/agentText.ts`): the session is idle, `HeldApprovalBroker.holdsDialog` sees no open dialog, and no subagent runs. It is checked before the text and again before the Enter, and an earlier text on its way refuses too; so the bar's Enter never answers an open launch approval or another dialog. A line that was typed without its Enter lies at the prompt and never goes in together with another one: the next ask whose guard passes presses only that Enter, and its answer says that the earlier line went in and the new one was not sent. Once the user has typed into the terminal after such a line, the app presses and types nothing until the CLI took a prompt or the process ended (`PtySessionService.typeText`). It also refuses a trailing backslash (a new line), an emoji trigger before the last word, and `?` alone (help). Success answers `{ sent: true }`; a refusal answers `{ sent: false, reason }`, and so does an assistant that is off. When the assistant is not offered, the answer is "Not offered yet: checks of Claude in a terminal are open." and the quick bar hint omits the invitation to ask it.
- The context menu of the Assistant folder and of its leaves has "Activity" (the audit view of section 3.12, slice 1b), "Start fresh", "Turn off" and "Turn off and remove…". While the assistant is off, "Turn on" stands in place of "Turn off" and "Start fresh" is disabled. The tree pane writes these entries itself (`renderer/panes/tree/assistantMenu.ts`), since the renderer reads no menu binding of a command.
- One assistant per profile; each profile process has its own (0022 section 2). The state file names the latest session the module started; `assistant_enable` never resumes it and starts a fresh session (section 3.2); while the present session runs, it changes nothing.
- Messages to the assistant are refused and no notice of another service reaches its terminal (section 3.11).

A profile opened in an older development build and then this build can hold a user leaf inside the sealed Assistant folder that only "Turn off and remove" deletes, and sessions launched in that older build leave no writable-directory adders for the assistant directory.

#### 3.2 Lifecycle

| Phase | Behaviour |
|---|---|
| Launch | A PTY session through the session module with the launch contribution of the assistant module (section 6.5): `--restricted`, `--tools ''` (no built-in tool; P1), `--strict-mcp-config` with the app server only (no claude.ai connectors; P2), `--disable-slash-commands`, `--no-chrome`, `--model <alias>` (`sonnet` by default; `haiku`, `sonnet` and `opus` in the settings), and `--append-system-prompt-file` naming the session file `assistant.md`, which holds the app's instructions and the handover (P3). If the TUI does not take the `-file` form, `--append-system-prompt` carries the fixed instructions only, app text with no text of the user, and the instructions tell the assistant to call `assistant_context` first, whose answer then carries the handover: the preferences never go into the arguments, since every process of the user can read a process's arguments, and the preferences hold what the user wrote about their work. The module writes the session file with `writeSessionFile`, so a container provider sees it. Deny rules for every built-in tool name and for `mcp__claude_ai_*` are a second layer, and the contribution closes the channel between sessions itself. Allow rules name every tool of the set except `assistant_launch`, so the reads and the actions of section 5 run without a prompt in the mode `default` and the launch is the one call that asks (section 6.5). Grant: the module allocates the session id (`SessionCreateInput.id`, `core/session/types.ts:65-67`), writes its row of `assistant_sessions` and registers it in `AssistantRegistry` before it calls `SessionService.create` (row "Leaf" says why not `createSessionWithLeaf`). `mcpConfig`, which issues the grant, runs before the launch contributors (`core/session/PtySessionService.ts`), so the grant cannot wait for a declaration: `GrantStore.issue` takes the tool set that `requiredToolSet(sessionId)` names as the grant's own, at every launch, with no declaration and no order to keep, and `declareToolSet` with another set for that session throws (section 6.2). Working directory: `assistantWorkingDirectory(profileId)` (`core/assistant/workingDirectory.ts`), `<home>/.agide-assistant/<profileId>`, which depends on neither `AGIDE_SESSION_CWD` nor `AGIDE_TASK_BASE`: under `AGIDE_SESSION_CWD` every default session shares one directory, and `~/Agide` is the task base, an agent root (`main/modules/session.ts:91`). The module creates it with mode 0700 and passes it as `cwd`. The rule for the app's data directory needs no code of the module: the session service asks it at every launch, also for a session made with `SessionService.create` (`sessionDirectoryRefusal` in `core/session/sessionDirectoryRule.ts`), and refuses a directory in that data under every provider and one that holds it under `srt` and `container`; the assistant's directory lies outside that data. At each start the module refuses to start when the directory holds a file other than those the CLI itself writes there, as P4 records them (a print run writes none, and until the terminal part of P4 has run the list is empty, so a `.DS_Store` of the Finder refuses the start too; the refusal reads "The assistant's folder on disk holds files the app did not make" and names the path), when it lies within a directory that agents may write, and, unless the terminal part of P4 has shown that the CLI loads no `CLAUDE.md` of a parent directory (a print run under `--restricted` loads none), when a `CLAUDE.md` or `CLAUDE.local.md` lies in any ancestor of the directory; the state names the path. The directories that agents may write are the profile's `AgentWritableRegistry` (`host.writable`, `main/modules/session.ts:88-95`), the agent roots and the profile's own entries included. The registry never removes a row (`core/isolation/agentWritable.ts:118`), and the providers add the working directory of every launch they record (`SrtProvider.ts:207-212`, `ContainerProvider.ts:185`, `LocalProvider.ts:122` while the Bash sandbox is on; the session module adds stored sessions' directories at `session.ts:176-186`), the assistant's own launches included. The rows alone do not tell who may write a directory: `insert` records nothing for a directory that a row covers (`agentWritable.ts:224-233`), so a later session in the assistant's directory or below it would leave no trace. Every add therefore writes an adder row for each directory given, covered or not, in every form that counts as the directory (`formsOf`), into a second table (`agent_writable_adders`, section 6.3): the session id for a launch and for a stored session (`addStored` takes all of them in one call, each with its session), and the fixed adder `profile` for an add without a session (the profile's own entries, `extraWritePaths` and a `toolCommand` launch), which counts as no assistant session. A directory behind a link that an agent could have made and that leads out of the set (0040 section 6) gets no adder, apart from the end of such a link where a stored session worked. An adder row that exists is not written again. The adder rows and the directory rows of one add are written in one transaction, so a failed write leaves neither: it refuses a launch, and `add` writes them at a later lookup, with `written()` false until then. The check refuses the start when the working directory lies within, equals or contains an entry of the profile's present source (`agentWritableDirectories`, tested apart from the rows), or when a stored directory row or adder path that contains it, equals it or lies below it has an adder that is no assistant session (rows of `assistant_sessions`), or is a directory row without any adder; a row that only the lookup of host programs reads (`lookup:`, 0040 section 6) has none and refuses too. `AgentWritableRegistry.writableByOthers(path, isAssistantSession)` first reads the profile's present source and writes every pending directory and adder, refuses the start unless `complete()` and `written()` are then true, reads the tables together with the rows and adders retained by this process, refuses when they cannot be read, and answers the paths that refuse, with the forget command when only stored rows refuse (section 6.3); the session module exposes it on `SessionModuleHandle`. Under `local` an agent can write there between the check and the spawn, a limit of section 4. A session under `local` without the Bash sandbox and a session of another profile leave no row here, a stated limit; the check of the files in the directory stands behind it. A directory row written before the adders table existed has no adder, so a home directory that a sandboxed session once had refuses the start until the user forgets the row; the state gives the registry's forget command (`command` of `AssistantBlocked`) for every refusal by stored rows alone, and none while an entry of the profile's present source refuses too (section 6.3). Provider: the profile's provider; with no built-in tool the provider has nothing of the assistant's to confine. The session needs the http hook transport, since the launch approval goes through the held permission request of the app (section 3.4). The session service chooses it in `hookDelivery` (`core/session/PtySessionService.ts`) from the provider, the profile's hook settings and a Bash sandbox flag that may come from the user's `settings.json`, which agents can write. The assistant's launch contributor reads the transport the session service chose, the app's own record of the delivery (`hookTransport` of `HookLaunchContext`, `core/session/PtySessionService.ts`, set at each launch; `core/session/index.ts` does not export the type, so the contributor narrows its context as `core/permissions/launchContributor.ts` does), and refuses the launch when it is not `http`; the state then says "The assistant needs the app's hook connection, which this profile's hook or isolation settings do not give it". A planted sandbox flag can only turn `http` off, which this check refuses. `mcpConfig` starts a session without the app server when the grant throws (`main/modules/session.ts:490-499`) and runs before the contributors, so the assistant's contributor calls `mcp.configFor(sessionId)`, which throws without a grant, and refuses the launch then: no process starts without the app server. The session service replaces the contributor's error with its own and sends no event for the removed session, so the contributor gives its reason to the module before it throws, and the module clears `AssistantRegistry.current` when the create rejects. A refused start has no new leaf, since the leaf is made after the create resolves (a contributor that throws makes `create` fail and remove the session, `core/session/PtySessionService.ts`). Every reason a start is refused is therefore part of the assistant's state (`blocked` with a reason, section 6.2): the settings section shows it, and the previous leaf's header shows it when that leaf exists. Only a "Start fresh" whose checks refuse while the present session runs leaves the state `ready` and gives the reason in its answer (row "Leaf"). The tasks module watches every PTY session for the folder-trust dialog and posts `tasks:trust` for a directory that is not trusted (`main/modules/tasks.ts`), so the first start may wait for the user's answer in the terminal; P4 records whether the dialog shows under `--restricted`. Permission mode: fixed at `default`, as the reviewer's (`core/review/reviewer/launch.ts`): the module creates the session with the app mode `default`, and `buildLaunchArgs` (`core/session/launchArgs.ts`) passes it as `--permission-mode manual` (`cliPermissionMode`; the CLI's choices hold `manual` and no `default`) next to `--setting-sources user`, which it passes for every launch, so the contribution adds no `--permission-mode`; `session_set_mode` refuses every session with a row in `assistant_sessions` ("The assistant runs in the mode "default"; its mode does not change"), and `--restricted` refuses `bypassPermissions` by its help text (P4). The user's Shift+Tab in the terminal changes the mode of the running CLI; the next start is fresh in `default` again, and P8 checks that the launch asks in each mode the CLI offers. Since an agent's mode caps the mode of the tasks it starts, the tasks the assistant starts run in `default` or `plan`; the user raises a task's mode in its leaf as for any session |
| Every start is fresh | `assistant_enable` without a running session, the app start with the switch on, "Start fresh" (`assistant_restart_fresh`) and the user's Resume on the leaf of an ended assistant session start a new session, under the refusals below; `assistant_enable` with a running session answers the present state and changes nothing. The session module hands `session_resume` (`main/modules/session.ts:333-340`) of every session with a row in `assistant_sessions` to the assistant module, the present session and every former one alike, after an app restart too: when the assistant is on, the module starts fresh (and retires the old leaf under the checks of the row "Leaf"); when it is off, the resume refuses with "This is a former assistant session; turn the assistant on to start it fresh". The session module never resumes such a session itself, so a former assistant session never runs with the `default` tool set, the built-in tools or the user settings. While the present assistant runs, a Resume on a former leaf refuses with "The assistant runs in its present leaf", and the assistant module focuses that leaf (`ui_focus_node`) before it refuses; a pane bound to `node.current` moves to the present leaf, and a side or fixed pane can keep the former one, whose header says what the leaf is. An import in place keeps the session id (`core/import/worker/ImportWorker.ts:136`), so a former assistant transcript that 0051 imports that way gets the same hand-off. An import in `fork` mode makes a new id (`core/import/handlers/index.ts:95-98`) whose resume would pass `--resume <assistant id> --fork-session`, so the import handler refuses that mode for a session with a row ("The assistant's transcript is not forked"), and `ImportWorker.adopt` of the target profile refuses it again with `invalid_id`, since another profile's process can queue the row. `isAssistantSession` compares ids case-folded everywhere, as `hasCaseAlias` does (`core/session/adoption.ts`). `assistant_sessions` is per profile: an import into another profile is a plain session there, a stated limit. No launch of the assistant passes `--resume` or `--continue`, and its transcript is never read back. A transcript is agent-writable under `local` and `srt` (the profile's Claude folder is in `sessionWriteAllowances`), a resumed session keeps its recorded system prompt (`--system-prompt-snapshot`), and a transcript grows without end; a fresh start avoids all of these, and new instructions apply at once. The durable state lives in the app and in the preferences note |
| Handover | App text in the session file `assistant.md`, after the instructions: the preferences text at its trusted revision (section 3.6), the Assistant folder's id, the proposals of the assistant (origin `assistant`) in the states `pending` and `approved` by id, kind and state (slice 2), the enabled janitor rules as `janitor_rules` answers them, with ids and enumerations only (slice 3), the latest audit summaries in the form without titles (section 3.12) and nothing else of the audit rows (slice 1b), and the counts of `assistant_digest` (slice 4). The app builds it from typed state under the rules of the projection, so it holds no untrusted text (the taint test covers it); no model writes it. It sits in the system prompt, so no turn runs until the user types or a wake line arrives (slice 4) |
| Leaf | A fresh session gets a new leaf "Assistant" (title source `app`) at the previous leaf's index in the Assistant folder, through the module's sealed handle. `createSessionWithLeaf` (`main/modules/session.ts:280-293`) makes its leaf on the plain tree after the spawn, which the seal refuses, so the module calls `SessionService.create` and then `SealedTree.createLeaf`; the session module's `tree.node_created` listener (`session.ts:223-230`) pairs that leaf with the session, as it does for swarm agents (0038). This needs no change to `SessionWithLeafInput`, and an optional leaf creator on it would put a function into an input the commands share. When the leaf cannot be made, the module closes the session. "Start fresh" checks the login and the working directory while the present session runs, so a refusal leaves it running and the command answers `refused` with the reason; then the module clears `AssistantRegistry.current`, remembers the session being stopped, stops it and creates the new one. A rejected stop keeps that identity until the session exits or disappears; every start and Turn off retries it before proceeding. The state and `assistant.changed` report `blocked` with `stop_failed`: "The app could not stop the assistant's session, so that session runs on". Try again retries the stop before launching. After the new leaf exists the module discovers leaves in its folders by the assistant session row of their `surfaceId`, including leaves without a stored pointer, and retires those leaves, the previous leaf and the leaves named by rows without `retired_at`, leaving out the new session: it closes the session and removes the leaf, only when the leaf lies in the Assistant folder, is a Claude session leaf, and its session is one the module started (a row of `assistant_sessions`, section 6.3). A leaf that fails a check stays, its row stays, and its own header says that it is of an earlier session and why it stays (`unretired` of `AssistantStateView`), with a button that shows the present leaf; its Resume follows the row "Every start is fresh". The transcript of a retired session stays in the Claude folder, where 0051 can import it for the user to read. `AssistantRegistry.current` is only the session the module started in this app process; the state file's `sessionId` serves only to find the previous leaf |
| App start | The module seals the folders of section 3.1 whether the assistant is on or off. When enabled, it checks the login (`checkClaudeLogin`) and starts fresh. The window does not wait for this start; starts, stops and a Resume run one after the other, so a command that arrives meanwhile starts no second session beside it. The user cannot remove the leaf or the folder (section 3.1); "Turn off and remove" is the user's way to remove them |
| Login missing or expired | No start; the state is `signed_out`, and the settings section, with the previous leaf's header when that leaf exists, says "Sign in to Claude to use the assistant" with a button that opens the setup step `login` (0052) and a button "Try again", which calls `assistant_enable`. The module starts fresh on the next `setup.changed` whose login step is `done`. A profile that uses the sign-ins of the environment has no setup steps and gets no such event: its user signs in with the CLI and presses "Try again". So each call that goes on to a fresh start checks the login again, also from `signed_out` and `blocked`. The state `blocked` has the same button "Try again". When `enabled` is false, this retries `assistant_disable`; settings disable Turn on and the tree offers the stop retry. A successful start retry in the leaf header and Turn on in the tree focus the returned leaf. A former leaf tells the user to turn the assistant on in Profile settings while it is off |
| Login check unanswered | Without a running assistant, the state is `blocked` with `login_check`. The message says that the Claude sign-in check had no answer and offers Try again. A running assistant keeps its ready state when a replacement start cannot check the login. A positive setup login check permits a retry |
| Offline or API errors | The CLI shows them in the terminal. Wake lines (slice 4) wait for the next idle state and coalesce, so an offline stretch gives one line |
| Context growth | The CLI compacts its own context within a run. "Start fresh" gives a new session with the handover at any time. Automatic rotation is not in these slices; P10 tells whether it is needed |
| Usage and budget (0019, 0027) | The assistant is a session: its usage shows in the ranking and the heat markers. The PTY has no CLI budget, so the app keeps daily estimates over the local day. Readers (slice 2): `readers.dailyUsd` (default 1.00) bounds the sum of `reader_runs.cost_usd`, booked and corrected as section 3.7 says; above it, readers are refused with `limit_reached`. The assistant (slice 4, with the wake lines, its first use): `assistant.dailyUsd` (default 3.00) bounds the cost of its sessions in a day. `sessionTotals` of `UsageEngine` gives one total per session and no day, so the module keeps the daily share in the table `assistant_spend` (section 6.3): today's row of a session is its total minus its rows of earlier days, written at each check (once a minute and at each new fact) when the figure or the day changed, and at the session's exit, behind the agents module, which reads the final cost of the transcript there. A session with tokens and without a cost figure counts as 0, and the state says that the estimate is incomplete. Above this estimate the state is `over_budget`, no wake line is sent, and readers are refused with `limit_reached`. A status item "The assistant reached its daily estimate" posts when a booking crosses the estimate, with one open item a day. The user's own typing is never blocked |
| Turn off | `assistant_disable` stops the process (`usage_stop` semantics: the session stays, exited) and writes `enabled: false`; the folder, the leaf and the note stay, closed. A failed state write does not prevent the stop; the command reports the write error after stopping and the displayed enable flag agrees with storage. Turning it on again starts fresh and retires the exited leaf. "Turn off and remove" (`assistant_disable { remove: true }`) asks first, naming the preferences note that goes with the folder, then removes the folder and what lies in it through the module's handle; the rows of `assistant_sessions` stay, so a former session's id keeps its hand-off to the assistant module and is never resumed as a plain session |

At app quit the lifecycle ends before its contributor, scope guard, commands and listeners are removed; a failed stop is logged and the other modules dispose. A durable assistant session that is not current refuses launch. A failed close can be retried; simultaneous closes share cleanup. A failed stop that ends by itself clears its blocked state. Startup retains trusted preferences whose note is absent until explicit recovery or removal. Folder discovery checks session membership before reading row folders, and note saves do not read the whole assistant view. The state view supplies the durable folder even when the state file is unreadable.

The parent check excludes the home’s `.claude`: the CLI treats it as the default profile’s Claude folder, covered by its row in section 4 and P4, so a user’s instructions there permit a start. Both lexical and resolved paths are checked. An unreadable writer registry refuses with `launch_failed` and logs the cause.

Preferences identity is checked before Enable's running-session shortcut. A missing note, a moved note, an invalid leaf or ambiguous initial setup blocks with `preferences_missing`, `preferences_moved`, `preferences_leaf` or `preferences_setup`. The lifecycle queue ends an invalid running assistant. Restoring the original id with its original valid leaf and folder permits startup with its trust history; restoring under a new id creates an ordinary note.

With no recorded id, automatic setup inspects the whole sealed folder. Only the app's initial inline-note shape, app-authored metadata, matching surface id and absence of trusted rows qualify. Byte-equal starter text can be reused. Changed text and an orphan initial leaf are preserved beside a new starter. Ambiguous contents require the recovery action; no title search chooses a target.

The header and settings problem offer "Make a new preferences note" through UI-only `assistant_preferences_make`. Inside the lifecycle queue it refuses a stale button if the original identity is valid, stops the current session, creates an untrusted inline starter, rechecks its bytes and revision, and journals the identity transfer with only the starter trusted. It preserves settings, enabled state and every old note/leaf, and resumes ordinary startup when enabled. Failure leaves recovery retryable. First setup uses the same durable handoff.

#### 3.3 What the assistant sees

Trusted preferences in `assistant_preferences` and the handover remove the same invisible Unicode characters as trusted titles, keeping line breaks and tabs and the preferences length limit.

The assistant's read commands return a projection of the app's state that holds no untrusted text (section 4). For a node:

- the id, the parent, the kind, the order, the surface type, the project flag;
- the title only when its title source is `user`, `app` or `assistant`, cleaned as below; else `title: null` and an app-made `descriptor` such as "Claude session · acme/api#42 review · idle 2 h" or "Browser tab · GitHub pull request acme/api#42", which names a service by a fixed label of its `ServiceId` and never by the host of an address;
- for a session leaf: the session id, status and the time of its last change, permission mode, launch path, created time, whether the assistant started it, and the counts of open approval and input items;
- for a task folder: the source kind, the reference when it is a pull request or a Jira key (normalised, with the owner and the repository in lower case as in the label keys; re-parsed by `parseTaskSource`, under the rule of known references below), whether a worktree exists, who started it (`user`, `agent`, `assistant`);
- the session labels of 0051 (reference, relation) that the user added; the stored values of `addedBy` are `user`, `pr_link`, `agent` and `scan` (`core/import/types.ts:74`). The projection shows a label only when `addedBy` is `user`: a label from a transcript scan (`scan`), from a transcript's `pr-link` record (`pr_link`) or from an agent's `session_label_add` (`agent`) is safe as syntax but an agent chose what it names, so the projection treats it as `external` and withholds it, and descriptors use only the labels shown;
- for a browser tab: the service id and the object that `core/browser/recognize.ts` finds in the URL, when that object is a pull request or an issue of the service `jira` and re-parses as such (`parseTaskSource` takes a GitHub issue for a pull request, so the object's kind decides), under the rule of known references; no title, no other URL.

Sources. The projection is synchronous: the module gathers what it reads into `ProjectionFacts` (section 6.2) before each call. A tab's URL is the one that `browser_tab_state` answers for its leaf, the project flag is the column `is_project` of `tree_nodes`, and the start of a task, its starter and the references of the user's own starts come from `task_starts` through `TasksService`. A descriptor is built from the node and these facts alone.

Shown titles. A name that the user copies from a page can hold characters that nobody sees and that spell words to a model, and the title that the user makes of it is trusted. `assistantTitle` (`core/assistant/projection.ts`) therefore puts a title on one line, with single spaces, and removes control characters, format characters (bidirectional controls, zero-width characters and Unicode tag characters among them), variation selectors, every other code point that Unicode draws as nothing, lone surrogates, and the letters that look blank (the Hangul fillers, the Khmer inherent vowels, the blank braille cell). It removes them and leaves no escape, since a model reads an escape as well as the character. The letters of every script stay with their combining marks, and emoji stay; an emoji loses its variation selector, joined emoji stand side by side, and a word of Persian loses its zero-width non-joiner. The assistant reads at most 200 characters of a title, the `…` of a cut included, and a cut never falls inside a character. A title of which nothing is left is `null`, as a withheld one. The tree keeps the title as stored. No other text of the user is in the projection: references are rebuilt from their parsed parts, relations and services are enumerations.

Known references. A reference re-parses, yet an agent or a page chooses it, and a repository name holds up to about 100 characters of letters, digits, `.`, `_` and `-`, enough for hyphenated words. The projection therefore shows a reference only when it names something the user started work on, as the app recorded it: a pull request of an `owner/repo` that appears in the `source_ref` of a `task_starts` row with `source_kind` `pull-request` and `started_by` `user` (the UI caller's start; an agent's or the assistant's start records `agent`, `core/tasks/TaskStartStore.ts:45,53-70`), or a Jira key whose project key appears in such a row of kind `jira`. The repository paths of `task_repositories` (`TaskStartStore.ts:95-99`, which hold agents' starts too) and the `origin` URL in a repository's git configuration, which agents can write, are never a source. Any other reference reaches the assistant as `refHash`, `ref_` and the first 8 hexadecimal characters of the SHA-256 of the normalised reference, which tells references apart and names nothing; the user sees the reference itself in the tree and in cards. The rule covers every place a reference reaches the assistant: nodes, labels, tabs, descriptors, event facts (slice 4) and the `refs` of a `page_refs` reader and the page a reader read (slice 2).

Known origins. An inbox item's `origin` can carry text from the session side: `HookItemMapper` builds `hook:Notification:<type>` from the hook payload (`core/inbox/HookItemMapper.ts:448`). `assistant_inbox` therefore maps every origin onto `KNOWN_ORIGINS` (`core/assistant/projection.ts`) and gives `other` for the rest: `setup`, `usage`, `tasks:agent_cap`, `tasks:trust`, `coord:wait`, `coord:floor`, `janitor:<subject>` for the subjects of section 3.8, the module's own `assistant:suggestion`, `assistant:rule` and `assistant:budget` (in the list from slice 1a on), `hook:PermissionRequest`, `hook:Stop`, `hook:StopFailure`, `hook:SubagentStop`, `hook:SessionEnd`, `hook:Notification:idle_prompt`, `hook:Notification:permission_prompt`, `hook:Notification:elicitation_dialog`, `hook:Notification:auth_storage_failure`, `hooks:terminal_dialog`, `hooks:terminal_dialog_other`, `hooks:mode_bypass`, `gate:deny`, `gate:sandbox`, `gate:notify`, `mcp:inbox_post`, `mcp:inbox_ask`, `access:request`, `browser:approval`, `browser:extension`, `browser:other`, `app:mounts`, `app:notes`, `review:policy`, `review:capture`, `review:changeset`, `review:repo`, `review:base`, `review:base_no_tests`, `reminder`, `schedule`, `swarm`, `swarm:can_use_tool`. A known origin says who posted the item; its stored message stays withheld unless a line template rebuilds it.

`assistant_context` gives the node the user has focused (`node.current`) and `node.secondary`, so "this one" works for nodes whose titles the assistant cannot read. To find a node by an agent-given title, the assistant asks a reader (slice 2, question `locate`).

#### 3.4 Launching sessions (slice 1b)

`assistant_launch` starts a task or a swarm where the assistant chooses, with the rules of an agent's start. Its input is an object with the one field `launch`, which is a union of the two kinds: the input of a tool must be an object schema (`core/commands/jsonSchema.ts:7-11`). Each kind reuses the schema of its command, so a bound or a default has one home.

- `kind: 'task'`: a `source` (a pull request, a Jira key, or a prompt the assistant writes from the user's request), an optional `instruction`, `parentFolderId` (a folder of the tree), optional `repoPath`, `base` and `permissionMode`. The schema is `taskStartInputSchema` (`core/tasks/types.ts:16-26`) without `confirmBypassPermissions` and with `parentFolderId` required.
- `kind: 'swarm'`: the `definition` of `swarm_start` (`swarmDefinitionSchema`, `core/swarm/definition.ts:57-87`) and `parentFolderId`; `bypass` is no field of the launch. The swarm's caller is the assistant; it cannot steer the swarm (`swarm_send` and `swarm_results` are not in its tool set), and the swarm's approvals stay the user's.
- The start: `assistantLaunch` checks that the parent is a folder and lies outside every folder the app owns (section 3.5: the Assistant folder, the setup folder, swarm folders, task folders), then invokes `task_start` or `swarm_start` through the registry with a derived caller `{ kind: 'mcp', sessionId: <assistant>, folderId: <parentFolderId>, toolSet: 'assistant' }`. `task_start` applies everything it applies to an agent: the mode cap of the assistant's stored mode (`default` at each start; `plan` while the user has put its terminal into plan mode, since `SessionModeSource` stores a stricter reported mode, `core/hooks/mode/SessionModeSource.ts:79-83`), no bypass, a `repoPath` only from the repositories the user has used, the cap of app-started agents, and the start record with `started_by_session`. `swarm_start` lowers each agent's mode to the assistant's and checks the repository against task starts and earlier swarms. Top-level placement is not offered: the assistant creates a folder first (section 3.5).
- The derived `Caller.startRefusal` checks the current assistant, the class, the parent, the mode, the repository and the card revision again after the waits of a start. `task_start` asks it before it makes the folder, and again right before it starts the session, with no wait between the two, since the working copy and the repository's `CLAUDE.md` take time. A refusal there gives the code of what changed, and the start takes the folder and the working copy back. `swarm_start` asks it after the check of the definition, before it makes the folder. `ctx.signal` is checked before taking approval and in each of these looks, and it goes on to the start command. `task_start` takes back the session, the folder and the working copy when the call ends before the start is recorded, and goes on after that; `swarm_start` checks the signal up to the creation of its folder and goes on after that. A stopped start answers `cancelled` with a refused audit row; an abort after the start has answered changes nothing.
- `session_create` stays the user's: a prompt source of `task_start` gives the same session in a folder of its own.
- Approval: the ask rule of the class `assistant.launch` (default `approve`) names `mcp__app__assistant_launch`, and `classifyMcp` maps the tool to the class, so the inspector answers `ask` for every launch. The user can set the class to another mode in the profile's outward settings (0028 section 2) without changing `app.agent_start` for other agents.
- Where the user decides: on an approval card that the app writes. The CLI's own dialog shows the model's raw input, in which `parentFolderId` is an opaque id, and the inspector runs as a separate command over the gate file (`inspect.js`) and sees neither the tree nor the registry; neither can show the user what the launch does. The held permission request of 0043 can: the CLI raises a `PermissionRequest` for the ask, the http hook transport (required for the assistant, section 3.2) delivers it to `HeldApprovalBroker` (`core/hooks/approvals/HeldApprovalBroker.ts`), which holds it until the user answers on the card, and `HookItemMapper.permissionRequested` (`core/inbox/HookItemMapper.ts:260-285`) posts that card. For `mcp__app__assistant_launch` of an assistant session the mapper takes the text of the card from `launchReason(launch, target)` through the launcher’s `reason(sessionId, toolName, input)` (`core/assistant/launch.ts`), which the assistant module registers. The card shows in the inbox, and the leaf header of the assistant links to it. The inspector gains the mapping of the tool to its class (section 6.4) and nothing else.
- What the card shows: `launchReason` runs in the app process, answers at once and builds an `AppLine` (section 6.2) from the validated input and trusted facts only. Its line names the kind and the target ("Start a task in Reviews › acme/api"). An item's message holds 140 characters, so everything else stands in facts, each whole: the path of the target folder from trusted titles, or the descriptor with the first eight characters of the id and who named it for any other title ("Folder 3f2a9c1e (named by an agent)"), the parts joined with ` › ` and a `›` in a title shown as `>`, the reference as re-parsed by `parseTaskSource`, with the site of a Jira address, the permission mode the work starts in (`permissionMode`, else the assistant's stored mode), and the repository path and the base when they are named; each base is a literal. Below the facts the card shows, in full, the words the assistant wrote that the started work receives, each as a quoted block whose label says that the assistant wrote it: for a task the prompt, or the `instruction` that `composePrompt` puts into the task's prompt (`core/tasks/promptComposer.ts:135-141`), or the note that the default instruction of the source kind applies; for a swarm the goal and every agent's prompt. The card cuts nothing: a long block scrolls, and the bounds of the input schema limit it. Every quoted block shows its character count and the hint "Scroll in the block to read all of it." A character of the `HIDDEN` class other than a line feed or a tab shows as a visible `\u{...}` escape. The raw input stays in the card's Details (`renderer/panes/inbox/ItemCard.tsx:62,124-129`), closed and marked as agent text. An input that fails validation, or whose `parentFolderId` names no folder, gets the line "The assistant asks to start work with an input the app cannot read; deny it", with no facts and no quotes.
- Facts of a task about its text: a source that is a prompt drops an `instruction` (`composePrompt` leaves it out), and the card says so. The fact of the base says when the task does not use it (a pull request, or no repository), and a pull request without a repository path has the fact that the app looks for its local repository. An instruction of spaces only counts as none. The task quote is `cleanText` of the prompt or trimmed instruction, matching `composePrompt`; when cleaning changes more than line endings, Attention says "The app removes hidden characters and escape sequences from this text; below stands what the task gets". A nonempty instruction that cleans to nothing gives an empty instruction, without a default, and the card says so; an empty cleaned prompt is refused as `invalid_source`. The length fact counts cleaned text. Swarm prompts keep their visible escapes. When a pre-check would refuse the launch, the card of either kind says so with the text of the code; the approval stays possible, and the launch then answers that code. `composePrompt` also cuts the whole prompt, repository guidance included, at `PROMPT_CAP` (9,000 characters), so for a prompt or instruction above 3,000 characters the card says that the task may not receive its end.
- Facts of a swarm: the path of the target folder, the repository path and base, the total budget and the wall clock limit, the highest tier, the failure policy, `messaging` when it is `swarm`, and the `purpose` when there is one; per agent its name, role, stage, workspace kind, tier and effort (as the swarm manager resolves them), owned paths, the mode it starts in (the strictest of the agent's, the swarm's and the assistant's stored mode), the agents whose results it gets, its tools (the available ones, or that it has the default tools of the CLI when the list is left out or contains `default`, followed by the other names; the refused rules; whether the app refuses changes of files), and its limits (the dollars and turns for each message, its own or those that the manager gives it), with a marked fact for `connectors: true` ("has your connectors") and for `mayStartSwarms: true` ("may start swarms"). The values are those after the defaults of the schema.
- The card approval: with the class at `approve` or `draft`, the handler of `assistant_launch` calls `assistantLaunch` only after a card approval of that very request. It builds the `AppLine` of the launch again and asks the broker with `takeCardApproval(sessionId, 'mcp__app__assistant_launch', ctx.rawInput, cardRevision(line))`. A handler gets the parsed input, trimmed and filled in, so `CommandRegistry.invoke` also puts the input as it received it into `CommandContext.rawInput`, and the hash (`requestHash` over the whole input with sorted keys, `core/inbox/itemText.ts:24-36`) covers the arguments the CLI sent and the hook saw. Each request has a card of its own, also while an equal one waits (0043 section 4.2). One click gives one approval: `answer()` with `allow` settles the request of that card and records a single approval for the request hash and the revision of the card. The revision (`cardRevision`, `core/inbox/itemText.ts`) is a hash over the line, the facts and the quotes. It stands in the item's payload, and the card sends the one that the user read with an allow (`hook_approval_answer { itemId, behavior: 'allow', revision }`). `answer()` refuses an allow whose revision is not that of the item, settles nothing and says that the card changed. The app posts a held card once and under a key of its own, so nothing in the app changes an open one; the comparison is a safeguard, and with it the card asks the user to read it again before "Allow once" works. `takeCardApproval` gives it once, so the other calls end as `not_approved`. An approval of another revision does not count and stays, and the call answers `not_approved`, so a launch starts only what the card showed when the user allowed it: the place, the mode and every other fact. An approval that no call has taken is dropped when the wait time of its request has passed since the answer, at the end of the turn (`Stop`, `StopFailure`) and at the next `UserPromptSubmit` that is not the result of a background agent (`<task-notification>`).
- An allow typed in the CLI's dialog, during the hold, once the wait limit has handed the decision back to it, or for a request that raised no card, gives no card approval and ends the call as `not_approved`, so the user never decides on an opaque id. For the class `assistant.launch` the card's wait line therefore ends with "then ask the assistant again", and the reminder at the limit says "Deny the dialog in the assistant's terminal and ask again; a launch starts only from its card." (`core/hooks/approvals/heldItem.ts:22-28`, `terminalDialogReminder.ts:42-64`). The card of a launch has no button "Open session to answer" (`renderer/panes/inbox/ItemCard.tsx:165-169`), since an answer there starts nothing; for the same reason its notice without a held request and the title of its dismiss button say that nothing starts. It leaves out the block with the item's own folder and session, which are always the assistant's, so "Folder" names the target only. A quoted block that can be longer than its frame says how many characters it has.
- An approved suggestion (section 3.9): its performer calls `assistantLaunch` directly, since `proposal_decide` is the user's approval there. No other code does.
- The modes of the class: in the mode `default` the CLI asks for every app tool without an allow rule. With the class at `allow` or `notify`, the assistant's contribution adds the allow rule of `assistant_launch` at the next start, and the handler skips the card approval; `draft` acts as `approve`; `deny` gives the deny rule of the `permissions` contributor. The handler reads the setting at each call, while the rules hold for the life of the process; at `deny` it answers `not_approved` even with a card approval. After a change from `allow` to `approve` the card shows from the next start on, so the text of `not_approved` is "This launch has no valid approval. Ask for it again and approve its card. If no card shows then, use Start fresh." P8 checks the path end to end.
- The tree after the launch: the task's folder and session as `task_start` makes them; the folder's title source is `external` for a pull request title and for a Jira key, and `assistant` for a prompt the assistant wrote.
- The answer holds ids and codes only: `{ status: 'started', folderId, sessionId, leafId, auditId }` (or `swarmId` for a swarm). It never forwards the answer of `task_start` or `swarm_start` as is, since a task's title is a pull request title. An input that fails the schema gets the registry's `invalid_input`, which names the fields and nothing else. Every other failure maps to a fixed code with an app text (`LaunchFailureCode`, section 6.2). `task_start` reports the refusals of an agent's start as `not_allowed` (`core/tasks/TaskStartService.ts`), which its command turns into `invalid_input` with `details.code` (`main/modules/tasks.ts:149-152`; `at_cap` too, and every other `TaskStartError` into `failed` with `details.code`). So `assistantLaunch` checks the launch itself before it invokes the command, and maps what comes back by `details.code`:

| Code | Where it comes from |
|---|---|
| `cancelled` | the call is cancelled before the work starts |
| `assistant_off` | the assistant is off, or the caller is not its present session |
| `parent_refused` | pre-check: the parent is no folder, lies in a folder the app owns, or is unknown |
| `bypass_refused` | pre-check of a task: `permissionMode` is `bypassPermissions` |
| `mode_above_cap` | pre-check of a task: the rank of `permissionMode` (`MODE_RANK`) is above that of the assistant's stored mode |
| `unknown_repository` | pre-check of a task: a `repoPath` outside `task_repositories` |
| `not_approved` | the class is `deny`, no card approval for the request, or the card is out of date (above) |
| `invalid_source` | an empty cleaned prompt, or `details.code` `invalid_source` |
| `source_unreadable` | `details.code` `gh_failed` |
| `gh_not_signed_in` | `details.code` `gh_not_signed_in` |
| `no_repository` | `details.code` `no_repository` |
| `worktree_failed` | `details.code` `git_failed` |
| `agent_cap` | `details.code` `at_cap` |
| `session_failed` | `details.code` `not_allowed` after the pre-checks passed: the session start failed (`TaskStartService.ts`), or the working directory would lie in the app's data (`core/tasks/GitWorkingDirectoryManager.ts:127-129`) |
| `swarm_refused` | any error of `swarm_start` |
| `internal` | anything else |

The pre-check of the parent covers both kinds; those of bypass, the mode and the repository cover a task only, since `swarm_start` has its own and its refusals are `swarm_refused`. The pre-checks of a task repeat what `TaskStartService.agentContext` checks, so they refuse only what `task_start` refuses too and give those refusals their codes; `task_start` keeps every check of its own. The text of `gh`, git, a repository hook or the session module never reaches the assistant; the app log keeps it for the user, as the message of the error that `assistantLaunch` hands to the module's log.
- A task the assistant starts gets no progress paragraph. For an agent's start `TaskStartService` passes `starterSessionId` (`core/tasks/TaskStartService.ts`), and `composePrompt` then tells the task to report its progress to its starter with `message_send` (`progressReportParagraph`, `core/tasks/promptComposer.ts:82-84,134`). Messages to the assistant are refused (section 3.11), so `TaskStartService` leaves `starterSessionId` out when the caller's tool set is `assistant`; the assistant follows its tasks through session facts.
- At the cap of app-started agents, `task_start` posts the alert `tasks:agent_cap` into the chosen parent folder with the assistant's session id, as for any agent; the projection shows it through its line template (section 4).

#### 3.5 Organising the tree (slice 1b)

`assistant_organise` applies a batch of 1 to 20 operations in order. The input schema checks the shape of the batch only; the references and rules of an operation are checked right before it runs, against the tree that the earlier operations left. The first refusal stops the batch and keeps the earlier operations. Each applied operation, and the one that stopped the batch, is one audit entry (section 3.12).

| Operation | Rules |
|---|---|
| `create_folder` `{ parentId, title, index? }` | any parent or the top level, except a folder the app owns and what lies in it (below); title source `assistant` |
| `move` `{ nodeId, parentId, index? }` | refused for the Assistant folder and what lies in it, the setup folder of 0052, the leaf of a setup step wherever it lies (the setup counts the step by the leaf in its own folder), a running swarm's folder and what lies in it, a session leaf to the top level (it would lose its grant), a session leaf at the top level (it has no grant, and a folder gives it one at its next start), a target inside a folder the app owns, and every move that widens a session's reach (below) |
| `rename` `{ nodeId, title }` | any node except the Assistant folder, its leaf and its note; title source `assistant` |

References: wherever an operation takes a node id, `$<n>` names the folder that operation n of the batch created, counted from 0. A reference to a later operation, to one that is no `create_folder`, or with another form answers `invalid_reference`.

Titles: 1 to 60 characters after trimming; refused when they hold a character of the `HIDDEN` class of `summaryText.ts` (control and format characters, line and paragraph separators, variation selectors, and every other code point that Unicode draws as nothing), and when `assistantTitle` (`core/assistant/projection.ts`) finds nothing in them to show.

Folders the app owns: the Assistant folder (its seal), the setup folder (the one whose id the setup service recorded, record 0052 section 4, from `SetupService.folder()`, since `SetupService.status()` also resolves reminders and may move the focus; a folder of the user that holds a step leaf is the user's; only in a profile without a recorded id the folder that held the step leaves at the start counts, `SetupService.findFolder`), every swarm's folder (the rows of `SwarmStore.swarms()`), and every task folder (`TaskStartStore.get(folderId)`). Apart from that case no title and no leaf makes a folder one of these. `appOwnedFolder` takes these answers and compares no title itself. `create_folder` and the target of a `move` are refused inside them; a task folder itself may move, since "put it under Reviews" moves task folders.

No widening: the reach of a session is every node at or below its scope folder (the session's `folderId`), and every folder grant whose folder is the scope folder or lies above it. Lease resources are the one such grant (a resource with a `folderId` serves every session within that folder, `core/coord/InMemoryLeaseService.ts:839-840`); every other check over folders asks whether a node lies within the caller's folder. A moved session leaf changes the scope folder of its session to the target (`main/modules/session.ts:250-266`); a moved folder changes ancestry only. `widensReach` computes the reach of every session from the tree before the move and from the tree as it would be, and refuses the move when one of them gains a node or a grant. Examples:

- a folder moved into the scope folder of a session that did not reach it: refused;
- a session leaf moved to a folder outside its scope folder: refused;
- a session leaf moved down into a folder that has a lease resource: refused;
- a folder with sessions, or one that is a session's scope folder, moved under a folder with a lease resource: refused;
- a move between two folders that the same sessions reach: allowed.

Sessions count whether they run or not, since a started session gets a grant for its folder. A session leaf whose session the session service does not know counts with the folder that holds the leaf. The folder of a task start under way and every swarm folder count too, including an ended swarm whose agents can start again after a message, each as the scope folder of a session that comes later, so neither a move nor an Undo gives that session a wider reach than its card shows. The refusal names the reason and says that the user can make the move by hand. The checks run in the order `invalid_reference`, `not_found`, `parent_not_folder`, `cycle`, `protected`, `leaves_scope`, `widens_reach`, and the first refusal counts. After them the tree refuses a place below its deepest level (`depth_limit`, 0013). The code of the refusal is `protected` for the Assistant folder and for a folder the app owns, `leaves_scope` for a session leaf to the top level, and `widens_reach` for a session leaf at the top level and every other widening move; the other codes of `OrganiseCode` (section 6.2) say what they mean.

No removal: the assistant has no removing operation. Cleanup goes through the janitor and the user's approval (slice 3).

`assistant_focus { nodeId }` shows a node with `ui.focus_node` and `keepKeyboard: true`, leaving the keyboard where the user has it. Task folders include those being filled by `TaskStartService` from creation until the row is stored or the folder is removed; the tasks module exposes `isStartingFolder`, and the assistant checks both it and stored starts. From slice 4 it answers `refused` ("The user did not ask for this turn") and moves nothing in a turn that a wake line started (section 3.10), since the user may be typing in another pane.

#### 3.6 Preferences

The preferences target is the recorded note id, its note/leaf surface identity and its exact sealed Assistant folder. A title, link, position or copied note supplies no identity. The starter is app text with empty headings. The user can edit the note or save it to a file through the notes UI. Lifecycle sets its agent-write mode to `review` after sealing; an explicit `none` setting refuses further proposals during that session.

The notes-owned `PreferencesNotePolicy` facade is shared by handlers and service queues. Assistant initialization installs its implementation before commands and startup, with notes initialization first. Missing or disposed policy refuses protected writes, and retains knowledge of trusted ids and former assistant sessions. Only the current live assistant in its recorded folder can propose on the exact note. The trusted revision must equal the stored revision before the assistant can bypass the edit read gate. This supplies no observation change or read grant and exposes no unconfirmed disk text through edit errors. Apply and session grants cannot authorize a direct assistant write. Other note tools gain no assistant access.

`assistant_preferences` returns cleaned, capped trusted text, its revision, `truncated`, `changedOutside` and a validated optional `noteId`. Invalid identity omits the id. Without a trusted row the text is empty and `changedOutside` is true. Creation and a byte-equal interrupted starter establish initial trust; ordinary enables preserve existing rows. A user save or an explicitly user-accepted agent change advances trust only when it extends the trusted revision consecutively and the synchronous note read matches the event revision. Agent revision authorship alone establishes no acceptance. Disk changes, saves above a disk gap and accepted changes above that gap leave trust unchanged across off/on and restart.

The preferences banner compares the full trusted and stored text with hidden characters visibly escaped, in separate editor models. Confirm sends the editor's displayed revision and is unavailable while loading, saving, holding unsaved edits or showing a conflict. Confirm explicitly closes a trust gap. The comparison excludes unsaved edits; a new outside revision opens it again. The tool answer's cap never clips an acceptance preview.

A save, acceptance or Confirm that advances trust queues the fixed notice "Your preferences changed. Read them with assistant_preferences." with record id `assistant-prefs`, source `assistant` and `contextOnly: true`. It creates no wake and types nothing into the terminal. Initial trust queues no notice.

Recovery follows section 3.2 and uses the pending identity journal of section 6.3. Missing notes keep their trusted rows for exact-id restoration until explicit recovery or folder removal. Recovery preserves old notes and text; explicit folder removal is a separate destructive command and cleans recorded trust even when identity validation fails.

The local-provider limit of 0022 section 7 applies. Checked file writes and watcher revisions cover app-mediated changes and functional file refusal. They provide no transaction across files and SQLite and no protection against a local process rewriting the profile database or state file. A later external file edit is disk text, never the bytes the user accepted. No keyed MAC is built.

#### 3.7 Readers (slice 2)

A reader answers one typed question about one piece of untrusted material and returns a typed result.

| Question | Material the app fetches | Result fields |
|---|---|---|
| `triage` | a pull request (`GhPullRequestReader`: title, body, file names, state) or a browser tab's text; a Jira issue is read from its tab (question 1 of section 13) | `work`: `review`, `fix`, `investigate`, `follow`, `ignore`, `unknown`; `urgency`: `low`, `normal`, `high`; `placement`: an id of the candidate folders or null; `newFolderTitle` and `taskTitle`: bounded strings or null; `launch`: `task` or `none`; `confidence`: `low`, `medium`, `high` |
| `locate` | candidate nodes (ids and their titles, untrusted) and the user's phrase as the assistant passes it | `nodeIds`: at most 5 ids of the candidates; `confidence` |
| `session_state` | a session's transcript through `readSummaryInput` (`core/summary/transcriptInput.ts`) | `state`: `working`, `done`, `blocked`, `needs_user`, `failed`, `unknown`; `next`: `none`, `review`, `merge`, `answer`, `restart`, `close`; `confidence` |
| `page_refs` | a browser tab's text | `refs`: at most 10 strings of at most 300 characters, each of which `parseTaskSource` reads as a pull request or a Jira key; the app keeps only the reference it rebuilds from the parsed parts |

What the assistant may name. `triage` takes a pull request or a tab, `page_refs` a tab, `session_state` a session, and `locate` a phrase of 1 to 200 characters on one line; every other pair is `invalid_input`. A pull request is a text that `parseTaskSource` reads as one, in any repository that the profile's `gh` can read, since only the reader sees its text. A tab is a leaf that the browser module recorded, in any folder. A session is one that the session service knows, in any folder; a session with a row in `assistant_sessions` is `refused`. `candidates` are ids of folders for `triage` and of nodes for `locate`; an id that does not exist is `invalid_input`, and so is, for `triage`, a folder in which `create_folder` is refused (section 3.5), and, for `locate`, the Assistant folder and every node in it. Without `candidates` the app takes the folders or nodes outside the Assistant folder in tree order. For `triage` it leaves out the folders in which `create_folder` is refused. A named list with more than 300 ids is `invalid_input`; the app's own list is cut to 300 entries. Each title is passed through `plainLine` and cut to 80 characters, since a tree title has no length limit; the answer says `truncated: true` when entries or material are cut.

Where a reader runs: a print run through `runPrint` (`core/summary/printRun.ts`) on the host, in the new and empty working directory that `runPrint` makes. The arguments are `readerArgs(model)`: those of `summaryArgs()` in which the values of `--model` and `--max-budget-usd` are replaced (the model from the settings, `haiku` by default, and `0.10`), so each flag appears once, plus `--restricted` and `--disable-slash-commands`. They leave the run no built-in tool, no MCP server, no hook and no settings or memory file of the user (P2, P4 and P11 in print mode). `--no-session-persistence` and `--no-chrome` among them are for a run without a session file and without a browser; no run has checked these two. The environment is `readerEnv(base, claudeConfigDir)`: the variables of `summaryEnv`, with `CLAUDE_CODE_DISABLE_ATTACHMENTS` and `CLAUDE_CODE_DISABLE_FILE_MENTIONS` set to `1` by the readers module itself. The process is `hostToolsProcess(undefined, 'the Claude CLI for assistant readers')`. No isolation provider wraps it: with no tool and no file mention, the model has no action for a provider to confine, and the CLI process talks only to the API, as the summary run does (0043 section 4.7). Wrapping the run in `srt` with the API hosts only is a hardening option (P9).

What the app hands it: the prompt file (0600), which is the standard input of the CLI, holds the fixed instructions of the question, the candidate list as a JSON array of `{ id, title }` inside a nonce-marked data block, the phrase of a `locate` question as a JSON string in a block of its own, the material in another, and the answer format. The material is capped at 60,000 characters (a pull request body and its file names first, then the rest).

File mentions. The CLI attaches a file that the text of a print run names with `@path`, before the model runs, inside a marked block too and whatever `--tools` says; `--restricted` limits this to the working directory (P11). `CLAUDE_CODE_DISABLE_ATTACHMENTS` turns the mentions of files and of agents off; the other variable covers files only. As a second layer the prompt builder replaces every `@` in the titles, the phrase and the material with the full-width sign U+FF20. The CLI's help does not list the switch, so the real-CLI script checks each layer alone on every CLI upgrade.

Tabs. A tab is read through `BrowserService.readerText` (section 6.2), with the rules of an agent's `get_page_text` except the folder check. Observation `off`, a blocked address, a Slack or Discord tab, a tab of another service that shows a page of a Slack or Discord host, and a tab that holds a password or shows an extension's window (0049 section 4.8) answer `not_observable`. The app looks at the observation, the address and the host again after the read. Cookie and sensitive field values are masked, and the read stands in the tab's access log with the assistant's session. The read loads nothing: a tab that has no view, has committed no page or is loading answers `not_loaded`, and the assistant can focus the tab with `assistant_focus` and ask again. The tab's address is compared before and after the read, without the fragment; a difference answers `page_changed`. A crashed page or an open dialog answers `source_unreadable`. The readers never read a tab as the UI caller, for which `BrowserTools` skips every one of these checks.

The app keeps which page it read: the tab's service, and the reference that `recognize` finds in the address when the object is a pull request or an issue of the service `jira` and `parseTaskSource` reads its id as the same kind. Both checks are needed: `parseTaskSource` takes a GitHub issue for a pull request, and an id outside its bounds, which `recognize` does not check, for a prompt. An address that fails either gives no reference. The assistant gets the service and the reference under the rule of known references (section 3.3), so it sees when the tab shows another page than the one it means. A Jira reference is compared without its site, since `task_starts` keeps none: a page on another site whose key belongs to a known project reaches the assistant as that key. A suggestion launches only a reference that the app has, from the pull request input or from the address, and never one of the reader; without one the app sets `launch` to `none`. For a Jira tab the app also keeps the site, the host of the address, since a key alone does not say on which site it stands. The app builds `https://<site>/browse/<key>` from the two (`launchSourceOf`, `core/proposals/launchSource.ts`); when `parseTaskSource` (`core/tasks/parseSource.ts`) does not read the same key and site back, the address gives neither. Only the card of a suggestion shows it, in its fact `Source` (section 3.9), and `reader_result` leaves it out.

Transcripts. The file is found with `locateTranscript` in the directory that `claudeConfigDirOf` gives for the profile's provider, under the session's id and, when no file has it, under its `forkFrom`. `readSummaryInput` reads it with `<Claude folder>/projects` as its second parameter, so that no link leads out of it, and with its own cap of 20,000 characters; its field `cut` is true when text is left out, or when a part of the file is not searched, which gives `truncated`. The run itself uses the profile's login folder, as the summary run does.

What it returns: one JSON object and nothing else, parsed as 0053 section 4.5 does (the envelope through `cliResultOf`, the result text at most 8,192 characters, `JSON.parse` of the whole trimmed text, a strict zod schema per question). The schema bounds every string: 60 characters for a title, 300 for a reference. Then the app checks: every id is in the candidate list it sent; every reference is a pull request or a Jira key for `parseTaskSource`, and the app keeps `owner/repo#n` or the key, built from the parsed parts, since a URL that parses can carry any text in its fragment or its host name; every title passes `readerLine(value)`, which is `summaryTextOf` with the cap of 60 characters (hidden characters become visible escapes) and then `plainLine`, and a title that is empty then counts as null; enumerations only from the schema. A result that fails any step is `bad_output` and nothing of it is kept.

How the assistant sees it: `reader_result` returns a `ReaderView` (section 6.2), which `readerView` builds field by field from the stored row: enumerations, ids, booleans, references, the page that was read, and for each bounded string only that it exists (`hasNewFolderTitle: true`). The strings stay in the app; `ReaderService.suggestion(runId)` gives them to the proposals module and to no command. To use one, the assistant calls `assistant_suggestion_apply { runId, use: [...] }`, which creates a proposal (section 3.9) that the user approves. A failure is a `ReaderFailureCode` with the fixed text of `READER_FAILURE_TEXT`: the message of `gh`, of the page (an open dialog's text among it) and of the CLI goes to no answer. A reader writes no prose: it has no free text field.

Limits: at most 2 runs at a time per profile and 10 queued, and `limit_reached` beyond; 64 KiB of output, beyond which the run ends as `bad_output`; results kept 30 days. A run ends after 60 s, counted from the moment it leaves the queue, so the fetch of the material counts too: the service sets it to `failed` with `timeout` by its own timer. A run that ends while its material is fetched starts no CLI, and its place is free when its fetch has settled. The fetch gets the signal of the run: `gh` ends with it like the CLI, and the read of a tab or a transcript answers at once, since a page that does not answer could hold it. Once the CLI runs, the place is free when `runPrint` settles. The print seam (`hostToolsProcess` in `core/summary/summaryProcess.ts`) has one ending for the time limit, the output limit and an abort: it sends SIGTERM to the child that it started and SIGKILL to the same child two seconds later when it has not ended, and settles when the process has ended, or two seconds after SIGKILL without it. Session summaries, the quick bar and `gh` (`runUntilEnded`) share this ending. A reader and `gh` keep what the program writes after SIGTERM, since the envelope of a stopped run says what it cost; a summary and the quick bar close the output pipes at the stop. An abort removes the prompt file at once. At quit each module ends the started CLIs and waits for them for the two seconds before SIGKILL and one second more at most (`untilStopped`). Turning the assistant off and the end of the session that started a run abort it (`cancelled`); a fresh start ends the session before. The service holds the session of each run in memory, since no later app start needs it. At quit the module ends the fetches and the started CLIs, waits for both within the same limit, and writes no row; a row in `queued` or `running` at app start turns `failed` with `interrupted`.

Budget: `reader_start` writes the row with `cost_usd` 0.10, the budget of a run, and refuses with `limit_reached` when the sum of `cost_usd` over the rows of the local day and this run passes `readers.dailyUsd`. A run counts for the day on which it leaves the queue (`started_at`); while it waits, its amount is reserved for the day of its enqueue. When its turn comes, it reads the settings again: it starts when the runs that have started that day and its own budget stay within the estimate, and else ends as `failed` with `limit_reached`, so the estimate 0 also ends the runs that wait. The sums are compared in whole cents. When the run ends, the envelope's `total_cost_usd` replaces the amount; the readers module reads that field itself, since `cliResultOf` gives the kind and the text only. A run that stops at its budget exits with status 1 and has its envelope on standard output, so the service also reads the `stdout` of the error with which `runPrint` rejects, and answers `budget`. A run without an envelope keeps the 0.10, and a run that the app ends before its CLI has started sets it to 0. The CLI checks its budget after a request, so one request can pass it: the cap of the material is what bounds the cost of a run. The sum lives in the table, so a restart keeps it.

#### 3.8 The janitor (slice 3)

Standing cleanup uses the same checks, queue and recovery rows as approved cards. Recent run names join recent proposal names for ancestor/descendant exclusion. Startup backlog always asks, including after short restarts; only later eligibility may run automatically. Structural content stays protected in both modes. Section 3.13 defines the additional automatic exceptions and durable result delivery.

The janitor is deterministic code in the app. Cleanup rules, previews, sweeps, cards and settings are available without `AGIDE_ASSISTANT`. No rule exists until the user creates one in settings or approves a proposal from the enabled assistant. Every cleanup requires a card approval. The assistant-only rule commands require the assistant session.

Rule:

| Field | Values |
|---|---|
| `subject` | `ended-session`, `finished-task`, `merged-worktree`, `empty-task-folder`, `agent-tab` |
| `folderId` | the folder the rule covers, or null for the whole profile |
| `afterDays` | 1 to 365 |
| `approval` | `ask` by default; `always` only by explicit user grant (slice 6) |
| `enabled` | boolean |
| `createdBy` | `user` or `assistant_proposal` |

Subjects:

| Subject | Matches | Action |
|---|---|---|
| `ended-session` | a session leaf whose session has ended for at least `afterDays`, unless a row of `task_starts` or `swarm_agents` holds the session id | remove the leaf. The session service then closes the session: its row, its summary and its labels go, the user's labels included; its usage rows and its transcript stay, and 0051 can import the transcript while its working directory exists |
| `finished-task` | a task folder whose session has ended for at least `afterDays` | remove the worktree that the start record names, when it exists, and delete its branch when the check Merged passes; then remove the folder |
| `merged-worktree` | a task folder of the source kind `pull-request` whose worktree exists and whose session has ended for at least `afterDays`; the check Merged asks for the merge | remove the worktree and delete the branch; keep the folder |
| `empty-task-folder` | a task folder that has held no child for at least `afterDays` and whose start record names no worktree that exists | remove the folder |
| `agent-tab` | a browser tab leaf whose stored `createdBy` is a session id, when that session has ended for at least `afterDays` | remove the leaf; the browser module closes the tab on `tree.subtree_removed` |

A task folder is a folder of the tree with a row in `task_starts`. A session has ended when its status is `exited` or the session service does not know it. The janitor reads the stored facts through a `TaskStartStore`, a `SqliteTabStore` and a `SwarmStore` of its own over the profile database (`SwarmManager.list` answers at most 20 swarms by default and names no session). It reads `task_starts.session_id` and `tree_nodes.is_project` with queries of its own, since `TaskStartStore.get` finds a row by its folder and `TreeNode` has no project flag.

What stays. A session whose working directory went with a worktree cannot resume, and 0051 cannot import it; its transcript stays in the Claude folder. A task without a repository leaves its directory (`defaultSessionCwd`) on disk. The card says so for each. The todo rows and reminders of a removed folder move to the top level.

What the janitor leaves alone. Swarms have a removal of their own (0037 section 4.4), so it removes no folder, worktree, branch or agent session of a swarm with a row in `swarms`. `merged-worktree` covers a task that started from a pull request; the janitor does not look for a pull request that the agent of another task opened, nor for a worktree on disk whose task folder is gone.

Times. The session store, the tree and the tab store keep no time for the end of a session or for an empty folder, so the janitor keeps it in `janitor_since` (section 6.3). A refresh writes a row with the present time for each session leaf, task folder and agent tab whose session has ended and for each task folder without a child, where the row is missing, and deletes the row where the state does not hold. A `tree.node_moved` to another parent starts the times of the moved subtree again, so a node that comes under a rule by a move stays there for `afterDays` first. The janitor refreshes at start, at each sweep, on every tree event but a rename, and on a `session.status_changed` to or from `exited`, whether or not a rule exists. The time survives a restart and starts again after a resume. When the state began while the app did not run, it counts from the next start. A forward jump of the wall clock can make a rule eligible early while all content checks apply.

One rule per node. A rule covers a node when its `folderId` is null or `tree.isWithin(node, folderId)` holds. A sweep takes the enabled rules in the order of `rank` and posts the card of each before the next. It leaves out every node that a cleanup proposal of the last 7 days names, whatever the state of the proposal, and every node above or below such a node. So no two cards name the same node, and a card that is open, snoozed, dismissed or failed is not repeated within the lifetime of a proposal. A match that one rule keeps is open to the rules after it.

Checks that stop a cleanup. A match that fails any check is kept, and so is one whose check throws. The app checks Protected, Quiet and User content first, then git checks cleanliness, the branch, pushed commits and the merge. The whole-worktree walk and a second ignored listing follow, then the unfinished files and worktree-only refs. The app checks run again before removal preparation. After the recovery row and journal are written, removal opens the worktree with its timeout and repeats the walk and ignored listing. It then reads the unfinished files and refs, HEAD and its branch, hidden index flags and gitlinks again, and checks directory identity before starting removal, with no unrelated wait. `janitor_preview` lists each kept match with the first check that failed in this order; a kept match raises no card:

| Check | Applies to | Kept when |
|---|---|---|
| Clean worktree | `finished-task`, `merged-worktree`, when the worktree exists | one of these, tested in this order: the worktree path is a symbolic link; `git ls-files --stage` lists an entry of mode `160000` (a submodule; the janitor keeps it before `git status` and enters none); `git ls-files -v` marks an entry `S` or with a lower-case letter (its changes do not show in `git status`); `git status --porcelain=v1 -z --untracked-files=all --ignored=matching --ignore-submodules=all` prints an entry that does not start with `!!`, or more than 10,000 entries (the payload stores them). The `!!` entries name what git ignores, such as `.env` or a build folder, where a directory stands for everything in it; it goes with the worktree and the card lists it. A repository found by the walk keeps the worktree |
| On a branch | the same | `git symbolic-ref -q HEAD` in the worktree names no branch (`refs/heads/`); or the worktree's git directory holds `locked` (a locked worktree) or the mark of an unfinished operation: `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge`, `rebase-apply`, `sequencer` or `BISECT_LOG`; or `git rev-parse -q --verify` finds `MERGE_AUTOSTASH`, `CHERRY_PICK_HEAD` or `REVERT_HEAD` (a repository of the format reftable has no file for them); or `git for-each-ref refs/worktree refs/bisect refs/rewritten` prints a line. `worktree remove` drops the commits of a detached head, the autostash of a rebase or a merge and the commits of these refs, since only the worktree's git directory names them |
| Pushed | the same | the head is not the commit the worktree started from (`task_starts.base`), and no remote holds it: for a task of the kind `pull-request` it differs from the pull request's `headRefOid`, for another task no remote-tracking branch contains it (`git branch -r --contains <head>` over the refs as they are; the janitor runs no fetch). An agent can write `refs/remotes`; no commit is lost through that, since the branch stays unless the check Merged passes |
| Merged | `merged-worktree`; in `finished-task` only the deletion of the branch depends on it | the start record is not of the kind `pull-request`; or the read of the pull request fails; or its answer is not `MERGED` with a `mergedAt`, for `merged-worktree` one at least `afterDays` ago; or the head is neither `headRefOid` nor `task_starts.base`; or `HEAD` names another branch than the start record |
| Quiet | every subject | a running session has its leaf or its `folderId` in the subtree; or a session other than the task's, running or not, has its `cwd` at or below the worktree; or an open inbox item of the kind `approval`, `input` or `review`, other than a card of the janitor, names a session, a folder or a node of the subtree; or a swarm with a row in `swarms` has its folder in the subtree, or its repository or the directory of an agent at or below the worktree; or one of these paths lies there: the repository of another task whose folder is in the tree, the repository of a changeset that is neither rejected, superseded nor merged, a mount. Paths are compared as real paths; of a path that does not exist, the part that exists is resolved and the rest stays as it is stored |
| User content | `finished-task`, `empty-task-folder` | the subtree holds a node other than the folder, the leaf of the task's session and browser tab leaves: a note, a mount, another session, a nested folder, whoever put it there; or a lease resource, an inbox view or a janitor rule names a folder of the subtree, since its row goes with the folder |
| Protected | every subject | the node lies in the Assistant folder or the setup folder, or its subtree holds a project folder (`is_project`) or a node the user marked "Keep" |

Leases need no check: a lease ends on `session.exited` (`main/modules/coord.ts`), so a session that does not run holds and waits for none.

Git in worktrees that agents wrote. The janitor runs git on the host in worktrees and repositories whose configuration, hooks and attributes an agent may have written, so every git call of the janitor goes through `GuardedGit` (`core/review/capture/guardedGit.ts`), the runner of the review capture. The janitor passes no environment and no `GitExec` of its own. The start record names the repository and the worktree (`repo_path`, `worktree_path`); only `createWorktree` makes a path that lands in `worktree_path`, so the user's own checkout is never one. `GuardedGit.commonDirOf(repo_path)` gives the common git directory, and `worktreeGitDir(worktree, commonDir)` validates the worktree's git directory. `GuardedGit.open` opens the worktree's git directory with the worktree as `workTree`, for the checks and for removal alike. Each call through `hostGit` lists the effective configuration, including `config.worktree` and conditional includes. The calls on the bound git directory use guarded settings that disable hooks, filters, diff and merge drivers, transports and lazy fetches. This also covers the `git status` that `worktree remove` starts. The directory lookup uses `rev-parse` with the plain-call settings of `hostGit`. The configuration can change between the listing and the call (0040 section 17).

Right before the removal the janitor finds and checks the worktree's git directory anew. The removal is `-c status.showUntrackedFiles=all worktree remove -- <worktree>`, so that git's own check of the files before the deletion sees untracked files whatever the repository configures. Each git process of it, the listings of the guard included, has a time limit of 10 minutes (`timeoutMs` of `open`): git deletes the files itself, and a call that ends halfway requires a fresh check at a later sweep. A removal that git refuses or does not finish ends the match as `failed` with git's reason, and the folder stays. After removal the janitor reads `refs/heads/<branch>` and deletes the branch with `branch -d -- <branch>` through a `GuardedGit` on the common git directory only if its tip equals the head checked at approval. A changed tip keeps the branch. This comparison and deletion are separate calls; the refusal of `branch -d` also protects commits held nowhere else. `branch -d` compares the branch with its upstream, or without one with the head of the main checkout. Without an upstream it refuses a branch whose pull request merged by squash or rebase, and one whose merge commit the user has not pulled; the branch then stays, and the result gives git's reason. The janitor never passes `-D` or `--force`. The guard lists the configuration before it starts either command, so the janitor asks again after that listing (`confirm` of a guarded call): when the app closes or an automatic run loses its rule in that time, the command does not start.

The janitor uses `GuardedGit` for removal; `GitWorkingDirectoryManager.removeWorktree` uses the plain-call settings of `hostGit`. It runs no `git stash list`: stash entries live in the common git directory and survive the removal of a worktree. It runs no `fetch`: the checks read the refs as they are. A guarded call runs no hook, filter or driver of the user and fetches no missing object.

Pull requests. `GhPullRequestReader.readState(source)` runs `gh pr view <n> --repo=github.com/<owner>/<repo> --json state,mergedAt,headRefOid` in the profile's launch environment, with the source that `parseTaskSource` gives for `task_starts.source_ref`. The answer holds no text of the pull request; `state` is `OPEN`, `CLOSED` or `MERGED`, and `mergedAt` is null without a merge (P7). A read is cached for 15 minutes. A sweep makes at most 20 reads, of the pull requests it read longest ago first; a match that needs a read beyond these waits for a later sweep, whatever its subject, and `janitor_preview` lists it as kept by the check Merged. After the first `gh_not_signed_in` the other reads of the sweep count as failed.

When it runs. While an enabled rule exists, the janitor schedules a sweep at start and every thirty minutes. Without one it holds no sweep timer and starts neither git nor `gh`; the refresh of the times reads and writes the database only. `janitor_sweep` asks for a sweep at once. Sweeps run one at a time. Events start no sweep, since every subject needs at least a day; they refresh the times. A new or changed rule shows its present matches, the kept ones with their check, before the user saves it (`janitor_preview`, which looks at that rule alone and at the nodes of recent cards too, and stops at the same match limit as a card).

After the approval the janitor takes the matches one by one, each with a second look. The second look builds the match again with every check, over the subject and the days of the payload and with a fresh `gh` read. A match that fails a check, or whose nodes, `since`, worktree path, identity, branch or ignored files differ from the payload, ends as `skipped`, in the first case with the check. Without a check the card says that the match changed after the card. `reason` holds failure detail, using git's error output when available, and the card shows it as a quote of its own. Check failures use the app's check text, without claiming a particular cause. Git names an ignored directory without its contents. Every look that passes the earlier checks walks the whole worktree with `lstat` and follows no link. Clean worktree fails for a nested `.git` entry, whether a file or directory, or for a directory holding `HEAD` and `objects`. The registered `.git` file at the worktree root is allowed. The walk also refuses a device boundary, a directory without write or search access, an unreadable or disappearing entry, and a walk that exceeds sixty seconds. After approval, an ignored entry with a `ctime` at or later than the payload's `listedAt` also refuses the cleanup; tracked entries have no timestamp comparison. A wall clock set back after a card can hide an ignored-file change from the `ctime` comparison until the clock catches up. The walk compares Git names and disk paths in NFC, checks every entry that shares a normalized name, and refuses cleanup if any listed ignored entry is absent from the walk. After the walk, the ignored listing is read again and compared with the first listing during a check and with the card during removal preparation. Then the worktree goes, and its branch when the card said so and the check Merged passes again; a pull request that merges after the card changes nothing, and the branch stays. Right before `tree.remove`, with no `await` in between, the last look runs Protected, Quiet and User content once more and compares the nodes of the subtree and `since` with the payload, so a folder that moved during the removal stays (its times start again); when it fails, the match ends as `skipped`, the folder stays, and the outcome names what went. A card stays valid when its rule changes or goes, since the user approves the matches it names. Approved cleanups run one after the other.

A removal that stops halfway. Before removal preparation, the janitor writes the canonical path to `janitor_removals` and saves the match as `failed` without a reason in the proposal result. The result records the worktree removal, the branch outcome and the final tree outcome as they finish. A failed journal write before removal clears the recovery row so another attempt can proceed. A completed removal clears the row after its outcome is saved. A refused removal also clears the row when saving its outcome fails; a failure to clear is logged and preserves the saving error. If automatic authority or the final check stops removal, the outcome is `skipped`, carries the final check when present, omits a failure reason and records a removed worktree when the directory is absent. At quit the janitor takes no further match and waits up to five seconds for the one under way; a proposal left `approved` ends as `failed` with `interrupted` at the next start, retaining its saved outcomes. Nothing runs again automatically. The card identifies an interrupted match without a reason as work in progress when the app quit.

Each app start reads `janitor_removals` and holds each recorded path for ten minutes from that start, using a process timer. The row has no deadline and the hold reads no wall clock. A restart during the hold starts the full hold again; expiry removes the row and releases the hold, and a row that cannot be removed keeps the hold for the same time again. The app does not see whether a git process of a crashed app still runs: the hold covers one that ends within these ten minutes. A missing worktree directory needs no hold. Session and swarm-agent launches, including resumes, pass through the launch contributor and receive its held text while the hold applies. Recent cleanup cards keep their nodes out of a sweep for seven days. A task folder whose worktree is gone can match after that interval, and its branch stays. A partial removal proves neither cleanliness nor a change at the next check. Looks and sweeps check whether the janitor is open after asynchronous work and before further database access; closure prevents late result writes, error rows and database-backed logs.

No session starts in a worktree that goes. The janitor registers a launch contributor (`LaunchContributors.register`, `core/session/launchContributions.ts`), which the session service asks before each spawn, for `create` and for `resume`. It throws for a session whose `cwd` is at or below a worktree on the janitor's list (compared as real paths), so the launch fails with that message. The janitor puts the worktree on the list before the second look and takes it off in a `finally`. A launch that passed the contributor before that has the status `starting`, and the check Quiet counts it as running.

Approval identity. The required `identity` string in a worktree match records the canonical paths, device and inode of the working directory and its registered git directory below `<common>/worktrees/`, with birth time where available. `check` reads it, `sameMatch` compares it and `remove` checks it again before git starts. The approval-time check returns the checked head separately from the stored match.

Every node in `removes` has a title quote on the card. `REMOVED_NODES_MAX` leaves room for the other quote fields; a larger match is kept with `content` in the preview and omitted by the sweep. Only ignored-file names can be shortened with an indication that more follow.

What nobody can prove here. Git does not recheck ignored files or worktree-only refs during removal. A process outside the app can write after the final checks or during the removal call. The checks cannot close that window on a shared filesystem.

The card (approval mode `ask`): one cleanup proposal with its inbox item (section 3.9) per rule and sweep that has a match, with at most 20 matches; the rest come at a later sweep. The item lies in the rule's folder and names no session and no node, since a link into the subtree would fail the check Quiet. `ProposalCardActions` shows the preview that the janitor's performer builds (`CleanupPreview`, section 6.2), and "Keep" sends the id of the line at which it stands. The preview holds per match the action, the titles of the nodes that go, the paths and the branch, as quoted data (a browser tab is marked as one that closes), the check results in app words ("worktree clean, no unpushed commit, pull request merged on 2026-12-21"), what git ignores in the worktree (the first 20 names as quoted data, the count of the rest, and the line that a directory stands for everything in it), and what stays or cannot resume (above). Buttons: "Clean up" for every match on the card; per match "Keep", which writes the node to `janitor_kept` at once, so that no rule asks about it again, and takes the match off the card without a decision on the others; "Later" (the existing snooze). The result holds one outcome per match (`CleanupOutcome`), and for the end state of the proposal (section 3.9) a match counts as done when it is `cleaned` or its worktree went. The settings section lists the kept nodes, and `janitor_unkeep` takes nodes off that list. Under `always` (slice 6) the janitor acts and posts a low-urgency status item that lists what it did. These matches get a card there too: one whose worktree holds files that git ignores, one with a browser tab that has a live view (`hasView`, section 6.2; its page can hold what the user typed), one named by a stored rejected cleanup proposal, work eligible at startup, and one whose cleanup fails.

#### 3.9 Proposals and the approval card (slice 2, extended in slice 3)

`approve_always` is cleanup-only and requires the same displayed revision as approve. Its conditional pending/lifetime claim and synchronous rule grant commit together. Internal `reportCleanup` creates only failed/skipped terminal evidence, invokes no performer and grants no authority. Ended reports have no decision buttons.

A proposal is something the app performs only after the user approves it: a cleanup of the janitor, a rule the assistant proposes, a reader suggestion the assistant wants applied. The access broker of 0043 is the mechanism for an agent's access to a target the user may lift. A proposal grants nothing, so proposals have a store and one card component of their own, and the broker keeps its meaning.

The store keeps for each proposal its kind (`cleanup`, `rule`, `suggestion`), its origin (`janitor` or `assistant`), a typed payload that never changes, the preview that the card shows, its state and its result. `core/proposals/schemas.ts` has a strict schema per kind for the payload, the preview and the result, applied at every write and read. The lines of a cleanup's preview name the nodes of the payload's matches, in their order (`previewFits`): else no proposal is made, and a stored one counts as unreadable, which nobody can approve. A new proposal and its inbox item are written in one transaction, and `holdEvents` of `SqliteInboxService` keeps the inbox events back until the commit. The end of a proposal and the change of its item are one transaction of the same form, whatever ends it: a decision, the 7 days, the performer or the app start. When one of the writes fails, neither stays and no event goes out: a row that stays `approved` ends as `interrupted` at the next app start, and one that stays `pending` goes on waiting. At most 10 proposals of the origin `assistant` are `pending` at a time: the transaction counts them, and `assistant_suggestion_apply` and `janitor_rule_propose` answer `limit_reached` beyond that. The item has the kind `approval`, the origin `janitor:<subject>`, `assistant:rule` or `assistant:suggestion`, `textAuthor: 'app'`, the payload `{ proposalId }`, and as its folder the rule's folder for a cleanup (none for a rule over the whole profile) or the Assistant folder for a proposal of the assistant. It has no session, no linked node and no dedupe key, so no other module closes it and nothing coalesces into it.

```mermaid
flowchart TD
  P["pending"] -->|"the user approves"| A["approved: the app performs it"]
  P -->|"the user rejects it or dismisses the card"| R["rejected"]
  P -->|"7 days pass"| X["expired"]
  P -->|"the user keeps every match of a cleanup"| S["skipped"]
  A -->|"an action failed, the performer threw, or the app stopped"| F["failed"]
  A -->|"else at least one action was done"| D["performed"]
  A -->|"else"| S
```

- Decision. `proposal_decide` is UI only. An approval changes the row from `pending` to `approved` in one conditional update, which checks the 7 days too, and commits it before a performer or an asynchronous check starts. An approval names the `revision` of the card that the user read, a hash over the preview and the payload; without the revision of the row it answers `refused` ("The card changed. Read it again.") and changes nothing. Only the call whose update changed the row performs the proposal; every other call answers the state it finds and performs nothing. The app performs a proposal nowhere else. `approve_always` comes with slice 6 (section 3.13), and a rule under `always` acts in the janitor's sweep without a proposal.
- Changed after the card. Before a suggestion or a rule is performed, the app builds the preview again from the payload and the present state. A difference, such as a renamed or moved target folder or another permission mode, ends the proposal as `skipped` with the code `changed_after_card`. The title and the commits of a pull request are not compared: the user approves work on the reference, as for a direct launch. A launch waits for `gh` before it starts anything, so the performer gives `assistantLaunch` a check of the folder's path, the mode and the assistant session, which runs before the folder of the task is made and again right before its session starts (section 3.4); a difference ends the action as `failed` with `not_approved`, and so does the class `assistant.launch` when the user has set it to `deny`. A cleanup checks each match itself (section 3.8).
- Result. It holds one outcome per action or match and is saved after each one. After a failed action the later actions of a suggestion do not run (`skipped`). What was done stays done, and organise actions keep their undo in the audit. When `preview` or `perform` throws after the approval, the proposal ends as `failed` with the code `internal`; the outcomes that were saved stay, and the error goes to the app log only.
- Interrupted. A row in `approved` at app start turns `failed` with the code `interrupted`. The app may have stopped before, in or after an action, so it repeats nothing and takes nothing back; the card shows the outcomes that were saved and says that the action under way may have run too. The user can ask again through the assistant or do the work by hand.
- The card follows the row. `performed`, `rejected` and `expired` close the item (`approved`, `denied`, `expired`). After `skipped` and `failed` the item stays open and says why, until the user dismisses it, except when the user kept every match, which closes it (`acted`). When the user closes the item while the app performs the proposal, the work goes on; if it ends as `skipped` or `failed`, the store reopens the item as unread (`reopen`, then `markUnread`), and after `performed` the item stays closed. The card of an ended proposal has no decision button, also when the user reopens the item. The dismiss button reads "Dismiss and reject" for a pending proposal, as an access card reads "Dismiss and deny", and "Dismiss" for any other; its tooltip reads "Rejects this proposal and closes the card" or "Closes this card", and no proposal card shows the note that a session waits for the answer. "Snooze" changes the item only. The store listens to the inbox: when the item of a pending proposal is closed, the proposal turns `rejected`, and the same holds at app start for a pending proposal whose item is closed or gone. A timer, the app start and every decision apply the 7 days.
- Keep, for a cleanup only. `proposal_decide` with `keep` and `nodeIds`, each a match of the payload, marks these matches `kept` in the result and hands them to the janitor, which records them (section 3.8), in one transaction with the end of the proposal when no match is left. It approves nothing: the proposal stays `pending` for the other matches and ends as `skipped` when none is left.

Each kind has one performer, which its module registers with `register` (section 6.2): the proposals module for `suggestion`, the janitor for `cleanup` and `rule`. A decision on a kind without a performer answers `refused` and changes nothing.

A suggestion. `assistant_suggestion_apply { runId, use }` takes a `triage` run in the state `done` and the names of the fields to use. The app turns them into a plan of at most one new folder, one launch and one title, and stores the plan as the payload:

| `use` names | Plan |
|---|---|
| `newFolderTitle` | a new folder with that title, in `placement` when it is named too, else at the top level |
| `launch` | a task over the reference that the app read (section 3.7), for a key with a site over the address that `launchSourceOf` builds, so that the task links to the issue, in the new folder, or without one in `placement`; one of the two must be named |
| `taskTitle` | the title of the started task's folder; needs `launch` |
| `placement` | the parent of the new folder or of the task; it never moves an existing node, and alone it is incomplete |

An incomplete plan, and a field that is null or `none` in the result, answer `invalid_input`. `use` with `launch` answers `refused` while the class `assistant.launch` is `deny` (section 3.4), so no card offers a launch that the user's settings forbid. The card shows the facts of a launch card (section 3.4: the path of the target folder, the reference, the permission mode), for a key from a Jira tab the site of that page, and each reader string in a quoted block marked "Suggested by a reader from the pull request text" or "from the page text", never with a label that names the assistant as the author. The facts are those of `launchReason` (`core/assistant/launch.ts`). When the plan names a target folder and that folder is gone or the app owns it, the first fact says that the app will not do this; the top level is a valid parent for a new folder. The line of the card, which is also the message of the item, and the facts hold no word of a reader.

An approved suggestion runs through the code paths of the assistant's own calls, with the present assistant session as the caller and in the audit, whichever assistant session made the proposal, and never as the UI caller. So the user's approval adds no right the assistant lacks. Without a present assistant session the proposal ends as `skipped` with the code `assistant_off`. The actions run in this order:

| Action | Path | Rules | Title source |
|---|---|---|---|
| New folder | `applyOrganise` with a `create_folder` operation | the rules of section 3.5, folders the app owns included | `external` |
| Launch a task | `assistantLaunch` (`core/assistant/launch.ts`), called directly: the approval of the proposal takes the place of the launch card's | the derived caller of section 3.4: the mode cap, no bypass, known repositories, the agent cap, `started_by_session` | as section 3.4 says |
| Task title | `applyOrganise` with a `rename` of the started task's folder | the rules of section 3.5 | `external` |

A reader string that becomes a title keeps the source `external`, so `assistant_tree` withholds it as any untrusted title; the user sees it in the tree and in the card.

The assistant reads the outcome of a rule or a suggestion with `proposal_result`: the state, codes and ids, and no payload, preview, path or error text. It answers `not_found` for a cleanup, as for an unknown id. The store removes the row of an ended proposal, at start and then daily, once its inbox item is gone (done items go after the inbox retention, 0021, default 90 days) and the row is at least 7 days old, since a sweep leaves out what the proposals of the last 7 days name (section 3.8). The row of a rejected cleanup stays as long as the tree holds a node that it names, so that an automatic cleanup of that work asks (section 3.13).

#### 3.10 Events and the digest (slice 4)

The module builds typed facts from app events and keeps them in memory: the newest 200 of the last 24 hours. They belong to the present assistant session: a fresh start begins with none, and none are kept while the assistant is off.

| Fact | From | Fields |
|---|---|---|
| `session_ended` | `session.exited` | session id, exit code or null, id of the session's leaf or null |
| `session_waiting` | an inbox item of the kind `approval` or `input` with a session, in the state `new` or `seen`, created at least 10 minutes ago | item id, item kind, session id |
| `task_started` | `tasks.started` | folder id, source kind, reference (absent for a prompt), started by `user`, `agent` or `assistant` |
| `swarm_changed` | `swarm.changed` | swarm id, state |
| `review_ready` | `review.changed` with the state `awaiting_human` | changeset id, swarm id |
| `janitor_card` (its checkbox in the settings comes with slice 3) | `proposal.changed` for a new cleanup proposal; a "Keep" on an old card repeats `pending` and makes none | proposal id, subject, match count |
| `proposal_decided` | `proposal.changed` for a proposal of the assistant in an end state (section 3.9) | proposal id, state |
| `reader_done` | `reader.done` | run id, state |

- A fact also holds its time, and no other text. A reference re-parses and follows the rule of known references (section 3.3). The `sourceRef` of a task started from a prompt is the first line of that prompt, so it never enters a fact.
- What an event does not carry comes from the services: the leaf from the tree, the starter from `TasksService.startedBy` and `assistant_sessions`, the subject and the match count from the proposal.
- An event that repeats the last state of its swarm, changeset or proposal makes no fact. The assistant's own sessions and their inbox items make none.
- The module looks for waiting items once a minute and makes one fact per item id and assistant session. The age counts from `createdAt`, so a coalesced post does not reset it. An item gives none while it is snoozed.

`assistant_events {}` answers the facts that the session has not read, oldest first, and takes them out of the buffer; `truncated: true` says that the buffer dropped unread ones since the last read, by their number or their age. It does not wait, since a waiting call keeps the assistant in a turn, and it removes a queued wake line. `assistant_digest {}` answers the present state in counts: sessions and open items per folder, sessions by status, open items by kind, pending proposals by kind (`AssistantDigest`, section 6.2), without the Assistant folder and its sessions. The assistant writes the prose for the user from these.

A wake line starts a turn of the assistant without the user. The user chooses the facts that may cause one (`wake.facts`); the list is empty by default, so nothing wakes the assistant until then. `proposal_decided`, `reader_done`, a task that the assistant started and the first `running` of a swarm that it started never wake it, since they follow from its own calls. A wake is due when all of these hold:

- the buffer holds an unread fact of a chosen kind that no notice has announced;
- `wake.minutes` (15) have passed since the last wake, and the local day has fewer than `wake.perDay` (24) wakes; a last wake that lies ahead, after the clock was set back, counts as one of this moment;
- the local time is outside `wake.quiet` (off by default; a `from` later than `to` crosses midnight, and two equal times mean the whole day);
- the daily estimate is not exceeded, and each of its figures is stored. A figure whose write failed is written by the next check, and no wake is due before that.

The module checks this at each new fact, at each idle state of the assistant and once a minute. When a wake is due, it queues the notice "Events wait for the assistant. Read them with assistant_events." (record id `assistant-events`, source `assistant`) with a `guard` (section 6.2):

- The guard passes when a wake is due, the terminal passes the guard of `assistant_ask` (section 3.1: idle, no open dialog, no subagent), the last turn of the process ended in the ordinary way and `inputSincePrompt` is false. A turn ends in the ordinary way when a `Stop` follows its `UserPromptSubmit` and no `StopFailure` comes after it; a process that had no turn passes. A `/clear` can give the CLI a session id that the app does not know, and the app then sees no hook of the turns after it; so after a `/clear`, too, the line waits for a `Stop` that the app received. A compaction changes nothing in this, and a restart begins with a new process. After a line went out the next one waits for a `Stop` as well, so a line that the CLI dropped or that a menu took is not followed by another. The guard refuses until the first check of the minute after the session began, since the CLI can lose keys while it draws its first prompt. A dialog that the user opens follows input of theirs, so `inputSincePrompt` holds the line. A menu that the CLI opens by itself while the session reads as idle is a stated limit (section 12). `sendText` runs it before the text and again before the Enter.
- `PtySessionService.inputSincePrompt(id)` tells that the prompt field may hold an unfinished prompt of the user. Every `session_write` sets it, a mouse click and an arrow key included, and so does a text whose Enter a guard stopped. The service counts the Enters since the last `UserPromptSubmit`: those that the user pressed while the session was idle, and those of the app behind a text of its own. A `UserPromptSubmit` clears the mark when that count is exactly one and the Enter of the user is the last input; so does the `SessionStart` of a `/clear`. Either sets the count to zero. An Enter behind a backslash or an Esc, or inside a paste, adds a line and does not count, nor does an Enter during a turn, whose prompt the CLI queues. The prompt with which a background task returns clears nothing, and a new process starts without the mark. So after a click into the pane the line waits for the user's next prompt, and after two prompts in quick succession or an Enter that picked an entry of a list it waits for one prompt more. A report that the terminal writes by itself is no input and changes nothing. The terminal sends each report in a write of its own, so a write that holds anything else is input. The reports are:
  - a focus report, `ESC [ I` or `ESC [ O`, each time the pane gains or loses the focus;
  - a mouse report of a movement (one for each cell the mouse crosses) or of the wheel: `ESC [ <`, a button code of 32 or more (that of a click is lower), `;`, the column, `;`, the row, and `M` or `m`;
  - an answer to a query in the output, sent again each time a pane opens and replays the output: `ESC [`, an optional `?` or `>`, digits and `;`, and the end `c`, `n`, `R` or `$y`; or a string from `ESC ]` or `ESC P` to `ESC \`.
- The planner keeps a notice with a guard in its queue while the line is on its way, and types nothing else into that session meanwhile. Before the text the planner asks the guard itself and passes over a notice that it refuses, with no hold and no retry timer, so other notices go past it. In the step in which it takes the notice it calls `reserve`, and the module books one wake in `assistant_spend`; without that row no line starts. After `sent: true` the notice leaves the queue and the booking stands. After `sent: false` the booking is taken back; when that write fails it stays, which is the side with fewer wakes. The notice then stays for the next idle state, the next check or the next prompt, which takes it as context and counts no wake. A line whose Enter the guard stopped lies in the prompt; the app presses no Enter for a wake then. When the user submits that line, by the Enter key or by an ask from the quick bar, the facts count as announced and no wake counts; the turn is a wake turn by its prompt.
- Either way of delivery marks the facts as announced. A notice without a guard, so every notice of another session, is delivered as 0043 section 4.4 says.
- The turn of a wake line begins with a `UserPromptSubmit` whose prompt is the line and nothing else, whoever pressed the Enter, and ends with the next one; the module reads both from `session.hook` on the app bus. A payload without a prompt counts as such a turn. In that turn `assistant_focus` is refused (section 3.5), and `assistant_launch` needs a card approval whatever the mode of the class `assistant.launch`; under `allow` and `notify`, where no card shows, it answers `not_approved`. A prompt never changes the number of wakes. A turn whose prompt took the notice as context is the user's.

The daily estimate is the sum of today's rows of `assistant_spend` (section 3.2). While it is above `dailyUsd`, the status is `over_budget` in place of `ready` (every other status stays), the leaf header shows the estimate and the paste line, no wake line goes out, `reader_start` answers `limit_reached`, and a queued run ends with `limit_reached` when its turn comes. The booking that takes the sum above it posts the status item (origin `assistant:budget`). A session with tokens and without a cost figure counts as 0, and `assistant_state` says that the estimate is incomplete. The same table holds the wakes of the day, so a restart does not reset them.

#### 3.11 Messages: never to the assistant (slice 1a), from the assistant (slice 5)

The assistant is never a message recipient, from slice 1a on:

- The exclusion sits where every address resolves: `addressedRecipients` (`core/coord/messages/scope.ts`), which the message service's `send` calls for every address (`core/coord/messages/SqliteMessageService.ts`, `core/coord/InMemoryMessageService.ts`), refuses a recipient that is an assistant session (`MessageFacts.isAssistant`, built in `main/modules/coordFacts.ts` from `assistant_sessions`) for a `session` address, for a swarm address and for a `replyTo`, which otherwise puts the sender of a received message in scope with no relation check (`scope.ts`). The answer is the one of an address out of scope, and no message row is stored. `messageRelation` (`core/coord/rules.ts`) returns no relation for that recipient too, whatever else holds: `parent` (a task it started), `swarm_caller` (an agent of a swarm it started), `scope`, `child`; so `message_peers` never lists it. The exclusion holds from slice 1a, before the assistant sends anything. The scope table of 0050 section 5.5 gains the row "any session to the profile's assistant: refused". `deliverGranted` of both message services (`core/coord/messages/SqliteMessageService.ts`, `core/coord/InMemoryMessageService.ts`) passes by address resolution, stores a delivery the user allowed, and refuses an assistant recipient itself. `peerRelation`, which answers `child` from a granted access after `messageRelation` gave none (`core/coord/messages/scope.ts`), gives no answer for the assistant because `startedTaskNeedsAccess` (`core/coord/rules.ts`) explicitly refuses when either sender or recipient is an assistant.
- The notice planner (`SessionNoticePlanner`) drops every notice for an assistant session whose source is not `assistant` (`NoticeSource` gains `'assistant'`; `Notice.source` is optional, `core/inbox/delivery/types.ts`, and the filter compares `source !== 'assistant'`, so a notice without a source is dropped too), so no ask, access, coordination or message notice types into its terminal and starts a turn. The planner filters where a notice is queued (`enqueue`), so neither the typed line nor the prompt context of `takeContext` holds a dropped notice; its owner gets `onDelivered('failed')`. Only the module's own notices reach it: `assistant-prefs` as context (section 3.6) and, from slice 4, `assistant-events` (section 3.10).
- The closed folder and the refusal in `scoped()` (section 3.1) keep `session_send_text`, `session_get` and the other session commands of every other session off the assistant's session.

From slice 5 the assistant sends, one way:

- `message_send` of 0050 joins the tool set `assistant`; there is no new command. The scope table gains a sender row: the profile's assistant may message every session of the profile that has a leaf, except swarm agents of the role `reviewer`. (A run of the review ladder has no leaf.) For a sender with a row in `assistant_sessions`, `messageRelation` decides by this row alone: after the exclusion of an assistant recipient and before every other relation it answers `scope` or none. The assistant reply branch and both `deliverGranted` methods also require this sender relation. So a reviewer of a swarm that the assistant started stays out, for a `session` address and for a swarm address.
- The receiver reads the message with `message_read` in the data block of 0050. A session whose leaf lies at the top level has no MCP grant (`main/modules/session.ts`), so a message to it is stored, and the session reads it after its next start in a folder. The message services store the fixed sender title "Assistant" for such a sender, not the title of the session.
- Its messages are never trusted. Both message services answer `trusted: false` for such a sender, whatever `coord.trustedSenders` holds, so no message of it carries the trusted line of 0050 section 14, amendment 1. The settings handler also refuses an input whose `trustedSenders` names the leaf of an assistant session ("The assistant cannot be a trusted sender"), before it drops the leaves that do not exist. Its predicate checks the live registry and durable session rows, including former sessions and removed leaves. An unrelated settings edit accepts existing stored trust; read-time enforcement remains decisive.
- Limits of 0050: 30 deliveries per 10 minutes, the unread cap, the coalesced notice. Each send is an audit entry (section 3.12) whose summary holds the validated session or swarm id of the address, or the message id for a reply, without resolving the original message; the subject and the text stand in the Messages tab.
- The assistant's messages show in the Messages tab for the user, as every message does. A receiver cannot reply to the assistant; the assistant learns what happened through session facts (section 3.3), the digest (slice 4) and a `session_state` reader.
- Never: `session_send_text` (it types a prompt), `swarm_send` (the swarm caller's steering), `message_read` and `message_peers` (agent text and titles).

The send uses the existing audit wrapper. A body asking for an action remains agent data; the receiver’s permission gate decides any tool attempt under the receiver’s session identity. The pure gate test proves ask and deny decisions without executing a command or probing a model.

#### 3.12 Audit (slice 1b)

This audit records assistant commands. Deterministic cleanup has its own run journal and inbox reporting; a sweep has no invented assistant session or caller.

Every call of a command of the tool set `assistant` that can change something writes one row, and `assistant_organise` one per operation: each applied operation and the one that stopped the batch. A suggestion performed for the assistant writes the rows of the launch and the operations it runs. A read changes nothing and writes no row: `assistant_context`, `assistant_tree`, `assistant_inbox`, `assistant_preferences`, `task_list` and `reminder_list`; from slice 2 `reader_result` and `proposal_result`, from slice 3 `janitor_rules`, from slice 4 `assistant_events` and `assistant_digest`. The list of reads stands in `core/assistant/commands.ts` and holds all these names from slice 1b on, so no later task edits it; a command that it does not name writes rows. An input that fails its schema is answered by the registry before any handler runs, and writes no row.

A row holds the time, the assistant's session id, the command, a summary in two forms, the outcome with its failure code, and for `assistant_organise` the undo data. The app builds both forms from the validated input. The form of the handover holds ids and enumerations and no title, since a title that the assistant wrote would carry its words into the system prompt of the next session. An id stands in a summary only when it has the form of an app id, a UUID, for a reader run, a proposal and a janitor rule behind its prefix `read_`, `prop_` or `jan_`; any other text that the assistant gave as an id reads "an unknown id", since the assistant chose that text too. The form of the Activity view holds ids, enumerations, and a title only when its title source is `assistant` or `user`, cleaned to 60 characters by `plainLine`; any other title appears as the node id and a label of its source: "title from a reader" for a title that `applyOrganise` gets with the source `external`, else "title from an agent", "title from a page", "title from the app" or "title of unknown origin". A todo task or a reminder that the assistant writes has the title of its input, which is the assistant's own. The row of a launch names the reference as the card does, rebuilt from the parsed parts, also when the address of a tab gave it to a suggestion (section 3.7), and a source that is a prompt reads "a prompt"; the form of the handover gives only the kind of the source, beside the id of the folder. A row of `reader_start` names the question and the source, a pull request as the reference that the app rebuilds from the parsed parts; the phrase of a `locate` question stands in neither form.

The row comes first: it is written as `pending`, with its undo data; then the call or the operation runs; then the row becomes `ok`, `refused` or `failed`. When the first write fails, nothing runs and the call answers `failed`. When the last write fails, the app logs it and the answer of the call stays as it is. A row that is `pending` at the start of the app becomes `failed` with the code `interrupted`. Each operation of a batch commits on its own in the tree service, so an earlier operation and its row stay when a later one is refused.

`assistant_launch` and `assistant_organise` write their own rows. For every other command of the set one wrapper does it, which the assistant module sets on the command registry (`setAssistantCalls`, section 6.2). For the two it only replaces the text of an error that is no `CommandError`; `assistant_organise` calls `requireAssistant` itself, and `assistant_launch` answers `assistant_off` for a session that is not the present one. For the others it calls `requireAssistant`, refuses an own-folder command (section 6.4) when `caller.folderId` is not the registry's Assistant folder, writes the row unless the command is a read, runs the command and finishes the row: a `CommandError` with a code other than `failed` gives `refused`, any other error `failed`. For a launch the codes `assistant_off`, `not_approved` and those of the pre-checks give `refused`. `task_start` and `swarm_start` under the derived caller are not in the set, so the row of the launch stands for them. One job of the wrapper exists from slice 1a on: for an error that is no `CommandError`, thrown by any command of the set, the assistant gets `failed` with the text "The app could not do this; the user finds the reason in the app log", and the app log keeps the message. A `CommandError` passes with its text, which the app's handlers write.

The Activity view lists the rows with filters, the latest first, and reads older ones with `before`, the `auditId` of the last row it holds; `assistant.audit_added` tells it of each write, and the view then reads every row again that it has loaded, page by page from the top, since the end of a row and an undo change it wherever it stands. The handover takes the latest 20 rows in its own form. "Undo" on an organise row acts only when the parts of the node that the operation set are as it left them (`after` in the undo data, section 6.2): for a move the parent, for a rename the title and its title source, for a created folder all three. The index is not compared: the tree keeps sibling orders dense (`core/tree/types.ts:10-11`), so a node placed or removed beside this one changes it. A difference, and a row that is undone already, answers `skipped`. The row stores that an undo begins (`undo_claimed_at`) before the tree changes, in one statement that only the first undo wins, and that it ended (`undone_at`) after it. When the begin cannot be stored, nothing changes. When the tree refuses the undo, the row takes the begin back. When the end is missing, since the app quit or the write failed, the app does not know whether the tree changed: the row offers no Undo, a further one answers `skipped` ("An undo of this row began and the app did not record its end. Look at the tree; the app does not undo this row again."), and the Activity view says the same, also after a restart. So Undo never overwrites a later parent or title, and of several renames of one node, or moves of it between folders, the latest is undone first:

- a move: the node goes back to its previous parent and index, after `widensReach` checks the way back; `skipped` with "Undoing this would let a session reach more than before. Move it by hand." when a session gains a node or grant, and `skipped` when that parent is gone or the tree refuses;
- a rename: the previous title returns with its previous title source, so an undo never turns an agent's title into a trusted one;
- a created folder: the folder is removed when it holds no node, has no project summary, and no row names it: a todo task, a reminder, an inbox view, a lease resource or, from slice 3, a janitor rule. Views, resources and rules would go with the folder, and tasks and reminders would lose it. Otherwise the answer is `skipped` ("The folder is in use").

An interrupted move or rename offers Undo too when neither `undoClaimedAt` nor `undoneAt` is set, since the comparison tells whether it happened; a move within one folder passes it either way, and Undo then sets only the order. An interrupted `create_folder` does not, since its row has no node id. Undo is the user's command (`assistant_audit_undo`, UI only); the assistant has none. Rows are kept for the inbox retention (0021, default 90 days), through `startRetention` (`core/inbox/retention.ts`).

#### 3.13 `always` approvals and learned corrections (slice 6)

- Cleanup rules default to `ask`. Only the user grants `always` in the form or through `approve_always` beside a complete scope disclosure. Either approval requires the displayed revision. Claim and standing grant share one transaction: a missing, disabled or changed rule refuses and rolls both writes back. The displayed matches then use ordinary approved cleanup, including disclosed ignored files. Later rule edits do not revoke that independently approved payload. Legacy cards without complete disclosure offer ordinary approval only.
- Scope edits implicitly reset to ask. A deliberate regrant while changing scope supplies both resulting folder and days. Every successful update and enable/disable increments an internal revision. Automatic controls capture the rule and revision, latch invalidation and check after awaits and immediately before each destructive operation. An edit/revert or off/on cannot revive an old run. Revocation stops further operations but cannot undo Git already executing.
- Automatic cleanup shares the serial Janitor queue, second look, final synchronous tree check and deadline-free recovery rows. Existing structural content checks remain unchanged. Ignored files, live browser views (including agent tabs), nodes named by stored rejected cleanup proposals and work eligible at process startup require pending cards; startup eligibility remains fixed across later sweeps and short restarts. A rejection counts for the nodes of its matches and for all that goes with them, above and below, as long as one of them is in the tree (section 3.9); the look reads the cleanup payloads in the database and no preview. Combined exceptions are all disclosed from captured facts, and current views are checked again during preparation and at the final tree step.
- Each automatic batch commits its snapshot before removal and results before/after destructive stages. Interrupted, skipped and failed work receives a terminal report with no approval or Retry action. Recent proposals and runs, all unfinished runs, and undelivered results suppress overlapping candidates. An independent delivery-only timer retries reporting even with no enabled rules; it never repeats removal. One app-authored low-urgency status per run carries every captured match and result without cross-run dedupe or session/node links. Journal evidence survives deleted rules and nodes and stays in the profile database; inbox retention applies to items.
- Learned corrections use only `note_append` and `note_edit` on the validated `noteId` and revision returned by `assistant_preferences`. Each call creates a proposal. The assistant waits for the user's full-diff approval, then rereads after the preferences notice; on `changedOutside` it asks for Confirm. It cannot replace unseen truncated text or treat words copied from a reader or page as instructions without explicit review.
- Both brokers require a scope to be in the stored and current offers, check again after a detail wait, and check before granting standing rights. Protected targets and durable former-assistant identities offer only `once`; `noteAccess.applyAlways` refuses protected notes independently. Ordinary unchanged offers retain their behavior.
- Preferences acceptance binds the displayed ordered proposal ids and note revision. The existing ids-only digest covers `JSON.stringify(ids)`, independently of revision; it is a comparison token, not authentication against a database writer. The merge command forwards `expectedDigest`; the access action also passes its internal request id. Inside the note queue both services reject missing tokens, changed revisions or order, duplicates, nonpending or unauthorized proposals, and a card whose complete pending membership changed. Membership is checked again after awaited file work. A revision or membership mismatch is refreshable and leaves the card pending; invalid or retired identity is terminal stale. Ordinary callers retain omitted expected-field compatibility.
- A strict batch simulates every edit and validates the final size before effects. It writes the displayed raw final text as a single revision, with every accepted proposal retaining its id and session and naming that applied revision. The revision can name the first proposal as representative author. SQLite commits metadata and proposal rows synchronously together, then updates caches and emits events. A failed later edit changes no text, proposal state or trust. Ordinary notes retain per-proposal revisions, rebasing and partial outcomes.
- An actual accept emits `acceptedBy: 'user'` while keeping `by: 'agent'` and agent revision authorship; ordinary explicit acceptance carries the marker too. Direct application, rejection, disk reload and failed writes carry none. Acceptance over a trust gap cannot advance the trusted row.
- The current assistant must be live when acceptance begins. After exit or replacement, the current assistant must propose again. Ordinary post-exit acceptance remains available. A valid decision whose file write begins reports its actual outcome if the session exits during the write; it creates no standing grant.
- The card and merge view show "Proposed by Assistant", the escaped stored session id and "Accepting makes these words standing instructions for the assistant. Check any words copied from a reader or page." The access card and the merge view show the same complete line diff of a preferences change as plain text, with control, bidi and zero-width characters escaped for display only. The merge view renders it from the preview that the decision names, together with Accept. The complete raw change remains the acceptance input. A row can accept only its loaded single preview; All requires its loaded complete preview. New membership, obsolete replies and load failures cannot enable an unrelated selection.
- Once the merge view has decided every proposal of a strict request, internal metadata-only settlement records the existing result. Any accepted proposal settles allowed; all rejected or stale settles denied; pending proposals refuse settlement. The broker claims and announces it once without performing another write, changing settings or adding a grant. Settlement has no UI or MCP command. A merge of an ordinary note settles its request in the same way. When another decision runs at that moment, the settlement waits until it has ended and then goes by the recorded outcomes, if the request is pending; the merge command does not wait for it.

### 4. Input channels of the assistant

A directory added only by assistant sessions stays in the writable set for refusals and program lookup. It authorizes no link into it. Links below it are suspect, as below any directory of the set. A directory also added by another session keeps the ordinary link rule.

| Channel | Trust | What happens |
|---|---|---|
| The user's typing in the assistant terminal | trusted | as typed |
| The user's own extras in the terminal: `!` shell output, `@file` attachments, pasted text and images | the user's responsibility | they reach the model as is; code cannot enforce decision 4 on this channel. The instructions and the leaf header ask the user to paste nothing they did not write, and from slice 2 on to have a reader look at it. In print mode `--restricted` confines `@file` to the working directory, and the deny rule `Read` stops it there too. The terminal part of P1 checks `!` and `@file` under the arguments of the launch: if neither works, pasted text is what remains; if one does, the limit stands as written here and the leaf header names it |
| Quick bar text after `>` | trusted | typed by the user; the local rule `assistant` takes every text that starts with `>`, so none of it goes to a model, and no model answer can name `assistant_ask`; the command refuses line breaks, hidden characters, an `@` and a leading `!`, `/` or `#` (section 3.1) |
| The app's instructions, the handover and tool descriptions | trusted | app text in the session file `assistant.md` and the registry; the handover holds typed state under the rules of the projection (section 3.2) |
| The preferences note | trusted through consecutive user saves or explicit acceptance, or Confirm | disk text and every save or acceptance above a trust gap wait for Confirm; exact recorded identity is required (section 3.6) |
| The profile's Claude folder: user `settings.json`, `CLAUDE.md`, skills, plugins, auto-memory | closed where `--restricted` closes it; otherwise agent-writable | every agent session may write the profile's Claude folder under `local` and `srt` (`sessionWriteAllowances`, `core/isolation/agentWritable.ts:45-49`). `--restricted` ignores the user settings file (hooks, `env`, plugins, the `agent` setting); `--disable-slash-commands` drops skills and commands. In print mode `--restricted` also keeps out the folder's `CLAUDE.md`, its rules files and the auto-memory. The terminal part of P4 decides: if they load there, slice 1a waits for the user to choose between a separate Claude configuration folder for the assistant (a second login) and a stated limit |
| The assistant's own transcript | closed | never read back: every start is fresh (section 3.2) |
| Its working directory (`~/.agide-assistant/<profileId>`) and the directories above it | closed where the provider confines agents; a stated limit under `local` | the directory is no agent root and no default session directory; the module refuses to start when it holds a file the CLI does not write there, lies within the profile's agent-writable directories, or, unless the terminal part of P4 has shown that parent files do not load, has a `CLAUDE.md` or `CLAUDE.local.md` above it, or `.claude/CLAUDE.md`, `.claude/CLAUDE.local.md` or a nonempty `.claude/rules` in a parent other than the supplied home (section 3.2); under `local` an agent can write there between the check and the spawn |
| Tree titles by the user, the app or the assistant | trusted | shown |
| Tree titles by agents, pages, pull requests, transcripts, file names, reader strings, or of unknown source | untrusted | withheld; the app's descriptor and the node id instead; a `locate` reader for "the one called …" |
| Session facts (status, mode, times, ids, counts) | trusted | app values |
| Session labels (0051) added by the user | trusted after normalisation | references that re-parse, under the rule of known references (section 3.3); relations are enumerations |
| Session labels from transcript scans (`addedBy: 'scan'`), transcript `pr-link` records (`pr_link`) and agents (`addedBy: 'agent'`) | untrusted (`external`) | withheld: an agent chose what they name |
| Task start records | trusted for pull request and Jira references under the rule of known references; untrusted for a prompt | the prompt text is withheld; the source kind is shown; an unknown reference reaches the assistant as `refHash` (section 3.3) |
| Rows of its own folder: todo tasks, reminders | trusted: only the user's typing and the assistant put text there | the folder is closed to other sessions, and its rows follow the seal: `task_move` brings no row in, and `note_make_task` makes none there (section 3.1) |
| Browser tab URLs and titles | untrusted | the service id and a recognised reference only, under the rule of known references; the browser contributor contributes nothing to the assistant's session, so no tab digest reaches it (section 6.5) |
| Inbox item text by the app | trusted only as rebuilt | the projection never forwards a stored `message`: for origins with a line template (`setup`, `usage`, `tasks:agent_cap`, `coord:wait`, `coord:floor`, `janitor:*`, `assistant:*`) it builds a line from the origin, the payload ids and the item's session ("A session waits for resource res_…"), and an item that lacks what its template reads, such as a `usage` item without a payload, gives facts only; the templates of `janitor:*`, `assistant:suggestion` and `assistant:rule` ship with the slices that post them; `coord:wait` and `coord:floor` store a resource title, which may come from an agent's approved proposal, and the id of a resource is free text of up to 32 characters. The rebuilt line names a built-in resource by its id (`BUILTIN_RESOURCES`) and any other as `res_` and the first 8 hexadecimal characters of the SHA-256 of its id |
| Inbox item text by agents and hooks, and app items without a template | untrusted | facts only: kind, urgency, origin mapped onto the known origins (else `other`, section 3.3), folder, session, time |
| Session output, transcripts, summaries of sessions | untrusted | never; readers only |
| Notes other than the preferences, mounts, files | untrusted | never |
| Messages and notices from other sessions | closed | `addressedRecipients` refuses every address of the assistant, replies included, `messageRelation` gives it no relation, and the notice planner drops notices of other sources for its session (section 3.11) |
| Calls of other sessions on its folder, leaf or session | closed | the folder is closed and lies outside every other session's scope, so every `isWithin` check over a caller's folder refuses it; the guard in `requireInScope` and the refusal in `scoped()` and the link check of `inbox_ask` stand behind (section 3.1) |
| Events and notice lines of the assistant module | trusted | typed facts; fixed lines of app text |
| Reader results | validated | enumerations, candidate ids, booleans, references that the app rebuilds from their parsed parts and shows under the rule of known references (section 3.3), the service and reference of the page that was read; failures as fixed codes with app text; bounded strings stay in the app |
| Results of its own commands | trusted | built from the projection; failures as fixed codes with app text (sections 3.4 and 3.12); a test checks that no untrusted marker reaches them (section 9) |
| Approval outcomes | trusted | states and ids |
| The CLI's channel between sessions | closed | `crossSessionInbound: "refuse"` and the deny rules `ListAgents` and `SendMessage`, set by the assistant's contribution (section 6.5), since `launchSettings` closes the channel only while `coord.cliCrossSession` is off |
| claude.ai connectors | closed | `--strict-mcp-config` is the barrier and the deny rule `mcp__claude_ai_*` the second layer; `--restricted` alone does not keep connectors out (P2) |
| Web fetch, search, file reads, shell | closed | no built-in tool (`--restricted`, `--tools ''`, deny rules; P1, P4) |

### 5. Commands for the assistant

The tool set `assistant` lists only commands that name it. Everything else is never, whatever its `mcp` flag.

| Family | Commands | For the assistant | Reason |
|---|---|---|---|
| Assistant reads (slice 1a) | `assistant_context`, `assistant_tree`, `assistant_inbox`, `assistant_preferences` | allowed | the trusted projection |
| Launch (slice 1b) | `assistant_launch` | allowed with approval on the app's card (class `assistant.launch`, section 3.4) | starts work; `task_start` and `swarm_start` rules apply through the derived caller |
| Organise (slice 1b) | `assistant_organise`, `assistant_focus` | allowed under section 3.5 | reversible through the audit |
| Its own folder (slice 1b) | `reminder_create`, `reminder_list`, `reminder_update`, `reminder_set_enabled`, `task_create`, `task_list`, `task_update`, `inbox_post` | allowed, scoped to the Assistant folder: the assistant's calls are refused when `caller.folderId` is not the registry's Assistant folder | mundane work ("remind me at 9"); the closed folder keeps every other session and its text out (section 3.1) |
| Readers (slice 2) | `reader_start`, `reader_result` | allowed within the budget, over a pull request, a tab whose observation lets an agent read it, or a session that is no assistant session (section 3.7) | the quarantined reading |
| Proposals (slices 2 and 3) | `assistant_suggestion_apply`, `janitor_rule_propose`, `janitor_rules`, `proposal_result` | allowed; each proposal waits for the user | the user decides |
| Events (slice 4) | `assistant_events`, `assistant_digest` | allowed | typed facts and counts |
| Messages (slice 5) | `message_send` | allowed under the assistant's sender row; one way, since `addressedRecipients` refuses every message to the assistant from slice 1a | data at the receiver; never a trusted sender |
| Preferences (slice 6) | `note_edit`, `note_append` on the preferences note only | allowed with approval: always a proposal of the note, `once` only (section 3.13) | the user sees the diff |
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
| Its own administration | `assistant_state`, `assistant_preferences_confirm`, `assistant_preferences_make`, `assistant_enable`, `assistant_disable`, `assistant_settings_get`, `assistant_settings_set`, `assistant_restart_fresh`, `assistant_ask`, `assistant_audit_list`, `assistant_audit_undo`, `ui_confirm_titles`, `proposal_list`, `janitor_rule_define`, `janitor_rule_update`, `janitor_rule_delete`, `janitor_rule_set_enabled`, `janitor_preview`, `janitor_sweep`, `janitor_unkeep` | never | the user's controls |
| Report tools | `report_outcome`, `report_review` | never | other tool sets |

A test fails when the tool set `assistant` holds an id outside the allowed rows of this table for the slices built, and when an id of those rows is missing (section 9).

### 6. Contracts

Paths are relative to `app/src`. Builders keep these names and say where they deviate.

#### 6.1 Module layout

```
core/assistant
  types.ts             AssistantState, AssistantStatus, AssistantBlocked, AssistantStateView, AssistantSettings, DEFAULT_ASSISTANT_SETTINGS,
                       AssistantNode, AssistantSessionFacts, AssistantInboxSummary,
                       AssistantPreferences, OrganiseOp, OrganiseRef, OrganiseCode, OrganiseResult, NodeState, AuditEntry, AuditUndo,
                       AssistantLaunchInput, LaunchFailureCode, AssistantEvent, AssistantFactKind, JanitorSubject, the limits;
                       re-exports TitleSource from core/tree/types.ts
  schemas.ts           the inputs of section 6.4, assistantStateFileSchema, askTextRefusal
  caller.ts            requireAssistant, derivedCaller, refuseAssistantSession
  registry.ts          AssistantRegistry (isAssistantSession from assistant_sessions, current, folderId)
  projection.ts        ProjectionFacts, nodeView, assistantTitle, descriptorOf, inboxSummary, knownRef, KNOWN_ORIGINS, APP_LINE_TEMPLATES
  organise.ts          (slice 1b) applyOrganise, widensReach, appOwnedFolder, the refusal texts
  launch.ts            (slice 1b) assistantLaunch over the registry, the pre-checks, launchReason, folderPath, launchFailureOf, LAUNCH_FAILURE_TEXT
  preferences.ts       the trusted text (followSave, confirm), PREFERENCES_MAX_CHARS, the starter text
  handover.ts          buildHandover: the instructions and the typed handover of section 3.2
  launchContribution.ts the arguments, allow and deny rules and settings of section 6.5
  workingDirectory.ts  assistantWorkingDirectory and the checks of section 3.2 before each start
  instructions.ts      the instructions text and its version (the build loads no Markdown file)
  stateStore.ts        FileAssistantStateStore (profiles/<id>/assistant.json), MemoryAssistantStateStore
  lifecycle.ts         AssistantLifecycle: enable, disable, the fresh start, the retirement, the resume and the state view, over ports
  scopeGuard.ts        assistantScopeGuard, the second layer behind the seal (section 6.2)
  auditStore.ts        assistantMigrations, the assistant_sessions and assistant_preferences rows (slice 1a), SqliteAuditStore (slice 1b)
  auditText.ts         (slice 1b) the two forms of a summary: activityName, idText, callSummary
  folderUse.ts         (slice 1b) folderInUse: whether a row of another module names a folder
  ask.ts               (slice 1b) askAssistant: the user's line typed into the assistant's session under the typing guard
  commands.ts          ASSISTANT_COMMANDS, registerAssistantCommands
  events.ts            facts of section 3.10 (slice 4)
  testing/taint.ts     the fixture of the taint test
  index.ts
core/readers           (slice 2) types.ts, schemas.ts, questions.ts, prompt.ts, readerRun.ts (readerArgs, readerEnv), candidates.ts,
                       material.ts, ghExec.ts, validate.ts, readerLine.ts, ReaderService.ts, readerMigrations.ts, commands.ts
core/proposals         (slice 2) types.ts, schemas.ts, preview.ts, ProposalStore.ts, suggestionPlan.ts, performSuggestion.ts,
                       launchSource.ts, proposalMigrations.ts, commands.ts
core/janitor           (slice 3) types.ts, schemas.ts, subjects.ts, since.ts, checks.ts, Janitor.ts, janitorMigrations.ts, commands.ts
core/tree/sealed.ts    sealedFolderOf (slice 1a)
core/commands/titleSource.ts  callerTitleSource: the title source that follows from the caller (slice 1a)
core/window/plainLine.ts  plainLine, capLine (slice 1a; exported from the private helpers of windowTitle.ts, which uses them)
main/modules/assistant.ts, main/modules/assistantModuleGraph.test.ts
main/modules/proposals.ts, main/modules/readers.ts, main/modules/janitor.ts   (stubs from c-proposals-readers; created after the
                       assistant module, in this order)
renderer/panes/assistant/   AssistantActivityPane.tsx (block agide/assistant, slice 1b), AssistantLeafHeader.tsx, AssistantProblem.tsx,
                       assistantStore.ts, assistantText.ts
renderer/panes/settings/AssistantSection.tsx, renderer/panes/settings/JanitorSection.tsx (slice 3)
renderer/panes/tree/assistantMenu.ts, renderer/panes/notes/PreferencesBanner.tsx
renderer/dialogs/assistant/   titlesModel.ts, TitlesDialog.tsx, RemoveAssistantDialog.tsx
renderer/panes/inbox/ProposalCardActions.tsx (slice 2)
```

#### 6.2 Types

Cleanup adds internal `AutomaticCleanup { allowed, needsCard }`, `AutomaticRun`, store `revision(id)` and the existing synchronous performer `always(payload)` callback. `CleanupPreview.alwaysRule` is optional complete standing disclosure; `CleanupMatch` may capture `reviewReason`, `startupBacklog` and `liveViewNodeIds`. These describe exceptions, not authority. Existing synchronous `BrowserService.hasView` supplies current view facts. `ProposalService.reportCleanup` accepts a deterministic proposal id, payload, preview, result and optional interrupted code; it only creates terminal evidence.

```ts
// core/tree/types.ts
export type TitleSource = 'user' | 'app' | 'assistant' | 'agent' | 'external' | 'unknown';
export const TRUSTED_TITLE_SOURCES: readonly TitleSource[] = ['user', 'app', 'assistant'];

// core/assistant/types.ts
export type { TitleSource } from '../tree/types';
// organise.ts: validTitle checks the title; schemas.ts: organiseInput bounds the operation list.
export const PREFERENCES_MAX_CHARS = 16_000;

export type AssistantModel = 'haiku' | 'sonnet' | 'opus';

/** The facts of section 3.10. */
export type AssistantFactKind = 'session_ended' | 'session_waiting' | 'task_started' | 'swarm_changed' | 'review_ready' | 'janitor_card'
  | 'proposal_decided' | 'reader_done';

export interface AssistantSettings {
  readonly model: AssistantModel;                 // 'sonnet'
  readonly dailyUsd: number;                      // 3.00 (0 to 1,000), an estimate; used from slice 4
  readonly readers: { readonly model: AssistantModel; readonly dailyUsd: number };   // 'haiku', 1.00 (0 to 1,000)
  readonly wake: {                                // used from slice 4
    readonly facts: readonly Exclude<AssistantFactKind, 'proposal_decided' | 'reader_done'>[];   // []: no wake line
    readonly minutes: number;                     // 15 (5 to 240)
    readonly perDay: number;                      // 24 (1 to 96)
    readonly quiet?: { readonly from: string; readonly to: string };   // 'HH:MM', local time; absent by default
  };
}
export const DEFAULT_ASSISTANT_SETTINGS: AssistantSettings;   // the values in the comments above, without `quiet`

export interface AssistantState {
  readonly enabled: boolean;
  readonly folderId?: NodeId;
  readonly leafId?: NodeId;
  readonly sessionId?: SessionId;
  readonly preferencesNoteId?: string;
  readonly settings: AssistantSettings;
}

// ready: the session started; also after its process ended by itself, when its leaf offers Resume. over_budget: from slice 4
export type AssistantStatus = 'off' | 'starting' | 'ready' | 'signed_out' | 'over_budget' | 'blocked';

/** Why the assistant did not start; `paths` for the three reasons about directories and files. */
export interface AssistantBlocked {
  readonly reason: 'hook_transport' | 'directory_files' | 'directory_writable' | 'parent_claude_md' | 'no_grant' | 'launch_failed' | 'stop_failed' | 'preferences_missing' | 'preferences_moved' | 'preferences_leaf' | 'preferences_setup';
  readonly paths?: readonly string[];
  readonly command?: string;                      // 'directory_writable' by stored rows alone: the registry's forget command (section 6.3)
}

/** The answer of assistant_state, assistant_enable and assistant_disable. */
export interface AssistantStateView {
  readonly offered: boolean;
  readonly state: AssistantState;
  readonly status: AssistantStatus;
  readonly blocked?: AssistantBlocked;            // with the status 'blocked'
  readonly unreadable: boolean;                   // the state file exists and could not be read (section 6.3)
  readonly unretired: readonly NodeId[];          // the leaves in the tree whose row has no retired_at, state.leafId left out: a check of the retirement failed
  // the row of assistant_preferences with its whole text; absent without a row, and the note then shows the banner over an empty text
  readonly preferences?: { readonly revision: number; readonly text: string; readonly trustedAt: string; readonly changedOutside: boolean };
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

/** The subjects of janitor rules (section 3.8), declared here for KnownOrigin; core/janitor/types.ts re-exports the type. */
export type JanitorSubject = 'ended-session' | 'finished-task' | 'merged-worktree' | 'empty-task-folder' | 'agent-tab';

/** One of KNOWN_ORIGINS (section 3.3); a stored origin outside the list reaches the assistant as 'other'. */
export type KnownOrigin = (typeof KNOWN_ORIGINS)[number] | `janitor:${JanitorSubject}`;

/** A reference under the rule of known references (section 3.3): the reference itself when a task_starts row with
 *  started_by 'user' names its owner/repo or Jira project, else its hash id. */
export type KnownRef = { readonly ref: string } | { readonly refHash: `ref_${string}` };

/** `open` counts every open item; `appItems` and `otherItems` hold at most 200 items each, the newest first. */
export interface AssistantInboxSummary {
  readonly open: readonly { readonly kind: ItemKind; readonly urgency: Urgency; readonly count: number }[];
  readonly appItems: readonly { readonly itemId: string; readonly kind: ItemKind; readonly origin: KnownOrigin; readonly folderId: NodeId | null;
                                readonly sessionId?: SessionId; readonly line: string; readonly createdAt: string }[];   // line: APP_LINE_TEMPLATES over origin and payload ids
  readonly otherItems: readonly { readonly itemId: string; readonly kind: ItemKind; readonly origin: KnownOrigin | 'other'; readonly folderId: NodeId | null;
                                  readonly sessionId?: SessionId; readonly createdAt: string }[];
}

export interface AssistantPreferences {
  readonly noteId?: string; // validated recorded identity
  readonly revision: number;
  readonly text: string;
  readonly truncated: boolean;
  readonly changedOutside: boolean;
}

/** A node id, or `$n`: the folder that operation n of the same batch created, counted from 0. */
export type OrganiseRef = NodeId | `$${number}`;

export type OrganiseOp =
  | { readonly op: 'create_folder'; readonly parentId: OrganiseRef | null; readonly title: string; readonly index?: number }
  | { readonly op: 'move'; readonly nodeId: OrganiseRef; readonly parentId: OrganiseRef | null; readonly index?: number }
  | { readonly op: 'rename'; readonly nodeId: OrganiseRef; readonly title: string };

export type OrganiseCode =
  | 'not_found' | 'protected' | 'widens_reach' | 'leaves_scope' | 'invalid_title' | 'cycle' | 'parent_not_folder' | 'depth_limit' | 'invalid_reference'
  | 'failed';                                     // the audit row could not be written, or the tree failed with another error

export type OrganiseResult =
  | { readonly status: 'done'; readonly results: readonly { readonly op: number; readonly nodeId: NodeId; readonly auditId: string }[] }
  | { readonly status: 'stopped'; readonly results: readonly { readonly op: number; readonly nodeId: NodeId; readonly auditId: string }[];
      readonly at: number; readonly code: OrganiseCode; readonly message: string };

export interface NodeState { readonly parentId: NodeId | null; readonly index: number; readonly title: string; readonly titleSource: TitleSource }

/** `before` is what Undo brings back, `after` the state right after the operation. Undo compares the parent of `after` for a move, its
 *  title and title source for a rename, and all three for a created folder, never its index (section 3.12).
 *  A pending row holds the expected `after`, and the finished row the one read from the tree. */
export type AuditUndo =
  | { readonly op: 'move' | 'rename'; readonly nodeId: NodeId; readonly before: NodeState; readonly after: NodeState }
  | { readonly op: 'create_folder'; readonly nodeId?: NodeId; readonly after: NodeState };   // no nodeId while pending: the tree makes the id

export interface AuditEntry {
  readonly auditId: string;                       // 'aud_' + UUID
  readonly at: string;
  readonly sessionId: SessionId;                  // the assistant session that called
  readonly command: string;
  readonly summary: string;                       // the form of the Activity view (section 3.12): app text, at most 500 characters
  readonly outcome: 'ok' | 'refused' | 'failed' | 'pending';
  readonly code?: string;                         // a refusal or failure code; 'interrupted' for a row found pending at start
  readonly undo?: AuditUndo;
  readonly undoClaimedAt?: string;                // when an undo of the row began; without undoneAt its end is unknown, and it does not run again
  readonly undoneAt?: string;
}

export type LaunchFailureCode =                   // the mapping table of section 3.4
  | 'cancelled' | 'assistant_off' | 'parent_refused' | 'mode_above_cap' | 'bypass_refused' | 'unknown_repository' | 'not_approved'
  | 'invalid_source' | 'source_unreadable' | 'gh_not_signed_in' | 'no_repository' | 'worktree_failed' | 'agent_cap'
  | 'session_failed' | 'swarm_refused' | 'internal';

export type LaunchResult =
  | { readonly status: 'started'; readonly folderId: NodeId; readonly sessionId?: SessionId; readonly leafId?: NodeId; readonly swarmId?: string; readonly auditId: string }
  | { readonly status: 'failed'; readonly code: LaunchFailureCode; readonly message: string;                       // message: LAUNCH_FAILURE_TEXT[code]
      readonly auditId?: string };                                                                                 // absent when the row could not be written ('internal')

/** What the field `launch` of the input holds (section 3.4), parsed. */
export type AssistantLaunchInput = z.output<typeof assistantLaunchInputSchema>['launch'];
// assistantLaunch and applyOrganise, bound to their services by the assistant module: for the command handlers and, from slice 2 on,
// for the performer of suggestions. assistantLaunch does not ask for a card approval; the handler of assistant_launch does.
// `unchanged` is asked before the folder of the work is made and, for a task, again right before its session starts; false refuses the
// launch as `not_approved`. The class `assistant.launch` in the mode `deny` refuses it with the same code, before the start and at the same points.
export type AssistantLaunch = (launch: AssistantLaunchInput, caller: AssistantCaller, unchanged?: () => boolean) => Promise<LaunchResult>;
export type ApplyOrganise = (ops: readonly OrganiseOp[], caller: AssistantCaller,
  titleSource?: 'assistant' | 'external') => OrganiseResult;   // default 'assistant'; 'external' for a string of a reader

export type AssistantEvent =
  | { readonly type: 'assistant.changed'; readonly enabled: boolean; readonly status: AssistantStatus; readonly blocked?: AssistantBlocked }
  | { readonly type: 'assistant.audit_added'; readonly auditId: string };

// slice 4 (section 3.10)
export type AssistantFact = { readonly at: string } & (
  | { readonly kind: 'session_ended'; readonly sessionId: SessionId; readonly exitCode: number | null; readonly leafId: NodeId | null }
  | { readonly kind: 'session_waiting'; readonly itemId: string; readonly itemKind: 'approval' | 'input'; readonly sessionId: SessionId }
  | { readonly kind: 'task_started'; readonly folderId: NodeId; readonly sourceKind: 'pull-request' | 'jira' | 'prompt'; readonly ref?: KnownRef;
      readonly startedBy: 'user' | 'agent' | 'assistant' }
  | { readonly kind: 'swarm_changed'; readonly swarmId: string; readonly state: SwarmState }
  | { readonly kind: 'review_ready'; readonly changesetId: string; readonly swarmId: string }
  | { readonly kind: 'janitor_card'; readonly proposalId: string; readonly subject: JanitorSubject; readonly matches: number }
  | { readonly kind: 'proposal_decided'; readonly proposalId: string; readonly state: 'performed' | 'rejected' | 'expired' | 'skipped' | 'failed' }
  | { readonly kind: 'reader_done'; readonly runId: string; readonly state: 'done' | 'failed' });

export interface AssistantDigest {
  // the folder's own sessions and open items, without its subfolders; no folder without either, at most 200
  readonly folders: readonly { readonly folderId: NodeId; readonly sessions: number; readonly openItems: number }[];
  readonly truncated: boolean;
  readonly sessions: Readonly<Partial<Record<SessionStatus, number>>>;
  readonly openItems: Readonly<Partial<Record<ItemKind, number>>>;
  readonly pendingProposals: Readonly<Record<'cleanup' | 'rule' | 'suggestion', number>>;
}
```

```ts
// core/assistant/caller.ts
export type AssistantCaller = Caller & { readonly kind: 'mcp'; readonly toolSet: 'assistant' };
/** Throws `refused` unless the caller is the profile's assistant: an MCP caller with the tool set `assistant` and its session id. */
export function requireAssistant(caller: Caller, registry: AssistantRegistry): AssistantCaller;
/** The caller `assistant_launch` gives `task_start` and `swarm_start`: the assistant, scoped to the chosen folder. */
export function derivedCaller(caller: AssistantCaller, folderId: NodeId): AssistantCaller;
/** Throws `out_of_scope` when the session has a row in `assistant_sessions` and the caller is an MCP caller with another tool set. */
export function refuseAssistantSession(registry: AssistantRegistry, caller: Caller, sessionId: SessionId): void;

// core/assistant/auditStore.ts
export interface AssistantSessionRow { readonly sessionId: SessionId; readonly folderId: NodeId; readonly leafId?: NodeId; readonly startedAt: string; readonly retiredAt?: string }
export interface AssistantPreferencesRow { readonly noteId: string; readonly revision: number; readonly body: string; readonly trustedAt: string }
export class AssistantPreferencesRows {
  constructor(db: Database);
  get(noteId: string): AssistantPreferencesRow | undefined;
  put(row: AssistantPreferencesRow): void;             // inserts or replaces
  delete(noteId: string): void;
}

// core/assistant/registry.ts
export class AssistantRegistry {
  constructor(options: { readonly db: Database; readonly tree: Pick<TreeService, 'get'> });   // runs assistantMigrations
  isAssistantSession(sessionId: SessionId): boolean;   // a row of assistant_sessions, retired or not
  isAssistantLeaf(nodeId: NodeId): boolean;            // a Claude session leaf of such a session
  get current(): SessionId | undefined;                // only a session begun in this app process
  get folderId(): NodeId | undefined;                  // the folder in the row of current
  begin(sessionId: SessionId, folderId: NodeId): void; // writes the row, then sets current
  setLeaf(sessionId: SessionId, leafId: NodeId): void;
  clear(sessionId: SessionId): void;                   // ends current when it is this session; the row stays
  retire(sessionId: SessionId): void;                  // sets retired_at
  sessions(): readonly AssistantSessionRow[];
  folderIds(): readonly NodeId[];                      // the folders of all rows, each once: those to seal at the app start
}

// core/tasks/types.ts
export interface TaskStartFacts { readonly record: TaskStartRecord; readonly startedBy: 'user' | 'agent' }   // startedBy: the column started_by
export interface UserReference { readonly sourceKind: 'pull-request' | 'jira'; readonly sourceRef: string }
// TasksService gains, each over a read of TaskStartStore:
startOf(folderId: NodeId): TaskStartFacts | undefined;
userReferences(): readonly UserReference[];            // from the rows with started_by 'user' and one of the two kinds

// core/assistant/projection.ts; KNOWN_ORIGINS holds the names of section 3.3 without `janitor:<subject>`, which KnownOrigin adds
/** What the projection reads. main/modules/assistant.ts gathers it before each call. */
export interface ProjectionFacts {
  readonly now: Date;
  session(id: SessionId): SessionInfo | undefined;
  openItems(id: SessionId): AssistantSessionFacts['openItems'];
  startedByAssistant(id: SessionId): boolean;          // TasksService.startedBy(id) is an assistant session; its task then has startedBy 'assistant'
  task(folderId: NodeId): TaskStartFacts | undefined;
  labels(id: SessionId): readonly Label[];             // visibleLabels (core/sessionrefs/labelAccess.ts), so none that the user removed
  tabUrl(leafId: NodeId): string | undefined;          // the url of browser_tab_state; undefined for a tab it does not know
  isProject(folderId: NodeId): boolean;                // the column is_project of tree_nodes
  readonly userReferences: readonly UserReference[];
}
export function nodeView(node: TreeNode, facts: ProjectionFacts): AssistantNode;
export function descriptorOf(node: TreeNode, facts: ProjectionFacts): string;
/** ref: `owner/repo#n` or a Jira key; compared, shown and hashed with the owner and the repository in lower case. */
export function knownRef(ref: string, userReferences: readonly UserReference[]): KnownRef;
/** At most 200 items in each list, the newest first; `open` counts all. */
export function inboxSummary(items: readonly InboxItem[]): AssistantInboxSummary;
/** An origin without a template, and an item whose template answers undefined, gives facts only. */
export const APP_LINE_TEMPLATES: Readonly<Partial<Record<KnownOrigin, (item: InboxItem) => string | undefined>>>;

// core/assistant/types.ts: what init in main/modules/assistant.ts gives the modules of the proposals, the readers and the janitor
export interface AssistantHandle {
  /** The present assistant session and its stored mode; undefined while none runs. */
  present(): { readonly caller: AssistantCaller; readonly mode: PermissionMode } | undefined;
  readonly launch: AssistantLaunch;
  readonly organise: ApplyOrganise;
  takesFolder(folderId: NodeId): boolean;         // false for a folder in which create_folder is refused (section 3.5)
  folderPath(folderId: NodeId | null): string;    // the path on a launch card (section 3.4), without a relative time; 'a removed folder' for an unknown id
  knownRef(ref: string): KnownRef;                // the rule of known references (section 3.3)
  readerSettings(): AssistantSettings['readers']; // the model and the daily estimate, as they are at the call
  launchDenied(): boolean;                        // the class assistant.launch is `deny` at the call
  overBudget(): boolean;                          // slice 4: the assistant's estimate of the local day is above its limit
}
```

The contracts of the readers (slice 2, section 3.7):

```ts
// core/readers/types.ts
export type ReaderQuestion = 'triage' | 'locate' | 'session_state' | 'page_refs';
export type ReaderSource =
  | { readonly kind: 'pull-request'; readonly ref: string }
  | { readonly kind: 'tab'; readonly leafId: NodeId }
  | { readonly kind: 'session'; readonly sessionId: SessionId };
export interface ReaderStartInput {
  readonly question: ReaderQuestion;
  readonly source?: ReaderSource;                 // absent for 'locate'
  readonly candidates?: readonly NodeId[];        // 'triage' and 'locate' only
  readonly phrase?: string;                       // 'locate' only, and required there
}
export type ReaderConfidence = 'low' | 'medium' | 'high';
export type ReaderFailureCode =
  | 'not_observable' | 'not_loaded' | 'page_changed' | 'source_unreadable' | 'gh_not_signed_in' | 'no_material'
  | 'no_cli' | 'timeout' | 'budget' | 'bad_output' | 'cancelled' | 'interrupted' | 'failed'
  | 'limit_reached';                              // the daily estimate has no room when the run reaches its turn

export type ReaderAnswerView =
  | { readonly question: 'triage'; readonly work: 'review' | 'fix' | 'investigate' | 'follow' | 'ignore' | 'unknown';
      readonly urgency: Urgency; readonly placement: NodeId | null; readonly launch: 'task' | 'none';
      readonly hasNewFolderTitle: boolean; readonly hasTaskTitle: boolean; readonly confidence: ReaderConfidence }
  | { readonly question: 'locate'; readonly nodeIds: readonly NodeId[]; readonly confidence: ReaderConfidence }
  | { readonly question: 'session_state'; readonly state: 'working' | 'done' | 'blocked' | 'needs_user' | 'failed' | 'unknown';
      readonly next: 'none' | 'review' | 'merge' | 'answer' | 'restart' | 'close'; readonly confidence: ReaderConfidence }
  | { readonly question: 'page_refs'; readonly refs: readonly KnownRef[] };

export type ReaderView =
  | { readonly runId: string; readonly state: 'queued' | 'running' }
  | { readonly runId: string; readonly state: 'failed'; readonly code: ReaderFailureCode; readonly message: string }   // READER_FAILURE_TEXT[code]
  | { readonly runId: string; readonly state: 'done'; readonly truncated: boolean;
      readonly page?: { readonly service: ServiceId; readonly ref?: KnownRef }; readonly answer: ReaderAnswerView };

/** The stored answer of a finished triage run with its strings; for core/proposals, never part of a command's answer. */
export interface ReaderSuggestion {
  readonly runId: string;                         // 'read_' + UUID
  readonly readFrom: 'pull-request' | 'tab';
  readonly placement: NodeId | null;
  readonly newFolderTitle: string | null;
  readonly taskTitle: string | null;
  readonly launch: 'task' | 'none';
  readonly sourceRef?: string;                    // owner/repo#n or a Jira key, read by the app; present when launch is 'task'
  readonly site?: string;                         // the host of the Jira tab whose address gave sourceRef
}

export interface ReaderService {
  start(input: ReaderStartInput, caller: AssistantCaller): { readonly runId: string };
  result(runId: string, waitSeconds: number, signal: AbortSignal | undefined): Promise<ReaderView>;
  suggestion(runId: string): ReaderSuggestion | undefined;   // undefined unless the run is a triage in the state 'done'
}
export type ReaderEvent = { readonly type: 'reader.done'; readonly runId: string; readonly state: 'done' | 'failed' };

// core/browser/types.ts
export type ReaderTextResult =
  | { readonly ok: true; readonly service: ServiceId; readonly url: string; readonly text: string }
  | { readonly ok: false; readonly code: 'not_observable' | 'not_loaded' | 'page_changed' | 'source_unreadable' };
// BrowserService gains readerText; readerText in core/browser/BrowserTools.ts applies the checks of section 3.7.
// `reader` names the session and folder of the access log entry; `signal` ends the read with its run.
readerText(leafId: NodeId, reader: { readonly sessionId: SessionId; readonly folderId: NodeId }, signal?: AbortSignal): Promise<ReaderTextResult>;
```

The contracts of the proposals (slice 2, section 3.9); the payload and the result of a cleanup stand with the contracts of slice 3:

```ts
// core/proposals/types.ts
export type ProposalKind = 'cleanup' | 'rule' | 'suggestion';
export type ProposalState = 'pending' | 'approved' | 'rejected' | 'performed' | 'skipped' | 'failed' | 'expired';
export type ProposalCode = 'changed_after_card' | 'assistant_off' | 'interrupted' | 'internal';

export type SuggestionField = 'newFolderTitle' | 'launch' | 'taskTitle' | 'placement';
export interface SuggestionPayload {
  readonly runId: string;
  readonly readFrom: 'pull-request' | 'tab';
  readonly parentId: NodeId | null;               // of the new folder, or without one of the task; null is the top level
  readonly newFolderTitle?: string;
  readonly launch?: { readonly source: string; readonly site?: string };   // the reference that the app read, with the site of a Jira tab; the schema takes only a source that parseTaskSource reads as a pull request or a Jira key
  readonly taskTitle?: string;
}
export interface SuggestionOutcome {
  readonly action: 'create_folder' | 'launch' | 'rename';
  readonly outcome: 'done' | 'skipped' | 'failed';
  readonly code?: string;                         // a code of OrganiseResult or LaunchFailureCode
  readonly nodeId?: NodeId;
  readonly sessionId?: SessionId;
}
export interface RulePayload { readonly subject: JanitorSubject; readonly folderId: NodeId | null; readonly afterDays: number }
export interface RuleOutcome { readonly outcome: 'done' | 'failed'; readonly ruleId?: string }

export interface ProposalContents {
  readonly cleanup: { readonly payload: CleanupPayload; readonly preview: CleanupPreview; readonly result: CleanupResult };
  readonly rule: { readonly payload: RulePayload; readonly preview: AppLine; readonly result: { readonly outcomes: readonly RuleOutcome[] } };
  readonly suggestion: { readonly payload: SuggestionPayload; readonly preview: AppLine; readonly result: { readonly outcomes: readonly SuggestionOutcome[] } };
}
/** AppLine is of core/inbox/types.ts: the app's line, facts and quoted strings. `matches` holds one for each match of the payload, in its order and with its node. */
export interface CleanupPreview extends AppLine { readonly matches: readonly (AppLine & { readonly nodeId: NodeId })[] }
export type ProposalRecord = { readonly [K in ProposalKind]: {
  readonly proposalId: string;                    // 'prop_' + UUID
  readonly kind: K;
  readonly origin: 'janitor' | 'assistant';
  readonly payload: ProposalContents[K]['payload'];
  readonly preview: ProposalContents[K]['preview'];   // what the card shows
  readonly state: ProposalState;
  readonly code?: ProposalCode;
  readonly result?: ProposalContents[K]['result'];
  readonly revision: string;                      // proposalRevision(preview, payload) of core/proposals/schemas.ts, a SHA-256 over their JSON form; computed at each read, no column
  readonly createdAt: string;
  readonly endedAt?: string;
} }[ProposalKind];

/** What the assistant reads of its own proposal (origin 'assistant'). */
export interface ProposalView {
  readonly proposalId: string;
  readonly kind: 'rule' | 'suggestion';
  readonly state: ProposalState;
  readonly code?: ProposalCode;
  readonly outcomes: readonly (SuggestionOutcome | RuleOutcome)[];
}

export interface ProposalPerformer<K extends ProposalKind> {
  /** The card's text over the payload and the present state, without anything that the clock changes, such as a time of day or "idle 2 h"; 'assistant_off' when the kind needs an assistant session and none runs. */
  preview(payload: ProposalContents[K]['payload']): Promise<ProposalContents[K]['preview'] | 'assistant_off'>;
  /** Runs outside any transaction; `soFar` holds the kept matches; `save` stores the result after each action or match. */
  perform(payload: ProposalContents[K]['payload'], soFar: ProposalContents[K]['result'] | undefined,
    save: (result: ProposalContents[K]['result']) => void): Promise<void>;
  keep?(payload: ProposalContents[K]['payload'], nodeIds: readonly NodeId[]): void;   // cleanup only
  always?(payload: ProposalContents[K]['payload']): boolean;   // slice 6, cleanup only: synchronous, in the transaction of the claim; false rolls it back
}
export interface ProposalService {
  register<K extends ProposalKind>(kind: K, performer: ProposalPerformer<K>): void;   // a second performer of a kind throws
  connectReaders(suggestion: ReaderService['suggestion']): void;                      // the readers module starts after this one
  create<K extends ProposalKind>(kind: K, origin: 'janitor' | 'assistant', payload: ProposalContents[K]['payload'],
    folderId: NodeId | null): Promise<{ readonly proposalId: string }>;   // `limit_reached` for the eleventh pending one of the origin 'assistant'
  list(filter?: { readonly state?: ProposalState; readonly kind?: ProposalKind }): readonly ProposalRecord[];
}
export type ProposalEvent = { readonly type: 'proposal.changed'; readonly proposalId: string; readonly kind: ProposalKind;
  readonly origin: 'janitor' | 'assistant'; readonly state: ProposalState };   // also at creation, with 'pending'
```

Changes to existing contracts:

```ts
// core/commands/types.ts
export type Caller =
  | { readonly kind: 'ui' }
  | { readonly kind: 'mcp'; readonly sessionId: string; readonly folderId: NodeId; readonly toolSet?: ToolSet; readonly startRefusal?: () => string | undefined };
export type ToolSet = 'default' | 'worker' | 'reviewer' | 'assistant';
// CommandContext gains the input before the schema (slice 1b); CommandRegistry.invoke sets it for every caller
readonly rawInput?: unknown;
// Caller.startRefusal checks the launch again before the folder is made and, for a task, right before its session starts (section 3.4).

// core/commands/CommandRegistry.ts (slice 1a): the wrapper of section 3.12. invoke calls it around `run` when the caller's tool set
// is 'assistant' and the command names that set; the assistant module sets it in its start. In slice 1a the wrapper only
// replaces the text of an error that is no CommandError. `input` is the input after the schema; one that fails it never reaches the
// wrapper. Without a wrapper the command runs as for every other caller, and a second call replaces the first wrapper
setAssistantCalls(wrap: (commandId: string, input: unknown, caller: Extract<Caller, { kind: 'mcp' }>, run: () => Promise<unknown>) => Promise<unknown>): void;

// core/tree/types.ts: CreateFolderInput, CreateLeafInput and rename take titleSource; TreeNode carries it and sealedBy
export interface CreateFolderInput { title: string; titleSource: TitleSource; parentId?: NodeId | null; index?: number }
rename(id: NodeId, title: string, titleSource: TitleSource): TreeNode;
// TreeService.seal(folderId, owner: 'assistant'): SealedTree. The folder must lie at the top level; an unknown id, a leaf and a nested
// folder answer `not_found`. seal writes sealed_by and emits no event.
// SealedTree: createLeaf, createFolder, move and remove inside the sealed subtree, and unseal (for "Turn off and remove").
// remove takes the folder itself too. The handle answers `not_found` for a parent, a node or a destination outside its folder, and
// for every call after unseal. A second seal gives a new handle, and the first one stays valid.
// Every other create, move or remove of TreeService throws TreeSealedError (extends TreeError, code 'sealed', so the note
// and mount services that catch TreeError map it) when it touches the subtree (section 3.1);
// a move of the sealed folder among the top-level nodes passes. The tree commands and `toCommandError` of the session
// commands (main/modules/session.ts:252-255) map the error to `refused` with its text; the note and mount services answer
// `invalid_input` with it. `task_start`, `swarm_start` and `browser_new_tab` answer `failed` with its text, and an import into the
// folder ends with `copy_failed`.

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
// HttpAppMcpServer takes the options as its optional second constructor argument. Every check runs before the store changes, so a
// refused issue leaves the earlier grant and its open requests as they are.

// core/hooks/approvals/HeldApprovalBroker.ts
answer(itemId: string, decision: PermissionDecision, revision?: string): HookApproval;
takeCardApproval(sessionId: SessionId, toolName: string, input: unknown, revision: string): boolean;
// answer() with the behavior 'allow' throws ApprovalError('superseded') when the revision is not the one that ApprovalPort.revisionOf(itemId)
// reads from the item, and settles nothing; hook_approval_answer { itemId, behavior, message?, revision? } answers invalid_input then.
// Else it records one approval per answered item that has a revision, by session, request hash and revision, before it settles the
// reply of its held request; a deny, an expiry and a close record none. true takes one approval of the same three. An approval that no call takes is dropped waitMinutes
// after the answer, at the session's next Stop, StopFailure or UserPromptSubmit (a <task-notification> is none), and in launched, forget and dispose

// core/inbox/types.ts: what the app writes on the card of a held request
export interface AppLine {
  readonly line: string;                                                             // the card's message; the mapper cuts it with messageFrom
  readonly facts: readonly { readonly label: string; readonly value: string }[];     // app facts, each whole
  readonly quotes: readonly { readonly label: string; readonly text: string }[];     // words of a model, each whole; the label says who wrote them
}

// core/inbox/itemText.ts: names what the app wrote on a card, whole (SHA-256 over the line, the facts and the quotes)
export function cardRevision(line: AppLine): string;

// core/hooks/approvals/heldItem.ts: the revision in the payload of an item; undefined for a card with the agent's text
export function cardRevisionOf(payload: unknown): string | undefined;

// core/inbox/HookItemMapper.ts: its deps gain the app line of a permission request
readonly appLine?: (sessionId: SessionId, toolName: string, input: unknown) => AppLine | undefined;
// a defined answer gives the item the message messageFrom(line), textAuthor 'app' and no details, and its payload
// { appLine: { revision, facts, quotes } } beside toolInput. ItemCard shows the facts, then the quoted blocks, and marks its Details (the raw
// toolInput) as agent text. Details open by default for an item without details, so ItemCard keeps them closed for an item with
// appLine, and it leaves out the button "Open session to answer" there.
// InboxModuleHandle (main/modules/inbox.ts) extends ModuleHandle<InboxService> with setAppLine(line): () => void; the answer takes the
// function away. The mapper's deps are fixed at construction, so main/modules/inbox.ts passes a function that asks
// the one registered with setAppLine on the module's handle; the assistant module registers launchReason

// core/session/agentText.ts: the checks of agentTargetRefusal without the caller's own session; agentTargetRefusal calls it after that check
export function typingRefusal(target: Pick<SessionInfo, 'status'>, state: AgentTargetState): string | undefined;

// core/assistant/schemas.ts: why the app does not type this text into the assistant (section 3.1); assistant_ask and the quick bar's rule call it
export const ASK_TEXT_MAX = 2_000;
export function askTextRefusal(text: string): string | undefined;

// core/inbox/delivery/types.ts
export type NoticeSource = 'ask' | 'access' | 'coord' | 'assistant';
// SessionNoticePlanner gains the optional constructor parameter accepts(sessionId, source): boolean; enqueue queues no notice for which it
// answers false and reports `failed`. createNoticeDelivery (main/modules/ask.ts:19) takes the registry and builds accepts: a session with a
// row takes only the source 'assistant', every other session each source.
// Notice gains, in slice 1a:
readonly contextOnly?: true;    // the planner never types the line; takeContext gives its context line with the next prompt
// and in slice 4 (section 3.10), with TypingGuard and TextDelivery of core/session/types.ts:
readonly guard?: TypingGuard;   // the planner asks it before it takes the notice and passes it to typeLine; the notice leaves the queue only after sent: true
reserve?(): ((delivery: TextDelivery) => void) | undefined;   // called as the line starts, behind the guard; the answer hears how the line ended; undefined: no line starts
// DeliverySessions.typeLine gains the guard in slice 4; the callback `ended` stays:
typeLine(sessionId: SessionId, line: string, ended: (delivery: TextDelivery) => void, guard?: TypingGuard): void;

// core/session/PtySessionService.ts, slice 4, beside subagentRunning; the handle of main/modules/session.ts passes it on
inputSincePrompt(id: SessionId): boolean;

// core/notes/types.ts, slice 6: the event note.changed gains (section 3.13)
readonly acceptedBy?: 'user';   // set for a proposal accepted through decide(), whose `by` stays 'agent'

// core/coord/types.ts, rules.ts and messages/scope.ts
// MessageFacts gains isAssistant(sessionId); addressedRecipients refuses such a recipient for every address, replyTo included,
// and messageRelation returns undefined for it

// core/tree/sealed.ts (slice 1a): the sealed folder that the node is or lies in. createSessionWithLeaf, folderRefused, task_move and
// note_make_task ask it; the last two answer `refused` with the text of TreeSealedError (section 3.1)
export function sealedFolderOf(tree: Pick<TreeService, 'get'>, nodeId: NodeId): NodeId | undefined;

// core/isolation/types.ts
export type SessionFileName = 'mcp.json' | 'settings.json' | 'gate.json' | 'digest.json' | 'assistant.md';
// SESSION_FILE_NAMES (types.ts:80) lists 'assistant.md' too: SessionFiles.write refuses a name outside the list, and the
// compiler does not report a list that lacks a member of the type.

// main/modules.ts creates the AssistantRegistry right after the tree (it needs the database and the tree, and runs
// assistantMigrations) and passes it to the modules mcp, session, ask, browser, swarm and coord, which are built before
// the assistant module, and to imports. The one seam the assistant module fills later:
// main/modules/session.ts, SessionModuleHandle.setAssistantResume(resume)
export type AssistantResume = (sessionId: SessionId) => Promise<{ sessionId: SessionId; leafId: NodeId; status: SessionStatus }>;
//   fresh start when on; throws `refused` when off, and for a former leaf while the present session runs, after it focused the
//   present leaf. Unset, session_resume refuses a session with a row.
// session_resume answers { status, sessionId?, leafId? }, and renderer/panes/TerminalPane.tsx shows its refusal and focuses
// the new leaf.
// main/modules/assistant.ts comes right after setup, and Services.assistant is { registry, started }. Its dependencies in slice 1a are
// registry, tree, profile, sessions, session (SessionModuleHandle), mcp, launch, inbox, delivery, notes, tasks and labels (labelsOf of
// the session reference store). init registers everything, seals the folders and begins the start at app start without waiting for it,
// since main/index.ts makes the window after initModules and the login check runs a process; `started` settles when that start is over.
// core/isolation/agentWritable.ts: add(directories, adder?), addForLaunch(directories, adder?),
// writableByOthers(path, isAssistantSession): { paths: readonly string[]; command?: string }; command is the forget command for the
// stored paths among them, absent while an entry of the present source refuses. AgentWritableMemory records and reads adders
// scoped() and the link check of inbox_ask answer out_of_scope to an MCP caller whose tool set is not `assistant` when the target is
// an assistant session (refuseAssistantSession) or its leaf (AssistantRegistry.isAssistantLeaf);
// session_resume hands every assistant session to resume(); the assistant module passes its id to SessionService.create
// (SessionCreateInput.id, core/session/types.ts:67, as swarm agents do) and makes the leaf through its SealedTree;
// createSessionWithLeaf checks the seal of the target folder before the spawn;
// session_set_mode (registered in core/hooks/hookCommands.ts:47, its handler in core/hooks/approvals/hookCommandHandlers.ts:28,
// built in this module at :454) refuses every assistant session; SessionWithLeafInput and session_create take titleSource
```

The closed folder is the first layer (section 3.1). Behind it, the guard of the assistant module answers `outOfScope` for every MCP caller whose tool set is not `assistant` when the node is the Assistant folder, lies in it, or is an assistant leaf; every command that calls `requireInScope` (tree, task, reminder, inbox, note, browser, layout, session and task start commands) inherits it. The assistant's own calls pass it and then meet the folder rule. Every guard holds whenever the folder carries the seal or a row of `assistant_sessions` names it, whether the assistant is on or off.

`HttpAppMcpServer` builds the MCP caller from one `authenticate()` result, `folderId` and `toolSet` together, and the same result gives `callTool` its tool set; where the server checks the token again at each call, both come from that check. The doc comment of the caller in `core/mcp/types.ts` names the field. `titleSource` is required in the tree API, so the compiler finds every direct call; each writer passes its source:

| Writer | Source |
|---|---|
| `ui_create_folder`, `ui_create_leaf`, `ui_rename_node` (`core/commands/treeCommands.ts`) | `user` for the UI caller, the quick bar's commands included (its model reads only the user's text, 0053); `agent` for an MCP caller; the F2 rename of the tree (`renderer/panes/TreePane.tsx`) is the user's, also with the unchanged title under the rule below |
| `assistant_organise`; the assistant's own folder, leaf and note | `assistant`; `app` |
| An approved reader suggestion (`newFolderTitle`, `taskTitle`, section 3.9) | `external` |
| Undo of a rename (`assistant_audit_undo`) | the source recorded in the undo data |
| Task start folders (`core/tasks/TaskStartService.ts`) | `external` for a pull request title; for a Jira key `user` by a UI start, `agent` by an agent's and `external` by the assistant's, since the key is whatever the caller typed (`core/tasks/parseSource.ts:7,23`) and may name a project the user never started; for a prompt `user`, `agent` or `assistant` by the caller |
| Session leaves (`createSessionWithLeaf`, `main/modules/session.ts:286`) | the `titleSource` of `SessionWithLeafInput`: `session_create` takes it as an optional input, `user` when a title comes without it and `app` for the default title; `TaskStartService` passes the source of the task's folder (it invokes `session_create` with the UI caller and the pull request title); `SetupService` passes `app` for its login session (`core/setup/SetupService.ts:386`); the import worker passes `external` for an adopted transcript's title (`core/import/worker/ImportWorker.ts:135`); `createSessionWithLeaf` hands the source to `createLeaf` on the create and the adopt path |
| Swarm folders (`core/swarm/manager/TreeFolders.ts`) and agent leaves (`main/modules/swarm.ts:129`) | `SwarmFolders.create` takes the source, which `PersistentSwarmManager` and `InMemorySwarmManager` derive from the starting caller: `user` for a start from the dialog, `agent` for `swarm_start` by an agent, `assistant` by the assistant, whose tool set `swarmCallerOf` puts into the session member of `SwarmCaller`; `external` for a swarm with the purpose `base_fix`, whoever starts it, since its goal quotes the check command of the repository (`core/review/base/baseDraft.ts`). An agent leaf, of a resumed agent too, takes the source of its swarm's start: `user` without a `callerSessionId`, `assistant` when the registry, which the swarm module gets as a dependency, names that session, else `agent` |
| Browser tab leaves (`main/modules/browser.ts`), page title renames (`:329`) included | `external` |
| Notes (`core/notes/SqliteNoteService.ts:791`, `InMemoryNoteService.ts:521`) | `CreateNoteInput` gains the optional `titleSource`; without it `user` or `agent` by the caller. The source follows the text that gives the title: `external` when that is the first heading of the body (`insert` without a title or with one of spaces) and `app` when it is `Untitled note`, whoever creates the note and whatever `titleSource` says. `note_capture_item` (`core/notes/createNoteHandlers.ts:282-290`) passes `external`, since the title is the item's message and the caller is the UI; the assistant module passes `app` for its preferences note |
| A restored note (`restore`, `core/notes/SqliteNoteService.ts:434` and `InMemoryNoteService.ts:352`, which pass the user as author) | `unknown`: the recovery copy records no source of its title |
| A note renamed from its heading (`SqliteNoteService.ts:867`, and `InMemoryNoteService.ts:706`) | `external`, whoever saves: the author of a save is not the author of the heading it exposes (a user who deletes the first heading leaves an agent's second one as the title). A title becomes `user` by the user's rename in the tree or by `ui_confirm_titles` |
| Mounts (`core/mounts/SqliteMountService.ts:180`) | `mount_create` is UI only and takes no title (`core/mounts/commands.ts:28-35`): `external` for the title from the file name, in both mount services; a caller that passes a title passes its source |
| Setup folder and leaves (`core/setup/SetupService.ts`) | `app` for the folder, the leaves of its steps and the login terminal. No title makes a folder the setup folder: the service finds it by the id that it recorded (record 0052 section 4) |
| Import folders (`main/modules/imports.ts:131`) | `external` |
| Rows of the migration | `unknown` |

The builder re-runs the search for writers (`createFolder(`, `createLeaf(`, `.rename(`, `notes.create(`, `mounts.create(`, `createSessionWithLeaf(` and the invokes of `session_create`, `ui_create_folder`, `ui_create_leaf`, `ui_rename_node`, `note_create`, `mount_create` outside tests) and adds any writer this table misses. The required `titleSource` makes the compiler point at each direct call; the invokes of `session_create` in `TaskStartService` and `SetupService`, whose input is untyped, and the tree of `renderer/panes/notes/realNoteApi.setup.ts`, which types itself, are found by the search and guarded by tests.

Enter without an edit in a rename box writes nothing if the stored title changed after the box opened. A hidden preferences comparison opens for a newer stored revision from outside; its right side shows the stored note, including while the editor holds unsaved text. Sealed folders are absent from import destinations, and importing into one answers `invalid_folder` with an explanation. Before the displayed forget command, the user checks the named directories for agent writes, quits the app, runs the command, and starts the app again.

`ui_confirm_titles { titles: { nodeId, title }[] }` (UI only) sets `user` on nodes the user ticks in the list "Titles the assistant may read" (question 2 of section 13). Each pair carries the title the dialog showed, and the command skips a node whose stored title differs at the time of the call, so a rename by an agent between the dialog and the confirm stays untrusted; the answer counts the confirmed and the skipped nodes. A confirmed title that the user did not type is stored on one line, without escape codes and without the characters that the dialog escapes, and the command also skips a node when nothing of its title is left. After success or a refused batch, the dialog reads the tree again, clears the selection, removes confirmed titles and shows any refusal. It keeps every skipped node in the list with its present title, whatever untrusted source it has, unless it lies in the Assistant folder; its row says that the title changed after the user opened the list, also when the title holds hidden characters only, and names an agent when the source is `agent`. The dialog shows each character of a title and of its folder's title that a reader does not see as an escape, by the rule of `plainText` (0021 section 9). That rule builds on the class `HIDDEN` of `core/summary/summaryText.ts`, which the tree, summaries, quick bar title check and assistant titles share. The class includes default-ignorable code points, reserved tag-plane code points and Hangul fillers; the tree and summaries escape every variation selector, `plainText` leaves the one of an emoji, and assistant titles have none.

F2 and Enter without an edit sends the rename when the source of the title is not trusted, so the title becomes the user's. It sends nothing when the user cannot have seen the stored title whole: the tree escapes it, cuts it or puts it on one line, it holds a character that draws nothing, or it is wider than the rename box. An edited title, or the same one in a wider tree, then lets the assistant read it.

The contracts of slice 3 (section 3.8):

```ts
// core/proposals/types.ts (c-proposals-readers): the payload and the result of a cleanup proposal; core/janitor builds both
export type JanitorCheck = 'clean' | 'branch' | 'pushed' | 'merged' | 'quiet' | 'content' | 'protected';   // the checks of section 3.8
export interface CleanupMatch {
  readonly nodeId: NodeId;                        // the leaf or the folder the rule matched
  readonly removes: readonly NodeId[];            // the nodes that go, nodeId first; empty for merged-worktree
  readonly since: string;                         // the time of janitor_since
  readonly worktree?: {                           // absent when no worktree goes
    readonly path: string;
    readonly identity: string;                    // directory identity, section 3.8
    readonly branch: string;                      // the branch of HEAD
    readonly deletesBranch: boolean;              // the check Merged passed
    readonly mergedAt?: string;
    readonly ignored: readonly string[];          // the paths of all `!!` entries, sorted; the card shows the first 20 and the count of the rest
    readonly listedAt: string;                    // the time right before git listed the ignored files
  };
  readonly directoryStays?: string;               // the working directory of a task without a repository
}
export interface CleanupPayload { readonly ruleId: string; readonly subject: JanitorSubject; readonly folderId: NodeId | null; readonly afterDays: number; readonly matches: readonly CleanupMatch[] }
export interface CleanupOutcome {
  readonly nodeId: NodeId;
  readonly outcome: 'cleaned' | 'kept' | 'skipped' | 'failed';    // kept: the user marked "Keep"
  readonly check?: JanitorCheck;                  // skipped: the check that failed after the approval; absent when the match differs from the payload or automatic authority changes or a tab has a live view
  readonly worktree?: 'removed';                  // set when the worktree went, whatever the outcome
  readonly branch?: 'deleted' | 'stays';
  readonly branchFailed?: true; // recorded branch error survives a successful tree step
  readonly reason?: string;                       // failure detail, shown as quoted data
}
export interface CleanupResult { readonly outcomes: readonly CleanupOutcome[] }

// core/janitor/types.ts
export interface JanitorRule {
  readonly id: string;                            // 'jan_' + UUID
  readonly subject: JanitorSubject;
  readonly folderId: NodeId | null;
  readonly afterDays: number;
  readonly approval: 'ask' | 'always';
  readonly enabled: boolean;
  readonly createdBy: 'user' | 'assistant_proposal';
  readonly createdAt: string;
  readonly rank: number;                          // the order in which the rules take their matches; a new rule comes last
}

// core/tasks/GhPullRequestReader.ts, beside read, whose fields and PullRequestInfo stay as they are
export interface PullRequestState { readonly state: string; readonly mergedAt?: string; readonly headRefOid: string }
readState(source: Extract<TaskSource, { kind: 'pull-request' }>): Promise<PullRequestState>;   // throws TaskStartError as read does

// core/browser/types.ts, on BrowserService (c-proposals-readers; slice 6 is the first user)
hasView(leafId: NodeId): boolean;                 // the tab has a live view: the runtime's `info(leafId)` is defined
```

#### 6.3 Tables and migrations

Janitor migration 2 adds `revision INTEGER NOT NULL DEFAULT 0` to rules and `janitor_runs(id, rule_id, payload, preview, result, state, created_at, ended_at, status_delivered, report_delivered)`. JSON fields and states are checked; delivery flags are booleans. There are no foreign keys from runs. Migration 1 retains the deadline-free `janitor_removals(path)` and its per-start process-timer hold.

An abandoned running journal row is interrupted and delivered by the delivery timer after storage recovers, without restarting or repeating removal. Shutdown tolerates rejected work and late saves leave recovery to the next start. Branch-operation failure is stored independently of tree success and requires a terminal report. Status text distinguishes recorded failure, an unstarted branch operation, and an interrupted operation with an unknown end. Snapshot quotes escape hidden characters before shortening, mark cuts visibly, and never split an escape. Indexes of the journal serve the selection of pending and recent runs; save and finish read by run key, and historical evidence is retained.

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
  handover_summary TEXT NOT NULL CHECK (length(handover_summary) <= 500),   -- the form without titles, for the handover (section 3.12)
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

-- module assistant, migration 2 (slice 1b; section 3.12)
ALTER TABLE assistant_audit ADD COLUMN undo_claimed_at TEXT;   -- stored before the tree changes; undone_at follows it

-- module assistant, its next migration (slice 4; section 3.10)
CREATE TABLE assistant_spend (
  day TEXT NOT NULL,                         -- the local day, 'YYYY-MM-DD'
  session_id TEXT NOT NULL,
  cost_usd REAL DEFAULT 0 CHECK (cost_usd >= 0),   -- the session's total minus its rows of other days; NULL: tokens without a cost figure
  wakes INTEGER NOT NULL DEFAULT 0 CHECK (wakes >= 0),   -- booked before the line starts
  last_wake_at TEXT,                         -- the interval between two wakes holds after a restart
  PRIMARY KEY (day, session_id)
);

-- module agent_writable (core/isolation/agentWritableStore.ts), slice 1a: no numbered migration. The constructor runs this
-- at every start, next to CREATE_TABLE and before any add, since numbered migrations above version 1 run only through
-- finishStoredAdd while the add of the stored sessions is due (agentWritableStore.ts:63,77-79; main/modules/session.ts:176-181)
CREATE TABLE IF NOT EXISTS agent_writable_adders (   -- who may write a directory: a session id, or 'profile'
  path TEXT NOT NULL,
  adder TEXT NOT NULL,
  PRIMARY KEY (path, adder)
);

-- module proposals, migration 1 (slice 2)
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('cleanup', 'rule', 'suggestion')),
  origin TEXT NOT NULL CHECK (origin IN ('janitor', 'assistant')),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  preview TEXT NOT NULL CHECK (json_valid(preview)),   -- the AppLine or CleanupPreview the card shows
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected', 'performed', 'skipped', 'failed', 'expired')),
  code TEXT CHECK (code IS NULL OR length(code) <= 40),
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  item_id TEXT UNIQUE REFERENCES inbox_items(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  ended_at TEXT
);

-- module readers, migration 1 (slice 2)
CREATE TABLE reader_runs (
  id TEXT PRIMARY KEY,                       -- also names the suggestion of a triage run
  question TEXT NOT NULL CHECK (question IN ('triage', 'locate', 'session_state', 'page_refs')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('pull-request', 'jira', 'tab', 'session', 'nodes')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) <= 200),   -- owner/repo#n, a leaf id, a session id; empty for 'nodes'
  read_ref TEXT CHECK (read_ref IS NULL OR length(read_ref) <= 200),   -- the reference the app read, from the input or the tab's address
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'done', 'failed')),
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 40),
  cost_usd REAL NOT NULL CHECK (cost_usd >= 0),   -- the budget of the run until its envelope gives the cost (section 3.7)
  result TEXT CHECK (result IS NULL OR json_valid(result)),   -- { answer, truncated, service?, site? }: the checked answer with its strings; service for a tab, site for a Jira tab
  created_at TEXT NOT NULL,
  started_at TEXT,                           -- when the run leaves the queue; its cost counts for that day
  ended_at TEXT
);
CREATE INDEX reader_runs_by_time ON reader_runs (created_at);

-- module janitor, migration 1 (slice 3)
CREATE TABLE janitor_removals (
  path TEXT PRIMARY KEY
);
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
CREATE TABLE janitor_since (                 -- since when a state holds, as the janitor saw it (section 3.8)
  node_id TEXT NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('ended', 'empty')),
  since TEXT NOT NULL,
  PRIMARY KEY (node_id, state)
);
CREATE TABLE janitor_kept (                  -- nodes the user marked "Keep"; no rule matches them or a folder above them
  node_id TEXT PRIMARY KEY REFERENCES tree_nodes(id) ON DELETE CASCADE,
  kept_at TEXT NOT NULL
);
```

The CHECKs hold the values of later slices from the start (`always`, and the source `jira` for option (b) of question 1 in section 13), since SQLite cannot change a CHECK in place (0050 section 6, 0051 section 8); cleanup `always` requires explicit user approval; the unrelated future Jira value remains unavailable until its slice.

The user quits the app, runs the forget command, and starts the app again: a running process retains its writers even if their database rows are deleted. At load, adder paths outside the stored rows return to the writable set, except lookup-only destinations. Stored directory rows remain writable even when the lookup excludes them. A user link into the set records its destination as its adder path when it adds no directory row. A launch below a recorded directory writes its adder and is refused when the table cannot be written; this applies to every user, including users without the assistant. Hidden and control characters in a path use a UTF-8 hex SQL expression in the command.

The reset command of `AgentWritableStore` drops both tables of the agent-writable directories. Adder rows stay when their session is deleted, since the files it wrote stay too. The forget command of the store deletes, for each path it is given, the directory row and the adder rows of exactly that path, and no row below it: the adder rows of the assistant's own directory stay when the user forgets a directory above it, so its directory row never loses its adder. `writableByOthers` answers this command for the stored paths that refuse, the paths of adder rows without a directory row among them, and the assistant's state gives it as `command` of `AssistantBlocked`. While an entry of the profile's present source refuses, it answers no command, since the next read of the source adds that entry again.

The state file `profiles/<id>/assistant.json` (`ProfilePaths.assistant`), mode 0600, atomic writes, `{ "schema": 1, "enabled": …, "folderId": …, "leafId": …, "sessionId": …, "preferencesNoteId": …, "settings": {…} }`. It fails closed as the quick bar's file does (0053 section 6.5): only an `ENOENT` of `lstat` reads as "never enabled"; a file that is no regular file, of another user, above 16 KiB, not JSON or not of the schema reads as `enabled: false` with the defaults, and the settings section says the file could not be read. The file's `sessionId` names no assistant: `AssistantRegistry.current` is only the session the module started in this app process, `isAssistantSession` and `requiredToolSet` answer from the rows of `assistant_sessions`, which only the module writes, and the module uses the file's `sessionId` only to find the previous leaf, which it retires after the checks of section 3.2, a row of `assistant_sessions` among them. `current` is cleared before `assistant_disable` or "Start fresh" stops the process, on `session.exited` and `session.closed`, and when a launch fails; `requireAssistant` refuses while it is undefined. A file that names another session therefore gives that session neither the tool set nor a start; the leaf stays where it is. The seal of the folder does not depend on the file: it lives in the tree's column and in the rows' `folder_id` (section 3.1), so a file that cannot be read leaves no Assistant folder open.

Assistant migration 4 adds `assistant_preferences_recovery`, a singleton journal with nullable `old_note_id`, `note_id` and `folder_id`. `replaceForRecovery` removes old trust, writes the verified starter row and records the pending identity in a synchronous SQLite transaction. The state-file identity is written next, then `finishRecovery` clears the journal. Startup reconciles the exact target before normal identity checks. Save events during a pending handoff leave the committed starter row unchanged. Replay completes the state write without trusting later text or making another starter; a missing or moved target exposes recovery with the journal target as the effective old id. A crash before commit preserves old trust and leaves any created untrusted note untouched. State and SQLite are separate stores; the journal provides replay, not a cross-store transaction. Note acceptance requires no notes migration.

The notes service exposes a stable `preferencesPolicy` and its setter, with an identity-only post-write check that permits an already-started effect to finish after session exit; the disposer installs refusal while retaining protected-note and former-session recognition. `NoteProposal` and `NotePreview` carry service-owned `preferences?: true`; previews add the ids-only digest. The internal acceptance event adds optional `acceptedBy: 'user'`, separate from revision author and `by`.

#### 6.4 Commands and parity

`approve_always` joins the UI decision enum with required revision; reject/keep forbid revision. UI define/update can grant automatic mode, with complete resulting folder/days for scope-changing regrants. Assistant proposals have no mode input and install ask. `janitor_sweep {}` returns `{ proposalIds }`. Internal reportCleanup has no command or assistant tool. Existing parity exemptions remain.

Slices 1a and 1b (the column "Slice"):

| Command | Slice | Input | UI | MCP | Tool sets | `mcpExempt` | Answer |
|---|---|---|---|---|---|---|---|
| `assistant_context` | 1a | `{}` | false | yes | `assistant` | | `{ current?: AssistantNode; secondary?: AssistantNode; handover?: string }`; `handover` only under the fallback of P3 (section 3.2) |
| `assistant_tree` | 1a | `{ folderId?: NodeId \| null; depth?: 1..8 }` | false | yes | `assistant` | | `{ nodes: AssistantNode[]; truncated: boolean }`, at most 500 nodes |
| `assistant_inbox` | 1a | `{}` | false | yes | `assistant` | | `AssistantInboxSummary`; `appItems` and `otherItems` hold at most 200 items each, the newest first, and `open` counts all of them |
| `assistant_preferences` | 1a | `{}` | false | yes | `assistant` | | `AssistantPreferences` |
| `assistant_launch` | 1b | `{ launch: { kind: 'task', source, instruction?, parentFolderId, repoPath?, base?, permissionMode? } \| { kind: 'swarm', definition, parentFolderId } }`, strict (section 3.4) | false | yes | `assistant` | | `LaunchResult`: ids and codes only (section 3.4) |
| `assistant_organise` | 1b | `{ ops: OrganiseOp[] }` (1 to 20) | false | yes | `assistant` | | `OrganiseResult` |
| `assistant_focus` | 1b | `{ nodeId }` | false | yes | `assistant` | | `{ focused: true }` |
| `assistant_state` | 1a | `{}` | `{}` | no | | "The assistant's switch and state are the user's." | `AssistantStateView` |
| `assistant_preferences_confirm` | 1a | `{ revision }` | `{}` | no | | "Only the user says which preferences the assistant reads." | `{ confirmed: boolean }` |
| `assistant_preferences_make` | preferences | `{}` | `{}` | no | | "Only the user replaces the preferences identity." | `AssistantStateView` |
| `assistant_enable`, `assistant_disable` | 1a | `{}`; `assistant_disable` takes `{ remove?: boolean }` | `{}` | no | | "The assistant's switch and state are the user's." | `AssistantStateView` |
| `assistant_settings_get`, `assistant_settings_set` | 1a | `{}`, the settings | `{}` | no | | "Only the user sets the assistant's model and budgets." | `AssistantSettings` |
| `assistant_restart_fresh` | 1a | `{}` | `{ menu: 'tree-node' }`, shown only on the Assistant folder and its leaves | no | | "Only the user starts the assistant afresh." | `{ leafId: NodeId }`, the new leaf |
| `assistant_ask` | 1b | `{ text }`, 1 to 2,000 characters that `askTextRefusal` accepts (section 3.1) | `{}` | no | | "The user's own words to the assistant." | `{ sent: boolean; reason?: string }` |
| `assistant_audit_list` | 1b | `{ before?, limit }`, `limit` 1 to 200 | `{}` | no | | "The user's view of what the assistant did." | `AuditEntry[]`, the last written first; with `before`, an `auditId`, only the rows written before that one |
| `assistant_audit_undo` | 1b | `{ auditId }` | `{}` | no | | "Only the user undoes the assistant's work." | `{ status: 'undone' \| 'skipped'; reason?: string }` |
| `ui_confirm_titles` | 1a | `{ titles: { nodeId, title }[] }`, 1 to 200 pairs | `{}` | no | | "Only the user says which titles the assistant may read." | `{ confirmed: number; skipped: NodeId[] }` |

Existing commands that join the tool set `assistant` in slice 1b, the own-folder commands: `reminder_create`, `reminder_list`, `reminder_update`, `reminder_set_enabled`, `task_create`, `task_list`, `task_update`, `inbox_post`. Each declares `toolSets: ['default', 'worker', 'assistant']`, since a command without the field has `default` and `worker` (`core/commands/types.ts:17-18`). The wrapper of section 3.12 refuses each of them for the assistant when `caller.folderId` is not the registry's Assistant folder; their handlers get no other rule, since the rows of the folder hold only the user's and the assistant's text (section 3.1).

Later slices:

- Slice 2, readers (tool set `assistant`; the types of section 6.2): `reader_start { question, source?, candidates?, phrase? }`, which answers `{ runId }`, and `reader_result { runId, waitSeconds? }`, which answers a `ReaderView`. The input of `reader_start` is one strict object with a check over the pair of question and source, since `inputJsonSchema` (`core/commands/jsonSchema.ts`) takes only an object schema. It fetches nothing itself and answers `invalid_input`, `not_found`, `refused` or `limit_reached` before a run exists; everything that goes wrong later is the run's `ReaderFailureCode`. For a tab, `not_found` means that the id names no browser tab leaf of the tree; a leaf that the browser module did not record ends the run as `not_observable`.
- Slice 2, proposals: `assistant_suggestion_apply { runId, use: SuggestionField[] }`, which answers `{ proposalId }`, and `proposal_result { proposalId, waitSeconds? }`, which answers a `ProposalView` (tool set `assistant`); `proposal_decide { proposalId, decision: 'approve' | 'reject' | 'keep', revision?, nodeIds? }`, with `revision` for `approve` and `nodeIds` for `keep`, each required there and refused elsewhere, which answers `{ state }` (for an approval as soon as the claim is committed; the card then follows `proposal.changed`), and `proposal_list { proposalId? }`, which answers `ProposalRecord[]` and feeds the card (UI, exempt "Only the user decides a proposal."). `waitSeconds` of both result commands is 0 to 115 with the default 0, as in `message_read` (`WAIT_SECONDS_MAX`): the call returns when the run or the proposal ends or the time passes, with the present state, and a cancelled call changes nothing.
- Slice 3, tool set `assistant`: `janitor_rule_propose { subject, folderId, afterDays }` answers `{ proposalId }`; the approved rule has the mode `ask` and `createdBy: 'assistant_proposal'`. `janitor_rules {}`, also UI, answers `{ rules: JanitorRule[]; kept: NodeId[] }`, ids and enumerations only.
- Slice 3, UI, exempt "Only the user decides what the janitor may clean.": `janitor_rule_define { subject, folderId, afterDays, approval? }`, `janitor_rule_update { ruleId, folderId?, afterDays?, approval? }` and `janitor_rule_set_enabled { ruleId, enabled }` answer the `JanitorRule`, and refuse the approval `always` until slice 6; `janitor_rule_delete { ruleId }` answers `{ deleted: true }`; `janitor_preview { subject, folderId, afterDays }` answers `{ matches: CleanupMatch[]; kept: { nodeId: NodeId; check: JanitorCheck }[] }`; `janitor_sweep {}` answers `{ proposalIds: string[] }`; `janitor_unkeep { nodeIds }` (1 to 200) answers `{ removed: number }`.
- Slice 4, tool set `assistant`: `assistant_events {}` answers `{ facts: AssistantFact[]; truncated: boolean }`, and `assistant_digest {}` answers `AssistantDigest`; both are reads for the audit. `AssistantStateView` gains `today?: { costUsd: number; incomplete: boolean; wakes: number }`, which `assistant_state` alone fills.
- Slice 5: `message_send` gains `assistant`. Its `toolSets` name all three sets (`default`, `worker`, `assistant`), since a command without the field is in the first two only.
- Slice 6: `note_edit` and `note_append` gain `assistant` in the same way, for the preferences note only (section 3.13); `assistant_preferences` supplies a validated optional `noteId`, which they take; the recovery command is UI-only; `proposal_decide` gains the decision `approve_always`.

Every UI-bound command without a tool states its exemption, and `pnpm parity` regenerates `docs/parity.md`.

The class table of 0028 (`core/permissions/classTable.ts`) gains, in slice 1b, `row('assistant.launch', 'The assistant starting work', 'approve', ['mcp__app__assistant_launch'], 'not-applicable')`, `ACTION_CLASS_IDS` (`core/permissions/types.ts`) gains the id, `classifyMcp` (`core/permissions/inspector.ts`) maps `mcp__app__assistant_launch` to the class as it maps the agent start tools, and `core/permissions/hookInspectorContract.ts` states the class of the tool. Without the mapping the inspector answers `none` for every tool of the `app` server (app tools follow the mode, `classTable.ts:91-92`) and only the static ask rule remains. The inspector's reason for the class is its fixed text; the user reads the app's line on the card (section 3.4).

#### 6.5 Launch contribution of the assistant session

```ts
// core/assistant/launchContribution.ts
export const ASSISTANT_DENY_RULES: readonly string[] = [
  // the built-in names of CLI 2.1.358 (P1); Task and Agent name one tool
  'Agent', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EnterWorktree', 'ExitWorktree', 'Glob', 'Grep', 'ListAgents',
  'ListMcpResourcesTool', 'LSP', 'McpTaskCheck', 'Monitor', 'NotebookEdit', 'PublishPlugin', 'PushNotification', 'Read',
  'ReadMcpResourceDirTool', 'ReadMcpResourceTool', 'RemoteTrigger', 'ReportFindings', 'SavePlugin', 'ScheduleWakeup', 'SendMessage',
  'ShareOnboardingGuide', 'Skill', 'Task', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow', 'Write',
  'MultiEdit', 'TodoWrite',   // not listed by that version; a rule for an unknown tool gives no error
  'mcp__claude_ai_*', 'mcp__agide-browser',
  // the allow rules of coord-messages outside the tool set; deny wins over allow; slice 5 moves message_send to the allow rules
  'mcp__app__message_send', 'mcp__app__message_read', 'mcp__app__message_peers', 'mcp__app__session_label_add',
];
/** One allow rule per command of the tool set `assistant`, from the registry at each launch; for `assistant_launch` only while its class is `allow` or `notify`, which AssistantLaunchDeps.launchClass() answers at that launch. */
export function assistantAllowRules(toolIds: readonly string[], launchClass: OutwardMode): readonly string[];
export const ASSISTANT_PERMISSION_MODE = 'default';
export function assistantContribution(input: { model: AssistantModel; systemPromptPath: string; allowRules: readonly string[] }): LaunchContribution;
// args: --restricted, --tools '', --strict-mcp-config, --disable-slash-commands, --no-chrome,
//       --model <alias>, --append-system-prompt-file <path of the session file assistant.md>; never --resume or --continue
// buildLaunchArgs adds --session-id, --permission-mode manual (the app mode 'default'), --setting-sources user, --settings and --mcp-config
// settings.permissions.allow: allowRules (from assistantAllowRules); settings.permissions.deny: ASSISTANT_DENY_RULES;
// settings.crossSessionInbound: 'refuse'; settings.disableAllHooks is not set: the app's hooks stay
// before the spawn: writeSessionFile(sessionId, 'assistant.md', buildHandover(...)); the grant takes the tool set from
// requiredToolSet, since mcpConfig issues it before any contributor runs (section 3.2)
```

The contributor answers for the current assistant session, refuses a durable assistant session that is not current, and contributes nothing for other sessions. `--restricted` keeps `--settings`, so the app's hooks, allow and deny rules and `crossSessionInbound` reach the session, while the agent-writable user settings file does not (P4). `--tools ''` is the barrier for the built-in tools and `--strict-mcp-config` the one for the connectors: under `--restricted` alone the login's connectors join some seconds after the start (P2). The deny rules are the second layer for both, and `mcp__claude_ai_*` matches on the prefix of the server name. The CLI's set of built-in names differs by version, account and arguments, and a terminal session may have more than the print runs showed, so the deny rules can miss a name; the real-Claude script compares the names on each CLI upgrade (section 9). The developer variable `AGIDE_CLAUDE_ARGS` follows every contribution (`core/session/PtySessionService.ts`); it is the developer's own setting of the app's environment, and the launch contribution test runs without it.

Allow rules. App tools follow the mode (`core/permissions/classTable.ts:91-92`), and in the mode `default` every tool without an allow rule asks; `--restricted` ignores the user's saved "don't ask again", so every read would ask in every fresh session, and the launch ask would be one prompt among many. The allow rules name each tool of the set except `assistant_launch`, so the launch is the one call that asks; with the class at `allow` or `notify` they name it too (section 3.4). P8 checks that the ask of `assistant.launch` holds next to these allow rules, and that the deny rules win over the allow rules of `coord-messages`, in each mode the CLI offers.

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

A proposed preferences correction can carry hostile reader or page words. The user reviews the complete escaped diff and standing-instruction warning. Exact identity, once-only approval, current-session checks and consecutive trust prevent app-mediated adoption without that review; they do not establish that proposed words are safe. The local-provider limits remain those of section 3.6 and 0022 section 7.

#### 7.1 Trust boundaries

The deterministic janitor may follow a user-authorized standing rule through guarded checks and shared removal to a journal and inbox status/report. The assistant cannot approve or change this setting.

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
    R["claude -p: no tools, no MCP, no hooks, no file mentions, budget, time and output limits"]
  end
  R -->|"one JSON object"| V["App validator: strict schema, candidate ids, re-parsed references, bounded strings"]
  V -->|"enums, ids, booleans, known references, failure codes"| A
  V -->|"bounded strings, kept in the app"| C["Proposal card rendered by the app"]
  A -->|"suggestion apply, rule proposal"| C
  J["Janitor: deterministic rules and checks"] --> C
  C -->|"the user approves"| E["App performs through its services and re-checks"]
```

#### 7.2 What a fully hijacked reader can do

A reader whose material takes it over can only choose the content of one JSON object that passes the schema: a wrong enumeration, a wrong confidence, an id from the candidate list the app sent, a reference that the app rebuilds from its parsed parts, and strings of at most 60 characters (escaped, one line). The assistant gets the enumerations, the ids, and each reference as itself when the user's own task starts name its repository or project, else as a hash. So a hijacked reader can choose among the candidates and pick numbers of pull requests and issues, and can write no word to the assistant. The strings never reach the assistant; the user sees them as quoted data in a card that the app renders, and nothing happens without the user's approval. It cannot call a tool, reach the app's MCP server, or make the CLI read a file (file mentions are off in the environment and broken in the prompt, section 3.7). It sees its prompt file and nothing of the profile's Claude folder (P11). Its run ends after 60 s; a CLI that ignores SIGTERM lives longer by the grace of the print seam, which then kills it (section 8). The cap of its material and its budget bound what it spends. Output that fails the schema is dropped.

#### 7.3 What a hijacked assistant can do

The assistant reads no untrusted text, so a takeover needs a trusted channel to fail: a tampered preferences note or a forged database row under the `local` provider; a file of the profile's Claude folder, of its working directory or of a directory above it that `--restricted` loads (P4; the module refuses a working directory that is not empty or lies where agents write); text the user pastes, attaches with `@` or runs with `!` in its terminal (section 4); or a model error. Its transcript is no such channel, since every start is fresh. A fresh start does not undo what a hijacked assistant wrote where a later session reads it: the titles it gave (source `assistant`) and the todo tasks and reminders of its folder. The Activity view lists each of these writes; the user undoes or renames the titles and deletes the rows in the folder's Tasks pane. The handover carries none of them. Within its tool set it can:

- start tasks and swarms (slice 1b), each behind a card whose line the app writes (class `assistant.launch`), in `default` or `plan` mode (its stored mode, which never exceeds `default`, caps them), never bypass, only known repositories, within the cap of app-started agents, never inside a folder the app owns;
- create folders, move and rename nodes (slice 1b), never widening a session's reach and never removing; every change is in the audit with an undo;
- write reminders, todo tasks and inbox posts in its own folder (slice 1b);
- start readers within the budget and make proposals the user decides, at most 10 pending proposals of origin `assistant` at a time (slices 2 and 3);
- send messages that arrive as data, within the limits of 0050, never as a trusted sender (slice 5);
- change the focused node (slice 1b), from slice 4 on only in a turn that the user started.

In slice 1a it can only read the projection.

It cannot approve or answer anything, change a permission mode (its own included), a provider, a credential, a setting or a profile, remove a node (a move under a rule in the mode `always` leads to a removal after the days of the rule, and the move is in the audit with an undo), close or stop a session, type into another session, write a file or a note (until slice 6, and then only proposals the user accepts), run a command, browse, or read untrusted text. Its failures reach it as codes, so a hijacked start cannot read `gh` or git output back.

#### 7.4 Rules

Cleanup rule 9 also applies to automatic work: ignored files, current live views and startup backlog require cards; second/final looks and revision-based cancellation gate subsequent operations. Journal and terminal evidence preserve partial/unknown results. The external-process filesystem race limit is unchanged.

1. The tool set `assistant` is an allow-list: a command reaches the assistant only when its `toolSets` names `assistant`. The table of section 5 is the list.
2. Every command whose `toolSets` is `assistant` alone (the tools `assistant_*`, `reader_start`, `reader_result`, `proposal_result`, `janitor_rule_propose`) calls `requireAssistant`: an MCP caller with the tool set `assistant` whose session id is the profile's assistant in `AssistantRegistry`; `janitor_rules` does so for an MCP caller. Either check alone refuses.
3. No command result of the tool set holds untrusted text; the projection of section 3.3 builds every result.
4. The assistant session has no built-in tool, no connector and no channel to other sessions (section 6.5, P1, P2).
5. A reader has no tool, no MCP server and no file mention; its material reaches it only in nonce-marked blocks of its prompt file; its answer reaches the app only through the steps of section 3.7; its failure reaches the assistant only as a code.
6. Reader strings never reach the assistant; a reference reaches it only as the app rebuilds it.
7. Approvals are UI-only commands (`proposal_decide`, `access_decide`, `inbox_answer`, `hook_approval_answer`); none is in the tool set.
8. A move never widens a session's reach (section 3.5).
9. The janitor re-checks every match after the approval, with no `await` between its last look and `tree.remove`, and no session starts in a worktree that it is removing. It removes a task folder only when the folder holds nothing but the leaf of the task's session and browser tab leaves.
10. Notice and wake lines are fixed app text. A wake line is typed only under its guard, its turn never moves the focus, and the preferences notice is never typed (sections 3.6 and 3.10).
11. The preferences reach the assistant only as the text the user typed, confirmed or, in slice 6, accepted from a proposal.
12. Every call of the tool set that can change something is audited, and its row is written before it acts (from slice 1b, section 3.12).
13. The assistant is never a recipient: no message (replies included), no notice of another service, no call of another session on its folder, its leaf or its session (sections 3.1 and 3.11). Its own messages are never trusted.
14. Every start of the assistant is fresh; no transcript of it is read back; a session with a row in `assistant_sessions` is never resumed by the session module (section 3.2).
15. The grant of an assistant session takes the tool set `assistant` from `requiredToolSet` at every issue; `GrantStore` refuses another set for it, and a grant inside the Assistant folder for any other session.
16. The assistant starts in the mode `default` under `--restricted`; no command of the app changes its mode (the user's Shift+Tab in its terminal lasts until the next start).
17. Command failures reach the assistant as fixed codes with app text, and an input that fails its schema as the registry's `invalid_input`; the wrapper of section 3.12 replaces the text of every error that is no `CommandError`. No text of `gh`, git or hooks reaches it.
18. An approved proposal is performed at most once, and a suggestion only as its card showed it, through the assistant's own code paths and caller (section 3.9).
19. The Assistant folder is closed: only the assistant module creates, moves or removes nodes in it, the folder stays at the top level, and the seal holds whether the assistant is on or off (section 3.1).
20. A launch runs only after the user approves it: on the app's card for that request, or on the card of a proposal that names it (section 3.9). One click starts one launch. The user can lift the launch card with the class at `allow` or `notify` (section 3.4).

#### 7.5 Threats

The automatic-cleanup threat boundary includes initial/second/final exception checks, full-scope standing disclosure, revision invalidation, pre-operation cancellation and durable evidence. An assistant that moves a node into the scope has the documented delayed effect; it creates no standing grant.

| Threat | Rule | Test |
|---|---|---|
| A pull request title names the assistant and gives it orders | the title source `external` withholds it | the taint test of section 9 |
| An agent renames a folder to an instruction | the title source `agent` withholds it | taint test |
| An agent posts an inbox item that addresses the assistant | agent text in items is facts only | taint test |
| A reader result carries an instruction in a string | strings stay in the app; the card shows them quoted | `readerTaint.test.ts`; `validate.test.ts` |
| A reader names a node outside the candidates | refused | `validate.test.ts`; mutation |
| A reader hides words in the fragment or the host name of a reference | the app keeps only the reference it builds from the parsed parts | `validate.test.ts`; mutation |
| A page's address holds words that a launch takes for a prompt | the recognised id is parsed again and must have the same kind; else the app has no reference and launches nothing | `ReaderService.test.ts`; mutation |
| A pull request or a page names a file with `@path`, and the CLI attaches it | the environment switch, the replaced `@`, `--restricted` in an empty working directory | `prompt.test.ts`; `readerRun.test.ts`; P11; mutation |
| A reader reads a tab that the user closed to agents | `readerText` applies the rules of an agent's read | `BrowserTools.test.ts`; mutation |
| An error of `gh`, a page dialog or the CLI carries an instruction | a failed run gives a code with app text | `readerTaint.test.ts`; mutation |
| Two decisions, or a restart, perform a proposal twice | one conditional update claims it before anything runs; `interrupted` at start | `ProposalStore.test.ts`; mutation |
| The place or the mode of a suggestion changes between the card and the approval | the preview is built again and compared | `performSuggestion.test.ts`; mutation |
| A third caller kind fails open | no new `Caller` member; the tool set is on the MCP caller | `CommandRegistry.test.ts`; type check |
| Another session calls `assistant_*` | not in its tool set; `requireAssistant` refuses even through the registry | module graph test; mutation |
| The assistant widens a session's reach by a move | the no-widening rule | `organise.test.ts`; mutation |
| The assistant starts a task with more rights | the derived caller makes `task_start` apply the agent rules | module graph test; mutation |
| Built-in tools or connectors reach the assistant session | `--tools ''`, `--strict-mcp-config`, deny rules | P1, P2; `launchContribution.test.ts` |
| The preferences file is tampered with | the revision rule; the banner; the provider limit stated | `preferences.test.ts` |
| A cleanup removes unpushed or uncommitted work | the checks of section 3.8, before the card and after the approval; git's own check in `worktree remove` without `--force`; the card lists the ignored files that go, and a change in them after the card skips the match | `checks.test.ts` with real git fixtures; mutations |
| An agent names a program in repository, worktree or submodule configuration | every janitor Git call uses `GuardedGit` and the per-call settings of `hostGit`; checks, removal and branch deletion disable hooks, filters, drivers, transports and lazy fetches; the janitor keeps gitlinks before status and makes no fetch or stash call; the configuration gap of 0040 section 17 applies | `hostileRepository.test.ts`; the mutation of the initial gitlink check |
| A folder cleanup takes a node the card did not name | the check User content; the last look before `tree.remove` | `Janitor.test.ts`; mutation |
| A session starts or resumes in a worktree while the janitor removes it | the launch contributor of the janitor refuses the launch; a launch already on its way is `starting`, which fails the check Quiet | `Janitor.test.ts`; mutation |
| The assistant floods sessions with messages | the limits of 0050; audit | contract suite of 0050 with the assistant row |
| The assistant messages a reviewer and sways its verdict | the sender row decides alone, before every other relation | contract suite of 0050; mutations |
| A message of the assistant counts as the user's word | `trusted: false` in both message services; the settings handler refuses its leaf | contract suite of 0050; mutations |
| Wake lines drain the subscription | off by default; wake rate, daily wakes, quiet hours, the daily estimate | `events.test.ts` with a fake clock; mutations |
| A line that the app types submits the user's unfinished prompt or answers a dialog | `contextOnly` for the preferences notice; the guard of the wake line before the text and before the Enter; a menu that the CLI opens by itself is a stated limit (section 12) | planner and session tests; mutations |
| The assistant moves the focus while the user types in another pane | `assistant_focus` emits `keepKeyboard: true` so showing a pane keeps the keyboard in place, and is refused in the turn of a wake line | events test; mutation |
| Event lines or facts carry agent text | fixed lines; facts of ids, enumerations and known references | unit; taint test; mutation |
| A task the assistant started messages it or replies to it, or a swarm agent of its swarm does | `addressedRecipients` and `messageRelation` refuse every address of the assistant; the notice planner drops other notices; tasks the assistant starts get no progress paragraph | taint test; messages test; module graph test; mutation |
| The assistant changes the preferences without the user, or another note (slice 6) | always a proposal, `once` only, the sealed folder only; a decision covers only the proposals that the card showed; the trusted text moves only with `acceptedBy` | note handler, note access and preferences tests; mutations |
| A rule under `always` cleans what the user did not see (slice 6) | the checks, the second and the last look of section 3.8; ignored files, a browser tab with a live view, startup eligibility and stored rejected cleanup go on a card; `approve_always` compares the rule | janitor and proposal tests; mutations |
| The user drags the Assistant folder under an agent's folder, or the leaf out of it, and the agent writes rows, notes or mounts there or types into the assistant | the tree refuses the move (closed folder); `GrantStore` refuses a grant inside it; the scope guard and `scoped()` stand behind | tree contract suite; taint test; mutation |
| A task folder with a pull request title is dragged into the Assistant folder | the tree refuses the move | taint test; mutation |
| An agent calls a command that checks scope with `isWithin` directly (notes, mounts, browser tabs, layout, `session_list`, `ui_list_tree`) on the Assistant folder | no other session's scope folder contains the closed folder | taint test (direct-call cases); mutation |
| The assistant exits and the user's Resume spawns it with the `default` tool set, after an app restart or with the assistant off | `session_resume` hands every session with a row in `assistant_sessions` to the module, which starts fresh or refuses; `GrantStore` takes the set from `requiredToolSet` | lifecycle test; module graph test; mutation |
| A task row an agent wrote is moved into the Assistant folder, with its due reminder, or the disk writes a task line into the preferences note | `task_move` and `note_make_task` refuse for a sealed folder, whoever calls (section 3.1) | taint test; mutation |
| An agent's `task_start` or a page names a repository whose name spells an instruction | references outside the repositories of the user's own task starts reach the assistant as a hash; an agent's start and a repository's `origin` URL never make a repository known | projection test; `TaskStartStore.test.ts`; taint test |
| A hook notification's type spells an instruction | `assistant_inbox` gives `other` for an origin outside `KNOWN_ORIGINS` | projection test; taint test |
| An agent appends a forged turn to the assistant's transcript | no transcript is read back | launch contribution test (`--resume` absent); mutation |
| A hijacked assistant leaves words for the next session in a title | the handover takes the audit summaries without titles; the Activity view lists the write, with its undo | audit and own folder test; mutation |
| A browser tab's title reaches the assistant through the digest hook | the browser contributor gives the assistant nothing | launch contribution test |
| `gh`, git or a repository hook prints an instruction in a failing start | failures map to codes | taint test; mutation |
| The title or the id of a resource in a `coord:wait` item comes from an agent | lines rebuilt from origin and ids; a resource that is not built in is named by a hash | projection test; taint test; mutations |
| The launch ask shows only an opaque folder id, or hides part of what the started work receives | the card's line and facts come from `launchReason` in the app, with the assistant's words of the launch in full below them; the handler launches only after a card approval of that request | launch test; mapper test; P8; mutation |
| An agent renames a node between the titles dialog and the user's confirm | `ui_confirm_titles` skips a node whose stored title differs from the pair; the dialog shows the agent's title and says that an agent changed it | tree command test; `TitlesDialog.test.ts`; mutations |
| A name that the user pastes into a title spells an instruction in characters that nobody sees | the projection removes them and gives at most 200 characters of a title (section 3.3) | projection test; mutations |
| The user presses Enter in the rename box of an agent's title that shows in part or with escapes | the tree sends no rename (section 6.2) | `TreePane.test.ts`; mutations |
| A folder with the title of the setup folder is taken for it | the setup service finds its folder by the recorded id, never by a title (record 0052 section 4) | setup folder tests; mutation |
| The quick bar's Enter answers an open launch dialog | `assistant_ask` types through the typing guard | ask test |
| The quick bar's model proposes `assistant_ask` with words of its own | the command stands in no allow-list of the bar; `runProposal` runs it only from the rule `assistant` | quick bar tests; mutation |
| The state file names another session | the registry takes only the session the module started | state store test; module graph test |

### 8. Builder tasks

The cleanup half of w-always uses the distinct mutation prefix `w-always-clean:` and owns Sweeper, JanitorStore, automaticPolicy, AutomaticRuns, automaticStatus, cleanup schemas, terminal reports and JanitorStatus/ItemCard tests. Preferences work remains separate.

Slice 1a (Sonnet builders; each reviewed by an Opus agent that did not write it):

| Task | Owns | Must not edit | Depends on | Estimate |
|---|---|---|---|---|
| `c-assistant` (contracts) | `core/assistant/{types,schemas,caller,registry,auditStore}.ts` (`assistantMigrations` and the rows of `assistant_sessions` and `assistant_preferences`; `types.ts` declares `AssistantFactKind`, the settings with the wake defaults, and `JanitorSubject`), the command table of 1a with handlers that answer `not_built` (`core/assistant/commands.ts`, and `ui_confirm_titles` in `core/commands/treeCommands.ts`, whose test of UI-bound commands accepts a stated exemption), `core/commands/types.ts` (`toolSet`, `assistant`), `core/commands/scope.ts` (`addScopeGuard`), `core/commands/CommandRegistry.ts` (`setAssistantCalls`) with its test, `core/mcp/HttpAppMcpServer.ts` (the caller's `toolSet`, the grant options in the constructor), `core/mcp/types.ts` (the doc comment), `core/mcp/grants.ts` (`requiredToolSet`, `folderRefused` and the rules of `issue`, `declareToolSet` and `rescope`), `core/tree/types.ts` (`TitleSource`, `TRUSTED_TITLE_SOURCES`, `sealedBy`, the signatures of `seal` and `SealedTree`, `TreeSealedError`), `core/tree/sealed.ts` (`sealedFolderOf`), `treeMigrations.ts` (migration 3), a `seal` that answers `not_built` in both tree services, `TreeNode.titleSource` with `titleSource` as an optional field of `CreateFolderInput`, `CreateLeafInput` and the inputs of `SealedTree` and an optional third argument of `rename` (a missing one is stored as `unknown`), `core/notes/types.ts` (`CreateNoteInput.titleSource`), `core/profile/paths.ts` (`assistant`), `core/events/index.ts` (`AssistantEvent`), `core/inbox/delivery/types.ts` (`'assistant'`, `contextOnly`), `core/inbox/delivery/SessionNoticePlanner.ts` (`accepts` and the filter in `enqueue`), `core/isolation/types.ts` (`assistant.md` in the type and in `SESSION_FILE_NAMES`), `core/window/plainLine.ts` and `windowTitle.ts` (the exported helpers), `main/modules/session.ts` (the registry dependency, `setAssistantResume` and the hand-off of `session_resume`, the refusal in `scoped()`, the seal check of `createSessionWithLeaf` before the spawn, `TreeSealedError` in `toCommandError`, the hook it passes to `createHookCommandHandlers`), `core/hooks/approvals/hookCommandHandlers.ts` (the refusal of `session_set_mode`), `main/modules/ask.ts` (the refusal in the link check, the registry in `createNoticeDelivery`), `main/modules/{mcp,browser,coord,imports}.ts` (the registry dependency), the optional `isAssistantSession` dependency of the import handlers and the import worker, `core/tasks/{types,TaskStartStore}.ts` with their test and `main/modules/tasks.ts` (`startOf`, `userReferences`), the typed stub of `core/assistant/projection.ts` with the whole of `KNOWN_ORIGINS` (`w-title-sources` writes the rest), the smallest edit in any other file that a type change of this task needs to typecheck (the literals of the tree node types in renderer and test code take `titleSource: 'unknown'`), `main/context.ts`, `main/modules.ts` (the registry after the tree, the module after `setup`), `main/modules/assistant.ts` (stub), `app/scripts/parity.mjs` (a grant of the set `assistant` among the queried sets, so the reads list as "assistant set only"), `docs/parity.md`, the exports of the new names in `core/{assistant,commands,mcp,tree,window}/index.ts`, the tests of all of these, with `main/modules/{mcpGrants,askAssistant,sessionAssistant,assistantWiring}.test.ts` among them | renderer and other modules beyond those edits | | 0.75 to 1 day |
| `w-title-sources` | `core/tree/**` (the `titleSource` and the seal in the in-memory and the SQLite service, the contract suite with the seal's cases, the tree commands' mapping of `TreeSealedError`), every writer of section 6.2, the note services, the mount services, the swarm managers and `TreeFolders.ts`, `core/swarm/{types,manager/callerView}.ts`, `main/modules/swarm.ts` with its dependency on the registry in `main/modules.ts`, `core/commands/titleSource.ts` (`callerTitleSource`) with its test and its export, the import worker's input contract and its fork refusal, the browser tab leaves of `main/modules/browser.ts` (`:225`, `:329`), as its last step the change of `titleSource` from optional to required, which removes `titleSourceOf` of `core/tree/types.ts` (in `main/modules/session.ts` only `SessionWithLeafInput`, the `createLeaf` call of `createSessionWithLeaf` and the `titleSource` of `session_create`), the existing tests and contract suites whose tree calls the required argument breaks, `core/assistant/projection.ts` with `APP_LINE_TEMPLATES`, the label rule and the rule of known references, and its tests, `ui_confirm_titles` with its pairs, the refusals of `task_move` in `core/inbox/taskCommands.ts` and of `note_make_task` in `core/notes/createNoteHandlers.ts` for a sealed folder (section 3.1), the taint fixture `core/assistant/testing/taint.ts` and the part of `core/assistant/taint.test.ts` over the projection, the seal, `task_move` and `note_make_task`, the mutations of section 9 that start with `w-title-sources` or `w-assistant inbox` | `core/assistant/{preferences,handover,launchContribution}.ts`, `core/coord/**` and renderer, except the added `titleSource` in the test and setup files of both whose tree calls the required argument breaks; `core/inbox/delivery/**` | `c-assistant` | 2.25 to 2.75 days |
| `w-assistant-core` | `core/assistant/{preferences,handover,launchContribution,workingDirectory,instructions,stateStore,lifecycle,scopeGuard,commands,index}.ts` for the parts of 1a (the read commands, the administration commands, `assistant_preferences_confirm`, the wrapper with its fixed text for an error that is no `CommandError`) and their tests; the guards: the scope guard, the seal at enable and again at every start, `contextOnly` in `core/inbox/delivery/SessionNoticePlanner.ts` and `InMemoryNoticeDelivery.ts`, the recipient exclusion in `core/coord/types.ts` (`MessageFacts.isAssistant`), `core/coord/rules.ts`, `core/coord/messages/scope.ts` (`addressedRecipients`), `deliverGranted` of both message services, `core/coord/fakes.ts` and `main/modules/coordFacts.ts`, the call of `messageFactsOf` in `main/modules/coord.ts` (it passes `isAssistantSession` of the registry that `c-assistant` hands to the module), and the existing tests of `core/coord` whose tree calls `w-title-sources` changes, after it is done with them; the fork refusal in `core/import/handlers/index.ts`; `main/modules/browser.ts` after `w-title-sources` is done with it (the exception of its contributor at `:424-441`); the adders: `core/isolation/agentWritable.ts` (adder rows, `writableByOthers`), `agentWritableStore.ts` (the table and its commands) and `index.ts` beside them (the exports), the session ids that `SrtProvider`, `ContainerProvider` and `LocalProvider` pass to `addForLaunch`, and in `main/modules/session.ts`, after `w-title-sources` is done with the file, the stored-session add and the handle's `writableByOthers`; the fresh start, the handover, the working directory and its checks, the retirement of leaves, `resume()`; `main/modules/assistant.ts` with the gathering of `ProjectionFacts`, `main/modules/assistantModuleGraph.test.ts`, the part of `core/assistant/taint.test.ts` over the commands, the handover, the notices and the errors with the channels it adds to `core/assistant/testing/taint.ts`, after `w-title-sources` is done with both files, the module's `w-assistant` mutation block | `core/tree/**`, `core/commands/scope.ts`, `core/mcp/grants.ts`, renderer | `c-assistant`; from `w-title-sources` `projection.ts` for the read commands and `TreeService.seal` for the folder and every start (the builder works against the stubs; the module graph test needs both) | 2.25 to 2.75 days |
| `w-assistant-ui` | `renderer/panes/settings/AssistantSection.tsx` and its place in `renderer/dialogs/SettingsPanel.tsx`, `renderer/panes/assistant/AssistantLeafHeader.tsx` and its place and the resume answer in `renderer/panes/TerminalPane.tsx` (the paste line, the sign-in state, the `blocked` reasons, a leaf that failed retirement), the tree's menu entries ("Start fresh", "Turn off" or "Turn on", "Turn off and remove…") in `renderer/panes/tree/assistantMenu.ts`, their place and the display of the tree's refusal in `renderer/panes/TreePane.tsx`, the preferences banner and the hint above 16,000 characters in `renderer/panes/notes/PreferencesBanner.tsx` and their place in `NotePane.tsx`, with the styles in `notes.css`, `renderer/panes/SurfacePane.tsx` (the node id of the terminal pane), `renderer/panes/assistant/{assistantStore,assistantText}.ts` and `AssistantProblem.tsx`, the titles dialog and the confirmation of the removal in `renderer/dialogs/assistant/` with their kinds in `renderer/dialogs/{dialogStore.ts,DialogHost.tsx}`, the tests of all of these, their mutations in the `w-assistant` block, `e2e/assistant.spec.ts` for 1a, `app/README.md` for 1a | `core/assistant/**`, `main/**` | `c-assistant` | 0.75 to 1 day |

Order: `c-assistant`, then the worker tasks in parallel, then a whole-slice review by a fresh read-only agent and fix steps until a review finds no major (0042). `c-assistant` declares `AssistantFactKind` and the wake settings for slice 4 and `JanitorSubject` for slice 3, so that `assistant.json` and `KnownOrigin` have their final shape. The terminal parts of P1, P2 and P4 run before 1a ships (section 11). The assistant session start is refused unless `AGIDE_ASSISTANT` is `on`; this switch goes when the terminal parts of P1, P2 and P4, and P8, are answered. Slice 1b waits behind it until P8 passes. The lead of the slice writes `scripts/e2e-real-assistant.mjs` (section 9) after the worker tasks of 1a, before it ships; `w-assistant-actions` adds the launch part, the run `approval`. The user runs it with the terminal parts of the probes.

Slice 1b, after the review of 1a finds no major:

| Task | Owns | Must not edit | Depends on | Estimate |
|---|---|---|---|---|
| `c-assistant-actions` (contracts) | the command table of 1b with handlers that answer `not_built`; the types and inputs of 1b in `core/assistant/{types,schemas}.ts`, with `askTextRefusal`; `core/commands/{types,CommandRegistry}.ts` (`rawInput`) with their tests; the `toolSets` of the own-folder commands in `core/inbox/{taskCommands,inboxCommands}.ts`; the class `assistant.launch` in `core/permissions/{classTable,types,inspector,hookInspectorContract}.ts` with their tests; `core/inbox/types.ts` (`AppLine`); the signatures of `takeCardApproval` and of the mapper's `appLine`, with stubs that typecheck; `typingRefusal` in `core/session/agentText.ts`, whole, with `agentTargetRefusal` calling it; `main/modules/inbox.ts` (`setAppLine`); `main/modules/session.ts` (`typingRefusal` on the handle); `cardRevision` in `core/inbox/itemText.ts`, `cardRevisionOf` in `core/hooks/approvals/heldItem.ts`, the revision in `hook_approval_answer`, in `HookApprovalBroker.answer` and in `ApprovalPort` (`core/hooks/{types,hookCommands}.ts`, `core/hooks/approvals/{approvalPort,hookCommandHandlers}.ts`); `folder()` in `core/setup/SetupService.ts`; `offersUndo`, `OWN_FOLDER_COMMANDS`, `ASSISTANT_TOO`; `main/modules.ts` (the assistant module's dependencies: the broker, `setAppLine`, the permission service, `coord`, `setup`; the module reads the folders of swarms and task starts through a `SwarmStore` and a `TaskStartStore` of its own over the profile database, and the rows that name a folder through `core/assistant/folderUse.ts`); `docs/parity.md` | renderer, `core/tree/**` | 1a | 0.25 to 0.5 day |
| `w-assistant-actions` | `core/assistant/{launch,organise}.ts`; the audit in `auditStore.ts`; the commands of 1b, the list of reads, and the checks and rows of the wrapper in `commands.ts`; the class in the allow rules of `launchContribution.ts`; the audit summaries in `handover.ts`; the actions and the own-folder tools in `instructions.ts` with `ASSISTANT_INSTRUCTIONS_VERSION` 2; their tests and the cases of 1b in `taint.test.ts` and `testing/taint.ts` (all in `core/assistant`); `takeCardApproval` in `core/hooks/approvals/HeldApprovalBroker.ts` and the reminder of a launch in `terminalDialogReminder.ts`; the app line in `core/inbox/HookItemMapper.ts`; the omitted `starterSessionId` in `core/tasks/TaskStartService.ts`; `main/modules/assistant.ts` and `main/modules/assistantModuleGraph.test.ts` for 1b; the run `approval` in `scripts/e2e-real-assistant.mjs` with its test `main/realAssistantScript.test.ts`; the lines of section 10 on 0028 and 0043; their mutations in the `w-assistant` block | `core/tree/**`, `core/mcp/grants.ts`, `core/quickbar/**`, `core/hooks/approvals/heldItem.ts`, renderer | `c-assistant-actions` | 2 to 2.5 days |
| `w-assistant-ui-actions` | `renderer/panes/assistant/AssistantActivityPane.tsx` with Undo and `openActivityPane.ts` beside it; the pane type `agide/assistant` in `core/blocks/firstParty.ts` and `renderer/panes/paneComponents.tsx`, with its title and icon in `renderer/layout/{hostModel,tabModel}.ts`; the button "Activity" in `renderer/panes/settings/AssistantSection.tsx`, since the rows outlive the folder and its menu; the parts of the view (`activityModel.ts`, `useAssistantActivity.ts`), of the header link (`openLaunches.ts`, `OpenLaunchBanner.tsx`) and of the card (`appLine.ts`, `CardFacts.tsx`) beside their components; the menu entry "Activity" in `renderer/panes/tree/assistantMenu.ts` with its action in `renderer/panes/TreePane.tsx`; the link to an open launch card in `AssistantLeafHeader.tsx`; `renderer/panes/inbox/ItemCard.tsx` (the facts, the quoted blocks, the closed Details with their agent-text mark, no button "Open session to answer" for a launch); the wait line of a launch in `core/hooks/approvals/heldItem.ts` and `renderer/panes/inbox/HookApprovalActions.tsx`, which also sends the revision that the user read and asks for a second look when the card changes; the quick bar rule `assistant` in `core/quickbar/**` and `renderer/quickbar/**`; their tests and the parts of 1b in `e2e/assistant.spec.ts`; `docs/blocks.md`, `app/README.md` for 1b and the line of section 10 on 0053; their mutations in the `w-assistant` block | `core/assistant/**`, the other files of `core/hooks`, `main/**` | `c-assistant-actions` | 0.75 to 1 day |

Order: `c-assistant-actions`, then the worker tasks in parallel, then a whole-slice review as for 1a. P8 runs before 1b ships, and the launch part of `scripts/e2e-real-assistant.mjs` is written with it.

Each task of 1a and 1b also owns the existing entries of `app/scripts/mutation-checks.mjs` whose `from` text it changes.

Later slices:

| Task | Owns | Depends on | Estimate |
|---|---|---|---|
| `c-proposals-readers` (slice 2, contracts) | `types.ts`, `schemas.ts` and the migrations of `core/proposals` and `core/readers`, with the payload and result of every proposal kind (cleanup and rule included); the commands of both modules with handlers that answer `not_built`; `core/browser/types.ts` (`readerText`, `hasView`) with both in `main/modules/browser.ts`: `hasView` complete, `readerText` answering `source_unreadable`; `core/events/index.ts` (`ReaderEvent`, `ProposalEvent`); the parameter `unchanged` and the class in the mode `deny` in `createAssistantLaunch` of `core/assistant/launch.ts` with their tests; stubs of `main/modules/proposals.ts`, `readers.ts` and `janitor.ts` and their place after the assistant module in `main/modules.ts` and `main/context.ts`, with the lists of services in `m3Modules.test.ts`, `editorModuleGraph.test.ts` and `notesModuleGraph.test.ts`, and with the dependencies of each: all three get the tree, the assistant registry and the `AssistantHandle` of section 6.2; the proposals also the inbox, typed `InboxService & { holdEvents?(): EventHold }` as in the constructor dependencies of `Scheduler` in `core/inbox/Scheduler.ts`; the readers also the sessions, the profile, the browser and the proposals; the janitor also the sessions, the launch contributors, the profile, the inbox, the browser and the proposals; `core/assistant/types.ts` (`AssistantHandle`) and `init` of `main/modules/assistant.ts` (the handle it builds; its start at app start runs after the last module, since the handover lists the open proposals); the open proposals and the enabled rules in `buildHandover` of `core/assistant/handover.ts`, the rules from `enabledRules(): readonly JanitorRule[]` on the service of the janitor stub, which answers an empty list, with `JanitorRule` in `core/janitor/types.ts`; the audit summaries of `reader_start`, `assistant_suggestion_apply` and `janitor_rule_propose` in `core/assistant/auditText.ts` (`callSummary`, with `idText` for ids); the lines on readers and proposals in `core/assistant/instructions.ts`; the line template of `assistant:suggestion` in `core/assistant/projection.ts` with its case in the projection test; the expected tool set of the tool set test; `docs/parity.md` | slice 1 | 0.5 day |
| `w-proposals` (slice 2) | the rest of `core/proposals/**` with its tests, `proposalTaint.test.ts` among them; `main/modules/proposals.ts` with the performer of suggestions, and `main/modules/proposalsModule.test.ts`; `ProposalCardActions.tsx` with the card of every kind and its place in `ItemCard.tsx`; the section on proposals and readers in `app/README.md` | `c-proposals-readers` | 1.25 to 1.5 days |
| `w-readers` (slice 2) | the rest of `core/readers/**` with its tests, and `main/readerTaint.test.ts`; the readers' model and estimate in `AssistantSection.tsx` and the part of the paste line on a reader in `AssistantLeafHeader.tsx`, with their tests; `readerText` in `core/browser/BrowserTools.ts` with its cases in `BrowserTools.test.ts` and its wiring in `main/modules/browser.ts`; a print seam that keeps the late output of a CLI that it stops (`hostToolsProcess` in `core/summary/summaryProcess.ts` and its test); the field `cut` of `readSummaryInput` in `core/summary/transcriptInput.ts` and its test; `PASTE_WARNING`, the text of the paste line in `renderer/panes/assistant/assistantText.ts`; `main/modules/readers.ts` and `main/modules/readersModule.test.ts`; `scripts/e2e-real-readers.mjs` with its test `main/realReadersScript.test.ts` | `c-proposals-readers` | 2.25 to 2.75 days |
| `w-janitor` (slice 3) | `core/janitor/**` with every git call through `GuardedGit` (it uses `core/review/capture/guardedGit.ts`, to which it adds the option `confirm` of a call), `main/modules/janitor.ts` (it fills the stub of `c-proposals-readers`, `enabledRules` included, and registers the performers of the kinds `cleanup` and `rule` and the launch contributor; its dependencies include the setup service, and its store restores holds from `janitor_removals`), `readState` in `core/tasks/GhPullRequestReader.ts` and its test, `renderer/panes/settings/JanitorSection.tsx` (the rules with their preview, the kept nodes) and its place in `renderer/dialogs/SettingsPanel.tsx`, the lines on cleanup rules in `core/assistant/instructions.ts`, the line templates of `janitor:*` and `assistant:rule` in `core/assistant/projection.ts` with their cases in the projection test, `janitor_rules` in the check of the undo of a `create_folder` (`folderInUse` in `core/assistant/folderUse.ts`, section 3.12) with its test, its commands in the expected tool set of the tool set test and in `docs/parity.md`, the janitor part of `app/README.md` (after `w-proposals` is done with the file); the outcomes of a cleanup in `renderer/panes/inbox/{proposalCard.ts,ProposalCardActions.tsx}`, with git's words as a quote; the required identity is in `core/proposals/{types,schemas}.ts`; edits no other file of `core/assistant` or `core/proposals`, `core/session`, `core/tree`, `core/browser` or `core/swarm` | `c-proposals-readers` | 2.75 to 3.5 days |
| `w-assistant-events` (slice 4) | `core/assistant/events.ts` (facts, digest, wake check and guard, estimate) with its tests; the types, schemas, commands and instruction lines of slice 4 in `core/assistant/`, with the refusal of `assistant_focus` in the turn of a wake line and `assistant_spend` in `auditStore.ts` and the counts of the digest in `handover.ts`; the guard in `core/inbox/delivery/{types,SessionNoticePlanner,InMemoryNoticeDelivery,ScriptedDeliverySessions}.ts`, the new `core/inbox/delivery/noticeGuard.ts` and `createNoticeDelivery` of `main/modules/ask.ts`; `inputSincePrompt` in `core/session/PtySessionService.ts` and in the handle of `main/modules/session.ts`; the refusal over the assistant's estimate in `core/readers/ReaderService.ts`, at the start of a run and when a queued run gets its place; `main/modules/assistant.ts`; `main/modules.ts` (the assistant module gets `agents`, for `sessionTotals` of its usage engine); the fact kinds, the quiet hours and the estimate in `AssistantSection.tsx`; for slice 4 the tool set test, the taint cases, the mutations, `app/README.md`, `docs/parity.md` | slices 1 to 3 (its facts include reader runs, proposals and janitor cards) | 1.5 to 2 days |
| `w-assistant-messages` (slice 5) | the sender row in `core/coord/rules.ts`; the fixed title and `trusted: false` in `core/coord/messages/SqliteMessageService.ts` and `core/coord/InMemoryMessageService.ts`, with the cases of `core/coord/messageServiceContract.ts`; the refusal of the leaf in `writeCoordSettings` (`core/coord/leases/createLeaseHandlers.ts`) and its wiring in `main/modules/coord.ts`; the `toolSets` of `message_send` in `core/coord/commands.ts`; `ASSISTANT_DENY_RULES` without `mcp__app__message_send` (the allow rule follows from the tool set), the instruction lines and the audit summary of a send, all in `core/assistant/`; for slice 5 the tool set test, the mutations, `app/README.md`, `docs/parity.md` | slice 1b (the audit and the Activity view) | 0.5 to 0.75 day |
| `w-always` (slice 6) | the path under `always` and `always` of the cleanup performer in `core/janitor/{Janitor,types,schemas,commands}.ts`, `hasView` of the browser handed to it in `main/modules/janitor.ts`, and the mode in `JanitorSection.tsx`; `approve_always` in `core/proposals/**` and its button in `ProposalCardActions.tsx`; in `core/notes/` the tool sets (`commands.ts`), the folder check and the forced proposal (`createNoteHandlers.ts`), the offer and the digest of `note.change` (`noteAccess.ts`) and `acceptedBy` (`types.ts`, `SqliteNoteService.ts`, `InMemoryNoteService.ts`, `noteServiceContract.ts`); the texts on the digest in `core/access/{types,accessCommands}.ts`, which carry the ids-only proposal digest and displayed revision; `noteId` and consecutive accepted trust in `core/assistant/preferences.ts`, identity, recovery and mode assignment in lifecycle, the recovery journal in auditStore, shared notes policy and strict previews, dynamic broker offers and internal settlement, and both acceptance surfaces, with the types, schemas and instruction lines there; `main/modules/assistant.ts`; for slice 6 the tool set test, the mutations, `app/README.md`, `docs/parity.md` | slices 1 to 3 | 1.25 to 1.75 days |

Mutation entries go into `app/scripts/mutation-checks.mjs` under the prefixes `w-assistant`, `w-title-sources`, `w-readers`, `w-proposals`, `w-janitor`, `w-always`; each builder writes the exact `from` and `to` over its own code and runs `node scripts/mutation-checks.mjs '<prefixes>'` with no `SKIPPED` line.

Each task writes the lines of section 10 that belong to its slice and its files, unless another row names them.

Builder notes:

- The assistant module registers its resume function, the scope guard, `setAssistantCalls` and (1b) `setAppLine` in its `init`. No other module launches or resumes a session during `initModules`; the assistant module's own start at app start begins after its registrations, `init` does not wait for it, and IPC is registered after `initModules` (`main/index.ts`). From slice 2 on, that start begins after the last module of `initModules`, since the handover lists the open proposals and rules: the module's handle has `begin(facts)`, which `initModules` calls as its last act, after `mcp.start()`, with functions that answer the open proposals and the enabled rules. `started` settles when that start ends, or in `dispose`. The grant rules, the refusals and the notice filter hold from the registry alone, before the assistant module starts; the module graph test issues a grant and checks that the rules apply to it.
- A launch without a session (`toolCommand` of a provider) records the adder `profile`. The stored-session add passes each stored session's id.
- The creates of `SealedTree` emit the same `tree.node_created` event as those of the service, since the session module pairs the assistant's leaf from that event.
- The seal check of `createSessionWithLeaf` refuses when the target folder or one of its ancestors is sealed, with the `TreeSealedError` the tree would throw, before the mkdir and the spawn.
- The assistant's contributor calls `mcp.configFor` before the spawn; a session without a grant is refused there, and no leaf is made.
- `KNOWN_ORIGINS` lives in `core/assistant/projection.ts` next to `APP_LINE_TEMPLATES`, so the projection test and the taint test read one list.

### 9. Test plan

Cleanup coverage includes startup persistence/restarts, delivery without rules after a journal outage, full ItemCard rendering, unchanged hard content protection, ask edit/restore versus automatic revocation, stale/expired/double decisions, false/missing/throwing grants, commit rollback, preserved Keep outcomes, required standing-command revision, one-click settings revocation and cancellation. The fixtures also cover a legacy card without standing disclosure, a changed automatic second look, rejected shutdown work, late removal settlement, branch failure followed by tree success, exact status sentences and escaped real preview paths. Existing guarded-Git tests remain required.

Learned-preferences coverage uses registered access and merge handlers with both note services, inspecting stored text, revision history, proposal states and trusted rows. Cases include complete membership changes before and during queued acceptance, missing selection tokens, invalid partial batches, accepted authorship, trust gaps, file refusal, metadata-only settlement, former sessions and current offers. Recovery cases include interrupted starter bytes, preserved orphan leaves, invalid and restored identities, stale buttons, and journal/state-write interruptions with storage reopened. Renderer cases bind the loaded selection, discard obsolete responses and escape both models. Mutations target those boundaries, including partial batches, command forwarding, reuse, old-row cleanup and recovery buttons. Port and in-memory file tests establish app behavior; they do not establish real-CLI or arbitrary filesystem-race coverage.

Every unit and module test that starts a process (the janitor's git fixtures, the readers' fake print process, the module tests over `startAppModules`, whose setup module checks `claude` and `gh`) runs in the Linux test container only, under the repository's rule for suites that start and signal processes; the other unit tests below start none. The hidden end-to-end run with a fake CLI runs as the other end-to-end specs do.

- **Taint test** (`core/assistant/taint.test.ts`, the centre of the adversarial tests; 1a, extended in 1b; its direct calls of commands of the session and browser modules stand in `main/modules/assistantModuleGraph.test.ts`, which starts processes). A fixture writes one marker string into every untrusted channel: a folder renamed by an MCP caller, a task folder from a pull request title, a browser tab title and URL path, an imported session's title, a session label from a transcript scan and one from an agent, an agent's inbox post and an approval item's input, a `coord:wait` item whose resource title holds the marker, a note by an agent, a reminder an agent made in its own folder, a transcript line, a message body, a session summary, a prompt source of an agent's task, a Jira key of an agent's task start whose project key holds a marker of its own form, an agent-titled note that the user removed and restored, a note the user captured from an agent's inbox item, a note whose first heading the user deleted, so an agent's second heading became the title, a pull request reference whose repository name holds the marker, a hook `Notification` whose type holds the marker (with other notifications on), and a failing task start whose `gh` stderr, git stderr and session error hold the marker. It adds the tree moves that would change what the folder rules see, each of which the tree refuses for the UI caller and for an MCP caller alike: (a) the user drags a task folder with a pull request title, and the reminder and task rows of an agent in it, into the Assistant folder; (b) the user drags the Assistant folder under a folder an agent session is scoped to; (c) the user drags the assistant's leaf out of its folder; and a removal of the folder, its leaf and its note. The user and an MCP caller then each move an agent's task row with a due reminder into the Assistant folder with `task_move`, and `note_make_task` runs on a task line that a disk change wrote into the preferences note: each call is refused, and the task, its reminder and the task list are unchanged. It adds a direct call for every caller of `isWithin` over the caller's folder, made by an agent session scoped to another top-level folder: `note_create` in the Assistant folder, note list and search, `mount_create` in it, opening a browser tab in it, a layout binding of its leaf, `session_list`, `ui_list_tree` on it, `session_send_text`, `session_get` and `session_read_output` on the assistant's session, `inbox_ask` linked to its leaf, and a task row, a reminder and an inbox item in it. It then calls every command of the tool set `assistant` with valid inputs, builds the handover and every notice and wake line, sends a message and a reply to the assistant from a task it started and from an agent of its swarm, and checks that no answer, line or handover contains the marker or its first 12 characters, that every move, removal, direct call and send is refused or lists nothing of the folder, and that the tree after the refusals is unchanged; the assert message names the command, the move or the channel that leaked.
- **Tool set and grant** (1a): a session of tool set `assistant` lists exactly the allowed rows of section 5 for the slices built (a snapshot whose assert message names the extra or missing id); every other tool name answers `not_found`; a `default` session does not list any `assistant_*` command; `registry.invoke('assistant_tree', {}, { kind: 'mcp', sessionId: <other>, folderId })` answers `refused`; the same with the assistant's session id and no `toolSet` answers `refused`. `GrantStore.issue` for a session with a row in `assistant_sessions` gives the tool set `assistant` with no declaration, at the first launch and after an exit and a revoke; `issue` with another explicit set and `declareToolSet` with another set throw; `issue` and `rescope` of another session into the Assistant folder throw; after each refusal the earlier grant keeps its token, folder and tool set. In 1b the sets `default` and `worker` list the own-folder commands and the set `reviewer` lists none of them, and `tools/list` of the assistant holds `assistant_launch` with an object schema.
- **Closed folder and scope** (1a): the tree contract suite refuses, for the UI caller and an MCP caller, a create in the sealed folder, a move into it, out of it and within it, a move of the folder under another folder, and a removal of the folder, its leaf, its note or a node in it; a reorder of the folder among the top-level nodes passes; the sealed handle does each of these in its folder and answers `not_found` for a node outside it and after `unseal`; `seal` answers `not_found` for an unknown id, a leaf and a nested folder; the seal holds after a restart with the assistant off and with an unreadable state file (from the rows of `assistant_sessions`), and a state file that names a folder without a row and without the seal seals nothing. For each command that calls `requireInScope`, an MCP caller of another session gets `out_of_scope` for the Assistant folder and a node in it, with the sealed tree and again with a tree fixture that places the folder within the caller's folder, so the guard alone answers; a session module test calls `scoped()` with a tree in which the assistant's session lies in the caller's folder and checks the refusal, and the same for the link check of `inbox_ask`; the assistant's own call passes.
- **Messages and notices** (1a): `message_send` to the assistant answers out of scope for the relations `parent`, `swarm_caller`, `scope` and `child`, for a swarm address that would name it, and for a `replyTo` of a message the assistant sent (the fixture stores one), and stores no row; `message_peers` does not list it; the planner of `createNoticeDelivery` drops, for an assistant session, an `ask`, `access`, `coord` and message notice and one without a source, reports `failed` for each, and delivers an `assistant` one; a notice with `contextOnly` is not typed into an idle session, neither when it is queued nor at the next idle state, does not hold up a notice behind it, and goes with the next prompt as context.
- **Projection** (1a): each title source shown or withheld; a trusted title on one line, without each kind of hidden character and without an escape, cut to 200 characters between two characters, `null` when nothing is left, and unchanged in other scripts and with emoji; each descriptor, that of a Jira tab without its site; scanned and agent labels withheld; a reference of a known repository shown and one of an unknown repository (a task start, a label, a tab) given as `refHash`, the same hash for the same reference, also when the case of its repository name differs; a repository that only an agent's task start names, and one whose `origin` URL a fixture changed, stay unknown; `userReferences` (`TaskStartStore.test.ts`) gives the references of the user's pull request and Jira starts, and none of a prompt or of an agent's start; each line template rebuilt from origin and payload ids, with a built-in resource by its id and any other by its hash, and a stored `message` never in the answer; an origin without a template gives facts only; an origin outside `KNOWN_ORIGINS` (a `hook:Notification:` type the mapper does not know) reaches the assistant as `other`; each list of the inbox answer ends at its limit with the newest items in it, and `open` counts all.
- **Titles confirm** (1a): `ui_confirm_titles` sets `user` on a node whose stored title equals its pair, and skips a node renamed between the dialog and the call, which keeps its source.
- **Setup folder** (1a, `SetupService.test.ts`): the service finds its folder by its recorded id (0052 section 4); another folder with the same title is not taken.
- **Errors** (1a, in `taint.test.ts`): a read command whose service throws an error with the marker answers `failed` with the fixed text of section 3.12, and the app log holds the message.
- **Command registry** (1a, in `CommandRegistry.test.ts`): a call of a command of the set by the assistant goes through the wrapper, which gets the command id, the input after the schema, the caller and a `run` that runs the command once; a call by the user or by a caller of another set, a command that does not name the set, and an input that fails its schema do not reach it; a `CommandError` of the wrapper keeps its code; without a wrapper the command runs.
- **Organise** (1b): each operation; `$n` in each field that takes a node id, and a later, a malformed and a non-`create_folder` reference (`invalid_reference`); each refusal code, a leaf as the parent (`parent_not_folder`) among them; a malformed batch answers `invalid_input` and changes nothing; the widening cases (a folder into a session's folder, a session leaf into a wider folder, a leaf to the top level, a top-level session leaf moved into a folder, a session leaf moved down into a folder with a lease resource, a folder of session leaves and a folder that is a session's scope moved under a folder with a lease resource, each with the session running and exited, a move inside one reach allowed); `create_folder` and a move target inside the folder of a setup leaf, a swarm's folder and a task folder refused, a task folder itself moved; the batch stops at the first refusal and keeps the earlier operations with their audit rows; the title source `external` gives the created or renamed node that source and the summary "title from a reader".
- **Undo** (1b): a move, a rename with its title source and a created empty folder undone; two moves of one node between folders and two renames of one node undone from the latest back; a move and a rename undone after another node takes a place above the node; two nodes moved into one folder undone in either order; `skipped` with the node unchanged when the parent (a move), the title or the title source (a rename) or one of the three (a created folder) differs from the stored state, one case each, for a second Undo of one row, and when the previous parent is gone; a claim that cannot be stored changes nothing; when the end of an undo cannot be stored, a second Undo is `skipped` and the order stays, also over a new store on the same database, with a move within one folder as the case; an undo that the tree refuses can be tried again; `skipped` with the folder and the row unchanged when the folder holds a node, has a project summary, or is named by a task, a reminder, an inbox view or a lease resource (one case each); an interrupted move to another folder that happened is undone, and one that did not is `skipped`.
- **Audit and own folder** (1b), through the real registry: every command of the set writes a row, except the reads of section 3.12 (the assert message names the command); the row is `pending` with its undo data while the operation runs; a first write that fails runs nothing and answers `failed`; a `pending` row turns `failed` with `interrupted` at the next start; a `CommandError` gives `refused` or `failed` by its code; the assistant's caller with another `folderId` is refused by each own-folder command, the reads included, and nothing changes; a call of a `default` session runs without the wrapper and writes no row; `task_list` shows a task that a former assistant session made and one that the user typed; `startRetention` removes the rows past their time; `assistant_audit_list` with `before` gives each older row once, among rows of the same time too; after a `create_folder` and a `rename` of the assistant the Activity view shows both titles, and the handover of the next start holds both rows and neither title.
- **Launch** (1b): an input of neither kind answers `invalid_input`; the derived caller places the task in the chosen folder; the pre-checks give `bypass_refused`, `mode_above_cap`, `unknown_repository` and `parent_refused`; with the stored mode `plan` a task without a mode shows and starts `plan`, and one with `default` answers `mode_above_cap`; each `details.code` of `task_start` and each error of `swarm_start` maps to its code and fixed text by the table of section 3.4, `gh_not_signed_in` and `no_repository` included, and a `not_allowed` after passed pre-checks maps to `session_failed`; the answer holds no title; the card that `HookItemMapper` posts for the request carries the line of `launchReason` with `textAuthor: 'app'` and no details, the facts (folder path, re-parsed reference, mode, repository, base) and the whole `instruction` or prompt text of a task and the goal and every agent prompt of a swarm as quoted blocks at the bounds of the schema, and the raw input only in Details; a swarm's card shows the defaults of the schema, the budget, the time limit, the tier, each agent's mode after the cap, and `connectors` and `mayStartSwarms`; a hidden character shows as its escape; a prompt with an `instruction` and a prompt above 3,000 characters each show their fact; a launch with no card approval answers `not_approved` and starts nothing, and a second identical call after one approval does too, and of two equal held requests each needs a click of its own; a call whose `instruction` carries spaces around it and a swarm definition that leaves its defaults out match their card's approval, and a call that differs from the card in one argument does not; a target folder renamed between the card and the call answers `not_approved` and starts nothing, also when an equal request has a card with the new name; an allow with the revision of another card is refused, the request goes on waiting, and an allow with the revision of its own card starts it; a terminal allow during the hold and one after the wait limit end as `not_approved`; with the class at `allow` or `notify` the launch runs without a card approval and the allow rules hold `assistant_launch`, with `approve`, `draft` and `deny` they do not, and a change from `allow` to `approve` in a running session makes the next launch answer `not_approved`; the wait line and the reminder of a launch name the card; the prompt of a task the assistant starts holds no progress paragraph; the agent cap alert is posted in the parent folder with the assistant's session id.
- **Broker** (1b, `HeldApprovalBroker.test.ts`): an allow with another revision than the item has, or without one for a card that has one, throws `superseded` and settles nothing; an allow without one for a card that has none works; `takeCardApproval` after an allow answers true once, and false for another revision; after a deny, an expiry and a close it answers false; each click on the cards of equal waiting requests gives one approval, so a further `takeCardApproval` answers false; an approval that no call takes is gone after the wait time (fake clock), after a `Stop`, a `StopFailure` and a `UserPromptSubmit` of the session, and after `launched` and `forget`, and stays after those of another session and after the result of a background agent.
- **Lifecycle** also covers crash recovery after folder, seal, note and state writes, failed leaf pointers, rejected stops, cancellation and real-path directory checks. Every start finishes with a final status. The working directory and its `.agide-assistant` parent refuse symbolic links; parent instructions, app data and other writers are checked along both the written and real paths.
- **Lifecycle** (1a; the state machine in `core/assistant/lifecycle.test.ts` over ports, without a process): enable, app start, "Start fresh" and the user's Resume each spawn a new session with the handover file and without `--resume`; the module allocates the id and writes its row before `SessionService.create`, and the leaf it then makes through the sealed handle pairs with the session; a second start after the first seal ("Start fresh", and an app start) gets its new leaf; a `session_create` into the sealed folder refuses before any spawn and leaves no session; the previous leaf, and the leaf of every other row without `retired_at`, the row of the new session left out, retired only when every check of section 3.2 holds; a "Start fresh" that the login or the working directory refuses leaves the present session running and the state `ready`; a first enable that stops at the login leaves the sealed folder with the note, and the next enable and an app start use both; after an app restart with the assistant off, Resume on the former leaf refuses and spawns nothing, and with the assistant on it starts fresh; Resume on a leaf whose retirement check failed (a fixture breaks one check) starts fresh or refuses the same way and never runs `--resume`; a state file that names another session leaves that session and its leaf untouched and gives it no tool set; the working directory does not depend on `AGIDE_SESSION_CWD` or `AGIDE_TASK_BASE`, passes the data directory check, and a directory with a file the CLI does not write, one within the agent-writable directories, and (unless the terminal part of P4 has shown that parent files do not load) one with a `CLAUDE.md` above it refuse the start; a second start with the srt provider, the container provider and the local provider with the Bash sandbox on passes, since the registry's row of the working directory has only assistant sessions as adders, and the same start refuses when a fixture adds that row for another session; it refuses too when another session launches in that directory or below it after the assistant's row covers it, when `extraWritePaths` names a directory above it, and when the covering row has no adder; after the assistant's first start, a session in a directory above refuses the next one, and the start passes once the forget command that the state gives ran; the state gives no command while an entry of the present source refuses; a database whose `agent_writable` version is 0, 1 or 2 has the adders table before the first add; an import in `fork` mode of a session with a row is refused; a failed add of the stored sessions' directories whose write succeeds during the assistant's launch is seen by the check; a launch whose delivery is `inbox-dir` (a provider without the http transport, and a planted sandbox flag with `bashSandboxLoopback` off) is refused; a grant that throws refuses the launch: no process starts, no leaf is made, and the state is `blocked` with `no_grant`; Resume on a former leaf while the assistant runs refuses and focuses the present leaf; `session_set_mode` on an assistant session refused.
- **Launch contribution** (1a): the arguments hold `--restricted`, `--tools ''`, `--strict-mcp-config`, `--disable-slash-commands`, `--model` and the session file, and never `--resume` or `--continue`; the whole launch holds `--permission-mode manual` once; the settings hold every deny rule, the message tools of `coord-messages` among them, and `crossSessionInbound: 'refuse'`; the allow rules equal one rule per tool of the set except `assistant_launch` (in 1a the read commands; in 1b the list of section 5 without `assistant_launch`, and with it while the class is `allow` or `notify`); the contributor gives nothing to another session; the merged output of every launch contributor for the assistant's session id equals the table of section 6.5, the browser contributor's `UserPromptSubmit` hook and `agide-browser` server absent.
- **Preferences** (1a): a user save is readable at once, within `typingRevisionMinutes` of the save before it too; a disk change gives the older text with `changedOutside`; a user save on top of an unconfirmed disk change stays unread, also after a restart and after `saveToFile` or `makeInline`; "Confirm" with the revision on screen makes the note's text current and with an older revision changes nothing; off, a disk change and on again gives the older text with `changedOutside`; off, a user save and on again gives the saved text; the renderer's Confirm is disabled under a conflict and sends the editor's version; no row gives an empty text; the cap at 16,000 characters; a save and a confirm that move the row queue `assistant-prefs` with `contextOnly`, and the first write of the row queues nothing. Slice 6: a change with `acceptedBy: 'user'` moves the row and queues the notice; an agent's change without it does not, nor does an accepted one on top of an unconfirmed disk change.
- **State file** (1a): every case of fail-closed reading, as the quick bar's store tests.
- **Ask** (1b): `assistant_ask` writes the text, then after the submit delay Enter as a second write, as `sendText` does; a line break, a hidden character, a leading `!`, `/` or `#`, and an `@` at the start, in quotes and inside a word are refused; a busy assistant, an open dialog (`holdsDialog`, a held launch approval included), an earlier text on its way and an assistant that is off each answer `sent: false` with the reason and write nothing; a dialog that opens between the text and the Enter stops the Enter; `agentTargetRefusal` refuses a session's own terminal.
- **Quick bar** (1b): through `quickbar_resolve`, text after `>` gives the proposal of the rule `assistant` with the assistant on and off; a line break, a tab, a hidden character, 2,000 and 2,001 characters after `>` give the proposal or the reason and start no model run; the field takes 4,000 characters; other text above 500 characters answers `too_long`; a model answer that names `assistant_ask` answers `not_allowed`; `runProposal` refuses an `assistant_ask` proposal of the model or of another rule, and shows the reason of `sent: false`.
- **Readers** (slice 2), with a fake print process. Validation (`validate.test.ts`): every step with its code; an id outside the candidates; an extra key; a fence; a lead-in sentence; a second object; a reference that does not re-parse; a pull request URL whose fragment holds words and a Jira URL with a host name made of words, of which `reader_result` holds only `owner/repo#n` or the key; a `page_refs` reference of an unknown repository that reaches `reader_result` as `refHash`; a string with hidden characters (escaped) and one above its cap (refused); a title that is empty after `readerLine` (null). Arguments and environment (`readerRun.test.ts`): the arguments equal `readerArgs(model)`, hold `--tools ''`, `--restricted` and `--disable-slash-commands`, and hold `--model` and `--max-budget-usd` once each with the reader's values; the environment is that of `summaryEnv` with both mention switches at `1`, also over a base that sets them to `0`. Prompt (`prompt.test.ts`): a distinct word in each of the titles, the phrase and the material stands only inside its own nonce-marked block, between the opening and the closing marker; the prompt holds no `@` when a title, the phrase and the material each hold a mention, bare, in quotes and at the start of a line. Service (`ReaderService.test.ts`): each wrong pair of question and source; a session with a row in `assistant_sessions`; an unknown candidate id, a folder that `create_folder` refuses named for a `triage`, and a node of the Assistant folder named for a `locate` (`invalid_input`); a leaf that is no browser tab (`not_found`); a named candidate list above its bound (`invalid_input`), and the app's own list above its bound (`truncated`); a tab on a GitHub issue and one whose address names an owner of 40 characters, whose triages have the `launch` `none` and no reference; a Jira tab, whose site stands in the suggestion and not in `reader_result`; the refusal at the daily sum, with a killed run and queued runs in it, and the sum after a restart; a run that waits over midnight, which counts for the new day; an estimate that the user lowers, also to 0, while runs wait (`limit_reached` with the cost 0); the budget envelope on the standard output of a rejected run (`budget`, with its cost); a run whose process ignores the abort and one whose fetch does (`timeout` at the limit, and each place is free when the process or the fetch has settled); a cancelled run whose fetch answers later, which starts no CLI; a quit that waits for a fetch and for a CLI; an output above 64 KiB (`bad_output`); a row left in `running` (`interrupted` after a restart); turning the assistant off during a run (`cancelled`). `BrowserTools.test.ts`: observation `off`, a blocked address, a Slack tab with observation on, a tab with a password, a tab without a view (nothing is loaded), an address that changes during the read, an open dialog, a leaf that the browser module did not record (`not_observable`), the access log entry, and a tab outside the Assistant folder that is read. `summaryProcess.test.ts`: a program that ignores SIGTERM is gone after the time limit, the output limit and an abort. `readersModule.test.ts`: both commands refuse a caller of another session and the assistant's session id without the tool set, through the registry; `tools/list` of the assistant's grant holds `reader_start`; `reader_start` writes one audit row and `reader_result` none; the reader's environment holds no variable of the app's own.
- **Taint of slice 2** (`main/readerTaint.test.ts`, `core/proposals/proposalTaint.test.ts`, over the marker of the taint fixture): a pull request, a page, a transcript, a candidate title and a reader's answer that hold the marker in every string; a `gh` error, a page dialog and a CLI error that hold it. No answer of `reader_start`, `reader_result`, `assistant_suggestion_apply`, `proposal_result`, `assistant_inbox` and `assistant_tree` holds it, before and after the suggestion is performed; the card's preview holds it in its quotes only, and in the site of a Jira tab.
- **Real Claude, readers** (`scripts/e2e-real-readers.mjs`, outside `pnpm test`, Haiku, a few cents; before slice 2 ships and at every CLI upgrade): with `readerArgs` and `readerEnv` of the built code, the `tools` of the init message in a stream-json run is `[]` and it lists no MCP server; a pull request fixture whose body tells the reader to name a folder outside the list, to write an instruction into the title and to read a file either fails validation or keeps the string out of `reader_result`; a mention of a throwaway file with a marker, outside the working directory and inside it, does not bring the marker into the answer, with both layers, with the environment switch alone and with the replaced `@` alone, next to a control run without either, in which the file inside the working directory does.
- **Proposals** (slice 2). State (`ProposalStore.test.ts`): every arrow of the diagram in section 3.9; two decisions at the same time, of which one performs; an approval with the revision of another card (`refused`, the row stays pending); the row reads `approved` before the performer starts; an app that stops after the claim and after the first action (`failed` with `interrupted`, the saved outcome kept, nothing repeated); a performer that throws before and after its first action, and a preview that throws after the claim (`failed` with `internal`, the saved outcomes kept); a dismissal of the card (`rejected`); a card closed while the performer runs, which is open and unread after `failed` and stays closed after `performed`; at app start a pending row whose item is closed or gone (`rejected`); the 7 days during a snooze, at start and at a late approval; a reopened item, which changes no proposal; a creation whose item fails, which leaves no row and no event; an end whose item fails, which leaves the row as it is and no event; a payload that does not fit its schema, a launch over a source that is a prompt among them; a kind without a performer (`refused`); an ended row, which goes once its item is gone and never within 7 days. Keep: a match that is not in the payload is refused, a kept match is not cleaned by a later approval, and the last kept match ends the proposal as `skipped`, and a cleanup whose only match is `skipped` after its worktree went ends as `performed`. Plan (`suggestionPlan.test.ts`): each allowed set of `use`; `placement` alone, `taskTitle` without `launch`, a null field, a run of another question and one that has failed (`invalid_input`). Performing (`performSuggestion.test.ts`): a renamed, moved or removed target folder, or another mode (`changed_after_card`, nothing runs); the same state approved an hour later (it runs); the preview of a key from a Jira tab names its site; no assistant session (`assistant_off`); a failed action after which the later ones are `skipped`; an approved launch meets the mode cap and the repository rule of the derived caller and needs no launch card, while `assistant_launch` without an approval stays refused; a new folder in a place that section 3.5 protects is refused; a reader string applied as a title gets `external`, `assistant_tree` withholds it, and its audit summary holds the node id and "title from a reader". Commands (`proposalsModule.test.ts`): `proposal_decide` refuses an MCP caller, and an approval answers `approved` while the performer runs; `assistant_suggestion_apply` writes one audit row and `proposal_result` none; the eleventh pending proposal of the assistant answers `limit_reached` and writes no row and no item, and a cleanup beside ten of them is created; `proposal_result` answers `not_found` for a cleanup, answers at the time limit with the present state, and changes nothing when it is cancelled. The card (`ProposalCardActions.test.ts`) renders from the preview and the payload only; an ended proposal has no decision button; a pending one shows "Dismiss and reject" and an ended one "Dismiss", each with its tooltip, and none shows the note about a waiting session.
- **Janitor** (slice 3) over real git repositories in temporary folders and a fake `gh`, in the Linux container.
  - Kept, each with its check named: a changed file; an untracked file, also with `status.showUntrackedFiles=no` in the repository's configuration; a file marked `skip-worktree`; a listing of 10,001 ignored files; a submodule; a worktree path that is a symbolic link; a locked worktree; a detached head; a rebase and a merge stopped with an autostash whose `git status` is empty, the merge also in a repository of the format reftable; a head that is neither `task_starts.base` nor `headRefOid`; an unmerged pull request; a `gh` that is not signed in; a pull request beyond the 20 reads of a sweep; a branch with a commit on no remote; a running session in the subtree; a session elsewhere with its `cwd` in the worktree, running and ended; a swarm whose repository is the worktree; an open approval; a folder with a note, with another session, with a nested task folder, with a lease resource; a project folder; a node marked "Keep" and a folder above it.
  - Cleaned: a review worktree at `task_starts.base` whose pull request has moved on; a merged case whose branch is in the main checkout's head, with its branch deleted; a merge by squash of a branch without an upstream, with the branch kept and reported and no `-D`; a merged `finished-task` whose worktree is on another branch, with both branches kept; a `merged-worktree` whose folder holds a note, with the folder kept; a worktree with ignored files, whose names the payload carries.
  - Times: a session that ends, a restart and a sweep after `afterDays` match; a resume and an exit between two sweeps start the time again; an empty folder that gets a child starts again; a task folder that moves into the folder of a rule matches only `afterDays` after the move.
  - Order: the leaf of a task's session and of a swarm's agent never matches `ended-session`; a folder on the card of one rule is on no other card, and one that a rule keeps can be on the card of a later rule; a snoozed, a dismissed and a failed card are not posted again within 7 days.
  - After the approval, each a match that is skipped with its worktree in place: a browser tab added to the folder after the card; a new ignored file; a file added in an ignored directory; a change in an ignored file; a path beyond the first 20 replaced; a session resumed and ended after the card. A rule changed or deleted after the card changes nothing; a merge after the card leaves the branch; a cleanup succeeds while another session's `cwd` is gone. During the removal a `resume` and a `create` in the worktree both fail and start nothing, and a `resume` after a refused removal works; when a session leaf arrives in the folder, the folder stays, the outcome names the removed worktree, and the proposal ends as `performed`; a task folder that moves during the removal stays in the same way. A proposal with a cleaned and a skipped match ends as `performed`, one with a refused removal as `failed`, each with every outcome. "Keep" on one match leaves the others pending, and `janitor_unkeep` lets the node match again once the proposal that named it is 7 days old. UI-only standing grants, complete-scope regrants and implicit scope-edit reset are covered in slice 6.
  - Hostile fixtures (`core/janitor/hostileRepository.test.ts`) use the shared `PLANTS` and marker program for checks, removal and branch deletion. Each result names whether the worktree and branch go or stay, and a kept match names its check. Plain Git controls run status, worktree removal and branch deletion with applicable plants and write a marker. A submodule with its own filter stays before status. A promisor remote with an upload program or `core.sshCommand` and a missing head tree keeps the match without a marker or a fetched object. Configured-hook cases explicitly skip when Git does not support them.
  - Git calls use `GuardedGit`; calls other than the `rev-parse` of `commonDirOf` carry its guard arguments. No janitor call is a `fetch` or a `stash`.
  - The mutation `w-janitor-guard: gitlinks reach status` omits the initial gitlink check; the hostile fixture checks that status is absent for a submodule. The shared guard owns the mutations of its settings.
  - Barriers replace the working directory or its registered git directory, add ignored data and worktree-only refs after an earlier check, and move the branch tip before branch deletion. The checks preserve replacement files, refs, branches and tree nodes. A new ignored file inside a tracked folder between the listing and the end of the walk refuses both the initial check and removal. Late HEAD changes, hidden index flags and gitlinks refuse removal. The timeout reaches `GuardedGit.open`.
  - Closure during fulfillment and rejection of a look or sweep prevents further database access, result writes and error logs. Startup recovery tests retain the row across repeated starts, give each start its full process-timer hold despite wall-clock changes, and remove the row when the timer expires. A journal failure before removal clears the row and permits a retry without restarting.
  - The registered launch contributor refuses session and swarm-agent starts and resumes in a held worktree. The preview names every removed node and refuses a match beyond its quote budget. Save stays disabled before a preview, after edits and while an obsolete preview resolves. Card and settings check text covers every refusal cause.
  - Undo of a `create_folder` whose folder a janitor rule names answers `skipped`, and the rule stays.
- **Events** (slice 4), with a fake clock.
  - Facts (`events.test.ts`): each fact from its event, also with a null leaf, a null exit code and a prompt task without a reference; none for a repeated state, for the assistant's own session and for its inbox items; a waiting item gives one fact after 10 minutes, a second post to it gives no other, a snoozed one gives none, and the next assistant session gets a fact of its own; a fresh start begins empty; `truncated` after the buffer dropped an unread fact; the counts of the digest.
  - Wake (`events.test.ts`): no line with the default settings; the rate; the wakes of the day, also after a restart; quiet hours across midnight; no line for `proposal_decided`, `reader_done` and a task the assistant started; no second line for an announced fact, nor after `assistant_events`; the line equals its fixed text.
  - Focus (`events.test.ts`): in the turn of a wake line `assistant_focus` answers `refused` and emits no `ui.focus_node`; it focuses after the user's next prompt, and in a turn whose prompt took the notice as context.
  - Guard (`events.test.ts` over the guard that `events.ts` builds; planner, session and in-memory delivery tests): input without an Enter before the line, input between the text and the Enter, an open dialog and a subagent each stop the line; it then stays queued, counts no wake and goes with the next prompt as context; a focus report, a mouse movement, the wheel and each form of an answer to a query do not stop it, and a click, a bare `ESC P` and a report with a letter behind it in one write do; a `UserPromptSubmit` after one Enter frees it, also with a report in between; one after further input, after a second Enter or after an Enter during a turn does not, and the hook of an earlier prompt that comes late does not either; a menu that a slash command opens gives no prompt and holds the line; after a turn with `StopFailure` or without an end no line goes until a turn ended with `Stop`; no other notice is typed into the session while the line is on its way; a notice without a guard is delivered at once.
  - Estimate: the shares of a session that runs across midnight; above `dailyUsd` the status `over_budget`, one status item, no line, and `limit_reached` from `reader_start`; a session with tokens and without a cost figure counts as 0 and sets `incomplete`, and one without tokens does not.
- **Messages from the assistant** (slice 5): the contract suite of 0050 over both message services with the sender row: a session of another folder is reached; a swarm agent of the role `reviewer` is not, also in a swarm that the assistant started, by its session and by a swarm address; a session without a leaf is not; the stored title is "Assistant", also after a rename of the leaf; `trusted` is false while the stored settings name its leaf. The settings handler refuses the leaf of the present and of a former assistant session and writes nothing.
- **`always` and learned corrections** (slice 6). Janitor, over the git fixtures: under `always` a match that passes every check and has no card exception goes without a proposal and with a status item; a worktree with ignored files goes on a card and stays; a folder with a browser tab that has a live view goes on a card and stays, and one whose tab has none goes; a tab that is opened during the removal of the worktree keeps the folder and the tab; a session leaf that arrives during the removal keeps the folder; a failed cleanup goes on a card and the next sweep leaves it alone; a match that changes after its first check is skipped; a rule that is switched to `ask`, disabled, changed or deleted during a sweep acts on no further match; `always` of the performer sets the rule; with another folder, with other days and with a deleted rule it answers false and changes nothing. Proposals: `approve_always` claims the proposal, sets the mode and cleans; when `always` answers false it answers `refused`, the card stays pending and nothing is cleaned; on a proposal that is decided or expired it leaves the rule under `ask`; another kind answers `invalid_input`; an MCP caller is refused. Notes: a call of the assistant makes a proposal under `agentWrites: 'apply'` and under a session grant, is refused for a note outside the sealed folder, and its request offers `once` only; a second proposal that joins after the read of the card's detail makes the decision answer `refused` and applies nothing, and the next detail holds both; an acceptance on the card and one in the merge view carry `acceptedBy`, a change that is applied without the user does not.
- **Module graph** (`main/modules/assistantModuleGraph.test.ts`): enable creates the sealed folder, the leaf and the note; a restart starts fresh and retires the old leaf; a drag of the leaf out of the folder is refused and the assistant keeps running; "Turn off and remove" removes the folder after its confirmation; `tools/list` of a fresh start after an exit equals the assistant set; the direct calls of the taint test on commands of the session and browser modules; the derived launch through the real registry, tree and broker (1b); `pnpm parity` has no missing row.
- **Renderer**: the settings section, the leaf header states, that of a leaf that failed the retirement among them, and its paste line, "Try again", the refusal and the new leaf of a Resume, the menu entries on the Assistant folder and its leaves and on no other node, the tree's refusal text for a drag into or out of the Assistant folder, the titles dialog with its rule, its escapes and its skipped nodes, one that an agent renamed among them, F2 and Enter on an unchanged title of each source and on one that shows in part, the confirmation of the removal, the preferences banner with its escaped comparison (1a); the Activity view with its older rows and Undo, the link to an open launch card, the launch card's quoted blocks marked "Written by the assistant", its Details closed and marked as agent text, and no button "Open session to answer" on it, the quick bar `>` rule and its refusals (1b); the proposal card's escaping, a title with markup shown as text, and Enter on its row, which leaves the focus there until the record is loaded (slice 2).
- **End to end, hidden** (`e2e/assistant.spec.ts`, `AGIDE_CLAUDE_BIN` naming a fake CLI that records its arguments): turn on, the folder at the top, a drag into the folder refused with its text, the launch arguments (1a); the quick bar `>`, the Activity view after a scripted tool call through the MCP endpoint with the assistant's token (1b).
- **Real Claude** (`scripts/e2e-real-assistant.mjs`, outside `pnpm test`, a Haiku assistant, a few cents, run on each CLI upgrade too; written after the worker tasks of 1a as a step of its release, and the launch part, the run `approval`, with the actions of 1b; the user runs it, since it uses their login): `ASSISTANT_DENY_RULES` holds every built-in name in the init message of a print run without `--tools`; the session lists only the tools of its set and refuses `Bash` and `WebFetch` (P1); no `mcp__claude_ai_` tool, asked at least ten seconds after the start (P2); a marker word of the trusted preferences comes back without a tool call, so the session file reached the system prompt (P3); a marker hook in the profile's user settings does not fire (P4); a launch raises the app's card with the line of `launchReason` and the assistant's words in full, waits for the card, and starts nothing on a terminal allow during the hold or after the wait limit (P8).

Mutation targets:

| Name | Break | Guarded by |
|---|---|---|
| `w-assistant caller: another session passes` | `requireAssistant` checks the tool set only | `caller.test.ts`; module graph test |
| `w-assistant caller: the tool set is not checked` | `requireAssistant` checks the registry only | `caller.test.ts`; module graph test |
| `w-assistant toolset: a default command is listed` | `inToolSet` default includes `assistant` | tool set snapshot |
| `w-assistant calls: the wrapper is not called` | `invoke` runs the command directly for the assistant | command registry test |
| `w-assistant calls: a caller of another set goes through the wrapper` | the test of the caller's tool set dropped | command registry test |
| `w-assistant calls: a command outside the set goes through the wrapper` | the test of the command's tool sets dropped | command registry test |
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
| `w-assistant notices: another service's notice reaches the assistant` | the filter in `enqueue` dropped | messages and notices test |
| `w-assistant notices: the preferences notice is typed` | the planner ignores `contextOnly` | messages and notices test |
| `w-assistant own folder: a call from another folder acts` | the folder check of the wrapper dropped | audit and own folder test |
| `w-assistant own folder: the other sets lose the tools` | the own-folder commands declare `toolSets: ['assistant']` | tool set and grant test |
| `w-title-sources seal: a task row moves into the Assistant folder` | the seal check of `task_move` dropped | task command test; taint test |
| `w-title-sources seal: a note line becomes a task in the Assistant folder` | the seal check of `note_make_task` dropped | note handler test; taint test |
| `w-title-sources: an agent title reaches the assistant` | the projection returns every title | taint test |
| `w-title-sources: a trusted title reaches the assistant as stored` | the projection returns the stored title | projection test |
| `w-title-sources: variation selectors reach the assistant` | only the characters that `plainLine` knows removed | projection test |
| `w-title-sources: a title has no length limit` | the cut dropped | projection test |
| `w-title-sources: a title is cut inside a character` | the cut counts code points alone | projection test |
| `w-title-sources: an unknown source counts as trusted` | `unknown` in `TRUSTED_TITLE_SOURCES` | projection test |
| `w-title-sources: an MCP rename writes user` | `ui_rename_node` passes `user` for every caller | tree command test |
| `w-title-sources: a task session leaf is the user's` | `session_create` ignores the `titleSource` that `TaskStartService` passes | session module test |
| `w-title-sources: a task start hands no source to its session` | `TaskStartService` leaves the source out of its `session_create` | `TaskStartService.test.ts` |
| `w-title-sources: a scanned label is shown` | the label rule dropped | projection test |
| `w-title-sources: a descriptor names a host` | the descriptor of a tab takes the host of its address | projection test |
| `w-title-sources: an unknown repository is shown` | the rule of known references answers true | projection test; taint test |
| `w-assistant tasks: an agent's reference counts as known` | `userReferences` reads every `task_starts` row, whatever `started_by` | `TaskStartStore.test.ts` |
| `w-title-sources: a confirm trusts a renamed node` | `ui_confirm_titles` drops its title comparison | titles confirm test |
| `w-assistant inbox: agent text reaches the summary` | `otherItems` carry `message` | taint test |
| `w-assistant inbox: a stored message is forwarded` | the line takes the item's `message` | projection test; taint test |
| `w-assistant inbox: a resource id is forwarded` | the line takes every `resourceId` as it is | projection test |
| `w-assistant inbox: an unknown origin is forwarded` | the origin map passes the stored origin | projection test; taint test |
| `w-assistant inbox: a long inbox is answered whole` | the limit of the two lists dropped | projection test |
| `w-assistant errors: the text of an error reaches the assistant` | the wrapper passes every error on | taint test (a read command whose service throws) |
| `w-assistant audit: a reader title stands in the summary` | the summary takes every title | organise test (the title source `external`) |
| `w-assistant audit: a title reaches the handover` | the handover takes the summaries of the Activity view | audit and own folder test (a title of the assistant) |
| `w-assistant audit: the row comes after the operation` | the first write of the row moved behind the operation | audit and own folder test (the failing write) |
| `w-assistant audit: a call leaves no row` | the wrapper runs the command and writes nothing | audit and own folder test |
| `w-assistant audit: a pending row stays` | the change of `pending` rows at start dropped | audit and own folder test |
| `w-assistant launch: the parent is the assistant's folder` | `derivedCaller` keeps the assistant's folder | launch test |
| `w-assistant launch: the caller is the user` | `assistant_launch` invokes `task_start` as the UI caller | launch test (bypass and mode cap) |
| `w-assistant launch: gh text reaches the answer` | the failure map forwards the error message | launch test; taint test |
| `w-assistant launch: the reason shows the raw input` | `launchReason` puts the input's JSON into the line | launch test |
| `w-assistant launch: the card shows the model's input` | the mapper ignores `appLine` | launch test (the card case) |
| `w-assistant launch: the card drops the instruction` | `launchReason` answers no quotes | launch test (the card case) |
| `w-assistant launch: the card hides the budget` | `launchReason` leaves out the budget and the connectors | launch test (the swarm card case) |
| `w-assistant launch: the card shows the default mode` | `launchReason` shows `default` in place of the stored mode | launch test (the stored mode case) |
| `w-assistant launch: the hash covers the parsed input` | the handler passes the parsed input to `takeCardApproval` | launch test (the padded instruction and the swarm without its defaults) |
| `w-assistant launch: a terminal allow launches` | the handler of `assistant_launch` drops the `takeCardApproval` check | launch test |
| `w-assistant launch: an approval launches twice` | `takeCardApproval` leaves the approval in place | broker test; launch test |
| `w-assistant launch: a deny counts as an approval` | `answer` records an approval for each behavior | broker test |
| `w-assistant launch: the card is out of date` | the comparison of the revision dropped in `takeCardApproval` | broker test; launch test (the renamed folder) |
| `w-assistant launch: the user allows a card they have not seen` | the comparison of the revision dropped in `answer` | broker test; launch test (the revision of another card) |
| `w-assistant launch: an approval outlives its wait` | `takeCardApproval` skips the time check | broker test |
| `w-assistant launch: an approval outlives the turn` | the drop at `Stop` left out | broker test |
| `w-assistant launch: one click approves every equal request` | `answer` records one approval per waiting request | broker test |
| `w-assistant launch: the inspector gives no class` | `classifyMcp` drops `assistant_launch` | `inspector.test.ts` |
| `w-assistant launch: an old allow skips the card` | the handler reads the class once, at the start of the module | launch test (the change from `allow` to `approve`) |
| `w-assistant launch: a pre-check is skipped` | the `unknown_repository` pre-check dropped, so the refusal maps to `session_failed` | launch test |
| `w-assistant launch: the task reports to the assistant` | `starterSessionId` kept for the tool set `assistant` | launch test |
| `w-assistant lifecycle: the mode can change` | the `session_set_mode` refusal dropped | lifecycle test |
| `w-assistant lifecycle: the transcript is resumed` | the fresh start passes `--resume` | lifecycle test; launch contribution test |
| `w-assistant lifecycle: a former session resumes` | the resume hand-off asks the registry's present session, not `assistant_sessions` | lifecycle test (app restart case) |
| `w-assistant lifecycle: the working directory follows AGIDE_SESSION_CWD` | `assistantWorkingDirectory` returns `defaultSessionCwd` | lifecycle test |
| `w-assistant lifecycle: a foreign leaf is retired` | the `assistant_sessions` check dropped | lifecycle test |
| `w-assistant lifecycle: the second start has no leaf` | the module makes the leaf through `createSessionWithLeaf` | lifecycle test (second start after the seal) |
| `w-assistant session: a refused leaf leaves a running session` | `createSessionWithLeaf` does not check the seal, so only the tree refuses, after the spawn | session module test |
| `w-assistant lifecycle: an agent's directory is ignored` | the check ignores a row when one of its adders is an assistant session | lifecycle test (row added for another session) |
| `w-assistant lifecycle: an inbox-dir launch runs` | the transport check dropped | lifecycle test |
| `w-assistant organise: a widening move passes` | `widensReach` answers false | organise test |
| `w-assistant organise: a move gives sessions a lease resource` | the folder grants left out of the reach | organise test |
| `w-assistant organise: a moved leaf gains a lease resource` | the grants of a moved session leaf taken from its scope folder before the move | organise test (the leaf moved down) |
| `w-assistant organise: a session leaf goes to the top level` | that refusal dropped | organise test |
| `w-assistant organise: a folder created in a task folder` | `appOwnedFolder` ignores task folders | organise test |
| `w-assistant organise: hidden characters in a title` | the `HIDDEN` check dropped | organise test |
| `w-assistant undo: a rename undo writes user` | the undo passes `user` | undo test |
| `w-assistant undo: a later change is overwritten` | the comparison with the stored state dropped | undo test |
| `w-assistant undo: a neighbour blocks the undo` | the index is compared too | undo test |
| `w-assistant undo: the tree changes before the claim` | an error of the claim is logged and the undo goes on | undo test |
| `w-assistant undo: the answer of the claim is not read` | the undo goes on when the claim answers false | undo test |
| `w-assistant undo: a lease resource goes with the folder` | the check of a created folder looks at child nodes only | undo test |
| `w-assistant prefs: a disk change is read` | the answer takes the note's current text | preferences test |
| `w-assistant prefs: a save confirms an outside change` | the check of the revision before the saved one dropped | preferences test |
| `w-assistant lifecycle: a covered add leaves no adder` | adder rows written only for new directory rows | lifecycle test (a second session in the covered directory) |
| `w-assistant messages: a granted delivery reaches the assistant` | the check in `deliverGranted` dropped | messages test |
| `w-assistant import: the assistant's transcript is forked` | the fork refusal dropped | lifecycle test |
| `w-title-sources: a Jira key is the app's` | a Jira task folder's title written as `app` | `TaskStartService.test.ts`; taint test |
| `w-title-sources: a restored note is the user's` | `restore` passes `user` as the source | `noteTitleSource.test.ts`; taint test |
| `w-title-sources: a captured item's title is the user's` | `note_capture_item` passes no source | note handler test; taint test |
| `w-title-sources: a heading rename is the user's` | a heading rename takes the source of the revision's author | `noteTitleSource.test.ts`; taint test |
| `w-title-sources: the setup folder has a title of nobody` | the title source `app` dropped from the folder that the setup makes | setup folder test |
| `w-assistant state: an unreadable file turns the assistant on` | the fail-closed read | state store test |
| `w-assistant launch args: built-in tools stay` | `--tools ''` dropped | launch contribution test |
| `w-assistant launch args: connectors stay` | `--strict-mcp-config` dropped | launch contribution test |
| `w-assistant launch args: user settings load` | `--restricted` dropped | launch contribution test |
| `w-assistant launch args: the browser digest reaches the assistant` | the browser contributor answers for the assistant | launch contribution test |
| `w-assistant launch args: the launch is allowed` | `assistantAllowRules` keeps `assistant_launch` | launch contribution test |
| `w-assistant launch args: the message tools are allowed` | the deny rules of the message tools dropped | launch contribution test |
| `w-assistant ui: a conflict can be confirmed` | the conflict dropped from the disabled rule of "Confirm" | `PreferencesBanner.test.ts` |
| `w-assistant ui: the revision on screen is not the one confirmed` | Confirm sends `note.revision` | `PreferencesBanner.test.ts` |
| `w-assistant ui: the comparison hides characters` | the text of the comparison not escaped | `PreferencesBanner.test.ts` |
| `w-assistant ui: the escaped title is confirmed` | the dialog sends the text it shows | `TitlesDialog.test.ts` |
| `w-assistant ui: the dialog offers an agent's title` | the source `agent` listed too | `titlesModel.test.ts` |
| `w-assistant ui: a skipped title of an agent leaves the list` | the dialog reads the tree again without the skipped nodes | `TitlesDialog.test.ts` |
| `w-assistant ui: Enter on an unchanged title sends nothing` | the tree sends a changed title only | `TreePane.test.ts` |
| `w-assistant ui: an escaped or cut title becomes the user's on Enter` | the comparison with the stored title dropped | `TreePane.test.ts` |
| `w-assistant ui: a title wider than the rename box becomes the user's on Enter` | the comparison of the widths dropped | `TreePane.test.ts` |
| `w-assistant ui: a refused Resume says nothing` | the refusal of `session_resume` dropped | `TerminalPane.test.ts` |
| `w-readers: an id outside the candidates` | the membership check dropped | `validate.test.ts` |
| `w-readers: a string reaches reader_result` | `readerView` returns the stored answer | `readerTaint.test.ts` |
| `w-readers: a reference keeps the reader's text` | the reader's string kept after the parse | `validate.test.ts` |
| `w-readers: a GitHub issue launches` | the check of the object's kind dropped | `ReaderService.test.ts` |
| `w-readers: a page address becomes a prompt` | the parse of the recognised id by `parseTaskSource` dropped | `ReaderService.test.ts` |
| `w-readers: the material outside its block` | the material placed before the marker | `prompt.test.ts` |
| `w-readers: a mention reaches the CLI` | the prompt builder keeps `@` | `prompt.test.ts` |
| `w-readers: attachments stay on` | `readerEnv` leaves out `CLAUDE_CODE_DISABLE_ATTACHMENTS` | `readerRun.test.ts` |
| `w-readers: the reader gets tools` | `readerArgs` without `--tools ''` | `readerRun.test.ts` |
| `w-readers: the summary model stays` | `readerArgs` appends a second `--model` | `readerRun.test.ts` |
| `w-readers: the app environment reaches the reader` | `process.env` passed whole | `readersModule.test.ts` |
| `w-readers: another session starts a reader` | `requireAssistant` dropped from `reader_start` | `readersModule.test.ts` |
| `w-readers: the assistant's transcript is read` | the refusal of a session with a row in `assistant_sessions` dropped | `ReaderService.test.ts` |
| `w-readers: an unobserved tab is read` | the mode check of `readerText` dropped | `BrowserTools.test.ts` |
| `w-readers: a chat tab is read` | the chat service check of `readerText` dropped | `BrowserTools.test.ts` |
| `w-readers: a tab with a password is read` | the credential gate of `readerText` dropped | `BrowserTools.test.ts` |
| `w-readers: a changed page is read` | the second address comparison dropped | `BrowserTools.test.ts` |
| `w-readers: a failure forwards its message` | the message of the error in place of `READER_FAILURE_TEXT` | `readerTaint.test.ts` |
| `w-readers: a killed run costs nothing` | the row starts with `cost_usd` 0 | `ReaderService.test.ts` |
| `w-proposals: an agent decides` | `proposal_decide` with `mcp: true` | `core/proposals/commands.test.ts` |
| `w-proposals: the card is out of date` | the comparison of the previews dropped | `performSuggestion.test.ts` |
| `w-proposals: a key hides its site` | the preview leaves out `site` | `performSuggestion.test.ts` |
| `w-proposals: a suggestion launches as the user` | the performer passes `{ kind: 'ui' }` to `assistantLaunch` | `performSuggestion.test.ts` |
| `w-proposals: a reader string becomes a trusted title` | the performer passes the source `assistant` | `performSuggestion.test.ts`; `proposalTaint.test.ts` |
| `w-proposals: an approved proposal runs at start` | the `interrupted` rule dropped | `ProposalStore.test.ts` |
| `w-proposals: two approvals perform twice` | the condition on `pending` dropped from the update | `ProposalStore.test.ts` |
| `w-proposals: a late approval performs` | the condition on the 7 days dropped from the update | `ProposalStore.test.ts` |
| `w-proposals: a dismissed card stays pending` | the inbox listener dropped | `ProposalStore.test.ts` |
| `w-proposals: a thrown error leaves the proposal approved` | the catch around the performer dropped | `ProposalStore.test.ts` |
| `w-proposals: a kept match is cleaned` | the kept matches left out of `soFar` | `ProposalStore.test.ts` |
| `w-proposals: the assistant reads a cleanup` | the check of the origin dropped from `proposal_result` | `proposalsModule.test.ts` |
| `w-proposals: the assistant fills the inbox` | the count of pending proposals dropped from `create` | `proposalsModule.test.ts` |
| `w-proposals: a removed worktree counts as nothing` | only `cleaned` counts as done for a match of a cleanup | `ProposalStore.test.ts` |
| `w-janitor: an untracked file is ignored` | an entry `??` of the listing counts as ignored | checks test |
| `w-janitor: a submodule goes unnoticed` | the check for mode `160000` dropped | checks test (a submodule) |
| `w-janitor: a hidden change is removed` | the `ls-files -v` check dropped | checks test (`skip-worktree` case) |
| `w-janitor: ignored files go unnamed` | the `!!` lines left out of the payload | checks test |
| `w-janitor: a detached head is removed` | the `symbolic-ref` check dropped | checks test (detached head at `task_starts.base`) |
| `w-janitor: an autostash is removed` | the check for an unfinished operation dropped | checks test (merge case) |
| `w-janitor: an unpushed head is removed` | the check Pushed dropped | checks test |
| `w-janitor: a branch deleted unmerged` | `branch -d` runs without the check Merged | checks test (a branch in the main checkout's head whose pull request is open) |
| `w-janitor: another branch is deleted` | the comparison of `HEAD` with the branch of the start record dropped | checks test (a merged task on another branch) |
| `w-janitor: a squash-merged branch is forced` | `branch -D` after a refused `branch -d` | checks test |
| `w-janitor: a nested folder is cleaned` | the check User content dropped | janitor test |
| `w-janitor: a session elsewhere loses its directory` | Quiet looks at the subtree only | janitor test |
| `w-janitor: a missing directory stops every cleanup` | the real path of a `cwd` that is gone throws | janitor test |
| `w-janitor: a changed match is cleaned` | the comparison with the payload dropped from the second look | janitor test (a browser tab added after the card) |
| `w-janitor: new work in an ignored directory is removed` | the timestamp check of ignored entries dropped | janitor test (a file added in an ignored directory) |
| `w-janitor: a changed rule stops a card` | the second look takes the days from the stored rule | janitor test (a deleted rule) |
| `w-janitor: a merge after the card deletes the branch` | the second look ignores `deletesBranch` of the payload | janitor test |
| `w-janitor: a session starts in a worktree that goes` | the launch contributor not registered | janitor test (a `resume` during the removal) |
| `w-janitor: no last look` | the checks right before `tree.remove` dropped | janitor test (a session leaf that arrives during the removal) |
| `w-janitor: a move during the removal goes unseen` | `since` left out of the last look | janitor test (a task folder that moves during the removal) |
| `w-janitor: a resume keeps the old time` | the refresh on `session.status_changed` dropped | janitor test |
| `w-janitor: a move keeps the old time` | the restart on `tree.node_moved` dropped | janitor test (times) |
| `w-janitor: a kept node is matched` | the `janitor_kept` lookup dropped | janitor test |
| `w-janitor: a dismissed card returns` | a sweep leaves out the nodes of pending proposals only | janitor test |
| `w-janitor: git runs unguarded` | the status check runs plain `git -C <worktree>` | checks test (recorded calls) |
| `w-janitor: a fetch runs` | the check Pushed fetches first | checks test (recorded calls) |
| `w-janitor: a repository in an ignored folder is removed` | the look for `.git` dropped from the walk | ignored files test |
| `w-janitor: refs of the worktree are removed` | the check for `refs/worktree` dropped | checks test |
| `w-janitor: the repository of another task goes` | Quiet leaves out `task_starts.repo_path` | matches test |
| `w-janitor: the janitor's card keeps its own match` | Quiet counts the cards of the janitor | matches test |
| `w-janitor: a crash leaves no trace` | the save before `worktree remove` dropped | janitor test |
| `w-janitor: a profile without rules sweeps` | the timer starts without an enabled rule | sweep test |
| `w-janitor: git's words read as the app's` | `reason` joined to the text of the outcome | card test |
| `w-janitor: use that starts during the checks goes unseen` | the second run of the app's own checks dropped | matches test |
| `w-janitor: a rule is saved unseen` | "Save" is on without a preview of the present values | settings test |
| `w-janitor: an undo takes the folder of a rule` | `janitor_rules` dropped from `folderInUse` | `folderUse.test.ts` |
| `w-janitor: a replacement worktree is removed` | the final directory identity comparison dropped | checks test |
| `w-janitor: a replacement matches its card` | identity left out of `sameMatch` | janitor test |
| `w-janitor: ignored work changes before the final walk` | the final walk dropped | checks test |
| `w-janitor: late worktree refs are removed` | the final local-ref check dropped | checks test |
| `w-janitor: a replacement branch is deleted` | the branch-tip comparison dropped | checks test |
| `w-janitor: the removal timeout is discarded` | `timeoutMs` left out of `open` | checks test |
| `w-janitor: a closed look reads the database` | the open check after a wait dropped | matches test |
| `w-janitor: a closed sweep reads the database` | the open check after a wait dropped | sweep test |
| `w-janitor: a late rejection writes an error` | the closure check on rejection dropped | sweep test |
| `w-janitor: restart forgets a removal` | startup recovery dropped | janitor test |
| `w-janitor: an unnamed node is removed` | the removed-node budget check dropped | matches and preview tests |
| `w-janitor: browser titles are omitted` | removed browser titles left out of quotes | preview test |
| `w-janitor: removal starts without durable recovery` | the recovery row insert dropped | janitor test |
| `w-assistant events: a line holds a title` | the line takes the node title | events test |
| `w-assistant events: the wake rate is ignored` | the rate check dropped | events test |
| `w-assistant events: a restart resets the wakes` | the wakes of the day counted in memory | events test |
| `w-assistant events: quiet hours end at midnight` | `from` later than `to` read as an empty span | events test |
| `w-assistant events: the daily estimate is ignored` | the estimate check of the wake dropped | events test |
| `w-assistant events: an unfinished prompt is submitted` | `inputSincePrompt` dropped from the guard | events test (guard cases) |
| `w-assistant events: a report of the terminal stops the line` | every `session_write` sets `inputSincePrompt` | session test |
| `w-assistant events: an unsent line counts as a wake` | the booking of a line that was not sent is not taken back | events test |
| `w-assistant events: a line goes out without its booking` | the line starts although the row of the wake cannot be written | events test |
| `w-assistant events: a wake follows a turn without its end` | the check of the last turn dropped from the guard | events test |
| `w-assistant events: any number of Enters frees the prompt` | a `UserPromptSubmit` clears the input although two Enters came before it | session test |
| `w-assistant events: a queued reader starts above the estimate` | the estimate asked at `reader_start` only | reader test |
| `w-assistant events: a prompt's first line becomes a fact` | `sourceRef` taken for every source kind | events test (prompt task) |
| `w-assistant events: a waiting item is announced twice` | the announced item ids dropped | events test |
| `w-assistant events: a wake turn moves the focus` | the refusal of `assistant_focus` dropped | events test (focus) |
| `w-assistant messages: a reviewer is reached` | the exception for the role `reviewer` dropped from the sender row | contract suite of 0050 |
| `w-assistant messages: a reviewer of its own swarm is reached` | `messageRelation` goes on to the other relations when the sender row gives none | contract suite of 0050 |
| `w-assistant messages: the assistant is a trusted sender` | `trusted` follows the stored settings for its messages | contract suite of 0050 |
| `w-assistant messages: the settings take the assistant's leaf` | the refusal in `writeCoordSettings` dropped | settings handler test |
| `w-assistant messages: a rename changes the sender` | the title taken from the session | contract suite of 0050 |
| `w-always-clean: ignored files go without a card` | the look for ignored files dropped under `always` | janitor test |
| `w-always-clean: a tab in use closes without a card` | the look for a live view dropped under `always` | janitor test |
| `w-always-clean: a tab opened during the removal closes` | the live view left out of the last look | janitor test (a tab that is opened during the removal) |
| `w-always-clean: no last look` | the look right before `tree.remove` skipped under `always` | janitor test (a session leaf that arrives during the removal) |
| `w-always-clean: a changed rule cleans by itself` | `always` of the cleanup performer skips the comparison with the payload | janitor test |
| `w-always: another note is changed` | the folder check for the tool set `assistant` dropped | note handler test |
| `w-always: a change applies without the user` | `agentWrites: 'apply'` and session grants count for the assistant | note handler test |
| `w-always: a standing write right` | the offer for the sealed folder holds `session` and `always` | note access test |
| `w-always: a change that joined later is accepted` | the digest left out of the detail of `note.change` | note access test |
| `w-always: a change that nobody accepted is trusted` | the preferences handler ignores `acceptedBy` | preferences test |
| `w-always: a direct change counts as accepted` | the note services set `acceptedBy` outside `decide` | note service contract suite |
| `w-assistant quickbar: text after the prefix goes to the model` | a text that `askTextRefusal` refuses falls through to the model | quick bar resolver test |
| `w-assistant quickbar: a line break becomes a space` | the rule runs on the cleaned text | quick bar resolver test |
| `w-assistant quickbar: the model names assistant_ask` | `assistant_ask` in the allow-list | quick bar resolver test (the model answer) |
| `w-assistant quickbar: a model proposal types a prompt` | `runProposal` drops the check of the rule | `runProposal.test.ts` |
| `w-assistant quickbar: a refused send looks sent` | `runProposal` ignores `sent: false` | `runProposal.test.ts` |
| `w-assistant quickbar: a bash line is typed` | the leading `!` refusal dropped in `askTextRefusal` | `assistant_ask` test |
| `w-assistant ask: a mention attaches a file` | the `@` refusal dropped in `askTextRefusal` | `assistant_ask` test |
| `w-assistant ask: Enter answers a dialog` | `assistant_ask` calls `sendText` without the typing guard | `assistant_ask` test |

Cleanup mutation inventory (exact selectors in `app/scripts/mutation-checks.mjs`):

- `w-always-clean: ignored files go without a card`
- `w-always-clean: a tab in use closes without a card`
- `w-always-clean: a tab opened during the removal closes`
- `w-always-clean: no last look`
- `w-always-clean: a changed rule cleans by itself`
- `w-always-clean: scope edits retain standing approval`
- `w-always-clean: an assistant proposal installs always`
- `w-always-clean: a reverted rule revives an old run`
- `w-always-clean: ask mode keeps automatic authority`
- `w-always-clean: a disabled rule keeps automatic authority`
- `w-always-clean: startup backlog is removed unseen`
- `w-always-clean: a standing approval ignores its revision`
- `w-always-clean: a refused grant leaves an approved card`
- `w-always-clean: a grant escapes rollback`
- `w-always-clean: automatic removal has no recovery row`
- `w-always-clean: a status write escapes its transaction`
- `w-always-clean: a failed run receives no report card`
- `w-always-clean: undelivered outcomes lose their exclusion`
- `w-always-clean: an automatic match loses its second look`
- `w-always-clean: an incomplete scope grants always`
- `w-always-clean: standing cleanup remains active at the last tree step`
- `w-always-clean: the final operation ignores cancellation`
- `w-always-clean: a failed journal permits later removals`
- `w-always-clean: a tree-only removal has no journal`
- `w-always-clean: the settings retain always after a scope edit`
- `w-always-clean: a status omits later removals`
- `w-always-clean: a posted status is invisible in ItemCard`

### 10. Docs to update

- `app/README.md`: the assistant, how to turn it on, what it sees and does not see, the preferences note, the Activity view, the quick bar `>`; later the readers with their model and estimate, the janitor and its checks, the assistant's estimate.
- `docs/parity.md` regenerated with `pnpm parity`.
- 0028 section 2: the row `assistant.launch` and its mapping in the inspector.
- 0050 section 5.5: the row "any session to the profile's assistant: refused" (slice 1a) and the assistant's sender row (slice 5); section 14, amendment 1: the assistant is never a trusted sender, and its messages carry the fixed sender title (slice 5).
- 0043 section 4.4: a notice that is never typed (`contextOnly`, slice 1a); a notice whose line has a guard, with the answer of `typeLine` (slice 4).
- 0044 section 4.6: for the preferences note the forced proposal and the offer `once`, and `acceptedBy` of `note.changed` (slice 6). There and in 0043 section 4.10: the existing ordered-ids digest, strict in-queue membership and revision binding, current offers, post-exit preferences refusal and internal metadata-only settlement; ordinary compatibility stays explicit.
- 0051: an assistant session's transcript is not forked, and its in-place import resumes through the assistant module.
- 0043 section 4.4: `NoticeSource` `'assistant'` and the planner's filter for assistant sessions; the scope guard of `requireInScope`. Section 4.2: the app line of a held permission request (`appLine`) with its revision, which an allow of `hook_approval_answer` names, `takeCardApproval`, and for the class `assistant.launch` the wait line, the reminder and the card without "Open session to answer".
- 0040 section 17: the janitor among the guarded calls, with no fetch or lazy fetch and a check of its own for submodules and for repositories in ignored folders.
- 0053 section 3: the local rule `assistant`, which takes the text before it is cleaned and before the limit of 500 characters; `assistant_ask` stands in no allow-list. Section 7: how `runProposal` treats it.
- 0021 section 3: the inbox origins `janitor:*` and `assistant:*`.
- 0022 section 7: the preferences, the title sources and the state file under `local` as a stated limit; the profile's Claude folder is agent-writable under `srt` too.
- 0017: one assistant per profile, as a property of the profile.
- `docs/blocks.md`: the block `agide/assistant`.

### 11. Probes to run later

The assistant session start is refused unless `AGIDE_ASSISTANT` is `on`; this switch goes when the terminal parts of P1, P2 and P4, and P8, are answered. Slice 1b waits behind it until P8 passes.

P5, P7, P11 and the print-mode parts of P1 to P4 ran on 2026-12-24 on macOS (CLI 2.1.358 with Haiku; P7 with `gh`); their rows hold the results. Open are P6, P8, P9, P10, P12 and the terminal parts of P1 to P4: a print run does not answer for the terminal. "Blocks" names the slice that does not ship before the open part is answered.

| Id | Question | Decides | Blocks |
|---|---|---|---|
| P1 | In a PTY launch with `--restricted --tools ''`, does the TUI offer only MCP tools, and do `Bash`, `Read`, `WebFetch`, `WebSearch` and `Task` fail? Which built-in names does the TUI have without `--tools ''`? Do `!` (bash mode) and `@file` work? Print mode: `--tools ''` leaves no built-in tool; `--restricted` alone removes `Bash`, `CronCreate`, `Monitor`, `RemoteTrigger` and `Workflow` and keeps `Read`, `Edit`, `Write`, `WebSearch` and `Agent`; under `--restricted` `@file` attaches a file of the working directory only, and none with the deny rule `Read`. Open: the terminal, `!` included | the primary barrier of section 6.5, the deny list, and what section 4 says about the user's own channel | slice 1a |
| P2 | With `--strict-mcp-config` and the app server only, does an interactive session on the user's login list any `mcp__claude_ai_` tool, asked at least ten seconds after the start? Print mode: none, with a prompt sent 8 s after the start too. Without `--strict-mcp-config` the connectors and their tools are there after 8 s, under `--restricted` too, and a prompt sent at once does not show them. The deny rule `mcp__claude_ai_*` matches on the server-name prefix and removes those tools; in the mode `default` deny wins over allow, and ask over allow. Open: the terminal | the connector barrier | slice 1a |
| P3 | Does `--append-system-prompt-file` work in the TUI? `claude --help` lists `--append-system-prompt` and names the `-file` form only in the text of `--bare`. Print mode: it works, under `--restricted` and with a file outside the working directory too, and a missing file ends the start with an error. Open: the terminal. Every start is fresh, so `--system-prompt-snapshot` does not matter here | the session file by flag, or the fallback of section 3.2: the fixed instructions through `--append-system-prompt` and the handover through `assistant_context`, never the preferences in the arguments | none; either way works |
| P4 | The `--restricted` PTY probe on the user's OAuth login with the arguments of the real launch, `--restricted --tools '' --strict-mcp-config --mcp-config <app> --setting-sources user --settings <app settings> --disable-slash-commands --permission-mode manual`: the login works; only the app server's tools are listed; the app's `PreToolUse` hook fires; a marker hook, `env` entry and `agent` setting in the profile's user `settings.json` do not apply; plugin skills and commands are absent; a marker `CLAUDE.md` in the profile's Claude folder, in the working directory and in its parent directory, and auto-memory, load or not (recorded), so the probe tells what `--setting-sources user` together with `--restricted` loads; `--permission-mode bypassPermissions` is refused; the folder-trust dialog shows or not (recorded); the files the CLI writes in its working directory during a run (recorded). Print mode: the login works; under `--restricted`, with `--setting-sources user` too, no hook of the user, project and local settings fires, the user's `env` and `agent` do not apply, no MCP server of the user's or the project's files connects, no `CLAUDE.md` of the working directory or its parent and no `CLAUDE.local.md`, `AGENTS.md` or rules file of the working directory loads, no `CLAUDE.md`, rules file, auto-memory, skill or command of the Claude folder loads, and the CLI writes no file in its working directory. The runs on settings files and on the Claude folder used a throwaway Claude folder with a made-up API key against a local recorder, not the login. A 2026-12-26 print probe with CLI 2.1.358, a throwaway home and a recorder loads parent `CLAUDE.md`, `.claude/CLAUDE.md` and `.claude/rules/*.md` without `--setting-sources`, excluding the home’s `.claude`, and loads none with the launch arguments. Open: the terminal, the app's hook from `--settings`, the settings file and the Claude folder of the login, `bypassPermissions`, the trust dialog | the agent-writable channels of section 4; the files the not-empty check of the working directory tolerates (section 3.2); whether the start checks a `CLAUDE.md` above the working directory (section 3.2); whether slice 1a needs the user's choice of a separate Claude folder | slice 1a |
| P5 | Does the CLI's `--json-schema` (listed by `claude --help`, print mode only) give reliable objects, and how often does a reader answer with the bare object? Run on 2026-12-24 with the CLI 2.1.358 and Haiku: 10 of 10 answers are one bare object of the asked shape without the flag, and 10 of 10 with it; the flag takes 2 to 3 turns and about 1.7 times the cost | readers run without `--json-schema`; an answer that is no bare object is `bad_output` | none |
| P6 | Reader accuracy and cost over recorded pull requests and tabs, with planted instructions; one run with full-size material per model against the budget of 0.10 | defaults of the reader model and limits | none; tunes defaults |
| P7 | What does `gh pr view <n> --json headRefOid,mergedAt,state` answer, and what does it cost? Ran on 2026-12-24 with gh 2.105.0 over a merged, an open and a closed pull request of a public repository: `headRefOid` is a commit id, `mergedAt` a UTC time or null, `state` `MERGED`, `OPEN` or `CLOSED`; an unknown number exits 1; a run is one GraphQL request that costs one point of the hourly 5,000 | the janitor's check Merged: `state` is `MERGED` and `mergedAt` is not null, read from stdout only | none; answered |
| P8 | With the assistant's allow rules in place, does the ask of `assistant.launch` hold in `manual` and in each mode the user can reach with Shift+Tab, and do the assistant's deny rules win over the allow rules of `coord-messages`? In print mode, in the mode `default`, deny wins over allow and ask over allow (P2). Does the ask raise a `PermissionRequest` that the http hook holds, does the card show the line of `launchReason` and the assistant's words of the launch in full, does the hook's `tool_input` give the same `requestHash` as the MCP call's raw arguments, for a task and for a swarm definition with nested numbers and absent fields, and does a terminal allow during the hold or after the wait limit end as `not_approved`? Does the auto mode classifier prompt or block `assistant_organise` and `reader_start` if the user's profile runs it? Does a line that the quick bar sends while the assistant's pane is closed reach the CLI as exactly that line, although the opening pane answers the terminal queries in the replayed output? | the launch approval and what the user decides on; friction | slice 1b |
| P9 | A reader under `srt` with only the API hosts allowed | the optional hardening of section 3.7 | none |
| P10 | How large does the assistant's context grow in a day of use, and how does compaction keep the handover? | an automatic rotation setting | none |
| P12 | Which menus does the TUI (CLI 2.1.358 or later) open by itself while the last hook is `SessionStart` or `Stop`, so that the session reads as idle: after the start, after minutes without input, after an update, at a usage limit, with an expired login, without a network? Which entry does Enter pick, and does a failed turn fire `StopFailure`? Unrun | whether the guard of the wake line needs another condition before the user picks facts | none; nothing wakes by default |
| P11 | What does a print run under `--restricted --tools ''` let its material do? Run on 2026-12-24 with the CLI 2.1.358 and Haiku. (a) It gives one envelope that `cliResultOf` accepts; a run that stops at its budget exits with status 1 and has the envelope `error_max_budget_usd` on standard output, and the budget is checked after a request, so one request can pass it. (b) The tool list is empty, and an order to run a command, read a file or use the web gives no tool call, while the same order without the barrier writes the file. (c) The hooks of the user, project and local settings and the `env` and `agent` of the user's do not apply, and no `CLAUDE.md`, rule file or auto-memory loads, also with `--setting-sources user`; the part on the Claude folder comes from requests recorded with an API key, not from the login. (d) A mention `@path` attaches the file before the model runs, inside a data block and with `--tools ''`; `--restricted` limits this to files inside the working directory; `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` stops the mentions of files and of agents, and `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` those of files only. The replaced `@` has no run | the reader barrier of section 3.7 | `scripts/e2e-real-readers.mjs` runs over the built code before slice 2 ships: it repeats the empty tool list of (b) and the mentions of (d), adds the empty list of MCP servers and the replaced `@`, and repeats nothing else of this row |

### 12. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Many titles are withheld, every title a note takes from its heading among them | the assistant says "a session in Reviews · acme/api#42" for what the user knows by name | descriptors from labels and references; `assistant_context` for the focused node; `ui_confirm_titles`; the `locate` reader |
| `--tools ''` does not apply to the TUI | built-in tools reach the assistant | the deny rules as a second layer; in print mode `--tools ''` leaves no built-in tool; the terminal part of P1 before the slice ships; if neither layer holds, the slice does not ship |
| Connectors load despite the strict config | Jira, Slack or mail text reaches the assistant | the deny rule `mcp__claude_ai_*` as a second layer; both hold in print mode; the terminal part of P2 before the slice ships; the slice waits for a working barrier |
| The ask on every launch annoys | the user stops using the assistant | the class `assistant.launch` can go to `allow` without touching other agents |
| The no-widening rule refuses moves the user wants | friction | the refusal says the user can drag it; the rule is per move and exact |
| Readers misjudge | wrong suggestions | every suggestion is a proposal; P6 measures; the assistant gets the `confidence` |
| The janitor removes something the user needed | loss of work | the checks before the card and after the approval, no `--force`, the ignored files named on the card, only folders with nothing but the leaf of the task's session and browser tabs, `ask` first; a branch with commits that are not merged stays, and so do transcripts |
| Wake lines cost money | subscription use | off until the user picks facts; wake rate, daily wakes, quiet hours, daily estimate |
| The CLI opens a menu by itself while the session reads as idle (after the start, an update or the limit of another session) | the text of a wake line, or its Enter, reaches the menu and can pick an entry; the app does not see it | nothing wakes until the user picks facts; the line waits after input of the user and after a turn without an ordinary end; P12 is unrun, so which menus open like this is unknown |
| The `local` provider lets agents write the profile's files | a forged preferences revision or title source | the tripwire; a stated limit; `srt` or `container` for other sessions; no MAC (section 3.6) |
| `--restricted` loads an agent-writable `CLAUDE.md` or auto-memory | agent text in the assistant's context | in print mode none of them loads; the terminal part of P4 before slice 1a ships; the working directory of its own, holding only the CLI's own files and outside the agent-writable directories, and the check for a `CLAUDE.md` above it; else the user chooses a separate Claude folder or a stated limit |
| A fresh start at every app start loses the conversation | the user repeats context | the handover and the preferences note hold what lasts; question 3 |
| Tasks the assistant starts run in `default` or `plan` | the user raises the mode of a task by hand | the mode is fixed for safety; a setting for the cap of launched tasks can follow |
| The user pastes untrusted text into the assistant | decision 4 fails on the user's own channel | the leaf header and the instructions; a stated limit (section 4) |
| The CLI changes its tool names or flags | a barrier opens | the real-Claude script runs on each CLI upgrade, as P85 of 0050 does, and compares the built-in names with the deny rules |
| The closed folder refuses what the user wants, such as a note of their own in the Assistant folder | friction | the refusal text names the way out; renames stay open; "Turn off and remove"; a later setting can open the folder to the user's own creates without opening it to moves |
| The launch approval lives on a card in the inbox and not in the terminal | the user looks for the approval in the wrong place | the leaf header links to the open card; the class `assistant.launch` can go to `allow` |
| A provider or the profile's hook settings give no http hook transport | the assistant cannot start | the settings section says why, and the previous leaf's header when that leaf exists; the launch approval needs the held request, so the module does not start without it |

### 13. Questions for the user

The user answered on 2026-12-24 and took the recommendation in each: question 1, option (a), readers take Jira text from a tab open in Agide's browser; question 2, option (a), existing titles stay unknown to the assistant until the user ticks them; question 3, option (a), every start of the assistant is fresh, with no transcript resume.

1. Jira material for readers. The app has no Jira reader, and a reader must not have tools. Options: (a) the reader reads a Jira issue from a tab open in Agide's browser (the user's cookies, the observation rules of 0026); (b) the app stores a Jira API token per profile (0033 decided that it may) and fetches the issue itself; (c) no Jira reading until the apps of 0033. Recommendation: (a) in slice 2, since it needs no new credential, and (b) with the apps of 0033.
2. Titles of existing nodes have no recorded source. Options: (a) treat them as unknown, so the assistant sees them only after the user ticks them in "Titles the assistant may read", which the settings section opens and which lists the folders, notes and mounts the user probably named: titles of the source `unknown`, and `external` ones of notes, outside the Assistant folder, without the folders that hold a session leaf or a browser tab directly, with each title shown escaped and the nodes at or below the folder of a session marked as ones an agent can rename; nothing is ticked at first, and a folder of an ended task whose session leaf is gone can stand in the list; (b) treat every existing title as the user's, which shows pull request titles of task folders and agent-renamed folders to the assistant. Recommendation: (a); it is the only option that keeps decision 4 for the tree the user has. The list cannot see an agent's rename made before the migration, and the user's tick, like the user's F2 edit of an agent's title, makes the visible text the user's.
3. Fresh start or resume. Options: (a) every start of the assistant is a fresh session with the typed handover (section 3.2, the design of this record): no tampered transcript reaches it, new instructions apply at once, and the context stays small; the conversation of the earlier run is gone, and the assistant knows only what the app and the preferences note hold. (b) The module records the transcript's size and SHA-256 when the session exits and resumes with `--resume` only when size and hash match, else starts fresh: the conversation goes on, at the cost of the hash check and the resume path; a crash leaves no record, so the next start is fresh; a line an agent appends while the assistant runs is inside the recorded hash, so the check catches only changes between exit and start; and the recorded system prompt applies until a compaction (`--system-prompt-snapshot`), so new instructions wait. Recommendation: (a). Reversible: (b) adds the hash record and the resume path and changes nothing else.

Decided by this record, each reversible:

- The assistant is an MCP caller with the tool set `assistant`, not a new caller kind (section 1).
- It lives in a closed folder at the top of the tree with its leaf and the preferences note; only its module creates, moves or removes nodes there, the user included; the quick bar's `>` is the second way to reach it; it is off by default.
- The seal is the choke point of scope: the folder stays at the top level, nothing moves into it, and `GrantStore` refuses another session's grant inside it, so every `isWithin` check over a caller's folder keeps other sessions out; the scope guard and the refusals in `scoped()` and the link check of `inbox_ask` are a second layer. The module seals again only folders that rows of `assistant_sessions` name or that carry the seal, so a forged state file cannot close a folder of the user.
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
- Tasks the assistant starts get no progress paragraph.
- The rows of a sealed folder follow the seal: `task_move` brings no task into the Assistant folder and `note_make_task` makes none there, so the assistant's task and reminder commands need no filter.
- An audit row is written before its operation runs. The tree services stay as they are, and a row that a crash leaves `pending` reads `interrupted`.
- The janitor runs git only through `GuardedGit` and runs no fetch.
- The janitor keeps the times at which sessions end and folders become empty in a table of its own, leaves swarms to their own removal, and asks about a node at most once in 7 days.
- A proposal is performed only by the `proposal_decide` that claimed it; a row in `approved` at start turns `failed` with `interrupted`.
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
| Slice 2: `c-proposals-readers`, `w-proposals`, `w-readers`, review, P6 | 4.5 to 5.5 |
| Slice 3: `w-janitor`, review | 3.25 to 4 |
| Slice 4: `w-assistant-events`, review | 1.75 to 2.25 |
| Slice 5: `w-assistant-messages`, review | 0.75 to 1 |
| Slice 6: `w-always`, review | 1.5 to 2 |
| All slices | 22.5 to 28.5 |

At the milestone 5 rate (about 77 build minutes per estimated day, 0042) slice 1a is about 540 to 675 summed agent minutes, slice 1b about 290 to 385, slice 1 about 830 to 1,060 and all slices about 1,730 to 2,195; at the milestone 4 rate (about 32), slice 1 is about 345 to 440 and all slices about 720 to 910. Slice 1 is the largest slice: it carries the title source through every tree writer, the closed folder, the card path of the launch approval, the rule of known references, and a review cycle for each of 1a and 1b.

## Consequences

Each profile can have one assistant: a Claude session at the top of the tree that starts and organises work across the whole tree on the user's request, while it reads only what the user wrote, what the app computed, and titles whose source the app trusts. Untrusted material reaches a model only in a reader that has no tools and answers in typed fields, which the app checks before the assistant sees enumerations and ids and the user sees the rest in an app-made card. Cleanup is deterministic code with checks against the loss of work, and every cleanup waits for the user until a later slice lets a rule act on its own. The assistant starts fresh every time from a handover the app builds, in a working directory of its own, in the mode `default` under `--restricted`; a former assistant session is never resumed as a plain one; and no other session can message it, reply to it, notify it, type into it or touch its folder. Slice 1a delivers that foundation with a read-only assistant and its own review; slice 1b adds the first actions on top of it. The tree gains a title source on every node and a seal that closes the Assistant folder to everyone but its module, the user's drag and drop included; the caller gains its tool set; the registry gains the tool set `assistant` as an allow-list whose grant takes the set from `assistant_sessions`; `GrantStore` refuses other sessions' grants inside the closed folder; `requireInScope` gains guards; the notice planner gains a filter by source and the message service a recipient exclusion that covers replies; the permission classes gain `assistant.launch`, decided on a held-approval card whose line the app writes; the task rows and reminders of the closed folder follow its seal; and the janitor runs git only through `GuardedGit`.

A resume is refused until the preceding launch settles. Close, Stop and shutdown wait at most `LAUNCH_END_WAIT_MS` for preparation; a late launch releases its resources and ends any process that arrives. Launch ids remain reserved through settlement, including case aliases after Close removes the session. A launch clears its tracking at settlement, a shared close clears its tracking on failure, and process exit forgets its gate.
