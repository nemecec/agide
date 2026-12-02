# Blob reader, symbol rule and thread seams (w-threads)

Start: 2026-12-02T20:11:48Z
End: 2026-12-02T20:36:49Z

## Work

The step w-threads of record 0047, section 6: the blob reader over the guarded Git, the handler of `review_file_text`, `enclosingSymbol`, the seams `blobs` and `symbolOf` of the review module, and the restart test of threads. The thread rules, the SQLite storage of threads, migration 3 and the legacy snapshot fill are contract files and are unchanged.

- `core/review/capture/blobReader.ts`: `GitBlobReader` takes a function from a swarm to its repository path. It resolves the common git directory as the capture does, opens `GuardedGit` (hooks, fsmonitor, pager, filters, external diff and attributes of the repository are switched off), asks `git cat-file -s` for the size and reads the content with `git cat-file blob` only when the size is within the caller's limit. A name that is not 40 or 64 lowercase hexadecimal digits answers `missing` without running git, so no option or revision reaches the command line. Exit code 128 of `cat-file` (no such object, or not a blob) is `missing`; any other failure of git reaches the caller. A zero byte anywhere in the blob is `binary`. The text is the stored bytes decoded as UTF-8.
- `core/editor/symbols.ts`: `enclosingSymbol(text, line, language)` for TypeScript and JavaScript, Kotlin, Rust, Java, Python, shell, Markdown and YAML. One pass over the file masks comments, string contents, template literals, raw strings, docstrings and heredocs (the quotes stay), so a declaration that only appears there is never taken. The scan runs upward from the selected line, at most `EDITOR_LIMITS.symbolScanLines` lines, and takes the nearest declaring line at a lower indentation than the selected line; a line that is no declaration lowers the limit to its own indentation, except a line that closes a bracket or only opens a block. Heads whose parameter list or body brace is on a later line are read joined. Markdown takes the nearest heading (ATX and underlined, outside fenced code and front matter), YAML the chain of parent keys joined with dots (list items, block scalars and comments handled). Languages without a rule give no hit, so the caller falls back to git's hunk section.
- `main/modules/review.ts`: the manager gets `blobs: new GitBlobReader(...)` over the swarm's repository path and `symbolOf: enclosingSymbol`; the handler `review_file_text` calls `manager.fileText`.
- Tests: `symbols.test.ts` (a fixture per language), `blobReader.test.ts` (real repositories, run through the container), `main/modules/reviewThreads.test.ts` (the `not_built` row replaced by the handler through the module graph with a real repository, a worktree agent and the real capture: both sides, `missing`, `binary`, `too_large`, a thread outside the diff with its symbol), `PersistentReviewManager.threads.test.ts` (a thread created, sent back, answered by the agent and resolved, then the manager started again on the same database).
- `core/review/manager/persistentRig.ts` gained the optional `blobs` and `symbolOf` of the rig; nothing else of it changed.

## Differences from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| Type of the `language` parameter | `EditorLanguage` | `string` | `SymbolFinder` of the contract takes a string, and a function with a narrower parameter does not fit it; every `EditorLanguage` is accepted |
| Selected line that declares a scope | nearest declaration at a lower indentation, "or at column 1" | the selected line names itself when it is a declaration; for other lines the declaration must be at a lower indentation | a comment on the head of a function is about that function; a column-1 test alone would name the previous function for a top-level statement |
| Java method heads | "method heads with modifiers" | a head with modifiers or a return type; a constructor with no modifier is not taken | without both, `name(...) {` cannot be told from a call with a block |
| Invalid UTF-8 | "binary" | text with replacement characters | the lines then match the diff; only a zero byte makes a blob binary |
| Blob reader dependency | not named | `repoPathOf(swarmId)`; the common directory is resolved and cached inside the reader | the module has the repository path in the swarm facts and no capture state at that point |
| `review_file_text` for a session | `out_of_scope` | the registry answers `not_found` for an MCP caller (the command is no tool); the manager still refuses a session caller with `out_of_scope` | the command is `mcp: false` |
| YAML hit | a chain of parent keys | `name` is the chain joined with dots, `line` is the line of the innermost parent | `SymbolHit` has one name |

## Files outside the row that were touched

None. `core/review/capture/blobReader.test.ts` is the test of a file of the row and is new; `core/review/manager/persistentRig.ts` is under `core/review/manager/**` and is not a contract file.

## Verification

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass, run again after the last edit |
| `vitest` on `src/core/editor`, `src/core/files` and `src/core/review/threads` (host) | pass |
| the new test files and the review module test, through `docker-suite.sh` (`symbols`, `blobReader`, `PersistentReviewManager.threads`, `main/modules/reviewThreads`) | pass; the first run of `reviewThreads.test.ts` failed once on the code a session gets (`not_found`, not `out_of_scope`), and the test was corrected |
| the whole suite (`docker-suite.sh`) | seven files and twelve tests fail, the known ones: `agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`; no file of w-threads, w-files or w-monaco fails |
| coverage of the new files (`docker-suite.sh --coverage` on their tests; thresholds are judged by CI) | `symbols.ts` 96.2 % statements, 91.7 % branches, 100 % functions; `blobReader.ts` 97.1 % statements, 90.9 % branches, 100 % functions |
| the mutation entries below, through `docker-mutate.sh` | all killed |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| `pnpm build`, `pnpm parity` | not run (not in the row); `docs/parity.md` is unchanged by this step |

A first mutation run had survivors. Each was a weak test and is fixed, not a changed entry:

- A raw Rust string with no quote inside closes at the same place as an ordinary string; the fixture now holds a lone quote.
- A failing git in the test of the error path failed in the resolution of the repository, before the code under test; the exec double now fails only the `cat-file` calls, with an exit code and without one.
- The restart test compared the threads read back through the store with the threads read through the same store before the restart, so a store that wrote the wrong time would pass; it now compares the times with the records the manager returned.

The e2e run stays with the coordinator; no spec was written, since the row names none.

## Mutation entries for i-editor

Prefix `w-threads `. Paths are relative to `app/`. The `tests` of the symbol entries are run on the host too; the blob reader, module and restart entries need the container. Every entry is killed.

```js
{ name: "w-threads symbols: the scan reaches further than the limit", file: "src/core/editor/symbols.ts", from: "const first = Math.max(0, index - EDITOR_LIMITS.symbolScanLines);", to: "const first = 0;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a line of the same indentation encloses", file: "src/core/editor/symbols.ts", from: "if (width >= limit) continue;", to: "if (width > limit) continue;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a line that is no declaration leaves the limit", file: "src/core/editor/symbols.ts", from: "if (!KEEPS_LIMIT.test(text)) limit = width;", to: "void KEEPS_LIMIT;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a line that closes a bracket moves the limit", file: "src/core/editor/symbols.ts", from: "/^\\s*(?:[})\\]>]|\\{\\s*$)/u", to: "/^\\s*(?:[}\\]>]|\\{\\s*$)/u", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a selected declaration names itself", file: "src/core/editor/symbols.ts", from: "if (self !== undefined) return hit(self, index);", to: "void self;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: line comments are code", file: "src/core/editor/symbols.ts", from: "} else if (rest.startsWith('//')) {", to: "} else if (false) {", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: block comments are code", file: "src/core/editor/symbols.ts", from: "} else if (rest.startsWith('/*')) {", to: "} else if (false) {", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: nested block comments end at the first close", file: "src/core/editor/symbols.ts", from: "NESTED_BLOCKS.has(family) && src.startsWith('/*', p)", to: "false && src.startsWith('/*', p)", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a template literal is code", file: "src/core/editor/symbols.ts", from: "else if (char === '`') opened = { t: 'str', close: '`', escapes: true, multi: true, interp: true };", to: "else if (char === '`') opened = undefined;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a template does not nest an expression", file: "src/core/editor/symbols.ts", from: "close: '`', escapes: true, multi: true, interp: true }", to: "close: '`', escapes: true, multi: true, interp: false }", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a regular expression literal is code", file: "src/core/editor/symbols.ts", from: "const end = REGEX_BEFORE.test(tail) ? regexEnd(src, p, (dead ??= new Uint8Array(src.length * 2 + 2))) : -1;", to: "const end = -1;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a Kotlin raw string is code", file: "src/core/editor/symbols.ts", from: "if (rest.startsWith('\"\"\"')) {\n            opened = { t: 'str', close: '\"\"\"', escapes: false, multi: true, interp: true };", to: "if (false) {\n            opened = { t: 'str', close: '\"\"\"', escapes: false, multi: true, interp: true };", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a Rust raw string is code", file: "src/core/editor/symbols.ts", from: "const raw = p > 0 && /\\w/u.test(src[p - 1]!) ? null : RUST_RAW.exec(rest);", to: "const raw = null;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a Python docstring is code", file: "src/core/editor/symbols.ts", from: "if (rest.startsWith(\"'''\") || rest.startsWith('\"\"\"')) {", to: "if (false) {", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a heredoc body is code", file: "src/core/editor/symbols.ts", from: "if (found !== null) pending = { end: found[3]!, dash: found[1] === '-' };", to: "void found;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a shell comment is code", file: "src/core/editor/symbols.ts", from: "if (char === '#' && (family === 'python' || p === 0 || /[\\s;|&(]/u.test(src[p - 1]!))) {", to: "if (char === '#' && false) {", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a brace on the next line is not part of the head", file: "src/core/editor/symbols.ts", from: "if (!head.endsWith('{') && (masked[next] ?? '').trim().startsWith('{')) head += ' {';", to: "void next;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: the lines below the selected line are not read", file: "src/core/editor/symbols.ts", from: "const LOOK_AHEAD = 30;", to: "const LOOK_AHEAD = 0;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a blank line in Python takes the wider indentation", file: "src/core/editor/symbols.ts", from: "return family === 'python' ? Math.min(...widths) : Math.max(...widths);", to: "return Math.max(...widths);", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: an anonymous class is a method head", file: "src/core/editor/symbols.ts", from: "const JAVA_NOT_A_TYPE = new Set(['new', ", to: "const JAVA_NOT_A_TYPE = new Set([", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: an impl name keeps its where clause", file: "src/core/editor/symbols.ts", from: "rest.split(/\\bwhere\\b|\\{/u)[0]", to: "rest.split(/\\{/u)[0]", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a fenced line of Markdown is a heading", file: "src/core/editor/symbols.ts", from: "      fence = opening[1];", to: "      fence = undefined;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: an underlined heading is no heading", file: "src/core/editor/symbols.ts", from: "SETEXT_UNDERLINE.test(lines[at + 1] ?? '')", to: "false", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: front matter is read as Markdown", file: "src/core/editor/symbols.ts", from: "if (end > 0) start = end + 1;", to: "void end;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a block scalar of YAML holds keys", file: "src/core/editor/symbols.ts", from: "if (YAML_BLOCK.test(body)) scalarParent = key === undefined ? indent : content;", to: "void YAML_BLOCK;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a name goes over the limit of the schema", file: "src/core/editor/symbols.ts", from: "const cut = text.trim().slice(0, 300);", to: "const cut = text.trim().slice(0, 3000);", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: an empty name is a hit", file: "src/core/editor/symbols.ts", from: "return found === undefined || found.name === '' ? undefined : found;", to: "return found;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: JavaScript has no rule", file: "src/core/editor/symbols.ts", from: "  javascript: 'ts',\n", to: "", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads blob reader: a name that is no object id reaches git", file: "src/core/review/capture/blobReader.ts", from: "if (!OBJECT_ID.test(blobId)) return { ok: false, reason: 'missing' };", to: "", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: only names of 40 digits are object ids", file: "src/core/review/capture/blobReader.ts", from: "/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u", to: "/^[0-9a-f]{40}$/u", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: a blob of exactly the limit is too large", file: "src/core/review/capture/blobReader.ts", from: "if (size > maxBytes)", to: "if (size >= maxBytes)", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: a blob over the limit is read", file: "src/core/review/capture/blobReader.ts", from: "if (size > maxBytes) return { ok: false, reason: 'too_large' };", to: "", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: only the start of a blob is searched for a zero byte", file: "src/core/review/capture/blobReader.ts", from: "content.includes(0)", to: "content.subarray(0, 8000).includes(0)", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: every git failure is a missing object", file: "src/core/review/capture/blobReader.ts", from: "error.exitCode === NO_SUCH_OBJECT", to: "true", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: the repository path is the git directory", file: "src/core/review/capture/blobReader.ts", from: "GuardedGit.open(await this.commonDirOf(repoPath),", to: "GuardedGit.open(repoPath,", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads blob reader: a swarm without a repository is read", file: "src/core/review/capture/blobReader.ts", from: "if (repoPath === undefined) return { ok: false, reason: 'missing' };", to: "", tests: ["src/core/review/capture/blobReader.test.ts"] },
{ name: "w-threads review module: review_file_text has no handler", file: "src/main/modules/review.ts", from: "    review_file_text: (input, caller) => manager.fileText(input, callerOf(caller)),\n", to: "", tests: ["src/main/modules/reviewThreads.test.ts"] },
{ name: "w-threads review module: the manager reads no blobs", file: "src/main/modules/review.ts", from: "    blobs: new GitBlobReader({ repoPathOf: (swarmId) => facts.swarm(swarmId)?.repository?.path }),\n", to: "", tests: ["src/main/modules/reviewThreads.test.ts"] },
{ name: "w-threads review module: the blob reader finds no repository", file: "src/main/modules/review.ts", from: "repoPathOf: (swarmId) => facts.swarm(swarmId)?.repository?.path", to: "repoPathOf: () => undefined", tests: ["src/main/modules/reviewThreads.test.ts"] },
{ name: "w-threads review module: the manager has no symbol rule", file: "src/main/modules/review.ts", from: "    symbolOf: enclosingSymbol,\n", to: "", tests: ["src/main/modules/reviewThreads.test.ts"] },
{ name: "w-threads threads restart: a thread comes back with its update time as creation time", file: "src/core/review/store/SqliteChangesetStore.ts", from: "          thread.createdAt,\n          thread.updatedAt,\n          thread.resolvedAt,", to: "          thread.updatedAt,\n          thread.createdAt,\n          thread.resolvedAt,", tests: ["src/core/review/manager/PersistentReviewManager.threads.test.ts"] },
{ name: "w-threads threads restart: a message comes back with the time of its thread", file: "src/core/review/store/SqliteChangesetStore.ts", from: "          message.sentIn,\n          message.createdAt,", to: "          message.sentIn,\n          thread.createdAt,", tests: ["src/core/review/manager/PersistentReviewManager.threads.test.ts"] },
{ name: "w-threads threads restart: a message comes back without its reply state", file: "src/core/review/store/SqliteChangesetStore.ts", from: "          message.body,\n          message.replyState,", to: "          message.body,\n          message.author === 'agent' ? 'done' : null,", tests: ["src/core/review/manager/PersistentReviewManager.threads.test.ts"] },
{ name: "w-threads symbols: the regular expression test reads the whole line before the slash", file: "src/core/editor/symbols.ts", from: "REGEX_BEFORE.test(tail)", to: "REGEX_BEFORE.test(res)", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a failed regular expression scan is not remembered", file: "src/core/editor/symbols.ts", from: "markDead(src, from, dead);", to: "void markDead;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a text over the highlight size is read", file: "src/core/editor/symbols.ts", from: " || text.length > EDITOR_LIMITS.highlightMaxBytes", to: "", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: an arithmetic expression does not open", file: "src/core/editor/symbols.ts", from: "arithmetic += 1;", to: "void arithmetic;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: an arithmetic expression does not close", file: "src/core/editor/symbols.ts", from: "arithmetic -= 1;", to: "void arithmetic;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a shift inside arithmetic starts a heredoc", file: "src/core/editor/symbols.ts", from: "arithmetic === 0 && rest.startsWith('<<')", to: "rest.startsWith('<<')", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a semicolon inside a return type literal ends the head", file: "src/core/editor/symbols.ts", from: "if (char === ';' && depth === 0) return false;", to: "if (char === ';') return false;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads symbols: a closing brace of a return type literal does not close it", file: "src/core/editor/symbols.ts", from: "else if (char === '}') depth = Math.max(0, depth - 1);", to: "else if (char === '}') void depth;", tests: ["src/core/editor/symbols.test.ts"] },
{ name: "w-threads threads restart: a thread comes back as current whatever its anchor state", file: "src/core/review/store/SqliteChangesetStore.ts", from: "thread.anchorState,", to: "'current',", tests: ["src/core/review/manager/PersistentReviewManager.threads.test.ts"] },
  { name: "w-threads symbols: a declaration head of any length is read", file: "src/core/editor/symbols.ts", from: "  if (head.length > HEAD_CHARS) return '';\n", to: "", tests: ["src/core/editor/symbols.test.ts"] },
```

## Coverage lines and excludes

None needed.

## What took long

- The mask pass of the symbol rule: a template literal that nests an expression, a regular expression literal that holds a backtick, Rust raw strings and lifetimes, heredocs, and an interpolation inside a string each needed a case before the declaration scan read the right lines.
- Deciding what the indentation rule does at a line that closes a bracket: a closing `) {` of a multi-line parameter list sat at the indentation of its head and moved the limit past it.
- The mutation run: the weak tests above were found only by it.

## Open questions

- A Java constructor or method with neither a modifier nor a return type is not a method head (the record says "method heads with modifiers"). The scan then names the class. Accept, or should a capitalised name followed by a parameter list and a brace count?
- A blob that is not valid UTF-8 is shown as text with replacement characters; the record's list (binary, over the cap, missing) names no such case. Confirm that the view shows it and does not refuse it.
- `enclosingSymbol` takes a `string` language so that it fits `SymbolFinder`; the record's signature names `EditorLanguage`. No contract file needs to change for this.
- The selected line names itself when it is a declaration (see the differences). The UI text "in function parseHunk" then appears for a comment on the head line of `parseHunk`.
- A backtick in JSX text (for example `<code>`</code>` inside a component) opens a template for the rule and masks the rest of the file, so a declaration below such a line is missed and the rule names an earlier declaration or none. The hit says it was found by a text rule, which a syntax-tree rule replaces later; accepted as a limit of the text rule.

## Fix step

Start: 2026-12-02T21:22:41Z
End: 2026-12-02T22:18:00Z

Fixes for the findings of the independent review.

- Cost of the symbol rule (`core/editor/symbols.ts`). The test whether a slash starts a regular expression read the whole masked prefix of the line at every slash, and a regular expression scan that found no close read to the end of the line again for the next slash. The rule now keeps only the last characters of the code of the line for that test, and a failed scan marks the states it passed (outside and inside a character class, per position), so a later start stops at a marked state. The work is linear in the text. A text over `EDITOR_LIMITS.highlightMaxBytes` has no symbol, in every language of the rule, which is the cap on the work; a file of that size opens as plain text anyway. Timed on a scratch copy over lines of one million characters of many shapes (declaration heads, brackets, quotes, slashes, heredoc starts, in each language of the rule) none took more than a fraction of a second.
- Arithmetic shift in shell (`$((a<<b))`, `$(( a << b ))`). The rule counts `((` and `))` on a line and starts no heredoc while one is open; a heredoc started after the arithmetic on the same line is still found (`n=$((1 + 2)); cat <<DOC`).
- TypeScript method with an object type literal as its return type (`position(): { x: number; y: { z: number } } {`). The tail of a method head is read by a small function that lets braces and semicolons of the return type through and takes the last brace that opens the body.
- Backtick in JSX text: not fixed, see the open questions.
- Restart test with a moved and an outdated thread: a new case in `PersistentReviewManager.threads.test.ts` submits a superseding changeset after two line threads on two files were made, one that the text search finds again at another line and one whose text is gone, and compares the records, the anchor states, the new anchor line and the earlier place before and after the manager started again.

Second review of the fix: the declaration patterns still took seconds on crafted heads (a TypeScript arrow constant with many `=(` and a Kotlin function with many `<a> ` lists). `headAt` now gives no declaration for a head longer than a few thousand characters, with a timed test for both shapes as the selected line and as a candidate above an indented line, and a mutation entry that removes the cap (it makes the tests exceed the time limit). Left open: the arithmetic counter of the shell rule is reset for each line, so a shift that continues on the next line still starts a heredoc (a nested subshell written without a space is rare), and the `depth === 0` condition of the TypeScript method tail has no test that distinguishes it.

Tests that failed before the fix: the shell fixture (the line after `$((a<<b))` was masked) and the TypeScript fixture (the class was named instead of `position`). The timed tests are checked against the old cost by the mutation entry that tests the whole prefix again at every slash: the mutant runs for minutes where the fixed rule needs milliseconds, and the tests fail on the time limit.

New tests in `symbols.test.ts`: lines of one million characters of divisions, regular expression literals, regular expression starts that never close and quotes with braces in TypeScript, and of one division expression in Kotlin, Java, Rust, Python and shell, each followed by a function that the rule must still find, under a time that a rule that reads the line again at every slash cannot meet; the size limit for code and for Markdown; the shift and the arithmetic-then-heredoc lines in the shell fixture; the object-type return in the TypeScript fixture.

| Command | Result |
|---|---|
| `pnpm typecheck` (host) | pass |
| `vitest` on `src/core/editor`, `src/core/files` and `src/core/review/threads` (host) | pass |
| own test files through `docker-suite.sh` (`symbols`, `blobReader`, `PersistentReviewManager.threads`, `main/modules/reviewThreads`) | pass |
| the whole suite through `docker-suite.sh` | the seven known files and twelve known tests fail (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`); no file of the row, no file of the other fixers |
| `pnpm check:colours` (host) | no literal outside the allowlist |
| all entries of the list above through `docker-mutate.sh` | killed, the new entries and the earlier ones of `symbols.ts` |

Two commands ran on the host outside the list of the brief, both pure: the restart test file `PersistentReviewManager.threads.test.ts` once (in-memory runtimes, no process or signal) and a scratch timing script under `/tmp` with plain node.

The new quadratic-cost entries take minutes in the container (the mutant is the old cost): "the regular expression test reads the whole line before the slash" about twenty-five minutes, "a failed regular expression scan is not remembered" about nine.

## Cleanup

`/tmp/agide-w-threads` (logs of the container runs, the entry list and the scripts that ran it) could not be removed by the agent, since the removal was denied; the coordinator removes it. The run directories in the container `agide-suite` were removed by the scripts.

The fix step left `/tmp/agide-w-threads-fix` (mutation logs and the timing scripts); the removal was denied, so the coordinator removes it. A last duplicate mutation run of the container may still be ending; the container removes its own run directory.
