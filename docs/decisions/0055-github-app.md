# 0055 GitHub app: review requests and activity in the inbox

Status: proposed
Date: 2026-12-25
Proposed by: a design agent; reviewed by agents that did not write it (0003). The questions of section 14 wait for the user
Inputs: 0003, 0013, 0021, 0028, 0033, 0038, 0043, 0050, 0051, 0052, 0053, 0054; the code in `app/src/core/inbox`, `core/tasks`, `core/sessionrefs`, `core/setup`, `core/profile`, `core/quickbar`, `core/browser`, `core/isolation`, `main/modules` and `renderer/panes/inbox`
Builds: the GitHub source of 0033
Amends: 0033 (sampled catch-up: section 3; reference index, Triage list: section 5; process, manifest, activity log: section 9), 0021 sections 1, 8 and 10 (the meaning of `review`, the throttle key, the title of a notification)

## Context

The user gets GitHub news (review requested, comments) through Slack and wants it in the Agide inbox, attached to the task or project it belongs to (0033, Context). 0033 decides the frame: apps read a service, find the folder by fixed rules first, and post to the inbox. This record designs the first app. A builder can start slice 1 when the questions of section 14 and the probes that block it (section 12) are answered.

Facts on the GitHub API come from 0033 or from memory; no probe ran for this record. A mark such as [G2] names the row of section 12 that must be checked before the build.

What the code has (paths relative to `app/src`):

- **Inbox.** `post` coalesces text, payload and urgency, sets `new` and keeps kind, folder and link (`core/inbox/SqliteInboxService.ts`). Only session items can move together. `inbox_list` returns whole items within the agent's folder scope; top-level items are outside it (`inboxCommands.ts`, `core/commands/scope.ts`).
- **Notifications.** Low items are silent; `status` notifies only at `high`. Sessionless items share a minute throttle, except reminders, which have one per schedule and a limit for all of them (`InboxNotifier.ts`). "Needs me" includes `input`, `approval`, `review` (`viewTypes.ts`).
- **References.** `task_starts` keeps typed PR references; `session_refs` keeps lower-case labels, relations and authors. `tasks.started` carries each start (`core/tasks`, `core/sessionrefs`, `core/import/types.ts`).
- **gh.** Task reads and setup use the profile environment; isolated profiles set `GH_CONFIG_DIR`. `hostTools().run` retains failure output (`core/tasks/GhPullRequestReader.ts`, `core/setup/runners.ts`, `core/profile/profileEnv.ts`, `core/isolation/hostTools.ts`).
- **Absent.** No main-process HTTP client, safe storage, utility process or app framework exists. 0054 has accepted contracts and `tree_nodes.title_source`; its projection is unbuilt and task starts name no title source (`core/assistant`, `TaskStartService.ts`).
- **Reuse.** Fail-closed profile settings and UI-only commands (`core/quickbar`), deduplicated reminders (`core/setup/reminders.ts`), injected `Timers` (`ViewTracker.ts`), `onResume` and `onFocus` (`main/context.ts`).

## Decision

### 1. What it is for

The app answers "what on GitHub waits for me, and where does it belong". It shows one inbox item for each pull request or issue on github.com that asks the user for a review or has news in a thread the user takes part in. The item sits in the folder of the task or session that works on it.

It is off until the user turns it on for a profile. It only reads. It starts nothing: an item is a line with buttons.

Out of the first slices: pull request lists and boards, checks and releases, GitHub Enterprise hosts, writing to GitHub, and an agent that sorts items.

### 2. Sign-in

| Way | For | Against |
|---|---|---|
| **The profile's `gh` sign-in, through `gh api`** | nothing to create or paste; the setup step of 0052 already makes it; the token never enters the app's memory; the same account as task starts; one per isolated profile; no dependency | 0033 leaves open whether the notifications endpoints accept it [G1]; its scopes include writing, so the read-only rule lives in the app's code; one `gh` process per request |
| Classic token with the scope `notifications`, in safe storage | the documented way for these endpoints (0033) | the user creates, pastes and renews it; the app gets its first stored secret and its first HTTP client; private titles need `repo`, which includes writing [G1] |

Fine-grained and GitHub App tokens are refused by the notifications endpoints [G1].

Decision: the `gh` sign-in. If G1 fails, the classic token follows as its own step, which the user accepted on 2026-11-18 (0033).

Every run passes the environment of `profileLaunchSpec(…).env`, as task starts do, without `GH_DEBUG`, `DEBUG`, `GH_HOST` and `GH_REPO` and with `GH_PROMPT_DISABLED=1`, `GH_NO_UPDATE_NOTIFIER=1` and `NO_COLOR=1`.

**The account.** Enabling records the id from `GET user`. Every pass checks that id before any list and again after all requests, including a pass with a 304. A differing id drops the whole pass and waits for the recorded account. Every enable, disable or connection replacement invalidates the run generation; late answers cannot commit. Bind requests to a stable account context if `gh` supports it without exporting a token. Otherwise separate processes use externally mutable sign-in: a switch away and back between checks, or between individual requests, can escape detection and mix a pass. These checks reduce that gap but cannot prove a stable account.

### 3. What it reads and how often

| Read | Request | When |
|---|---|---|
| Threads | `GET notifications?participating=true&all=false&per_page=50&page=n` with `If-Modified-Since` | every 2 minutes, or the `X-Poll-Interval` of the answer when that is longer; not at all with activity `none` |
| Review requests | `GET search/issues?q=is:open is:pr archived:false user-review-requested:@me&per_page=100` | every 5 minutes, and at once after a thread with the reason `review_requested` appears or changes |
| Account | `GET user` | when enabled, before and after every pass |

- **Sampled present state.** The app compares current unread threads and review requests with its rows. It cannot recover activity read elsewhere or transitions completed between polls. A renewed review request is distinguishable only when an intervening absence is observed. Initial enable suppresses old activity. This narrows the lossless catch-up promise of 0033; question 3 asks to confirm that limit.
- **Conditional.** An answer 304 leaves the stored threads as they are and costs nothing of the hourly limit (0033, [G2]). Since it is unknown whether reading a thread elsewhere changes `Last-Modified` [G3], a read without the header runs every 15 minutes.
- **Pages.** At most 4 pages of threads and 1 of review requests. A list that reaches the cap, an answer with `incomplete_results`, and one with `X-GitHub-SSO: partial-results` [G6] are **incomplete**: they add and renew items and never close one.
- **One at a time.** A pass runs its requests one after another; a timer that fires during a pass is dropped. The first pass starts 10 seconds after the module. Wake from sleep starts a pass; window focus starts one only when the last read failed.
- **"Check now"** runs a pass at most every 30 seconds and keeps a wait that GitHub asked for.
- The team setting swaps the search term for `review-requested:@me`, which includes the user's teams [G4].

A request is `gh api --hostname github.com --method GET --include <path>` with each parameter as `-f name=value`. The parser reads the status line, the headers and the body. A run ends after 20 seconds or 4 MiB of output.

### 4. From a read to an inbox item

```mermaid
flowchart TD
  T[Timer, wake, Check now] --> B[Check account]
  B --> N[Read the threads]
  B --> S[Read the review requests]
  N -->|304| K[Keep the stored threads]
  N -->|list| V[Check the shape, skip what has no valid reference]
  S --> V
  K --> D[Finish the reads]
  V --> D
  D --> A{Recorded account before and after?}
  A -->|no| W[Apply nothing, wait for the account]
  A -->|yes| P[Find the folder]
  P --> I[Post, renew or close the inbox item: text of the app]
  P --> G[(github_subjects: title from GitHub)]
  G --> U[Inbox row and card, in the window only]
  I --> U
```

**Reference.** Owner and repository come from `repository.full_name`, the number from `subject.url`, matched against `https://api.github.com/repos/<owner>/<repo>/(pulls|issues)/<n>` with the owner and repository rules of `core/tasks/parseSource.ts`. The key is `owner/repo#n` in lower case, the form of `session_refs`. A thread whose parts do not match, or whose subject is neither a pull request nor an issue, is skipped.

**One item per reference**, with the dedupe key `github:<ref>`. "Thread time" is `updated_at` of the thread; "posted time" is the newest thread time that an item stands for.

| Open item | In complete lists | Action |
|---|---|---|
| none | review requested, not posted for this request | post a `review` item |
| none | unread thread newer than the posted time | post an activity item |
| review | review requested | only the posted time moves on |
| review | review not requested | close as `acted`; a newer thread then posts an activity item |
| activity | review requested, not posted for this request | close as `superseded`, post a `review` item |
| activity | newer thread | `updateSourceItem` with `activity`; low news preserves a snooze |
| activity | thread not among the unread ones | close as `acted` |

What follows from the table:

- "Done" in Agide is the user's word: while the app stays on, the same request and the same thread time never come back. Turning the app off deletes the rows that remember it. A request after an observed withdrawal, and newer activity, do.
- Opening a pull request on GitHub marks its thread read [G3]. That closes an activity item, and never a review item: that one ends when GitHub lists the request no more, after a review [G4], a withdrawal, a merge or a close.
- A change of kind closes one item and posts another, since `post` keeps the kind.
- A change of a setting applies at the next pass: an item outside the new choice closes as `superseded`.
- The first pass after turning on stores threads older than 7 days without an item. Review requests are posted whatever their age.
- Inbox changes, subject checkpoints and read metadata commit in the same caller-owned database transaction. Reconciliation finds the current item by `github_subjects.item_id` inside it, including a Done action after fetching. `reopen` clears the dedupe key; an item the user reopens stays until the user closes it, except when the source is disabled. A source pass neither replaces nor closes it; an open linked item with a cleared dedupe key identifies this case. `holdEvents()` releases only after commit and discards on rollback; it is not a transaction. The posted checkpoint survives Done, so the same source state cannot recreate the item after a crash. Slice S defines the update and move operations.

**Kind and text.** The message is the app's own text (`textAuthor: 'app'`), shortened to `MESSAGE_MAX` by shortening the repository name and keeping `#n`.

| Case | Kind, urgency | Message | macOS notification |
|---|---|---|---|
| review requested | `review`, normal | `Review requested: acme/app#42` | yes |
| reason `mention` or `team_mention` | `status`, normal | `You are mentioned: acme/app#42` | no; counts in the badge |
| reason `assign` | `status`, normal | `Assigned to you: acme/app#42` | no; counts in the badge |
| reason `review_requested` that the search does not list, thread older than 10 minutes, no earlier review item | `status`, low | `Review requested from a team: acme/app#42` | no |
| reason `subscribed` (setting `all`) | `status`, low | `New activity: acme/app#42` | no |
| any other thread | `status`, normal | `New activity: acme/app#42` | no; counts in the badge |

- GitHub keeps one reason per thread, which can be older than the news [G5]. The message names a reason only when the thread is new to the table or its reason changed; else it reads `New activity`.
- The search index can lag behind the thread [G4]; the 10 minutes keep a direct request from arriving as a team's. The thread waits in its row, and each pass looks at the rows again, after a 304 too.
- The item has no session id: viewing a session marks the items of that session as seen (`core/inbox/ViewTracker.ts`), which must not happen to a review request. `linkNodeId` holds the session's leaf.
- `linkAnchor.url` is built from the parsed parts: `https://github.com/<owner>/<repo>/pull|issues/<n>`. No address from an answer is used.
- The payload holds the reference, the subject type, the reason and why the item is in its folder. It holds no GitHub text.

**The title from GitHub** goes to the table `github_subjects` and reaches only the window, through the command of the same name. The automatic polling path puts no service prose in items, notifications, logs or agent answers. User actions have the existing paths stated in section 8.

### 5. Which folder

Fixed rules, first match wins; no agent takes part.

1. **Task.** `TasksService.foldersOf(ref)` from slice S selects user starts only; the newest matching pull request with a live folder wins. A deleted session leaves a folder match without a session link.
2. **Session label.** Sessions with this reference in `session_refs`, relation `created` before `review` before `mentioned`, the newest session first, whose leaf is in the tree. Only unsuppressed `addedBy: user` labels count. `agent`, `scan` and `pr_link` never place an item by themselves, even with `inUserMessage`; they place nothing, and the card does not name them. A label that the user allowed counts as the user's. Unknown values fail closed. Equal session times sort by session id ascending.
3. **Repository rule** (slice 2). The user's `owner/repo` to folder rule.
4. **None.** The top level of the inbox.

`session_refs` has no issues, so an issue is placed by a repository rule or stays at the top level.

The place is chosen when an item is posted. An open item at the top level is placed again at each applied pass and at `tasks.started`, so a task the user starts from the card takes the item with it. An item in a folder stays there. The card says why: "Here because a task started from this pull request", "Here because a session in this folder works on it", "Here because of your rule for acme/app", "No folder found".

`task_starts` and `session_refs` are the reference index of 0033 for GitHub; 0051 section 10 item 6 leaves this choice to this record. A common `external_refs` table waits for a source whose references neither table holds.

### 6. The row, the card and a click

- **Row.** The message, and after it the GitHub title in the muted style as a plain text node.
- **Notification.** A click opens the item's card, as for every item.
- **Card.** Under the message: "Title on GitHub" with the title, and the reason for the folder. Every GitHub string is a text node; there is no Markdown, link or image.
- **"Open on GitHub"** (primary). Slice S `SourceOpenAction` uses `topLevel: default_browser`: a folder item opens a tab there, and a top-level item opens the checked URL in the default browser.
- **"Start a task…"** (pull requests only) opens the New task dialog with the pull request's URL as `source` and the item's folder as parent. Nothing starts until the user presses Start; the rules of 0028 sections 9 to 13 apply from there.
- **"Go to session"** when the item links to a leaf.
- Done, Snooze and Capture as note stay as they are. Done writes nothing to GitHub.

The buttons are one component for the origins `github:review` and `github:activity`, with "Set up GitHub" for `github:health`, beside the ones of other features in `ItemCard.tsx`.

### 7. Failures and limits

| Case | What the app does | What the user sees |
|---|---|---|
| offline, timeout, 5xx | retries after 2, 4, 8, 16, then every 30 minutes; at once after wake or focus | the time of the last good read in the settings section; no item |
| 403 or 429 with a limit header | waits until the latest valid `Retry-After` or `X-RateLimit-Reset`, with no upper cap [G7] | "GitHub asks to wait until 14:20" |
| not signed in (exit code 4 or 401), `gh` missing, or a sign-in without the needed scope (other 403, 404) | stops the timer; tries again on focus, on `setup.changed` and with "Check now" | one normal `failure` item `github:health`, "Sign in to GitHub again", with the way to sign in; it raises a macOS notification with title `GitHub` and closes as `acted` at the next good read |
| another account | reads only `GET user` at each interval until the account returns | the same item: "GitHub is signed in as another account" |
| answer over the cap, not JSON, or not of the expected shape | counts as a failed read, with the same waits | "GitHub's answer could not be read" |
| incomplete list | adds, never closes | "The list is longer than Agide reads" or "Some organizations need their sign-in" |

A failed read changes no subject row and closes no item. `github_reads` stores a wait with its observation time and duration. A server's wait is never shortened by Check now, wake or focus. While Agide runs, a monotonic clock measures it. After a restart the wall clock decides: a deadline that has passed is over, and one that lies farther away than its duration plus five minutes, because the clock went back, starts again with the full duration. A clock set forward while Agide is closed can end a wait early.

- Both 200 and 304 metadata update the poll interval, including increases.
- Turning the app off stops the timer, aborts a running `gh`, closes its open items as `superseded` and deletes its rows.
- Closing Agide aborts a running `gh` and keeps everything.

The way to sign in is the setup step `github` for an isolated profile (`openSetupStep('github')`) and the sentence "Run gh auth login in your terminal" for a profile with the environment's sign-in.

Cost per hour: at most 30 thread reads, most of them 304, 4 of them full, 12 searches plus those that follow a thread, and two account reads for each pass, together about 130 requests, each one `gh` process; the limits are 5,000 requests per hour and 30 searches per minute [G7].

### 8. Security: what it must never do

GitHub text (titles, bodies, comments, branch names, logins) is written by anyone who can open an issue. It is data.

| Rule | Enforced by |
|---|---|
| It writes nothing to GitHub | one function builds every request from the list in `manifest.ts`; `--method GET` is fixed in it; `gh` runs with no other subcommand from this module |
| Automatic polling sends no service prose to agents | titles live only in `github_subjects`; items, payloads and events hold app text and enums; the commands are UI-only |
| GitHub text starts nothing | the module holds no function that starts a session, a task, a swarm or a model run; the only way to a task is the dialog that the user submits |
| GitHub text reaches no lock screen and no log | slice S uses the fixed title `GitHub`, never a project or folder title, and the app-made message; a failure keeps a code, and the output of `gh` is dropped |
| GitHub text names nothing in the tree | the module creates no node; a task start names its folder under 0028, with the title source `external` once 0054 is built |
| No address from GitHub is opened | links are built from parsed parts |
| The token stays in `gh` | the module never runs `gh auth token` and reads no `gh` file |
| Profiles stay apart | one Electron process per profile (0022), with its own database, settings file and sign-in |

Limits, stated: a repository's owner and name are chosen by others and reach an agent whose folder holds the item, in the characters `A-Z a-z 0-9 . _ -` only; the rules of section 5 put an item into a folder only when work there already names it, or by the user's rule. An agent that runs as the user (`local`) can read the user's `gh` sign-in and the profile's files with or without this app. Two profiles with the same sign-in show the same news twice.

After the user presses Open, `core/browser/digest.ts` exposes the tab title to ordinary agents under 0026. `core/tasks/TaskStartService.ts` uses a PR title for the task folder and session and includes the PR base branch through `workdir.base` in the task prompt. These are user-triggered untrusted-data paths under 0028 and 0054, not a guarantee of no outside text anywhere. `main/modules/inbox.ts` and `core/inbox/ItemContext.ts` use tree titles for notification context; slice S bypasses those titles for both services. Assistant integration waits for 0054 `w-title-sources` and its projection tests.

For 0054: `github:review`, `github:activity` and `github:health` join `KNOWN_ORIGINS` with a line template; the assistant sees a reference under its rule of known references. Its items make no wake fact (0054 section 3.10), since they are neither an approval nor a question of a session.

### 9. What it is in the code

It is a module like the others, `core/github` with `main/modules/github.ts`, in the main process. This amends 0033, which gives each app a utility process, a manifest format and an approval: the work is a short `gh` run and reading JSON, `HostTools` lives in the main process, and one app is no base for a framework. `manifest.ts` is a constant that lists the program, the host, the requests, what is stored and what the app never does. The settings section shows it above the switch, and turning the switch on is the approval. Jira uses its own reader, poller and storage too; slice S is the shared boundary. Durable activity logs of 0033 are deferred for both sources; settings expose only the last outcome and scheduling state.

```
core/github/
  types.ts, schemas.ts    contracts below; the zod shapes of the answers (used fields only)
  manifest.ts             GITHUB_MANIFEST: requests, host, stored fields, sentences for the settings section
  ghApi.ts                builds arguments, runs gh, parses headers and body, maps failures to codes
  GithubReader.ts         threads, reviewRequests, account over ghApi
  reconcile.ts            pure: rows and lists in, actions out (the table of section 4)
  place.ts                pure: tasks, labels and rules in, Placement out (section 5)
  itemText.ts             NewItem for each case; the only maker of items
  GithubStore.ts          github_subjects, github_reads (github_rules in slice 2)
  GithubPoller.ts         timers, waits, the pass, applying the actions
  settingsStore.ts        github.json, as quickbar.json
  commands.ts             the command table and its handlers
main/modules/github.ts    wiring; starts after setup, since it needs tree, profile, inbox, sessions, refs, tasks
renderer/panes/settings/GithubSection.tsx
renderer/panes/inbox/GithubItemActions.tsx, GithubItemTitle.tsx, githubSubjects.ts (the window's store)
```

```ts
// core/github/types.ts
export type GithubRef = string;                                  // owner/repo#n, lower case
export type GithubSubjectType = 'pull_request' | 'issue';
export type GithubReason = 'review_requested' | 'mention' | 'team_mention' | 'assign' | 'subscribed' | 'other';
export type GithubActivity = 'none' | 'participating' | 'all';

export interface GithubAccount { readonly id: number; readonly login: string }

export interface GithubSettings {                                // profiles/<id>/github.json, mode 0600, schema 1; unreadable: off
  readonly enabled: boolean;                                     // false
  readonly activity: GithubActivity;                             // 'participating'
  readonly teamReviews: boolean;                                 // false
  readonly account?: { readonly id: number };                              // written when the app is turned on
}

export interface GithubSubject {
  readonly ref: GithubRef;
  readonly repository: string;                                   // owner/repo as GitHub writes it
  readonly type: GithubSubjectType;
  readonly title: string;                                        // GitHub text, cleaned with cleanLine, at most 256 characters
  readonly updatedAt: string;
}
export interface GithubThread extends GithubSubject { readonly reason: GithubReason }

export interface GithubReadMeta { readonly lastModified?: string; readonly pollSeconds?: number; readonly retryAt?: string; readonly observedAt: string }
export interface GithubList<T> { readonly items: readonly T[]; readonly complete: boolean; readonly partialOrganizations: boolean; readonly meta: GithubReadMeta }
export type GithubThreadsResult = { readonly kind: 'changed'; readonly list: GithubList<GithubThread> } | { readonly kind: 'unchanged'; readonly meta: GithubReadMeta };

/** Every failure throws GithubReadError; an incomplete list is no failure. */
export interface GithubReader {
  account(signal: AbortSignal): Promise<GithubAccount>;
  threads(query: { readonly participating: boolean; readonly ifModifiedSince?: string }, signal: AbortSignal): Promise<GithubThreadsResult>;
  reviewRequests(query: { readonly teams: boolean }, signal: AbortSignal): Promise<GithubList<GithubSubject>>;
}
export type GithubFailure = 'offline' | 'timeout' | 'server' | 'rate_limited' | 'not_signed_in' | 'gh_missing' | 'refused' | 'other_account' | 'bad_answer';
export class GithubReadError extends Error { constructor(readonly code: GithubFailure, readonly retryAt?: string); }

export type Placement = 'task' | 'label' | 'rule' | 'user' | 'none';        // 'rule' and 'user' from slice 2

export interface GithubItemPayload { readonly ref: GithubRef; readonly type: GithubSubjectType; readonly reason: GithubReason; readonly placement: Placement }

export interface GithubStatus {
  readonly settings: GithubSettings;
  readonly state: 'off' | 'reading' | 'ok' | 'waiting' | 'stopped';
  readonly failure?: GithubFailure;
  readonly lastOkAt?: string;
  readonly nextAt?: string;
  readonly incomplete?: 'long' | 'organizations';
}
export interface GithubSubjectView { readonly itemId: string; readonly ref: GithubRef; readonly type: GithubSubjectType; readonly title: string; readonly url: string; readonly placement: Placement }

export type GithubEvent = { readonly type: 'github.changed'; readonly status: GithubStatus };   // app state and ids only
```

Commands, all UI-only (`mcp: false`, with `mcpExempt`):

| Command | Input | Answer |
|---|---|---|
| `github_status` | `{}` | `GithubStatus` |
| `github_settings_set` | `{ enabled?, activity?, teamReviews? }` | `GithubStatus`; `enabled: true` reads and records the account and is refused with a sentence when that fails |
| `github_refresh` | `{}` | `GithubStatus` |
| `github_subjects` | `{ itemIds }`, at most 200 | `{ subjects: GithubSubjectView[] }` |
| `github_account` | `{}` | `{ id: number, login: string }` or `null`; the login is GitHub text |

```sql
-- module 'github', version 1
CREATE TABLE github_subjects (
  ref TEXT PRIMARY KEY,
  repository TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('pull_request', 'issue')),
  title TEXT NOT NULL,                              -- GitHub text: only the command github_subjects reads it
  reason TEXT,
  thread_updated_at TEXT,                           -- NULL: not among the unread threads
  posted_updated_at TEXT,
  review_requested INTEGER NOT NULL DEFAULT 0,
  review_posted INTEGER NOT NULL DEFAULT 0,         -- an item exists or existed for the current request
  placement TEXT NOT NULL DEFAULT 'none',
  item_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,
  changed_at TEXT NOT NULL
);
CREATE INDEX github_subjects_item ON github_subjects (item_id);
CREATE TABLE github_account (
  id INTEGER PRIMARY KEY, login TEXT NOT NULL
);
CREATE TABLE github_reads (
  name TEXT PRIMARY KEY CHECK (name IN ('threads', 'reviews')),
  last_modified TEXT, full_at TEXT, ok_at TEXT, next_at TEXT,
  wait_observed_at TEXT, wait_duration_ms INTEGER, poll_seconds INTEGER,
  failures INTEGER NOT NULL DEFAULT 0, failure TEXT
);
```

The table `github_account` stores the cleaned login for the command of the same name; settings and events carry only its id. Slice 2 adds `github_details(ref TEXT PRIMARY KEY, author TEXT NOT NULL, comment TEXT, expires_at TEXT NOT NULL)` in its module migration, expires its prose cache and removes it on disable. Neither table has an agent read path.

A row goes when it has no open item, no unread thread and no review request and has not changed for 30 days.

`w-github-main` owns the exported owner/repository check in `core/tasks/parseSource.ts`, `core/profile/paths.ts` and its `github` profile-path wiring. `w-github-read` owns `installFakeGh` and `fake-gh.mjs` API fixtures.

**Settings section "GitHub"** in `SettingsPanel.tsx`: the manifest's sentences, the switch, "Signed in as", "Show activity" (none, threads I take part in, everything I follow), "Also requests to my teams", the last and next read or the failure, "Check now".

### 10. Slices and builder tasks

**Slice S, shared contracts and implementation** is owned here and is a prerequisite of GitHub slice 1 and 0056 J2. It creates no shared reader, poller, cursor, event table or outside-text author. Source stores share the profile database only so their checkpoints and inbox writes can commit together. `inbox_list` and its text search stay unchanged.

```ts
// core/inbox/types.ts additions
export interface SourceItemUpdate {
  readonly message: string;
  readonly details: string | null;
  readonly payload: Readonly<Record<string, unknown>> | null;
  readonly linkAnchor: LinkAnchor | null;
  readonly urgency: Urgency;
  readonly mode: 'activity' | 'identity';
}
export interface EventHold { release(): void; discard(): void }
// InboxService additions; synchronous, within the caller's transaction
export interface InboxService {
  updateSourceItem(id: string, input: SourceItemUpdate): InboxItem | undefined;
  moveItem(id: string, folderId: NodeId | null, linkNodeId: NodeId | null): InboxItem | undefined;
  holdEvents(): EventHold;
}

// core/tasks/types.ts additions; TasksService.foldersOf(ref: UserReference): readonly TaskFolderMatch[]
export interface TaskFolderMatch {
  readonly sourceKind: UserReference['sourceKind'];
  readonly sourceRef: string;
  readonly folderId: NodeId;
  readonly sessionId: SessionId | null;
  readonly leafId: NodeId | null;
  readonly createdAt: string;
  readonly startedBy: 'user';
}

// renderer/panes/inbox/SourceOpenAction.tsx
export interface SourceOpenAction {
  readonly item: InboxItem;
  readonly url: string;
  readonly topLevel: 'default_browser' | 'choose_folder';
}
// openSourceItem(input: SourceOpenAction): Promise<'opened' | 'cancelled' | 'unavailable'>;
```

- `updateSourceItem` accepts app-source, app-authored items only. Missing or Done returns `undefined`; it never creates or reopens.
- It replaces message, details, payload and link together; null clears. Text cleaning and URL checks apply. Kind, source, origin, dedupe key, folder and session stay fixed.
- `activity` keeps maximum urgency. Low activity preserves snooze and leaves a higher-urgency `seen` item `seen`; otherwise activity clears snooze and sets `new`.
- Activity increments occurrences and time even for equal text, emitting `coalesced`; callers supply only new activity, app text and checked keys.
- `identity` preserves urgency, state, snooze and occurrences. Changed values update time and emit `updated`; equal values emit nothing.
- `moveItem` accepts a live folder or null and a live descendant leaf or null. Invalid targets fail; missing or Done returns `undefined`.
- A move sets folder and link node, clears `folderRemoved`, forgets `announcedRemoved`, preserves link anchor, urgency, snooze and read state, and emits non-notifying `updated`. `moveSessionItems` also forgets ids; contracts test repeated folder removal after each move.
- The poller holds events before its synchronous transaction, reconciles current items by source `item_id`, applies changes and writes checkpoints and placement reasons. New source state uses `post`; existing items use `updateSourceItem`.
- Commit precedes `release`; rollback precedes `discard`. Failed `BEGIN` also discards, including in `Scheduler.fire`. Nested holds are refused; network calls stay outside transactions.
- Each contract maker supplies `transact(work: () => void): void`. The memory maker snapshots and restores source and inbox state on failure and implements the same event rules. Crash recovery sees all writes or none, including checkpoints after Done.

`foldersOf(ref)` matches source kind exactly, PR references without case and Jira keys in uppercase; malformed input gives `[]`. It returns canonical references from user starts with live folders, ordered by `createdAt` descending then `folderId` ascending. Missing sessions or leaves give null links; live leaves must lie under the folder. Results omit titles. `TaskStartStore` supplies rows; `main/modules/tasks.ts` joins tree and sessions without a migration.

For sessionless app items, `InboxNotifier` uses `source:github` for `github:` origins and `source:jira` for `jira:` origins. Other items keep their existing keys; session items keep the session key. `main/modules/inbox.ts` supplies the fixed title `GitHub` or `Jira` for these origins before tree context is read; the body is app text. No project, task or folder title enters these notifications.

- `openSourceItem` takes the row held by the pane and validates the source-built URL on the user's press; main rechecks the item when a move is requested.
- A folder opens with `browser_new_tab` then `ui_focus_node`.
- At top level, `default_browser` calls `window.open` with the validated URL, which the app window hands to the default browser (`main/windowPolicy.ts`, as `renderer/panes/setup/GithubStep.tsx` does); `choose_folder` opens a picker and returns `cancelled` when dismissed.
- After a selection, the source handler in main calls `moveItem` and writes placement `user` in its transaction before opening.
- If the item or folder disappears, it returns `unavailable` and creates no tab.
- GitHub selects `default_browser`; Jira selects `choose_folder`.
- No outside title enters the component.

| Task | Owner files | Validation |
|---|---|---|
| `c-source-shared` | `core/inbox/types.ts`, `core/tasks/types.ts`, `core/inbox/sourceMoves.ts`, its construction in `main/modules.ts`, shared command schemas in `core/inbox/inboxCommands.ts`, `SourceOpenAction.tsx` interface | complete signatures and no new author value or source table |
| `w-source-inbox` | `core/inbox/SqliteInboxService.ts`, `InMemoryInboxService.ts`, `Scheduler.ts` (its import of `EventHold`), `inboxServiceContract.ts`; expose `EventHold` through inbox types | both implementations: Done, missing, urgency, snooze, identity-only refresh, null clears, invalid targets, move without notification; transaction rollback and event release |
| `w-source-tasks` | `core/tasks/TaskStartStore.ts`, `main/modules/tasks.ts`, task service fakes | source kind, case, user filter, missing folder/session/leaf, equal-time ordering and service adapter |
| `w-source-notify` | `core/inbox/InboxNotifier.ts`, `main/modules/inbox.ts`, `ItemContext.ts` integration tests | per-source throttles; fixed titles with hostile tree titles |
| `w-source-open` | `renderer/panes/inbox/SourceOpenAction.tsx`, `ItemCard.tsx`, `main/modules/inbox.ts`, `core/inbox/inboxCommands.ts` UI-only `inbox_move_item` | both top-level policies, cancellation, stale item and folder, no automatic tab |

- UI-only `inbox_move_item` takes `ItemMove` and returns `{ item: InboxItem | null }`, with a user-action exemption. It dispatches validated source origins to their registered transaction handler; ordinary items use inbox directly. The renderer owns no transaction.
- Slice S needs no inbox rebuild; source slices own migrations. Source suites inject failures around each write, checking Done after fetch, rollback without events and commit before notification.

```ts
// core/inbox/sourceMoves.ts
export interface ItemMove { readonly itemId: string; readonly folderId: NodeId | null; readonly linkNodeId: NodeId | null }
export type SourceMoveHandler = (move: ItemMove) => InboxItem | undefined;
export class SourceMoves {
  register(prefix: 'github:' | 'jira:', handler: SourceMoveHandler): () => void;
  handlerFor(origin: string): SourceMoveHandler | undefined;
}
```

`main/modules.ts` makes one `SourceMoves`, as it makes `PostRate`, and hands it to inbox and each source module. A source-prefixed item without a handler answers `refused`; disposal unregisters the handler.

`c-source-shared` goes first, including stubs from `core/commands/notBuilt.ts` in both inbox services and `main/modules/tasks.ts`. The other tasks follow beside each other, except `w-source-notify` precedes `w-source-open` in their shared `main/modules/inbox.ts` file.

**Slice 0, probes** (section 12): answer G1 to G5 and record their results before slice 1.

**Slice 1, reading and placing**: sections 2 to 9 without repository rules; depends on slice S.

| Task | Owns | Depends on |
|---|---|---|
| `c-github` | `core/github/{types,schemas,manifest}.ts`, the command table with handlers that answer `not_built`, the event in `AppEvent`, the migration, the source-specific contract suites; shared contracts belong to slice S | slice 0 |
| `w-github-read` | `ghApi.ts`, `GithubReader.ts`, the `api` answers of the fake `gh` | `c-github` |
| `w-github-items` | `reconcile.ts`, `place.ts`, `itemText.ts`, `GithubStore.ts`, `GithubPoller.ts`, `settingsStore.ts`, the handlers | `c-github` |
| `w-github-main` | `main/modules/github.ts` and its line in `modules.ts`, profile-path wiring and parser exports, the module-graph test | the tasks above |
| `w-github-assistant` | known-origin templates and projection tests in the 0054 assistant module | slice 1; 0054 `w-title-sources` and assistant contracts |
| `w-github-ui` | `GithubSection.tsx`, the card and row parts, the end-to-end tests | `c-github`; the end-to-end tests on `w-github-main` |

Independent review covers each task and slice; fixes continue until no major issue remains (0042).

**Slice 2, control and detail**

- `github_rules (repository TEXT PRIMARY KEY, folder_id TEXT REFERENCES tree_nodes(id) ON DELETE CASCADE, muted INTEGER NOT NULL DEFAULT 0)`, with `github_rule_set`, `github_rule_remove` and a list in the settings section. A muted repository posts nothing.
- "Move to…" on every open item (`inbox_move_item`, UI-only). For a GitHub item it offers "Always put acme/app here". A moved item has the placement `user` and is not placed again.
- `github_subject_read`: when a card opens, the state, author and latest comment of the subject, at most 500 characters of text, stored in the module-owned UI cache for a minute. It reads `repos/<owner>/<repo>/pulls|issues/<n>` and the comment by its numeric id. The id is parsed from `subject.latest_comment_url` with the host and repository checks of `subject.url` and stored as nullable `github_subjects.comment_id` (TEXT) and `comment_kind` (`issue` or `review`) by the slice 2 migration; G8 decides the issue-comment and review-comment paths. No address means no comment request.

- Slice 2 adds nullable `commentId: string` and `commentKind: 'issue' | 'review'` to `GithubThread`. Contracts belong to `c-github-control` in `core/github/{types,schemas,commands}.ts` and the versioned `GithubStore` migration.
- All commands are UI-only: `github_rule_set({ repository: string, folderId: NodeId | null, muted: boolean }): GithubRule`, `github_rule_remove({ repository: string }): { removed: boolean }`, `github_rules({}): { rules: readonly GithubRule[] }`, and `github_subject_read({ itemId: string }): GithubSubjectDetail`.
- `GithubRule` has `repository`, nullable `folderId` and `muted`; repository is validated and normalized, and a supplied folder must exist.
- `GithubSubjectDetail` has `itemId`, `state: 'open' | 'closed'`, `author: string`, and `comment: string | null`, all prose UI-only.
- Missing items and inaccessible subjects return fixed `not_found` or `refused` errors with no response body.
- The detail reader uses the recorded account checks and generation, permits GET only, and drops late answers.

`w-github-control` owns rule handlers and detail reader in `core/github`; `w-github-control-ui` owns the rules settings and card detail. Unmuted rules need a folder. Tests cover invalid references, folder deletion, muted repositories, explicit moves with placement `user`, cache expiry, stale generations and literal rendering. Assistant templates belong to `w-github-assistant`, never to the detail reader.

**Later, each with a decision of its own**: mark as done on GitHub, checks and releases, an agent that proposes a folder through a reader of 0054 section 3.7, the Triage list of 0033, reviews drafted from the card.

### 11. Tests

- **ghApi**: the argument list for each request of the manifest; no input gives another method, host or subcommand; status, header and body split; 304, 401, 403 with and without limit headers, 429, 5xx, exit code 4, no `gh`, timeout, output over the cap. All with the fake `gh`.
- **Reader**: a table of threads with foreign hosts, a mismatched repository, `..`, a missing `subject.url`, an unknown reason, a title with control and bidi characters; pages up to the cap; `incomplete_results`; partial organizations.
- **Reconcile**: every row of the table in section 4, as sequences over several passes: requested, Done, withdrawn, requested again; read elsewhere; reopened activity survives a pass; a review given while a comment arrives; a snoozed item with news; an incomplete or failed list closes nothing; another account applies nothing.
- **Placement**: each rule, their order, case, a removed folder, agent, scan and pr_link labels with either value of `inUserMessage` that do not count; user-allowed proposals count as user labels; `tasks.started` moving an open item.
- **Poller**, with a fake clock: changed and unchanged responses carry metadata; a 304 increases `X-Poll-Interval`; multi-hour server waits survive restart, wake and Check now; backward jumps clear impossible wall deadlines without shortening the stored duration; forward jumps while running cannot bypass a server wait; a passed wall deadline after restart ends the wait. Check account switches between individual requests, before the final check, and stale generations on disable or disposal; document the switch-away-and-back gap as unobservable.
- **Taint**: titles, logins and reasons carry a marker string; after a pass the marker is in no item, `inbox_list` answer, event, notification, log line or prompt, and titles and logins appear only in their UI-only reads. User-triggered tab digests and task title/base-branch paths follow 0054; fixed notification titles never use a hostile tree title.
- **Scan**: no file of `core/github` or `main/modules/github.ts` imports a session, swarm or summary runner, and none names `gh auth token`.
- **End to end** with the fake `gh`: turn on, a review request arrives, its card shows the title as literal text (HTML and Markdown inside), Start a task… fills the dialog and starts nothing, a task start moves the item, turning off clears the items.
- **Mutation entries**: the fixed method, the account check, "incomplete closes nothing", "Done stays done", the label filter of rule 2, the title in an item's text.

### 12. Probes before the build

Read-only requests with the user's `gh` sign-in. The script prints status codes, header names and values, field names and exit codes, and no title, name or body.

| Id | To verify | Decides | Blocks |
|---|---|---|---|
| G1 | `gh api --include --method GET notifications` with the token of `gh auth login` and its default scopes answers 200 with threads of private repositories. The docs on fine-grained tokens and GitHub App tokens for these endpoints. Time and memory of one run | the sign-in of section 2 | slice 1 |
| G2 | A second request with `If-Modified-Since` set to the `Last-Modified` of the first: status 304, `X-RateLimit-Remaining` unchanged, the exit code of `gh`, and that `--include` prints the status line and headers; `X-Poll-Interval` is present | conditional reads | slice 1 |
| G3 | After a thread is read on github.com: does the conditional request answer 200, and is the thread absent from the unread list? Does opening the pull request page mark it read? | the 15-minute full read; closing activity items | slice 1 |
| G4 | `user-review-requested:@me` and `review-requested:@me` work in `GET search/issues`; a pull request leaves the first after the user's review; how long after a request the search lists it; `incomplete_results` is in the answer | review items | slice 1 |
| G5 | The `reason` of a thread after later news of another kind; `participating=true` includes review requests and team mentions; `subject.url` of issues and pull requests has the form of section 4 | messages, the parser | slice 1 |
| G6 | `X-GitHub-SSO` on the threads and on the search when an organization has not authorized the sign-in | the incomplete mark | none: without the header the list counts as complete, a stated risk |
| G7 | The hourly and search limits of this token, the headers of a secondary limit | the waits | none |
| G8 | Forms of `subject.latest_comment_url`: issue comment, review comment and absent; numeric id and matching repository | comment parser and GET path | slice 2 |

### 13. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The notifications endpoints refuse the `gh` token | no thread reads | G1 before the build; review requests work through the search alone; the classic token of 0033 |
| GitHub leaves items out without a sign (organization sign-in) | open items close although they wait | the SSO header; the status line; a closed item stays in the inbox under Done |
| Too much news | the user turns the app off | threads the user takes part in only; only review requests and sign-in failures notify; muting in slice 2 |
| The user reads a thread on the phone and forgets it | the activity item is gone | review items do not close on reading; question 3 |
| The GitHub text split is broken by a later feature | an agent reads an attacker's title | the taint test and the comment on the column |
| A `gh` update changes the output of `--include` | reads fail | failed reads change nothing; the shape test; `bad_answer` shows in the settings section |
| The reason and the news differ | a line says "mentioned" for something else | the reason is named only when it changes; the detail of slice 2 |

### 14. Questions for the user

1. **Sign-in.** Agide reads GitHub with the sign-in of the `gh` program that the profile has, so there is nothing to paste. If GitHub refuses that, you make one classic token, as you accepted on 2026-11-18. Before the build, a script sends read-only requests with your sign-in and prints no titles; for two checks you open a notification and review a pull request. May it run? Recommendation: yes. Known limit: if another program switches the account of `gh` for a moment during a read, Agide can mix the lists.
2. **A simpler build.** 0033 plans each app as a process of its own with an approval form and a lasting activity log. This record makes GitHub and Jira normal parts of Agide: the switch in settings is the approval, and settings show the last read or its failure. Agreed? Recommendation: yes; these apps do not justify a framework.
3. **What you can miss.** Agide looks every few minutes at what is unread and what is asked of you. What you read elsewhere, and what came and went between looks or while Agide was closed, does not show; old activity is suppressed on first enable. 0033 promises that nothing is lost. Is this enough? Recommendation: yes. Only a review asked of you personally or a lost sign-in raises a macOS notification; "Done" changes nothing on GitHub.
4. **Where an item goes.** An item goes into a folder when you started a task there from that pull request, labelled a session there with it, allowed a proposed label, or made a rule for the repository. Other labels place nothing and the card does not name them. Everything else stays at the top of the inbox and opens in your default browser. Agreed? Recommendation: yes; otherwise somebody else's text could choose the folder.

Decided by this record, each reversible: off by default; github.com only; one item per pull request or issue; reads every 2 and 5 minutes; no agent in the placement; no common reference table; titles kept out of items; turning off deletes the app's rows.

## Consequences

A review request or a comment on GitHub shows up in the inbox, at the folder where the work on it happens when the user started that work or labelled it. The app gets its first service source without a stored secret and without an HTTP client. Slice S gives Jira and later sources one way to update, move and open an item. What the app does not see between two reads stays unseen, and this record says so in place of the lossless catch-up of 0033.
