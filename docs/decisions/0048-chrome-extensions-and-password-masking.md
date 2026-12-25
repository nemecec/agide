# 0048 Chrome extensions in the embedded browser and the password masking fix

Status: accepted (2026-12-02)
Date: 2026-12-02
Decided by: the user, on a decision page (questions B1 and B2)
Inputs: `notes/probes-m7-chrome-extensions.md` (the Bitwarden probe and the list of gaps in the redaction), 0006, 0026

## Context

The user wants the Bitwarden extension to run in the embedded browser. The probe loaded the extension into Electron 45 partitions: it loads, its background worker dies at start because `chrome.webNavigation` is missing and runs with stand-in stubs, the popup shows the logged-out screen and the content script sees the form fields. Unlock, autofill, the save-login bar and passkeys need an account and are not measured; unlock with biometrics is impossible without native messaging. Opening the tab in the user's own Chrome, where Bitwarden is installed, works today.

The redaction of the agent browser tools (`PageSession.maskSecrets`) has gaps that exist with or without an extension.

## Decisions

| Question | Answer |
|---|---|
| B1: spike the library electron-chrome-extensions | yes. The spike runs in a throwaway branch of a scratch project, installs the library there only (the app gets no new dependency from it; amended by 0049, accepted 2026-12-04: after the user's decision of 2026-12-03 to build the slice, the dependency enters the app through the contracts step c-ext of 0049), and takes one to two days. It needs a throwaway Bitwarden account that the user creates and provides; the spike logs in once to measure unlock, autofill and saving logins, and the guard exception for extension pages. Adding the library to the app is a separate decision after the spike. "Open in Chrome" stays the way for sites that need Bitwarden meanwhile |
| B2: fix the password masking separately | yes, soon, as its own small change, not tied to the extension work |

## The masking fix

The fix closes the gaps of the probe note that stand without an extension:

- a value is also found in its escaped forms (a value with a double quote or a backslash is escaped when a result object is serialized);
- shadow roots, frames, text areas and editable regions are scanned, not only the inputs of the main document;
- `find` does not match on the values of sensitive fields, so repeated queries cannot confirm a value piece by piece or read a password's length.

Refusing tools while a credential is on the page belongs to the extension work and is not part of this fix.

Outcome (2026-12-02): the fix is built and verified in `docs/measurements/masking-fix.md`. The scan of a returned result now finds a value in its JSON-escaped forms and reads text areas, editable regions and role textbox elements in open shadow roots and in readable frames; `find` and `read_page` treat a sensitive field as a field with no value, so a match and the size of an answer no longer depend on it, and the text of a sensitive region or field is replaced wherever else the tree repeats it (a heading name, a button label). A plain contenteditable region, which Chromium lists as a generic node with the property `editable` (or with the role of its element, such as a heading, and the text as its value), is recognised by that property, and a sensitive one shows no text and no value; the scan also covers the `innerText` form of an editable region, so text that spans several lines is masked. A sensitive contenteditable element inside an ordinary editable region, frames of another origin, closed shadow roots, transformed values, other encodings, cookie values with escaped characters, the names password, pass and pwd, `aria-label` and `placeholder`, roles such as spinbutton, the reveal-and-screenshot path, the missing time limit of the scan and a tree nested deeper than the walk limit stay open and are listed in that note. The builder owns `core/browser/**` for the redaction and its tests and adds mutation entries; an independent reviewer reads the result.

## Spike outcome (2026-12-03)

The spike ran with the user's throwaway account (EU region); its notes are in `notes/spike-b1-electron-chrome-extensions.md`. Sign-in, fill, the save-login bar, the guard exception for the extension's frames, the BaseWindow support and the worker's wake-up all work with electron-chrome-extensions 4.10.0 (MIT) and Bitwarden 2026.10.2. An old extension build (2026.1.0) is refused by the server, so the slice needs an update rule for the extension's code. The inline menu works once the extension's autofill suggestions setting is on (it is off by default); locking and unlocking again was not logged. The request policy of Agide shadows `chrome.webRequest` listeners, which the save-login bar did not need, but the extension network allowlist needs another mechanism. The estimate of the slice is about 7 working days, range 6 to 8.

Whether to build the slice is the user's decision and is not taken here.

Outcome: the user decided "Build the slice." on 2026-12-03; the design is record 0049, accepted with the user's answers of 2026-12-04 (Bitwarden's US and EU clouds as the default servers, the credential rule) and of 2026-12-05 (imports and update offers from the user's Chrome and Ardia profiles, no download from the Chrome Web Store). The slice is built.

