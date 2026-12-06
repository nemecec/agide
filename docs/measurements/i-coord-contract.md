# Contract and handler additions for coordination (i-coord, part 2a)

End: 2026-12-06

The muted senders in `message_list`, the parent of a task session for the message scope, and the glyphs of the lease chip.

## Built

### 1. `message_list` with the muted senders

- `core/coord/types.ts`, `MessageService`: `mutedSenders(): readonly SessionId[]`, the senders the user muted, in the order they
  were muted.
- `SqliteMessageService.mutedSenders()`: `SELECT session_id FROM coord_muted_senders ORDER BY rowid` (a second mute keeps the
  first place, as `INSERT OR IGNORE` does).
- `InMemoryMessageService.mutedSenders()`: `[...this.muted]` (a `Set`, insertion order).
- `messageServiceContract.ts`: a case "names the muted senders for the user, in the order they were muted, until they are
  unmuted", and the case "forgets the mute of a removed session" checks that the list is empty.
- `createMessageHandlers.ts`: `message_list` answers `{ messages: messages.list(...), muted: messages.mutedSenders() }`.
- `createMessageHandlers.test.ts`: the reads of `message_list` take `.messages`; a case "names the muted senders beside the
  messages, newest last, until the user unmutes them" (the list names the muted senders, the newest messages for a `limit` stay
  in `seq` order, an unmuted sender goes).

### 2. The parent of a task session

- `core/tasks/TaskStartStore.ts`: migration 3 of module `taskstart`, `ALTER TABLE task_starts ADD COLUMN started_by_session TEXT;`.
  `StartedBy` is `{ kind: 'user' } | { kind: 'agent'; sessionId; spawnDepth }`, so `insert(record, startedBy)` takes the spawn
  depth and the starting session with the kind, and a start by the user carries neither. The column `started_by` holds `user`
  or `agent`. `startedBy(sessionId)` reads the column; rows from before migration 3 and starts by the user answer undefined.
- `core/tasks/TaskStartService.ts`: `AgentStart` carries the caller's session id; `run` writes it for an agent start.
- `core/tasks/types.ts`: `TasksService.startedBy(sessionId): SessionId | undefined`; `main/modules/tasks.ts` passes the store's read.
- `main/modules/coordFacts.ts`: a session that is not a swarm agent gets `parentSessionId` from `tasks.startedBy`; a swarm agent
  keeps its swarm's caller (or none, for a swarm the user started), whatever `task_starts` says. The read runs before the
  existence check, so an unknown session costs what a known one does. It is one indexed read per `session()` call, outside the
  snapshot. A read that throws answers `refused` with the same text as the other reads.
- The rule as built (0050 section 14, "The parent of a task session"): a task session may message the agent session whose
  `task_start` created it, its parent. When that parent is a swarm agent, the swarm agent may not message the session it
  started, since the swarm-agent row of the scope table (section 5.5) lists its swarm's caller, the agents of swarms it started
  and, under `messaging: 'swarm'`, its siblings, but not the sessions it started; it answers through `replyTo` once the task
  session has written to it. A parent that is not a swarm agent reaches the sessions it started, as its row says.
- Tests: `core/tasks/TaskStartStore.test.ts` (the starting session, none for the user and an unknown session, the depth and the
  agent list kept; migration 3 over a version 2 database with an earlier agent row); `main/modules/tasks.test.ts` (an agent start
  through `task_start` records the caller, a start by the user records none); `main/modules/coordFacts.test.ts` (the parent of a
  task session and of a swarm agent; one read for a known and an unknown session; `refused` when the read throws; the scope rule
  through a real `TaskStartStore` and the stored message service from `createMessageService`: before the row exists the task
  session is out of scope of its starter, after it the two reach each other both ways, a third session stays out, and the peers
  of the task session name the starter as `parent`). `FakeCoordWorld` has `parentSessionId`, and the message contract covers the
  `parent` and `child` rows of the rule with it.

### 3. `COORD_ICONS`

- `renderer/ui/icons.ts`: `COORD_ICONS = { holds: Lock 'Holds a lease', waits: Clock 'Waits for a lease', hold: Hand 'Hold for me' }`
  and `CoordIconKind`; no new import or dependency.
- `renderer/panes/tree/LeaseChip.tsx` uses `COORD_ICONS.holds` and `COORD_ICONS.waits`; its test checks the glyph by the
  `lucide-lock` and `lucide-clock` class of the svg, also for "Holds 1, waits".
- The Hold buttons, `coord-hold` in `renderer/panes/coord/ResourceDetail.tsx` and `coord-hold-menu` in
  `renderer/panes/coord/CoordinationPane.tsx`, use `COORD_ICONS.hold`. No test names their glyph.
- `renderer/ui/icons.test.ts`: `COORD_ICONS` joins the groups (glyph, name, unique names), and a case says the lease glyphs differ.
- The `coord` visual phase: `17-coord-resources.png` shows the lock on "Holds 1" and "Holds 1, waits" and the clock on "Waits";
  `17-coord-detail.png` shows the hand on both "Hold for me" buttons.

### 4. The shapes of the message handlers and the fake backend

The renderer reads the muted senders with `readMuted` (`renderer/panes/coord/coordCommands.ts`), which answers the list, or `[]`
when the answer holds none.


| Command | Real handler | `fakeCoordBackend.ts` |
|---|---|---|
| `message_list` (UI) | `{ messages: MessageRecord[], muted: SessionId[] }`: the newest `limit` (default 100, at most 500) of the messages that match `sessionId` (sent or received) and `since`, in `seq` order; `muted` in the order muted | `{ messages, muted }`; reads `limit` only and ignores `sessionId` and `since` |
| `message_list`, `message_mute_sender` (agent) | not offered as MCP tools; the handler refuses a caller that is not the UI (`refused`), as the lease commands of the user do | not modelled |
| `message_mute_sender` (UI) | `{ sessionId, muted }`; a muted sender's `message_send` is `refused` | `{ sessionId, muted }` |

## Where the build differs from the record

| Item | Record | Built | Reason |
|---|---|---|---|
| The read of the muted senders | `MessageService.muted()` | `MessageService.mutedSenders()` | `InMemoryMessageService` has a field `muted`, and the mutation entry `c-coord messages: a muted sender still sends` has `this.muted.has(` as its `from` text; a method of the same name would need the field renamed and that entry changed |
| `TaskStartStore.insert` | write the caller's session id | takes `StartedBy` as a union with the session id and the spawn depth | a start by the user carries neither |
| The task parent read | `startedBy` in `coordFacts.ts` | read on each `session()` call, before the existence check | an unknown and a known session cost the same |

## Mutation entries

The entries of this note are in `scripts/mutation-checks.mjs` under the comment `i-coord contract`. Their names start with `i-coord tasks:`, `i-coord chip:` and `i-coord messages:`, and they name their tests inline. `pnpm mutation 'i-coord '` runs them with the other i-coord entries, and `pnpm mutation 'i-coord tasks|i-coord chip|i-coord messages'` runs only these. None of their test files lies in the folders whose suites signal process groups (`core/isolation`, `core/review/capture`, `core/swarm`), so they run on the host as well as in a container.

## Coverage

No new source file (the new file is a test), so no coverage line.

## Gate

| Command | Result |
|---|---|
| `pnpm typecheck` | exit 0 |
| `pnpm parity` | exit 0, `docs/parity.md` unchanged |
| `pnpm check:colours` | exit 0 |
| `bash hygiene.sh` | exit 0 |
| `pnpm exec electron-vite build` | exit 0 |
| `pnpm visual-check --hidden --only coord` | exit 0 |
| host vitest: `src/core/coord/messages`, `src/renderer/panes/coord`, `src/renderer/panes/tree`, `TaskStartStore.test.ts`, `coordFacts.test.ts`, `main/modules/tasks.test.ts`, `icons.test.ts` | exit 0, no failures |
| container: `src/core/coord/messages src/core/tasks src/main/modules/coordFacts.test.ts src/main/modules/tasks.test.ts src/renderer/panes/tree src/renderer/ui/icons.test.ts` | exit 0, no failures |

## Decision for the user

The alternative to the built rule is to add "the sessions it started" to the swarm-agent row of the scope table, so a swarm
agent and the task session it started reach each other both ways. The built rule keeps swarm agents apart, as the default of
0037 does: the task session reports to its swarm agent and the agent only replies.
