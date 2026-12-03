# w-mounts: the Node path guard, the mount watcher, the SQLite mount service and the mount handlers

Start: 2026-12-03T01:26:16Z
End: 2026-12-03T02:48:19Z

## Work

The step w-mounts of record 0044: everything of the mounts that touches the disk, the database, the broker and the desktop.

- `core/mounts/NodePathGuard.ts`: the guard of section 4.9 and the `MountFs` that the file service of 0047 is written against. `resolve` checks the path lexically, resolves it with `realpathSync.native`, holds it inside the real root, applies the hidden rule to the requested names and to the real path below the root, and types it with `lstat` (regular file or directory; a second hard link is refused to agents). `readText` is the checked open of P52: open with `O_NOFOLLOW` and `O_NONBLOCK`, `fstat`, resolve again, compare the real path, device and inode, then read from the descriptor up to the limit, refuse a NUL byte and text that is not UTF-8, keep a byte order mark. `writeText` writes a temporary file in the target's real directory (`O_CREAT`, `O_EXCL`, `O_NOFOLLOW`, the old mode), checks the hash, the directory (resolved again) and the target (unchanged since its hash was taken), renames, and resolves the path afterwards: a write that landed somewhere else throws `GuardRaceError` with both paths. `list` reads the entries, resolves again and discards a listing whose directory differs. `GuardHooks` are the seams the race tests use (before the open, before the second resolve, after the entries were read, after the temporary file, before the rename, the temporary name); the app passes none.
- `core/mounts/SqliteMountService.ts`: the service over `mountsMigrations` (it applies them), with the rules of `InMemoryMountService`; it passes `describeMountServiceContract` on real temporary directories and a real database. It also answers what the watcher and the module need (`root`, `all`, `adjustEntryCount`, `announce`).
- `core/mounts/MountWatcher.ts`, `ListingCache.ts`: one recursive `fs.watch` per mounted directory and one on the parent directory of a mounted file; events are queued by parent directory; a batch runs after the tier's debounce or at the latest after its maximum wait and lists the cached directories it names again; more events than `rescanEventThreshold`, or an event without a name, list every cached directory; the reconcile and the walk run at the tier's intervals (in the live tier the walk, which reconciles too, is the only one); focus and wake walk a live mount and reconcile a relaxed one; the tier and its hysteresis are the service's (`tierFor`), the watcher follows `mount.tier_changed`; a root that is gone or replaced closes the watch, and a walk opens it again when the root is back.
- `core/mounts/mountAccess.ts`, `createMountHandlers.ts`: the access actions `mount.read` and `mount.write` for the broker of 0043 and the handlers of every mount command. An agent's list or read is direct while access is on, runs under a session grant, or raises a request; while access is off only the lexical refusals run before the request. `mount_write` checks the folder scope and then the refusals the mount's agent access lets it show before any request: with access `read` or a session read grant, every refusal (the file as it is now through `previewWrite`, the text, the hash); with access `off` and no read grant, only the lexical and the text refusals, so the answer tells nothing about the disk (changed in the fix round). It then needs a request unless the session holds a write grant in a read-write mount. A request in a read-only mount offers once only, and the allowed write is one write by the app that leaves the mode alone. The write limit per session is the handler's. A switch to read-only ends the write grants of the mount, a switch of agent access to off ends its read grants.
- `core/mounts/desktopDialogs.ts` and `main/desktop.ts`: the save, mount and open dialogs, Finder, `onFocus` and `onResume`; a quiet desktop installs `__agideDialogs` and uses `createQuietDialogs`.
- `main/modules/mounts.ts`: the module (service, watcher, handlers, access actions, observation log with the origin `app:mounts`, the end of the requests of a removed mount, the focus and wake hooks). `main/modules/mountsModule.test.ts`: the module over the real graph.
- `main/modules/refusedRootsLayout.ts`: the layout names the app root, the logs and crash dumps, the Claude configuration of the default login and of every profile, the credential places and the notes directory as real paths (changed in the fix round; see the differences).

## What took long

- The races of the guard: each decision (the open that follows a swapped parent, the descriptor compared after the swap is undone, the temporary file that stands for the one in another directory, the write that lands outside) needed its own hook and a case where only that decision can tell. Several first versions of the cases were refused by a neighbouring check and did not isolate the decision; the mutation run showed which.
- The behaviour of `fs.watch` on Linux (see the table of differences): the container run showed events that are lost after the first atomic save and a root rename that is reported with an empty name.
- The mutation run: a few entries at a time, on a machine that the other builders loaded too.

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| `mount.file_changed` | one event per changed file that an editor has open | one per changed or removed file in a cached directory (at most 100 per batch); for a mounted file the path is `''` after every batch that names the file | the watcher has no list of open editors; the view filters by its open files |
| A file mount and its inode | device and inode stored for every root; another one is `moved` | only a directory root is held by device and inode; a file mount is judged by its real path and kind, and its stored inode follows the file | every atomic save, the app's own and an editor's, replaces the file |
| Root identity in the guard | not stated | `resolve` refuses a directory root whose device or inode differ from the root it was given (`changed`) | a root replaced since its identity was taken |
| Text check | NUL byte and UTF-8 from the first 8 KB | the whole file; a byte order mark stays in the text; text for a write with a lone surrogate is `binary` | a file that opens can be saved without change |
| Refusal of a write that landed outside | reported as an error | `GuardRaceError` (both paths) after the `rename`; a directory that changed before the `rename` is `changed` and the temporary file is removed | the first cannot be undone, the second can |
| A stale hash on `mount_write` | the request ends `denied` with `conflict` | while the agent may read the mount (access `read` or a session read grant): answered at the call as a failure with the reason `conflict`, no card, when the file differs already; otherwise, and when the file changes while the card waits, the request ends `denied` with `conflict` (changed in the fix round) | a card for a write that cannot apply is noise; without read access the answer at the call would tell whether a file exists |
| Quiet deny | refusal | refusal, logged with the outcome `denied` | the log shows a denied request of the session |
| Observation log | the request id with a read that a request allowed | not recorded: `ObservationLogEntry` has no field for it | the type is a contract file of c-notes |
| Agent access off | not stated | a session read grant ends when the user switches access to off | the user's switch governs |
| `mount_create`, `mount_relink` on cancel | not stated | `{ cancelled: true }` | the pane treats a cancelled dialog as no action |
| "Partly watched" mark at `maxScanEntries` | the mount is marked | the count stops at the limit; no mark | `Mount` has no field for it |
| The lexical check before an agent's write | explicit | the guard refuses the same paths with the same reasons through `previewWrite`; the handler also runs `lexicalRefusal` while access is off and the session holds no read grant (changed in the fix round); `agentWriteTarget` runs no second lexical check, because the guard answers `escapes`, `absolute` and `hidden` before it answers `missing` | with access off nothing else may run before the card |
| `refusedRootsLayout.ts` | completed by w-mounts | the app root, the logs and crash dumps, the Claude configuration of the default login and of every profile, the credential places and the notes directory as real paths (the default login and the other profiles added in the fix round) | the stub of c-notes refused the default login only for a profile without its own directory |
| `Desktop.onResume` | after w-inbox-ui | implemented in `main/desktop.ts` (`powerMonitor` `resume`), since w-inbox-ui had not touched the file | the row names it |
| A FIFO in the test fixture | not stated | `NodeMountFixture` takes `makeFifo` from the test file | the scan of host-side process starts allows no `mkfifo` in a file that is not a test |

Where macOS and Linux differ (the guard tests run on both):

| Case | macOS | Linux (container) |
|---|---|---|
| Temporary directory | `/var/folders/...` is `/private/var/...`; `identity` returns the real spelling | the path is real |
| Case and Unicode spelling of a name | the volume ignores case and normalization: `A.MD` and the decomposed `cafe` + accent find the file, and a hidden name in another case is hidden by its real path | names are distinct; the tests check the volume first and assert the case that holds |
| Recursive `fs.watch` after atomic saves | reports each save | Node watches each file itself: events after the first atomic save are lost (the reconcile finds them) |
| Rename of the mounted root | reported with the root's base name | reported with an empty name; the watcher takes both for a check of the root |
| Inode of a directory made where another was removed | new inode | can be the old one (ext4); the fixture keeps the old one busy |

## Files outside the row that were touched

None. `core/files` was read and its contract run against the guard (`NodeFileServiceOnDisk.test.ts`, which imports it) and not edited.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run src/core/mounts` (host, macOS) | 12 files, 247 tests pass |
| the same through `docker-suite.sh` (Linux) | pass |
| `docker-suite.sh src/main/modules/mountsModule.test.ts` | 13 tests pass |
| `docker-suite.sh` on the whole suite, last run | 411 files pass, 8 fail: the seven known files and `main/modules/m6Modules` (a fake handler for `note.read` meets the handler that w-notes registers; not mine). An earlier run also failed `core/isolation/hostToolsGuard` on the `mkfifo` call of my fixture; fixed |
| `docker-suite.sh` on `core/mounts`, `core/files`, `hostToolsGuard`, the module graph tests and `mountsModule` after the fixes | 24 files, 460 tests pass |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| mutation entries below (`docker-mutate.sh`, a few at a time) | 74 entries, all killed (the first run left survivors: two guards that repeated what the service does, removed with their entries; one case that could not tell the focus walk from the reconcile, strengthened) |

None of the failing files is mine. The e2e run and the coverage thresholds stay with the coordinator.

## Coverage lines for i-notes

Host run over `core/mounts` (macOS), statements, branches, functions, lines:

| File | Stmts | Branch | Funcs | Lines |
|---|---|---|---|---|
| `NodePathGuard.ts` | 92.6 | 91.6 | 83.3 | 95.5 |
| `SqliteMountService.ts` | 96.6 | 90.6 | 100 | 97.8 |
| `MountWatcher.ts` | 94.2 | 91.5 | 98.1 | 95.1 |
| `createMountHandlers.ts` | 98.8 | 91.2 | 100 | 100 |
| `mountAccess.ts` | 90.5 | 71.7 | 94.4 | 94.4 |
| `ListingCache.ts` | 88.2 | 84.6 | 100 | 100 |

`core/mounts/nodeMountFixture.ts` is test support (the real-disk layout of the contract suite and the guard tests): add it to the coverage exclusions next to `mountServiceContract.ts`. The barrel `core/mounts/index.ts` (i-notes) can export `NodePathGuard`, `GuardRaceError`, `SqliteMountService`, `MountWatcher`, `ListingCache`, `createMountHandlers`, `createMountAccessHandlers` and `createDialogMethods`. `main/desktop.ts` imports electron and has no unit test; its logic is in `core/mounts/desktopDialogs.ts`.

## Mutation entries for i-notes

Name, file, from, to and tests (paths relative to `app/`). `\n` is a line break inside the text; `(removed)` means an empty replacement. Every entry is killed. The table is the state after the second fix round: entries whose text changed were updated and new ones added (see the fix rounds); the entries about the new-file rule are on `core/mounts/agentWriteTarget.ts` and run against both services.

| Name | File | From | To | Tests |
|---|---|---|---|---|
| w-mounts guard: containment check dropped | `src/core/mounts/NodePathGuard.ts` | `    if (!isInside(real, root.realPath)) return refuse('leaves_mount');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: containment as a prefix without the separator | `src/core/mounts/NodePathGuard.ts` | `if (!isInside(real, root.realPath)) return refuse('leaves_mount');` | `if (!real.startsWith(root.realPath)) return refuse('leaves_mount');` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: hidden rule on the requested names dropped | `src/core/mounts/NodePathGuard.ts` | `    if (!root.showHidden && parsed.segments.some(isHiddenName)) return refuse('hidden');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: hidden rule on the real path dropped | `src/core/mounts/NodePathGuard.ts` | `    if (!root.showHidden && real.slice(root.realPath.length).split('/').some((part) => part !== '' && isHiddenName(part))) return refuse('hidden');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: regular-file check dropped | `src/core/mounts/NodePathGuard.ts` | `    if (!info.isFile()) return refuse('not_regular');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: hard link refusal for agents dropped | `src/core/mounts/NodePathGuard.ts` | `    if (options.agent === true && info.nlink > 1) return refuse('hard_link');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: O_NOFOLLOW dropped from the checked open | `src/core/mounts/NodePathGuard.ts` | `fsConstants.O_RDONLY \| fsConstants.O_NOFOLLOW \| fsConstants.O_NONBLOCK` | `fsConstants.O_RDONLY \| fsConstants.O_NONBLOCK` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: O_NONBLOCK dropped from the checked open | `src/core/mounts/NodePathGuard.ts` | `fsConstants.O_RDONLY \| fsConstants.O_NOFOLLOW \| fsConstants.O_NONBLOCK` | `fsConstants.O_RDONLY \| fsConstants.O_NOFOLLOW` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: identity of the descriptor before the open dropped | `src/core/mounts/NodePathGuard.ts` | `      if (!sameFile(before, opened)) return refuse('changed');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: identity after the second resolve dropped | `src/core/mounts/NodePathGuard.ts` | `if (current === undefined \|\| !sameFile(opened, current)) return refuse('changed');` | `if (current === undefined) return refuse('changed');` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: resolve after the identity check of a read dropped | `src/core/mounts/NodePathGuard.ts` | `    if (safeRealpath(real) !== real) return refuse('changed');\n    return undefined;` | `    return undefined;` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: comparison after the read dropped | `src/core/mounts/NodePathGuard.ts` | `      const after = await this.stillThere(root, path, options, resolved.real, opened);\n      if (after !== undefined) return after;\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: a path gone between two calls throws | `src/core/mounts/NodePathGuard.ts` | `lstat(path, { bigint: true }).catch(() => undefined);` | `lstat(path, { bigint: true });` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: identity of a listed directory after the readdir dropped | `src/core/mounts/NodePathGuard.ts` | `    if (read === undefined \|\| !sameFile(before, read)) return refuse('changed');\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: resolve after the last identity check of a listing dropped | `src/core/mounts/NodePathGuard.ts` | `    this.hooks.between?.('list:identity-checked', real);\n    if (safeRealpath(real) !== real) return refuse('changed');\n` | `    this.hooks.between?.('list:identity-checked', real);\n` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: every entry of a listing detailed past the limit | `src/core/mounts/NodePathGuard.ts` | `Math.min(LIST_PARALLEL, limit === undefined ? LIST_PARALLEL : limit - visible)` | `LIST_PARALLEL` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: the file a write replaces taken from the path after its read | `src/core/mounts/NodePathGuard.ts` | `return { real: current.real, original: current.opened };` | `return { real: current.real, original: await lstat(current.real, { bigint: true }) };` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: identity of a directory root dropped | `src/core/mounts/NodePathGuard.ts` | `(rootStat.isDirectory() && (rootStat.dev !== root.device \|\| rootStat.ino !== root.inode))` | `false` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: identity of a listed directory dropped | `src/core/mounts/NodePathGuard.ts` | `if (after === undefined \|\| !sameFile(before, after)) return refuse('changed');` | `if (after === undefined) return refuse('changed');` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: NUL byte check dropped | `src/core/mounts/NodePathGuard.ts` | `  if (bytes.includes(0)) return undefined;\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: hash check of a write dropped | `src/core/mounts/NodePathGuard.ts` | `      if (current.sha256 !== expectedSha256) return { reason: 'conflict' };\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: directory resolved again before the rename dropped | `src/core/mounts/NodePathGuard.ts` | `\|\| safeRealpath(directory) !== directory) return abandon('changed');` | `) return abandon('changed');` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: landing check after the rename dropped | `src/core/mounts/NodePathGuard.ts` | `if (landedAt !== target.real \|\| landed === undefined \|\| !sameFile(landed, written)) {` | `if (false) {` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: write goes to the target directly | `src/core/mounts/NodePathGuard.ts` | `const temporary = join(directory, this.hooks.temporaryName?.(target.real) ?? \`.${basename(target.real).slice(0, 60)}.${randomBytes(6).toString('hex')}.tmp\`);` | `const temporary = target.real;` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: temporary file without O_EXCL and O_NOFOLLOW | `src/core/mounts/NodePathGuard.ts` | `fsConstants.O_WRONLY \| fsConstants.O_CREAT \| fsConstants.O_EXCL \| fsConstants.O_NOFOLLOW` | `fsConstants.O_WRONLY \| fsConstants.O_CREAT` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: file changed or created while the write ran is no conflict | `src/core/mounts/NodePathGuard.ts` | `if (target.original === undefined ? present !== undefined : present === undefined \|\| !sameFile(present, target.original) \|\| present.mtimeNs !== target.original.mtimeNs \|\| present.size !== target.original.size) {` | `if (false) {` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: link outside shown as inside | `src/core/mounts/NodePathGuard.ts` | `    if (!isInside(real, root.realPath)) return { name, path, type: 'link', hidden, link: 'outside' };\n` | (removed) | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts guard: link to a hidden target not hidden | `src/core/mounts/NodePathGuard.ts` | `hidden: hidden \|\| below, link: 'inside' }` | `hidden, link: 'inside' }` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: refused roots ignored at create | `src/core/mounts/SqliteMountService.ts` | `    const refused = refusedMountRoot(identity.realPath, this.options.layout());\n    if (refused) throw new MountError('refused', refused.message, 'refused_root');\n    const id = this.newId();` | `    const id = this.newId();` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: refused roots ignored at re-link | `src/core/mounts/SqliteMountService.ts` | `    const refused = refusedMountRoot(identity.realPath, this.options.layout());\n    if (refused) throw new MountError('refused', refused.message, 'refused_root');\n    const previous = row.state;` | `    const previous = row.state;` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: a file mount judged by its inode | `src/core/mounts/SqliteMountService.ts` | `else if (row.kind === 'directory' && (identity.device !== row.device \|\| identity.inode !== row.inode)) state = 'moved';` | `else if (identity.device !== row.device \|\| identity.inode !== row.inode) state = 'moved';` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: a directory root judged by its path only | `src/core/mounts/SqliteMountService.ts` | `else if (row.kind === 'directory' && (identity.device !== row.device \|\| identity.inode !== row.inode)) state = 'moved';` | `else if (false) state = 'moved';` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: root state not stored | `src/core/mounts/SqliteMountService.ts` | `      row.state = state;\n      this.persistRoot(row);\n` | `      row.state = state;\n` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: tier without the hysteresis | `src/core/mounts/SqliteMountService.ts` | `const counted = tierFor(count, fresh ? undefined : row.tier, settings.watch.liveMaxEntries);` | `const counted = tierFor(count, undefined, settings.watch.liveMaxEntries);` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: live tier kept above liveMaxEntries | `src/core/mounts/SqliteMountService.ts` | `const counted = tierFor(count, fresh ? undefined : row.tier, settings.watch.liveMaxEntries);` | `const counted: WatchTier = 'live';` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: a slow walk does not hold the mount relaxed | `src/core/mounts/SqliteMountService.ts` | `const tier: WatchTier = row.slowWalk ? 'relaxed' : counted;` | `const tier: WatchTier = counted;` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: a hard link allowed to an agent write | `src/core/mounts/agentWriteTarget.ts` | `const read = await fs.readText(root, path, maxFileBytes, { agent: true });` | `const read = await fs.readText(root, path, maxFileBytes, {});` | `src/core/mounts/SqliteMountService.test.ts`, `src/core/mounts/InMemoryMountService.test.ts` |
| w-mounts service: an agent write skips the checks of the preview | `src/core/mounts/SqliteMountService.ts` | `    await this.agentTarget(row, path);\n` | (removed) | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: a refused parent of a new file taken for a new file | `src/core/mounts/agentWriteTarget.ts` | `  if (!listed.ok) return { ok: false, reason: listed.reason };\n  // A link that dangles` | `  if (!listed.ok) return { ok: true, before: '', sha256: null };\n  // A link that dangles` | `src/core/mounts/SqliteMountService.test.ts`, `src/core/mounts/InMemoryMountService.test.ts` |
| w-mounts service: a link standing at the name of a new file ignored | `src/core/mounts/agentWriteTarget.ts` | `listed.entries.some((entry) => entry.name === name \|\| (entry.type === 'link' && entry.name.normalize('NFC').toLowerCase() === folded))` | `false` | `src/core/mounts/SqliteMountService.test.ts`, `src/core/mounts/InMemoryMountService.test.ts` |
| w-mounts service: a link of another case at the name ignored | `src/core/mounts/agentWriteTarget.ts` | ` \|\| (entry.type === 'link' && entry.name.normalize('NFC').toLowerCase() === folded)` | (removed) | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: the walk enters linked directories | `src/core/mounts/SqliteMountService.ts` | `        if (entry.type === 'directory') pending.push(joinMountPath(directory, entry.name));` | `        if (entry.type === 'directory' \|\| entry.type === 'link') pending.push(joinMountPath(directory, entry.name));` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: removal of a mount not announced | `src/core/mounts/SqliteMountService.ts` | `        this.emit({ type: 'mount.removed', mountId: row.id, nodeId: row.nodeId });\n` | (removed) | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: listing not cached for the watcher | `src/core/mounts/SqliteMountService.ts` | `    this.cache.set(row.id, normalized(path), listed.entries);\n` | (removed) | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: count adjusted before the first walk | `src/core/mounts/SqliteMountService.ts` | `if (row === undefined \|\| row.entryCount === undefined \|\| delta === 0) return;` | `if (row === undefined \|\| delta === 0) return;` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: agent access off ignored | `src/core/mounts/SqliteMountService.ts` | `if (row.agentAccess === 'off' && options.viaRequest !== true) {` | `if (false) {` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: lexical refusals after the access check | `src/core/mounts/SqliteMountService.ts` | `        const lexical = lexicalRefusal(path, row.showHidden);\n        if (lexical) throw refusal(lexical);\n` | (removed) | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: folder scope dropped from an agent write | `src/core/mounts/SqliteMountService.ts` | `    this.requireInFolder(row.nodeId, caller);\n    await this.agentTarget(row, path);` | `    await this.agentTarget(row, path);` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: folder scope dropped from an agent read | `src/core/mounts/SqliteMountService.ts` | `      this.requireInFolder(row.nodeId, caller);\n      if (row.agentAccess === 'off'` | `      if (row.agentAccess === 'off'` | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: user write in a read-only mount | `src/core/mounts/SqliteMountService.ts` | `    if (row.mode !== 'read_write') throw new MountError('refused', MESSAGES.read_only, 'read_only');\n` | (removed) | `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts watcher: parent re-list of a batch dropped | `src/core/mounts/MountWatcher.ts` | `await this.relist(watched, flood ? cached : cached.filter((directory) => queue.dirs.has(directory)), true);` | `await this.relist(watched, flood ? cached : [], true);` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: single-file watch placed on the file | `src/core/mounts/MountWatcher.ts` | `const target = mount.kind === 'directory' ? mount.realPath : dirname(mount.realPath);` | `const target = mount.realPath;` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: reconcile dropped in the relaxed tier | `src/core/mounts/MountWatcher.ts` | `if (timings.reconcileSeconds < timings.walkSeconds) {` | `if (false) {` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: latest run of a batch ignored | `src/core/mounts/MountWatcher.ts` | `watched.maxWait = setTimeout(() => this.flush(watched), timings.maxWaitMs);` | `watched.maxWait = setTimeout(() => this.flush(watched), timings.debounceMs);` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: events below hidden names queued | `src/core/mounts/MountWatcher.ts` | `      else if (!this.options.mounts.get(watched.id)?.showHidden && name.split('/').some(isHiddenName)) return;\n` | (removed) | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: event naming the root ignored | `src/core/mounts/MountWatcher.ts` | `if (name === '' \|\| name === basename(realPath)) queue.rootNamed = true;` | `if (false) queue.rootNamed = true;` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: walk counts the listings again | `src/core/mounts/MountWatcher.ts` | `if (count && delta !== 0) mounts.adjustEntryCount(watched.id, delta);` | `if (delta !== 0) mounts.adjustEntryCount(watched.id, delta);` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: flood threshold ignored | `src/core/mounts/MountWatcher.ts` | `const flood = queue.unknown \|\| queue.events > this.options.settings().rescanEventThreshold;` | `const flood = queue.unknown;` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: intervals of the new tier not set | `src/core/mounts/MountWatcher.ts` | `      if (reopened && watched.watching !== undefined && watched.scheduled !== undefined) this.options.mounts.announce({ type: 'mount.entries_changed', mountId: watched.id, directories: [''] });\n    }\n    this.schedule(watched, mount.watchTier);` | `      if (reopened && watched.watching !== undefined && watched.scheduled !== undefined) this.options.mounts.announce({ type: 'mount.entries_changed', mountId: watched.id, directories: [''] });\n    }` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: watch kept open for a lost root | `src/core/mounts/MountWatcher.ts` | `    if (mount.state !== 'ok') {\n      this.closeWatch(watched);\n` | `    if (mount.state !== 'ok') {\n` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: focus walks the relaxed and reconciles the live | `src/core/mounts/MountWatcher.ts` | `(tier === 'live' ? this.walk(watched) : this.reconcile(watched))` | `(tier === 'live' ? this.reconcile(watched) : this.walk(watched))` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: changed files not announced | `src/core/mounts/MountWatcher.ts` | `          if (old !== undefined && entry.type !== 'directory') files.push(joinMountPath(directory, name));\n` | (removed) | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: fixed hidden list counted | `src/core/mounts/MountWatcher.ts` | `if (showHidden \|\| !HIDDEN_NAMES.includes(entry.name)) count += 1;` | `count += 1;` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts watcher: listing cache not replaced by a batch | `src/core/mounts/MountWatcher.ts` | `      cache.set(watched.id, directory, listed.entries);\n` | (removed) | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts handlers: mount_write without a decision | `src/core/mounts/createMountHandlers.ts` | `if (access.check(caller.sessionId, 'mount.write', target) === 'allow') {` | `if (true) {` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: session write grant offered in a read-only mount | `src/core/mounts/mountAccess.ts` | `(deps.mounts.get(target.id)?.mode === 'read_write' ? ['once', 'session'] : ['once'])` | `['once', 'session']` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: write grant kept after the switch to read-only | `src/core/mounts/createMountHandlers.ts` | `        if (input.mode === 'read') revokeGrants(mount.id, 'mount.write', 'any');\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: grant that outlived the switch honoured | `src/core/mounts/createMountHandlers.ts` | `if (mount.mode === 'read_write') {` | `if (true) {` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: an allowed write changes the mode | `src/core/mounts/mountAccess.ts` | `        const written = await deps.mounts.writeForAgent(input.mountId, input.path, input.text, input.expectedSha256, caller);` | `        deps.mounts.setMode(input.mountId, 'read_write');\n        const written = await deps.mounts.writeForAgent(input.mountId, input.path, input.text, input.expectedSha256, caller);` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: read refusals turned into requests | `src/core/mounts/createMountHandlers.ts` | `if (!(error instanceof MountError) \|\| error.code !== 'access_needed') {` | `if (false) {` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: folder scope dropped from mount_write | `src/core/mounts/createMountHandlers.ts` | `      if (!tree.isWithin(mount.nodeId, caller.folderId)) throw new CommandError('out_of_scope', \`${mount.nodeId} is not in your folder ${caller.folderId}\`);\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: write limit of a session dropped | `src/core/mounts/createMountHandlers.ts` | `if (recent.length >= MOUNT_WRITES_PER_WINDOW) throw new CommandError(` | `if (false) throw new CommandError(` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: quiet deny dropped | `src/core/mounts/createMountHandlers.ts` | `if (verdict === 'quiet_deny') {` | `if (false) {` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: read grants kept after access switched off | `src/core/mounts/createMountHandlers.ts` | `        if (input.access === 'off') revokeGrants(mount.id, 'mount.read', 'allow');\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: write path refusal turned into a request | `src/core/mounts/createMountHandlers.ts` | `const current = await guarded(() => mounts.previewWrite(input.mountId, input.path, input.text));` | `const current = await mounts.previewWrite(input.mountId, input.path, input.text).catch(() => ({ sha256: input.expectedSha256 }));` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: stale hash accepted at the call | `src/core/mounts/createMountHandlers.ts` | `if (current.sha256 !== input.expectedSha256) {` | `if (false) {` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: allowed read not logged | `src/core/mounts/mountAccess.ts` | `        deps.log({ sessionId: request.sessionId, folderId: input.folderId, nodeId: request.target.nodeId, kind: input.tool, bytes: bytesOf(text.text), outcome: 'allowed' });\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: always does not set the access | `src/core/mounts/mountAccess.ts` | `    applyAlways: (target) => void deps.mounts.setAgentAccess(target.id, 'read'),\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: text with a NUL byte turned into a request | `src/core/mounts/createMountHandlers.ts` | `        if (input.text.includes('\u0000')) throw refusalError('binary', 'the text is not text');\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: text over the limit turned into a request | `src/core/mounts/createMountHandlers.ts` | `        if (Buffer.byteLength(input.text) > deps.settings().maxFileBytes) throw refusalError('too_large', 'the text is larger than the limit');\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: a new mount not put under the watcher | `src/core/mounts/createMountHandlers.ts` | `        deps.watch?.(mount.id);\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts dialogs: relative path shown in Finder | `src/core/mounts/desktopDialogs.ts` | `      if (isAbsolute(path)) finder.showItemInFolder(path);` | `      finder.showItemInFolder(path);` | `src/core/mounts/desktopDialogs.test.ts` |
| w-mounts dialogs: mount dialog takes directories only | `src/core/mounts/desktopDialogs.ts` | `properties: ['openFile', 'openDirectory']` | `properties: ['openDirectory']` | `src/core/mounts/desktopDialogs.test.ts` |
| w-mounts dialogs: no question before an overwrite | `src/core/mounts/desktopDialogs.ts` | `properties: ['createDirectory', 'showOverwriteConfirmation'],` | `properties: ['createDirectory'],` | `src/core/mounts/desktopDialogs.test.ts` |
| w-mounts module: requests of a removed mount not ended | `src/main/modules/mounts.ts` | `      if (event.type === 'mount.removed') deps.access.withdrawTarget(event.mountId);\n` | (removed) | `src/main/modules/mountsModule.test.ts` |
| w-mounts module: mount.write not registered | `src/main/modules/mounts.ts` | `    deps.access.register(accessHandlers.write),\n` | (removed) | `src/main/modules/mountsModule.test.ts` |
| w-mounts module: log origin of notes | `src/main/modules/mounts.ts` | `origin: 'app:mounts'` | `origin: 'app:notes'` | `src/main/modules/mountsModule.test.ts` |
| w-mounts module: focus does not walk | `src/main/modules/mounts.ts` | `desktop?.onFocus?.(() => watcher.refresh())` | `undefined` | `src/main/modules/mountsModule.test.ts` |
| w-mounts module: wake does not walk | `src/main/modules/mounts.ts` | `desktop?.onResume?.(() => watcher.refresh())` | `undefined` | `src/main/modules/mountsModule.test.ts` |
| w-mounts watcher: an entry without its size taken for a changed file | `src/core/mounts/MountWatcher.ts` | `(a.size === undefined \|\| b.size === undefined \|\| (a.size === b.size && a.mtimeMs === b.mtimeMs))` | `(a.size === b.size && a.mtimeMs === b.mtimeMs)` | `src/core/mounts/MountWatcher.test.ts` |
| w-mounts handlers: existence and hash checked at the call without read access | `src/core/mounts/createMountHandlers.ts` | `const mayRead = mount.agentAccess === 'read' \|\| access.check(caller.sessionId, 'mount.read', target) === 'allow';` | `const mayRead = true;` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: a read grant not taken for read access | `src/core/mounts/createMountHandlers.ts` | ` \|\| access.check(caller.sessionId, 'mount.read', target) === 'allow';` | `;` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: lexical refusal of a write without read access dropped | `src/core/mounts/createMountHandlers.ts` | `          if (lexical) throw refusalError(lexical, LEXICAL_MESSAGES[lexical] ?? 'the path is refused');\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: a call with another input joins the open request | `src/core/mounts/createMountHandlers.ts` | `    if (sameInput(held.input, input)) return;` | `    return;` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: open requests of the broker not followed | `src/core/mounts/createMountHandlers.ts` | `    if (record.state === 'pending') openRequests.set(key, record);` | `    if (false) openRequests.set(key, record);` | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: an open write request not checked | `src/core/mounts/createMountHandlers.ts` | `      refuseOtherOpen(caller, 'mount.write', mount, { ...stored }, 'mount_write');\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: an open read request not checked | `src/core/mounts/createMountHandlers.ts` | `    refuseOtherOpen(caller, 'mount.read', mount, input, tool);\n` | (removed) | `src/core/mounts/createMountHandlers.test.ts` |
| w-mounts handlers: a refused path breaks the card of a write | `src/core/mounts/mountAccess.ts` | `        if (error instanceof MountError && (error.code === 'refused' \|\| error.code === 'failed')) return undefined;\n` | (removed) | `src/core/mounts/createMountHandlers.disk.test.ts` |
| w-mounts module: listing limit not given to the guard | `src/main/modules/mounts.ts` | `const fs = new NodePathGuard({}, { detailedEntries: () => settings().maxEntriesPerDirectory });` | `const fs = new NodePathGuard();` | `src/main/modules/mountsModule.test.ts` |
| w-mounts layout: the default login refused only without a profile directory | `src/main/modules/refusedRootsLayout.ts` | `claude: [...claudeConfigPaths({ configured: undefined, home: sources.home }), ...sources.claudeConfigDirs],` | `claude: sources.claudeConfigDirs.length > 0 ? [...sources.claudeConfigDirs] : claudeConfigPaths({ configured: undefined, home: sources.home }),` | `src/main/modules/refusedRootsLayout.test.ts`, `src/main/modules/mountsModule.test.ts` |
| w-mounts layout: the other profiles left out | `src/main/modules/refusedRootsLayout.ts` | `    if (definition.id === ownId) continue;` | `    continue;` | `src/main/modules/refusedRootsLayout.test.ts` |
| w-mounts service: the walk after a slow walk decided with the hysteresis | `src/core/mounts/SqliteMountService.ts` | `this.setCount(row, count, settings, row.entryCount === undefined \|\| held);` | `this.setCount(row, count, settings, row.entryCount === undefined);` | `src/core/mounts/SqliteMountService.test.ts`, `src/core/mounts/MountWatcher.test.ts` |
| w-mounts guard: a failing lstat of the root or the target throws | `src/core/mounts/NodePathGuard.ts` | `  try {\n    return lstatSync(path);\n  } catch {\n    return undefined;\n  }\n` | `  return lstatSync(path, { throwIfNoEntry: false });\n` | `src/core/mounts/NodePathGuard.test.ts`, `src/core/mounts/SqliteMountService.test.ts` |
| w-mounts service: an agent write skips the checks of the preview (in memory) | `src/core/mounts/InMemoryMountService.ts` | `    await this.agentTarget(row, path);\n    return this.write(row, path, text, expectedSha256);` | `    return this.write(row, path, text, expectedSha256);` | `src/core/mounts/InMemoryMountService.test.ts` |
| w-mounts service: the parent of a new file taken for the file itself | `src/core/mounts/agentWriteTarget.ts` | `await fs.list(root, segments.slice(0, -1).join('/'))` | `await fs.list(root, segments.join('/'))` | `src/core/mounts/SqliteMountService.test.ts`, `src/core/mounts/InMemoryMountService.test.ts` |

## Open questions

- `main/modules/files.ts` builds the file service with `deps.fs ?? new InMemoryMountFs()` and `main/modules.ts` passes no `fs`, so worktree roots and the modification time of mounted files see no real directory. The guard has no state, so the wiring is `new NodePathGuard()` as the default in `files.ts` (w-files or i-editor) or a `fs` in the deps in `main/modules.ts` (i-notes). Without it a worktree root answers `root_missing` in the real app.
- `main/modules/m6Modules.test.ts` registers a fake handler for `note.read` on the broker; the notes module of w-notes registers the real one and the test fails with "access action note.read has a handler already". The fix is in that test (w-access's file) or in the module graph test, not in mounts.
- The pane of w-editor receives `{ cancelled: true }` from `mount_create` when the user cancels; `createLeaf.ts` then shows "the new leaf is not in the tree". A cancel is no error, so the call site may want to check `cancelled` first.
- The request id of an allowed read cannot go into the observation log (no field in `ObservationLogEntry`); a field would be a change to `core/browser/types.ts`.
- `mount_read` of a file that is open in the user's editor with unsaved text reads the file on disk, as the record says; the card of a write shows the file on disk too.

## Fix round

Start: 2026-12-03T03:24:40Z
End: 2026-12-03T04:12:16Z

The findings of the independent review of this step, each with what changed. Decisions taken by the coordinator before the round are followed as given.

### What changed per finding

- **Parent swap in `readText` and `list` (major).** Narrowed, not closed: Node has no `openat` and cannot ask a descriptor for its path (and on macOS `readdir` of `/dev/fd/N` answers `ENOTDIR` for a directory descriptor, so a listing cannot be read through its descriptor either). The coordinator records the residual race next to C7 and asks the user. The checked read (`checkedRead`, which `readText` and the write's hash check share) now takes an `lstat` of the resolved path before the open and requires the descriptor's device and inode to equal it; after the second resolve it compares the `lstat` with the descriptor and resolves the path once more; after the read it runs the same comparison again. `list` takes the identity of the directory before the `readdir`, right after it and after the second resolve, and resolves the path once more at the end. Every `lstat`, `readdir` and `realpath` of these steps answers `changed` for a path that is gone; nothing throws. A test-only constructor option, `GuardHooks.between(step, real)`, runs a function at named steps (`GuardStep`); the race tests use it to swap a parent for a link and back between a pair of calls. Each comparison has a case where only it refuses, and a case documents that a swap landing between every pair of calls still reads the outside file and lists the outside names. The scratch loop (a sibling process that swaps a directory `d` of the mount, the parent of the read file `d/f.txt` and the listed directory itself, for a link to an outside directory and back as fast as it can, against a loop of `readText` with `agent: true` and `list` of that directory, 20 s per run, macOS, APFS, the host loaded by the other fixers):

  | Run | Guard | Reads | Reads with the outside text | Listings | Listings with an outside name | Calls that threw |
  |---|---|---|---|---|---|---|
  | 1 | before | 41338 | 1 | 41338 | 1 | 182 |
  | 2 | before | 30292 | 0 | 30292 | 2 | 161 |
  | 3 | before | 36082 | 2 | 36082 | 3 | 174 |
  | 1 | after | 26940 | 0 | 26940 | 1 | 0 |
  | 2 | after | 28190 | 0 | 28190 | 0 | 0 |
  | 3 | after | 28142 | 0 | 28142 | 1 | 0 |

  The listings that still leak are of the reviewer's case where the listed directory itself is swapped: the swap has to stand for the `readdir` only and be undone before the `lstat` right after it. No read leaked after the change; that is a measurement, not a proof.
- **A second call joins the open request (major).** The handlers follow the broker's request records (`access.subscribe`) and keep the open request of each session, action and mount. A `mount_read`, `mount_list_dir` or `mount_write` whose stored input differs from that of the open request is refused with `refused`, the request id in the details, and the message "access request <id> for <path> in this mount is open; wait for its result with access_request_result"; a call with the same input still joins. `createMountHandlers` returns `dispose` with the handlers, which ends the following; the module calls it. No contract file changed.
- **The default login's Claude configuration (major).** `buildRefusedRootsLayout` takes `claudeConfigDirs` and always adds `~/.claude` and `~/.claude.json`; `layoutOf` adds the running profile's directory and, through `otherProfilesClaudeDirs`, the directory of every other profile under the app root, read from its settings file with `readOwnRegularFile` (a missing, foreign or broken file names none). Tests: the layout test with profile directories, a unit test of `otherProfilesClaudeDirs`, and a module test with a profile that has its own directory, `HOME` pointed at a temporary home, refusing `~/.claude`, `~/.claude.json` and the profile's directory.
- **A path refusal turned into a request by `previewWrite` (major).** `SqliteMountService.agentTarget`, used by `previewWrite` and by `writeForAgent`, reads the file as an agent (`agent: true`); for a path where nothing is it runs the guard's new-file rule: the listing of the parent (which resolves it inside the mount and requires a directory) must not hold a link at the name. A new file below a link that leads outside answers `leaves_mount`, onto a dangling or looping link `missing`, in a missing directory `missing`, with no card while the agent may read the mount. This is a composition of `list` and `readText` in `core/mounts/agentWriteTarget.ts` (moved there in the second fix round, so that `InMemoryMountService` uses the same code); `MountFs` is unchanged.
- **The existence oracle of `mount_write` (major).** While the mount's agent access is `off` and the session holds no `mount.read` grant, `mount_write` runs only the lexical checks and the text checks (NUL byte, size) before the request. A file that exists at a `null` path, a stale or guessed hash, a second hard link and the other refusals of the guard reach the card, and `perform` ends the request `denied` with `conflict` or `failed`. The card of a refused path shows the path without a diff (`detail` no longer throws for it). With access `read` or a read grant everything is checked at the call, as before. Tests: with access off, a `null` hash on an existing file, a wrong and a right guessed hash and a missing file give the same answer, a card each; a session read grant brings the hash check back to the call.
- **`lstat` that threw `ENOENT` and the time of `original` (minor).** Every `lstat` of the guard goes through `lstatOf`, which answers `undefined` for a path that is gone, so a removal between calls answers `changed`. `writeTarget` takes `original` from the `fstat` of the descriptor that was hashed. Tests: a file removed at each step answers `changed`; a save by another program after the last comparison of the hash read is a `conflict` and their text stays.
- **The slow walk rule of section 9 (minor).** Built in `SqliteMountService.rescan`, which times the walk with its `now`: a walk longer than a tenth of the `live` walk interval holds the mount `relaxed` until the next walk, batches between walks do not move it back, and the next walk decides its tier without the hysteresis. Test with an injected clock and a guard whose listing advances it.
- **`lstat` of every name in a listing (minor).** `NodePathGuard` takes `GuardListing.detailedEntries`; the module passes `maxEntriesPerDirectory`. With it, `list` reads the directory with its file types (`readdir` with `withFileTypes`), sorts the names as the service shows them (directories first, then by name), skips names hidden by their spelling while hidden files are off, and runs `lstat` and the link check only until that many visible entries have them; the rest carry their type only. The watcher compares size, time and link target only where both listings have them, so an entry that crosses the limit is no change. Timing of repeated listings of a large directory of empty files on the host (machine loaded by the mutation run):

  | Guard | Entries | ms per listing |
  |---|---|---|
  | every entry | 50000 | 1292, 1364, 1407 |
  | `detailedEntries` 5000 | 50000 | 384, 241, 268 |

- **Missing tests for the hard link and the walk (minor).** Service cases: `previewWrite` and `writeForAgent` of a file with a second hard link answer `hard_link` (`writeForAgent` did not refuse it before the round); a link to a directory inside the mount counts as one entry and is not walked.
- **Count in prose (minor).** Rewritten in the work notes and the verification table of the first round.

The review's suggestion of a concurrent-attacker test outside the default suite was the scratch loop above; the second fix round made it the manual script `app/scripts/pathGuardRace.mjs`.

### Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Parent swap of a read and a listing | section 4.9 closes the swap for reads and accepts the write race | narrowed: identity compared before the open, after the second resolve and after the read, a resolve after each comparison; a swap between every pair of calls still passes | Node has no `openat` and no way to ask the path of a descriptor |
| Agent write without read access | every refusal before the request (section 4.6) | only the lexical and the text refusals before the card while access is `off` and the session holds no read grant; the rest ends the request `denied` (`conflict` or `failed`); the card of a refused path has no diff | the existence rule of 0046 and section 12 |
| A second call while the session's request is open | the broker joins it | refused, with the open request's id, when its input differs; the same input joins | a joined call got the first call's answer |
| Listing of a large directory | `readdir` and `lstat` per entry | `lstat` only for the entries the listing shows, up to `maxEntriesPerDirectory`; the rest carry the type from `readdir` | the cost of a large directory per listing and per batch |
| A new file next to a link whose name differs in case only | not stated | refused as `missing` on every volume | on a volume that ignores case the link stands at that name |
| The slow walk rule | in the watcher (section 9) | in `SqliteMountService.rescan`, which owns the tier | the watcher follows the service's tier |

### Files outside the row that were touched

- `main/modules/refusedRootsLayout.test.ts`: the test of `refusedRootsLayout.ts`, whose builder is w-mounts (amendment of section 5) but which the Owns column does not name. One case asserted the old rule (the default login not refused for a profile with its own directory) and was rewritten; a case for `otherProfilesClaudeDirs` was added.

### Verification of the fix round

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass, no error in the tree |
| `vitest run` of every test file of `core/mounts` and `main/modules/refusedRootsLayout.test.ts` (host, macOS, temporary directories only) | 14 files, 285 tests pass |
| `docker-suite.sh` on `core/mounts`, `core/files`, `mountsModule`, `refusedRootsLayout`, `hostToolsGuard`, `notesModuleGraph` | 25 files, 496 tests pass |
| `docker-suite.sh`, whole suite | 416 files pass, 7 fail (12 tests): the known `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`; none of mine |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| mutation entries (`docker-mutate.sh`, a few at a time) | 101 entries; the full run killed all but `guard: O_NOFOLLOW dropped from the checked open`, which the new identity check before the open covered; a case with a link to a FIFO, where only the open can refuse, was added and the entry is killed |
| coverage of `core/mounts` (host, explicit files) | `NodePathGuard` 95.1 / 90.7 / 94.1 / 97.4, `SqliteMountService` 96.1 / 89.8 / 100 / 98.0, `MountWatcher` 94.2 / 90.3 / 98.1 / 95.1, `createMountHandlers` 97.5 / 89.6 / 100 / 98.7, `mountAccess` 89.1 / 72.5 / 94.7 / 92.6, `ListingCache` 88.2 / 84.6 / 100 / 100 (statements, branches, functions, lines) |
| `docs/parity.md` | unchanged |

The guard's `resolve` also answers a refusal, not a thrown error, when its `lstatSync` fails for another reason than a missing path (a link loop that appeared since the resolve); that change came after the mutation run and the guard tests and the suite runs above include it. The scratch loop, the timing script and the logs of the suite runs are under `/tmp/agide-notes-workers-fix/w-mounts-fix/`.

### Open questions

- The residual parent-swap race of reads and listings (C7 and section 7): closing it needs a native helper (`fcntl(F_GETPATH)` on macOS, `/proc/self/fd` on Linux) or `openat`; the coordinator records it and asks the user.
- `InMemoryMountService.previewWrite` and `writeForAgent` lacked the rule `SqliteMountService` keeps: the hard link refusal of an agent write and the new-file rule. Closed in the second fix round: both services use `agentWriteTarget`, and `describeMountServiceContract` holds the cases.
- A session write grant in a mount whose agent access is `off` lets the session's writes through without a card, so their answers tell whether a file exists. The user allowed writes for the session; whether a write grant should require read access too is a question for the record.
- Calls for different paths of one mount are refused while a request is open; a key per path in the access target (`core/access/types.ts` and the broker's join) would give each its own card.
- The open questions of the first round stand.

## Fix round 2

Start: 2026-12-03T04:58:19Z
End: 2026-12-03T05:31:54Z

The remaining findings of the narrow review of the first fix round and the decisions the coordinator took for them.

### What changed per finding

- **The walk after a slow walk and the hysteresis (minor).** `SqliteMountService.test.ts` has a case with `liveMaxEntries` 10 and nine entries, between ninety and one hundred percent of the limit: after a slow walk holds the mount `relaxed`, a quick walk gives `live`. The hysteresis alone would keep it `relaxed`. The mutation that sets the tier of that walk with the hysteresis is killed (entry added).
- **A failing `lstat` in `resolve` (minor).** `NodePathGuard.test.ts` has a case in which the `lstat` of the root fails with `EACCES` (the parent has mode 0), `ELOOP` (the parent became a link to itself) and `ENOTDIR` (the parent became a file): `resolve` of a file and of the root, and `readText`, answer `missing` and throw nothing. The mode is restored in a `finally`, and the fixture removes the directory afterwards. The review's mutation M4 (`lstatSync` with `throwIfNoEntry: false` in place of the quiet function) is killed (entry added). The `EACCES` case is skipped for a user with the uid 0.
- **The note contradicted itself (minor).** The work item of `refusedRootsLayout.ts`, the work item of the handlers (`mount_write` before the request) and the difference row about the lexical check before an agent's write now say what the code does; each carries "(changed in the fix round)". The statements of the first fix round that were no longer true are corrected: the new-file rule lives in `core/mounts/agentWriteTarget.ts`, the `InMemoryMountService` question is closed, and the concurrent-attacker loop is a script.
- **The new-file rule in both services (decision 3).** The rule of `SqliteMountService.agentTarget` moved to `core/mounts/agentWriteTarget.ts` (`agentWriteTarget(fs, root, path, maxFileBytes)`), and `SqliteMountService` and `InMemoryMountService` call it from `previewWrite` and `writeForAgent`. `InMemoryMountService.writeForAgent` did not refuse a file with a second hard link, and its preview and write accepted a new file below a link that leads outside, onto a dangling link and in a missing directory; both refuse now. `describeMountServiceContract` has a block "the file an agent's write meets" with the cases (new file below a link outside: `leaves_mount`; onto a dangling or looping link and in a missing directory: `missing`; below an existing file: `not_regular`; the root: `not_regular`; an existing file with a second hard link: `hard_link`; nothing created outside or behind the link), run against both services. The in-memory test failed before the change and the SQLite service passed it, which is the point of the contract. Parts of the first version of the rule were dropped because no test could tell them from the guard: a second lexical check (the guard answers `escapes`, `absolute` and `hidden` before it answers `missing`), a branch for a path that does not parse (the same) and the comparison of the exact name of a link (the case-folded comparison covers it, and a name that is not a link never reaches that point).
- **The concurrent-attacker script (decision 4).** `app/scripts/pathGuardRace.mjs [seconds]` makes a throwaway directory below the system temporary directory, starts a sibling process that swaps the directory `d` of the mount for a link to an outside directory and back, reads `d/f.txt` as an agent and lists `d` for the given time, prints a table of calls, answers, leaks, `changed` answers, other refusals and thrown errors, and removes the directory. It loads the guard through the Vite server that the project has already (`ssrLoadModule`), sends a signal to no process but its own child when the child outlives the run by five seconds, and exits with 1 when a call threw. It is no part of a default command. Runs of 20 s on the host (macOS, APFS, machine loaded by the container suite):

  | Run | Calls | Reads answered | Read leaks | Listings answered | Listing leaks | Threw |
  |---|---|---|---|---|---|---|
  | 1 | 29718 | 72 | 0 | 82 | 1 | 0 |
  | 2 | 28695 | 32 | 0 | 49 | 0 | 0 |
  | 3 | 30482 | 34 | 0 | 44 | 0 | 0 |

  A run of the guard before the first fix round is in the table of that round; the script measures the current guard only.

**Coordinator's pass after the review of round 2.** The contract case 'docs/new.txt/below' is a missing-directory case, so a case for a new file below an existing file was added to the contract block and to the SQLite test (`docs/a.md/below` answers `not_regular` in both services); the clause that compared the exact name of a link in `agentWriteTarget.ts` was removed (the case-folded comparison covers it, and nothing else reaches that point); `pathGuardRace.mjs` starts a five-second watchdog for its child. Mutation entry for i-notes (killed): name `w-mounts agentWriteTarget: the refusal of the parent listing not taken`, file `core/mounts/agentWriteTarget.ts`, from `if (!listed.ok) return { ok: false, reason: listed.reason };`, to `if (!listed.ok) return { ok: false, reason: 'missing' };`, tests `core/mounts/mountServiceContract.ts` (through the two service tests) and `core/mounts/SqliteMountService.test.ts`.

### Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Where the new-file rule of an agent's write lives | the service | `core/mounts/agentWriteTarget.ts`, called by both services | the two services answer alike; the contract holds both to it |

### Files outside the row that were touched

- `core/mounts/mountServiceContract.ts` (contract file of c-notes) and `core/mounts/InMemoryMountService.ts`: the coordinator allowed both for the contract cases of decision 3. The contract file gained a `describe` block and no existing case changed.
- `app/scripts/pathGuardRace.mjs`: new, named by decision 4 (0044 section 12 refers to it already).

### Verification of the fix round 2

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest run` of every test file of `core/mounts` and `main/modules/refusedRootsLayout.test.ts` (host, macOS, temporary directories only) | 14 files, 291 tests pass |
| `docker-suite.sh` on `core/mounts`, `core/files`, `mountsModule`, `refusedRootsLayout`, `hostToolsGuard` | 24 files, 496 tests pass |
| `docker-suite.sh`, whole suite | 413 files pass, 10 fail with 18 tests: the seven known files (12 tests), `core/editor/symbols` (a timing test, 3494 ms against 3000, machine loaded by the sibling runs), and `core/notes/markdown` and `core/notes/mdastFacts` (timing ratios of w-notes tests, 5 tests, under the same load); none is a file of mine. A first whole-suite run was cut off by my own time limit and is not counted |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| mutation entries (`docker-mutate.sh`, three at a time) | every entry that sits on moved or changed code and every new entry: killed. A first version of the entries on the lexical check and the unparsable path inside `agentWriteTarget` survived; the code they mutate was removed as redundant, and the entries with it |
| `node scripts/pathGuardRace.mjs 20` (host), three runs | see the table above |
| `docs/parity.md`, `scripts/mutation-checks.mjs`, `vitest.config.ts` | unchanged |

The new and changed mutation entries are in the table under "Mutation entries for i-notes": the hysteresis of the walk after a slow walk, the failing `lstat`, the missing hard-link and new-file refusals of the in-memory service, and the entries that moved from `SqliteMountService.ts` to `agentWriteTarget.ts` (a hard link allowed to an agent write, a refused parent taken for a new file, a link standing at the name, a link of another case, the parent of a new file taken for the file itself).

### Open questions

- The residual parent-swap race (C7, 0044 section 12): reads are narrowed, and no read leaked in the measured runs of either round; a listing can still show the names of an outside directory in some runs, because a directory cannot be read through its descriptor on macOS, so its identity is compared before and after the `readdir` and not during it. Closing it needs a native helper (`fcntl(F_GETPATH)` on macOS, `/proc/self/fd` on Linux) or `openat`. For the user: accept the narrowed race for reads and listings as for writes, or build the helper.
- An agent write grant while the mount's agent access is `off` shows whether a file exists, by design of the grant: the user allowed the writes of the session, and a write with `null` where a file exists answers `conflict`. For the user: keep it, or make a write grant require read access too.
- `app/README.md` (not in the row) lists the manual scripts; a line for `scripts/pathGuardRace.mjs` belongs there (i-notes).
- The barrel `core/mounts/index.ts` (i-notes) can export `agentWriteTarget` if another module needs it.
- The questions of the first fix round about a per-path access key and the open ones of the first round stand.

## Cleanup

Everything I created is under `/tmp/agide-notes-workers/w-mounts/` (the mutation driver, its log, the coverage report, a probe script); the removal was denied to the agent, so the coordinator removes it. The temporary directories of the tests are removed by the tests. The logs of `docker-suite.sh` stay in the jobs directory next to the script, which is not mine.

Fix round: the mutation driver and its entries, the scratch race loop and its results, the timing script and the coverage report are under `/tmp/agide-notes-workers-fix/w-mounts-fix/`; its removal was denied to the agent, so the coordinator removes it. The scratch scripts made their temporary directories under the system temporary directory and removed them.

Fix round 2: the entries file, the driver and the logs were under `/tmp/agide-notes-workers-fix2/w-mounts-fix2/`; I removed the directory and checked that the path is gone. The directories of the race script are removed by the script.
