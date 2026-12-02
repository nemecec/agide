# review-masking-fix-2

Start: 2026-12-02T19:34Z (date -u). End: 2026-12-02T19:38Z (date -u, before the clean-up).

Independent review of the fix step of the password masking fix (0048, `docs/measurements/masking-fix.md`). The review read the diff against HEAD, ran the checks below and a hidden Electron 45.3.3 probe (its own user data directory under the temporary directory, closed by itself) against the real `PageSession` code bundled with rolldown and driven over `webContents.debugger`.

## Checks

| Step | Where | Result |
|---|---|---|
| `pnpm typecheck` | host | exit status 0 |
| vitest on `redaction`, `PageSession`, `PageSession.masking`, `PageSession.sensitiveTree`, `BrowserTools` | host | 5 files, 97 tests passed |
| whole suite, `docker-suite.sh` | container | 12 tests in 7 files fail, the known ones; all other files pass |
| `docker-suite.sh --mutation 'masking-fix'` | container | 25 killed, 0 survived, 0 skipped |
| `docker-suite.sh --mutation 'redaction:'` | container | 15 killed, 0 survived, 0 skipped |
| `docker-suite.sh --mutation 'observation:'` | container | 11 killed, 0 survived, 0 skipped |
| `pnpm build`, `pnpm parity`, `pnpm check:colours` | host | built; parity ok; no colour literal |

## Electron probe

| Case | Result |
|---|---|
| `<div contenteditable id="api_token">` with a nested block (text on two lines) | hidden in `read_page` and `find`; `get_page_text` masked |
| `<div contenteditable="plaintext-only">` with `<br>`, `<p>` and `<li>` regions marked by id | hidden and masked |
| `<h2 contenteditable id="secret_title">` | `read_page` shows `heading value="<text>"` and `find` matches it; `get_page_text` masked |
| `<span contenteditable id="api_secret">` inside an ordinary contenteditable region | `read_page` and `find` show its text; `get_page_text` masked |
| XHTML page (file served as `.xhtml`) with a filled password input and a sensitive text area | `tagName` is lower case; both masked in a script result |
| password input under nested open shadow roots | masked at 100 and 250 levels, not masked at 300 (above the walk limit, listed as open) |

A second window in the same Electron process failed to load under the sandbox (renderer rendezvous denied), so each case group ran in a process of its own.

Temporary files: the review files under `/tmp/agide-masking-fix-2/review/` are removed at the end; the other files in `/tmp/agide-masking-fix-2/` belong to the fix step.
