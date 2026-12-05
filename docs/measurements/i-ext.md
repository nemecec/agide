# Extension integration (i-ext)

The integration step of record 0049: the module graph against the real module, the library's `debug`, the mutation entries and coverage lines of the builder steps, and section 12 of the record. The Chrome Web Store download stays on hold (section 13 of the record); no download code was written, and the download commands answer `not_built`.

## Work

- `debug` is a direct dependency of the app at 4.4.3, the version the library resolves, with `@types/debug` 4.1.13 as a development dependency. The lockfile was updated offline and adds only these entries. `library.ts` calls `disable()` on the shared instance right after the library's import and sets `DEBUG` again, because `disable()` deletes it from the environment. `disable()` switches off every namespace of that instance in the main process, those of other packages that write through it included; a package with a copy of `debug` of its own is not reached. The guard against `createRequire` and computed module names holds: both imports name their modules literally. `library.test.ts` checks the order of the steps, that `DEBUG` comes back and is not added when it was absent, the failure paths, that the app and the library resolve the same `debug` file at the pinned version, and, with the real package, that an instance created before `disable()` and one created after it are both off. `NOTICE` already lists `debug` 4.4.3 and `ms`.
- `resolveExtensionSettings` takes a catalog lookup, the program's catalog by default. The handlers resolve over the catalog they are given, which the module gives as the run catalog, and `resolveRunSettings` passes the run catalog's lookup; its copy of `usablePatterns` is gone. The status and the host use one rule, also in hidden runs. The handlers still write the stored entry as it is.
- `extensionsModuleGraph.test.ts` runs the real module on an in-memory database.
- `libraryContract.test.ts` checks `ctx.router.sendEvent` and the broadcasts through it, `ctx.store.getTabById` and `getActiveTabOfCurrentWindow`, the static `handleCRXProtocol` and the exported `setSessionPartitionResolver`.
- A normal run reads no path from an environment variable or a global: `AGIDE_HIDDEN` is a flag, `ELECTRON_RENDERER_URL` is read only when the app is not packaged, the Chrome folder comes from `app.getPath('appData')`, and the test seam's global is written only in hidden runs.
- The status leaves out a blocked row whose host the list allows, so a request under the old list that records a row before the sessions are refreshed does not list it. `browser_extension_set_hosts` also clears such rows with the store's `clearBlocked`, which both stores and the store contract already have, before it writes the settings: a failure in the clearing leaves the settings as they were. The sessions are refreshed after each command that changes what they load, also when it fails (`withSessionRefresh`), so a command that failed after a change, such as a removal whose settings write failed, leaves the sessions matching what it left.
- The renderer's fake backend does the same: its state leaves out such rows, `set_hosts` drops them, and `set_services` and `set_hosts` keep the settings of an extension that was never imported.
- `commands.ts` no longer says that the handlers wait for the builders; `directoryEntry` and the contract's `newPendingRow` are no longer exported, since only their own files use them. Production code imports none of the download pieces (`webStore.ts`, `InMemoryWebStoreDownloader.ts`, `webStoreDownloaderContract.ts`); only the barrel re-exports them, and no production file imports the barrel.
- Record 0049: sections 4.8, 4.9 and 4.14, the tests as built in section 6, and section 12 with the amendments, a table of differences per step and the known limits.

## Mutation entries

The blocks of the five notes are in `scripts/mutation-checks.mjs`, after the existing entries, with the test sets as constants at the top of the file. Names keep the prefix of their step.

Entries not taken, each with the reason:

- `c-ext installer: an older pending version stays` and `c-ext installer: the files of an older pending version stay`: the code moved to `replacePending`; the entries of w-ext-store cover it.
- `c-ext module: the hooks are not set on the views`, `the hooks stay after dispose`, `the commands are not registered`, `the status list is not empty` and `the host has frame permission`: they name the stub module. The i-ext entries below cover the same decisions in the real module.
- `c-ext renderer: the toolbar API is not read`: its text no longer occurs; the entries of w-ext-ui cover the decision.
- `w-ext-host library: DEBUG stays set for the library's import`, `DEBUG is not put back`, `a library that does not load stops the app` and `DEBUG is put back only after an import that worked`: they name the removal of `DEBUG` around the import, which is gone. The new library entries below replace all but the last, which has no replacement, since `DEBUG` is now read and set again around `disable()` only.

Changed entries:

- `redaction: field names not matched`: `from` `return names.some((name) => {`, `to` `return false && names.some((name) => {`.
- `masking-fix: field names ignored in the scan`: `from` `return names.some((name) => (wholeWords.includes(name) ? own.has(name) : label.includes(name)));`, `to` `return false;`.
- `w-ext-store handlers: a change of hosts does not say that the extension changed`: retargeted to the line after the new clearing of blocked rows.
- The entries of the gate's capture check follow the note of w-ext-gate as it stood after its fix round; that builder keeps them current.
- `w-ext-host wiring: the sessions are not brought up to date after a change`, `w-ext-store handlers: the hosts of an extension with no list are empty`, `w-ext-store handlers: the blocked hosts are not shown` and `w-ext-ui fakeBackend: the state lists only the extensions of the test`: retargeted to the changed code, same decision.
- Not taken: `w-ext-host state: a run entry keeps a host pattern that is not canonical`, since its copy of `usablePatterns` is gone; the `c-ext settings` entries cover the one left. The entries of the optional `resolveSettings` dependency, which is gone, are removed with it.

New entries:

| Name | File | From | To | Tests |
|---|---|---|---|---|
| `w-ext-host library: the library's debug output stays on` | `library.ts` | `    (await options.importDebug()).default.disable();\n` | empty | `library.test.ts` |
| `w-ext-host library: DEBUG is not set again after disable() deleted it` | `library.ts` | `    if (variable !== undefined) options.env['DEBUG'] = variable;\n` | empty | `library.test.ts` |
| `w-ext-host library: the library loads when debug cannot be switched off` | `library.ts` | `    (await options.importDebug()).default.disable();` | `    await options.importDebug().then((debug) => debug.default.disable(), () => undefined);` | `library.test.ts` |
| `w-ext-host library: a library that does not load stops the app` | `library.ts` | the `catch` block that logs and returns `undefined` | `  } finally {\n  }` | `library.test.ts` |
| `i-ext module: the hooks are not set on the views` | `main/modules/extensions.ts` | `  ctx.browserViews?.setExtensionHooks?.(hooks);\n` | empty | graph and module tests |
| `i-ext module: the hooks stay at dispose` | `main/modules/extensions.ts` | `      ctx.browserViews?.setExtensionHooks?.(SHUTDOWN_HOOKS);\n` | empty | graph and module tests |
| `i-ext module: the commands are not registered` | `main/modules/extensions.ts` | `const unregister = registerExtensionCommands(ctx.commands, withSessionRefresh(` | `const unregister = ((_registry: unknown, _handlers: unknown) => () => undefined)(ctx.commands, withSessionRefresh(` | graph and module tests |
| `i-ext module: the status list is empty` | `main/modules/extensions.ts` | `status: handlers.status };` | `status: () => [] };` | graph and module tests |
| `i-ext module: a run without the library allows extension frames` | `main/modules/extensions.ts` | `const hooks: ExtensionSessionHooks = host ?? NO_EXTENSIONS;` | `const hooks: ExtensionSessionHooks = host ?? { ...NO_EXTENSIONS, extensionFrame: () => true };` | graph and module tests |
| `i-ext handlers: the settings resolve over the program catalog only` | `createExtensionHandlers.ts` | `resolveExtensionSettings(deps.settings.stored(), lookup)` | `resolveExtensionSettings(deps.settings.stored())` | handler tests |
| `i-ext handlers: a blocked host the list allows is listed` | `createExtensionHandlers.ts` | `store.blocked(entry.id).filter((row) => !hostAllowed(row.host, allowHosts));` | `store.blocked(entry.id);` | handler tests |
| `i-ext handlers: set_hosts writes the settings before it clears the rows` | `createExtensionHandlers.ts` | the clearing line followed by the `changeEntry` line | the two lines swapped | handler tests |
| `i-ext settings: the given catalog is ignored` | `settings.ts` | `    const catalog = lookup(id);` | `    const catalog = catalogEntry(id);` | `settings.test.ts` |
| `i-ext state: the run settings ignore the run catalog` | `extensionState.ts` | `return resolveExtensionSettings(input, (id) => catalog.get(id));` | `return resolveExtensionSettings(input);` | `extensionState.test.ts` |
| `i-ext wiring: a failed command leaves the sessions as they were` | `commandWiring.ts` | `      try {\n        return await handler(input, ctx);\n      } finally {` | `      const value = await handler(input, ctx);\n      try {\n        return value;\n      } finally {` | `commandWiring.test.ts` |
| `i-ext fakeBackend: the state lists a blocked host the servers allow` | `fakeBackend.ts` | `catalog.map((entry) => listed(` | `catalog.map((entry) => (` | fake backend tests |
| `i-ext fakeBackend: the settings of an extension never imported are lost` | `fakeBackend.ts` | the line of `settle` that adds `neverImported(entry)` | empty | fake backend tests |
| `i-ext handlers: set_hosts keeps the blocked hosts the new list allows` | `createExtensionHandlers.ts` | the line that clears the blocked rows | empty | handler tests |
| `i-ext handlers: set_hosts drops every blocked host` | `createExtensionHandlers.ts` | `if (hostAllowed(row.host, input.allowHosts)) store.clearBlocked(` | `if (true) store.clearBlocked(` | handler tests |
| `i-ext handlers: set_hosts drops the blocked hosts of every extension` | `createExtensionHandlers.ts` | `for (const row of store.blocked(input.extensionId))` | `for (const row of store.blocked())` | handler tests |
| `i-ext fakeBackend: set_hosts keeps the blocked hosts the new servers allow` | `renderer/testing/extensions/fakeBackend.ts` | the `settle` call with the filter of `blocked` | `settle(id, (one) => ({ ...one, allowHosts }));` | fake backend tests |

The exact texts are in the script.

## Mutation sample

Run with `docker-mutate.sh` on the final tree, a sample from each of the five blocks, the changed entries and every new entry. Each was KILLED with a failed assertion in its `Tests` line and no failed suite. Three runs whose `Tests` line the helper's output had cut off were run again with a longer tail and failed on assertions. The capture entries of the gate were run again after its fix round changed the code. After the review fixes, every new or retargeted entry of this note and every `i-ext` and `w-ext-host library` entry was run again on the final tree and was KILLED on an assertion.

## Coverage

`vitest.config.ts` excludes the contract files of `core/browser/extensions` and the fixtures of `install/`, and has thresholds for `core/browser/extensions/**`, `install/**`, `store/**`, `createExtensionHandlers.ts`, `main/browser/extensions/**` and the renderer files of w-ext-ui. Measured on the whole suite with `docker-suite.sh --coverage --coverage.reportOnFailure=true` (the known Linux failures stop the report otherwise); every threshold is under the measured value and the run printed no threshold error.

| Glob, as vitest aggregates it | Statements | Branches | Functions | Lines | Threshold |
|---|---|---|---|---|---|
| `core/browser/extensions/**` (its own files, `install/` and `store/`) | 99.51 | 97.33 | 100 | 99.93 | 98, 96, 99, 99 |
| `core/browser/extensions/install/**` | 100 | 99.14 | 100 | 100 | 99, 98, 99, 99 |
| `core/browser/extensions/store/**` | 99.19 | 94.74 | 100 | 100 | 98, 93, 99, 99 |
| `createExtensionHandlers.ts` | 100 | 100 | 100 | 100 | 99, 99, 99, 99 |
| `main/browser/extensions/**` | 96.56 | 93.22 | 94.32 | 97.89 | 96, 92, 93, 97 |
| the renderer glob of w-ext-ui | 99.29 | 96.60 | 100 | 100 | 98, 95, 99, 99 |

The values are the glob aggregates of the run's `coverage-summary.json`. A threshold that was looser than the measured value minus one point is set to that value, rounded down; the others stay.

`main/modules/extensions.ts` (82.43, 62.96, 67.56, 81.25) stays under the `src/main/modules/**` line, which holds: `createHost` runs only in Electron.

## Verification

| Check | Result |
|---|---|
| Host tests of the changed files | pass |
| `pnpm typecheck` | pass |
| `pnpm parity` | pass; `docs/parity.md` unchanged |
| `pnpm check:colours` | pass |
| Whole suite in the container | only the known Linux failures |
| Mutation sample | every entry KILLED on an assertion |
| `hygiene.sh` | only the `user:pw@` fixtures of the sibling tests |

## Open questions

- `app/README.md`, the real-Claude script (`scripts/e2e-real-extensions.mjs`) and the acceptance checklist (`docs/extension-acceptance.md`) are i-ext's in the record and are not written.
- Two older `w-access` entries list vitest arguments as test files; the script runs them as written.
- The gate's fix round ran while this step merged its block; a later change to the note needs the same merge again.

## Cleanup

The scratch directory `/tmp/agide-i-ext` holds the extraction and merge scripts, the mutation logs, the coverage log and a copy of the script before the merge. It stays for the coordinator.
