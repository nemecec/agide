# Spike B1: Bitwarden in electron-chrome-extensions

Date: 2026-12-02 and 2026-12-03. macOS on Apple silicon, Electron 45.3.3 (Chromium 156) from the application's dependencies, electron-chrome-extensions 4.10.0, the Bitwarden extension 2026.10.2 (manifest version 3). Record 0048 decided the spike; the earlier probes are in `probes-m7-chrome-extensions.md`.

## What was built

A scratch project outside this repository (not committed) with a `BaseWindow` that holds a toolbar view (the library's `<browser-action-list>`) and a page view per tab, as Agide's browser does; one persistent partition; the library installed on that session with a copy of the extension's code; a local login page at `http://localhost:4173/login`; a request allowlist (loopback, `bitwarden.eu` and its subdomains, `icons.bitwarden.net`) that blocks and logs every other host; and a log without any secret (no keystrokes, no form values except whether the username equals the test user, no request or response bodies, no storage). An independent review read every line for secret capture and network containment before the user's run. A hidden self-check with no account covers extension load, worker, toolbar, popup, tab context, pop-out, the guard and the network containment.

## The runs with a throwaway account (EU region)

The user signed in at the visible window with a throwaway account and two fake login items for the test page and worked through the steps in two runs: the first for sign-in, fill, the save-login bar and the wake-up, a second short one for the inline menu with the extension's autofill suggestions setting on. The first attempt with the copy of version 2026.1.0 was refused by the server with "Please update your app to continue using Bitwarden": the server enforces a minimum client version. The same run with 2026.10.2 worked.

| Item | Verdict | Evidence |
|---|---|---|
| Sign-in and unlock | works | the identity server of the EU region was contacted, the toolbar icon turned to the unlocked state; locking and unlocking again was not logged |
| Overlay frames (the inline menu next to a field) | works | in the first run no frame appeared, because the extension's autofill suggestions setting was off; with the setting on, the frames `overlay/menu.html`, `overlay/menu-button.html` and `overlay/menu-list.html` appeared in the page view and the fill from the menu worked; the guard let them load |
| Fill | works | script-set values arrived in both fields, the username equals the test user, three fills |
| Save-login bar | works | the notification frame `notification/bar.html` appeared after a submit with new credentials, with the request filter ON |
| Guard exception for extension pages | works | frames of the extension load when the guard allows them; their host is a dynamic URL, not the extension id |
| BaseWindow support | works | the popup finds the active tab of the window, opens from the toolbar and loads; `tabs.query`, `tabs.get` and `tabs.getCurrent` are used |
| Worker wake-up | worker never stopped | a fill three minutes after the last one worked |
| APIs the library leaves out | one stub call | `sidePanel.setOptions` (the 2026.10.2 manifest asks for the permission) |
| Network containment | held | no request outside the allowlist was blocked in this run: the EU servers were enough |

## Findings that change the slice

1. The request policy of Agide shadows an extension's `chrome.webRequest` listeners (the library's README says so): a second extension that counts `onBeforeRequest` saw 8 events untouched and none with Agide's handler installed. Bitwarden's save-login bar still worked with the filter on, so it does not depend on those listeners in this version. The extension network allowlist of 0048 needs a mechanism that leaves `chrome.webRequest` working (a per-session proxy that sees the host of each connection) or must accept the shadowing. Amended by record 0049 (accepted 2026-12-04): the per-session proxy is rejected (P82: it cannot tell the extension's requests from the page's); the session's request handler carries the allowlist, and the shadowing is accepted by the user (0049 section 4.7, answer E3).
2. A frame inserted by the page with the extension's plain id is refused by Chromium (`use_dynamic_url`). The real overlay and notification frames use a dynamic host, so the guard rule for extension frames cannot be keyed on the extension id.
3. The server refuses an old extension build. The extension manager needs a way to update the extension's code and to tell the user when the copy is too old; a copy from a browser profile ages.
4. The library's worker preload prints every API call and result with `console.log`. Agide must not forward or log the console of extension workers and popups.
5. The library contains native messaging (it starts hosts found in the browser's native messaging folders). Bitwarden lists the permission as optional, so the call is refused. Adopting the library needs a rule that refuses extensions that require it, and `requestPermissions` stays off.
6. `chrome.commands` has no key handling and the library has no public call to deliver `commands.onCommand`; the Bitwarden shortcuts need an Agide key handler and a patch or access to the library's internal router.
7. One library instance per session; Agide has one partition per service, so one instance and one toolbar element per partition.

## Licence

electron-chrome-extensions 4.10.0 is MIT; its dependencies `debug` 4.4.3 and `ms` 2.1.3 are MIT. Releases before 4.10.0 declared a dual licence (GPL or a paid Patron licence), so a dependency rule must keep the version at 4.10.0 or above and the licence is read again before every upgrade. Adopting it under MIT means keeping its copyright and permission notice in `NOTICE`.

## Estimate of the slice

The probe note guessed about 6 working days at low confidence. Measured: about 7 days (range 6 to 8) for the base slice (extension manager and update rule, tab bridge, toolbar and popup surface, frame and request rules, the credential rule of the probe note, tests). The adder for replacing the request policy to save the save-login bar is not needed; the network allowlist mechanism is still needed (finding 1). Optional: about 1 day for shortcut handling and the rule against required native messaging. Confidence is medium for the popup, tab bridge, sign-in, fill, the inline menu, the save-login bar and the worker. The extension's autofill suggestions setting is off by default, so the slice must tell the user where to turn it on or set it for them in a way the design allows.

## Not measured

Locking and unlocking again (not logged in either run), the position of the popup in a visible Agide window, passkeys, biometrics (impossible without native messaging), other Bitwarden versions, other platforms.
