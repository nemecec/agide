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
| B1: spike the library electron-chrome-extensions | yes. The spike runs in a throwaway branch of a scratch project, installs the library there only (the app gets no new dependency from it), and takes one to two days. It needs a throwaway Bitwarden account that the user creates and provides; the spike logs in once to measure unlock, autofill and saving logins, and the guard exception for extension pages. Adding the library to the app is a separate decision after the spike. "Open in Chrome" stays the way for sites that need Bitwarden meanwhile |
| B2: fix the password masking separately | yes, soon, as its own small change, not tied to the extension work |

## The masking fix

The fix closes the gaps of the probe note that stand without an extension:

- a value is also found in its escaped forms (a value with a double quote or a backslash is escaped when a result object is serialized);
- shadow roots, frames, text areas and editable regions are scanned, not only the inputs of the main document;
- `find` does not match on the values of sensitive fields, so repeated queries cannot confirm a value piece by piece or read a password's length.

Refusing tools while a credential is on the page belongs to the extension work and is not part of this fix. The builder owns `core/browser/**` for the redaction and its tests and adds mutation entries; an independent reviewer reads the result.

## Not started

The spike waits for the user's throwaway account and for the user to say when to start. The masking fix is a builder task of its own.
