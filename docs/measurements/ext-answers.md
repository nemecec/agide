# ext-answers: the user's answers of 2026-12-04 applied to the records

Start: 2026-12-03 22:48:12 UTC (2026-12-04 local time)
End: 2026-12-03 23:08:04 UTC (about 20 minutes)

The run applied the user's answers to the decisions page of record 0049 (E1 to E5) and to question N1 of record 0044. It changed records and notes only; it did not touch `app/src`, the scripts or the tests, and it ran no test suite and no model.

## What changed, per record

| File | Change |
|---|---|
| `docs/decisions/0049-browser-extensions-architecture-and-contracts.md` | status accepted on 2026-12-04; a context paragraph on the answers; the download from the Chrome Web Store in the scope (section 2), the audit (section 1), the module layout (4.1), the store table and the `.incoming` directory (4.3, new column `package_sha256` and its checks), the setting `checkWebStoreAtStart` and the UI (4.4), the download step by step, the update rule, the rule of what never happens without the user, and the terms of the Web Store (4.5), the commands and the event (4.15), the `WebStoreDownloader` port (4.16), the builder step w-ext-download with its files, order and seams (5), the test plan (6), the security rows of the download (7), the estimates as a before and after table (8), the risks (9), the not-verified list (10); the questions of section 11 closed; new sections 12 (decisions of the user) and 13 (open questions: none); the consequences |
| `docs/decisions/0026-browser-surface-and-observation-design.md` | the amendments of 0049 section 3 in place, each marked "amended by 0049 (accepted 2026-12-04)": `read_console_messages`, a credential gate step in "Every call, in this order" (the run is now step 7), the sub-frames of enabled extensions, the preload and IPC of an extension session, the capture mask, rows of data that leaves the app, the sentence on what the app sends, the renderer exploit row |
| `docs/decisions/0048-chrome-extensions-and-password-masking.md` | B1's "the app gets no new dependency from it" amended; an outcome line after "Whether to build the slice is the user's decision and is not taken here." |
| `notes/probes-m7-chrome-extensions.md` | proposed rule 3 (no hit test: acting calls refused while an extension frame is shown), design question 5 (import and download in the slice), design question 8 (both navigation steps checked) |
| `notes/spike-b1-electron-chrome-extensions.md` | finding 1: the per-session proxy rejected, the request handler carries the allowlist, the shadowing accepted (E3) |
| `docs/decisions/0044-notes-and-mounts-architecture-and-contracts.md` | status and context; sections 4.4, 4.5 and 4.6 (one request per file, write grants per file); the order of section 5 (i-notes after c-access-path); the estimate note in section 8; the rows of sections 7 and 9; the N1 row and amendment 6 in section 12; question N2 in section 13; later improvement 2 and 3 in section 16; new section 17 (the rule, the conditions for no migration, the code that changes and the step c-access-path, the limits for many files, the grouped card, the alternatives, what ships first); the consequences |
| `docs/decisions/0043-milestone-6-architecture-and-contracts.md` | one marked paragraph at the end of section 4.10, "Amendment of 2026-12-04: the access target of the mount actions", which leaves the contract text that w-access builds now unchanged and names the step c-access-path |

Not applied: the row of 0049 section 3 on the order of module initialization in 0041, 0043, 0044 and 0047; 0049 now says that c-ext applies it with the module, since 0043's builders read that record now.

## Sentences of earlier records that changed

- 0026 section 3, `read_console_messages`: added "messages of isolated worlds (content scripts) are not returned".
- 0026 section 3, "Every call, in this order": a new step 6, the credential gate; "Run, redact, …" became step 7.
- 0026 section 5, "Schemes: `http`, `https`, and `about:blank` only.": a parenthesis for the sub-frames of enabled extensions.
- 0026 section 5, "All browser webContents: … no preload, no IPC": a parenthesis for sessions with an enabled extension.
- 0026 section 6, capture masking: "a tab in the credential state … is masked like a tab with observation `off`".
- 0026 section 7: new rows (extension requests; the Web Store check and download); "The app sends nothing to a search engine, to telemetry or to any other service." gained the exception for the Web Store request.
- 0026 section 8, "Renderer exploit in a page": the case of a session with an enabled extension.
- 0048 B1, "(the app gets no new dependency from it)": the dependency enters through c-ext of 0049.
- 0048, after "Whether to build the slice is the user's decision and is not taken here.": the outcome line.
- 0044 section 4.6, "A session has at most one open request on a mount. …": replaced by the per-file rule, with the note that the committed code still follows the old rule until c-access-path.
- 0044 section 4.6, the write grant "later writes of the session to files of this mount": now "to this file".
- 0044 section 4.4 and 4.5, "a write grant for the mount": now "for the file".
- 0044 section 16 item 2, "A per-path card for mount requests": now decided and moved into the slice.

## The terms of the Chrome Web Store, as read on 2026-12-04

| Document | Read | What it says |
|---|---|---|
| Google Chrome Web Store Developer Agreement, last updated 2021-05-04, `https://developer.chrome.com/docs/webstore/program-policies/terms` | yes | binds publishers; the licence a publisher grants users is "to perform, display, and use the Products" "in connection with Google Chrome" (5.2); publishers may not access the store "by any means other than through the interface" (4.4.2); nothing on other clients of users |
| Chrome Web Store program policies, `https://developer.chrome.com/docs/webstore/program-policies/policies` | yes, no date on the page | nothing on other browsers or clients |
| Google Terms of Service, effective 2026-07-30, `https://policies.google.com/terms` | yes | no automated access "in violation of the machine-readable instructions" such as `robots.txt`; `clients2.google.com/robots.txt` disallows no path under `/service/` (fetched with curl) |
| Chrome/ChromeOS/GooglebookOS Additional Terms of Service, last modified 2025-09-30, `https://www.google.com/chrome/terms/` | yes | nothing on the Web Store or extensions |
| The Web Store's own user terms | no | `https://chromewebstore.google.com/terms` (redirect target of `chrome.google.com/webstore/terms`) and `/tos` answered 404; the front page answered with Google's consent page |

Reading: nothing read forbids a client that is not Chrome. The publisher's licence to users is worded "in connection with Google Chrome"; this is the user's risk with E1 and is in 0049 sections 4.5, 7 and 9. No question N was added for it; 0049 makes c-ext read the user terms again and stop the download step, with a question to the user, if they forbid it.

## Decisions taken in this run

- The download is a builder step of its own, w-ext-download (`core/browser/extensions/download/**`), behind a `WebStoreDownloader` port in the contract; the installer of w-ext-store owns the staging directory and the shared steps.
- A download needs both CRX3 proofs (developer and Web Store); there is no hash-only or unverified path for a download. The developer key is written into the manifest as `key`.
- The start check is a setting off by default, at most once a day, and only offers; every download is a click.
- Downgrades are refused at the check; going back is the local rollback.
- N1: the per-path key goes into a new small step, c-access-path, after w-access and its review and before i-notes; the path is a column of its own, the target id stays the mount id, and migration 1 is edited in place only while no profile database outside tests has applied it (else a migration 2).
- The limits of 0043 stay per request for the first ship; the grouped card (N2) would count a read group once.

## Open questions

- N2 (0044 section 13): the grouped card for several files of one mount, with "Allow all" for reads only and a read group counting once toward the open limit. Recommendation: yes, after the per-file cards are in use.
- Not a question yet: the Web Store's own user terms were not readable; c-ext reads them again.

## What took long, what is not finished

Finding the user terms of the Web Store: the old address redirects to a page that answers 404, and the store's front page needs Google's consent. The CRX3 and update-endpoint facts in 0049 section 4.5 come from knowledge of Chromium's source and were not probed; 0049 lists them as not verified and gives the real Web Store script of i-ext to measure them.

Temporary files: `/tmp/agide-ext-answers/` (a copy of `robots.txt` and an empty fetch result), removed at the end and checked gone. Nothing was left for the coordinator to remove.
