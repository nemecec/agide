# review:ext-answers: independent review of the user's answers of 2026-12-04 applied to 0049, 0044 and 0043

Start: 2026-12-03 23:08:58 UTC (2026-12-04 local time)
End: 2026-12-03 23:26:34 UTC

The review read 0049, 0044 (sections 4.4 to 4.6, 12, 13, 16, 17), 0043 (section 4.10 and its amendment paragraph), the amended sentences of 0026, 0048 and the notes, and the measurement note `ext-answers.md`; it read the code of `core/access` (`types.ts`, `InMemoryAccessBroker.ts`, `accessMigrations.ts`), `core/mounts` (`mountAccess.ts`, `createMountHandlers.ts`, `pathRules.ts`), the inbox dedupe rule and `core/store/Store.ts`. It changed no file under `app/`, ran no test suite and started no model.

## Checks

| Check | Result |
|---|---|
| The records say what the user decided (E1 download in the slice next to the import; E2 to E5 accepted; N1 a card per file) | yes |
| No statement still says the download waits or that a session has one open request per mount | none left, apart from the question of 0049 section 11 kept as asked and the "before" column of 0044 section 17 |
| The 0043 amendment only adds a marked paragraph | yes; the contract text is unchanged |
| The terms of the Chrome Web Store, read again with WebFetch on 2026-12-04 | the Developer Agreement (updated 2021-05-04): sections 1, 4.4.2 and 5.2 as the writer quotes them; the program policies: no date, nothing on other clients; Google Terms of Service, effective 2026-07-30: the automated-access sentence as quoted; the Chrome additional terms, last modified 2025-09-30: nothing on the Web Store; `chromewebstore.google.com/terms` answered 404; the `robots.txt` of `clients2.google.com` disallows no path under `/service/` |
| The grouped-card answer against the broker code | fits: the broker joins by session, action and target id, the inbox coalesces items with an equal dedupe key (so the key needs the path), grants and quiet denies are in memory, the migration table holds versions only |
| Estimates of 0049 section 8 | the sums and the minute figures hold |
| Style and private data in the added text | no banned word, path, e-mail address or token |

## Changes made

- 0049: a download refused before the extraction could not write a `refused` row (tree hash, manifest hash and permission summary are NOT NULL and do not exist yet); a row is now written only for a refusal by the manifest rules of step 6, and earlier refusals answer with the `DownloadRefusal` reason and write no row (sections 4.3, 4.5 step 6, 4.15, 6); the table check on web_store rows simplified to match.
- 0049: the check runs on Download in the Dialog (the Dialog comes before any request); the download command takes the version that the check returned.
- 0049: the client's scheme rule is a parameter like the host list, since the tests serve from a loopback HTTP server while the app requires HTTPS; the hidden-run seam passes a stand-in publisher key hash.
- 0049 section 10: the 64 KB header limit against Bitwarden's real header is listed as not verified.
- 0043 amendment: the payload wording no longer contradicts the contract text above it.
- 0044 section 17 and N2: the mounts' own write limit; the worst case of the grouped card's limit rule.
- `ext-answers.md` and 0049 section 4.5: counts in prose removed.

## Not checked

The CRX3 and update-endpoint facts against Chromium's source; the Web Store's own user terms (not readable); whether any profile database on the machine has applied access migration 1.

Temporary files: `/tmp/agide-review-ext-answers/`, removed and checked gone.
