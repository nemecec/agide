# w-files: the file service, its module and the file pane

Start: 2026-12-02T20:11:48Z
End: 2026-12-02T20:37:30Z

## Work

The step w-files of record 0047.

- `core/files`: `NodeFileService` over the `PathGuard` and `MountFs` interfaces of `core/mounts/types.ts`, the mount delegation through `MountService`, the run-state rule read from the facts at the top of the write and again right before the file is replaced, the checked write with `expectedSha256`, the `.git` rule on names (any letter case) and on real paths after links, `.git` entries left out of worktree listings, the modification time from the guard, the user's edits through a `UserEditStore` (`SqliteUserEdits` over `filesMigrations`, `InMemoryUserEdits`), and watches through the parent directory (`FileWatches`: one directory watcher per directory, name filter in composed form, a burst reported once, a link followed to its target directory, a missing file watched through its directory, nothing attached for a path that a link leads into `.git`). `NodeDirectoryWatcher` is `fs.watch`. `SwarmWorktreeFacts` builds `WorktreeFacts` over `SwarmManager.status` and `swarm.agent_changed`. `createFileHandlers` fills the handlers of the file commands and puts the refusal reason in `details.reason`. `fileRefusals.ts` holds the refusal helpers of the Node service; the in-memory service is a contract file and keeps its own copies.
- `main/modules/files.ts` builds the Node service, migrates `filesMigrations` through `SqliteUserEdits`, registers the handlers and puts the service's events on the app bus. `main/modules/files.test.ts` replaces the `not_built` row.
- `renderer/panes/files`: `FilePane` (browser column, one file at a time, a confirmation before a changed file is left, the editor settings read through `editor_settings`), `FileBrowser`, `FileBanners`, `OpenFile` (editor, Compare, the metadata view for a file that does not open as text), `fileBuffer.ts` (the pure session: loaded text, buffer, base hash, conflict, agent state), `useOpenFile`, `useDirectory`, `fileApi`, `filePaneModel`, `filePane.css`. The pane renders `CodeEditor` and `DiffView` from `renderer/editor`; it does not depend on Monaco, and its tests replace the two components.
- `e2e/files.spec.ts` and `e2e/filesBackend.ts`, written and typechecked, not run.

The real path guard is not wired in. It is built by w-mounts. `createFileService` in `main/modules/files.ts` takes `deps.fs` and uses `InMemoryMountFs` while none is passed, so a worktree root answers `root_missing` in the running app until `main/modules.ts` passes the Node guard (a change in a contract file, for the integration step). `NodeFileService` passes `describeFileServiceContract` over the in-memory mount file system, in `NodeFileService.test.ts`, once with the edits in memory and once with them in SQLite.

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Worktree listing | not said | entries named `.git` (any letter case) are left out, also with hidden files shown, and a directory that a link points into `.git` is refused | the files of a repository are not edited here, and a listed entry that always refuses is noise |
| `file.changed` after an own save | one report | one report from `write` and one later from the directory watcher | the contract suite wants the report right after `write` and the watcher reports the same save; the pane reads the file again and ignores a text with the hash it has |
| A watch whose path leads into `.git` through a link | refused | no watch is attached and it never reports | `FileService.watch` is synchronous and the real path needs the guard's asynchronous root identity; a name with `.git` in it is refused at once, and reading or writing through such a link is refused |
| Modification time of a mounted file | from the guard | `MountService.readFile` for the rules, then one more read through the guard for the time; 0 when that fails | the mount service has no time |
| Answer of `file_unwatch` | not said | an empty object | nothing to report |
| Compare model URIs | not said | `agide-file:/compare/...` for the disk side | `modelUris.ts` has none; no file URI starts with `compare` |
| Mount label in the pane | not said | "Mounted folder" | the pane has no mount title without `mount_get`, which w-mounts has not built |
| E2E case "Open files" | the entry of the agent's tree menu opens the pane (section 7) | not written; `files.spec.ts` opens the pane through a layout | the entry needs a real swarm with a worktree agent; `swarmMenu.test.ts` covers its handler and i-editor adds the case to `editor.spec.ts` |
| Where the e2e backend runs | refusals in main | the real `NodeFileService` runs in the test process and the page reaches it through `window.__agideApi`; the real main process never sees these roots | main has no worktree agent in an e2e run without a real swarm; the refusal in main belongs to i-editor's `editor.spec.ts` |

## Files outside the row that were touched

None. `renderer/panes/files/{FilePane,FileBrowser,FileBanners}.tsx` are the stubs of the row. `FileBrowserProps` has more optional props than the stub (status, message, truncated, selected, onRefresh). The pane imports `plainText` and `getEditorSettings` from `renderer/panes/review` (`plainText.ts` and the contract file `reviewApi.ts`), and `MOUNT_ENTRY_ICONS` from `ui/icons`.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | passes (an earlier run showed a type error in another builder's file, which was fixed there) |
| vitest on `src/core/files` and `src/renderer/panes/files` (host) | pass, run several times |
| `docker-suite.sh` on `src/main/modules/files.test.ts`, `src/core/files`, `src/renderer/panes/files` | pass |
| `docker-suite.sh`, whole suite | the known failures only: agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep (2), main/modules/review (5); none is a file of this step |
| `docker-mutate.sh`, the entries below | every one KILLED |
| `pnpm check:colours` (host) | no colour literal outside the allowlist |
| e2e | not run (the coordinator's) |

`NodeDirectoryWatcher.test.ts` uses the platform's real watcher; it failed once on the host while many files ran together, because a watch that has just started on macOS missed a change made at once. The test now repeats the change until the watch reports it.

## Mutation entries for i-editor

```js
  { name: "w-files file_write without the run-state check in main", file: "src/core/files/NodeFileService.ts", from: "if (!WRITABLE_RUN_STATES.includes(fact.runState)) throw new FileError('refused', 'the agent is working in this worktree; save after it stops', 'agent_working');", to: "if (false as boolean) throw new FileError('refused', 'the agent is working in this worktree; save after it stops', 'agent_working');", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files file_write checks the run state only at the top of the write", file: "src/core/files/NodeFileService.ts", from: "this.writable(latest);", to: "", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files the .git refusal dropped for names and links", file: "src/core/files/fileRefusals.ts", from: "export const hasGitComponent = (path: string): boolean => path.split('/').some(isGitName);", to: "export const hasGitComponent = (path: string): boolean => false && path.split(\"/\").some(isGitName);", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files the .git refusal is case-sensitive", file: "src/core/files/fileRefusals.ts", from: "part.toLowerCase() === '.git'", to: "part === '.git'", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a worktree listing offers the .git entries", file: "src/core/files/NodeFileService.ts", from: ".filter((entry) => !isGitName(entry.name))", to: "", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a link into .git is read, written and listed", file: "src/core/files/NodeFileService.ts", from: "if (resolved.ok && hasGitComponent(resolved.real.slice(guarded.realPath.length))) throw refuse('git_dir');", to: "", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files expectedSha256 ignored by the worktree write", file: "src/core/files/NodeFileService.ts", from: "if (!before.ok) throw refuse(before.reason);\n    if (before.sha256 !== expectedSha256) return", to: "if (!before.ok) throw refuse(before.reason);\n    expectedSha256 = before.sha256;\n    if (before.sha256 !== expectedSha256) return", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a hard-linked file is saved", file: "src/core/files/NodeFileService.ts", from: "if (!shared.ok && shared.reason === 'hard_link') throw refuse('hard_link');", to: "", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a text over the size limit is written", file: "src/core/files/NodeFileService.ts", from: "if (Buffer.byteLength(text) > this.maxFileBytes)", to: "if (false)", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a user save records no edit", file: "src/core/files/NodeFileService.ts", from: "if (beforeBlob !== afterBlob) this.options.edits.add(", to: "if (false) this.options.edits.add(", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a save that changes nothing records an edit", file: "src/core/files/NodeFileService.ts", from: "if (beforeBlob !== afterBlob) this.options.edits.add(", to: "if (true) this.options.edits.add(", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a save does not tell the watchers of the file", file: "src/core/files/NodeFileService.ts", from: "if (result.status === 'saved') for (const [token, watched] of this.watched)", to: "if (false) for (const [token, watched] of this.watched)", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a watch is attached to a path that a link leads into .git", file: "src/core/files/NodeFileService.ts", from: "if (root.kind === 'worktree' && hasGitComponent(real.slice(guarded.realPath.length))) return undefined;", to: "", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files the in-memory edit store replaces the first mention", file: "src/core/files/UserEditStore.ts", from: "edit.mentionedIn === null", to: "true", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files the SQLite edit store replaces the first mention", file: "src/core/files/SqliteUserEdits.ts", from: " AND mentioned_in IS NULL", to: "", tests: ["src/core/files/SqliteUserEdits.test.ts"] },
  { name: "w-files a directory watch reports every file of the directory", file: "src/core/files/FileWatches.ts", from: "if (heard !== undefined && heard !== entry.name) continue;", to: "", tests: ["src/core/files/FileWatches.test.ts"] },
  { name: "w-files a directory watch stays open after its last file", file: "src/core/files/FileWatches.ts", from: "directory.watch.close();", to: "", tests: ["src/core/files/FileWatches.test.ts"] },
  { name: "w-files a decomposed file name is not matched", file: "src/core/files/FileWatches.ts", from: "const heard = name?.normalize('NFC');", to: "const heard = name ?? undefined;", tests: ["src/core/files/FileWatches.test.ts"] },
  { name: "w-files a watch stopped before its target was found is attached", file: "src/core/files/FileWatches.ts", from: "if (found !== undefined && !this.stopped.has(token))", to: "if (found !== undefined)", tests: ["src/core/files/FileWatches.test.ts"] },
  { name: "w-files a burst of events is reported once per event", file: "src/core/files/FileWatches.ts", from: "clearTimeout(entry.timer);\n      entry.timer = setTimeout", to: "entry.timer = setTimeout", tests: ["src/core/files/FileWatches.test.ts"] },
  { name: "w-files a scratch workspace counts as a worktree", file: "src/core/files/SwarmWorktreeFacts.ts", from: "found.workspace !== 'worktree' || ", to: "", tests: ["src/core/files/SwarmWorktreeFacts.test.ts"] },
  { name: "w-files the refusal reason does not reach the pane", file: "src/core/files/createFileHandlers.ts", from: "error.reason === undefined ? undefined : { reason: error.reason }", to: "undefined", tests: ["src/core/files/createFileHandlers.test.ts"] },
  { name: "w-files the listing shows hidden files by default", file: "src/core/files/createFileHandlers.ts", from: "input.showHidden ?? false", to: "input.showHidden ?? true", tests: ["src/core/files/createFileHandlers.test.ts"] },
  { name: "w-files the module registers no handlers", file: "src/main/modules/files.ts", from: "registerFileCommands(ctx.commands, createFileHandlers(files))", to: "registerFileCommands(ctx.commands)", tests: ["src/main/modules/files.test.ts"] },
  { name: "w-files a changed buffer is replaced by the disk text", file: "src/renderer/panes/files/fileBuffer.ts", from: "if (state.buffer === state.file.text || state.buffer === action.file.text) return ready(action.file);", to: "if (true) return ready(action.file);", tests: ["src/renderer/panes/files/fileBuffer.test.ts","src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files Keep mine keeps the old hash as the base", file: "src/renderer/panes/files/fileBuffer.ts", from: "base: disk.sha256, file: disk }", to: "base: state.base, file: disk }", tests: ["src/renderer/panes/files/fileBuffer.test.ts","src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files the root state never makes the file read-only", file: "src/renderer/panes/files/fileBuffer.ts", from: "working: !action.writable && action.reason === 'agent_working'", to: "working: false", tests: ["src/renderer/panes/files/fileBuffer.test.ts","src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files a save keeps the old hash as the base", file: "src/renderer/panes/files/fileBuffer.ts", from: "base: action.sha256,", to: "base: state.base,", tests: ["src/renderer/panes/files/fileBuffer.test.ts","src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files the pane saves a read-only file", file: "src/renderer/panes/files/useOpenFile.ts", from: "readOnlyOf(current) !== undefined || ", to: "", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files the pane leaves a changed file without asking", file: "src/renderer/panes/files/FilePane.tsx", from: "if (dirty.current) setPending(next);", to: "if (false) setPending(next);", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files a file name is shown without escaping", file: "src/renderer/panes/files/FileBrowser.tsx", from: "{plainText(entry.name)}", to: "{entry.name}", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files the disk side of Compare shares the model of the open file", file: "src/renderer/panes/files/filePaneModel.ts", from: ".replace('agide-file:/', 'agide-file:/compare/')", to: "", tests: ["src/renderer/panes/files/filePaneModel.test.ts"] },
  { name: "w-files the pane does not end its watch", file: "src/renderer/panes/files/useOpenFile.ts", from: "if (token !== undefined) void unwatchFile(token);", to: "", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files a watch granted late is kept", file: "src/renderer/panes/files/useOpenFile.ts", from: "if (watched.ok) void unwatchFile(watched.value.token);", to: "", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files a change of another file reloads this one", file: "src/renderer/panes/files/useOpenFile.ts", from: "event.token === token", to: "true", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files the root state of another worktree is applied", file: "src/renderer/panes/files/useOpenFile.ts", from: "sameRoot(event.root, root)", to: "true", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files a truncated mounted file opens writable", file: "src/core/files/NodeFileService.ts", from: ": read.truncated ? 'too_large_to_edit' : undefined", to: ": undefined", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a save is announced to the watchers of every root", file: "src/core/files/NodeFileService.ts", from: "if (sameRoot(watched.root, root) && watched.path === path)", to: "if (watched.path === path)", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a hard link outranks a working agent as the read-only reason", file: "src/core/files/NodeFileService.ts", from: "!WRITABLE_RUN_STATES.includes(fact.runState) ? 'agent_working' : hardLink ? 'hard_link' : undefined", to: "hardLink ? 'hard_link' : !WRITABLE_RUN_STATES.includes(fact.runState) ? 'agent_working' : undefined", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files a save conflict leaves Compare without the disk text", file: "src/renderer/panes/files/useOpenFile.ts", from: "...(disk.ok ? { disk: disk.value } : {})", to: "", tests: ["src/renderer/panes/files/FilePane.test.ts","src/renderer/panes/files/fileBuffer.test.ts"] },
  { name: "w-files a save conflict drops the hash it found", file: "src/renderer/panes/files/useOpenFile.ts", from: "sha256: result.value.current.sha256,", to: "sha256: current.base,", tests: ["src/renderer/panes/files/FilePane.test.ts","src/renderer/panes/files/fileBuffer.test.ts"] },
  { name: "w-files Keep mine after an unreadable conflict keeps the old base", file: "src/renderer/panes/files/fileBuffer.ts", from: "base: diskSha256 ?? state.base", to: "base: state.base", tests: ["src/renderer/panes/files/FilePane.test.ts","src/renderer/panes/files/fileBuffer.test.ts"] },
  { name: "w-files a save conflict with the buffer's own text stays a conflict", file: "src/renderer/panes/files/fileBuffer.ts", from: "if (action.disk !== undefined && action.disk.text === state.buffer) return ready(action.disk);", to: "", tests: ["src/renderer/panes/files/FilePane.test.ts","src/renderer/panes/files/fileBuffer.test.ts"] },
  { name: "w-files Compare shows a text that is not the disk text when the disk could not be read", file: "src/renderer/panes/files/OpenFile.tsx", from: "{session.disk === undefined ? null : (", to: "{(", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files Compare does not say that the disk text could not be read", file: "src/renderer/panes/files/OpenFile.tsx", from: "{session.disk === undefined ? 'The text on disk could not be read. Reload to see it.' : 'Disk on the left, your text on the right.'}", to: "Disk on the left, your text on the right.", tests: ["src/renderer/panes/files/FilePane.test.ts"] },
  { name: "w-files listing: a hidden entry is listed with the switch off", file: "src/core/files/NodeFileService.ts", from: "      .filter((entry) => options.showHidden || !entry.hidden)\n", to: "", tests: ["src/core/files/NodeFileService.test.ts"] },
  { name: "w-files listing (in memory): a hidden entry is listed with the switch off", file: "src/core/files/InMemoryFileService.ts", from: " && (options.showHidden || !entry.hidden)", to: "", tests: ["src/core/files/files.test.ts"] },
```

`file_write checks the run state only at the top of the write` and `file_write without the run-state check in main` are separate entries: the second removes both checks of the write. The check of `expectedSha256` is made by the service and again by the guard; the entry `expectedSha256 ignored by the worktree write` overwrites the caller's hash with the hash on disk, which removes both.

No entry exists for "the mount delegation bypassed for a worktree path that leaves its root": the containment check is the guard's, and its refusal (`leaves_mount`) is held by the contract suite through the in-memory guard; w-mounts' entries for the Node guard cover it.

## Coverage lines for i-editor

No exclude and no threshold change. `NodeDirectoryWatcher.ts` has a line (the `error` handler of the watch) that no test reaches.

## Open questions

- Wiring the real guard: `main/modules.ts` calls `filesModule.init(ctx, { profile, swarm, mounts })`. When w-mounts has built its Node `MountFs`, the integration step passes it as `fs`, the same instance the mount service uses. The service takes worktree roots, and also the watches and modification times of mounted files, from `fs`; without it a mounted file is never watched in the app and its modification time is 0, and worktree roots are empty.
- `e2e/files.spec.ts` opens the pane through a layout, not through the "Open files" entry of the agent's tree menu, since that needs a real swarm with a worktree agent. The entry has unit tests (`swarmMenu.test.ts`). i-editor adds the case to `e2e/editor.spec.ts`, together with the refusal of a save in main for a real worktree agent.
- The pane passes `value` to `CodeEditor` and expects the component to replace the model's text when `value` differs from it (a reload of a clean buffer, Reload, Discard). `applyEdit` is not used. w-monaco's component has to do this or the pane needs the handle.
- `modelUris.ts` could gain a compare URI; the pane builds one itself.
- `InMemoryFileService` and `NodeFileService` repeat the same rules; the in-memory one could delegate to `NodeFileService` with an in-memory edit store and a manual watcher, which would remove the copy. It is a contract file, so it was left.

- `writeMount` forwards a write of text that the mount service cut (a mounted file over the limit) together with the hash of the whole file, and that hash check passes; only the read-only flag that the file opens with guards the save today, in the pane. The service itself should refuse a save of a buffer that came from a truncated read; w-notes or i-editor decides where.

## Fix step

Start: 2026-12-02T21:22:48Z
End: 2026-12-02T21:32:08Z

The findings of the independent review, each with its test:

- `e2e/files.spec.ts`: the case "turns read-only when the agent starts" sends its `file_write` through `window.__agideApi`, which reaches the backend's service, and expects `agent_working` from it. The preload API reached the real main process, which has no swarm `sw1`. The header of the spec says that the file service runs in the test process and that the refusal in main with a real worktree agent, and the entry "Open files" of the tree menu, are cases of i-editor's `editor.spec.ts`. Not run (the coordinator's).
- A save that finds the file changed without a watch event first: `useOpenFile` reads the file again and `save_conflict` carries the hash of the conflict answer and the disk text. Compare shows that text; Keep mine adopts its hash, so the next save succeeds. When the read fails, Keep mine adopts the hash from the answer and Compare says that the text on disk could not be read instead of showing the older text under the label of the disk. A disk text equal to the buffer ends the conflict. New tests in `FilePane.test.ts` (save conflict, Compare, Keep mine, second save; an unreadable disk) and `fileBuffer.test.ts`, written first and seen to fail.
- `NodeFileService.test.ts`: a mounted file longer than `NOTE_BODY_MAX` characters opens read-only with `too_large_to_edit`; a save is announced only to watchers of the same root when another root has the same relative path; the agent's reason comes before `hard_link`. Each of the three protects existing code, so the tests passed when written and the mutations below are the check that they fail without the rule (all KILLED).
- `main/modules/files.ts`: the comment on `fs` says that the same instance as the mount service's has to be passed, for mount watches and modification times as well as worktrees. The open question in this note says the same. A missing `fs` still falls back to the in-memory one (no loud failure); the integration step wires the real one.
- This note: the differences table has rows for the deferred "Open files" e2e case and for the e2e backend that runs in the test process; number words in prose were rewritten where the review found them.

Verification of the fix step: `pnpm typecheck` passes; vitest on `src/core/files`, `src/renderer/panes/files` and `src/main/modules/files.test.ts` passes on the host; the same files and the whole suite through `docker-suite.sh` show only the twelve known failures (agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep, main/modules/review) and none of this step's files; `pnpm check:colours` passes. The e2e suite was not run.

The mutation entries added in this step are in the list under Mutation entries for i-editor (checked with `docker-mutate.sh`, every one KILLED).

