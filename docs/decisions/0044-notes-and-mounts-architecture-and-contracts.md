# 0044 Notes and mounts: architecture and contracts

Status: accepted (2026-11-26, with the user's answers and the amendments of section 12; the editor amended on 2026-11-28 by the user's decision for Monaco, section 14 and record 0047; the changes of record 0046, accepted by the user on 2026-12-02, and the contracts step c-notes, section 15; one access request per file of a mount, the user's answer N1 of 2026-12-04, section 17; the grouped card taken by the user's answer N2 of 2026-12-05, not built)
Date: 2026-11-26
Proposed by: spike agents (design run `notes-design`), reviewed by an agent that did not write it (`docs/measurements/review-notes-design.md`); decided by the user on 2026-11-26; the amendments of section 12 written by run `decisions-amend`
Inputs: 0002, 0003, 0005, 0006, 0013, 0015, 0016, 0020, 0021, 0022, 0026, 0029, 0033, 0034, 0035, 0036, 0041, 0042, 0043 (drafted in parallel, read at the end and aligned; its access requests of section 4.10 after the user's decisions); `notes/probes-m6-notes.md` (P50 to P53, design run; P57, run `decisions-amend`), `notes/greenfield-and-libraries.md`; the code in `app/src/core/tree`, `app/src/core/surfaces`, `app/src/core/commands` (`types.ts`, `scope.ts`, `treeCommands.ts`, `surfaceCommands.ts`, `parity.ts`), `app/src/core/inbox` (`inboxMigrations.ts`, `taskCommands.ts`, `SqliteTaskStore.ts`), `app/src/core/browser` (`surfaceType.ts`, `InMemoryObservationService.ts`), `app/src/core/store/Store.ts`, `app/src/main/context.ts`, `app/src/main/modules.ts`, `app/src/renderer/panes` (`SurfacePane.tsx`, `tree/*`, `treeModel.ts`, `tree/AgentRows.tsx`), `app/src/renderer/ui`

## Context

0034 adds R27: Markdown and plain-text notes that start inline in the profile store and move to a file on request, an editor with source and rendered Markdown, links, search, agent tools with a diff the user accepts, and live mounts of files and directories that start read-only. The user decided on 2026-11-18 that every note starts inline and that a mount starts read-only. 0034 left the editor library, the tree contract for mount children and the build split to a design step.

This record is that step in the form of 0041 and 0043: an audit of what exists, the first slice, the amendments to 0034, the contracts (types, tables, the surface types, commands with the parity rule, the MCP tool schemas, the editor component with the tokens), the safety rules for mounts, the builder tasks with disjoint files, the tests, the security table, estimates in the units of 0005, risks and questions. The probes P50 to P53 of this run measured the macOS side with Node and Electron's Node. The contracts step of the build writes the types and stubs named here into the code, as 0041 did.

R21 runs in the same milestone (0043). This record defines the notes side of every task-side seam and lists the interface it needs from 0043 in section 4.15.

The user answered the questions of section 11 on 2026-11-26 and changed the design: agents may edit existing text in the first slice (`note_edit`, next to `note_append`); every refusal the user may lift becomes an access request (0043 section 4.10), also a note removal and a read or write of a mounted file; agent access to mounts stays read-only and off by default, with requests for reads and for single writes; and the mount watcher adapts to the size of the mount. Section 12 lists the answers and the amendments; the sections below already read as amended. On 2026-12-04 the user answered N1: each file of a mount gets its own access request and card (section 17, which also answers the user's question whether a card can ask for several files).

## Decision

### 1. Audit: what exists and what 0034 needs

Paths are relative to `app/src`.

| 0034 needs | Exists | Missing |
|---|---|---|
| A note as a surface type and a tree leaf | `SurfaceType` with `create`, `serialize`, `restore`, `mount`, `observe`, `tools`, `actions` (`core/surfaces/types.ts`); `SurfaceTypeRegistry`; leaves carry `surfaceType` and `surfaceId` (`core/tree/types.ts`); `SURFACE_ICONS.note` (a sticky-note glyph) in `renderer/ui/icons.ts`; `SurfacePane.tsx` shows an empty state for unknown types | a `note` surface type, its store and its view |
| Inline notes in the profile store | `node:sqlite` store with per-module migrations (`core/store/Store.ts`); the `tasks.notes` column (plain text, at most 8,000 characters) | a notes table, revisions, proposals, links, a search index |
| File-backed notes, save to file, make inline | nothing; no file dialog in `main`; `shell` is used only for `openExternal` (`main/window.ts`, `main/browser/ElectronViews.ts`) | the dialog, atomic writes, a watcher for the file |
| Editor with source and rendered Markdown, outline, structural diff (R11) | no editor, no Markdown parser, no diff view; 0021 section 9 renders all agent text as plain text and a test greps for `dangerouslySetInnerHTML` | the editor, the rendered view, the outline, the merge view, new dependencies |
| Links to tasks, pull requests, tickets, threads, pages through the reference index of 0033 | tasks with `external_url` and `link_node_id`; no `external_refs` table (0043 section 2 defers the index to apps) | note links and the reverse lookup |
| "- [ ]" becomes a task | `task_create` (UI and MCP, folder scope) in `core/inbox/taskCommands.ts` | the editor action |
| Search over inline and file notes | FTS5 is compiled into `node:sqlite` of Node 22 and Electron 45 (P53) | the index and the query builder |
| Quick capture from selected text or an inbox item | inbox items with folder and link (`inbox_items`); `ItemCard.tsx` renders kind-specific actions (`ReviewCardActions`, `SwarmApprovalActions`; 0043 adds `AskCardActions` and `HookApprovalActions`) | a capture action on the card; a shortcut source for selected text |
| Agent tools `note_create`, `note_read`, `note_append`, `note_search`, `note_list` with folder scope | command registry with `mcp`, `mcpExempt`, `toolSets`, `requireInScope` (`core/commands/scope.ts`), `docs/parity.md` | the commands |
| Agent edits as a diff the user accepts; append-only mode per note | inbox `approval` items with payloads and card stubs | proposals, the accept path through the access request of 0043 section 4.10, the merge view |
| Observation switch (R13) on a note | `ObserveMode` and `ObserveSpec` on surface types; the browser keeps the mode per tab and writes `observation_log` through `ObservationService.record` (`core/browser/SqliteBrowserStore.ts`), which accepts only a web origin (`isBareOrigin` in `core/browser/origin.ts`); `surfaces_observe` serves browser tabs only (`BrowserTools.observe` answers `failed` for other leaves) | a note's mode, the refusal in the tools, an origin value for app surfaces in the log |
| A mount as a tree node with children from the file system | leaves only under folders (`parent_not_folder`); agent nodes under a session leaf are rows drawn from a data source and not stored (`renderer/panes/tree/AgentRows.tsx`, rendered by `renderer/panes/TreePane.tsx`; 0027 section 3) | the `mount` surface type, the rows, the listing service |
| Agents limited to appends | `ui_remove_node`, `ui_rename_node` and `ui_move_node` are MCP tools for any node in the caller's folder (`core/commands/treeCommands.ts`), so an agent can remove a note leaf, and the cascade would remove the note and its revisions | a removal guard for note leaves that turns an agent's removal into an access request (section 4.4) |
| Live updates with debounce | nothing; `fsevents` is only a dependency of the dev tools | the watcher, adaptive to the mount's size (P50, P51, P57) |
| Unsaved edits against a change on disk: reload, keep mine, compare | nothing | the conflict banner and the compare view |
| Missing or renamed mount root with re-link | nothing | the root check (P50) |
| Real paths, symlinks that leave the mount, hidden files, size limits | the host tool rules of 0041 (`core/isolation/hostTools.ts`) for programs only | the path guard (P52) |
| Read-write toggle, agent access per mount off by default | nothing | the mount settings and their commands |
| A mounted file as a context attachment (R2) | no composer for Claude sessions | waits for a composer |
| Tokens and components for the UI | tokens of 0035 as `--agide-*` variables; `Banner`, `Toolbar`, `SegmentedControl`, `Menu`, `Popover`, `Switch`, `Dialog`, `IconButton`, `Chip`, `Badge`, `Hint`, `EmptyState`, `Table`, `Tooltip` in `renderer/ui` | the editor theme from the tokens |

### 2. Scope of the first slice

| Part | First slice | Waits for |
|---|---|---|
| Inline notes: create from a folder's menu, the tree's add menu and `note_create`; title from the first heading or "Untitled note"; autosave | yes | |
| The editor: Monaco source view with Markdown highlighting (0047), rendered view, split view, outline from the Markdown tree, plain text without rendering | yes | |
| The "Save to file" suggestion at the size setting, once per note, with "Not now" | yes | |
| File-backed notes: "Save to file" (dialog in the profile's notes directory), "Make inline", watch of the file, conflict banner with reload, keep mine and compare | yes | |
| Revisions kept across both storages | yes | |
| `note_create`, `note_read`, `note_append`, `note_edit`, `note_search`, `note_list` with folder scope, the observation switch and access requests (0043 section 4.10) | yes | |
| Agent appends and edits as proposals with a diff against a base revision, decided through the access request (Allow once, for this session, always, Deny) and in the merge view; the per-note setting `agentWrites`: `apply`, `review`, `none` | yes | |
| An agent's removal of a note leaf as an access request | yes | |
| Note links to tasks, notes and tree nodes (`agide:` links), plain URLs, the reverse lookup "notes that mention this" | yes | |
| "Make task" on a "- [ ]" line (creates the task, links the line) | yes | |
| "Capture as note" on an inbox card | yes, if 0043 gives the card slot (section 4.15) | |
| Search over notes (FTS5) with a search field in the notes view and `note_search` | yes | |
| Read-only mounts of a directory or a file with the adaptive watcher (section 4.8), lazy listing, the missing state and re-link | yes | |
| The read-write toggle, writes by the user from the editor | yes | |
| Agent read access to mounts (`mount_list`, `mount_list_dir`, `mount_read`), a per-mount switch off by default; a refused agent can ask (access request) | yes | |
| Agent writes to mounted files (`mount_write`), each one an access request with a diff, applied by the app's checked write | yes | |
| Path safety rules of section 4.9 | yes | |
| Deletes and renames of mounted files by agents | no | the write path in use |
| A standing agent write right on a mount | no | the user's answer C4 keeps agent access read-only; writes go by request |
| URL links mapped through the reference index (`external_refs`) | no | apps (0033, as 0043 section 2 decides) |
| Two-way sync of a "- [ ]" line and its task state | no | the tasks pane of 0043 in use |
| The notes editor as the task description editor | no | `tasks.notes` stays plain text in 0043; the slot of section 4.15 |
| Notes shown under a task or a session in the tree | no | a tree contract change; in the slice a note links to them and the task pane or session row shows the link |
| A folder's own note | no | the folder header of the layout |
| Quick capture from text selected in a terminal or a browser tab | no | selection sources in the terminal and browser surfaces |
| Search over mounted files | no | question 5 (an index per mount, off by default) |
| `.gitignore` filtering in mounts | no | a matcher or `git check-ignore` through `HostTools` |
| Opening other file types in their default application | no | a rule for executable types; the slice offers "Reveal in Finder" |
| A mounted file as a context attachment (R2) | no | a composer for Claude sessions |
| Substring search (`trigram`) | no | a need shown in use (P53: larger index) |

### 3. Amendments to 0034

| 0034 statement | Amendment | Reason |
|---|---|---|
| "Mounts add a node kind to the tree contract (0013): the tree needs nodes whose children come from the file system" | A mount is a leaf of surface type `mount`; its entries are rows drawn under the leaf from the mounts service, as agent rows are drawn under a session leaf (0027 section 3). `TreeNode`, the tree store, `ui_*` commands and the MCP folder scope stay unchanged | The tree keeps one contract; entries are never stored, so a vault of 20000 files never enters `tree_nodes` |
| A note is "a leaf in the tree under a project, a task or a session, or a folder's own note" | In the slice a note leaf lives in a folder. Its attachment to a task or a session is a link (`note_links`), shown in the task pane and on the session row. Leaves under leaves and a folder's own note wait | Tasks are rows of `tasks`, not tree nodes, and leaves cannot have children (`parent_not_folder`) |
| "Links ... through the external reference index of 0033" | Notes keep their own `note_links` (task, note, node, inbox item, URL). URL links map through `external_refs` when apps build it | 0043 defers the index to apps |
| "An agent edit appears as a diff the user accepts or rejects; append-only mode is a per-note setting" | Agents append (`note_append`) and edit existing text (`note_edit`) in the first slice. Every change is a proposal with a diff against a base revision. The per-note setting `agentWrites` decides: `apply` (changes apply at once as revisions by the agent), `review` (default: each change is an access request whose card shows the diff, 0043 section 4.10) or `none` (not allowed; refused without an item). The append-only mode becomes `apply` | The user's answer C2: editing existing text now, with the choice of applied at once, asked about, or not allowed |
| "agents never delete notes" (0034's guard) | An agent's removal of a subtree with note leaves is an access request (`note.remove`, Allow once or Deny); nothing is removed without the user's decision | The user's answer C6: the guard stays in the sense that the user decides |
| "The editor choice (CodeMirror or Lexical)" | Monaco for the source view and for the proposal and compare views (Monaco's diff editor); mdast for the outline, links, task lines and the rendered view (question 1, amended on 2026-11-28, section 14) | Section 4.11; the user's decision for one editor in the app (0047) |
| "The app watches the mounted path (recursive for directories, debounced)" | One recursive `fs.watch` per mounted directory in the main process; the event type is ignored; each batch lists its parent directories again; a mounted file is watched through its parent directory. The timings adapt to the mount's entry count (section 4.8): up to `liveMaxEntries` (1,000) a short debounce and a full walk every 30 s; above it a longer debounce with batching and rarer reconciles. A reconcile also runs on focus and on wake | P50 and P51: event types are unreliable, bursts lose a few percent of the events, a watcher on a file stops after an atomic save. P57: a full walk of 1,000 entries costs about 3 ms. The user expects small mounts and asked for near real time below about 1,000 files |
| "A removed or renamed mount root shows a missing state with a re-link action" | Kept; also a directory root whose device and inode differ from the stored ones is `moved` and needs the user's confirmation; a single file is identified by its path and kind, so an atomic save keeps access valid. A read rechecks the caller’s present folder before it answers with content, and a write before it replaces the file; a finished write is answered and logged as done, also when the caller moved meanwhile. A write under a session grant asks the broker again at replacement. Enabling hidden files preserves an in-flight call | P50: the watcher follows the path, so a directory recreated at the path would otherwise appear as the mount |
| "Files open in an editor suited to their type ... other types in a viewer or the system's default application" | Markdown and text open in the notes editor; other types show a metadata view with "Reveal in Finder". The default application waits | `shell.openPath` on an `.app`, `.command` or `.terminal` file runs it |
| "hidden files, `.gitignore` entries and very large files or directories are filtered or limited by settings" | Hidden names and a fixed list (`.git`, `node_modules`, `.DS_Store`) are hidden unless "Show hidden files" is on; `.gitignore` waits; the size and entry limits of section 4.12 | P52, P51 |
| "Search covers inline and file notes within the profile" | Kept; mounted files wait (question 5) | Indexing a vault reads every file |
| "the dialog opens in a notes directory in the profile's data directory" | Kept: `<profile data directory>/notes`. The confined agents' sandbox denies reads of the app root (0042), so a file note kept there is reached by agents only through the note tools | Notes and their files stay under the observation switch |
| "'Make inline' imports a file note back into the store" | The file stays on disk unchanged and is no longer watched | No silent deletion of a user's file |
| "The size that triggers the suggestion is a setting ... about one printed page" | Default 3,000 characters | |

### 4. Contracts

#### 4.1 Module layout

```
src/core
  notes        types.ts        Note, NoteSummary, NoteText, NoteProposal, NoteChange, NoteLink, NoteHit, NoteError, NoteService,
                               NoteEvent, NoteCaller, CreateNoteInput, SaveResult, ChangeResult
               schemas.ts      zod inputs of the commands (section 4.4) and the MCP tools (section 4.5)
               commands.ts     NOTE_COMMAND_INPUTS, registerNoteCommands (handlers answer "not built yet")
               notesMigrations.ts   module `notes`, migration 1 (section 4.2)
               settings.ts     NotesSettings and defaults (section 4.12)
               markdown.ts     MarkdownFacts: headings, links, task lines, from mdast (the contract of the parser)
               query.ts        ftsQuery(text): the word-by-word quoting of P53
               edits.ts        applyChanges(text, changes) and the rebase rule of section 4.6 (pure)
               InMemoryNoteService.ts, noteServiceContract.ts, notes.test.ts
  mounts       types.ts        Mount, MountEntry, MountRoot, Refusal, PathGuard, MountService, MountEvent, MountError, WatchTier
               schemas.ts, commands.ts (MOUNT_COMMAND_INPUTS, registerMountCommands)
               mountsMigrations.ts  module `mounts`, migration 1 (section 4.2)
               refusedRoots.ts the roots a mount may not have (section 4.9)
               watchTiers.ts   tierFor(count, current, settings) and the timings of each tier (pure, section 4.8)
               InMemoryMountService.ts, mountServiceContract.ts, mounts.test.ts
  surfaces     types.ts gains SURFACE_NOTE = 'note' and SURFACE_MOUNT = 'mount'
  tree         surfaceCatalog.ts gains both types (labels "Note" and "Mount"); neither is agent-creatable through ui_create_leaf
  commands     treeCommands.ts: TreeCommandDeps gains an optional removalGuard, which may raise an access request (section 4.4)
  access       the AccessBroker of 0043 section 4.10; notes and mounts register their handlers on it (no file of this record)
  browser      origin.ts: the fixed origins of app surfaces for the observation log (section 4.13)
  events       AppEvent gains NoteEvent and MountEvent
  profile      ProfileSettings.notes
src/main
  context.ts   Services gains notes and mounts; Desktop gains chooseSavePath, chooseMountPath, chooseOpenFile, revealInFinder
  modules.ts   notes and mounts initialized last (section 4.14)
  modules/     notes.ts, mounts.ts (stubs that migrate and register)
src/renderer
  panes/notes/   NotePane.tsx, NoteEditor.tsx, MarkdownView.tsx, Outline.tsx, ProposalView.tsx, ConflictBanner.tsx
                 (stubs; the editor, the diff view and the theme come from renderer/editor of 0047);
                 SurfacePane renders NotePane for `note`
  panes/mounts/  MountRows.tsx, MountFileView.tsx, MountSettings.tsx (stubs); TreePane renders MountRows under a `mount` leaf as it renders AgentRows
  panes/inbox/   CaptureNoteAction.tsx (stub), rendered through ItemCardExtras, the slot that 0043's c-m6 adds
  ui/icons.ts    SURFACE_ICONS.mount and the glyphs of the mount rows
```

`src/core/notes` and `src/core/mounts` stay free of Electron (the existing test covers them). The file system access of mounts and file notes lives in `core` behind interfaces (`NoteFiles`, `MountFs`) with Node implementations, so the contract suites run against a temporary directory.

#### 4.2 Tables and migrations

Module `notes`, migration 1, applied after `tree` and `inbox` (proposals refer to `inbox_items`; the item of a proposal is its access request, 0043 section 4.10). Checked against `node:sqlite` in the design run: each constraint refuses and accepts as stated, and removing a folder removes its notes, revisions, proposals, links and index rows. Run `decisions-amend` checked the changed columns (`agent_writes`, the `edit` kind, `changes`, `stale`) the same way: an edit without changes, an edit with text, an edit with more than 20 changes and the old value `append_only` are refused, and a proposal loses its item reference when the item goes. The contracts step c-notes added the table `note_recovery` (0046 decision 6) and tests every table and constraint on `node:sqlite` (`notesMigrations.test.ts`, `mountsMigrations.test.ts`).

```sql
CREATE TABLE notes (
  id TEXT PRIMARY KEY,                                   -- also the leaf's surface_id
  node_id TEXT NOT NULL UNIQUE REFERENCES tree_nodes(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  format TEXT NOT NULL CHECK (format IN ('markdown', 'text')),
  storage TEXT NOT NULL CHECK (storage IN ('inline', 'file')),
  body TEXT CHECK (body IS NULL OR length(body) <= 1000000),
  file_path TEXT,                                        -- real path (realpathSync.native)
  file_sha256 TEXT,
  file_size INTEGER,
  file_mtime_ms INTEGER,
  file_state TEXT CHECK (file_state IS NULL OR file_state IN ('ok', 'changed', 'missing', 'refused')),
  file_dev INTEGER,                                       -- device and inode of the file at the last save or locate: a file with more than one hard link is read only when they match
  file_ino INTEGER,
  file_refusal TEXT,                                      -- why a refused file is refused (protected, directory, pipe, device, not_regular, too_large, binary, not_utf8, hard_link, link, unreadable)
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  observe TEXT NOT NULL CHECK (observe IN ('off', 'on-demand')),
  agent_writes TEXT NOT NULL DEFAULT 'review' CHECK (agent_writes IN ('apply', 'review', 'none')),
  suggest_file TEXT NOT NULL DEFAULT 'pending' CHECK (suggest_file IN ('pending', 'shown', 'dismissed')),
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'agent')),
  created_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((storage = 'inline') = (body IS NOT NULL)),
  CHECK ((storage = 'file') = (file_path IS NOT NULL AND file_sha256 IS NOT NULL AND file_size IS NOT NULL
                               AND file_mtime_ms IS NOT NULL AND file_state IS NOT NULL)),
  CHECK ((created_by = 'agent') = (created_session_id IS NOT NULL))
);
CREATE TABLE note_revisions (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  body TEXT NOT NULL CHECK (length(body) <= 1000000),
  author TEXT NOT NULL CHECK (author IN ('user', 'agent', 'disk')),
  session_id TEXT,
  proposal_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (note_id, revision),
  CHECK ((author = 'agent') = (session_id IS NOT NULL))
);
CREATE TABLE note_proposals (
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('append', 'edit')),
  base_revision INTEGER NOT NULL CHECK (base_revision >= 1),
  text TEXT CHECK (text IS NULL OR length(text) BETWEEN 1 AND 20000),              -- append
  changes TEXT CHECK (changes IS NULL OR (json_valid(changes) AND json_array_length(changes) BETWEEN 1 AND 20)),  -- edit
  session_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'accepted', 'rejected', 'withdrawn', 'stale')),
  applied_revision INTEGER,
  item_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,  -- the access request's item; NULL when applied at once
  created_at TEXT NOT NULL,
  decided_at TEXT,
  CHECK ((kind = 'append') = (text IS NOT NULL)),
  CHECK ((kind = 'edit') = (changes IS NOT NULL)),
  CHECK ((state = 'pending') = (decided_at IS NULL)),
  CHECK ((state = 'accepted') = (applied_revision IS NOT NULL))
);
CREATE INDEX note_proposals_open ON note_proposals (note_id, state);
CREATE TABLE note_links (
  note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  target_kind TEXT NOT NULL CHECK (target_kind IN ('task', 'note', 'node', 'item', 'url')),
  target TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 2048),
  line INTEGER NOT NULL CHECK (line >= 1),
  task_line INTEGER NOT NULL DEFAULT 0 CHECK (task_line IN (0, 1)),
  PRIMARY KEY (note_id, ordinal)
);
CREATE INDEX note_links_by_target ON note_links (target_kind, target);
CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize = 'unicode61 remove_diacritics 2');
CREATE TRIGGER notes_fts_delete AFTER DELETE ON notes BEGIN
  DELETE FROM notes_fts WHERE rowid = OLD.rowid;
END;
CREATE TABLE note_recovery (                              -- the copy of a note that an agent's allowed removal took (0046 decision 6)
  id TEXT PRIMARY KEY,
  note_id TEXT NOT NULL,                                  -- the removed note's id; no foreign key, the note is gone
  folder_id TEXT NOT NULL,                                -- the folder of its leaf when it was removed; no foreign key
  ancestor_ids TEXT NOT NULL DEFAULT '[]',                -- the ancestor folders, nearest first (a JSON array), of a copy without a `removal_id`; `[]` in a copy with one
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  format TEXT NOT NULL CHECK (format IN ('markdown', 'text')),
  body TEXT NOT NULL CHECK (length(body) <= 1000000),
  observe TEXT NOT NULL CHECK (observe IN ('off', 'on-demand')),               -- the note's settings; the restored note has them again
  agent_writes TEXT NOT NULL CHECK (agent_writes IN ('apply', 'review', 'none')),
  created_by TEXT NOT NULL CHECK (created_by IN ('user', 'agent')),
  changed_at TEXT NOT NULL,                               -- the note's last change time, for the card
  removed_by_session_id TEXT NOT NULL,
  request_id TEXT REFERENCES inbox_items(id) ON DELETE SET NULL,   -- the removal's access request
  removed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,                               -- removed_at plus `recoveryDays`
  CHECK (expires_at > removed_at)
);
CREATE INDEX note_recovery_by_request ON note_recovery (request_id);
CREATE INDEX note_recovery_by_expiry ON note_recovery (expires_at);
```

Migration 3 stores the folders above the recovery copies once per removal, so the stored size grows with the number of notes and folders. Restore walks up through `parent_id`. A copy without a `removal_id` stays readable through its `ancestor_ids`.

```sql
ALTER TABLE note_recovery ADD COLUMN removal_id TEXT;     -- the removal that took the note; its folders are in note_recovery_folders
CREATE INDEX note_recovery_by_removal ON note_recovery (removal_id);
CREATE TABLE note_recovery_folders (                      -- each folder above the notes of one removal, once
  removal_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,                                -- no foreign key, the folder can be gone
  parent_id TEXT,                                         -- its parent at the removal; NULL at the top of the tree
  PRIMARY KEY (removal_id, folder_id)
) WITHOUT ROWID;
CREATE TRIGGER note_recovery_folders_delete AFTER DELETE ON note_recovery   -- the last copy of a removal takes the folders
WHEN OLD.removal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM note_recovery WHERE removal_id = OLD.removal_id) BEGIN
  DELETE FROM note_recovery_folders WHERE removal_id = OLD.removal_id;
END;
```

- The note's folder is the parent of its leaf. Moving the leaf moves the note's scope; no folder column can drift.
- `notes.title` and the leaf's title are the same text: the service sets both on create and on a title change from the first heading, and follows a rename of the leaf (`ui_rename_node`, also by an agent) into `notes.title` and the index. Leaf titles are visible to agents through `ui_list_tree` and `surfaces_list` whatever the note's `observe` is.
- `notes_fts` rows are keyed by the implicit `rowid` of `notes`. SQLite documents that `VACUUM` may renumber the implicit rowid of a table without an `INTEGER PRIMARY KEY`; the app runs no `VACUUM`, and a later one rebuilds the index (a review check on Node 22 saw no renumbering after deletes and `VACUUM`).
- `notes_fts` is a plain FTS5 table keyed by `notes.rowid`, written by the service: a file note's body is on disk, so triggers on `notes.body` cannot index it. The text indexed for a file note is the file's text up to the inline size limit.
- `notes.revision` counts every change of the text: a save, an applied agent change, a reload from disk. `note_revisions` keeps the text of some of those revisions. A row is written for the new revision when an agent change is applied (an accepted proposal, or a change under `apply` or a session grant, each with author `agent`, the session and the proposal id), at a reload from disk (author `disk`), at creation, and at most once per `typingRevisionMinutes` of the user's typing. At "Save to file" and "Make inline" the current text gets a row if it has none.
- The revision rule (0046 decision 5): every applied agent change, whether a request allowed it, the note's `agentWrites` is `apply` or a session grant allowed it, first writes a row for the text it replaces when the current revision has none. Text the user typed since the last typing revision is therefore recoverable after an agent change, and an edit's base revision is always available: a read by an agent also writes a row for the current text when it has none, so the revision the agent names in `note_edit` is kept. Every applied agent change is a proposal row too (`accepted`, `item_id` NULL when it applied at once), so the history names each agent change. Revisions older than `revisionDays` are removed at start, except the latest kept revision of each note.
- Removing a note leaf removes the note and its history; the file of a file note stays on disk. Open proposals end `withdrawn` and their access requests `withdrawn`. When an agent's allowed removal takes inline notes, `removeLeaves` first stores a recovery copy of each in `note_recovery` (text, title, folder, format, `observe` and `agent_writes`, creator, last change time, the session and the request) and the folders above the notes once for the whole removal in `note_recovery_folders`. It reads the tree once, whatever the depth of the notes. A copy is kept for `recoveryDays` (30) and restorable by the user as a new note with the same `observe` and `agent_writes` from the card of the resolved request (`note_restore`): into the stored folder if it exists and has room for a leaf, else into the nearest ancestor folder that does, else at the top of the tree; the answer is `{ note, folderId, placement }` with `placement` `stored`, `ancestor` or `top`, and the card says where the note went. An allowed removal of a folder removes the folder with its notes, so for that case the ancestor rule is the normal one. A removal by the user keeps today's behaviour: no copy, until the user decides on a trash. Pruning at start removes copies past their expiry.

Module `mounts`, migration 1, applied after `tree`:

```sql
CREATE TABLE mounts (
  id TEXT PRIMARY KEY,                                   -- also the leaf's surface_id
  node_id TEXT NOT NULL UNIQUE REFERENCES tree_nodes(id) ON DELETE CASCADE,
  given_path TEXT NOT NULL CHECK (length(given_path) BETWEEN 1 AND 4096),
  real_path TEXT NOT NULL CHECK (substr(real_path, 1, 1) = '/'),
  kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
  root_device INTEGER NOT NULL,
  root_inode INTEGER NOT NULL,
  mode TEXT NOT NULL DEFAULT 'read' CHECK (mode IN ('read', 'read_write')),
  agent_access TEXT NOT NULL DEFAULT 'off' CHECK (agent_access IN ('off', 'read')),
  show_hidden INTEGER NOT NULL DEFAULT 0 CHECK (show_hidden IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'missing', 'moved', 'refused')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX mounts_by_real_path ON mounts (real_path);
```

`agent_access` has no write value: agents hold no standing write right on a mount (the user's answer C4); each agent write is an access request (section 4.6). Mount entries, the entry count and the watch tier are never stored; the count is taken again at start.

#### 4.3 Types

```ts
// core/notes/types.ts
export type NoteFormat = 'markdown' | 'text';
export type NoteStorage = 'inline' | 'file';
export type NoteObserve = 'off' | 'on-demand';
/** apply: agent changes apply at once; review: each is an access request with a diff; none: refused. */
export type AgentWrites = 'apply' | 'review' | 'none';
export type FileState = 'ok' | 'changed' | 'missing' | 'refused';
export type NoteAuthor = { readonly kind: 'user' } | { readonly kind: 'agent'; readonly sessionId: string };

export interface Note {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly title: string;
  readonly format: NoteFormat;
  readonly storage: NoteStorage;
  readonly revision: number;
  readonly chars: number;
  readonly observe: NoteObserve;
  readonly agentWrites: AgentWrites;
  readonly suggestFile: 'pending' | 'shown' | 'dismissed';
  readonly createdBy: NoteAuthor;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly file?: { readonly path: string; readonly sha256: string; readonly size: number; readonly mtimeMs: number; readonly state: FileState };
  readonly pendingProposals: number;
}

export interface NoteText {
  readonly note: Note;
  readonly text: string;      // the requested range
  readonly offset: number;
  readonly totalChars: number;
  readonly truncated: boolean;
}

export interface CreateNoteInput {
  readonly folderId: NodeId;
  readonly title?: string;
  readonly format?: NoteFormat;
  readonly body?: string;
  readonly index?: number;
}

export type SaveResult =
  | { readonly status: 'saved'; readonly note: Note }
  | { readonly status: 'conflict'; readonly current: Note };                 // expectedRevision or the file hash differed

/** One replacement of `note_edit`: `oldText` must occur exactly once in the text it applies to. */
export interface TextChange { readonly oldText: string; readonly newText: string }

/** An agent's change. Agent text: untrusted. */
export type NoteChange =
  | { readonly kind: 'append'; readonly text: string }
  | { readonly kind: 'edit'; readonly baseRevision: number; readonly changes: readonly TextChange[] };

export type ChangeResult =
  | { readonly status: 'applied'; readonly revision: number; readonly proposalId: string }
  | { readonly status: 'proposed'; readonly proposalId: string };

/** The outcome of applying a change to the current text (section 4.6). */
export type RebaseResult =
  | { readonly ok: true; readonly text: string; readonly rebased: boolean }
  | { readonly ok: false; readonly reason: 'not_found' | 'ambiguous' | 'overlap'; readonly change: number };

export interface NoteProposal {
  readonly preferences?: true; // service-owned classification
  readonly id: string;
  readonly noteId: string;
  readonly change: NoteChange;
  readonly baseRevision: number;
  readonly sessionId: string;
  readonly state: 'pending' | 'accepted' | 'rejected' | 'withdrawn' | 'stale';
  readonly appliedRevision?: number;
  readonly requestId?: string;   // the access request (the inbox item) while it is open
  readonly createdAt: string;
  readonly decidedAt?: string;
}

export interface NoteLink {
  readonly targetKind: 'task' | 'note' | 'node' | 'item' | 'url';
  readonly target: string;
  readonly line: number;
  readonly taskLine: boolean;
}

export interface NoteHit {
  readonly noteId: string;
  readonly nodeId: NodeId;
  readonly title: string;
  readonly snippet: string;   // marked with the delimiters of section 4.10
  readonly rank: number;
}

/** Who calls the service. The commands derive it from `Caller`; an MCP caller carries its folder and session. */
export type NoteCaller = { readonly kind: 'ui' } | { readonly kind: 'agent'; readonly sessionId: string; readonly folderId: NodeId };

/** `CommandErrorCode` has no `conflict`: a command answers a `conflict` as `refused` with the current revision in the message. */
export type NoteErrorCode = 'not_found' | 'out_of_scope' | 'refused' | 'limit_reached' | 'conflict' | 'invalid_input' | 'failed';
export class NoteError extends Error { constructor(readonly code: NoteErrorCode, message: string) { super(message); } }

export interface NoteService {
  create(input: CreateNoteInput, caller: NoteCaller): Note;
  get(id: string): Note | undefined;
  read(id: string, range: { offset?: number; maxChars?: number }, caller: NoteCaller): NoteText;
  save(id: string, text: string, expectedRevision: number): SaveResult;                     // UI only
  /**
   * An agent's append or edit. `how` comes from the command: `apply` under `agentWrites: apply` or a session grant
   * (0043 section 4.10), `propose` under `review`. Validates an edit against its base revision; never asks the user itself.
   */
  change(id: string, change: NoteChange, caller: NoteCaller & { kind: 'agent' }, how: 'apply' | 'propose' | (() => 'apply' | 'propose'), options?: { readonly readGranted?: boolean | (() => boolean) }): Promise<ChangeResult>;
  /** The current text and the text with the pending proposals applied in order, as `decide` would apply them; the card's and the merge view's diff. */
  preview(proposalIds: readonly string[]): NotePreview;
  proposals(noteId: string): NoteProposal[];
  proposal(proposalId: string): NoteProposal | undefined;
  /** Accept rebases or ends `stale`; reject is independent of the text revision. */
  decide(proposalIds: readonly string[], decision: 'accept' | 'reject', expectedRevision: number, expected?: { readonly digest?: string; readonly requestId?: string }): Promise<Note>;
  /** The access broker's `note.remove` after an allow: removes the leaves through the tree service. */
  removeLeaves(nodeIds: readonly NodeId[], caller: NoteCaller & { kind: 'agent' }): void;
  relocate(id: string, path: string): Promise<Note>;                                         // UI only: a file note whose file is missing or refused, pointed at the file the user picked
  saveToFile(id: string, path: string, overwrite: boolean): Promise<Note>;                   // UI only
  makeInline(id: string): Promise<Note>;                                                     // UI only
  reloadFromDisk(id: string): Promise<Note>;                                                 // UI only
  setObserve(id: string, mode: NoteObserve): Note;                                           // UI only
  setAgentWrites(id: string, mode: AgentWrites): Note;                                       // UI only
  setFormat(id: string, format: NoteFormat): Note;                                           // UI only
  dismissSuggestion(id: string): Note;                                                       // UI only
  list(scope: { folderId: NodeId | null }, caller: NoteCaller): Note[];
  search(query: string, scope: { folderId: NodeId | null; limit?: number }, caller: NoteCaller): NoteHit[];
  links(noteId: string): NoteLink[];
  backlinks(target: { kind: NoteLink['targetKind']; target: string }, caller: NoteCaller): Note[];
  revisions(noteId: string): { revision: number; author: NoteAuthor | { kind: 'disk' }; createdAt: string }[];
  revisionText(noteId: string, revision: number): string;
  subscribe(listener: (event: NoteEvent) => void): Unsubscribe;
}

export type NoteEvent =
  | { readonly type: 'note.observe_changed'; readonly noteId: string; readonly mode: NoteObserve }
  | { readonly type: 'note.changed'; readonly noteId: string; readonly revision: number; readonly by: 'user' | 'agent' | 'disk'; readonly acceptedBy?: 'user' }
  | { readonly type: 'note.meta_changed'; readonly noteId: string }
  | { readonly type: 'note.proposal_changed'; readonly noteId: string; readonly proposalId: string; readonly state: NoteProposal['state'] }
  | { readonly type: 'note.file_state'; readonly noteId: string; readonly state: FileState };
```

```ts
// core/mounts/types.ts
export type MountMode = 'read' | 'read_write';
export type MountState = 'ok' | 'missing' | 'moved' | 'refused';

export interface Mount {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly title: string;
  readonly givenPath: string;
  readonly realPath: string;
  readonly kind: 'file' | 'directory';
  readonly mode: MountMode;
  readonly agentAccess: 'off' | 'read';
  readonly showHidden: boolean;
  readonly state: MountState;
  /** Followed at runtime, not stored (section 4.8). `undefined` until the first walk ended. */
  readonly entryCount?: number;
  readonly watchTier: WatchTier;
}

export type WatchTier = 'live' | 'relaxed';

/** The timings of one tier; both come from `ProfileSettings.notes.mounts.watch` (section 4.12). */
export interface TierTimings {
  readonly debounceMs: number;          // trailing quiet time before a batch runs
  readonly maxWaitMs: number;           // a batch runs at the latest this long after its first event
  readonly reconcileSeconds: number;    // re-list of the cached directories
  readonly walkSeconds: number;         // a full walk: the entry count, and every directory compared with its cache
}

/** A path relative to the mount root, POSIX separators, as the directory listing spells it; '' is the root. */
export type MountPath = string;

export interface MountEntry {
  readonly name: string;
  readonly path: MountPath;
  readonly type: 'file' | 'directory' | 'link' | 'other';
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly hidden: boolean;
  /** For links: where the real path lies. `outside` and `dangling` are shown and never opened. */
  readonly link?: 'inside' | 'outside' | 'dangling';
  readonly opensAs?: 'markdown' | 'text' | 'other';
}

export type Refusal =
  | 'absolute' | 'escapes' | 'leaves_mount' | 'missing' | 'not_regular' | 'too_large' | 'changed' | 'hidden' | 'hard_link' | 'binary' | 'read_only';
// `agent_access_off` is no refusal: an agent read of a mount with access off raises an access request (section 4.6).

export interface PathGuard {
  /** Lexical check, then realpathSync.native, then containment in the real root, then the file type (section 4.9). */
  resolve(root: MountRoot, path: MountPath): { ok: true; real: string; kind: 'file' | 'directory' } | { ok: false; reason: Refusal };
  /** The checked open of P52: O_NOFOLLOW and O_NONBLOCK, fstat, resolve again, compare device and inode, then read up to maxBytes from the descriptor. */
  readText(root: MountRoot, path: MountPath, maxBytes: number): Promise<{ ok: true; text: string; sha256: string; size: number; mtimeMs: number } | { ok: false; reason: Refusal }>;
  /** Temporary file with O_CREAT, O_EXCL and O_NOFOLLOW in the target's real directory, mode copied, then rename. */
  writeText(root: MountRoot, path: MountPath, text: string, expectedSha256: string | null): Promise<{ ok: true; sha256: string } | { ok: false; reason: Refusal | 'conflict' }>;
}

export interface MountRoot { readonly realPath: string; readonly device: number; readonly inode: number; readonly showHidden: boolean }

export interface MountService {
  create(input: { parentId: NodeId; path: string; title?: string }): Promise<Mount>;           // UI only
  get(id: string): Mount | undefined;
  list(scope: { folderId: NodeId | null }, caller: NoteCaller): Mount[];
  listDir(id: string, path: MountPath, caller: NoteCaller): Promise<{ entries: MountEntry[]; truncated: boolean }>;
  readFile(id: string, path: MountPath, range: { offset?: number; maxChars?: number }, caller: NoteCaller): Promise<{ text: string; sha256: string; totalChars: number; truncated: boolean }>;
  writeFile(id: string, path: MountPath, text: string, expectedSha256: string): Promise<{ sha256: string }>;  // UI only, mode read_write
  /** An agent's write after the user's allow (the `mount.write` handler); any mode; `null` creates a new file. */
  writeForAgent(id: string, path: MountPath, text: string, expectedSha256: string | null, caller: NoteCaller & { kind: 'agent' }): Promise<{ sha256: string }>;
  /** The card's diff of a requested write: the current text and its hash, read through the checked open. */
  previewWrite(id: string, path: MountPath, text: string): Promise<{ before: string; sha256: string | null; after: string }>;
  setMode(id: string, mode: MountMode): Mount;                                                 // UI only
  setAgentAccess(id: string, access: 'off' | 'read'): Mount;                                   // UI only
  setShowHidden(id: string, show: boolean): Mount;                                             // UI only
  relink(id: string, path: string): Promise<Mount>;                                            // UI only; also confirms `moved`
  reveal(id: string, path: MountPath): void;                                                   // UI only; Finder
  subscribe(listener: (event: MountEvent) => void): Unsubscribe;
  dispose(): void;
}

export type MountEvent =
  | { readonly type: 'mount.access_changed'; readonly mountId: string; readonly access: 'off' | 'read' }
  | { readonly type: 'mount.entries_changed'; readonly mountId: string; readonly directories: readonly MountPath[] }
  | { readonly type: 'mount.file_changed'; readonly mountId: string; readonly path: MountPath }
  | { readonly type: 'mount.state_changed'; readonly mountId: string; readonly state: MountState }
  | { readonly type: 'mount.settings_changed'; readonly mountId: string }
  | { readonly type: 'mount.tier_changed'; readonly mountId: string; readonly tier: WatchTier; readonly entryCount: number };
```

#### 4.4 Surface types, tree and commands

Surface types. `note` (`SURFACE_NOTE`) and `mount` (`SURFACE_MOUNT`) are registered by their modules. Both are created by their owners together with the leaf (`note_create`, `mount_create`), so neither joins `AGENT_CREATABLE_SURFACE_TYPES`; `ui_create_leaf` with either type is routed by the renderer to the owner's command (`createLeaf.ts`). The `note` type's `observe` is `{ modes: ['off', 'on-demand'], defaultMode: settings.defaultObserve }`, its snapshot `text` returns the note text through the same limits as `note_read`, `summary` returns the title and size. The `mount` type has `observe` `{ modes: ['off', 'on-demand'], defaultMode: 'off' }`, which mirrors `agentAccess` (`on-demand` is `read`). `surfaces_observe` serves browser tabs only today (`BrowserTools.observe`); in the slice agents read notes and mounts through `note_read` and `mount_read`, and `surfaces_observe` keeps answering `failed` for both. Dispatching it by surface type through `SurfaceTypeRegistry` waits.

Tree commands on note leaves. `ui_remove_node` from an MCP caller on a subtree that holds `note` leaves raises an access request `note.remove` (0043 section 4.10) in place of removing: nothing is removed without the user's decision (the user's answer C6). c-notes adds an optional `removalGuard(nodeIds, caller, signal): Promise<RemovalVerdict>` to `TreeCommandDeps` (`core/commands/removalGuard.ts`; the verdict is `'proceed'`, `{ removedIds }` or an `AccessCallResult`); the notes module fills it through the `RemovalGuards` object that `main/modules.ts` hands to the mcp module and to the notes module. The card lists per note the size, who created it and when it last changed (app facts) and the title (data), and says that the app keeps a copy of each removed inline note for 30 days; it offers Allow once and Deny. The decision carries the digest of what the card showed (ids, titles and revisions of the listed notes, `removalDigest` in `core/notes/removal.ts`); a difference at the decision, for example a rename between the card and the decision, answers `refused` and the card shows the new list (0046 decision 6). An allow in the call runs the `perform` of the request, which removes the subtree and keeps the copies, and `ui_remove_node` returns the removed ids; an allow after the call returned removes it at the decision through `NoteService.removeLeaves`, which checks again that every node still lies in the caller's folder and that the digest still matches (a note added since the request changes it and ends the request `stale`). A deny returns `{ access: 'denied' }` with the user's message and quiets further removal requests of that session for those notes. A subtree without note leaves is removed as today. After the guard says `proceed`, `ui_remove_node` checks the folder scope again before it removes the subtree. Renames and moves of note and mount leaves by agents stay allowed inside the caller's folder, as for every leaf; a rename changes the note's title (section 4.2).

Commands. The renderer calls every command through `invoke`. Rule of 0013 (`mcpExempt`, `checkParity`) as 0043 section 4.8 restates it: a command the renderer calls has a UI binding and is a tool, or states `mcpExempt`; `pnpm parity` lists it.

| Command | UI | MCP tool | Folder scope for agents | Notes |
|---|---|---|---|---|
| `note_create` | `{ menu: 'tree-node', accelerator: 'CmdOrCtrl+Alt+N' }` | yes | `folderId` in the caller's folder; default the caller's folder | section 4.5 |
| `note_read` | `{}` | yes | the note's leaf in the caller's folder; `observe` `off` raises a `note.read` request | section 4.5 |
| `note_append` | none | yes | the note's leaf in the caller's folder; `agentWrites` `none` refuses, `review` raises a `note.change` request | section 4.5 |
| `note_edit` | none | yes | as `note_append`; the caller must hold read access to the note (observation `on-demand`, a session grant for `note.read`, or a read of the note that the user allowed once for this session: the notes module remembers each such read until the session ends; under a session grant the `note_edit` handler passes `readGranted: true` to `NoteService.change` and makes no read first), else `refused` with "Read the note first; note_read asks the user" | section 4.5 |
| `note_search` | `{}` | yes | results within the caller's folder, `off` notes left out (no request: a search names no note) | section 4.5 |
| `note_list` | `{}` | yes | the caller's folder; `off` notes listed with their title (the leaf title is visible through `ui_list_tree` in any case) and without text | section 4.5 |
| `note_save` | `{}` | exempt: agents change notes through `note_append` and `note_edit`, which the user reviews | | `{ noteId, text, expectedRevision }` |
| `note_decide_proposal` | `{}` | exempt: only the user accepts or rejects an agent's change | | `{ proposalIds, decision, expectedRevision }`; the merge view's per-proposal decision; the card's decision goes through `access_decide` (0043) |
| `note_save_to_file` | `{ menu: 'tree-node' }` | exempt: the user picks a path in a dialog | | `{ noteId }`; main opens the dialog |
| `note_make_inline` | `{ menu: 'tree-node' }` | exempt: storage is the user's choice | | `{ noteId }` |
| `note_reload_from_disk` | `{}` | exempt: answers a conflict on the user's screen | | `{ noteId }` |
| `note_set_observation` | `{ menu: 'tree-node' }` | exempt: an agent cannot widen its own view (as `ui_set_observation`) | | `{ noteId, mode }` |
| `note_set_agent_writes` | `{ menu: 'tree-node' }` | exempt: an agent cannot widen its own write rights | | `{ noteId, mode }` |
| `note_set_format` | `{}` | exempt: a view setting of the user | | `{ noteId, format }` |
| `note_dismiss_suggestion` | `{}` | exempt: a view setting of the user | | `{ noteId }` |
| `note_revisions`, `note_revision_text` | `{}` | exempt: history view for the user; agents read the current text | | |
| `note_backlinks` | `{}` | yes | results within the caller's folder; notes whose observation is `off` are left out, since a link to a task or URL would tell the agent about their text | `{ targetKind, target }` |
| `note_make_task` | `{}` | exempt: the editor action; agents call `task_create` | | `{ noteId, line, expectedRevision }`: calls `task_create` in the note's folder and rewrites the line as `- [ ] [title](agide:task/<id>)`; the text of a line that is longer than a title follows the link |
| `note_capture_item` | `{}` | exempt: the user's capture from the inbox card | | `{ itemId }`: a note in the item's folder with the message and details quoted and an `agide:item/<id>` line |
| `note_get`, `note_proposals`, `note_proposal_preview` | `{}` | exempt: the editor and the merge view show them; agents use `note_read` and `note_list` | | `{ noteId }`, `{ noteId }`, `{ proposalIds }` (1 to 20 ids of pending proposals of one note, applied in order; the merge view's "All" and a selection; added by c-notes) |
| `note_locate` | `{}` | exempt: the user picks the file in a dialog | | `{ noteId }`: for a file note whose file is missing or refused (`FileStateBanner`, "Locate…"); main opens the dialog through `Desktop.chooseOpenFile`, then `NoteService.relocate` follows the file (added by c-notes after the review) |
| `note_reveal` | `{}` | exempt: it changes the user's screen | | `{ noteId }`: Finder shows the file of a file note through `Desktop.revealInFinder`; an inline note answers `invalid_input` (the note pane menu; added by c-notes after the review) |
| `note_recovery_list`, `note_restore` | `{}` | exempt: the card of a resolved removal shows the copies and only the user brings a note back | | `{ requestId? }`, `{ recoveryId }` (0046 decision 6, added by c-notes) |
| `mount_get` | `{}` | exempt: the settings popover shows it; agents use `mount_list` | | `{ mountId }` (added by c-notes) |
| `mount_create` | `{ menu: 'tree-node' }` | exempt: an agent cannot add paths of the user's disk to the tree | | `{ parentId }`; main opens one dialog that accepts a file or a directory (`Desktop.chooseMountPath()`) |
| `mount_set_mode` | `{ menu: 'tree-node' }` | exempt: an agent cannot make a mount writable | | `{ mountId, mode }` |
| `mount_set_agent_access` | `{ menu: 'tree-node' }` | exempt: an agent cannot widen its own view | | `{ mountId, access }` |
| `mount_set_show_hidden` | `{ menu: 'tree-node' }` | exempt: it widens what agents with access can read | | |
| `mount_relink` | `{ menu: 'tree-node' }` | exempt: the user picks the new path | | `{ mountId }` |
| `mount_reveal` | `{}` | exempt: it changes the user's screen | | `{ mountId, path }` |
| `mount_write_file` | `{}` | exempt: the user's editor; agents write through `mount_write`, which the user decides | | `{ mountId, path, text, expectedSha256 }`; refused unless `read_write` |
| `mount_list` | `{}` | yes | the caller's folder; mounts with access `off` listed with their title and `access: 'off'`, without entries, so an agent can ask (the leaf title is visible through `ui_list_tree` in any case) | |
| `mount_list_dir` | `{}` | yes | mount in the caller's folder; access `off` raises a `mount.read` request | `{ mountId, path? }` |
| `mount_read` | `{}` | yes | as `mount_list_dir` | `{ mountId, path, offset?, maxChars? }` |
| `mount_write` | none | yes | mount in the caller's folder; always a `mount.write` request unless the session holds a write grant for the file (per file, section 17) | `{ mountId, path, text, expectedSha256 }`; section 4.5 |

Main-only parts (not commands): the save and open dialogs and Finder go through `Desktop` (`chooseSavePath(defaultDir, defaultName)`, `chooseMountPath()` for a file or a directory, `chooseOpenFile()` for one existing file, `revealInFinder(path)`), so the modules stay testable without Electron. The renderer never sends a path the user typed to these commands; the dialog result stays in main.

Events on the app bus that cross IPC: `note.observe_changed`, `mount.access_changed`, `note.changed`, `note.meta_changed`, `note.proposal_changed`, `note.file_state`, `mount.entries_changed`, `mount.file_changed`, `mount.state_changed`, `mount.settings_changed`, `mount.tier_changed`. None carries note text or file content; the renderer reads through the commands.

#### 4.5 MCP tool schemas

Tools are on the `app` server, tool set `default` and `worker` (0041), scoped by the caller's folder. Every text a tool returns is data: the result carries `"untrusted": true` for text an agent or a file wrote, and the tool descriptions say so.

```ts
note_create:  { title?: string (1..200), body?: string (..20000), format?: 'markdown' | 'text', folderId?: string }
  -> { noteId, nodeId, revision }
  // the note starts inline, created_by agent; agentWrites 'review', observe from the setting
note_read:    { noteId: string, offset?: int >= 0, maxChars?: int 1..40000 (default 20000) }
  -> { noteId, title, format, storage, revision, offset, totalChars, truncated, text, untrusted: true }
     | AccessCallResult
  // observe off: a `note.read` access request (0043 section 4.10); a file note in state missing or refused answers
  // `failed` with the state
note_append:  { noteId: string, text: string (1..20000) }
  -> { status: 'applied', revision, proposalId } | AccessCallResult
  // apply (or a session grant): applied at once; review: a proposal and a `note.change` request, `applied` when the
  // user allows in the call; none: `refused`
note_edit:    { noteId: string, baseRevision: int >= 1,
                changes: [{ oldText: string (1..20000), newText: string (0..20000) }] (1..20) }
  -> { status: 'applied', revision, proposalId, rebased: boolean } | AccessCallResult
  // each oldText must occur exactly once in the text of baseRevision, and no two changes may overlap, else
  // `invalid_input` naming the change by index; a baseRevision older than the kept revisions answers `refused`
  // with the current revision; under apply a base that no longer applies (section 4.6) answers `refused` with
  // the current revision; under review the same check runs at the decision and a failure is `denied` with `stale`;
  // the caller needs read access to the note (section 4.4)
note_search:  { query: string (1..200), folderId?: string, limit?: int 1..50 (default 20) }
  -> { hits: [{ noteId, title, snippet, rank }], untrusted: true }
note_list:    { folderId?: string, limit?: int 1..200 (default 100), cursor?: string }
  -> { notes: [{ noteId, nodeId, title, format, storage, chars, updatedAt, observe, agentWrites, pendingProposals }], next?: string }
note_backlinks: { targetKind: 'task' | 'note' | 'node' | 'item' | 'url', target: string } -> { notes: [{ noteId, title }] }
mount_list:   { folderId?: string } -> { mounts: [{ mountId, title, kind, mode, access: 'off' | 'read' }] }
mount_list_dir: { mountId: string, path?: string } -> { entries: MountEntry[], truncated } | AccessCallResult
mount_read:   { mountId: string, path: string, offset?: int >= 0, maxChars?: int 1..40000 }
  -> { path, sha256, totalChars, truncated, text, untrusted: true } | AccessCallResult
mount_write:  { mountId: string, path: string, text: string (..1000000), expectedSha256: string (64 hex) | null }
  -> { status: 'written', path, sha256 } | AccessCallResult
  // always a `mount.write` request unless the session holds a write grant for the file (section 17); null creates a new file
  // (refused when a file exists); a hash that differs at the time of the write ends the request `denied` with
  // `conflict`; every refusal of section 4.9 holds; the file must be text (UTF-8, no NUL) within maxFileBytes
access_request_result: see 0043 section 4.10
```

`AccessCallResult` is `{ access: 'pending', requestId, note }` or `{ access: 'denied', requestId, reason, message? }` (0043 section 4.10); the tool descriptions say that a call may wait up to `access.waitSeconds` for the user and then return `pending`.

Limits per session: `note_create` 20 per 10 minutes; `note_append` and `note_edit` together 30 per 10 minutes; `mount_write` 20 per 10 minutes; pending proposals 10 per note and session (`limit_reached` beyond); the access request limits of 0043 section 4.10. A tool result stays under 40,000 characters (the 10,000-token rule of 0006).

Errors use the codes of `CommandError`: `not_found` for an unknown id, `out_of_scope` for a note or mount outside the folder, `refused` for `agentWrites` `none`, a stale revision, a session's quiet deny and the path refusals of section 4.9, `limit_reached` for the limits, `invalid_input` for schema errors and edits that do not fit their base. `observe` off and mount access off are no errors: they raise requests. An unknown note and a note in another folder answer as `ui_*` commands do (`requireInScope`). An agent whose session moves while its call runs reads `out_of_scope` as long as the call has changed nothing: the content of a read goes only to a session that has the note or mount in its folder at that moment, and a proposal without a request is rejected. An open request ends `denied` with the reason `scope` when the user allows it after the move. A finished change of a note or write of a mounted file, also one that the user allowed on the card or accepted in the merge view, is answered as done with its revision or hash, so the agent does not repeat it.

Each proposal belongs to the request that its call opened or joined; the card detail, the action and the merge settlement take the proposals of their own request. The settlement of a merge looks at the pending proposals of the request again, so an unseen proposal keeps its card open. It runs after a failed accept as well, and an accepted change that did not apply ends the request `denied`, reason `conflict` when the file of the note changed or is gone, else `stale`. An allow whose revision or proposal list moved while it waited in the note queue answers `refused`, and the card shows the changes that are left. An allow that meets a changed or missing file ends the request `denied`, reason `conflict`, with the text of the error; when an earlier change of the card was written already, the request ends `allowed` with the ids of the changes that did not apply, once no change of it is pending. Each waiting call answers from its own proposal’s state. The edit’s read grant is evaluated inside the note queue. Partial merge decisions refresh the request. An ended request rejects its own pending proposals inside the note queue, skips decided proposals, and logs a failure of rejection.

#### 4.6 Agent changes, proposals and access requests

Preferences corrections follow 0054 sections 3.6 and 3.13. Only the current live assistant in its recorded folder may propose on the exact recorded note/leaf identity. Its trusted revision must equal the stored revision to bypass the edit read gate; it gains no read grant or observation change. Both handler and queued service force a proposal despite Apply or session grants; `none` refuses. Protected targets and former-assistant identities offer once only. Missing or disposed policy refuses protected writes.

For preferences, acceptance requires the displayed ordered ids, their existing ids-only digest and note revision. The merge command forwards the digest; a card also carries its internal request id. The services recheck these inside the note queue and compare the card's entire pending membership, including after awaited file work. A mismatch keeps the card pending for refresh. Invalid or retired identity is terminal stale; a proposal after assistant exit or replacement needs the current assistant to propose again. Ordinary notes keep post-exit acceptance and omitted expected-field compatibility.

The strict path preflights every edit and final size, writes the complete displayed raw text as a single revision, and associates every selected proposal with it. The revision can name the first proposal as representative agent author. A failed later edit changes nothing. SQLite metadata and proposal updates commit together before cache updates and events. Ordinary per-proposal revisions, rebasing and partial outcomes remain as described below.

Actual user acceptance, including ordinary acceptance, emits `acceptedBy: 'user'` separately from agent revision author and `by: 'agent'`. Direct apply, rejection, disk reload and failed writes carry no marker. Strict merge settlement uses recorded outcomes, claims and announces the request once and performs no additional write or grant; unfinished requests cannot settle.

Both acceptance surfaces show the fixed "Proposed by Assistant" label, escaped session id and standing-instruction warning. The merge view keeps loaded ids, revision and digest together; a row needs its own single preview and All its full preview. Missing or stale previews disable acceptance without disabling rejection. A preferences preview shows the complete line diff of the access card as scrollable plain text, with visible escapes for hidden characters and no editor. Acceptance writes the original raw text.


For ordinary notes, every agent change to a note is a proposal row: an append (text added at the end) or an edit (a list of `oldText` to `newText` replacements against a base revision). The note's `agentWrites` decides what happens to it (the user's answer C2):

| `agentWrites` | The call | The card |
|---|---|---|
| `apply` | applies at once as a revision by the agent (proposal `accepted`, no item), after the text it replaces has a revision of its own (section 4.2); the editor marks the changed ranges with the agent mark until the user has seen them; undo through the revisions | none |
| `review` (default) | stores the proposal (`pending`) and raises or joins the session's `note.change` access request for the note; waits as 0043 section 4.10 says | the access request: the diff of every pending proposal of the request against the current text; Allow once, for this session, always (sets `apply`), Deny |
| `none` | `refused` ("Agent changes are off for this note"), no proposal, no item | none |

The choice between applying a change and proposing it reads the note's setting and the session's grants inside the note queue. A session grant for `note.change` on the note (from "Allow for this session") makes the call behave as under `apply` for that session, with the same revision rule: the text a change replaces is kept first, so text the user typed since the last typing revision can be brought back after an agent change under a grant (0046 decision 5). The session button of the card says: "Later changes of this session to this note, edits included, apply without a card." No session grant is made for a session without a running process (0043 section 4.10).

The access request for a note change:

- One open request per session and note: later changes of the session join it, and the card lists them in order. A change that arrives while a decision on that request runs gets a request of its own, and each card lists the changes of its own request. The item carries `payload { action: 'note.change', targetKind: 'note', targetId }`; the request id is the item id, and the detail carries a digest of the pending proposal ids in order. A joined proposal emits a request change so the open card loads its detail. The card's diff is the result of applying every listed proposal in order to the current text (`preview`), computed when the card opens and again before an allow is applied; `access_decide` carries the revision and proposal digest the diff was shown against; a mismatch answers `refused` and the card refreshes. The action checks the digest and selects the proposal ids together before accepting them.
- Allow once accepts the listed proposals; for this session also grants later changes; always also sets `agentWrites` to `apply` through `note_set_agent_writes`; Deny rejects them, with the user's message for the agent. The note pane's merge view (`ProposalView`) offers accept and reject per proposal; when no proposal of the request is pending, the request ends `allowed` (scope `once`) if any was accepted, else `denied`.
- Revisions: before the first accepted proposal is applied, a revision with the current text is written; each accepted proposal writes a revision with author `agent`, the session and the proposal id.

Rebase (`edits.ts`, pure):

- An append always applies: it goes after the current end with one newline between.
- The lines of an append or an edit take the line ending of the note (LF or CRLF) when all its lines have the same; a note with mixed line ends gets the change as the agent wrote it.
- An edit applies to the text of its base revision when the note is still at that revision. When the note moved on, each `oldText` must occur exactly once in the current text, and the matched ranges must not overlap; then the edit applies to the current text (`rebased: true`) and the card shows the diff against the current text. Otherwise the proposal ends `stale`: under `review` the request ends `denied` with reason `stale` and the current revision in the result, under `apply` the call answers `refused` with the current revision. The agent reads the note again and proposes anew.
- Proposals of one request apply in order; a proposal that no longer applies after an earlier one is `stale` alone, and the others go on.

Other rules:

- The editor rebases a remote change onto unsaved local edits when it touches no line the user changed (an append always qualifies; line ends are no change, and the merged text has those of the remote text, which must not be mixed); any other remote change while the buffer has unsaved edits shows the conflict banner.
- A file note: every applied change writes the file through the atomic write of section 4.7.
- The proposal text and the diff render in the source view only, never as rendered Markdown, until accepted.
- No command lets an agent accept, reject, change `agentWrites`, change `observe` or save a note; a removal of note leaves goes through the `note.remove` request (section 4.4).

Access requests of notes and mounts, registered on the broker of 0043 section 4.10 by the notes and mounts modules:

| Action | Raised by | Offered scopes | `perform` | `applyAlways` |
|---|---|---|---|---|
| `note.read` | `note_read` of a note with observation `off` | once, session, always | the read with the original range | `note_set_observation` to `on-demand` |
| `note.change` | `note_append`, `note_edit` under `review` | once, session, always | `decide(proposalIds, 'accept', revision)` | `note_set_agent_writes` to `apply` |
| `note.remove` | `ui_remove_node` on a subtree with note leaves | once | `removeLeaves` | none |
| `mount.read` | `mount_list_dir`, `mount_read` while agent access is `off` | once, session, always | the listing or the read with the original input, through the path guard | `mount_set_agent_access` to `read` |
| `mount.write` | `mount_write`, always | once; session only while the mount is `read_write` | `writeForAgent` with the agent's `expectedSha256` | none: agents hold no standing write right (C4) |

Agent writes to mounted files (the user's answer C4 and the read-write switch):

- The mount's read-write switch stays the user's: it governs the user's own editor, and no agent request changes it.
- In a `read_write` mount a write request offers Allow once and Allow for this session (later writes of the session to this file apply at once, each still through the checked write and listed in the session's grants; per file, section 17). Switching the mount to read-only ends every session write grant on it, for every file.
- In a `read` mount a write request offers Allow once only: the app performs that one write through the checked write of section 4.9, and the mount stays read-only for the user's editor and for every later request. The card says: "This mount is read-only. The app will perform this one write; the mount stays read-only." Decided by 0046 (decision 4): the app performs such single writes; the user reviews the decision (section 13).
- Each file gets its own request (the user's answer N1, 2026-12-04; section 17). The access target of a mount request is the mount and the path (`AccessTarget.path`, the segments that `mountPathSegments` of `pathRules.ts` gives for the requested path, joined by `/`, with the spelling of each name as the tool had it; `''` for the root and for the file of a one-file mount), so each file has its own card, decision, session grant, diff and expiry, and calls for different files of one mount wait and are decided independently. A second call of the same session on the same path while its request is open, with another input (another range, another text), is refused with the code `refused`, the id of the open request and a message that says to wait with `access_request_result`; the same input joins the open request. The mount handlers and the broker both refuse such a call (section 17).
- With agent access to the mount off and no `mount.read` grant, `mount_write` runs only the path-syntax and text checks before the request; the hash and existence checks run when the card opens and again before the write, and a stale hash or a missing file ends the request as `denied` with the reason `conflict`. A new file below a link that leads outside, onto a dangling link, or in a missing directory is refused before any card, with the rule of the checked write.
- The card shows the path (data, escaped) and the diff of the current file (read through the checked open at the time the card opens, and again before the write) against the agent's text; a new file shows its whole text. The write uses the agent's `expectedSha256`: when the file changed since the agent read it, the request ends `denied` with reason `conflict`, and the user's own unsaved buffer of that file is never overwritten (the editor's conflict banner applies).
- Deletes and renames of mounted files by agents wait (section 2).

#### 4.7 File-backed notes

Preferences acceptance reuses `NoteFiles.write` with the stored expected stamp. Missing, refused or conflicting files produce no accepted trust event. File writes and SQLite commits are separate: a file write followed by metadata failure reports a conflict; a subsequent disk reload remains untrusted. Later outside bytes never become accepted text. The local-provider limit of 0022 section 7 and 0054 section 3.6 applies; there is no cross-process file/database transaction.


- "Save to file": main opens the save dialog in `<profile data directory>/notes` with the title as file name (`.md` or `.txt`). The service resolves the chosen directory to its real path, refuses a target inside a refused root (section 4.9), writes a temporary file with `O_CREAT`, `O_EXCL` and `O_NOFOLLOW` in that directory and renames it to the target. An existing target was confirmed by the dialog's own overwrite question; the service replaces it in the same way. The note keeps its id, revisions, links and proposals; `body` becomes `NULL`, the file fields are set, the index row keeps the text.
- Saving a file note compares the file's SHA-256, size and modification time with the stored ones first; a difference is a conflict (the editor's banner). A byte order mark belongs to the file and not to the text of the note: a read leaves it out, and a save writes it again. A file with more than one hard link is replaced like any other (the link to the other name ends, P52); the editor says so once. A read that the app starts itself (the watcher, a reload) refuses a regular file with more than one hard link unless its device and inode are the ones stored at the last save or locate (`file_dev`, `file_ino`): a file that gets a second name by an agent's `ln` or is replaced by a link to another file is `refused` with the cause `hard_link`, and the banner says so. The user's own Locate of a chosen file stores the identity, so a file that has two names by the user's choice keeps working.
- Watch: one non-recursive watcher per distinct parent directory of file notes, filtered by name (P50). A change reads the file through the checked read, updates the hash, the index and `revision` with author `disk` when the text differs, and emits `note.changed`. A missing file sets `missing`; a path that now leaves its directory through a link, or is no longer a regular file, sets `refused`. Both show a banner with "Locate…" (the open dialog, `note_locate`: the note follows the file it is pointed at, reads its text and keeps a text that differs as a revision by `disk`) and "Make inline from last text".
- "Make inline": the text becomes `body`, the watcher stops, the file stays.
- The notes directory is created with mode 0700 on first use.

#### 4.8 Mount watcher and listing

An open mounted file refreshes after file or listing changes anywhere in its mount, recovery of the mount, and window focus. Reads coalesce while one is running. A dirty document retains its conflict handling. Single-file mounts compare size, modification time and inode during reconciliation and walks, also with the file from before a time when it was missing.


- Create: main opens the folder or file dialog; the service resolves the real path with `realpathSync.native`, refuses the roots of section 4.9, stores the given and real path with the device and inode, and creates the leaf with the base name as title.
- Listing is lazy: `mount_list_dir` resolves the directory through the path guard, takes its device and inode, lists it with `readdir` and `lstat` per entry, resolves it again and discards the listing (`changed`) when the real path or the identity differs, so a directory swapped for a link during the listing does not show the names of the outside directory. It sorts directories first then names (locale compare), hides hidden names unless `showHidden`, and stops at `maxEntriesPerDirectory` with `truncated`. The renderer keeps the expanded directories and asks again on `mount.entries_changed`.
- One recursive `fs.watch` per mounted directory in the main process (P50, P51: no extra descriptors, no idle CPU, setup in about 1 ms at 20000 files). The callback ignores the event type and queues the filename. While "Show hidden files" is off, names below a hidden component are dropped from the queue.
- A batch lists again each parent directory it names that the service has cached, compares names, types, sizes and modification times with the cache, and emits one `mount.entries_changed` with the directories that differ and one `mount.file_changed` per changed file that an editor has open. A batch over `rescanEventThreshold` events lists every cached directory again. A batch also adds to the entry count the entries its re-lists gained and subtracts those they lost.

Adaptive watching (the user: "less files are more real-time and with more than 1000 files, the monitoring is less real-time"). The watcher is the same in both tiers; the tier sets the timings:

| | `live` tier: up to `liveMaxEntries` (1,000) entries | `relaxed` tier: more entries |
|---|---|---|
| Debounce (trailing) | 30 ms | 250 ms |
| A batch runs at the latest | 150 ms after its first event | 2,000 ms after its first event |
| Re-list of the cached directories (reconcile) | every 30 s | every 5 minutes |
| Full walk (the entry count, and every directory compared with its cache, cached or not) | every 30 s, together with the reconcile | every 30 minutes |
| On window focus and on wake (`Desktop.onResume` of 0043) | full walk | reconcile |

- Why these numbers (P57, `notes/probes-m6-notes.md`): a single change reaches the watcher after about 13 ms (median; 95th percentile 15 to 23 ms), and the events of a burst of 100 new files arrive within about 55 to 65 ms of its start, so a 30 ms trailing window gathers a burst into few batches and shows a change about 45 to 60 ms after it happened; 150 ms caps the delay under a stream of events. A full walk costs about 2 to 4 ms of CPU at 1,000 entries, so a walk every 30 s is about 0.01 % of one core. At 20,000 entries a walk costs about 55 ms and the count at mount time about 75 ms, so the relaxed tier walks rarely and batches longer (P51: a 100 ms window already held a burst of 2,000 changes in one batch).
- The entry count is measured at mount time by a walk (asynchronous, directory by directory, stopping at `maxScanEntries`; it does not enter linked directories, nor the fixed hidden list while hidden files are off) and followed as it changes: each batch adds and subtracts what its re-lists show, and each full walk sets it again. Until the first walk ends the mount runs in the `relaxed` tier.
- The tier changes with hysteresis: `live` becomes `relaxed` when the count passes `liveMaxEntries`, and `relaxed` becomes `live` when it falls below 90 % of it, so a mount near the limit does not switch at every batch. A change emits `mount.tier_changed`; the mount settings popover shows "<n> entries, updates within a moment" or "<n> entries, updates every few seconds".
- The thresholds and the timings are settings (section 4.12). The hard limits (`maxEntriesPerDirectory`, `maxScanEntries`) and the reconcile for lost events stay in both tiers, because bursts lose events (P51).
- Root: an event that names the root's own base name, or a failing listing of the root, checks the root. Gone: state `missing`. Present with another device or inode, or resolving to another real path: state `moved`, no entries shown until the user confirms with "Re-link" (P50: the watcher follows the path).
- A mounted file is watched through its parent directory with a name filter (P50).
- Open mounted files: the editor holds the text and its SHA-256; `mount.file_changed` reloads silently when the buffer is clean and shows the conflict banner when it is not.
- Linked directories are listed as `link` entries and never entered; FSEvents does not report changes behind a link (P50).

#### 4.9 Mount safety rules

File-note writes serialize by resolved target path. After syncing the temporary file and checking its directory, the writer compares the target's device, inode, size and nanosecond modification time immediately before replacement. Deletion returns missing; a changed target returns conflict. Existing mode bits are restored with chmod. Node offers no conditional rename, so an external write between the final stat and rename can escape this check.

Disk adoption commits the note text, search index, links, file stamp and revision together. Accepted proposals commit their revision and decision together. A file proposal records its intended content hash before publication; reconciliation completes a pending proposal when that hash matches the disk. Restoring a recovery copy consumes it in the note insertion transaction.


| Rule | How |
|---|---|
| Real paths | The root is stored as the real path of `realpathSync.native` (`/tmp` is `/private/tmp`; the case on disk is returned, P52). Every comparison uses real paths and the separator: a path is inside when it equals the real root or starts with the real root followed by `/` |
| Relative paths only | A tool or renderer path is relative, POSIX, without `..` after normalization and not absolute; otherwise `escapes` or `absolute` before any file system call |
| Symlinks that leave the mount | The real path of the target must be inside the real root; a link whose target lies outside, a chain that ends outside, a dangling link and a link to a device are listed as `link` entries with `outside` or `dangling` and refused on open (`leaves_mount`, `missing`). Links inside the mount open as their target |
| The swap between check and open | `readText` opens with `O_NOFOLLOW` and `O_NONBLOCK`, `fstat`s the descriptor, resolves the path again and compares device and inode; any difference is `changed`, and the content is read from the descriptor only after the comparison. `O_NOFOLLOW` checks only the last component, so the open itself does follow a parent swapped for a link; the second resolve and the comparison refuse it (P52, and a review check with the swap placed between the resolve and the open, and swapped back before the second resolve). The race is narrowed, not closed: Node has no `openat` and no way to ask the path of a descriptor, and a directory cannot be read through its descriptor on macOS (`ENOTDIR` for `/dev/fd/N`). The guard compares the descriptor with an `lstat` taken before the open, again after the second resolve and again after the read, and resolves the path once more after each comparison; a listing compares the identity of the directory before the readdir, right after it and at the end; every failing call answers `changed` and none throws. A sibling process that swaps a parent for a link and back as fast as it can leaked outside text in a few reads of tens of thousands before the narrowing and in none after it (`app/scripts/pathGuardRace.mjs`; the note `docs/measurements/w-mounts.md` has the figures); listings still showed an outside name in some runs. This is a residual risk next to C7, accepted by the user on 2026-12-03 (section 12, 'The read and list race'; later improvements in section 16) |
| A file that changes under the read | The guard compares size, modification and change time of the descriptor before and after the read. When one differs, it reads the file again after a short pause, a bounded number of times, so a save in place or a change of attributes by an indexer, a backup or a cloud folder does not refuse the file. A file that only grows during every read, such as a log, gives the start that the last two reads agree on; a write over it is a conflict. Any other file that never holds still is `changed` |
| File types | Only regular files open and only directories list; FIFOs, sockets and devices are `other` entries and refused (`not_regular`); `O_NONBLOCK` keeps a FIFO from blocking |
| Writes | From the user's editor in a `read_write` mount, and from an agent's `mount_write` once the user allowed it (in any mode; section 4.6). Both use the same checked write: a temporary file made with `O_CREAT`, `O_EXCL` and `O_NOFOLLOW` in the target's real directory, the old mode copied, then `rename`, which replaces a link in the last component and never writes through it (P52); `expectedSha256` must match the file on disk. Node has no `openat` or `renameat`, so a parent directory swapped for a link between the check and the `rename` moves the write outside the mount (review check: the outside file was replaced). The guard therefore `fstat`s the temporary file, resolves its directory again right before the `rename`, and after the `rename` resolves the target and compares its inode with the temporary file's; a difference is reported as an error with both paths to the user's editor; for an agent's write it goes to the app's log, and the agent learns only that the file could not be written. This narrows the window and reports the case; it does not close it (section 7) |
| Hidden files | Names that start with `.` and the fixed list `.git`, `node_modules`, `.DS_Store` are hidden unless "Show hidden files" is on. The rule applies to every component of the requested path and to every component of its real path below the real root, so a visible link inside the mount that points at `.env` is hidden as well; `mount_read` of a hidden path answers `hidden` while it is off |
| Hard links | A regular file with more than one link can be a second name of a file outside the mount (P52: `nlink` is the only sign). The user's editor opens it with a notice; `mount_read` refuses it (`hard_link`), since the main process reads files that an agent's sandbox may deny |
| Size | Files over `maxFileBytes` (5 MB) do not open in the editor and are refused to agents (`too_large`); text is decided from the first 8 KB (no NUL byte, valid UTF-8, P52), other files show the metadata view (`binary`) |
| Entries | `maxEntriesPerDirectory` (5,000) per listing with `truncated`; a reconcile stops at `maxScanEntries` (200,000) and marks the mount "partly watched" |
| Refused roots | `/` and the user's home directory itself; the app root (every profile's data, tools and Claude directories and the registry), the logs and crash dump directories, the Claude configuration of the default login, and the credential locations of `checkDenyRead` (0041, 0042), each with everything inside it; and any root that contains one of them. Every comparison uses real paths. A re-link follows the same list. A file note's target follows it too, with one exception: the profile's own notes directory (section 4.7), which lies inside the app root, holds file notes and is never a mount root |
| Read-write toggle | One action on the mount (menu, settings popover, `mount_set_mode`), applied at once, reversible; the tree row shows a Chip "read-write" while it is on |
| Agent access | Read-only and off by default, per mount (C4); `mount_list_dir` and `mount_read` for mounts in the caller's folder with access `read`, or after an allowed `mount.read` request; `mount_write` only after an allowed `mount.write` request; every refusal of this table stays a refusal and raises no request; each read and write is written to the observation log. After a read or a listing, and right before the `rename` of a write, the service checks again that the mount lies in the folder and is in state `ok`, and that the user has not re-linked it since the call began, also not to the same path. A single file that is saved in one step meanwhile keeps the call valid. Turning "Show hidden files" off invalidates a call that began with it on, while enabling it preserves the call; a read or a listing that no request or grant allowed also needs the access, and a write under a session grant the read-write switch. When the check fails, the agent gets no content and the file stays as it is. While access is `off` and the session holds no read grant for the path, only the lexical refusals (`absolute`, `escapes`, a hidden component in the requested path; `lexicalRefusal` in `core/mounts/pathRules.ts`) run before the request, and the file system refusals run for the card's detail and again in `perform`, so an agent without access cannot learn which paths exist from the difference between a refusal and a request (the finding of 0046; applied by c-notes, pending the user's review) |
| What the mount does not govern | An agent's own `Read`, `Grep` and `Bash` tools reach whatever its sandbox and permission rules allow, mount or not; the mount's switch governs the app's tools only. The mount settings popover says so |
| Names | File names render escaped (control and bidirectional characters, as in the review views of 0040); no name from a mount becomes a command argument without the user's click |

#### 4.10 Search and links

- `ftsQuery(text)` splits user or agent text on white space, doubles inner quotes and quotes each word (P53: an unbalanced quote is a syntax error); a trailing `*` on a word of at least 2 letters stays a prefix query. The words are joined with `AND`. The search field offers no other syntax in the slice.
- Results: `bm25` order for the user. For an agent `rank` is the number of matches in the title and the text, negated, and the hits are in that order, since `bm25` depends on every note of the index. Both get `snippet(notes_fts, 1, '\u0002', '\u0003', '…', 12)`; the renderer turns the delimiters into highlighted text spans, never into markup. The query is limited to the subtree of the folder, and `off` notes are left out for agents.
- The index is written in the same transaction as the note's text (inline) or after the file read (file notes).
- Links come from the mdast of each saved revision (`markdown.ts`): `agide:task/<id>`, `agide:note/<id>`, `agide:node/<id>` and `agide:item/<id>` links, and `http` and `https` URLs, each with its line; a list item with a checkbox whose text holds an `agide:task` link is a task line. `note_links` is replaced on each save. mdast reads a text of at most 10,000 characters, 1,000 lines, 1,000 quote and list markers, and bounded nesting, emphasis markers, brackets and backticks per block (`withinMdastBounds`); any other text is read by the linear line scanner of `markdown.ts`, and mdast still reads its first lines within those bounds. The two differ on known shapes (section 15).
- The preview checks the text before parsing, using the facts extractor's nesting, line and marker bounds with the preview's character limit. An iterative walk checks the parsed tree before recursive drawing. Rejected documents show their complete plain text with a notice.
- Each layout pane has an error boundary. A drawing failure shows the pane title, a plain explanation, Try again, and Open another leaf through the quick bar. Other panes remain available. The window draft store retains unsaved text through failure and retry. Each caught failure is logged once.
- The rendered view opens an `agide:` link in the app (the node, the task in the tasks pane, the item) and an `http` or `https` link in a browser surface of the note's folder (0021 section 9); other schemes show as text.
- "Link to…" in the editor opens a picker of tasks, notes and nodes of the profile and inserts `[title](agide:task/<id>)`.

#### 4.11 Editor component and tokens

Dependencies (exact versions at least two weeks old, chosen by the contracts step with the lockfile): `monaco-editor` 0.57.0 (0047 section 5.2: loaded on first use, the editor contributions without the language services, Monarch highlighting; shared with the file editor and the review), `mdast-util-from-markdown`, `mdast-util-gfm`, `micromark-extension-gfm`. No `@codemirror/*` package (amended 2026-11-28, section 14). No HTML renderer, no `remark-html`, no `rehype`.

| Component | Where | Built from | Notes |
|---|---|---|---|
| `NotePane` | `renderer/panes/notes/` | `Toolbar` (title, `SegmentedControl` Source, Split, Preview; `IconButton` Outline; `IconButton` observation eye with `Tooltip`; `Menu` with Save to file, Make inline, Agent writes, Format, Revisions, Reveal in Finder for file notes through `note_reveal`), `Badge` for pending proposals | rendered by `SurfacePane` for `note`; props `{ node, mode: 'edit' \| 'read' \| 'peek' }`; `peek` takes no focus (the peek mode 0043 leaves to notes) |
| `NoteEditor` | same | `CodeEditor` of 0047 (Monaco) with the Monarch `markdown` language for Markdown and `plaintext` for text; word wrap on, line numbers off; Monaco's find widget; the options of 0047 section 5.2 (no link detection, control characters and Unicode highlighting shown, no context menu) | value, `onChange`, `readOnly`; autosave 1 s after the last keystroke through `note_save`; Cmd+S saves at once; an applied agent change enters the model with `pushEditOperations` and the agent mark (0047 section 5.6) |
| `MarkdownView` | same | mdast to React elements | headings, paragraphs, emphasis, lists with checkboxes (read-only), quotes, code blocks in `surface.inset` without highlighting, tables, thematic breaks; raw HTML nodes render as text; images render as their alt text and URL, never fetched; links as in section 4.10; no `dangerouslySetInnerHTML` (the grep test of 0021 extends to `renderer/panes/notes` and `renderer/panes/mounts`) |
| `Outline` | same | list of headings in `type.small`, the current one in `selection` | click scrolls the source and the preview |
| `SuggestFileBanner` | same | `Banner` (info) with `Button` "Save to file" and quiet `Button` "Not now" | once per note when `chars` passes `suggestFileAtChars` |
| `ConflictBanner` | same | `Banner` (warning) with "Reload", "Keep mine", "Compare" | "Compare" opens `DiffView` of 0047 side by side (disk or the other writer on the left, the buffer on the right) |
| `ProposalView` | same | `DiffView` of 0047 (Monaco's diff editor), inline, read-only, word wrap, of the current text against the text with the pending proposals applied (`preview`); a list of the proposals beside it, where selecting one shows its own diff and "All" shows them together; `Button` "Accept", "Reject" per proposal, "Accept all", "Reject all"; a `Chip` "rebased" on a proposal that applies to a newer revision and a `Chip` "out of date" (`warning`) on a `stale` one | proposal text in the source font only; author line "Proposed by <session title>" in `text.secondary`; decisions here go through `note_decide_proposal`, and the open access request ends when none is pending (section 4.6) |
| `FileStateBanner` | same | `Banner` (danger for `refused`, warning for `missing`) with "Locate…" (`note_locate`), "Make inline from last text" (`note_make_inline`) | |
| `MountRows` | `renderer/panes/mounts/` | tree rows in the density of 0035 section 3.5, `Icon` per entry type, a link-out glyph with `Tooltip` "Points outside the mount" | drawn under a `mount` leaf like `AgentRows`; expand loads `mount_list_dir`; a `Chip` "read-write" on the leaf when on; the missing and moved states as a row with `Button` "Re-link" |
| `MountSettings` | same | `Popover` with `Switch` Read-write, `Switch` Agents can read, `Switch` Show hidden files, `Hint` "Agents' own file tools are governed by their sandbox, not by this switch", `Hint` "Agents can ask you to read or write here; you decide each time", a line with the entry count and the watch tier (section 4.8) | |
| `MountFileView` | same | `NotePane` in `read` mode for read mounts and in `edit` mode for read-write mounts, for Markdown and text files; other text files (code) open in the file pane of 0047 section 5.5 with the language from the file name; a metadata `Table` with "Reveal in Finder" for other types | |
| `CaptureNoteAction` | `renderer/panes/inbox/` | quiet `Button` "Capture as note" | rendered by `ItemCardExtras`, the slot of 0043's c-m6 |
| Note and mount access cards | none of this record | the `AccessRequestActions` card of 0043 section 4.9 shows the diff, the path and the titles from the handlers' `detail` | "Open note" and "Open file" focus the leaf the item links through `ui_focus_node`: for a note request the note's leaf, whose pane holds the proposals panel; for a mount request the mount's leaf |

Editor theme: the Monaco theme bridge of 0047 section 5.3 builds it from the resolved tokens of 0035 (Monaco refuses CSS variables, P73); the app's own marks use the CSS variables; no colour literal (`pnpm check:colours`). The note editor's parts take these tokens:

| Editor part | Token |
|---|---|
| background | `surface.content` |
| text | `text.primary`, `font.mono`, `type.body` size and line height for the source; `font.ui` and `type.body` for the rendered view |
| gutter and line numbers (off by default) | `text.tertiary` on `surface.content` |
| selection | `selection` (focused), `selection.inactive` |
| cursor | `accent.text` |
| active line | `surface.hover` |
| headings in the source | `font.weight.semibold` |
| links | `text.link` |
| code spans and blocks | `surface.inset` |
| search match | `warning.bg` |
| inserted text in the proposal and compare views | `success.bg`, removed `danger.bg` |
| agent-changed range (applied at once under `apply` or a session grant) | a left mark in `info.fg` |
| focus | `focus.ring` at `focus.width` |

#### 4.12 Settings

`ProfileSettings.notes`:

| Setting | Default |
|---|---|
| `suggestFileAtChars` | 3,000 |
| `defaultObserve` | `on-demand` (question 3, answered so) |
| `defaultAgentWrites` | `review` |
| `revisionDays` | 90 |
| `typingRevisionMinutes` | 10 |
| `recoveryDays` | 30 (how long the copy of a note removed on an agent's request stays restorable) |
| `mounts.maxFileBytes` | 5 MB |
| `mounts.maxEntriesPerDirectory` | 5,000 |
| `mounts.maxScanEntries` | 200,000 |
| `mounts.rescanEventThreshold` | 1,000 |
| `mounts.watch.liveMaxEntries` | 1,000 (back to `live` below 90 % of it) |
| `mounts.watch.live` (`debounceMs`, `maxWaitMs`, `reconcileSeconds`, `walkSeconds`) | 30, 150, 30, 30 |
| `mounts.watch.relaxed` (`debounceMs`, `maxWaitMs`, `reconcileSeconds`, `walkSeconds`) | 250, 2,000, 300, 1,800 |

The schema bounds the timings (debounce 10 to 5,000 ms, the latest run at least the debounce, reconcile and walk 10 s to 1 hour) so a setting cannot turn the watcher into a busy loop.

#### 4.13 Observation log

`note_read`, `note_search` hits, `mount_list_dir`, `mount_read` and `mount_write` write entries to `observation_log` (0026 section 6) with the tool, the node, the size and the outcome (`ok`, `requested`, `allowed`, `denied`, `error`; the type `ObservationOutcome` has the new values); no content. A read that an access request allowed is logged with the request id. The browser module owns the table and already has the writer, `ObservationService.record`; it refuses any `origin` that is not a web origin (`isBareOrigin`), and `new URL('agide://notes').origin` is `'null'`. The contracts step lets `record` accept the fixed values `app:notes` and `app:mounts` as the origin of app surfaces (`isLogOrigin` and `APP_SURFACE_ORIGINS` in `core/browser/origin.ts`, called by both implementations of `record` and tested in `origin.test.ts` and the observation contract), and the notes and mounts modules receive the browser module, whose `observation` is the `ObservationService`, through their deps.

#### 4.14 Order of module initialization

The modules of 0041 and 0043 keep their order, except that `extensions` comes right after `browser` (amended by 0049 section 4.17). `notes` (tree, profile, inbox, access, mcp, browser for the log writer) and then `mounts` (tree, profile, access, mcp, browser) come last, before the final `mcp.start()`; each registers its access actions on the broker of 0043 at start. Dispose runs in reverse, so watchers close before the store, and the handlers are unregistered before the broker goes.

#### 4.15 Interface needed from 0043

0043 was drafted in parallel and amended with this record after the user's decisions. It keeps `tasks.notes` as plain text and defers the external reference index and notes as task descriptions (0043 section 2). These are the points the notes side needs:

| Need | From 0043 | Used for |
|---|---|---|
| The access broker: `AccessBroker`, `AccessActionHandler`, `AccessCallResult`, the `access_request_result` tool, the card, the grants, the delivery of decisions | 0043 section 4.10; contracts in c-m6, the real broker in w-access | every request of section 4.6 |
| A slot in `ItemCard` for kind-independent actions | the `ItemCardExtras` stub of c-m6, rendered for every item; i-notes fills `renderer/panes/inbox/ItemCardExtras.tsx` and edits no line of `ItemCard.tsx` | `CaptureNoteAction` |
| A slot in the tasks pane's `TaskRow` and `TaskDialog` for linked notes | the `TaskNoteLinks` stub of c-m6 (`renderer/panes/tasks/TaskNoteLinks.tsx`, `{ taskId }`), called by w-tasks-ui; i-notes fills the stub with the notes component of w-editor | "Notes that mention this task" through `note_backlinks` |
| A description editor slot in `TaskDialog` | the Field textarea behind a `TaskDescriptionEditor` component with `{ value, onChange }` | the notes editor later (section 2); no change in the slice |
| `task_create` returns the task with its id, and `task_update` sets the state | exists (`taskCommands.ts`) | "Make task" |
| A focus action for a task by id | `tasks_focus { taskId }` or the pane's selection in the shared context; 0043 as drafted has neither, so until one exists the link focuses the task's folder with the existing `ui_focus_node` | `agide:task/<id>` links |
| `Desktop.onResume` | section 4.6 of 0043 | the mount reconcile on wake |

### 5. Builder tasks

| Step | Slice | Owns | Must not edit |
|---|---|---|---|
| c-notes (contracts) | the types, schemas, migrations, settings, in-memory services and contract suites of section 4; `SURFACE_NOTE`, `SURFACE_MOUNT`; command registration with handlers that answer "not built yet"; `Services`, `Desktop` additions; module stubs; renderer stubs and the `SurfacePane` and tree-row hook points; the origin rule of `ObservationService.record` for app surfaces (section 4.13); the removal guard of `ui_remove_node` with its access request seam (section 4.4); the pure `edits.ts` and `watchTiers.ts` with their tests (the rebase rule and the tier choice are contracts); the dependencies of section 4.11 with the lockfile; `docs/parity.md` | `core/notes/{types,schemas,commands,notesMigrations,settings,markdown,query,edits}.ts`, `InMemoryNoteService.ts`, `noteServiceContract.ts`; `core/mounts/{types,schemas,commands,mountsMigrations,refusedRoots,watchTiers}.ts`, `InMemoryMountService.ts`, `mountServiceContract.ts`; `core/surfaces/types.ts`, `core/tree/surfaceCatalog.ts`, `core/commands/treeCommands.ts` (the guard, with its test), `core/events/index.ts`, `core/profile/types.ts`, `core/profile/schemas.ts`, `core/browser/origin.ts` (with its test); `main/context.ts`, `main/modules.ts`, `main/modules/{notes,mounts}.ts` stubs; `renderer/panes/SurfacePane.tsx`, `renderer/panes/TreePane.tsx` (the `MountRows` call beside `AgentRows`), `renderer/panes/tree/createLeaf.ts`, `renderer/panes/tree/leafDecorations.tsx`, the stubs under `renderer/panes/notes/` and `renderer/panes/mounts/`, `renderer/ui/icons.ts`; `package.json`, lockfile | other modules |
| w-notes | `SqliteNoteService` (store, revisions, proposals of both kinds, the rebase at decision, links, the index), `NoteFiles` (save to file, make inline, reload, the parent-directory watcher), the mdast extraction of `markdown.ts` behind its contract, the command handlers with `note_edit`, `note_locate` (`Desktop.chooseOpenFile`, then `NoteService.relocate`) and `note_reveal` (`Desktop.revealInFinder`), the access handlers `note.read`, `note.change` and `note.remove` registered on the broker (against the in-memory broker of 0043's c-m6), the removal guard's notes check, the module | `core/notes/**` except the contract files and `noMarkup.test.ts`; `main/modules/notes.ts` and `main/modules/notesModule.test.ts` | the contract files, `core/mounts/**`, `renderer/**`, `main/desktop.ts`, `main/dialogHook.ts`, `main/modules/{notesModuleGraph.test,mountsModule.test,notesTestKit}.ts`, `scripts/mutation-checks.mjs` |
| w-mounts | `NodePathGuard`, `MountWatcher` with the tiers, the entry count and the hysteresis, `SqliteMountService`, the listing and reconcile, the root checks, the command handlers with `mount_write`, the access handlers `mount.read` and `mount.write`, the module, the `Desktop` dialog and Finder implementations (`chooseSavePath`, `chooseMountPath`, `chooseOpenFile`, `revealInFinder`, `onFocus`) with the quiet variant of `createQuietDialogs` for hidden runs | `core/mounts/**` except the contract files; `main/modules/mounts.ts` and `main/modules/mountsModule.test.ts`; `main/desktop.ts` (dialogs, Finder, the quiet dialogs under the key `__agideDialogs`), after 0043's w-inbox-ui has finished its `onResume` change there | the contract files, `core/notes/**`, `renderer/**`, `main/index.ts`, `main/dialogHook.ts`, `main/modules/{notesModuleGraph.test,notesModule.test,notesTestKit}.ts`, `scripts/mutation-checks.mjs` |
| w-editor | the note pane, the note editor and the proposal and compare views on the `CodeEditor` and `DiffView` of 0047's w-monaco (amended 2026-11-28; the editor host and the theme bridge are w-monaco's), rendered view, outline, banners, the rebased and out-of-date marks, the agent mark; mount rows, settings with the tier line, and file view; the "Locate…" and "Reveal in Finder" actions (`note_locate`, `note_reveal`); the capture action; the task note links; the grep test of 0021 for the new directories; the e2e specs and the `notes` phase of `pnpm visual-check` | `renderer/panes/notes/**` (with the task note links component), `renderer/panes/mounts/**`, `renderer/panes/inbox/{CaptureNoteAction,RestoreRemovedNotes}.tsx`, `renderer/panes/tree/removeConfirm.ts` (new) and the removal call site of `renderer/panes/TreePane.tsx` (the confirmation for the user's own removal of notes, decided 2026-12-02), `core/notes/noMarkup.test.ts` (the one file of `core` it may edit: the roots already cover the directories of this record, and it adds a root only for a further directory), `e2e/notes.spec.ts`, `e2e/mounts.spec.ts`, `e2e/notesBackend.ts`, `scripts/lib/visual/phaseNotes.mjs` (the contracts step of 0047 created the file and the `notes` entry of `scripts/visual-check.mjs`, which no builder edits) | the rest of `core/**`, `main/**`, `renderer/editor/**` (0047), the contract files, `renderer/ui/icons.ts`, `scripts/mutation-checks.mjs` |
| i-notes (integration) | wiring with the real access broker, the 0043 slots, the note links on the session row, the parity table, the real module graph test, the real-Claude script | `main/modules.ts` (order only), `renderer/panes/inbox/ItemCardExtras.tsx` and `renderer/panes/tasks/TaskNoteLinks.tsx` (the stubs of 0043's c-m6), the note link count in `renderer/panes/tree/SessionDecorations.tsx`, `scripts/e2e-real-notes.mjs`, `scripts/mutation-checks.mjs` (the entries of the three builders), the coverage exclusions of `vitest.config.ts` for harness files the builders name, `app/README.md`, section 15 of this record (the differences the builders report) | builder files except for a fix the review asks for |

Order, aligned with 0043 section 5:

1. 0043's c-m6 (with the access contracts and the slots) and its review.
2. c-notes, reviewed by another agent; it starts after c-m6, since both edit `main/context.ts`, `core/events/index.ts` and `docs/parity.md`, and 0043 changes the module order in `main/modules.ts`. It may run beside 0043's builders of step 2, whose files it does not touch.
3. w-notes, w-mounts and w-editor in parallel against the in-memory services, the contract suites and the in-memory access broker of c-m6.
4. i-notes after them, after 0043's w-access (the real broker) and w-tasks-ui (the `TaskNoteLinks` call), and after 0043's w-inbox-ui for `main/desktop.ts`; its end-to-end runs and its real-Claude script test the rule of one request per file of a mount (section 17).

Each step's work is reviewed by an agent that did not write it (0003); a finding goes back to the owner of the file. The real-Claude script runs last.

Amendment of the builder table by the contracts step c-notes (2026-11-28). The files the row of c-notes names are as written, with these additions, which the step created so that no builder edits a contract file or another builder's file: `core/commands/{removalGuard,commandTable}.ts`, `core/notes/{index,removal,InMemoryNoteFiles,markdownFactsContract}.ts` and their tests, `core/mounts/{index,pathRules,InMemoryMountFs}.ts` and their tests, `main/modules/refusedRootsLayout.ts` (its builder is w-mounts), `main/dialogHook.ts` (the quiet dialogs; w-mounts uses it in `main/desktop.ts`), `main/modules/notesModuleGraph.test.ts` (the cases that hold for notes and mounts together and do not change when the handlers are built: the order of the services, the add menu, the tool lists, the validation of the inputs; i-notes owns it, no builder edits it), `main/modules/notesTestKit.ts`, `core/notes/schemas.test.ts`, `renderer/panes/tree/addMenu.ts`, the per-module tests `main/modules/notesModule.test.ts` (w-notes) and `main/modules/mountsModule.test.ts` (w-mounts), which replace their `not_built` rows with the tests of the handlers, the stubs `renderer/panes/notes/{types,NoteEditor,MarkdownView,Outline,SuggestFileBanner,FileStateBanner,NoteDecorations,NoteBacklinks}`, `renderer/panes/mounts/MountDecorations.tsx` and `renderer/panes/inbox/{CaptureNoteAction,RestoreRemovedNotes}.tsx`, `NOTE_ICONS` (with the glyph of "Locate…") and `MOUNT_ENTRY_ICONS` in `renderer/ui/icons.ts`, the dependency overrides in `pnpm-workspace.yaml`, and small changes outside the row (`core/browser/{types,InMemoryObservationService,SqliteBrowserStore,observationServiceContract,index}.ts`, `core/commands/index.ts`, `main/modules/mcp.ts`, `renderer/panes/tree/treeIcon.ts`, `vitest.config.ts`), listed in `docs/measurements/c-notes.md`. Where the table above says "except the contract files", the contract files are every file that c-notes wrote in `core/notes`, `core/mounts` and `core/commands`: a builder adds files of its own (named in section 15) and edits none of them, and the barrels `core/notes/index.ts` and `core/mounts/index.ts` are edited by i-notes only, since builders import new files by direct path.

Shared files that no two parallel builders edit: `scripts/mutation-checks.mjs` belongs to i-notes (0047's i-editor edits it in its own step, after i-notes or by rebasing), and each builder gives its entries (prefix `w-notes `, `w-mounts `, `w-editor `) as a block in its measurement note and checks them from a copy of the script in its own temporary directory; `main/index.ts` is edited by nobody (the `TestHooks` of its test hooks are not extended: the quiet dialogs are a global key of their own that `main/desktop.ts` installs, as it does for `__agideNotifications`, and the end-to-end specs read and fill `__agideDialogs` through `app.evaluate`); `core/inbox/plainText.test.ts` and its `ROOTS` are edited by nobody (the inbox directories stay as they are; `core/notes/noMarkup.test.ts`, w-editor's, scans the notes and mounts directories); `docs/parity.md` changes only if a command changes, which no builder does. w-editor's end-to-end specs need the handlers of w-notes and w-mounts and the dialog hook of `main/desktop.ts`, which are built in parallel: w-editor writes them against the in-memory services through the `__agideApi` seam (`e2e/notesBackend.ts`, as `e2e/reviewBackend.ts` does for review) and i-notes runs them against the real app once w-notes, w-mounts and w-editor have merged.

Who fills which seam (section 15 has the full table): w-notes fills the note handlers, the access actions `note.read`, `note.change` and `note.remove`, the removal guard and the SQLite service from `main/modules/notes.ts`; w-mounts fills the mount handlers, the access actions `mount.read` and `mount.write`, the Node file system, the watcher and `main/desktop.ts` (the dialogs and Finder, plus `onFocus` and `onResume`, for notes too), and completes `main/modules/refusedRootsLayout.ts`; w-editor fills the renderer stubs; i-notes fills `ItemCardExtras`, `TaskNoteLinks`, `SessionDecorations`, the barrels and the `e2e:real-notes` script entry of `package.json`.

### 6. Test plan

- **Contract suites** (`pnpm test`): `describeNoteServiceContract` (in memory now; SQLite by w-notes): create from UI and agent, folder from the leaf, read ranges and truncation, save with revision check, conflict, append and edit under each `agentWrites` mode (applied, proposed, refused), an edit whose `oldText` occurs twice or not at all (`invalid_input`), overlapping changes, an edit on an `off` note without read access (`refused`) and the same edit after a read that the user allowed once in that session (accepted), proposal accept onto a newer revision (an append always, an edit rebased when each `oldText` is still unique, `stale` when not), one stale proposal among others of the same request, reject, the revisions written for each applied change, request coalescing per session and note, limits, `observe` off raising a `note.read` request (with the in-memory broker), list of `off` notes without text, search scope, the title following a leaf rename, `ui_remove_node` by an agent raising a `note.remove` request for a subtree with a note and removing nothing until an allow, a note added to the subtree while the request waits (`stale`), backlinks, revisions and their retention, leaf removal ending open proposals `withdrawn`. `describeMountServiceContract` (in memory now; Node file system by w-mounts, on temporary directories under the test's own directory): listing order and hidden names, truncation, read and write rules, every refusal of section 4.9 raising no request, access off raising a `mount.read` request, an agent write raising a `mount.write` request with the offered scopes of section 4.6 in a `read` and a `read_write` mount, the mount's mode unchanged by an allowed write, a session write grant ended by the switch to read-only, a write with a stale hash (`conflict`), a new file with `null` where a file exists, settings, root states.
  The suites `describeNoteServiceContract` and `describeMountServiceContract` (c-notes) hold the service-level cases: the cases of this list that need the access broker or a tool call (the `note.read`, `note.change`, `note.remove`, `mount.read` and `mount.write` requests raised by the handlers, the choice between `apply` and `propose`, the offered scopes, the session write grant and its end at the switch to read-only, the rename between the card and the decision that answers `refused`, the observation log, the limits of `mount_write`) are the handlers' own tests in w-notes and w-mounts, run against the in-memory broker of 0043. The service-level cases also cover the revision rule of 0046 (text typed after the last typing revision is recoverable after an agent change), the recovery copy (kept, listed, restored, used up, pruned after its days, none for a user's removal or a file note), and the existence rule (access off answers alike for a path that exists and one that does not), a file note that follows its file to a new path, backlinks that leave out `off` notes for agents, an edit under a session read grant, and the preview of several proposals against the text that accepting them gives.
- **Rebase and tiers** (pure): `applyChanges` and the rebase over a table of bases, current texts and changes (unique, missing, twice, overlapping, adjacent, empty `newText`, Unicode); `tierFor` over counts around `liveMaxEntries` with the hysteresis, and the timings of each tier from the settings with their bounds.
- **Unit**: the path guard over every case of P52 (links out and in, chains, dangling, `/dev/zero`, FIFO with a test timeout, hard link, `..`, absolute, case and NFC and NFD spellings, `/tmp` against `/private/tmp`, the parent swapped for a link between the check and the open with a hook in the guard, and swapped back before the second resolve; a visible link inside the mount to a hidden file; `mount_read` of a file with two links; a directory swapped for a link during a listing); the atomic write onto a link and onto a hard link, and with the parent swapped before the `rename` (reported as an error); `ftsQuery` with quotes, stars, empty text and Unicode; mdast link and task-line extraction; the watcher with a fake `fs.watch` and a fake clock that drops events (the reconcile finds them, within 30 s in the `live` tier and 5 minutes in the `relaxed` tier), floods events (one full re-list), names the root (state check), batches with the debounce and the latest run of each tier, follows the entry count through batches and walks, and switches tiers with the hysteresis, and with real FSEvents in an integration test that creates, saves atomically, renames, removes and moves the root; the single-file watch through the parent after two atomic saves; the refused roots against a profile layout; the migrations on `node:sqlite` (the checks of section 4.2).
- **MCP** (`core/mcp` harness): the tools listed for `default` and `worker` (`note_edit` and `mount_write` among them) and not for `reviewer`; folder scope and `out_of_scope` for each tool; `observe` off and mount access off answering `pending` after the wait (a lowered `access.waitSeconds`) and the tool's own result after an allow; every refusal of section 4.9 answering a refusal and posting no item; the limits; no exempt command is a tool (parity).
- **Real module graph** (`main/modules/*.test.ts`): both modules migrate after the others and register their access actions on the broker, the parity table has no missing row, a session's tool list.
- **e2e with hidden windows** (`AGIDE_HIDDEN=1`): create a note, type, autosave, reload the app and see the text; the suggestion banner at a lowered threshold and "Not now"; save to file with the dialog answered by a test hook of `Desktop`, then an external edit of the file shows the banner when the buffer is dirty and reloads when clean; make inline; an agent append and an agent edit through the fake CLI's `/tool` step appear as one access request with the diff, answered Allow once and Deny from the card, and per proposal in the merge view; "Allow always" sets the note to `apply` and the next change applies with the agent mark; an edit after the user changed the same line shows "out of date"; an agent's removal of a note waits for the card and removes nothing on Deny; the rendered view of a note with HTML, an image and a `javascript:` link shows text only and makes no request; mount a temporary directory, expand, create a file outside the app and see it appear, rename the root and see the missing state, re-link; a link to the outside is marked and does not open; the read-write switch and a save; an agent's `mount_read` with access off answered from the card, and an agent's `mount_write` into a read-only mount allowed once (the file changes, the mount stays read-only); a mount of about 1,500 files shows the `relaxed` tier and switches to `live` after files are removed; "Make task" on a "- [ ]" line creates a task.
- **Mutation targets** (`scripts/mutation-checks.mjs`): the containment check dropped or turned into a prefix check without the separator; `O_NOFOLLOW` or the device and inode comparison dropped; the regular-file check dropped; the write path opening the target directly; the refused roots ignored; `observe` off ignored by `note_read` or `note_search`; the folder scope dropped from `note_search`; a `review` append or edit applied without a decision; an edit applied to the current text without the uniqueness check of the rebase; a `stale` proposal applied; `note_edit` allowed on an `off` note without read access; accept without the revision check; `ftsQuery` without quoting; the parent re-list of a batch dropped; the single-file watch placed on the file; mount access off ignored by `mount_read` (read without a request); a `mount.write` performed without a decision; a session write grant offered in a read-only mount, or kept after the switch to read-only; an allowed write changing the mount's mode; a path refusal turned into a request; hidden paths readable while hidden; the hidden check applied to the requested name only; the removal guard dropped (a note removed without a request); the `live` tier kept above `liveMaxEntries`; the reconcile dropped in the `relaxed` tier; the revision of the replaced text not kept before an agent change; a removal without a recovery copy; a recovery copy that outlives its days; the file system check before the access check of a mount.
- **Real Claude** (`scripts/e2e-real-notes.mjs`, outside `pnpm test`): one Haiku session in an empty temporary folder with the app MCP server, `--max-budget-usd 0.25`, `--setting-sources user`, `--strict-mcp-config` with the app server only, the environment scrub of `probes/lib.mjs`; it calls `note_list`, `note_read`, `note_append` and `note_edit` (proposals, which the script allows once and denies through `access_decide`), `note_search`, a read of an `off` note (an access request that the script leaves past the wait, then allows, and the session reads the result with `access_request_result` after the notice) and `mount_read` before and after the access switch. A few cents.

### 7. Security

| Threat | Rule | Test |
|---|---|---|
| An agent reads a note that holds secrets | per-note `observe`; an `off` note is read only after the user allows an access request that names the note, and is left out of search, snippets and backlinks; titles stay visible as leaf titles (`ui_list_tree`), so a secret never belongs in a title; the switch is a UI command only; reads are logged with the request id | MCP tests; mutation "observe off ignored" |
| An agent rewrites or deletes a note | agent writes are `note_append` and `note_edit`; under `review` (the default) each is a proposal that applies only after the user's decision on the card or in the merge view; `apply` is the user's own setting, and every applied change is a revision the user can go back to; there is no agent save or setting command; an agent's removal of a subtree with a note leaf is a request that removes nothing until the user allows it, shows size, creator and last change from app facts, carries a digest of what it showed, and keeps a recovery copy of each inline note for 30 days | parity test; contract suite; mutations "change applied without a decision", "removal guard dropped" and "removal without a recovery copy" |
| An edit lands on other text than the agent saw | an edit names its base revision; it applies to a newer text only when each `oldText` is still unique there, else `stale`; the card shows the diff against the current text and `access_decide` carries the revision it showed | contract suite; mutations "rebase without the uniqueness check", "stale applied" |
| An agent probes the text of an `off` note through the errors of `note_edit` | `note_edit` needs read access to the note before any validation | contract suite; mutation |
| A stale card or view accepts a change onto other text | `expectedRevision` on accept and save | contract suite; mutation |
| An agent's access request lifts a hard limit of a mount | path, hidden, hard link, size, type and root refusals of section 4.9 never raise a request: the lexical ones are checked before it, the file system ones for the card's detail and again in `perform` | contract suite; mutation "path refusal turned into a request" |
| An agent without access to a mount finds out which paths exist | while access is `off` only the lexical refusals run before the request, so a path that exists and one that does not answer alike (0046 finding, applied by c-notes, accepted by the user on 2026-12-02) | contract suite; mutation "file system check before the access check" |
| An agent writes a mounted file | only through a `mount.write` request whose card shows the path and the diff; the write is the app's checked write with the agent's `expectedSha256`; no standing write right (C4); in a read-only mount only single writes, and the mount's mode never changes | contract suite; e2e; mutations "write without a decision", "session grant in a read-only mount", "write changes the mode" |
| Agent text in a note runs or loads something when rendered | mdast to React elements only; raw HTML as text; images not fetched; only `agide:`, `http` and `https` links act, and web links open in a browser surface of the folder; proposals render as source until accepted | e2e literal test; grep test for `dangerouslySetInnerHTML` |
| Agent text in a note acts inside the source editor (amended 2026-11-28: Monaco) | Monaco models are plain text; link detection off and links routed through the app (`registerLinkOpener`); no hover or markdown providers of the app, no `command:` links; control characters and confusable or invisible Unicode shown; Monaco's context menu off; the CSP without `'unsafe-eval'` or `'wasm-unsafe-eval'`, workers from the app's own files only (0047 sections 5.2 and 8, P77) | e2e of 0047 (a note with a `command:` and a `javascript:` link and bidirectional controls: nothing acts, the characters are marked, no request leaves `file:`) |
| Note or file text read by an agent carries instructions | tool results mark the text `untrusted`; the tool descriptions say it is data | MCP test of the field |
| An agent reaches files outside its folder through a mount | mount tools only for mounts in the caller's folder, reads with access on (off by default) or after an allowed request; paths relative and guarded; a mount of another folder answers `out_of_scope` as `ui_*` commands do (`requireInScope`) and raises no request | MCP tests |
| A link in a mount leads outside it | real-path containment; links outside are listed and refused | unit (P52 cases); mutation |
| A directory is swapped for a link between check and open | `O_NOFOLLOW` and `O_NONBLOCK` open, `fstat`, second resolve, device and inode compared | unit with the swap hook; mutation |
| A FIFO or device in a mount blocks or floods the app | regular files only; `O_NONBLOCK`; size limits | unit with a FIFO |
| A save in a read-write mount writes through a link to a file outside | temporary file with `O_EXCL` and `O_NOFOLLOW`, then `rename`, which replaces the link | unit; mutation "write opens the target" |
| A parent directory of a mount is swapped for a link to the outside between the check and the `rename` of a save (the user's, or an agent's allowed write) | not closed: Node has no `openat` or `renameat`; the guard resolves again before the `rename` and compares the inode after it, and reports a write that landed outside. It needs a program that can write inside the mount and wins the race; agent writes run only after the user's decision, one card each. The user accepted this race for read-write mounts (C7); 0046 decision 4 extends it to an agent's single allowed write in a read-only mount, confirmed by the user on 2026-12-02, and "mounts start read-only" is no mitigation for agent writes | unit with the swap hook; residual risk (section 9) |
| An agent makes a hard link to a file its sandbox denies inside a mount and reads it through `mount_read`, which runs in the unsandboxed main process | `mount_read` refuses files with more than one link (`hard_link`); whether the sandbox lets an agent create such a link is not verified | unit |
| A visible link inside a mount points at a hidden file such as `.env` | the hidden rule covers the real path below the real root | unit |
| A huge file or directory stalls the app | `maxFileBytes`, `maxEntriesPerDirectory`, `maxScanEntries`, lazy listing, the asynchronous count walk, the `relaxed` tier above `liveMaxEntries`, the rescan threshold, and bounds on the timing settings | unit with a flood; e2e at 20000 files (P51 sizes) |
| An agent floods the inbox with requests for notes and mounts | the limits and joins of 0043 section 4.10; one open change request per session and note; one request per file of a mount, joined per session, action, mount and path, within the open and window limits (section 17); the quiet deny for reads and removals | contract suite |
| The user mounts the app's own data or credentials, exposing them to agents with mount access | refused roots (section 4.9) for mounts, file note targets and re-links | unit against a profile layout; mutation |
| An agent uses its own file tools on a mounted path or a file note outside the notes directory | not a boundary of the mount: the agent's sandbox (`denyRead` of the app root and credentials, 0042) and the permission gate decide; the notes directory lies under the app root; the settings popover and the save dialog say so | e2e of the hint text; existing sandbox tests |
| A mounted root is deleted and a directory or link put in its place | device and inode stored; `moved` needs the user's re-link; the real path is checked again | unit; integration with real FSEvents |
| An external program edits a file note while the user types | hash, size and time compared before each write; conflict banner | e2e |
| Search text breaks the FTS query or reads other folders | word-by-word quoting; scope checked per hit | unit; mutation |
| Names from a mount spoof the UI | escaped rendering of control and bidirectional characters | renderer test |
| An agent floods notes or proposals | rate limits per session, pending limit per note, size limits, request coalescing | contract suite |
| Opening a mounted file starts a program | no default-application opening in the slice; "Reveal in Finder" only | e2e: no `shell.openPath` call (the `Desktop` fake records calls) |

### 8. Estimates

In 0005 units (working days for one engineer plus agents), low confidence:

| Part | Days as proposed | Days after the user's decisions | What changed |
|---|---|---|---|
| c-notes contracts | 0.5 to 1 | 0.75 to 1 | `note_edit` and `mount_write` schemas, the proposal kinds, the pure `edits.ts` and `watchTiers.ts` with tests, the async removal guard |
| w-notes | 2 to 2.5 | 2.5 to 3.25 | edit proposals, the rebase at decision, the access handlers of notes, the removal request |
| w-mounts | 1.5 to 2 | 2 to 2.75 | the adaptive watcher (tiers, count, hysteresis), agent writes through requests, the mount access handlers |
| w-editor | 2.5 to 3.5 | 3 to 4 | the proposal view for edits (rebased and out-of-date marks), the agent mark for applied changes, the tier line, more e2e |
| i-notes, reviews and their fixes, the real-Claude script | 1.5 to 2 | 1.75 to 2.25 | the real broker and the requests in the real-Claude script |
| First slice | 8 to 11 | 10 to 13.25 | |
| What waits (section 2) | 4 to 6 (with `note_edit` and agent writes to mounts) | 2.5 to 4 (the reference index links, two-way task lines, the task description editor, notes under tasks and sessions, capture from selections, mount search, `.gitignore`, context attachment, deletes and renames of mounted files by agents) | `note_edit` and agent writes moved into the slice |
| R27 in total | 12 to 17 | 12.5 to 17.25 | |

Amended 2026-11-28 (section 14): with Monaco the editor host, its workers and the theme bridge are 0047's w-monaco (counted there), so w-editor here is 2.5 to 3.5 days in place of 3 to 4, and the first slice of this record 9.5 to 12.75 days in place of 10 to 13.25 (about 730 to 980 summed agent minutes at the milestone 5 rate and 300 to 410 at the milestone 4 rate).

Amended 2026-12-04 (section 17): one request per file of a mount adds 0.5 to 0.75 day, so the first slice is 10 to 13.5 days; the grouped card of question N2 would add 0.75 to 1 day after it.

0034 guessed 8 to 12 days for all of R27; the editor (new dependencies, a rendered view without HTML, the merge view) and the mount safety rules are the larger parts. The access broker itself is counted in 0043 (w-access, 1.5 to 2 days). At the milestone 5 rate (about 77 build minutes per estimated day, 0042) the first slice is about 770 to 1,020 summed agent minutes (was 620 to 850); at the milestone 4 rate (about 32), about 320 to 420 (was 260 to 350).

### 9. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| Monaco's size and its load on first use (amended 2026-11-28; was the CodeMirror maintainer risk and the risk of a second editor for R9, both gone with the user's decision for one editor) | a slower first open of the note pane | loaded on first use and shared with the file editor and the review; about 5.1 MB minified with its workers, about 0.25 s from the first open to a tokenized render (0047, P70 and P71); the editor sits behind `NoteEditor`'s props |
| Monaco is a code editor, not a prose editor | a plainer writing feel for notes than a Markdown editor | word wrap, no line numbers, the rendered and split views of this record; a note-specific feel is a later request |
| The rendered view differs from other Markdown tools (GFM details, HTML in notes) | user surprise | mdast with GFM; HTML shown as text by design; round-trip tests with the user's own notes before the slice ends |
| FSEvents loses events in bursts (P51) | a stale listing | parent re-list per batch, reconcile on focus, wake and timer in both tiers; a full walk every 30 s in the `live` tier |
| A mount near `liveMaxEntries` switches tiers often, or a burst of new files pushes a small mount into the `relaxed` tier | timings that change under the user | hysteresis (back to `live` below 90 %); the tier line in the settings popover; the thresholds are settings |
| The `live` tier's walk every 30 s costs more than P57 measured (a slow or network volume, a busy machine) | CPU and disk work while idle | the walk is asynchronous; a walk that takes longer than a tenth of its interval moves the mount to the `relaxed` tier until the next count (w-mounts) |
| A parent swapped for a link while an agent's allowed read or listing runs, by a process that can change the mount (the narrowed race of section 7) | text or names from outside the mount reach the agent | the narrowing of section 7; reads and listings of a mount for agents need the user's access first; accepted by the user on 2026-12-03 (section 12); closing it needs a native helper (`fcntl` with `F_GETPATH` on macOS) or `openat` (section 16) |
| A parent swapped for a link during a save in a mount, by the user or by an agent's allowed write, also one into a read-only mount (section 4.9) | the text replaces a file outside the mount | checks before and after the `rename` report it; agent writes only after the user's decision, one card each with the path and the diff; a native `renameat` would close it and is not in Node; accepted by the user for read-write mounts (C7), and for an agent's single allowed write in a read-only mount by 0046 decision 4, confirmed by the user on 2026-12-02 |
| Agents ask for access often and the inbox fills with requests (more so with a card per file of a mount, N1) | the user stops reading the inbox | `on-demand` observation by default (C3), joins per note and session and per file of a mount, the quiet deny, "Allow always" in one click (for a mount, agent read access), and the limits of 0043 section 4.10; the grouped card of section 17, which the user took on 2026-12-05 (N2) and which is not built |
| An edit proposal goes stale while it waits for the user | the agent's work is lost | the card shows "out of date" and the agent gets `stale` with the current revision, so it proposes again on the new text |
| Network volumes, iCloud Drive and external disks behave differently | missing updates or errors | not verified (P50 to P53 used APFS); the mount shows "partly watched" when a listing fails |
| The editor's autosave and an external editor write the same file note | lost text | hash check before each write; conflict banner; revisions |
| 0043 and this record both edit the shared contract files | merge conflicts | c-notes runs after c-m6 (section 5); the slots of section 4.15 are agreed in the review of both records |
| The scope grows into a notes app (backlinks graph, templates, daily notes) | the milestone runs long | section 2 lists what waits; question 5 keeps mount search out |
| Bundle size of the new dependencies | slower start of the renderer | the notes pane loads its editor lazily on first open |

### 10. Probe results

`notes/probes-m6-notes.md` holds P50 to P53 with the evidence files; `probes/RESULTS.md` has the summary. The independent review ran P50, P51 (Node and Electron as Node), P52 and P53 again and got the same results; its burst runs lost between none and 3 of 2000 events, so the loss is real and varies, and the re-list and reconcile stay. The design takes from them: one recursive watcher per mounted directory with the event type ignored, the parent re-list and the reconcile (P50, P51); watching a single file through its parent (P50); the root's identity check (P50); the checked open and the atomic write (P52); `realpathSync.native` for identity (P52); FTS5 `unicode61 remove_diacritics 2` with quoted words (P53).

P57 (run `decisions-amend`, Node 22 twice and Electron 45 as Node once, no model) measured what the adaptive watcher of section 4.8 needs, on trees of 200, 1,000, 5,000 and 20,000 files in directories of 100:

| Entries | Count at mount time | Full walk (`readdir` with types and `lstat` per entry) | Re-list of one directory of 100 | Single change to first event, median (95th percentile) | 100 new files: first and last event |
|---|---|---|---|---|---|
| about 200 | 1.2 to 1.6 ms | 0.7 to 0.9 ms | 0.2 to 0.3 ms | 13 ms (15 to 19 ms) | 9 to 30 ms and 54 to 59 ms |
| about 1,000 | 3.2 to 4.2 ms | 2.0 to 2.8 ms | 0.2 ms | 13 ms (15 to 19 ms) | 7 to 11 ms and 56 to 57 ms |
| about 5,000 | 16 to 21 ms | 14 to 15 ms | 0.2 to 0.3 ms | 12 to 14 ms (15 to 16 ms) | 10 to 29 ms and 56 to 60 ms |
| about 20,000 | 71 to 79 ms | 52 to 57 ms | 0.2 ms | 12 to 14 ms (13 to 23 ms) | 7 to 31 ms and 54 to 65 ms |

The walk's CPU time is close to its wall time (2 to 4 ms at 1,000 entries, 52 to 57 ms at 20,000); no run lost an event of the 40 single changes or of the bursts of 100; one single change in one run took 160 ms. The event latency does not depend on the size of the mount; the walk and the count grow with it, which is what the tiers follow.

The review of the amendments (run `review:decisions-amend`, Node 22, `docs/measurements/review-decisions-amend.md`) ran the P57 script once more (the same orders of size: a full walk of 3.8 ms at 1,000 entries and 68 ms at 20,000, a single change after 12 ms median) and fed bursts into the debounce of each tier: at 30 ms with 150 ms as the latest run, bursts of 100 and of 2,000 new files formed 2 to 3 batches; at 250 ms with 2 s, a burst of 2,000 formed 2; no run lost an event.

Not verified: network and cloud volumes, the main process at 20000 files (P51 and P57 ran as Node; P50 showed the same events in the main process), other editors' save patterns, FTS at 20000 notes, the tiers under a busy main process.

### 11. Questions for the user

1. Editor: CodeMirror 6 with its merge view, and mdast for the outline, links and the rendered view, as new dependencies at exact versions. Recommendation: yes; R9's code editor decides separately and may later bring Monaco. (As asked on 2026-11-26; the answer was amended on 2026-11-28 to Monaco, section 14.)
2. Agent writes: in the first slice agents only append (`note_append`), as a proposal you accept unless the note is in append-only mode; a `note_edit` tool for other changes waits. Recommendation: yes; add `note_edit` after the slice has been in use.
3. Default observation for new notes: `on-demand` (agents in the note's folder can read it) or `off` (you switch each note on). Recommendation: `on-demand`, with a profile setting for the default and the switch on the note's toolbar.
4. Agent access to mounts in the first slice: read only, per mount, off by default; agent writes to mounted files wait. Recommendation: yes.
5. Search over mounted files (a per-mount "index for search" switch, off by default; it reads every Markdown and text file under the size limit): first slice or later? Recommendation: later, after the slice shows how vaults are used.

The user answered these questions on 2026-11-26 (the decision page numbered them C1 to C5 and added C6 and C7); section 12 holds the answers. They stay here as asked.

### 12. Decisions of the user

| Question | Answer | Differs from the recommendation |
|---|---|---|
| C1: CodeMirror 6 and mdast as new dependencies | yes | no |
| C2: agents only append in the first slice; `note_edit` later | agents may also edit existing text now: `note_edit` in the first slice | yes: the recommendation was append only (amendment 1) |
| C3: default observation of new notes | `on-demand` | no |
| C4: agent access to mounts read-only, per mount, off by default | yes, and a refused agent can ask for a read, and ask to write | no, with an addition (amendment 3) |
| C5: search over mounted files | later | no |
| C6 (added on the page): keep the guard that agents cannot delete notes | yes, as a decision of the user: an agent's removal is an access request, never a flat refusal and never a removal without the user | no, with a change (amendment 4) |
| C7 (added on the page): accept the write race of read-write mounts (section 4.9) | accepted for read-write mounts; the wider scope, an agent's single allowed write in a read-only mount (0046 decision 4), confirmed by the user on 2026-12-02 | no |
| C1 amended on 2026-11-28 by the user: "Monaco for everything" | Monaco in place of CodeMirror 6 for the note source view and the proposal and compare views; mdast stays for the outline, links, task lines and the rendered view (section 14, record 0047) | yes: the answer of 2026-11-26 was CodeMirror 6 |
| Decisions 1 to 6 of 0046, reviewed on 2026-12-02 | all accepted: the narrower loopback entry with its checks, session grants end with the process, no "never ask" setting yet, a single write into a read-only mount, session grants on note changes skip the card, a 30-day recovery copy | no |
| The user's own removal of a note (finding of 0046), 2026-12-02 | a confirmation that names the notes, for any removal that contains note leaves; no trash for now; built by w-editor (`renderer/panes/tree/removeConfirm.ts` and the removal call site of `renderer/panes/TreePane.tsx`) | yes: not in the design before |
| The read and list race (found by the review of w-mounts, 2026-12-03) | accepted by the user on 2026-12-03 for reads and listings, as C7 accepted it for writes: the race stays narrowed and is not closed; a native helper for the descriptor's path is a later improvement (section 16) | no |
| One open request per session and mount (found by the review of w-mounts, 2026-12-03; the decision page called it N1) | answered on 2026-12-04: "Give each file its own card." Each file of a mount gets its own request, card, decision, grant, diff and expiry; the target key of a mount request is the mount and the path (section 17). The user also asked: "can a card ask for multiple files?"; section 17 answers with a design and question N2 | yes: the page's recommendation kept one open request per session and mount, with the per-path key as the alternative (amendment 6) |
| N2, a grouped card for several files of one mount, 2026-12-05 | answered: yes, build the grouped card after the per-file cards are in use (section 13, question 4, and section 17) | no |
| The existence oracle with mount access off (finding of 0046), 2026-12-02 | closed in the notes work: only the lexical refusals run before the access request while access is off; applied by c-notes | no |

Amendments, each a decision of this record:

1. `note_edit` in the first slice (C2), next to `note_append`, both through the proposal and diff flow: an edit is a list of replacements against a base revision; it applies to a newer text only when each replaced text is still unique there, else it is `stale`; the per-note setting `agentWrites` decides whether agent changes apply at once (`apply`), are asked about (`review`, the default) or are not allowed (`none`); `append_only` is gone (sections 2, 3, 4.2, 4.3, 4.5, 4.6, 4.11, 6, 7, 8). Reason: the user's answer.
2. Access requests for notes and mounts (the user's principle that agents can ask and the user can give access; the mechanism is 0043 section 4.10). A read of an `off` note, a change under `review`, a removal of notes, a read of a mount with access off and every write to a mounted file become requests with Allow once, for this session, always (where offered) and Deny; the hard limits of section 4.9 and the folder scope stay refusals (sections 2, 4.4, 4.5, 4.6, 4.9, 4.13, 6, 7). Reason: one card and one grant model for every case the user may lift.
3. Agent access to mounts (C4): the standing setting stays read-only and off by default; a refused agent can ask to read; an agent can ask to write a file, always per request; the mount's read-write switch stays the user's: in a read-write mount a write can be allowed once or for the session, in a read-only mount only once, and an allowed write never changes the mount's mode (section 4.6). Reason: the user's switch governs the user's editor; a single write the user saw as a diff is the user's own act. Whether single writes into read-only mounts should be allowed at all was decided by 0046 (decision 4: yes, one card each) and accepted by the user on 2026-12-02 (section 12).
4. Removal of notes by agents (C6): an access request with Allow once and Deny; nothing is removed without the user's decision (section 4.4). Reason: the user's answer.
5. Adaptive mount watching (the user: "I do not expect the folders to have thousands of files. So maybe we can adapt the monitoring logic - less files are more real-time and with more than 1000 files, the monitoring is less real-time."). Mounts of up to `liveMaxEntries` (1,000) entries get a 30 ms debounce, a batch at the latest after 150 ms and a full walk every 30 s; larger mounts get 250 ms, 2 s, a reconcile every 5 minutes and a walk every 30 minutes; the count is measured at mount time and followed; thresholds and timings are settings; the hard limits and the lost-event reconcile stay (sections 3, 4.3, 4.8, 4.12; probe P57). Reason: the user's expectation of small mounts, and P57's costs.

6. One request per file of a mount (N1). The access target of a mount request is the mount and the path; each file has its own card, decision, session grant, diff and expiry, and the quiet deny of a read applies to the path; the target id stays the mount id and the path is stored in a column of its own, so the grouped card of question N2 can be added later without a change to stored data (sections 4.4, 4.5, 4.6, 5, 7, 9, 16 and 17; 0043 section 4.10 by an amendment paragraph). The rule is implemented in `core/access` and `core/mounts` (section 17). Reason: the user's answer.

Other changes that follow: the slots of section 4.15 come from 0043's c-m6, so i-notes edits no file of 0043's builders; the builder order is aligned with 0043 section 5.

### 13. Questions, answered

**Decided 2026-11-27 (record 0046), accepted by the user on 2026-12-02.** An independent agent decided the questions below while the user was away; the decisions and the text changes that follow from them are in `0046-decisions-while-the-user-was-away.md`. The contracts step c-notes applied those changes to this record (2026-11-28).


1. A granted write into a read-only mount: should the app perform such single writes (the mount stays read-only, each write is one card with its diff), or refuse agent writes into read-only mounts until you switch the mount to read-write? Recommendation: perform single writes; the card shows exactly what changes and the read-only switch keeps governing your own editor and every other request. **Accepted (0046 decision 4)**: the app performs the single write; the card says that the mount is read-only and that the app performs this one write; the accepted write race covers it (sections 7 and 9). The user confirmed the wider scope of C7 on 2026-12-02 (section 12).
2. "Allow for this session" on a note change applies the session's later changes to that note without a card (with the agent mark and a revision each). Recommendation: yes; it is what the scope means, and the revisions undo it. The alternative is to keep showing each change and only skip the click. **Accepted (0046 decision 5)**, on the condition that every applied agent change first stores a revision of the text it replaces (section 4.2); the session button says that edits apply without a card too.
3. A removal of notes by an agent removes their history with them (as a removal by you does). Should removed notes go to a trash for some days first? Recommendation: not in the first slice; the card says that the history goes with the note, and a trash fits better when the user's own removals get one too. **Decided (0046 decision 6)**: no trash view in the first slice, but an allowed agent removal keeps a recovery copy of each inline note for 30 days (`recoveryDays`), restorable from the card of the resolved request; the card lists size, creator and last change per note, and the decision carries a digest of what the card showed. For the user's own removals the user decided on 2026-12-02: a confirmation that names the notes for any removal that holds note leaves, and no trash for the time being (section 12).

**Answered on 2026-12-05 (N2, section 12): yes.** The grouped card is a step after the per-file cards are in use. It is not built; each file has its own card (section 17). The question stays as asked.

4. **N2, a grouped card for several files of one mount** (the user's question of 2026-12-04: "can a card ask for multiple files?"; design in section 17). The model stays one request per file. When a session has several open requests of one action on one mount, the inbox shows them as one card with a row per file: for reads "Allow all" and "Deny all" next to each row's own buttons; for writes each row shows its diff and is decided on its own ("Deny all" is offered, "Allow all" is not). A read group counts once toward the open limit of 0043 (at most 20 open files per group) and its joining requests do not count toward the window limit (so a session can raise up to 20 cards of up to 20 rows in 10 minutes in place of 20 requests; section 17); writes count each. One notification per group. Recommendation: yes, built after the per-file cards are in use, about 0.75 to 1 day. The alternative is to keep a card per file, where the user turns on the mount's agent read access when an agent needs many files.

### 14. Amendment of 2026-11-28: Monaco (record 0047)

The user decided on 2026-11-28 that Monaco is the one editor of the app ("Monaco for everything"), which amends the answer to C1. Record 0047 designs the editor host, the file editor and the review GUI; this record changes where it named CodeMirror 6:

| Place | Was | Now |
|---|---|---|
| Section 2, the editor row | CodeMirror 6 source view | Monaco source view |
| Section 3, the editor choice | CodeMirror 6 for source and the merge view | Monaco for the source, proposal and compare views; mdast stays for the outline, links, task lines and the rendered Markdown view |
| Section 4.1, `panes/notes` | `editorTheme.ts` in the notes folder | no theme file there; the editor, the diff view and the theme bridge come from `renderer/editor` of 0047 |
| Section 4.11, dependencies | the `@codemirror/*` packages | `monaco-editor` 0.57.0, exact, loaded on first use (0047 section 5.2); the mdast packages unchanged |
| Section 4.11, `NoteEditor` | CodeMirror 6 with `lang-markdown` and its search panel | 0047's `CodeEditor` with Monarch Markdown, word wrap, no line numbers, Monaco's find widget, applied agent changes through `pushEditOperations` with the agent mark |
| Section 4.11, the merge view for agent proposals (`ProposalView`) | `@codemirror/merge` unified view | 0047's `DiffView` (Monaco's diff editor) inline, or for a proposal of the preferences the line diff of the access card, with a list of the proposals to accept or reject one by one or together; "merge view" elsewhere in this record means this view |
| Section 4.11, compare from `ConflictBanner` | `ProposalView` in compare mode | `DiffView` side by side |
| Section 4.11, `MountFileView` | the note pane for every text file | the note pane for Markdown and text; code files in 0047's file pane |
| Section 4.11, editor theme | `editorTheme.ts` through CSS variables | 0047's theme bridge from resolved token values (Monaco refuses CSS variables); the token table here unchanged |
| Section 5, w-editor | the editor and theme built in the row | built on 0047's w-monaco, after it; `renderer/editor/**` is not w-editor's |
| Section 7, security | the rendered view's rules | plus a row for the source editor: plain-text models, links off and routed, no command links, control and confusable characters shown, the context menu off, the CSP unchanged in its script rules |
| Section 8, estimates | w-editor 3 to 4 days; first slice 10 to 13.25 | w-editor 2.5 to 3.5; first slice 9.5 to 12.75; the editor host in 0047 |
| Section 9, risks | the CodeMirror maintainer risk; a second editor if R9 picks Monaco | Monaco's size and load on first use; Monaco as a prose editor |
| Section 11, question 1 | as asked | a note that the answer was amended |
| Section 12 | | the row for C1 amended |
| Consequences | a slice of 10 to 13.25 days | 9.5 to 12.75 days |

Everything else stands: the tables, the commands and tools, proposals and the rebase rule, access requests, file notes, mounts and their safety rules, search and links. The pending changes of 0046 to this record (its items 6 to 10) are not touched by this amendment.

### 15. Notes of the contracts step c-notes and the differences of the builders

The contracts step wrote the types, schemas, migrations, settings, in-memory services, contract suites, command tables, module stubs and renderer stubs of section 4 into `app/src`, applied the changes of 0046 (its items 6 to 10) to this record, and added the dependencies. Where the code differs from the types above, the code is the contract:

- Dependencies (exact versions, each published at least two weeks before the step): `monaco-editor` 0.57.0, `mdast-util-from-markdown` 2.1.0, `mdast-util-gfm` 3.1.0 and `micromark-extension-gfm` 3.0.0, with their own dependencies in the lockfile; no existing package changed version. Transitive packages that resolved to releases younger than two weeks (`mdast-util-to-markdown` 2.2.5, `mdast-util-find-and-replace` 3.0.5 and `mdast-util-gfm-autolink-literal` 2.1.2), so `pnpm-workspace.yaml` has `overrides` that keep them at the newest releases older than two weeks (2.2.3, 3.0.4 and 2.1.0); the dependents' ranges accept them, the lockfile differs from the unpinned one in these packages only, and `pnpm install --frozen-lockfile` passes the supply-chain check. Remove an override when a newer release is two weeks old and the user wants it. Nothing in the contracts imports them: `core/notes/markdown.ts` holds the contract of the parser and a line scanner (`scanMarkdown`) that the in-memory service uses; w-notes builds the mdast extraction in a file of its own and runs `describeMarkdownFactsContract` over it.
- `NoteService`: `save`, `change` and `decide` return promises, since a file note writes its file; `read` takes `options.viaRequest` (a read the user allowed passes an `off` note and is remembered for note edits until `endSession`; an agent without it gets the error code `access_needed`); `change` takes `options.readGranted`, which the `note_edit` handler of w-notes passes as `true` when the session holds a `note.read` session grant for the note, so it makes no read first; `relocate(id, path)` is the user's "Locate…": it reads the file at `path` through `NoteFiles` (a refused place answers `refused`, a missing file `failed`, an inline note `invalid_input`), sets the file fields with state `ok`, and a text that differs becomes a revision by `disk`; `backlinks` leaves out notes whose observation is `off` for agent callers, as `search` does; `preview(proposalIds)` returns `NotePreview` (the text now, the text with the pending proposals applied in order, and the result of each) in place of one proposal's `RebaseResult`; `attachRequest(proposalIds, requestId)` names the access request on the proposals and the name stays after the decision; `notesUnder`, `recoverable`, `restore`, `prune`, `checkFile`, `endSession` and `dispose` are new; `removeLeaves(nodeIds, caller, { requestId })` takes the ids of the subtrees as the removal guard gets them from `ui_remove_node` (the nodes of the whole subtree; a root alone works too) and returns every removed node id once; the applied variant of `ChangeResult` has `rebased`; `NoteEvent` has `note.removed`, which the module uses to end the requests that name the note (`AccessBroker.withdrawTarget`). `NoteFiles` is the interface of the file side; `InMemoryNoteFiles` implements it, and its `read` answers the real path and refuses the places that file notes may not use (the Node implementation applies `refusedFileNoteTarget`).
- Revisions: `notes.revision` counts every change of the text; `note_revisions` keeps the text of the revisions of section 4.2. The first text is kept, an agent read keeps the current text when no row holds it (so an edit's base revision is available), every applied agent change keeps the text it replaces first, and the user's typing is kept at most once per `typingRevisionMinutes`.
- Edits: `note_edit` validates the changes against the text of its base revision (`invalid_input` names the change by index), refuses a base revision that is no longer kept (`refused` with the current revision), and needs read access to an `off` note before any validation. A save that changes nothing makes no revision. The title follows the first heading when the heading changes; a rename of the leaf is the note's title until the heading changes again. A rename during the file write of an accepted preferences change stays.
- File notes: a conflict on a save (the file changed since the last read) sets the file state `changed` and answers `conflict`; the watcher's `checkFile` takes the disk text as a revision by `disk` and sets `ok`. A file note's `read` uses the last text read or written, which is also what the index holds. A check with identical text refreshes the file stamp and state while preserving the note's change time. Disk adoption and relocation retain a title changed during the read. A pending proposal whose write failed can be rejected while its file is missing or refused.
- `MountService`: `listDir` and `readFile` take `options.viaRequest` as `read` does; `rescan(id)` is the full walk that sets the entry count and the tier and announces the first count with `mount.tier_changed` even when the tier does not change, and `checkRoot(id)` is the root's own check; root checks, walks and listings compare the committed-root generation after filesystem waits, and the watcher drops a listing whose root was replaced meanwhile; committing a root advances that generation, including a re-link to the same path, while a separate order selects the latest re-link attempt; an older listing answers `refused` and leaves the cache empty; the events have `mount.removed`. `PathGuard` methods take `options.agent` (an agent's read refuses a file with a second hard link) and `writeText` takes the size limit; `MountFs` is the guard plus `identity` and `list`, and `InMemoryMountFs` implements it over a model of the disk. `tierFor(count, current, liveMaxEntries)` takes `undefined` as `current` for the first count, which decides without the hysteresis. The lexical rules of paths are in `pathRules.ts` for every implementation. The existence rule of section 4.9 is built in: with agent access `off` the service runs only `lexicalRefusal` before answering `access_needed`.
- Commands: the tables are `NOTE_COMMANDS` and `MOUNT_COMMANDS` (`registerTable` in `core/commands/commandTable.ts` types the handlers, so a missing handler does not compile); `note_create` and `mount_create` also return the new leaf in `node` for the tree's "New" menu; the path of `mount_read`, `mount_write` and `mount_write_file` may be empty, which names the file of a mount of one file. `ui_remove_node` returns `{ removedIds }` or the `AccessCallResult` of the guard. `note_proposal_preview` takes `proposalIds`; `note_locate` and `note_reveal` take a note id, and the path stays in main. `note_read` and `mount_read` accept `maxChars` up to the size limit of a note (`NOTE_BODY_MAX`), since the editor and the file view use them too, and the services cap an agent's read at `NOTE_READ_MAX_CHARS` and `MOUNT_READ_MAX_CHARS` (40,000), so the schema an agent sees advertises a larger bound than the service allows and the description names the cap.
- The "New Note" and "New Mount" entries are in the tree's add menu (`DEFAULT_SURFACE_TYPES`) inside a folder, and `addMenuTypes` hides them at the root, as it hides the session entry, since both leaves belong to a folder. Inside a folder they answer "not built yet" until w-notes and w-mounts fill `note_create` and `mount_create`; the entries are accepted as visible until then. No note or mount leaf exists before then, so the panes behind `SurfacePane` render the existing "no view yet" state.
- The module stubs apply no migration: like the access module of 0043, the SQLite services of w-notes and w-mounts apply `notesMigrations` and `mountsMigrations` when they are built, since a migration of this step that a builder edits would not reach a database that already applied it (the store has no checksum). `Services` has `notes` and `mounts`; `Desktop` has the optional `chooseSavePath`, `chooseMountPath()` (one dialog that accepts a file or a directory, for `mount_create` and `mount_relink`), `chooseOpenFile()` (one existing file, for `note_locate`), `revealInFinder` and `onFocus`; `main/dialogHook.ts` is the quiet implementation of the dialog and Finder methods that `main/desktop.ts` uses in hidden runs.
- Contract cases of section 6 that wait for the handlers are named in section 6.

Seam table (who fills which seam; no file is edited by two builders of one step):

| Seam | File | Fills it |
|---|---|---|
| Handlers of the note commands, registered with `registerNoteCommands(ctx.commands, handlers)`; the handlers are a factory file of w-notes; `note_save_to_file`, `note_locate` and `note_reveal` call `ctx.desktop` (`chooseSavePath`, `chooseOpenFile`, `revealInFinder`) and answer `failed` ("no dialog") without it; `note_edit` passes `readGranted` for a session grant | `main/modules/notes.ts`, new `core/notes/createNoteHandlers.ts` | w-notes |
| Access actions `note.read`, `note.change`, `note.remove`, registered on `deps.access`; `applyAlways` through the owner's UI commands; the requests that name a removed note end through `withdrawTarget` on `note.removed` | `main/modules/notes.ts`, new files in `core/notes/` | w-notes |
| The removal guard: `deps.removal.add(guard)`; `main/modules.ts` makes the `RemovalGuards` and hands it to the mcp module and the notes module, so `ui_remove_node` and `treeCommands.ts` are not edited again | `main/modules/notes.ts`, new `core/notes/` file | w-notes |
| The SQLite service (applies `notesMigrations` itself), the Node `NoteFiles`, the parent-directory watcher; the service passes `describeNoteServiceContract` in its own test file | `main/modules/notes.ts` (`createNoteService`), new files in `core/notes/` | w-notes |
| The mdast extraction behind `ExtractMarkdownFacts` in a new file, passed to the SQLite service as `extract`; it passes `describeMarkdownFactsContract` | new `core/notes/mdastFacts.ts` | w-notes (`markdown.ts` is not edited) |
| The observation log for notes: `deps.browser.observation.record` with the origin `app:notes` and the outcomes `requested`, `allowed`, `denied` | `main/modules/notes.ts` | w-notes |
| A session's end: `deps.sessions` events call `notes.endSession` | `main/modules/notes.ts` | w-notes |
| Handlers of the mount commands with `registerMountCommands(ctx.commands, handlers)` | `main/modules/mounts.ts`, new `core/mounts/createMountHandlers.ts` | w-mounts |
| Access actions `mount.read` and `mount.write` on `deps.access`; the limit of `mount_write` per session (`MOUNT_WRITES_PER_WINDOW`) is the handler's | `main/modules/mounts.ts`, new files in `core/mounts/` | w-mounts |
| The Node `MountFs` (guard, listing, identity), the watcher with the tiers, the SQLite service (applies `mountsMigrations` itself); the service passes `describeMountServiceContract` on a Node fixture, and the guard its own cases of P52 | `main/modules/mounts.ts` (`createMountService`), new files in `core/mounts/` | w-mounts |
| The dialogs, Finder, the window focus and the wake: `chooseSavePath`, `chooseMountPath`, `chooseOpenFile`, `revealInFinder`, `onFocus`, `onResume` of `Desktop`; notes use the same methods. A quiet desktop uses `createQuietDialogs` of `main/dialogHook.ts` (complete: answers queued by the test, the calls and the revealed paths recorded) and installs its state under the global key `__agideDialogs`; `main/index.ts` is not edited | `main/desktop.ts` | w-mounts (after 0043's w-inbox-ui for `onResume`) |
| The end-to-end tests answer a dialog by pushing a path to `__agideDialogs.answers` and read `calls` and `reveals` through `app.evaluate` | `e2e/notes.spec.ts`, `e2e/mounts.spec.ts` | w-editor (reads only) |
| The refused roots as real paths for mounts and file note targets: `layoutOf(ctx, profile)` builds them from the app root, the logs, the Claude directory and the credential places | `main/modules/refusedRootsLayout.ts` | w-mounts (w-notes imports `layoutOf`, which is complete already) |
| Note pane, editor, rendered view, outline, banners, merge view, task note links component (`NoteBacklinks`), tree marks (`NoteDecorations`, `MountDecorations`), mount rows, settings, file view, capture action, restore action (`RestoreRemovedNotes`); the props are in `renderer/panes/notes/types.ts`; the glyphs are in `NOTE_ICONS` and `MOUNT_ENTRY_ICONS` | `renderer/panes/notes/**`, `renderer/panes/mounts/**`, `renderer/panes/inbox/{CaptureNoteAction,RestoreRemovedNotes}.tsx` | w-editor |
| `SurfacePane`, `TreePane`, `leafDecorations.tsx`, `createLeaf.ts`, `treeIcon.ts` already call the stubs and route the creation of note and mount leaves | `renderer/panes/**` | done by c-notes; nobody edits them again |
| `CaptureNoteAction` and `RestoreRemovedNotes` (the "Restore" action on the card of a resolved removal, through `note_recovery_list` and `note_restore`) in `ItemCardExtras`; `NoteBacklinks` in `TaskNoteLinks` and in the session row; the barrels; the `e2e:real-notes` entry of `package.json` and `scripts/e2e-real-notes.mjs` | `renderer/panes/inbox/ItemCardExtras.tsx`, `renderer/panes/tasks/TaskNoteLinks.tsx`, `renderer/panes/tree/leafDecorations.tsx`, `core/notes/index.ts`, `core/mounts/index.ts`, `package.json`, `scripts/e2e-real-notes.mjs` | i-notes |
| Per-module tests of the handlers and seams: `notesModule.test.ts` and `mountsModule.test.ts` each replace their `not_built` rows; the cases that hold for both modules are in `notesModuleGraph.test.ts`, which no builder edits | `main/modules/notesModule.test.ts`, `main/modules/mountsModule.test.ts`, `main/modules/notesModuleGraph.test.ts`, `main/modules/notesTestKit.ts` | w-notes, w-mounts, i-notes (graph file), nobody (kit) |
| The grep test for markup sinks over `renderer/panes/notes`, `renderer/panes/mounts`, `core/notes`, `core/mounts` and the modules of notes and mounts; the inbox test `core/inbox/plainText.test.ts` is not edited | `core/notes/noMarkup.test.ts` | w-editor |
| The mutation entries of the builders | `scripts/mutation-checks.mjs` | i-notes, from the blocks in the builders' measurement notes |
| `CodeEditor` and `DiffView` that the note panes import; their props are what `renderer/panes/notes/types.ts` needs | `renderer/editor/**` | w-monaco and c-editor of 0047 (w-editor starts after them) |

#### Differences the builders reported

Where the built code differs from the sections above, the code holds; the rows say what was built and why. Each builder's measurement note in `docs/measurements` has the details, the fix rounds and the tests.

w-notes (the note service, the files, the handlers and the module):

| Item | Record | Built | Reason |
|---|---|---|---|
| Text of a file note | not stated | the last text read or written is the body of the note's row in `notes_fts`; `notes.body` is NULL | the index row keeps the text; no other table holds it |
| `chars` | UTF-16 units | counted in code and cached per note | `length()` of SQLite counts code points |
| Time of a typing revision | the last typing revision in memory | the newest revision by `user` | it survives a restart |
| Result shapes | the tool shapes of section 4.5 | `note_search` and `note_backlinks` also return `nodeId`; the user's `note_read` also returns `note`; a change that a request carried returns `proposalIds` and `staleProposalIds` besides `proposalId`; lists are wrapped (`{ proposals }`, `{ revisions }`, `{ copies }`); a cancelled dialog answers `{ cancelled: true }` | the editor needs the node ids; one request can carry several calls |
| `note_append` and `note_edit` by the user | not stated | `refused` | they are the agents' tools; the user edits the note |
| Links that mdast finds | links | images and raw HTML are no links; a link definition counts once; a `www.` literal is an `http` link | the rendered view shows images and HTML as text and links `www.` literals |
| Long and crafted texts | mdast reads every text up to 50,000 characters | mdast reads a text within the bounds of `withinMdastBounds` (10,000 characters, 1,000 lines, the nesting of quotes and lists, the quote and list markers of the whole text, and emphasis markers, brackets and backticks per block); outside them, and when mdast fails, the line scanner of `markdown.ts` reads it, and mdast still reads the first lines that are within the bounds | mdast takes seconds on such texts on the main thread at every change and overflows its stack on deep quotes |
| Scanner and mdast | the same facts | they differ on known shapes, listed in `DIFFERS` of `mdastFacts.test.ts`: inline markup in an ATX heading, setext headings, images, `www.` literals, raw HTML, indented code, HTML blocks and an angle destination with a space | the scanner is the fallback; a text that falls back loses or gains those facts |
| A missing or refused file | not stated | the last text is kept as a revision when the state turns `missing` or `refused`; the state carries the reason (`file_refusal`), and `file_dev` and `file_ino` identify the file of the last save | "Make inline from last text" and the history need it; the banner names the cause |
| `note.remove` target | a note | the node the agent named; the input holds `rootId` and the digest of the removal list | one request covers a subtree with several notes |
| Request limit | not stated | `limit_reached` reaches the agent as that code; the proposal that no request carries is rejected | no proposal stays that nobody can decide on |
| Recovery copy | the folder the note was in | the folder and, once per removal, the folders above it (`note_recovery_folders`); a restore goes into the stored folder with room for a leaf, else the nearest remaining ancestor with room, else the top of the tree, and `note_restore` answers `{ note, folderId, placement }` | an allowed removal of a folder removes the stored folder itself |
| Save to file | overwrite per dialog | `overwrite: true` after the dialog, and the notes directory is made with mode 0700 when the dialog opens there | the dialog asked about an existing file |

w-mounts (the path guard, the watcher, the mount service and the handlers):

File-note saves run serially by canonical file path. After preparing and syncing the temporary file, an expected-stamp save checks the target identity, size, time and content again before replacement, returning conflict or missing and removing the temporary file if the target changed or disappeared. A small gap remains between the final check and rename: an external writer can change the target during that gap because the replacement is not conditional. A mounted-file watch follows the mount kind and full real path when re-linked. Deferred file notifications retain the directory root identity and are discarded if that root changes or the mount is removed.

| Item | Record | Built | Reason |
|---|---|---|---|
| `mount.file_changed` | one event per changed file that an editor has open | one per changed or removed file of a cached directory, including cached descendants collected before a removed directory leaves the cache, delivered in bounded batches until the queue is empty; for a mount of one file the path is `''`, and a walk or a reconcile announces it when the size, the time or the inode of the file differs | the watcher has no list of open editors; the view filters |
| A mount of one file | held by device and inode | judged by its real path and kind; the stored inode follows the file | every atomic save replaces the file |
| Root identity in the guard | not stated | a directory root whose device or inode changed answers `changed` | a root replaced since its identity was taken |
| Text check | NUL byte and UTF-8 in the first 8 KB | the whole file; a byte order mark stays in the text; a write text with a lone surrogate is `binary` | an editable file can be saved unchanged; mixed endings and lone carriage returns open read-only to preserve their bytes |
| Write that landed outside | an error | `GuardRaceError` after the rename; a directory that changed before the rename answers `changed` and the temporary file is removed | the first cannot be undone, the second can |
| Parent swap of a read and a listing | closed for reads | narrowed: the identity is compared before the open, after the second resolve and after the read; a swap between each pair of calls still passes (`scripts/pathGuardRace.mjs`, section 16) | Node has no `openat` and cannot ask a descriptor for its path |
| A stale hash on `mount_write` | the request ends `denied` with `conflict` | while the agent may read the mount, answered at the call as `conflict` without a card when the file already differs; otherwise the request ends `denied` with `conflict` | a card for a write that cannot apply is noise; without read access the answer would tell whether a file exists |
| Agent write while access is off | every refusal before the request | only the lexical and the text refusals come before the card while the session holds no read grant; the rest ends the request `denied`, and the card of a refused path has no diff | the existence rule of 0046 and section 12 |
| A second call while the session's request for the path is open | joins it | the same input joins; another input is refused with the open request's id | a joined call with another input would get the first call's answer (section 17 makes this the rule of both brokers) |
| A new file next to a link whose name differs in case only | not stated | refused as `missing` on every volume (`core/mounts/agentWriteTarget.ts`, used by both services) | on a volume that ignores case the link stands at that name |
| Listing of a large directory | `lstat` per entry | `lstat` only for the entries the listing shows; the rest carry the type from `readdir` | the cost per listing and per batch |
| The slow walk | in the watcher | in `SqliteMountService.rescan`, which owns the tier | the watcher follows the service's tier |
| Agent access switched off | not stated | the session read grants of the mount end | the user's switch governs |
| "Partly watched" at `maxScanEntries` | the mount is marked | the count stops at the limit; no mark | `Mount` has no field for it |
| Observation log of an allowed read | the request id | not recorded | `ObservationLogEntry` has no field for it |
| `refusedRootsLayout.ts` | completed by w-mounts | the app root, the logs and crash dumps, the Claude configuration of the default login and of every profile, the credential places and the notes directory, as real paths | the stub refused the default login only for a profile without its own directory |
| `Desktop.onResume` | after 0043's w-inbox-ui | in `main/desktop.ts` (`powerMonitor` `resume`) | `main/desktop.ts` is the place of the desktop hooks, and no earlier step owns `onResume` |

w-editor (the note pane, the mount rows and file view, the tree marks):

| Item | Record | Built | Reason |
|---|---|---|---|
| `MountFileView` | `NotePane` in `read` or `edit` mode | the shared `DocumentBody` (source, rendered view, outline) with an explicit save and a save when the file is left; the Files pane has its own buffer, editor model and file watch | a mounted file has no revisions, proposals or autosave; edits that cannot be stored stay in the window |
| Agent-writes and format entries | named in the menu | "Ask me first", "Apply at once", "Not allowed", "Markdown", "Plain text", the current one marked in its label | the menu has no check marks |
| "Make task" | an editor action | a toolbar button that acts on the line with the cursor | the context menu of Monaco is off |
| "Link to…" picker | in the editor | not built | the panes have no list of tasks and nodes to pick from |
| Proposal list | pending proposals | pending proposals and the newest stale ones | the "out of date" chip needs them |
| Typing in the source | `value` prop | `NoteEditor` reports each edit inside `flushSync` | `CodeEditor` writes a lagging `value` back into its model, which loses characters |
| Merge of a remote change | an append merges | an append merges when it starts at a line boundary; an addition that continues the last line changes that line | merging an append that continues the line would fuse the lines |
| "Keep mine" | the user's text stays | the user's text is saved over the other text at once | the banner says so |
| Rendered preview | not stated | plain text above 50,000 characters, outside the nesting and marker bounds of `withinMdastBounds`, after a parser failure, or beyond the tree depth and node limits; the preview explains the fallback | parse and render cost |
| The end-to-end specs of notes and mounts | the real app | an in-memory backend (`e2e/notesBackend.ts`); `e2e/notesIntegration.spec.ts` (i-notes) runs the slots in the real app | the specs of the panes do not depend on the services; the integration spec covers the real app |

i-notes (the integration):

| Item | Record | Built | Reason |
|---|---|---|---|
| The files service and the disk | files reads mounts through a guard | `main/modules.ts` gives the files module a Node path guard of its own (`worktreeFs()` of `main/modules/files.ts`), which details only the entries a listing shows (`FILE_LIST_MAX`) | without it a worktree root answers `root_missing` and a mounted file has no modification time |
| The note count of a session row | in `SessionDecorations.tsx` | `LeafDecorations` renders `SessionNoteLinks` (`renderer/panes/tree/SessionNoteLinks.tsx`) after the agent tallies with the id of the leaf, also when there are no agents; it counts `note_backlinks` of that node and lists the notes in a popover | notes link a session by its leaf (`agide:node/<id>`), and the tree row has the leaf's id |
| When the backlinks are read again | on `note.changed` and `note.meta_changed` | also on `note.removed` and on a new note leaf; every reader shares one subscription and reads once, 300 ms after the last event of a burst (`renderer/panes/notes/backlinkEvents.ts`, used by `NoteBacklinks` and the session row) | a new note announces itself by its leaf only, a removed note leaves a stale link, and an autosave changes a note many times |
| "Capture as note" | on every card | on the cards of items that have a folder | `note_capture_item` refuses an item without one |
| "Restore" | on the card of a resolved removal | `RestoreRemovedNotes` on every card of a `note.remove` request; it reads the copies again when the item changes, so they show once the user allows the removal | the copies exist only after the removal ran |
| A restored note | a new note by the user | it has the `observe` and `agent_writes` the note had at the removal; `note_recovery` keeps both (migration 1 edited in place: no profile database had applied it) | the agent access of a note is the user's choice and holds across a removal and a restore; with the defaults an agent could read a note that is off to agents without a card |
| The restore button | not stated | off while its restore runs | one click is one restore: a second call finds the copy used up and answers `not_found` |

### 16. Later improvements

Things that are known, accepted for now and worth doing when the slice is in daily use:

1. **Close the parent-swap race of reads and listings** (accepted risk, section 12). Node has no `openat` and cannot ask a descriptor for its path, and a directory cannot be read through its descriptor on macOS. A small native helper would close it: on macOS `fcntl(fd, F_GETPATH)` on the opened descriptor gives the real path, which the guard compares with the root after the open and before it reads or lists; on Linux `readlink /proc/self/fd/N` does the same. Options for the helper: a tiny signed binary that the app starts once and keeps (it answers path queries over a pipe), or a Node native addon. The helper makes `readText`, `list` and the checked write exact, and the narrowing steps become a second line. `app/scripts/pathGuardRace.mjs` is the measurement: leaks must stay at zero for reads and for listings. Until then the exposure is limited to an agent that already has the user's read access to the mount and a process that can change the mount's directories while the read runs.
2. **A grouped card for the files of a mount.** Each file has its own request and card (the user's answer N1, section 17). What remains a later improvement is the grouped card of question N2.
3. **The existence answer of a write grant with agent access off.** A session write grant lets writes through without a card, so the answers of those writes show whether a file exists. This is by design of the grant (the user allowed the agent to write); a stricter rule would ask again for a new path. A write grant covers one file (section 17), so this answer is limited to the file the grant names.
4. **A note event at create.** The note service emits only `tree.node_created` when it creates or restores a note, so the renderer's rule in `renderer/panes/notes/backlinkEvents.ts` reads the links again on a new note leaf. With `note.changed { revision: 1 }` from `insert()`, held by a contract case, the rule can drop that case.

### 17. Amendment of 2026-12-04: one request per file of a mount (the user's answer N1)

The user answered on 2026-12-04: "Give each file its own card." and asked: "About N1 - can a card ask for multiple files?" This section is the design that follows; sections 4.4 to 4.6, 5, 7, 9, 12, 13 and 16 point here, and 0043 section 4.10 carries an amendment paragraph.

**The rule.** Each file of a mount gets its own access request, and so its own card, its own decision, its own session grant, its own diff and its own expiry. The target key of a mount request is the mount and the path:

```ts
// core/access/types.ts
export interface AccessTarget {
  readonly kind: 'note' | 'mount';
  readonly id: string;                 // note id or mount id; for a mount, never the path
  readonly nodeId: NodeId;
  /** Mount targets only: the segments of `mountPathSegments` (`pathRules.ts`) joined by `/`, so `.` segments and doubled
   *  or trailing `/` drop out, and the spelling of each name stays as the tool had it; `''` for the root of a directory mount
   *  and for the file of a one-file mount. */
  readonly path?: string;
}
```

| Part | One request per mount (the rule before the answer) | One request per file (the rule now) |
|---|---|---|
| Join | session, action, mount; a call for another path while one is open is refused at once | session, action, mount, path; calls for other paths raise their own requests, wait and are decided independently; a call for the same path with another input (another range, another text) is refused while the first is open, since it would get the first call's answer |
| `mount.read` "for this session" | listings and reads of the whole mount by the session | listings or reads of this path by the session; "Always" still sets the mount's agent access to `read`, for the whole mount |
| `mount.write` "for this session" | writes of the session to files of the mount, while it is read-write | writes of the session to this file, while the mount is read-write; the switch to read-only ends every write grant of the mount |
| Quiet deny of a denied read | later reads of the whole mount by the session | later reads of this path by the session; other files of the mount can still be asked, within the limits |
| Expiry, `withdrawTarget` | per request; a removed mount ends its request | per request; a removed mount ends every request and grant of the mount, every path |
| Item | message "<session> asks to list and read files of a mount", dedupe key `access:<sessionId>:<action>:<mountId>` | messages "<session> asks to read a file in a mount", "to list a folder of a mount", "to write a file in a mount" (no path: it is agent text); dedupe key `access:<sessionId>:<action>:<mountId>:<first 16 hex of the SHA-256 of the path>`, since a key without the path would merge two files into one item; the payload stays `{ action, targetKind, targetId }` |
| Grants chip and revoke | a grant per mount | a grant per file, listed with its path as escaped data; `access_grant_revoke` and `AccessBroker.revoke` take an optional `path` (absent: every grant of that session, action and mount) |

**What must hold so that no migration is needed.**

1. The target id stays the mount id, and the path never goes into `target_id`, the item payload, or the dedupe key in clear. Then the grants by target, `withdrawTarget`, the item's link and payload, the mount-wide revocations, and the group key of the grouped card below keep their meaning.
2. The path has a column of its own: `access_requests.target_path TEXT NOT NULL DEFAULT ''`, and the index `access_requests_open` is over `(session_id, action, target_id, target_path, state)`. They are part of migration 1 of module `access`, which is correct only while no profile database outside tests has applied it (the store keeps no checksum, so an edited migration never reaches a database that applied the old one). That held on 2026-12-04: no profile database on the machine had an `access_requests` table, only temporary databases of test runs. A database that has applied the old migration needs migration 2 instead: `ALTER TABLE access_requests ADD COLUMN target_path TEXT NOT NULL DEFAULT ''`, the pending mount rows filled from `json_extract(input, '$.path')`, and the index again.
3. The stored input keeps the tool's own `path` as today (`StoredReadInput`, `StoredWriteInput`), so `perform` never depends on the new column, and a row written before the change still performs.
4. The path in the key is the lexical form, before any file system call (the existence rule of section 4.9: with access off only the lexical refusals run before the request). The spelling of a name is not changed: the composed (NFC) and the decomposed (NFD) spelling of a name are two keys, like two spellings in different case, because a volume can keep them apart as two files and a key must never be coarser than the file (a grant for one spelling must not cover a different file). On a volume that treats them as one file (APFS), or that ignores case, `Notes.md` and `notes.md` or the two spellings of a name are two keys for one file: two cards for one file, which is noise and not a way around a decision, since each `perform` runs the guard again.
5. The dedupe key holds the first 16 hex characters of the SHA-256 of the path, which is 64 bits. An agent can find two paths with the same prefix offline with about 2^32 hash evaluations, and the item of the second request then replaces the item of the first. That affects only the requests of that agent's own session, since the key holds the session id, so the limit is accepted.

**Where the rule is implemented.** `refuseOtherOpen` in `core/mounts/createMountHandlers.ts` keeps one open request per session, action, mount and path and refuses another input for that path with the id of the open request; `targetOf(mount, path)` in `core/mounts/mountAccess.ts` builds the target with the lexical path; the broker repeats the refusal for any caller. The notes of w-mounts in `docs/measurements/w-mounts.md` and of w-access in `docs/measurements/w-access.md` were written before the rule and describe one request per mount; `docs/measurements/c-access-path.md` has the current state:

| Part | Files | What it does |
|---|---|---|
| The contract | `core/access/types.ts`, `core/access/accessMigrations.ts`, `core/access/accessCommands.ts`, `core/access/accessKey.ts`, `core/access/InMemoryAccessBroker.ts`, `core/access/accessBrokerContract.ts` | `AccessTarget.path`; the column and the index (condition 2); `access_grant_revoke` with `path?`; the join, the grant, the quiet deny and the dedupe key by path; the contract cases below |
| The real broker | `core/access/{SqliteAccessBroker,AccessRequestStore,AccessGrants,createAccessHandlers}.ts` | `findOpen`, `pending` and the row's target with the path; grants and quiet denies keyed by path (`AccessGrants` serves both brokers); `revoke` with an optional path; the mount messages |
| The mounts | `core/mounts/{mountAccess,createMountHandlers}.ts` | `targetOf(mount, path)`; `refuseOtherOpen` keyed by path; the revocations at the switch to read-only and at `mount_set_agent_access` stay mount-wide, each grant revoked by its own path |
| The chip | `renderer/panes/session/AccessGrantsChip.tsx` | the path of a mount grant, escaped; revoke by path; the card (`AccessRequestActions.tsx`) shows `detail.path`, which is the lexical path of the request's target and not the path as the tool wrote it, so a card for `public/x/../../private/pay.md` shows `private/pay.md`, the file that a grant would cover |
| Mutation targets | `docs/measurements/c-access-path.md` | the path dropped from the join key (a second file joins the first file's request and gets its answer); a session grant of one path honoured for another path; a quiet deny of one path quieting another; the dedupe key without the path |

Contract cases: two files of one mount give two requests, two items and two decisions; the same path and input joins; the same path with another input is refused while open; a session grant for one path lets that path through and asks for another; a denied read quiets that path only; `withdrawTarget(mountId)` ends the requests of every path; revoke with and without a path; a row written without a path reads as `''`. Both brokers run them.

**Many files and the limits of 0043.** 0043 allows at most 5 open requests and 20 new requests in 10 minutes per session, and a denied read quiets later requests for the same target. With one request per file:

- An agent with the mount's access off that reads files one by one raises a request per file, and each call waits up to `access.waitSeconds` (115 s) before it returns `pending`. With the user away, five such calls take about ten minutes; the sixth distinct file answers `limit_reached` at once. With the user deciding each card, the 21st new file in ten minutes answers `limit_reached`. Parallel calls of one turn open up to 5 requests at once.
- The old rule refused the second file at once and pointed at the open request; the new rule lets an agent ask for more files, at the cost of a wait per file and a card per file for the user.
- A denied file is quiet for the session; the agent can still ask for other files of the mount until the window limit stops it.
- Writes also meet the mounts' own limit, `MOUNT_WRITES_PER_WINDOW` (20 `mount_write` calls of a session in 10 minutes, writes under a session grant included), which the handler of w-mounts counts before any request; the change leaves it as it is.

For the first ship the limits stay as 0043 has them, counted per request. Reason: without grouping, each file is an item and a notification, and the limits are what keeps the inbox readable. The text of `limit_reached` for mount reads names the way out: "At most 5 access requests of a session stay open. Wait with access_request_result, or ask the user to let agents read this mount (Always on a card, or the mount's settings)." Reading a whole folder stays the case for the mount's agent read access, which "Always" on any read card sets.

**Can a card ask for several files?** Yes, as a view: the model stays one request per file, and the inbox groups the open requests of one session, one action and one mount into one card with a row per file.

| Part | The grouped card (taken by the user, answer N2; not built) |
|---|---|
| Group | the open requests with the same `session_id`, `action` and `targetId`, read from the items that exist (session column and payload); no group is stored |
| Read group | one row per file (path as data, size from the detail) with its own Allow once, for this session and Deny; "Allow all" (once, for every row), "Deny all", and "Always" (the mount's agent access to `read`) |
| Write group | one row per file with its diff, decided row by row, since each diff must be seen; "Deny all" is offered (a deny writes nothing); no "Allow all" |
| Decisions | per request through `access_decide` with each request's own `expected` (the hash the row's diff was shown against); "Allow all" is a UI command `access_decide_group { requestIds, decision }` that decides each request in order and reports per row; a row whose file changed answers `refused` and stays with its new detail |
| Notification | one per group: a request that joins an open group posts its item without a notification |
| Limits | a read group counts once toward the open limit, with at most 20 open requests per group; requests that join an open read group do not count toward the window limit; writes count each. Reason: the limits guard the user's attention per card and notification; a read group is one card with one "Allow all", a write is one decision per diff whatever the card. The cost of the rule: a session can then hold up to 5 open read groups of 20 files, and after each "Deny all" a new group counts once toward the window, so up to 20 cards of up to 20 rows in 10 minutes in place of 20 requests; the quiet deny of each denied path still holds |
| Cost | the card component, the group command, the notifier rule, the broker's counts, tests and mutation targets ("Allow all" offered for writes; a group counted per file); about 0.75 to 1 day |

What the contracts need now so that the grouped card later changes no stored data: the conditions 1 to 3 above (the mount id as the target id, the path in its own column, the payload as it is), each file its own inbox item with the request id as the item id, `access_request_get` returning the path in `detail.path`, and the decision per request with its own `expected`. Then the grouped card is a renderer change, a UI command, a notifier rule and the broker's count queries.

Alternatives, with their cost:

| Alternative | Cost | Reading |
|---|---|---|
| A folder-scope session grant ("Allow this folder for this session" on a read card) | about 0.5 day: a grant with a directory prefix in `AccessGrants`, matched with the separator rule (`a/b` must not cover `a/bc`) and checked again by the guard at `perform`, the hidden rule per component, the card's button, tests and a mutation target; grants live in memory, so no stored data | widens one decision to files the user did not see; reads only; a later option if the grouped card is not enough |
| A tool that takes a list of paths (`mount_read { paths }`) | about 1 day: the schemas, a result per path under the 40,000-character limit of a tool result, a decision per path inside one request, a list in the stored input | brings the per-file decision back inside one request and changes the stored input; against the user's answer of one request per file; not recommended |
| A card per file only, no grouping | none | what ships first; the user switches on the mount's agent read access when an agent needs many files |

**What ships first.** Each file has its own card, as the user decided. The user took the grouped card on 2026-12-05 (answer N2, section 13); it is a step after i-notes, started once the per-file cards are in use.

## Consequences

- R27 becomes buildable in a slice of 9.5 to 12.75 days (with the Monaco amendment of section 14; 10 to 13.25 before it) after the R21 work of 0043, with the contracts step after 0043's.
- Every agent action on notes and mounts that the user may permit goes through the access broker of 0043; the hard limits of section 4.9 never do. Each file of a mount has its own request and card (N1, section 17); the access target of 0043 has a path for mounts.
- The tree contract of 0013 does not change: mounts are leaves with drawn rows. `SurfacePane` and the tree row gain branches for `note` and `mount`.
- New dependencies (section 4.11) enter `package.json` and the lockfile through the contracts step.
- `docs/parity.md` gains the note and mount rows of section 4.4; `docs/blocks.md` is unchanged (both are surface types, not panes).
- 0034 is amended as section 3 lists. 0021 section 9's plain-text rule holds for inbox and task text; note text has its own rendered view under the rules of section 4.11. 0026's observation log gains entries from notes and mounts, with fixed origins for app surfaces. `ui_remove_node` gains a removal guard for note leaves that raises an access request. 0043's c-m6 adds the slots of section 4.15.
- Not verified: everything section 10 lists; the mdast versions and their bundle size (Monaco's size and load were measured in 0047, P70 and P71); the rendered view against real notes; the `Desktop` dialogs under `AGIDE_HIDDEN=1` (the e2e answers them through a test hook); the real-Claude script, which runs after the build; that Haiku uses `note_edit` replacements that are unique in the note, and reads the note again after a `stale` result.

Files, notes and mounted files keep unsaved text in `renderer/panes/unsavedText.ts`. Quit, reload and window close allow pending saves a bounded wait, then name each document with edits or a pending write once, including text left by closed panes. Text the user gives up is excluded. The buffers and their versions live for the window and do not survive a renderer crash. A mounted file in Files uses the file read, watch, write and draft lifecycle. Its buffer and editor model are separate from the mounts pane. Each write checks its buffer's disk hash. The leave question groups these views by mount and path, without combining files that only share a display name.
A save in one pane invalidates an opening read that another pane started before the save. That pane reads again before choosing its text and version. A pending write stays attached to its holder when the pane closes or another view opens; another view waits for that write to end before sending a save.
