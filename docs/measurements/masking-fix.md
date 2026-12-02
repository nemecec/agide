# masking-fix

Start: 2026-12-02T18:54Z (date -u). End: 2026-12-02T19:33Z (date -u, taken at the end of the second run, the fix step below).

The fix of 0048, section "The masking fix": the password masking of the agent browser tools. It stays inside `app/src/core/browser/` and the mutation script.

## Built

- `redaction.ts`: `serializedForms(value)` returns the value as written, as JSON escapes it once (double quote, backslash, line break, tab and other control characters, lone surrogates) and as it reads inside a JSON string that was serialized again. `redactFieldValues` replaces the raw and the escaped forms, longest first, and keeps the length rule for a value. `SENSITIVE_AUTOCOMPLETE` is exported so the page script and `isSensitiveField` share one list.
- `secretValues.ts` (new): `secretValuesScript(names)` is the source of the page script that `PageSession.maskSecrets` runs. It reads `input`, `textarea`, `[contenteditable]` and `[role="textbox"]` elements in the document, in open shadow roots (nested ones too) and in frames whose `contentDocument` the script can read, with the sensitive rule of `isSensitiveField` (password type, autocomplete tokens, names in `name` and `id`). The value of an input or text area is its `value`; an editable region or role textbox element counts with its `textContent` and with its `innerText` when that differs, because `get_page_text` returns the `innerText` form. Tag names are compared by `localName`, so a document served as XHTML is scanned too. The names go in as a JSON array, as before. A frame that throws on access is skipped; nesting stops at a fixed depth of 256 levels.
- `PageSession.ts`: `maskSecrets` runs that script. `readPage` and `find` both go through `withoutSensitiveValues`. First `sensitiveEditableContent` finds the editable roots of the tree: a node with the property `editable` whose parent has none and whose role is not a text field role. Chromium lists a plain contenteditable element that way (role `generic`, property `editable`, the text in child nodes), and `axLines` drops `generic` nodes. The attributes of such a root come from `describeNode` and go through `isSensitiveField`; the nodes below a sensitive root go to `axLines` as `hiddenNodeIds` and are left out, also when `read_page` starts at one of them. After that a text field (role `textbox`, `searchbox`, `combobox`) that is `protected` or matches `isSensitiveField` shows no value, and the nodes under it (the text of a contenteditable region is a child node) are left out. `find` matches on the lines after that step, so a sensitive field answers like a field with no value: no match on a piece of the value, no match on the bullets of a password input, and an answer that has the same size for every value. Ordinary fields still match on their value.
- `axTree.ts`: `editableRoots`, `descendantIds` and the `hiddenNodeIds` option of `axLines`.
- `scripts/mutation-checks.mjs`: entries with the prefix `masking-fix`, and `REDACTION` also runs the new test files. The existing entries `redaction: sensitive field values kept in text` and `redaction: shorter values replace longer ones first` changed their anchor text because `redactFieldValues` changed shape; they break the same decision as before.

## Tests

Written first and run against the unchanged code: the tests of the new rules failed there, for the reasons they name (escaped forms, shadow root, frame, text area, editable regions, `find` matching, bullets, read_page text under a region). The tests that guard behaviour that already worked passed before and after.

- `redaction.test.ts`: escaped forms of values with a quote, backslash, line break, tab and control character; a value serialized twice; the raw form together with the escaped one; the length rule.
- `PageSession.masking.test.ts` (jsdom; the CDP fake runs each expression against the jsdom document, so the real script runs): a value with quote and backslash and one with line break and control character in a result object, a value serialized twice, the raw form in a string result, an open shadow root with a nested one, a frame and a frame inside a shadow root, text areas marked by name and by autocomplete next to an ordinary text area that stays readable, contenteditable regions and a role textbox element marked by id next to an ordinary region and a region with `contenteditable="false"`, the password input of the main document, a frame that throws on access; the `innerText` form of a region that spans several lines (the element gets an `innerText` with a line break, because jsdom does not compute it); a password input, a text area and a frame of an XHTML document made with `DOMParser`; a password input under a hundred nested open shadow roots.
- `PageSession.sensitiveTree.test.ts`: `find` with whole and partial values of a name-matched field, with a piece of the text of a role textbox element and with bullets; same answer size for a short and a long value; the ordinary field still matches; `read_page` hides the value and the element text, also when it starts at the element; a `protected` field. A second tree has the shape Chromium gives a plain contenteditable region (a `generic` node with the property `editable=richtext`, a value with a line break, `StaticText` children, one inside a nested `generic` node) next to an ordinary region: `find` and `read_page` show none of the text of the sensitive region, give the same answer for texts of different length, still show an ordinary region and a region whose attributes are not sensitive, read the attributes of the top of a region only, and show nothing when `read_page` starts at a node below the region.
- Test values come from the SHA-256 hash of a label at run time; the new files hold no secret-shaped literal.

## Mutation entries

| Entry | Result |
|---|---|
| masking-fix: the escaped form of a value is not scanned | killed |
| masking-fix: the form serialized twice is not scanned | killed |
| masking-fix: a shadow root is skipped | killed |
| masking-fix: a frame is skipped | killed |
| masking-fix: a text area is skipped | killed |
| masking-fix: a contenteditable region is skipped | killed |
| masking-fix: a role textbox element is skipped | killed |
| masking-fix: the scan selects inputs only | killed |
| masking-fix: a password input is not sensitive in the scan | killed |
| masking-fix: autocomplete hints ignored in the scan | killed |
| masking-fix: field names ignored in the scan | killed |
| masking-fix: find matches on the value of a sensitive field | killed |
| masking-fix: the answer for a sensitive field has the size of its value | killed |
| masking-fix: the text under a sensitive region is listed | killed |
| masking-fix: a protected field keeps its value | killed |
| masking-fix: a field with a value or text is not checked | killed |
| masking-fix: editable roots are not recognised | killed |
| masking-fix: the nodes below a sensitive editable region are listed | killed |
| masking-fix: only the direct children of a sensitive editable region are hidden | killed |
| masking-fix: an editable node below an editable node is a root of its own | killed |
| masking-fix: the innerText form of a region is not scanned | killed |
| masking-fix: the value of a field is read by upper case tag name | killed |
| masking-fix: the password type is read by upper case tag name | killed |
| masking-fix: frames are found by upper case tag name | killed |
| masking-fix: the walk stops at a shallow depth | killed |
| masking-fix editable root: a sensitive root with a role of its own keeps its value | killed |
| masking-fix reflected text: the text of a sensitive region stays in the name of another node | killed |
| masking-fix reflected text: the text nodes below a sensitive region are not collected | killed |

The first run of `protected field keeps its value` survived: the mutated line was not the only place that blanked a protected field. The code now has one place (`const sensitive = line.protected || ...`), and the entry is killed.

## Verification

| Step | Where | Result |
|---|---|---|
| `pnpm typecheck` | host | no errors |
| vitest on `redaction`, `PageSession`, `PageSession.masking`, `PageSession.sensitiveTree`, `BrowserTools`, `browser`, `services`, `blocked` test files | host | 8 files, 115 tests passed |
| whole suite, `docker-suite.sh` | container | 7 files and 12 tests fail, the known ones: agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep, main/modules/review; all other files pass |
| `docker-suite.sh --mutation 'masking-fix'` | container | 16 killed, 0 survived |
| `docker-suite.sh --mutation 'redaction:'` (REDACTION set) | container | 15 killed, 0 survived, 0 skipped (after the anchor update; the run before it skipped 2 entries) |
| `docker-suite.sh --mutation 'observation:'` (OBSERVATION set) | container | 11 killed, 0 survived |
| `pnpm build` | host | built |
| `pnpm parity` | host | parity ok, `docs/parity.md` unchanged |
| `pnpm check:colours` | host | no colour literal outside the allowlist |

Not run, as the brief says: the coverage run (judged by CI on macOS) and the e2e run (the coordinator's). Free disk stayed at 11 GiB.

## Left open

- The script ran in jsdom only. The Chromium shape of a contenteditable region and the `innerText` and XHTML behaviour were taken from the probe the review ran in Electron 45.3.3 and are modelled in the tests; this change ran no Electron probe. The review of the fix ran one in Electron 45.3.3 (hidden window, its own user data directory) and confirmed the generic shape, the `innerText` masking, the XHTML masking and the walk limit; it also found the heading case below, which the fix closed.
- Frames of another origin (their own process) and closed shadow roots cannot be read by a page script, so the scan does not see them. A script of the agent cannot read them either.
- A tree nested deeper than the walk limit (256 levels of shadow roots and frames together) is not scanned past that level.
- Transformed values (`btoa`, `split`, character codes, reversing) stay outside the scan, as the probe note says. URL-encoded and base64 forms of a value are not scanned either; the fix covers the forms JSON serialization produces.
- Cookie values are matched in raw form only (`redactCookieValues`); a cookie value with a quote or backslash has the same gap that field values had.
- `DEFAULT_SENSITIVE_NAMES` has no `password`, `pass` or `pwd`; a text input without the password type and without an autocomplete hint is not sensitive. The same holds for a password after the page's own show-password toggle. A text area or editable region is judged by autocomplete, `name` and `id` only; `aria-label` and `placeholder` are not read.
- The accessibility tree check covers the roles `textbox`, `searchbox` and `combobox` and editable regions; a sensitive field with another role (a number input named `cvv` has role `spinbutton`) still shows its value in `read_page` and matches in `find`.
- A sensitive contenteditable element that sits inside an ordinary contenteditable region is not checked in `read_page` and `find` (only the top of each region is); the text scan of `get_page_text` masks it.
- A click on the page's reveal control followed by a screenshot shows the password in pixels.
- The scan runs on `get_page_text`, `javascript_tool` and console results through `maskSecrets`; the tool results of `computer` and the like carry no page text and are unchanged.
- Refusing tools while a credential is on the page belongs to the extension work and is not part of this change.
- A hostile page can make the script slow with very many elements; the scan has no time limit.

## Behaviour changes to know

- `read_page` now leaves out the nodes under a sensitive text field and runs the sensitive check also for a field whose value is empty but that has child nodes. For an `input` this changes nothing.
- A password in an editable region or text area whose `name`, `id` or autocomplete hint matches is masked in script, text and console results; before, only `input` elements of the main document were.
- A sensitive contenteditable region without a text field role disappears from `read_page` and `find` together with its text when it has no line of its own (Chromium's generic role); a region whose element role gives it a line (a heading) keeps the line with an empty name and value, so the element can still be reached. An author label (`aria-label`) on such a region is hidden too.
- The text of a sensitive region or field is replaced by `[sensitive field]` wherever else the tree repeats it, for example in the name of a heading that contains the region or of a button that the region labels.

Temporary files: `/tmp/agide-masking-fix-2/` holds the logs of the container runs of the fix step; the coordinator removes it.

## Fix step

The independent review of the first version found gaps in contenteditable handling, multi-line values, XHTML documents and the walk limit; this step closes them. The mutation script runs inside the container on a copy of the tree, so the files on the host are never changed by it.

| Step | Where | Result |
|---|---|---|
| `pnpm typecheck` | host | exit status 0 |
| vitest on the `redaction`, `PageSession`, `PageSession.masking`, `PageSession.sensitiveTree` and `BrowserTools` test files | host | 5 files, 97 tests passed |
| whole suite, `docker-suite.sh` | container | 7 files and 12 tests fail, the known ones: agentWritableLaunch, hostSpawnSites, srtSettings, statusLauncher, ProcessCheckExecutor, ProcessSweep, main/modules/review; all other files pass |
| `docker-suite.sh --mutation 'masking-fix'` | container | 28 killed, 0 survived, 0 skipped after the later changes of the review rounds (anchors updated where the code moved) |
| `docker-suite.sh --mutation 'redaction:'` | container | 15 killed, 0 survived, 0 skipped |
| `docker-suite.sh --mutation 'observation:'` | container | 11 killed, 0 survived, 0 skipped |
| `pnpm build` | host | built |
| `pnpm parity` | host | parity ok, `docs/parity.md` unchanged |
| `pnpm check:colours` | host | no colour literal outside the allowlist |

Findings and fixes:

| Finding | Fix | Killed by |
|---|---|---|
| Plain contenteditable region (role `generic`, property `editable`) visible in `read_page` and `find` | `editableRoots` and `hiddenNodeIds`; sensitive check on the root with its `describeNode` attributes | editable roots are not recognised; the nodes below a sensitive editable region are listed; only the direct children ... are hidden; an editable node below an editable node is a root of its own |
| `innerText` form of a multi-line region not masked | the scan adds `innerText` for editable regions and role textbox elements | the innerText form of a region is not scanned |
| Upper case `tagName` comparison missed XHTML documents | `localName` comparison | the upper case tag name entries |
| Walk limit of 16 levels | limit of 256 levels, test with deeply nested shadow roots; the deeper tree is a listed open item | the walk stops at a shallow depth |
| A sensitive contenteditable element whose role gives it a line of its own (a heading) kept its name and value | `sensitiveEditableContent` also returns the root ids; `withoutSensitiveValues` blanks name and value of those lines and keeps the line | editable root: a sensitive root with a role of its own keeps its value |
| The text of a sensitive region or field showed in the computed name of another node (a heading that contains the region, a button labelled by it) | the texts of sensitive regions (their value and text nodes) and the values of sensitive text fields are replaced in the name and value of every other line | reflected text entries |
| 0048 outcome, counts in prose, end time | outcome extended with the open items, counts rewritten, end time from `date -u` | not applicable |

Free disk stayed at 10 GiB or more. The e2e run and the coverage run were not made, as the brief says.
