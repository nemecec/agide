# c-access-path: one access request per file of a mount

Started 2026-12-04 21:52:33 UTC. Ended 2026-12-04 22:39 UTC. Fix round 1 started 2026-12-04 22:52:33 UTC and ended 2026-12-04 23:24 UTC.

The step builds the rule of 0044 section 17 (the user's answer N1: each file of a mount gets its own card) on the access contract of 0043 section 4.10. A mount request is keyed by session, action, mount and lexical path. The target id stays the mount id. The path is a field of the target and a column of the request table; it is in no target id, item payload or dedupe key in clear.

## What changed, by part of the table in section 17

| Part | Change | Files |
|---|---|---|
| Target | `AccessTarget.path?` for mounts; `accessPathOf` reads it (`''` for a note and for the root); `keyedTarget` gives a mount target its path and a note target none (the in-memory broker keys its rows with it; the SQLite broker needs no call, since the store writes the path by kind and reads it back by kind) | `core/access/types.ts` |
| Path form | the lexical form from `mountPathSegments` joined by `/`, with the spelling of each name as the tool had it (the composed and the decomposed spelling of a name are two paths); `''` for the root of a directory mount and for the file of a one-file mount; a path the lexical rules refuse keeps its own form | `core/mounts/mountAccess.ts` (`requestPath`, `targetOf(mount, path)`) |
| Storage | column `access_requests.target_path TEXT NOT NULL DEFAULT ''` and index `access_requests_open (session_id, action, target_id, target_path, state)`, edited into migration 1 of module `access`; the stored input keeps the tool's own `path`; a row without a path reads as `''` | `core/access/accessMigrations.ts`, `core/access/AccessRequestStore.ts` |
| Join | session, action, mount id and path in both brokers and in the mount handlers; the same path with the same input joins; the same path with another input is refused while the first is open, with the id of the open request | `core/access/InMemoryAccessBroker.ts`, `core/access/SqliteAccessBroker.ts`, `core/access/accessKey.ts` (`sameStoredInput`), `core/mounts/createMountHandlers.ts` (`openKey`, `refuseOtherOpen`) |
| Grants and quiet denies | keyed by path; "for this session" on a read or write card covers that path; the in-memory broker uses `AccessGrants` as the SQLite broker does, so the key rule exists once; the switch to read-only and `mount_set_agent_access` revoke every path of the mount, each grant by its own path, so a quiet deny survives the switch off of reads; "Always" on a read card still sets the mount's agent access; `withdrawTarget(mountId)` ends every path | `core/access/AccessGrants.ts`, both brokers, `core/mounts/createMountHandlers.ts` |
| Revoke | `AccessBroker.revoke` and `access_grant_revoke` take an optional `path`; without it every grant of the session, action and mount ends; the command reports whether a grant ended | `core/access/types.ts`, `core/access/accessCommands.ts`, `core/access/createAccessHandlers.ts`, both brokers |
| Items | messages "asks to read a file in a mount", "asks to list a folder of a mount" (through the optional `itemText` of the action handler, which the mount read handler sets for `mount_list_dir`) and "asks to write a file in a mount"; dedupe key `access:<sessionId>:<action>:<mountId>:<first 16 hex of the SHA-256 of the path>` for mounts, notes keep their key; the payload stays `{ action, targetKind, targetId }`; `detail.path` carries the path | `core/access/types.ts`, `core/access/accessKey.ts`, `core/mounts/mountAccess.ts`, both brokers |
| Card text | the card's title, session hint and quiet-deny hint name a path | `core/access/accessCard.ts` |
| Limits | open and window limits stay per request; the `limit_reached` text for an open limit of a mount read names the way out | `core/access/types.ts` (`accessOpenLimitText`) |
| Grants chip | a mount grant lists its path as escaped text (a React text node, `plainText`); a revoke from the chip names the path | `renderer/panes/session/AccessGrantsChip.tsx` |
| Records | 0043 and 0044 describe the rule as it is | `docs/decisions/0043-milestone-6-architecture-and-contracts.md`, `docs/decisions/0044-notes-and-mounts-architecture-and-contracts.md` |

The decision on where to refuse the same path with another input: the brokers refuse it, so one contract case holds both implementations to it, and the mount handlers keep their own refusal before the broker call because it carries the id of the open request in the error details and writes the observation log entry.

## Contract cases and where they are

`core/access/accessBrokerContract.ts`, run by `InMemoryAccessBroker.test.ts` and by `SqliteAccessBroker.test.ts`:

- describe "one request per file of a mount": two files give two requests, two items and two decisions; the same path and input joins; the same path with another input is refused while open, for `mount.read` and for `mount.write`, and a key that one input has and the other lacks counts as another input; a session grant for one path lets that path through and asks for another, for both actions; the grants of two paths stay apart and are both listed; a denied read quiets that path only; a session grant and a quiet deny of two paths stand side by side; `withdrawTarget` ends the requests and the grants of every path and leaves another mount alone; revoke with a path ends one grant, without a path every grant of the session, action and mount, a quiet deny included; grant listeners hear a revoke that ends a grant and no other; a mount request raised without a path reads as `''` and a note request has no path; a note target that carries a path is keyed as the note; `detail.path` and the path the owner sees.
- describe "the request and its item": the dedupe key of a mount request ends with the hash of the path and the path is nowhere else in the item; a note request keeps its key; the owner's item text hook and the sentence of the action without one; a note change with another input still joins.
- describe "limits of a session over the files of a mount": each file counts as one open request and as one new request in the window; the limit text of a mount read names the way out and the text of other actions is plain.

Other tests of the step:

- `core/access/AccessGrants.test.ts`: the key with path, replace by key, revoke with and without path, end of a target and of a session.
- `core/access/accessMigrations.test.ts`: the column is not null with the default `''`, and the index has the path column.
- `core/access/SqliteAccessBroker.test.ts`, describe "SqliteAccessBroker and the path of a mount request": a row without `target_path` reads as `''`; the path survives a restart and the request joins; the stored input keeps the tool's own text after a restart and another input is refused.
- `core/access/createAccessHandlers.test.ts`, describe "access_grant_revoke over the files of a mount": revoke by path, no grant for a path that holds none, revoke of every path, the empty path, and the schema (not text, too long, unknown key).
- `core/access/accessCard.test.ts`: the new texts.
- `core/mounts/mountAccess.test.ts` (new): `requestPath` (dots, doubled and trailing separators, the spelling of a name kept so the two Unicode spellings are two keys, a refused path), `targetOf`, `itemText`.
- `core/mounts/createMountHandlers.test.ts`, describe "a session with several files of a mount": a request per file for read, list and write; joins; the lexical key; the composed and the decomposed spelling of a name as two requests and two grants; grants and quiet denies per path; a write to another file with a wrong hash raises its own request while a read grant covers one file; the card of a read, a listing and a write shows the lexical path (`public/x/../../private/pay.md` shows `private/pay.md`), also for a mount that is gone; the switch off keeps a quiet deny and ends the allows; "Always" sets the mount's access; `detail.path`; the limit text; the fallback revoke of every write grant.
- `main/modules/mountsModule.test.ts`: the removal of a mount withdraws the requests of every path.
- `renderer/panes/session/AccessGrantsChip.test.ts`: the path row, revoke with the path, the root, and escaped path text (a bidi override and a bell built at run time, no element made from agent text).

## Fix round 1

The independent review of the step found no major issue. The items it gave and what was done:

1. The path key no longer folds names to NFC. The composed and the decomposed spelling of a name are two keys (two requests, two grants), because a volume can keep them apart and a key must never be coarser than the file. `requestPath` has no `normalize`; the doc comment of `AccessTarget.path`, 0043 (the amendment of 2026-12-04) and 0044 section 17 (the type comment, the per-path path in the card row, condition 4) say so. The tests that expected folding are replaced by tests that the two spellings are two keys.
2. `detail.path` of a mount request is `request.target.path`, the lexical path the grant covers, not the raw `input.path`; the read, list and write cards and the write card of a gone mount use it. `AccessRequestActions.tsx` needed no change, and the e2e spec `accessRequests.spec.ts` sets its own detail through the hook.
3. A test for the per-path `mayRead` of `mount_write`: with a read grant for `a.md`, a write to `b.md` with a wrong hash or with `expectedSha256` null raises a request for `b.md`, while a write to `a.md` meets the conflict first.
4. The SQLite broker no longer calls `keyedTarget`: its store writes the path by kind and reads the target back by kind, so the call changed nothing there. The in-memory broker keeps it. The SQLite entries of the mutation list now name `target` where they named `keyed`.
5. 0043 flow step 3 and the amendment give the item payload as `{ action, targetKind, targetId }` and say the request id is the id of the item.
6. 0044 section 17 has condition 5, the accepted limit of the 16 hex characters of the dedupe key: two paths with the same prefix can be found offline with about 2^32 hash evaluations, the second item then replaces the first request's item, and only that agent's own requests are affected.
7. With folding gone the key is never longer than the tool path. The path cap of `access_grant_revoke` and the cap of the tool paths are both 4096 (`core/mounts/schemas.ts`); a test revokes a grant of a path of 4096 characters and an entry checks the cap. The repo has no helper to shorten long text in a chip (the CSS ellipsis of other components is per component), so the chip keeps its escaped text and no title attribute.

Mutation entries of this round: the entry "the request path is not NFC" is replaced by "the request path is folded to NFC", which re-adds `.normalize('NFC')`; the four SQLite entries and one replacement entry whose `from` text named `keyed` now name `target`; new entries cover the card path in each of its three returns (read, write with a diff, write without a diff) and the card of a gone mount, the `mayRead` rule of `mount_write`, and the path cap of the revoke command. The first full run left one entry alive, the write card without a diff showing the raw path; the disk test of the handlers now asks for `outlink/./extra/../new.txt` and expects the lexical path `outlink/new.txt`, and the entry was run again. All entries ended KILLED in a full rerun, the 86 other entries of `scripts/mutation-checks.mjs` that match files of the step included.

## Mutation entries

Each entry ran in the Linux container with `docker-mutate.sh <file> <from> <to> <tests>` on a copy of the tree. The first run left two entries alive (two stored inputs that differ only in a key of the second; a note target that carries a path). Each got a contract case and was run again. Every entry below ends KILLED, in the first run and again after the fix round.

The entries marked "replaces" stand in for entries of `scripts/mutation-checks.mjs` whose `from` text no longer occurs in the file after this step. The entries of that script that still match files of this step were also run and all ended KILLED.

```text
name: c-access-path: a second file of a mount joins the open request of the first (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from:  && accessPathOf(row.target) === path)
to: )
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: a mount request joins an open request with another input (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from: held !== undefined && keyed.kind === 'mount' && !sameStoredInput(held.input, input)
to: false
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: a note request is refused for another input (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from: held !== undefined && keyed.kind === 'mount' && !sameStoredInput(held.input, input)
to: held !== undefined && !sameStoredInput(held.input, input)
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: the check ignores the path (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from: this.grantStore.find(sessionId, action, target.id, accessPathOf(target))
to: this.grantStore.find(sessionId, action, target.id)
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: a revoke never uses its path (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from: grant.targetId, grant.path);
to: grant.targetId);
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: withdrawTarget ends the request of the root only (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from: if (row.target.id === targetId && row.state === 'pending')
to: if (row.target.id === targetId && accessPathOf(row.target) === '' && row.state === 'pending')
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: the item text hook is ignored (in memory)
file: app/src/core/access/InMemoryAccessBroker.ts
from: handler.itemText?.(input) ?? ACCESS_ITEM_TEXT[handler.action]
to: ACCESS_ITEM_TEXT[handler.action]
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: the dedupe key does not hold the path
file: app/src/core/access/accessKey.ts
from: .update(accessPathOf(target))
to: .update('')
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a note dedupe key holds a path hash
file: app/src/core/access/accessKey.ts
from: if (target.kind !== 'mount') return base;
to: (removed)
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the dedupe key of a mount has no path part
file: app/src/core/access/accessKey.ts
from: .update(accessPathOf(target)).digest('hex').slice(0, 16)
to: .update(accessPathOf(target)).digest('hex').slice(0, 0)
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: two stored inputs differing only in a key of the second are the same
file: app/src/core/access/accessKey.ts
from: new Set([...Object.keys(a), ...Object.keys(b)])
to: new Set(Object.keys(a))
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the limit text of mount reads is the short one
file: app/src/core/access/types.ts
from: ? `At most ${ACCESS_OPEN_PER_SESSION} access requests
to: ? `at most ${ACCESS_OPEN_PER_SESSION} access requests
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the limit text of other actions is the mount text
file: app/src/core/access/types.ts
from: : `at most ${ACCESS_OPEN_PER_SESSION} access requests of a session stay open`;
to: : `At most ${ACCESS_OPEN_PER_SESSION} access requests of a session stay open. Wait with access_request_result, or ask the user to let agents read this mount (Always on a card, or the mount's settings).`;
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a keyed mount target loses its path
file: app/src/core/access/types.ts
from: path: accessPathOf(target) } : { kind: 'note'
to: path: '' } : { kind: 'note'
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a note target with a path is keyed by it
file: app/src/core/access/types.ts
from: (target.kind === 'mount' ? (target.path ?? '') : '')
to: (target.path ?? '')
tests: app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts, app/src/core/access/AccessGrants.test.ts, app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a grant is found without its path
file: app/src/core/access/AccessGrants.ts
from: grant.target.id === targetId && accessPathOf(grant.target) === path);
to: grant.target.id === targetId);
tests: app/src/core/access/AccessGrants.test.ts, app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a grant replaces the grant of another path
file: app/src/core/access/AccessGrants.ts
from: entry.target.id === grant.target.id && accessPathOf(entry.target) === path
to: entry.target.id === grant.target.id
tests: app/src/core/access/AccessGrants.test.ts, app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a revoke with a path ends every path
file: app/src/core/access/AccessGrants.ts
from: (path === undefined || accessPathOf(grant.target) === path)
to: (path === undefined || true)
tests: app/src/core/access/AccessGrants.test.ts, app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a revoke without a path ends the root only
file: app/src/core/access/AccessGrants.ts
from: (path === undefined || accessPathOf(grant.target) === path)
to: (accessPathOf(grant.target) === (path ?? ''))
tests: app/src/core/access/AccessGrants.test.ts, app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the end of a target ends the root only
file: app/src/core/access/AccessGrants.ts
from: this.removeWhere((grant) => grant.target.id === targetId);
to: this.removeWhere((grant) => grant.target.id === targetId && accessPathOf(grant.target) === '');
tests: app/src/core/access/AccessGrants.test.ts, app/src/core/access/InMemoryAccessBroker.test.ts, app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the open request is found by the root only (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: this.store.findOpen(caller.sessionId, action, target.id, accessPathOf(target))
to: this.store.findOpen(caller.sessionId, action, target.id, '')
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a mount request joins an open request with another input (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: open !== undefined && target.kind === 'mount' && !sameStoredInput(open.input, input)
to: false
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a note request is refused for another input (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: open !== undefined && target.kind === 'mount' && !sameStoredInput(open.input, input)
to: open !== undefined && !sameStoredInput(open.input, input)
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the check ignores the path (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: this.grantStore.find(sessionId, action, target.id, accessPathOf(target))
to: this.grantStore.find(sessionId, action, target.id)
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: a revoke never uses its path (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: grant.targetId, grant.path);
to: grant.targetId);
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the item text hook is ignored (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: handler.itemText?.(input) ?? ACCESS_ITEM_TEXT[action]
to: ACCESS_ITEM_TEXT[action]
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: withdrawTarget keeps the grants of the target (sqlite)
file: app/src/core/access/SqliteAccessBroker.ts
from: this.grantStore.endTarget(targetId);
to: (removed)
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the store finds an open request of any path
file: app/src/core/access/AccessRequestStore.ts
from: AND target_id = ? AND target_path = ? AND state = 'pending' ORDER BY created_at LIMIT 1
to: AND target_id = ? AND (target_path = ? OR 1) AND state = 'pending' ORDER BY created_at LIMIT 1
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the store writes no path
file: app/src/core/access/AccessRequestStore.ts
from: accessPathOf(record.target),
to: '',
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the store reads no path
file: app/src/core/access/AccessRequestStore.ts
from: ...(row.target_kind === 'mount' ? { path: row.target_path } : {})
to: ...{}
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the store gives a note a path
file: app/src/core/access/AccessRequestStore.ts
from: row.target_kind === 'mount' ? { path: row.target_path } : {}
to: { path: row.target_path }
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: the path column allows null and has no default
file: app/src/core/access/accessMigrations.ts
from: target_path TEXT NOT NULL DEFAULT '',
to: target_path TEXT,
tests: app/src/core/access/accessMigrations.test.ts
result: KILLED

name: c-access-path: the open index leaves out the path
file: app/src/core/access/accessMigrations.ts
from: (session_id, action, target_id, target_path, state)
to: (session_id, action, target_id, state)
tests: app/src/core/access/accessMigrations.test.ts
result: KILLED

name: c-access-path: the revoke command reports every grant of the mount as held
file: app/src/core/access/createAccessHandlers.ts
from: (path === undefined || accessPathOf(grant.target) === path)
to: true
tests: app/src/core/access/createAccessHandlers.test.ts
result: KILLED

name: c-access-path: the revoke command drops the path
file: app/src/core/access/createAccessHandlers.ts
from: ...(path === undefined ? {} : { path })
to: ...{}
tests: app/src/core/access/createAccessHandlers.test.ts
result: KILLED

name: c-access-path: the revoke command refuses a path
file: app/src/core/access/accessCommands.ts
from: path: z.string().max(4096).optional()
to: path: z.never().optional()
tests: app/src/core/access/createAccessHandlers.test.ts
result: KILLED

name: c-access-path: the revoke command takes a path of any length
file: app/src/core/access/accessCommands.ts
from: path: z.string().max(4096).optional()
to: path: z.string().optional()
tests: app/src/core/access/createAccessHandlers.test.ts
result: KILLED

name: c-access-path: a mount target drops the path of the call
file: app/src/core/mounts/mountAccess.ts
from: path: requestPath(path) })
to: path: '' })
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the request path is folded to NFC
file: app/src/core/mounts/mountAccess.ts
from: return parsed.ok ? parsed.segments.join('/') : path;
to: return (parsed.ok ? parsed.segments.join('/') : path).normalize('NFC');
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the request path is not lexical
file: app/src/core/mounts/mountAccess.ts
from: parsed.ok ? parsed.segments.join('/') : path
to: path
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: a list gets the read text
file: app/src/core/mounts/mountAccess.ts
from: input['tool'] === 'mount_list_dir'
to: false
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the open key of a mount handler has no path
file: app/src/core/mounts/createMountHandlers.ts
from: [sessionId, action, target.id, accessPathOf(target)].join(
to: [sessionId, action, target.id].join(
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the same input does not join in a mount handler
file: app/src/core/mounts/createMountHandlers.ts
from: if (sameStoredInput(held.input, input)) return;
to: (removed)
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: a read is keyed by the root
file: app/src/core/mounts/createMountHandlers.ts
from: const target = targetOf(mount, stored.path);
to: const target = targetOf(mount, '');
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: a write is keyed by the root
file: app/src/core/mounts/createMountHandlers.ts
from: const target = targetOf(mount, input.path);
to: const target = targetOf(mount, '');
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the mount-wide revoke ends every grant of the mount at once
file: app/src/core/mounts/createMountHandlers.ts
from: targetId: mountId, path: accessPathOf(grant.target) });
to: targetId: mountId });
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the chip revokes without the path
file: app/src/renderer/panes/session/AccessGrantsChip.tsx
from: ...(grant.target.kind === 'mount' ? { path: accessPathOf(grant.target) } : {})
to: ...{}
tests: app/src/renderer/panes/session/AccessGrantsChip.test.ts
result: KILLED

name: c-access-path: the chip gives a note a path
file: app/src/renderer/panes/session/AccessGrantsChip.tsx
from: ...(grant.target.kind === 'mount' ? { path: accessPathOf(grant.target) } : {})
to: ...{ path: accessPathOf(grant.target) }
tests: app/src/renderer/panes/session/AccessGrantsChip.test.ts
result: KILLED

name: c-access-path: the chip shows the path unescaped
file: app/src/renderer/panes/session/AccessGrantsChip.tsx
from: {plainText(accessPathOf(grant.target))}</code>
to: {accessPathOf(grant.target)}</code>
tests: app/src/renderer/panes/session/AccessGrantsChip.test.ts
result: KILLED

name: c-access-path: the chip shows no path
file: app/src/renderer/panes/session/AccessGrantsChip.tsx
from: {grant.target.kind === 'mount' && accessPathOf(grant.target) !== '' && (
to: {false && (
tests: app/src/renderer/panes/session/AccessGrantsChip.test.ts
result: KILLED

name: c-access-path: the chip lists the root path as an empty code
file: app/src/renderer/panes/session/AccessGrantsChip.tsx
from: accessPathOf(grant.target) !== '' && (
to: true && (
tests: app/src/renderer/panes/session/AccessGrantsChip.test.ts
result: KILLED

name: c-access-path: the card tells a read grant covers the mount
file: app/src/core/access/accessCard.ts
from: 'Later listings and reads of this path by this session need no card until the session ends.'
to: 'Later listings and reads of this mount by this session need no card until the session ends.'
tests: app/src/core/access/accessCard.test.ts
result: KILLED

name: c-access-path: the read card shows the path as the tool wrote it
file: app/src/core/mounts/mountAccess.ts
from: path: accessPathOf(request.target) }),
to: path: String(request.input['path']) }),
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the write card with a diff shows the path as the tool wrote it
file: app/src/core/mounts/mountAccess.ts
from: return { targetTitle: mount.title, path, diff:
to: return { targetTitle: mount.title, path: input.path, diff:
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the write card without a diff shows the path as the tool wrote it
file: app/src/core/mounts/mountAccess.ts
from: if (preview === undefined) return { targetTitle: mount.title, path };
to: if (preview === undefined) return { targetTitle: mount.title, path: input.path };
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the write card of a gone mount shows the path as the tool wrote it
file: app/src/core/mounts/mountAccess.ts
from: if (mount === undefined) return { targetTitle: '', path };
to: if (mount === undefined) return { targetTitle: '', path: input.path };
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: a read grant of any file lets a write meet the checks of a read
file: app/src/core/mounts/createMountHandlers.ts
from: access.check(caller.sessionId, 'mount.read', target) === 'allow';
to: access.grants(caller.sessionId).some((g) => g.action === 'mount.read' && g.target.id === mount.id && g.effect === 'allow');
tests: app/src/core/mounts/createMountHandlers.test.ts, app/src/core/mounts/createMountHandlers.disk.test.ts, app/src/core/mounts/mountAccess.test.ts
result: KILLED

name: c-access-path: the revoke command takes a path one character shorter than the tools
file: app/src/core/access/accessCommands.ts
from: path: z.string().max(4096).optional()
to: path: z.string().max(4095).optional()
tests: app/src/core/access/createAccessHandlers.test.ts
result: KILLED

name: c-access-path: replaces m6 access: a request joins the open request of another session
file: app/src/core/access/InMemoryAccessBroker.ts
from: row.state === 'pending' && row.sessionId === sessionId && row.action === action && row.target.id === target.id
to: row.state === 'pending' && row.action === action && row.target.id === target.id
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces m6 access: a request joins the open request of another target
file: app/src/core/access/InMemoryAccessBroker.ts
from:  && row.target.id === target.id && accessPathOf(row.target) === path
to:  && accessPathOf(row.target) === path
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces m6 access: a request never joins
file: app/src/core/access/InMemoryAccessBroker.ts
from: const held = this.findOpen(caller.sessionId, action, keyed);
to: const held: Row | undefined = undefined;
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces m6 access: a session grant of one session is honoured for another
file: app/src/core/access/AccessGrants.ts
from: grant.sessionId === sessionId && grant.action === action && grant.target.id === targetId && accessPathOf(grant.target) === path);
to: grant.action === action && grant.target.id === targetId && accessPathOf(grant.target) === path);
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces m6 access: a session grant survives session exit
file: app/src/core/access/AccessGrants.ts
from: this.removeWhere((grant) => grant.sessionId === sessionId);
to: this.removeWhere(() => false);
tests: app/src/core/access/InMemoryAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces w-access: a request joins the open request of another target
file: app/src/core/access/AccessRequestStore.ts
from: AND target_id = ? AND target_path = ? AND state = 'pending' ORDER BY
to: AND (target_id = ? OR 1) AND target_path = ? AND state = 'pending' ORDER BY
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces w-access: a request never joins
file: app/src/core/access/SqliteAccessBroker.ts
from: const open = this.fresh(this.store.findOpen(caller.sessionId, action, target.id, accessPathOf(target)));
to: const open = this.fresh(undefined);
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces w-access: revoke keeps the grant
file: app/src/core/access/SqliteAccessBroker.ts
from: this.grantStore.revoke(grant.sessionId, grant.action, grant.targetId, grant.path);
to: (removed)
tests: app/src/core/access/SqliteAccessBroker.test.ts
result: KILLED

name: c-access-path: replaces w-access: the chip revokes another target
file: app/src/renderer/panes/session/AccessGrantsChip.tsx
from: targetId: grant.target.id,
to: targetId: 'x',
tests: app/src/renderer/panes/session/AccessGrantsChip.test.ts
result: KILLED

name: c-access-path: replaces w-access-fix: revoke finds the grant by action and target only
file: app/src/core/access/AccessGrants.ts
from: grant.sessionId === sessionId && grant.action === action && grant.target.id === targetId && (path === undefined
to: grant.action === action && grant.target.id === targetId && (path === undefined
tests: app/src/core/access/AccessGrants.test.ts
result: KILLED
```

## Checks

- `pnpm typecheck` on the host, from `app/`: passes.
- The own tests on the host, by explicit path: `core/access/` (both brokers with the contract, grants, migrations, card, handlers), `core/mounts/createMountHandlers.test.ts`, `core/mounts/mountAccess.test.ts`, `renderer/panes/session/AccessGrantsChip.test.ts` and `main/modules/accessModule.test.ts` pass.
- The whole suite in the Linux container with `docker-suite.sh`: the failures are the known Linux ones and no others (`agentWritableLaunch`, `hostSpawnSites`, `srtSettings`, `statusLauncher`, `ProcessCheckExecutor`, `ProcessSweep`, `main/modules/review`), and the unhandled watcher errors come from `mountsModule.test.ts` only. The parity test, the inbox card tests and the module tests of access, notes and mounts pass. The full log is in the scratch folder.
- `pnpm check:colours`: no colour literal outside the allowlist.
- `hygiene.sh`: prints nothing for the files of this step.
- Mutation: every entry above ends KILLED.

After fix round 1 the checks ran again with the same results: `pnpm typecheck`; the own tests on the host by path (the files above and `core/mounts/createMountHandlers.disk.test.ts`, which spawns nothing); the whole suite in the container (the same known Linux failures and the same unhandled watcher errors from `mountsModule.test.ts`, nothing else); `pnpm check:colours`; `hygiene.sh` (it prints files of other work in the tree, none of this step); and every mutation entry of the list and the entries of `scripts/mutation-checks.mjs` that match files of the step.

Early in the step four module test files ran on the host by mistake (`m6Modules`, `notesModule`, `mountsModule`, `accessModule`). `m6Modules` starts a fake CLI session and four of its tests failed there, and one test of `notesModule` (a file watch edit) failed; these are host environment failures, and the same files pass in the container. No process was left behind and nothing was run on the host again.

## Files outside the Owns list

None edited. `app/package.json`, `app/pnpm-lock.yaml` (the `electron-chrome-extensions` dependency) and the new folder `app/src/core/browser/extensions/` are in the tree at the end of the step; they are not from this step.

Files that the Owns list names for changes "only as needed" were not changed: `core/notes/noteAccess.ts`, `main/modules/access.ts`, `main/modules/mounts.ts`, `main/modules/notes.ts` and `renderer/panes/inbox/AccessRequestActions.tsx`. The card already shows `detail.path`, and `core/access/accessTestHook.ts` passes a target through unchanged.

## Open questions

1. Where the refusal of the same path with another input lives: in the brokers (chosen, so the contract holds both) and again in the mount handlers (for the request id in the details and the log). The alternative is the handlers alone.
2. The window limit (`too many access requests in a short time`) keeps its plain text for mount reads. Only the open limit names the way out, as the brief says.
3. 0043 section 4.10 describes the item payload as `{ requestId, action, targetKind, targetId }`; the code posts `{ action, targetKind, targetId }` and the request id is the item id, which is not known before the item exists. The step keeps the code and section 17 states the payload as the code has it; 0043 could drop `requestId` from its list.
4. The root of a directory mount and the file of a one-file mount have the path `''`, so the chip lists such a grant with the mount's title and no path.
5. On a volume that ignores case, `Notes.md` and `notes.md` are two keys for one file, and on APFS the two Unicode spellings of a name are (accepted in 0044 section 17, condition 4).
6. The card shows an empty path line for the root of a directory mount (`detail.path` is `''`), as it did before the step. A line such as "the root of the mount" would be a change to `AccessRequestActions.tsx`.
7. A path of 4096 characters without a break can run wider than the grants popover; the chip has no shortening helper to use.

## To do for the coordinator

- Update the entries of `scripts/mutation-checks.mjs` listed in the mutation block as "replaces", and add the other entries of the block. I did not edit the script.
- `docs/parity.md` needs no row: no command was added or removed, and `access_grant_revoke` gained an optional field only.
- The e2e specs are unchanged. `app/e2e/accessRequests.spec.ts` raises mount requests through the test hook with a target without a path, so they are root requests and still pass the broker; a case with two paths of one mount in the real app belongs to the e2e of i-notes.
- `docs/measurements/w-mounts.md` and `docs/measurements/w-access.md` describe one request per mount; they were written before this step and are outside the Owns list.
- The profile database: the migration was edited in place, which holds while no profile database has applied it (0044 section 17, condition 2). Check that on the machines that ran a build with the access module before shipping; otherwise add migration 2 as that section describes.
- Scratch of the step: `/tmp/agide-c-access-path/`.
