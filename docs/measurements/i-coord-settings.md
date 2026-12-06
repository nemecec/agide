# i-coord part 2b: the settings commands and the built-in switch

The commands that the settings section and the pane use to read and change the profile's `coord` settings and to switch a
built-in resource on again (0050 section 14, "The user's settings and built-ins").

## Built

### 1. `coord_settings` and `coord_settings_set`

- Both are in `LEASE_COMMANDS` (`core/coord/commands.ts`), with `ui: {}`, `mcp: false` and a `mcpExempt` reason, and answered by
  `createLeaseHandlers`, whose `userOnly` refuses an agent caller as it does for the other commands of the user. The lease
  handlers and the message handlers are the only handler tables of the user's commands, so the settings commands live in the
  lease table and need no third one.
- `coord_settings_set` takes `coordSettingsSchema` as its input schema (`coordSettingsSetInput` in `schemas.ts`), so the registry
  answers `invalid_input` for a value out of bounds or an unknown key before the handler runs, and nothing is stored. The handler
  merges the given keys into the stored setting (`messages` per key, `trustedSenders` replaced), drops trusted senders whose leaf
  is gone, resolves the settings before and after, and writes and announces only when a resolved value changed. It does not
  parse the merged settings again: the registry checks the input, and a merge of two valid inputs is valid.
- The write goes through `CoordSettingsPort` (`stored`, `write`) in `LeaseHandlerDeps`, in the pattern of
  `ExtensionSettingsPort`; the module builds it over `deps.profile.store.updateSettings(deps.profile.id, { coord })`. The module's
  own prune at a removed subtree uses the same port and announces `coord.settings_changed` with `keys: ['trustedSenders']`.
- A leaf, for the trusted senders: amendment 1 names a sender by its leaf of the tree, and the message service compares the
  sender's `leafId` from the session facts with the list. A trusted entry exists while `tree.get(id)` is a node of kind `leaf`.
  The module's prune at `tree.subtree_removed` uses the same leaf test (`leafExists`), so both paths agree.
- The event `coord.settings_changed { keys }` is a member of `CoordEvent` (`core/coord/types.ts`) and reaches the app bus and
  the renderer through `AppEvent`. `keys` are the top-level names of the resolved settings that changed (`messages` for either
  of its keys); no values.
- What reads the settings: every service reads them through `settings()`, which resolves `deps.profile.settings().coord` at each
  call, so nothing is cached at init and the module re-reads nothing on the event:
  - the disk and Docker poll intervals: `CoordSweep.tick` reads `diskPollSeconds` and `dockerPollSeconds` each second; a shorter
    interval applies at the next tick (its `due` treats a deadline further away than one interval as due), a longer one after
    the deadline that was already set;
  - the wait alert threshold: `CoordAlerts.check` reads `waitAlertMinutes` at each check;
  - the message retention and the switch: `SqliteMessageService` reads `messages.retentionDays` at each prune and
    `messages.enabled` at each send; `createMessageHandlers` reads `messages.enabled` and `waitSeconds` at each call;
  - the message rate and the unread cap are constants of `types.ts` (`MESSAGES_PER_WINDOW`, `UNREAD_PER_RECIPIENT`), not
    settings;
  - `waitSeconds`, `claimSeconds` and `offerMinutes`: `InMemoryLeaseService` reads them at each acquire, offer and sweep;
  - `trustedSenders`: read at each `message_read`;
  - `cliCrossSession`: read before each launch by `main/modules/session.ts` (`i-coord-launch.md`).
- `useCoordPaneData` reads the settings again on `coord.settings_changed`, besides the listener of saves in the same window. A
  save in this window reads them through both; the ticket keeps the newer answer.

### 2. `resource_set_builtin`

- In `LEASE_COMMANDS` with `ui: {}`, `mcp: false` and the reason of the other definition commands. The input schema takes the
  id as `z.enum(BUILTIN_RESOURCES)`, so the registry answers `invalid_input` for an id that is not built in.
- On: when the built-in is on, the handler answers the stored definition as it is, which keeps the user's changes. Otherwise it
  calls `ResourceStore.define` with the input made from `builtinDefinition(id, homeDir, ...)`, so the definition has the
  built-in's defaults; the store gives it the rank after the last one. `homeDir` is a handler dep that the module fills from its
  `io.homeDir`, which the store also uses for `disk-home`.
- Off: when the built-in is on, `ResourceStore.remove`, as `resource_delete`: the store announces `removed`, the module ends its
  leases `resource_removed` with the end notice to the holders, and the measurer drops its figure. It answers `{ removed }`,
  also when the built-in is off already, so the switch is idempotent both ways (`resource_delete` answers `not_found` for a
  definition that is gone).
- `coord.resource_changed` comes from the module's subscription to the store, for the switch on and the switch off; an on while
  on announces nothing.

## Shapes of the commands

Each is a command of the user: `ui: {}`, `mcp: false`, with `mcpExempt`; an agent caller gets `refused`
("<id> is the user's; an agent cannot call it") from the handler, and the registry offers them to no agent.

| Command | Input | Answer | Errors |
|---|---|---|---|
| `coord_settings` | `{}` | `{ settings: CoordSettings }`, resolved (defaults filled in) | `refused` for an agent |
| `coord_settings_set` | `CoordSettingsInput`, checked by `coordSettingsSchema` (every key optional, `messages` `{ retentionDays?, enabled? }`, `trustedSenders` leaf ids) | `{ settings: CoordSettings }`, resolved after the write | `invalid_input` for a value out of bounds or an unknown key, with nothing stored; `refused` for an agent |
| `resource_set_builtin` | `{ resourceId: 'disk-home' \| 'app-agents' \| 'docker-disk', on: boolean }` | on: the `ResourceDefinition` (the stored one when on already); off: `{ removed: resourceId }` (also when off already) | `invalid_input` for an id that is not built in; `refused` for an agent |

Event: `coord.settings_changed { keys: (keyof CoordSettings)[] }`, once per write that changed a resolved value; none when
nothing changed. A switch of a built-in emits `coord.resource_changed { resourceId }`.

## Against the record

- Section 14 has a row for these commands and the event; sections 5.8, 5.9 and 5.11 do not name them.
- Section 5.11 says built-ins "can be switched off and their floor changed, not removed". Off deletes the row, which the store
  reads as off, and the store refuses any change of a built-in's title or measure source. A built-in switched on again has its
  defaults, so a floor changed before is lost. Section 5.2 shows `app-agents` read-only to agents; the user can still switch it
  off and on.

## Mutation entries

The entries of this note are in `scripts/mutation-checks.mjs` under the comment `i-coord settings`. Their names start with `i-coord settings:`, `i-coord builtin:`, `i-coord module:` and `i-coord pane:`, and they run `createLeaseHandlers.test.ts`, `coord.test.ts` or `useCoordPaneData.test.ts`. `pnpm mutation 'i-coord '` runs them with the other i-coord entries. None of their test files lies in the folders whose suites signal process groups (`core/isolation`, `core/review/capture`, `core/swarm`), so they run on the host as well as in a container.

## Coverage

No new source file: the commands, the handlers and the event are in files that have coverage lines already. The new test file
is `src/renderer/panes/coord/useCoordPaneData.test.ts`.

## Gate

| Check | Result |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm parity` | exit 0; `docs/parity.md` has the exempt commands of this part |
| `pnpm check:colours` | exit 0 |
| `hygiene.sh` | exit 0 |
| host vitest of `src/core/coord`, `src/main/modules/coord.test.ts`, `coordFacts.test.ts`, `src/renderer/panes/coord`, `src/renderer/panes/settings` | exit 0 |
| `electron-vite build` | exit 0 |
| hidden e2e `coordination.spec.ts` | exit 0 |

## Open points

- Should `coord_settings_set` keep a key the user set to its default value? Today a write that changes no resolved value stores
  nothing, so an explicit default is not stored; nothing reads the stored form besides the resolution.
- Should the settings Dialog drop its own reload after a save now that the event reaches every window? It is harmless as it is.
