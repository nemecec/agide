import type { SealedTree } from '../tree/types';
import type { Unsubscribe } from '../events/EventBus';
import type { NodeId, TitleSource } from '../tree/types';

/**
 * Notes (0044 section 4.3). A note is a leaf of surface type `note`; its text lives in the profile store (`inline`) or
 * in a file (`file`). Agents change a note only through proposals; the user decides on a card or in the merge view.
 */

export type NoteFormat = 'markdown' | 'text';
export type NoteStorage = 'inline' | 'file';
export type NoteObserve = 'off' | 'on-demand';
/** apply: agent changes apply at once; review: each is an access request with a diff; none: refused. */
export type AgentWrites = 'apply' | 'review' | 'none';
export type FileState = 'ok' | 'changed' | 'missing' | 'refused';
/**
 * Why a file cannot be a note's file: a protected place, a folder, a pipe, a device or another kind of entry, a file above
 * the size of a note, a binary file, text that is no UTF-8, a file that has other names and is not the one the note stored,
 * a path that became a link, a file the app may not read, or a file that changed while it was read.
 */
export type FileRefusal = 'protected' | 'directory' | 'pipe' | 'device' | 'not_regular' | 'too_large' | 'binary' | 'not_utf8' | 'hard_link' | 'link' | 'unreadable' | 'unstable';
export type SuggestFile = 'pending' | 'shown' | 'dismissed';
export type NoteAuthor = { readonly kind: 'user' } | { readonly kind: 'agent'; readonly sessionId: string };

export interface NoteFileInfo {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly state: FileState;
  /** Why the file is `refused`; absent in the other states. */
  readonly refusal?: FileRefusal;
}

export interface Note {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly title: string;
  readonly format: NoteFormat;
  readonly storage: NoteStorage;
  readonly revision: number;
  /** The length of the text in UTF-16 code units. */
  readonly chars: number;
  readonly observe: NoteObserve;
  readonly agentWrites: AgentWrites;
  readonly suggestFile: SuggestFile;
  readonly createdBy: NoteAuthor;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly file?: NoteFileInfo;
  readonly pendingProposals: number;
}

export interface NoteText {
  readonly note: Note;
  /** The requested range. */
  readonly text: string;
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
  /** Who chose the title; the note service decides when it is absent. */
  readonly titleSource?: TitleSource;
}

export type SaveResult =
  | { readonly status: 'saved'; readonly note: Note }
  /** `expectedRevision` or the file's hash differed. */
  | { readonly status: 'conflict'; readonly current: Note };

/** One replacement of `note_edit`: `oldText` must occur exactly once in the text it applies to. */
export interface TextChange {
  readonly oldText: string;
  readonly newText: string;
}

/** An agent's change. Agent text: untrusted. */
export type NoteChange =
  | { readonly kind: 'append'; readonly text: string }
  | { readonly kind: 'edit'; readonly baseRevision: number; readonly changes: readonly TextChange[] };

export type ChangeResult =
  | { readonly status: 'applied'; readonly revision: number; readonly proposalId: string; readonly rebased: boolean }
  | { readonly status: 'proposed'; readonly proposalId: string };

/** The outcome of applying a change to a text (0044 section 4.6). `change` is the index of the change that failed. */
export type RebaseResult =
  | { readonly ok: true; readonly text: string; readonly rebased: boolean }
  | { readonly ok: false; readonly reason: 'not_found' | 'ambiguous' | 'overlap'; readonly change: number };

export type ProposalState = 'pending' | 'accepted' | 'rejected' | 'withdrawn' | 'stale';

export interface NoteProposal {
  readonly preferences?: true;
  readonly id: string;
  readonly noteId: string;
  readonly change: NoteChange;
  readonly baseRevision: number;
  readonly sessionId: string;
  readonly state: ProposalState;
  readonly appliedRevision?: number;
  /** The access request (the inbox item) that carried the proposal; set by `attachRequest`. */
  readonly requestId?: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
}

export interface NotePreview {
  readonly preferences?: true;
  readonly digest?: string;
  /** The revision of the current text; `decide` takes it as `expectedRevision`. */
  readonly revision: number;
  readonly before: string;
  readonly after: string;
  readonly proposals: readonly { readonly proposalId: string; readonly result: RebaseResult }[];
}

export type NoteLinkKind = 'task' | 'note' | 'node' | 'item' | 'url';

export interface NoteLink {
  readonly targetKind: NoteLinkKind;
  readonly target: string;
  readonly line: number;
  readonly taskLine: boolean;
}

export interface NoteHit {
  readonly noteId: string;
  readonly nodeId: NodeId;
  readonly title: string;
  /** Marked with `SNIPPET_START` and `SNIPPET_END` around each match (0044 section 4.10). */
  readonly snippet: string;
  readonly rank: number;
}

/** The characters that mark a match in a snippet; the renderer turns them into highlighted spans, never into markup. */
export const SNIPPET_START = '\u0002';
export const SNIPPET_END = '\u0003';

/** Who calls the service. The commands derive it from `Caller`; an MCP caller carries its folder and session. */
export type NoteCaller = { readonly kind: 'ui' } | { readonly kind: 'agent'; readonly sessionId: string; readonly folderId: NodeId };
export type AgentCaller = NoteCaller & { readonly kind: 'agent' };

/**
 * `access_needed`: an agent read an `off` note without a request the user allowed; the tool handler raises `note.read`
 * (the same for a mount whose agent access is off). `CommandErrorCode` has no `conflict` and no `access_needed`: a
 * command answers a `conflict` as `refused` with the current revision in the message, and `access_needed` never reaches an agent.
 */
export type NoteErrorCode = 'not_found' | 'out_of_scope' | 'refused' | 'limit_reached' | 'conflict' | 'invalid_input' | 'access_needed' | 'failed';

export class NoteError extends Error {
  constructor(
    readonly code: NoteErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'NoteError';
  }
}

export interface RevisionInfo {
  readonly revision: number;
  readonly author: NoteAuthor | { readonly kind: 'disk' };
  readonly createdAt: string;
}

/**
 * What the app keeps for 30 days of a note that an agent's allowed removal took (0046 decision 6): the last text,
 * title, folder and session, restorable as a new note. The copy also keeps the chain of ancestor folders the note had at the
 * removal (`folderId` is the first), so a removal of a folder with notes can be undone after the folder is gone.
 */
export interface RecoveryCopy {
  readonly id: string;
  readonly noteId: string;
  readonly folderId: NodeId;
  readonly title: string;
  readonly format: NoteFormat;
  readonly chars: number;
  readonly createdBy: 'user' | 'agent';
  readonly changedAt: string;
  readonly removedBySessionId: string;
  readonly requestId?: string;
  readonly removedAt: string;
  readonly expiresAt: string;
}

/**
 * The identity of a note's file as the file system shows it. `dev` and `ino` name the file itself (the real file system
 * gives them; memory does not): a read the app starts by itself accepts a file that has more than one hard link only when
 * these are the values stored for the note.
 */
export interface NoteFileStamp {
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev?: number;
  readonly ino?: number;
}

/** The file whose hard links a read may accept: the one a note stored at its last save or locate. */
export interface TrustedFileIdentity {
  readonly dev?: number | undefined;
  readonly ino?: number | undefined;
}

/**
 * The file side of file-backed notes (0044 section 4.7), behind an interface so the contract suite runs against a
 * temporary directory or memory. The Node implementation writes a temporary file with `O_CREAT`, `O_EXCL` and
 * `O_NOFOLLOW` in the target's real directory and renames it.
 */
export interface NoteFiles {
  /** Writes `text` to `path`. `expected` is the stamp the caller last saw; a different stamp on disk is `conflict`. */
  write(
    path: string,
    text: string,
    options: { readonly overwrite: boolean; readonly expected?: NoteFileStamp },
  ): Promise<
    | { readonly ok: true; readonly realPath: string; readonly stamp: NoteFileStamp }
    | { readonly ok: false; readonly reason: 'exists' | 'conflict' | 'refused' | 'missing'; readonly refusal?: FileRefusal }
  >;
  /**
   * `realPath` is where the file really lies; `refused` covers a place or a file a file note may not use (0044 section 4.9),
   * with `refusal` saying which. With `trusted` the read refuses a regular file that has more than one hard link unless its
   * device and inode are the trusted ones: the watcher and every read the app starts itself pass it; the user's choice of
   * a file (Locate) does not.
   */
  read(
    path: string,
    options?: { readonly trusted?: TrustedFileIdentity },
  ): Promise<
    | { readonly ok: true; readonly text: string; readonly stamp: NoteFileStamp; readonly realPath: string }
    | { readonly ok: false; readonly reason: 'missing' | 'refused'; readonly refusal?: FileRefusal }
  >;
}

/** Where `restore` put the note: the stored folder, the nearest ancestor that still exists, or the top of the tree. */
export interface RestoredNote {
  readonly note: Note;
  /** The folder of the note now; `null` at the top of the tree. */
  readonly folderId: NodeId | null;
  readonly placement: 'stored' | 'ancestor' | 'top';
}

export interface PreferencesNotePolicy {
  /** Rechecks target identity after an accepted write starts, independently of session exit. */
  requireIdentity?(noteId: string): void;
  isAssistantSession(sessionId: string): boolean;
  isCurrentSession?(sessionId: string): boolean | undefined;
  isProtected(noteId: string): boolean;
  requireProposal(noteId: string, caller: AgentCaller): void;
  requireAcceptance(noteId: string, sessionIds: readonly string[]): void;
}

export interface NoteService {
  readonly preferencesPolicy: PreferencesNotePolicy;
  setPreferencesPolicy(policy: PreferencesNotePolicy): () => void;
  /** A UI caller or an agent in the folder; the note starts inline. Agent callers are limited per session. */
  create(input: CreateNoteInput, caller: NoteCaller, sealed?: SealedTree): Note;
  get(id: string): Note | undefined;
  /**
   * `viaRequest` marks a read that the user allowed (the `note.read` handler's `perform`, or a read under a session
   * grant): it passes an `off` note and is remembered as read access of the session until `endSession`.
   * An agent reading an `off` note without it gets `access_needed`.
   */
  read(id: string, range: { readonly offset?: number; readonly maxChars?: number }, caller: NoteCaller, options?: { readonly viaRequest?: boolean }): NoteText;
  /** The user's save. An inline note stores the text; a file note writes the file first (a changed file is a conflict). */
  save(id: string, text: string, expectedRevision: number): Promise<SaveResult>;
  /**
   * An agent's append or edit. `how` comes from the command: `apply` under `agentWrites: apply` or a session grant
   * (0043 section 4.10), `propose` under `review`. Validates an edit against its base revision; never asks the user itself.
   * An edit of an `off` note needs read access: a read the user allowed (`read` with `viaRequest`) gives it until the
   * session ends. A `readGranted` function checks the read grant inside the note queue, so the handler makes no read first.
   */
  change(id: string, change: NoteChange, caller: AgentCaller, how: 'apply' | 'propose' | (() => 'apply' | 'propose'), options?: { readonly readGranted?: boolean | (() => boolean) }): Promise<ChangeResult>;
  /**
   * The current text and the text with the pending proposals applied in order, as `decide` would apply them; the diff of
   * the card and of the merge view. A proposal that no longer applies is left out of `after` and says why in its result.
   */
  preview(proposalIds: readonly string[]): NotePreview;
  proposals(noteId: string): NoteProposal[];
  /** The handler that raised the access request names it on the proposals it carries. */
  attachRequest(proposalIds: readonly string[], requestId: string): void;
  /** The proposal, whatever its state; `undefined` when it is unknown or its note is gone. */
  proposal(proposalId: string): NoteProposal | undefined;
  /**
   * Accepts or rejects pending proposals of one note (the user in the merge view, or the access broker after the user's
   * decision). `expectedRevision` checks acceptance against the diff revision; rejection is independent of the text revision.
   * Ordinary acceptance applies proposals in order, each rebased onto the text before it; one that does not apply ends `stale`
   * alone. Preferences require the displayed ids digest and revision, preflight the complete selection and commit one revision.
   * The text the first accepted proposal replaces is kept as a revision first.
   */
  decide(proposalIds: readonly string[], decision: 'accept' | 'reject', expectedRevision: number, expected?: { readonly digest?: string | undefined; readonly requestId?: string }): Promise<Note>;
  /** Rejects the request's pending proposals inside the note queue, skipping decided proposals; a note that is gone has none. */
  rejectRequest(noteId: string, requestId: string): Promise<void>;
  /**
   * The access broker's `note.remove` after an allow. `nodeIds` are the ids of the subtrees to remove, as the removal guard
   * got them from `ui_remove_node`: the nodes of the whole subtree, or only its root; a node below another one that is
   * named is removed with it. Checks again that every node lies in the caller's folder, keeps a recovery copy of each
   * inline note in the subtrees, removes the subtrees through the tree service and returns every removed node id once.
   */
  removeLeaves(nodeIds: readonly NodeId[], caller: AgentCaller, context?: { readonly requestId?: string }): readonly NodeId[];
  /** The notes of the subtrees under `nodeIds`, for the card and its digest. */
  notesUnder(nodeIds: readonly NodeId[]): Note[];
  recoverable(filter?: { readonly requestId?: string }): RecoveryCopy[];
  /**
   * A new inline note by the user; the copy is used up. UI only. The note goes into the stored folder when it still exists,
   * else into the nearest ancestor folder of the stored chain that does, else to the top of the tree; the result says which.
   */
  restore(recoveryId: string): RestoredNote;
  /** Removes recovery copies past their expiry and revisions older than `revisionDays` (the latest of each note stays). */
  prune(): { readonly copies: number; readonly revisions: number };
  saveToFile(id: string, path: string, overwrite: boolean): Promise<Note>;
  /**
   * A file note follows its file to a new path (the user's "Locate…" for a missing or refused file). Reads the file at
   * `path` through `NoteFiles`, which refuses the places of section 4.9, and sets the file fields with state `ok`; a text
   * that differs from the note's becomes a revision by `disk`. UI only.
   */
  relocate(id: string, path: string): Promise<Note>;
  makeInline(id: string): Promise<Note>;
  reloadFromDisk(id: string): Promise<Note>;
  /** Compares the file with the stored stamp and sets the file state (`changed` when the text differs, `missing`, `refused`); the watcher calls it. */
  checkFile(id: string): Promise<Note>;
  setObserve(id: string, mode: NoteObserve): Note;
  setAgentWrites(id: string, mode: AgentWrites): Note;
  setFormat(id: string, format: NoteFormat): Note;
  dismissSuggestion(id: string): Note;
  /** `folderId: null` is every note (UI only); an agent lists its folder or one below it. */
  list(scope: { readonly folderId: NodeId | null }, caller: NoteCaller): Note[];
  /** Agents never see `off` notes in hits. */
  search(query: string, scope: { readonly folderId: NodeId | null; readonly limit?: number }, caller: NoteCaller): NoteHit[];
  links(noteId: string): NoteLink[];
  /** Agents never see notes that are `off`: a link to a task or URL would tell them about the note's text. */
  backlinks(target: { readonly kind: NoteLinkKind; readonly target: string }, caller: NoteCaller): Note[];
  revisions(noteId: string): RevisionInfo[];
  revisionText(noteId: string, revision: number): string;
  /** Forgets the read access and the rate counters of a session. */
  endSession(sessionId: string): void;
  subscribe(listener: (event: NoteEvent) => void): Unsubscribe;
  dispose(): void;
}

export type NoteEvent =
  | { readonly type: 'note.changed'; readonly noteId: string; readonly revision: number; readonly by: 'user' | 'agent' | 'disk'; readonly acceptedBy?: 'user' }
  | { readonly type: 'note.observe_changed'; readonly noteId: string; readonly mode: NoteObserve }
  | { readonly type: 'note.meta_changed'; readonly noteId: string }
  | { readonly type: 'note.proposal_changed'; readonly noteId: string; readonly proposalId: string; readonly state: ProposalState }
  | { readonly type: 'note.file_state'; readonly noteId: string; readonly state: FileState }
  /** The note and its history are gone with its leaf; the module ends the access requests that name it. */
  | { readonly type: 'note.removed'; readonly noteId: string; readonly nodeId: NodeId };

export const NOTE_TITLE_MAX = 200;
export const NOTE_BODY_MAX = 1_000_000;
export const NOTE_AGENT_TEXT_MAX = 20_000;
export const NOTE_UNTITLED = 'Untitled note';
export const NOTE_READ_DEFAULT_CHARS = 20_000;
export const NOTE_READ_MAX_CHARS = 40_000;

/** Per session: new notes, and appends with edits together, in `NOTE_RATE_WINDOW_MS`. */
export const NOTE_CREATES_PER_WINDOW = 20;
export const NOTE_CHANGES_PER_WINDOW = 30;
export const NOTE_RATE_WINDOW_MS = 10 * 60_000;
/** Pending proposals of one session on one note. */
export const NOTE_PENDING_PER_SESSION = 10;
export const NOTE_EDIT_NEEDS_READ_TEXT = 'Read the note first; note_read asks the user';
export const NOTE_AGENT_WRITES_OFF_TEXT = 'Agent changes are off for this note';
