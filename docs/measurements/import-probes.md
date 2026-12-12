# Probes P-i1, P-i2, P-i9 (2026-12-12), Claude Code 2.1.346, throwaway CLAUDE_CONFIG_DIR, no login, `env -i`

Method: a synthetic two-record transcript in `<cfg>/projects/<folder>/<id>.jsonl`; `claude -p "<text>" --resume <id> --fork-session --session-id <new>` run in the matching working directory with no login. The CLI answers "Not logged in" and exits 1, and still writes the session file, so no model turn is needed.

## P-i1 fork into the chosen id
- The fork is written to `<new>.jsonl` in the same project folder. It holds the copied user and assistant records with `sessionId` rewritten to the new id, then the new prompt and its records. The file is created at the first prompt, before any model answer.
- The original file keeps its size and its two records.
- The CLI writes its own files with mode 0600 and its `projects` folder with mode 0700.

## P-i9 copied file with mode 0600 in a 0700 folder
- A 0600 copy in a 0700 folder resumes and forks with the history intact.

## P-i2 folder name the CLI expects (a copy needs the same folder name under the target's `projects`)
Rule, matched by all vectors below: `san = path.replace(/[^A-Za-z0-9]/g, '-')` per UTF-16 code unit (the emoji gives two dashes); if `san.length <= 200` the folder is `san`; otherwise `san.slice(0, 200) + '-' + Math.abs(h).toString(36)` where `h` is the 32-bit hash `h = (h * 31 + code) | 0` over the code units of the ORIGINAL path (not `san`).
Vectors (CLI output equals the rule):
- `/private/tmp/agide-probe-names/` + 169 `c` (path length 200): no suffix, 200 characters.
- `/private/tmp/agide-probe-names/` + 170 `d` (path length 201): suffix `oz80w0`.
- `/private/tmp/agide-probe-names/` + 200 `b` (path length 231): suffix `5ozlkw`.
- `/private/tmp/agide-probe-names/é😀x.y`: `-private-tmp-agide-probe-names----x-y`.

Not measured: what is lost without the subfolders of a session (needs a real session with subagents or tool results); the folder-trust dialog (P-i5, needs the TUI past login).
