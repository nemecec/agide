# 0056 The Jira app: tickets in the inbox

Status: proposed
Date: 2026-12-25
Proposed by: a design agent; reviewed by agents that did not write it (0003). The questions of section 14 wait for the user
Inputs: 0003, 0013, 0021, 0026, 0028, 0033, 0038, 0043, 0050, 0051, 0052, 0053, 0054; the code in `app/src/core/inbox`, `core/tasks`, `core/sessionrefs`, `core/browser`, `core/profile`, `core/isolation`, `core/store`, `core/commands`, `core/quickbar`, `main/modules`, `main/desktop.ts`, `renderer/panes/inbox`, `renderer/dialogs`
Amends: 0033 (sampled catch-up, built-in main-process module and deferred durable activity log).
Builds on: 0033 (apps and routing). 0055 holds the parts both apps use; section 3 names what this one needs from it.

## Context

0033 decides that apps feed the inbox, that the Jira source polls with a JQL search on `updated` and a stored cursor, and that Agide may store a Jira API token per profile. This record makes that buildable.

What it is for: the user learns in Agide that a ticket needs them (a mention, an assignment, a comment on their ticket), sees it at the folder where the work on that ticket happens, and starts or continues that work from there.

Findings in the code (paths relative to `app/src`):

- Tickets are known by key only. `core/tasks/parseSource.ts` reads a key or `https://<site>.atlassian.net/browse/<KEY>`, `core/sessionrefs/extractRefs.ts` finds keys in text, `core/browser/recognize.ts` finds the issue of a tab with its site. Nothing reads a ticket's content: a task started from a key tells the agent to read it with the Atlassian connector (0028 section 12).
- These stores already tie a key to a place in the tree: `task_starts` (`source_kind` `jira`, `source_ref` the key; no foreign key to the tree), `tasks.external_url` (the browse URL, written by `TaskStartService.link` when the site is known), and `session_refs` (0051; no site, relations `created` and `mentioned`).
- An inbox item has the source `app`, a link URL and a dedupe key (`core/inbox/types.ts`). A second post on the key of an open item replaces its message, details and urgency, sets it to `new`, ends a snooze, and leaves its folder and link as they are (`SqliteInboxService.post`). So a low event after a mention takes the mention off the badge.
- `text_author` is `agent`, `app` or `user`, with a CHECK in the table (`core/inbox/inboxMigrations.ts`). No value says that the text comes from outside.
- `inbox_list` is an agent tool and answers the message and details of every item in the agent's folder and below, and its `text` filter searches them (`core/inbox/inboxCommands.ts`). Ticket text put into a task's folder would reach the agent there as plain tool output.
- `ItemCard.tsx` shows an item's URL as text, without a button. `browser_new_tab` opens a URL in a folder and needs one (`main/modules/browser.ts`); `TasksPane.tsx` uses it with `ui_focus_node`. The dialog request `new-task` takes a `source` (`renderer/dialogs/dialogStore.ts`), as the quick bar uses it.
- `InboxNotifier` raises no macOS notification for a `status` item below `high`; `unreadCount` counts every `new` item that is not `low`.
- The app has no secret store and no HTTP client: nothing calls Electron's `safeStorage`, and no module fetches from the network. In Electron 45.3.3 the synchronous `encryptString` and `decryptString` are deprecated in favour of `encryptStringAsync` and `decryptStringAsync` (`electron.d.ts`).
- A session under `srt` may read its own profile's directory but not the `app.db` of any profile (`core/isolation/srtSettings.ts`, `buildSrtSettings`).
- `settings.json` has a strict schema, so an older build refuses a file with a key it does not know (0052, 0053).
- `Desktop.onResume` tells a module that the Mac woke (`main/context.ts`, `main/desktop.ts`).

## Decision

### 1. Summary

- The app reads tickets of one Jira Cloud site per profile and posts to the inbox. It writes nothing to Jira.
- It makes items for mentions, assignments, comments, status changes and new tickets. The user's own changes make none.
- Ticket text appears as plain text on the card and stays out of agent tools.

```mermaid
flowchart TD
  T["Timer, wake from sleep, Check again"] --> S["Search: tickets changed since the cursor"]
  S --> D["Read comments and history of each changed ticket"]
  D --> E["Events: mention, assigned, comment, status, created"]
  E --> F["Jira: deduplicate, place, commit item and checkpoint"]
  F --> C["Card in the inbox"]
  C -->|"Open in Jira"| B["Tab in Agide's browser"]
  C -->|"Go to task"| G["Folder of the running task"]
  C -->|"Start task…"| N["New task dialog, filled with the ticket"]
```

### 2. What it reads

All requests are GET. Those marked V are written from memory: section 12 names what to verify.

| Request | When | Used for |
|---|---|---|
| `https://<site>/_edge/tenant_info`, without a credential (V1) | on connect | the cloud id of the site |
| `/rest/api/3/myself` (V2) | on connect | the account id and the name of the user |
| `/rest/api/3/search/jql` with `maxResults=50` and the fields `summary`, `status`, `assignee`, `reporter`, `creator`, `created`, `updated`, `project` (V3) | every poll | the tickets that changed |
| `/rest/api/3/issue/<id>/comment`, newest first, paged with a bounded page size (V4) | per changed ticket | comments and mentions |
| `/rest/api/3/issue/<id>/changelog`, the newest entries (V4) | per changed ticket | assignments and status changes |
| `/rest/api/3/issue/<id>` with `fields=summary,key` (V12) | per cycle, a bounded queue of tickets with an open item | the key and the summary of a ticket that moved |
| `/rest/api/3/project/search` (V5) | when the user opens the project picker | keys and names of projects |

If the search can carry the comments and the history itself (V4), the two requests per ticket fall away; only `JiraClient` changes.

**The query.** `(<scope>) AND updated >= <from> AND updated <= <through> ORDER BY updated ASC, id ASC`; both bounds belong to the cycle, in the form V3 finds.

- Scope joins `assignee = currentUser()`, `reporter = currentUser()`, `watcher = currentUser()`, `comment ~ currentUser()` (V6) and user-added projects with `OR`.
- Only the app builds JQL; project keys match `core/profile/sessionRefsSettings.ts`.
- **The window.** `from` is the last complete cycle's server time less 10 minutes, at most 14 days back; `windowMinutes` sets it only for a new cycle. The first cycle starts at connect. Pending updates keep the earliest `since` and page progress; later cycles raise `catchupThrough`. After finishing `through`, the issue reads through `catchupThrough` before its row ends.
- The server's `Date` checks local clock error; a too-short window triggers one corrected search. Resumed searches keep their bounds. Pending issues keep their own lower bound even outside the lookback.

**No conditional request.** Jira's search has no `ETag` or `If-Modified-Since` form known to us (V8). The window does that work: a poll without changes is one request with an empty answer.

**How often.** Every 2 minutes by default; the user can choose 1, 2, 5 or 15. Also shortly after the start, on wake from sleep, and on "Check again". Requests run one after the other.

**Sampled present state.** Both sources mirror sampled present state, not an event archive. Jira can omit transitions completed between reads, events outside the initial or bounded lookback, and activity its scope cannot find. This narrows the lossless catch-up promise of 0033; question 3 asks to confirm that limit. The 404 ending and skipped issues below can omit material; the settings count makes skipped issues visible.

**Many changes.**

- A pass has a bounded request budget, stores the unfinished search and per-issue pages, and takes due pending work before a fresh search. Back-off for an issue leaves other work free to proceed.
- A cycle completes when each search page is read and each issue is read or has a `jira_pending` row. That row keeps the issue's lower bound; the cycle checkpoint moves on without passing unread issue material.
- Expired page tokens restart the same bounded search with event deduplication. Malformed pages retain the search continuation.
- A pending row ends on success, on 404 for the issue itself on three tries at least an hour apart, or when the connection ends. The 404 ending closes its open item as `superseded`.
- **What cannot be read at all.** A comment over the traversal limit without a found mention makes a `comment` event with the card text "Agide could not read this comment to its end, so it may mention you". An issue without a usable id is skipped and counted in settings.
- `jira:more` stands while pending rows are older than an hour: `alert`, `low`, "Jira has more news than Agide could read", with a checked search URL. It closes when no such rows remain.

### 3. Shared with the GitHub app

**Slice S, shared contracts and implementation** in 0055 is the prerequisite of J2. Jira uses `SourceItemUpdate`, `EventHold`, `TaskFolderMatch` and `SourceOpenAction` exactly as defined there. `InboxService.updateSourceItem`, `InboxService.moveItem`, `InboxService.holdEvents` and `TasksService.foldersOf(ref)` have the slice S signatures and semantics. Slice S owns both inbox implementations, their contract tests, the task lookup adapter, per-source notification throttles and the card Open action. Source state stays local; `inbox_list` stays unchanged.

Jira owns `JiraClient`, `JiraPoller`, `JiraStore`, extraction, placement and migrations under `core/jira`. It uses the transaction, wait and notification rules of 0055, including `SourceMoves`, `ItemMove` and `SourceMoveHandler`. Reconciliation finds the current item by `jira_subjects.item_id`; `reopen` clears its dedupe key, so lookup never relies on that key. Done between fetch and apply stays Done for recorded source state.

Jira selects `SourceOpenAction.topLevel: choose_folder`. Routing stays source-specific.

This app is a built-in module in the main process. It amends the utility-process framework of 0033 in the same way as GitHub; no shared app module is required. The durable activity log of 0033 is deferred; settings show the last outcome and scheduling state only.

### 4. Sign-in

#### 4.1 The choice

| | Signed-in Jira tab | API token of the user | OAuth app |
|---|---|---|---|
| How | requests with the cookies of the partition `persist:jira` (`core/profile/partition.ts`) | a scoped token that the user creates at Atlassian and pastes | the user approves an app registered at Atlassian |
| Rights | everything the user may do, writes included | user selects read scopes; extra scopes are not verified (V2) | read scopes only |
| Works without attention | until the web session ends; then the user signs in again in a tab | until the token expires, at most a year (V9) | yes, through refresh tokens |
| Set-up for the user | none when a tab is signed in | a few minutes | short, after somebody registered the app |
| Weak point | not a documented interface; turns the user's browsing session into a background credential | a secret to store and to renew | needs a client secret inside a desktop app and a registration that somebody owns (V10) |

0033 decides the API-token direction. Question 1 confirms the scoped-token host, storage and verification details; the app enforces GET only regardless of token scopes. The user's decision of 24 December 2026 (0054 section 13, question 1) is a different case: there a reader takes the text of one tab that the user opened.

#### 4.2 Connect, renew, disconnect

The section "Jira" of Profile settings asks for the site, the e-mail address and the token, and names the scopes to tick: `read:jira-work` and `read:jira-user`.

1. The site becomes `<name>.atlassian.net`; every other host is refused. (`serviceForHost` knows Jira by that suffix only.)
2. The app reads the cloud id, then `myself` with the token.
3. Only when both succeed, it stores the connection and starts at this moment. A failure stores nothing.

Requests with the token go to `https://api.atlassian.com/ex/jira/<cloud id>/…`, the address for scoped tokens (V2). A successful identity call proves access, not absence of additional scopes. The form asks for the listed read scopes and never claims the app verifies read-only rights. `JiraHttp` enforces GET only even if the supplied token also permits writes.

- Each connection has an opaque generation for its site and account. Same-account renewal keeps checkpoints, event ids, mute rows and placement, and replaces the request epoch.
- Connect seals first, checks the generation and request epoch, then synchronously writes the secret, connection and closed items in one transaction. No `await` occurs inside it.
- Disconnect or replacement ends the generation, aborts work and closes its open items as `superseded` with the credential removal or replacement. A replacement gets fresh source state.
- Every fetch captures generation and request epoch; commits check both and disposal state. Serialized commits keep a late connect from undoing disconnect.
- The form links to token revocation.

#### 4.3 The secret store

J1 owns this secret store; slice S has no credential store. A later GitHub token fallback may use it through a separately designed extension.

- `core/secrets` holds a store over a table; `main/secretCipher.ts` implements the cipher with `encryptStringAsync` and `decryptStringAsync`. `core` stays free of Electron.
- The sealed bytes live in `app.db` and not in a file, since a session under `srt` can read the files of its profile's directory but not the database.
- Site, cloud id, account id, e-mail and token are sealed together. A changed database row can therefore not send the token for another site.
- When the system offers no encryption, connect is refused. There is no fallback to plain text.
- A value that cannot be opened counts as signed out. A value opened with `reseal` is written again only if the row holds the bytes that were opened; sealing happens before that synchronous check and write.

### 5. From event to item

**Events.**

| Kind | Made when | Urgency |
|---|---|---|
| `mention` | a new comment holds a mention node with the user's account id | `normal` |
| `assigned` | the history sets the assignee to the user, or somebody else created the ticket with the user as assignee | `normal` |
| `comment` | any other new comment | `normal` on a ticket assigned to or reported by the user, else `low` |
| `status` | the history changes the status | `low` |
| `created` | a new ticket in a project the user added | `low` |

- Within a generation and issue, an event has a stable id: `c:<comment id>`, `h:<history id>:<field>` or `i:<issue id>`. An edited comment keeps its id and makes no second event.
- An event whose author is the user is dropped. A write by an agent through the Atlassian connector carries the user's account, so it is dropped too.
- Mentions are found by account id, never by name. A mention in a ticket's description makes no event.

**The item.** Kind `status`, source `app`, origin `jira:issue`, dedupe key `jira:<generation>:<issue id>`. The issue id stays when a ticket moves to another project (V12). With `status`, `normal` events count on the badge and none raises a macOS notification (question 3).

- Message uses `textAuthor: app` and fixed app words with the checked key: `Mentioned in ABC-123`, `Assigned to ABC-123`, `New comment in ABC-123`, `Status changed in ABC-123`, or `Created ABC-123`, cut to `MESSAGE_MAX`. Details contain only fixed app instructions or are absent.
- Names, summary, comments and old/new status values live in `jira_subjects` and `jira_events`, never in inbox message, details or payload. `jira_subjects` is UI-only; the card labels this material "From Jira" and renders literal text without Markdown, links or images.
- The card shows the latest events, actor, time and bounded comment text from those module tables; a status event shows cleaned old and new values there only.
- Link is built from the stored site and checked key. Payload holds the key, event kinds and placement reason. The module finds identity by item id; a generation belongs to one site and account.
- New activity uses slice S `updateSourceItem` with `mode: activity`: maximum urgency and a snooze preserved for low updates. A key or URL change without activity uses `mode: identity` and preserves state, urgency and snooze. The source refreshes identity for known subjects as well as newly emitted events. Each pass reads at most 10 tickets with an open item, the longest unread first, through `identities`, so a move outside the search scope refreshes identity without an event; refusal leaves that subject pending.

**The folder.** The first line that gives a folder of the tree wins:

1. `TasksService.foldersOf({ sourceKind: 'jira', sourceRef: key })` selects the newest user start with a live folder. Link the live session leaf when present; a deleted session keeps the folder match without a session link.
2. Unsuppressed `session_refs` labels with `addedBy: user`, when their live leaves share a folder. `agent`, `scan` and `pr_link` never place an item by themselves, regardless of relation or `inUserMessage`; unknown values fail closed. Todo URLs and other labels place nothing, and the card does not name them. A label that the user allowed counts as the user's.
3. An explicit project-to-folder rule of the user (J3).
4. The fallback folder explicitly chosen in settings, or top level when none is chosen. The default is none; no folder is created automatically.

An open top-level item is reconsidered on an applied pass and `tasks.started`. An item already in a folder stays there until the user moves it. A move records placement `user` with the item in the same transaction. The card explains the selected rule; deleted folders return items to top level. User task keys and labels lack a site, so a same-key match across sites remains an explicit limitation.

The agent step of 0033 is not part of these slices.

**A click.** A click on the row opens the card, as for every item, and so does a click on a notification.

| Action | Effect |
|---|---|
| Open in Jira | slice S `SourceOpenAction` with `topLevel: choose_folder`; a top-level item offers a folder picker, commits the move and opens only after selection |
| Go to task | `ui_focus_node` on the linked folder; shown in place of "Start task…" when there is one |
| Start task… | opens the dialog `new-task` with the ticket's URL as source and the item's folder as parent. The user chooses the repository and presses Start. The agent gets the key and the fixed instructions of 0028 section 12, no service prose from this app |
| Done, Snooze | as for every item; Jira learns nothing |

### 6. Contracts

Slices in brackets. Paths relative to `app/src`.

```ts
// core/secrets/types.ts [J1]
export type SecretId = 'jira';
export interface SecretCipher {
  available(): Promise<boolean>;
  seal(text: string): Promise<Uint8Array>;
  open(sealed: Uint8Array): Promise<{ readonly text: string; readonly reseal: boolean }>;
}
export interface SealedSecret { readonly bytes: Uint8Array }
export interface SecretStore {
  available(): Promise<boolean>;
  seal(value: string): Promise<SealedSecret>;          // refuses unavailable encryption; writes nothing
  put(id: SecretId, sealed: SealedSecret): void;       // synchronous in caller transaction
  get(id: SecretId): Promise<string | undefined>;       // undefined: missing or not openable
  remove(id: SecretId): void;                          // synchronous in caller transaction
}

// core/jira/types.ts [J1]
export type JiraEventKind = 'mention' | 'assigned' | 'comment' | 'status' | 'created';
export type JiraErrorCode = 'offline' | 'timeout' | 'signed_out' | 'refused' | 'rate_limited' | 'bad_query' | 'not_found' | 'server' | 'bad_answer';
export class JiraError extends Error { readonly code: JiraErrorCode; readonly retryAfterMs?: number }   // fixed app text per code; no URL, header or body

export interface JiraCredential { readonly site: string; readonly cloudId: string; readonly accountId: string; readonly email: string; readonly token: string }  // the sealed value

export interface JiraSettings {
  readonly pollMinutes: 1 | 2 | 5 | 15;          // 2
  readonly projects: readonly string[];          // [J3] at most 20 keys
  readonly kinds: Readonly<Record<JiraEventKind, boolean>>;   // [J3] all on
  readonly fallbackFolderId: NodeId | null;
}
export type JiraState = 'off' | 'ok' | 'offline' | 'waiting' | 'signed_out' | 'refused' | 'bad_settings' | 'failing';
export interface JiraStatus {
  readonly state: JiraState;
  readonly encryption: boolean;
  readonly skippedIssues: number;
  readonly site?: string;
  readonly accountName?: string;                 // UI-only outside text
  readonly lastPollAt?: string;
  readonly nextPollAt?: string;
  readonly settings?: JiraSettings;
}

// core/jira/JiraClient.ts [J1: identify; J2: changes; J3: projects]
/** The only way to the network. It has no method but GET. */
export interface JiraHttp { get(url: URL, headers: Readonly<Record<string, string>>, signal: AbortSignal): Promise<{ readonly status: number; readonly headers: Headers; readonly body: string }> }
export interface JiraClient {
  identify(input: { readonly site: string; readonly email: string; readonly token: string }, signal: AbortSignal): Promise<{ readonly cloudId: string; readonly accountId: string; readonly name: string }>;
  changes(query: { readonly settings: JiraSettings; readonly cycle: JiraCycle }, signal: AbortSignal): Promise<JiraChanges>;
  resume(pending: JiraPending, signal: AbortSignal): Promise<JiraIssueRead>;
  identities(issueIds: readonly string[], signal: AbortSignal): Promise<readonly { id: string; key: string; summary: string }[]>;
  projects(signal: AbortSignal): Promise<readonly { readonly key: string; readonly name: string }[]>;
}
export interface JiraCycle { readonly generation: string; readonly from: string; readonly through: string; readonly pageToken?: string }
export interface JiraPending { readonly generation: string; readonly issueId: string; readonly since: string; readonly through: string; readonly catchupThrough: string; readonly commentsPage?: string; readonly historyPage?: string; readonly reason?: JiraErrorCode; readonly firstPendingAt: string; readonly retryAt?: string; readonly issue404Count: number; readonly lastIssue404At?: string }
export interface JiraIssueRead { readonly issue?: JiraIssue; readonly pending: JiraPending | null }
export interface JiraChanges { readonly issues: readonly JiraIssue[]; readonly pending: readonly JiraPending[]; readonly skippedIssues: number; readonly next: JiraCycle; readonly complete: boolean; readonly serverNow: string }
// pending is a batch of table updates, not a second stored queue; complete covers search pages.
// resume returns pending=null only after catchupThrough; the poller owns 404 counts and endings.
export interface JiraIssue {
  readonly id: string; readonly key: string; readonly summary: string; readonly createdAt: string;
  readonly complete: boolean;
  readonly creator: JiraPerson; readonly assigneeId?: string; readonly reporterId?: string;
  readonly comments: readonly { readonly id: string; readonly at: string; readonly author: JiraPerson; readonly text: string; readonly mentions: readonly string[]; readonly mentionsComplete: boolean }[];
  readonly history: readonly { readonly id: string; readonly at: string; readonly author: JiraPerson; readonly field: 'assignee' | 'status'; readonly from: string; readonly to: string }[];
}
export interface JiraPerson { readonly id?: string; readonly name: string }

// core/jira/events.ts [J2]  pure
export interface JiraEventBase {
  readonly id: string; readonly at: string; readonly urgency: 'low' | 'normal';
  readonly issueId: string; readonly key: string;
  readonly actor: string; readonly summary: string;
}
export type JiraEvent = JiraEventBase & (
  | { readonly kind: 'mention' | 'comment'; readonly text: string; readonly mentionsComplete: boolean }
  | { readonly kind: 'status'; readonly oldStatus: string; readonly newStatus: string }
  | { readonly kind: 'assigned' | 'created' }
);
// Only complete issues advance their per-issue checkpoint; incomplete material stays pending.
export function eventsOf(issue: JiraIssue, me: string, since: string, settings: JiraSettings): JiraEvent[];   // oldest first; `since` is the lower bound of the issue's cycle
export function windowMinutes(cursor: JiraCursor, localNow: Date): number;
export interface JiraCursor { readonly v: 1; readonly localAt: string; readonly serverAt: string }

// core/jira/adfText.ts [J2]  pure
export function adfText(doc: unknown): { readonly text: string; readonly textTruncated: boolean; readonly mentions: readonly string[]; readonly mentionsComplete: boolean };
```

- `adfText` walks Jira's document format (V11): text, line breaks, paragraphs, list items, code blocks, mentions and links as text, media as "[attachment]", unknown nodes through their children.
- Display text stops at 2,000 characters.
- Mention collection continues independently through up to 100,000 nodes with depth at most 50 and within the HTTP body cap.
- Crossing a traversal bound returns `mentionsComplete: false`; a found account id proves a mention, but an absent id never proves no mention after truncation.
- The event says so; absent a found mention it is a `comment` with the warning in section 2, deduplicated by comment id.
- Traversal truncation alone leaves no pending work.
- Tests place a mention beyond the display cap and beyond each traversal bound.

Files: `core/secrets/{types,SqliteSecretStore,MemorySecretStore,index}.ts`; `core/jira/{types,schemas,jql,adfText,events,itemText,FetchJiraHttp,CloudJiraClient,FakeJiraClient,JiraConnectionStore,JiraStore,JiraPoller,place,commands,index}.ts`; `main/secretCipher.ts`, handed over as an optional `secretCipher` of `ModuleContext`; `main/modules/jira.ts`, initialized after `setup`, tree, inbox, tasks and session references; `renderer/panes/settings/JiraSection.tsx` in `SettingsPanel.tsx`.

- `FetchJiraHttp` uses the `fetch` of Node: https only, `redirect: 'error'`, no cookies, 15 s, at most 5 MiB of body.
- It accepts two hosts: `api.atlassian.com`, and the site for `/_edge/tenant_info` without the credential.
- Answers are parsed with zod; unknown keys are dropped and a malformed issue remains pending; an issue without a usable id is skipped and counted.
- A malformed page retains its continuation.

**Tables.** Module `secrets`, version 1, and module `jira`, version 1 (`migrate`, `core/store/Store.ts`):

```sql
CREATE TABLE app_secrets (
  id TEXT PRIMARY KEY CHECK (id IN ('jira')),
  sealed BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE jira_connection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  site TEXT NOT NULL,
  cloud_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_name TEXT NOT NULL CHECK (length(account_name) <= 80),
  settings TEXT NOT NULL CHECK (json_valid(settings)),
  generation TEXT NOT NULL UNIQUE,
  request_epoch TEXT NOT NULL,
  connected_at TEXT NOT NULL
);
```

`c-jira` writes the version 2 and 3 migrations below and the J2 types after J0 answers V3 and V4. All times are UTC text; durations are milliseconds. Event prose columns are nullable so retention can remove text while keeping identities. Source and inbox writes share a transaction. A malformed issue with an id may have a null key; it has no item until the key is valid.

```sql
-- module 'jira', version 2
CREATE TABLE jira_subjects (
  generation TEXT NOT NULL REFERENCES jira_connection(generation) ON DELETE CASCADE,
  issue_id TEXT NOT NULL,
  key TEXT,
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 2000),
  item_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
  placement TEXT NOT NULL DEFAULT 'none' CHECK (placement IN ('task','label','rule','fallback','user','none')),
  completed_through TEXT,
  identity_read_at TEXT,
  PRIMARY KEY (generation, issue_id)
);
CREATE INDEX jira_subjects_item ON jira_subjects(item_id);
CREATE TABLE jira_events (
  generation TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('mention','assigned','comment','status','created')),
  at TEXT NOT NULL,
  urgency TEXT NOT NULL CHECK (urgency IN ('low','normal')),
  key TEXT,
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 2000),
  actor TEXT CHECK (actor IS NULL OR length(actor) <= 80),
  text TEXT CHECK (text IS NULL OR length(text) <= 2000),
  old_status TEXT CHECK (old_status IS NULL OR length(old_status) <= 2000),
  new_status TEXT CHECK (new_status IS NULL OR length(new_status) <= 2000),
  mentions_complete INTEGER CHECK (mentions_complete IN (0,1)),
  PRIMARY KEY (generation, issue_id, event_id),
  FOREIGN KEY (generation, issue_id) REFERENCES jira_subjects(generation, issue_id) ON DELETE CASCADE
);
CREATE TABLE jira_pending (
  generation TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  since TEXT NOT NULL,
  through TEXT NOT NULL,
  catchup_through TEXT NOT NULL,
  comments_page TEXT,
  history_page TEXT,
  reason TEXT,
  first_pending_at TEXT NOT NULL,
  retry_at TEXT,
  issue_404_count INTEGER NOT NULL DEFAULT 0 CHECK (issue_404_count BETWEEN 0 AND 3),
  last_issue_404_at TEXT,
  PRIMARY KEY (generation, issue_id),
  FOREIGN KEY (generation, issue_id) REFERENCES jira_subjects(generation, issue_id) ON DELETE CASCADE
);
CREATE TABLE jira_reads (
  generation TEXT PRIMARY KEY REFERENCES jira_connection(generation) ON DELETE CASCADE,
  cursor TEXT CHECK (cursor IS NULL OR json_valid(cursor)),
  cycle TEXT CHECK (cycle IS NULL OR json_valid(cycle)),
  wait_until TEXT,
  wait_observed_at TEXT,
  wait_duration_ms INTEGER CHECK (wait_duration_ms >= 0),
  failure_code TEXT,
  failing_since TEXT,
  skipped_issues INTEGER NOT NULL DEFAULT 0 CHECK (skipped_issues >= 0)
);
-- module 'jira', version 3
CREATE TABLE jira_rules (
  generation TEXT NOT NULL REFERENCES jira_connection(generation) ON DELETE CASCADE,
  project_key TEXT NOT NULL,
  folder_id TEXT NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
  PRIMARY KEY (generation, project_key)
);
CREATE TABLE jira_muted (
  generation TEXT NOT NULL REFERENCES jira_connection(generation) ON DELETE CASCADE,
  issue_id TEXT NOT NULL,
  key TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (generation, issue_id)
);
CREATE TABLE jira_projects (
  generation TEXT NOT NULL REFERENCES jira_connection(generation) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) <= 80),
  PRIMARY KEY (generation, key)
);
```

- Event identities survive for the lookback plus overlap and while a pending issue can replay them; incomplete work prevents their purge.
- UI event text follows `inbox.retentionDays`, with identity tombstones retained independently when needed for deduplication.
- Subject prose remains while its item is retained and is removed with it.
- Ended generations delete prose and source rows after superseding their open items; late writes are refused.
- No shared cursor or event table exists.

```ts
export interface JiraSubjectView {
  readonly itemId: string; readonly key: string; readonly summary: string;
  readonly events: readonly JiraEvent[]; readonly incomplete: boolean;
  readonly placement: 'task' | 'label' | 'rule' | 'fallback' | 'user' | 'none';
}
```

`jira_projects` caches cleaned names for the UI-only picker; disconnect clears it. All service prose, including the account name, stays in module tables and UI responses; events omit it.

**Commands.** Settings of a later slice keep their default until then. All commands have `ui: {}`, `mcp: false` and the `mcpExempt` reason "The connection holds a credential of the user.":

| Id | Input | Result |
|---|---|---|
| `jira_status` [J1] | none | `JiraStatus` |
| `jira_connect` [J1] | `{ site, email, token, fallbackFolder: { id } \| { newTitle } \| null }` | `JiraStatus`; the token is in no answer, error or event |
| `jira_refresh` [J1] | none | `JiraStatus`; checks identity once in J1, runs a poll from J2, keeps server waits |
| `jira_subjects` [J2] | `{ itemIds: readonly string[] }`, bounded like `github_subjects` | `{ subjects: readonly JiraSubjectView[] }`; current generation only |
| `jira_rule_set` [J3] | `{ projectKey, folderId }` | validated stored rule |
| `jira_rule_remove` [J3] | `{ projectKey }` | `{ removed: boolean }` |
| `jira_disconnect` [J1] | none | `JiraStatus` |
| `jira_settings_set` [J1] | any subset of `JiraSettings` | `JiraStatus` |
| `jira_projects` [J3] | none | `{ projects, suggested }`; `suggested` are the keys of `sessionrefs.jiraProjectKeys` |
| `jira_rules` [J3] | `{}` | `{ rules: readonly { projectKey: string; folderId: NodeId }[]; muted: readonly { issueId: string; key: string }[] }`, current generation |
| `jira_mute` [J3] | `{ issueId, muted }` | stops items for one ticket |

**Event.** `jira.changed { status: Omit<JiraStatus, 'accountName'> }`, in the `AppEvent` union. Every bus event reaches the renderer, so it carries no token, e-mail address or ticket text.

### 7. Never

- Write to Jira: `JiraHttp` has no other method than GET, regardless of extra token scopes. Writes by agents keep going through the connector and the classes `jira.comment`, `jira.edit` and `jira.create` (`core/permissions/classTable.ts`).
- Start a session, a task, a model run or a download because of an event.
- Give ticket text to an agent, a model or a prompt. Slice J4 would give it to a reader without tools, if the user agrees (question 4).
- Send the token to a host other than `api.atlassian.com`, or put it in a log, an error, an event or the environment of a session.
- Load a picture, an attachment or a link from a ticket.
- Use the cookies of the user's Jira tab.
- Read or show anything of another profile. Each profile has its own process, database, connection and token (0022).

### 8. Limits and failures

| Case | What the app does |
|---|---|
| No network, timeout | state `offline`; no item; the next poll resumes pending work within the sampled-state limit |
| Wake from sleep | a poll soon after the wake, once the network had a moment |
| Closed app | resumes pending work; new searches use the bounded lookback, with omissions stated |
| 401 | state `signed_out`; polling stops; one normal `failure` item "Sign in to Jira again", origin `jira:connection`, with the way to Profile settings in its details. As a `failure` it raises a macOS notification. A successful connect resolves it with `acted` |
| 403 | state `refused`; polling stops; the same item with the text that the site or an administrator refused the token. After a 401 or a 403 "Check again" tries once |
| 429 | state `waiting`; the time of `Retry-After` (V8), else back-off from 1 minute to 1 hour |
| 5xx, unreadable answer | state `failing`; the same back-off; one `alert`, `low`, "Agide could not read Jira for an hour", after an hour without success; success closes it |
| 400 on the search | state `bad_settings`; most likely a project the user cannot see (V5); the settings section names the projects |
| 403 or 404 on one ticket's comments or history | the issue stays pending under section 2; only 404 on the issue itself counts toward its ending |
| Any other failure within a poll | the affected issue enters `jira_pending`; malformed search pages keep the continuation |

A pending issue ends on a successful read, on 404 for the issue itself on three tries at least an hour apart (closing its open item as `superseded`), or on connection end. Comments/history failures trigger an issue read to distinguish these cases; a 403 does not prove deletion. Page progress persists across passes. Waits follow 0055 section 7, including its restart clock limit.

### 9. Slices

| Slice | Content | Needs |
|---|---|---|
| J0 | The script `scripts/jira-check.mjs`, run by the user: it asks for the token without echo and keeps it nowhere, sends GET requests only, and prints shapes, counts and header names, no text. Answers section 12 | question 1 |
| J1 | Secret store, client with `identify`, connection store, the commands of J1, the settings section. The user can connect and see the state | J0 for V1 and V2; required cipher verification from V13 |
| J2 | `changes`, `adfText`, `eventsOf`, JiraStore, JiraPoller, placement, UI-only subject views, card actions and labels, item text and failures | J1; slice S |
| J3 | Projects with the picker, switches per event kind, mute a ticket, leave out changes by automation accounts (V11) | J2 |
| J4 | The ticket as material of the reader `triage` without an open tab. `reader_runs` accepting `jira` is schema capacity, not implemented fetching (0054 section 6.3) | J2; slice 2 of 0054; question 4 |

Not planned here: writing to Jira, several sites, Jira Data Center, an agent that routes, ticket fields in the tree. Each needs its own decision.

### 10. Builder tasks

| Task | Owns | Must not edit |
|---|---|---|
| `c-jira` (contracts, J1–J3) | the types, schemas, migrations, command table with handlers that answer `not_built`, `FakeJiraClient`, `MemorySecretStore`, the module stub and its place in `main/modules.ts`, `main/context.ts` and `core/events/index.ts`, `docs/parity.md` | `core/inbox` |
| `w-jira-connect` (J1) | `core/secrets`, `main/secretCipher.ts`, `FetchJiraHttp`, `CloudJiraClient.identify`, `JiraConnectionStore`, the handlers of J1 | renderer |
| `w-jira-settings` (J1) | `JiraSection.tsx` and its place in `SettingsPanel.tsx`, README | core, main |
| `w-jira-events` (J2) | `jql.ts`, `adfText.ts`, `events.ts`, `itemText.ts`, `CloudJiraClient.changes`, `CloudJiraClient.identities`, `CloudJiraClient.resume`, `JiraStore.ts`, `JiraPoller.ts`, `place.ts`, source move handler with its checkpoint and module wiring | slice S owner files |
| `w-jira-card` (J2) | `renderer/panes/inbox/JiraItemActions.tsx`, `JiraItemText.tsx`, UI store, `ItemCard.tsx` integration; From Jira label, slice S Open policy, UI calls to the source move handler | shared service contracts |
| `w-jira-controls` (J3) | project picker, rules, mute tables, handlers and tests | slice S owner files |
| `w-jira-assistant` (J2) | 0054 known-reference projection tests after `w-title-sources`: hostile tab titles, task starts, Capture as note, fixed notification titles, UI-only names and summary search isolation; Jira stays an `other` fact without service text | ordinary agent tools |
| `c-jira-reader` and `w-jira-reader` (J4) | material contract below, authorized fetch adapter and 0054 reader integration tests | ordinary agent tools |

J1 includes `main/secretCipher.ts` verification of unavailable encryption, sealed-value round trips, unreadable values and resealing with the installed Electron API; platform claims wait for V13. No token connects before those checks pass.

- J4 defines `JiraMaterialRequest { generation: string; issueId: string; readerRunId: string }` and `JiraMaterialResult = { kind: 'ok'; text: string; truncated: boolean } | { kind: 'error'; code: 'not_authorized' | 'signed_out' | 'refused' | 'not_found' | 'too_large' | 'unavailable' }` in `core/jira/readerMaterial.ts`.
- `readJiraMaterial(request, signal): Promise<JiraMaterialResult>` is an internal adapter, not an agent command.
- The reader broker verifies a user-authorized 0054 triage run, its reference scope and current generation before fetching and before delivery.
- It uses GET for the issue description and paged comments, the client host/body/time limits, bounded display extraction and the 0054 reader input budget, with truncation explicit.
- It follows no attachments or links, exposes no raw failure bodies or credential, and delivers untrusted material only to the reader without tools.
- Failure codes map into the reader-run outcome; no ordinary assistant or inbox tool receives the text.
- J4 waits for question 4 and 0054 slice 2.

A fresh read-only reviewer reads each slice before the next starts (0042).

### 11. Tests

Fixtures are written by hand with invented names. No test reaches Atlassian. Tokens in tests are derived at run time from a hash.

- **Secrets**: contract suite over both stores with a fake cipher; no encryption refuses; a value that does not open reads as missing; `reseal` writes again; the row does not hold the plain text; disconnect during initial sealing or resealing leaves no row.
- **Connection**: each refused site form (another suffix, a user part, a port, an IP address, `atlassian.net` as a prefix); nothing stored when either request fails; the same account keeps checkpoints with a fresh request epoch; replacement supersedes old items and isolates event ids, placement and mute rows; simultaneous connect/disconnect, disposal and late answers cannot revive a generation; the token is in no result, error, event or log line, for a good, a refused and an invalid input.
- **Http**, against a server on the loopback interface with the host check replaced: a redirect fails; the credential is absent on `tenant_info`; the size and time limits; every other host is refused before a request leaves.
- **Events**, table-driven: mention after the display cap; traversal truncation emits one comment event with the warning; cleaned old/new status values appear only on the card; each kind; own changes dropped; mention by id and not by an equal name; created with me as assignee gives `assigned` once; an edited comment; events before the window; urgency by assignee and reporter.
- **Window**: sleep, a closed app, the 14-day cap, a local clock set back and forward with the second search.
- **Source** with `FakeJiraClient`: a partial issue remains pending and replay produces each event once; failures between item and checkpoint writes roll back without events; Done between fetch and apply stays Done; sustained overflow, malformed pages, temporary history refusal and pending work beyond the lookback; a deleted ticket does not stop another ticket's mention or grow the next cycle's window; a moved ticket keeps its item and shows the new key; reopened items are found by item id; each failure code gives the state and item of section 8, and success resolves the item.
- **Untrusted text**: a ticket with HTML, Markdown links, ANSI and bidi characters, `@` paths and instructions in summary, names, status and comment. The card shows it literally, without a link element or a request. With the item in a task's folder, automatic polling exposes none of it through `inbox_list` and creates no browser tab; after a user opens a tab, ordinary browser observation rules apply, and inbox text search cannot match the stored summary.
- **End to end**, hidden: connect through a fake client, one mention arrives in the folder of the task with that key, "Go to task" focuses it, "Start task…" on another ticket opens the dialog with the source and creates nothing.
- **Mutations**: the own-author filter, the mention by id, the lower limit of the window, `redirect`, the host check, the sealed site, the cursor kept on failure.

### 12. To verify before the build

| Id | What to verify | Decides |
|---|---|---|
| V1 | `GET https://<site>.atlassian.net/_edge/tenant_info` answers `{ cloudId }` without a sign-in | how connect finds the cloud id; else the user pastes it |
| V2 | A scoped API token works with basic authentication (`email:token`) at `https://api.atlassian.com/ex/jira/<cloudId>/rest/api/3/…`; `read:jira-work` and `read:jira-user` cover every request of section 2; the listed read scopes suffice; successful identity lookup does not prove that other scopes are absent | the credential and its host |
| V3 | `GET /rest/api/3/search/jql` exists beside the POST form; its parameters `jql`, `fields`, `expand`, `maxResults`, `nextPageToken`; how the answer says that more results exist; whether `Date` is in the answer; stable lower/upper server-time bounds with the form, the time zone and the precision of an absolute time in JQL, oldest-first paging with tie order and continuation expiry | the search; with a POST form only, this slice is blocked for a revised decision; `JiraHttp` stays GET-only |
| V4 | Whether that search can return the newest comments (`fields=comment`) and the history (`expand=changelog`), and how many; else the order and paging of `/comment` (`orderBy=-created`) and `/changelog`; an edited comment keeps its id | one request per poll or two more per ticket |
| V5 | The paging of `/project/search`; what a JQL search answers for a project that does not exist or is hidden | the picker; the state `bad_settings` |
| V6 | Whether `comment ~ currentUser()` finds a mention of the user; else which text form of the account id does | mentions on tickets the user is not on; without it they come from watched tickets and added projects only |
| V7 | A new comment, a status change and an assignment each move `updated`; the longest delay until the search shows them | the overlap of 10 minutes |
| V8 | The status and headers at a rate limit (`Retry-After`, `X-RateLimit-*`), the limits for API tokens, and whether the search honours `If-None-Match` | back-off; the default interval |
| V9 | The longest life of a token and whether any answer tells its end; whether the user's organization allows API tokens (the user's step) | a reminder before the end |
| V10 | OAuth: whether the authorization code flow works without a client secret | only if the user chooses OAuth |
| V11 | The mention node of the document format (`type: "mention"`, `attrs.id`); `author.accountId` and `author.accountType` of comments and history; the `to` of an assignee change is an account id; a comment written through the Atlassian connector carries the user's account id | mentions; assignments; own changes; the automation filter |
| V12 | A moved ticket keeps its id, `/rest/api/3/issue/<id>` answers its new key, and its old browse URL leads to the new one; the form of a link to a search (`/issues/?jql=`) | the dedupe key; the link of the extra item |
| V13 | `safeStorage` on macOS with this app: the Keychain entry, whether profiles share its key, whether macOS asks when another program reads it, and what an updated or a development build sees | the statement on `local` in section 13 |

Atlassian's documentation and J0 answer V1 to V8, V11 and V12.

### 13. Security and risks

| Threat or risk | Answer |
|---|---|
| A comment holds instructions for an agent | the text reaches the user's card only; agents get the key and read the ticket through their own path, where 0028 marks it as untrusted |
| "Open in Jira" puts a tab into the folder, and agents there see its title and may read it | the rules of 0026 for every tab the user opens; the tab opens on the user's press only |
| "Capture as note" quotes an item into a note, which agents may read | a press of the user; the note's access rules apply (0044) |
| A mention sent to many people starts work | nothing starts from an event; the dialog shows what will run |
| An agent changes the database or the settings | the site is sealed with the token and the token's host is fixed, so sealing prevents an ordinary row edit from changing the credential destination; it does not prevent forged items or deletion of local state. Under `srt` the database is out of reach |
| An agent under `local` takes the token | it runs as the user, and the app cannot prevent it (V13 says how much macOS helps). A stolen token can exercise all its actual scopes, including unverified extra scopes; the settings section states this limit |
| A name or a summary looks like app text | the card marks text from the service; the key and the link are built by the app |
| Assistant (0054) | it sees such an item as a fact with the origin `other`, without text. A task that the user starts from a ticket makes the ticket's project known to it, as any start by the user does |
| Items pile up | one item per ticket, `low` for what does not name the user, no automatic projects; J3 adds switches and mute |
| The same key on two sites | one site per profile. A user-added key or user task start has no site and can match the wrong site; transcript-derived labels cannot place an item; the card says why it is there |
| The token expires in silence | the item of section 8 |
| Atlassian changes the search | `bad_answer` leads to `failing` and an item; only `CloudJiraClient` knows the API |

User-triggered tab, task and note paths follow 0055 section 8 and 0028, 0044 and 0054; assistant projection depends on 0054 `w-title-sources`.

### 14. Questions for the user

1. **Token.** You make an API token at Atlassian with two read rights and paste it once. Agide keeps it encrypted in the profile, sends it to Atlassian's API address only and never writes to Jira. It cannot check whether the token could do more. First you run a script that tests this with your site and keeps nothing. Agreed? Recommendation: yes.
2. **Which tickets, and where.** Tickets assigned to you, reported by you, watched by you or mentioning you, and projects you add. They go into folders as GitHub items do (0055, question 4). The others stay at the top of the inbox, or go into a folder you choose; opening such a ticket asks for a folder, since the Jira tab needs one. Agreed? Recommendation: yes, with no folder chosen at first.
3. **What you can miss, and what interrupts.** Agide sees the state at each look and after a long pause looks back at most 14 days. It skips and counts tickets without an id; after an issue answers 404 on three tries at least an hour apart it drops that pending read and closes its item. Agreed? Recommendation: yes. No ticket raises a macOS notification; a lost connection does.
4. **Ticket text for the assistant.** On 2026-12-24 you allowed the assistant's readers (runs without tools) to read a ticket from a tab you opened. May they also fetch it with the token, without a tab? Recommendation: yes, as the last slice; 0054 recommends the same once this app exists.

Decided by this record, each reversible: one site per profile; the event kinds of section 5; one open item per ticket; a poll every two minutes; a window of at most 14 days; own changes make no item; no model in the routing; the settings live in the database and not in `settings.json`; a refused token stops the polling.

## Consequences

A ticket that needs the user shows up next to the work on it, and the way from the ticket to a session is one press and one dialog. Agide gets its first secret and its first request to a service; both are narrow: one sealed row, one host, GET only. J1 requires question 1, V1, V2 and the cipher verification from V13; J2 also requires the search and extraction probes. J2 waits for slice S and uses its source prose tables and UI-only reads; it changes neither `textAuthor` nor `inbox_list`.
