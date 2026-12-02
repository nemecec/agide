# Measurement: review:ext-design (independent review of record 0049)

Start: 2026-12-02T23:04:13Z. End: 2026-12-02T23:31:00Z (`date -u`).

## What was checked

- Record 0049, `notes/probes-m9-extensions.md` and `docs/measurements/ext-design.md` against the spike note, the probe note of P58 to P60, record 0048, the git history of the spike note and 0048, and 0026, 0029 and 0047 where 0049 quotes or amends them.
- The audit table against `main/browser/ElectronViews.ts` (`sessionFor`, the request handler, `MAX_LIVE`), `main/browser/guards.ts`, `main/index.ts` (the `web-contents-created` backstop and `owns`), `electron.vite.config.ts`, `core/browser/redaction.ts` (`DEFAULT_SENSITIVE_NAMES`), `core/browser/types.ts` (`ObservationOutcome`, `ServiceId`), `core/browser/SqliteBrowserStore.ts` (the outcome column has no check), `core/commands/{types,parity}.ts` and the UI-only pattern of `ui_set_observation`, `renderer/ui/index.ts` (the components named in section 4.4), `renderer/index.html` (the CSP).
- The claims about the library against the spike's installed copy of electron-chrome-extensions 4.10.0 (`dist/cjs/index.js`, the preload, `LICENSE.md`, `CHANGELOG.md`, `package.json`) and its dependencies `debug` 4.4.3 and `ms` 2.1.3; the publication date of 4.10.0 from the registry.
- The claims about Bitwarden against the spike's copy of 2026.10.2 (manifest fields, file and source map sizes, the overlay code) and the frame events of the menu run's log (`spike-log.jsonl`). The spike's visible window was not run and `userdata-visible` was not read.
- Hygiene of the three files: employer and person names, absolute user paths, e-mail addresses, tokens and the banned words.

## Findings and changes

- The inline menu was recorded as open, but the user's menu run had been recorded in the spike note and 0048 at 22:45 UTC, during the design step: the menu works with Bitwarden's autofill suggestions setting on. Context, scope, section 4.13, the settings Card, the estimate's adder, the risks, section 10 and the consequences of 0049 now say so; the probe note and `ext-design.md` too.
- The amendment of 0026 section 5 said the library injects `chrome.*` only into extension frames and workers; its preload injects into every service worker of the session, and main registers the channels only for workers with a `chrome-extension:` scope. Corrected, with a row in the security table.
- The sender binding missed the worker channels that the library's routing delegate registers on each extension worker (`serviceWorker.ipc`), and its router wrapper, as written, would have refused the app window's own toolbar calls, which carry no extension id. Both are now rows of the binding table and cases of the test plan.
- The library registers the `crx` scheme only while the app is not ready: the host must import it statically. Added to section 4.9, with Electron's one-call rule for `registerSchemesAsPrivileged`.
- Smaller: the manifest `name` of Bitwarden is a message reference; the overlay is made of container frames `overlay/menu.html` holding the button and list pages; the rewritten images are those the manifest names; sizes in decimal megabytes (95 MB copy, 36 MB of maps, about 58 MB without); extension windows registered with `addTab` for `tabs.getCurrent`; the native handlers carry the library's own permission check; the module graph test moved to i-ext as in 0047; e2e cases that depend on another builder of the same step run whole in i-ext; the VoiceOver sentence marked as not measured; the NOTICE bullet names the licence files and no persons.

## Not done

- The scratch directory `/tmp/agide-ext-design` (about 29 MB) of the design step is still there; this review did not create it and did not remove it. This review created no temporary files.
- No probe was run, no app test was run, and nothing in `app/src` was changed.
