# Measurement: ext-design (record 0049, the browser extension slice)

Start: 2026-12-02T22:34:01Z. End: 2026-12-02T23:03:30Z (machine clock, `date -u`; the brief's date was 2026-11-28).

## What was done

- Audit: read 0003, 0005, 0006, 0026, 0029 (the parity rule through `core/commands/parity.ts`), 0035 (components and the tab chrome), 0041, 0043 to 0048 for the form and the order, the spike note, the probe note of P58 to P60, the spike's findings, run notes and run logs (`spike-log-run1.jsonl`, `spike-log-run2.jsonl`; never `userdata-visible`), the spike's code, the library's `dist` (router, delegate, preload, toolbar element, popup, protocol), and the app's browser code, module graph, IPC policy, preload, build config, profile settings, settings panel and browser pane.
- Probes P80 to P84 (`notes/probes-m9-extensions.md`), hidden Electron runs with their own user data directories in the scratch directory, no account, no model: the hosts of an extension frame's navigation (P80), the library router's trust of a named extension id (P81: a page with IPC read an `httpOnly` cookie by naming the extension; a sender check stops it), a per-session proxy against the request handler (P82, with `initiatorOrigin` of worker requests), the toolbar preload through electron-vite (P83: the default build fails in the sandbox; the exclusion works), and a check of a copied extension against Chrome's `verified_contents.json` (P84). P84 read Chrome's `_metadata/verified_contents.json` of the Bitwarden version folders (hashes only) and listed the version folder names of the Bitwarden id in the Chrome profiles; nothing else of the Chrome profiles was read.
- Record `docs/decisions/0049-browser-extensions-architecture-and-contracts.md`, status proposed: audit, scope, amendments, contracts, builder tasks with the seam table, test plan, security table, estimates, risks, questions.

## What took long

- P80 first lost its second partition: Electron quits when the last window closes unless the app listens to `window-all-closed`, so the second partition's page load failed with `ERR_FAILED`. The fix was one listener.
- P84's first comparison found 72 of 200 files different in Chrome's own folder; they were the files Chrome rewrites at install (message catalogs, action icons, the manifest), which Chrome's content verification skips too.

## Not done, and deviations

- The relayed user request reads "Build the slice. Measure the menu. Clean up yourself." This step's brief is the design (no change to `app/src`); the build is the next steps of section 5 of 0049, starting with the contract step after the editor work. "Measure the menu" needs the user's Bitwarden account and the spike's visible window, which the brief does not allow this step to run. The user's menu run had in fact run during this step: the spike note and 0048 recorded at 22:45 UTC that the inline menu works with Bitwarden's autofill suggestions setting on. This step's record first said the run was still open; the independent review (`review-ext-design.md`) corrected 0049 to that outcome.
- The scratch directory `/tmp/agide-ext-design/` could not be removed: the permission system denied the removal, and the brief says not to repeat it in another form. It holds the probe scripts, the test extensions, the evidence files, the hidden runs' user data directories (no account, no secret) and a small electron-vite project whose `node_modules` has links to the app's `electron`, `electron-vite` and `vite` and to the spike's `electron-chrome-extensions`. The coordinator removes the directory with `rm -rf /tmp/agide-ext-design` (it removes the links, not their targets; do not pass a path through a link with a trailing slash). About 29 MB. No process of the probes was left (checked with `ps` and `lsof`).
- `probes/RESULTS.md` was not changed (outside this step's files); the coordinator may add the P80 to P84 summary from the notes file.
- The earlier records named in section 3 of 0049 were not edited: the amendments are listed there and applied by the contract step when 0049 is accepted.
- No app test was run: this step changed no code.

## Time

About 30 minutes of wall time: reading and the audit about 10, the probes about 10, the record and the notes about 10.
