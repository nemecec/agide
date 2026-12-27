import { preferencesPolicySlot } from './preferencesPolicy';
import { proposalDigest, sameProposalIds } from './preferencesPreview';
import type { PreferencesNotePolicy } from './types';
import { transaction } from '../store/Store';
import { cutAtCharacter } from '../inbox/text';
import { z } from 'zod';
import { storedJson } from '../coord/storedJson';
import type { SealedTree } from '../tree/types';
import { newNoteTitle } from './noteTitle';
import type { TitleSource } from '../tree/types';
import { folderOf } from '../commands/presentCaller';
import { subtree } from '../tree/traversal';
import { checkPlacement } from '../tree/limits';
import { createHash, randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import type { Unsubscribe } from '../events/EventBus';
import { DamagedRows } from '../store/DamagedRows';
import { migrate, type Database } from '../store/index';
import { SURFACE_NOTE } from '../surfaces/types';
import { TreeError, type NodeId, type TreeService } from '../tree/types';
import { applyChanges, applyNoteChange, describeEditFailure } from './edits';
import { describeFileRefusal } from './fileRefusal';
import { titleFromFacts, type ExtractMarkdownFacts, type MarkdownFacts } from './markdown';
import { ftsQuery } from './query';
import { NOTES_MODULE, notesMigrations } from './notesMigrations';
import type { NotesSettings } from './settings';
import {
  NOTE_AGENT_TEXT_MAX,
  NOTE_AGENT_WRITES_OFF_TEXT,
  NOTE_BODY_MAX,
  NOTE_CHANGES_PER_WINDOW,
  NOTE_CREATES_PER_WINDOW,
  NOTE_EDIT_NEEDS_READ_TEXT,
  NOTE_PENDING_PER_SESSION,
  NOTE_RATE_WINDOW_MS,
  NOTE_READ_DEFAULT_CHARS,
  NOTE_READ_MAX_CHARS,
  NOTE_TITLE_MAX,
  NoteError,
  SNIPPET_END,
  SNIPPET_START,
  type AgentCaller,
  type AgentWrites,
  type ChangeResult,
  type CreateNoteInput,
  type FileRefusal,
  type FileState,
  type Note,
  type NoteAuthor,
  type NoteCaller,
  type NoteChange,
  type NoteEvent,
  type NoteFileStamp,
  type NoteFiles,
  type NoteFormat,
  type NoteHit,
  type NoteLink,
  type NoteLinkKind,
  type NoteObserve,
  type NotePreview,
  type NoteProposal,
  type NoteService,
  type NoteStorage,
  type NoteText,
  type ProposalState,
  type RebaseResult,
  type RecoveryCopy,
  type RestoredNote,
  type RevisionInfo,
  type SaveResult,
  type SuggestFile,
  type TrustedFileIdentity,
} from './types';

export interface SqliteNoteServiceOptions {
  readonly db: Database;
  readonly tree: TreeService;
  readonly settings: () => NotesSettings;
  readonly files: NoteFiles;
  /**
   * The extraction of headings and links: `extractNoteFacts` in the app. The service calls it once for each text change, before it
   * writes anything, and expects it to answer for every text.
   */
  readonly extract: ExtractMarkdownFacts;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

interface NoteRow {
  rowid: number;
  id: string;
  node_id: string;
  title: string;
  format: NoteFormat;
  storage: NoteStorage;
  body: string | null;
  file_path: string | null;
  file_sha256: string | null;
  file_size: number | null;
  file_mtime_ms: number | null;
  file_state: FileState | null;
  file_dev: number | null;
  file_ino: number | null;
  file_refusal: FileRefusal | null;
  revision: number;
  observe: NoteObserve;
  agent_writes: AgentWrites;
  suggest_file: SuggestFile;
  created_by: 'user' | 'agent';
  created_session_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ProposalRow {
  id: string;
  note_id: string;
  kind: 'append' | 'edit';
  base_revision: number;
  text: string | null;
  changes: string | null;
  session_id: string;
  state: ProposalState;
  applied_revision: number | null;
  item_id: string | null;
  created_at: string;
  decided_at: string | null;
}

interface RecoveryRow {
  id: string;
  note_id: string;
  folder_id: string;
  ancestor_ids: string;
  removal_id: string | null;
  title: string;
  format: NoteFormat;
  body: string;
  observe: NoteObserve;
  agent_writes: AgentWrites;
  created_by: 'user' | 'agent';
  changed_at: string;
  removed_by_session_id: string;
  request_id: string | null;
  removed_at: string;
  expires_at: string;
}

interface RevisionRow {
  revision: number;
  author: 'user' | 'agent' | 'disk';
  session_id: string | null;
  created_at: string;
}

type Param = string | number | null;

const DAY_MS = 86_400_000;
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const ROW = 'rowid, *';

const stampOf = (row: NoteRow): NoteFileStamp | undefined =>
  row.storage === 'file'
    ? { sha256: row.file_sha256 as string, size: row.file_size as number, mtimeMs: row.file_mtime_ms as number, ...(row.file_dev === null ? {} : { dev: row.file_dev }), ...(row.file_ino === null ? {} : { ino: row.file_ino }) }
    : undefined;

/** The file a read of the app's own may accept with more than one name: the one stored at the last save or locate. */
const trustedOf = (row: NoteRow): TrustedFileIdentity => ({ dev: row.file_dev ?? undefined, ino: row.file_ino ?? undefined });

/** What a new note is made from; `parentId` is `null` at the top of the tree, which only a restored note can be at. */
/** The fields of a new note. `observe` and `agentWrites` default to the settings; only a restored note gives its own. */
interface InsertInput {
  readonly titleSource?: TitleSource | undefined;
  readonly parentId: NodeId | null;
  readonly title?: string | undefined;
  readonly format?: NoteFormat | undefined;
  readonly body?: string | undefined;
  readonly index?: number | undefined;
  readonly observe?: NoteObserve;
  readonly agentWrites?: AgentWrites;
}

/**
 * The notes service over the tables of `notesMigrations` (0044 sections 4.2 to 4.7 and 4.10). Notes keep their text in
 * the table (`inline`) or in a file; a file note's last text is the body of its row in `notes_fts`, which `read` uses and
 * the search finds. The service passes `describeNoteServiceContract` and keeps `InMemoryNoteService`'s rules.
 *
 * It listens to the tree: a renamed leaf is the note's title, a removed leaf takes the note with it through the foreign
 * key and ends its open proposals `withdrawn`. Operations that wait for a file run one at a time per note.
 */
export class SqliteNoteService implements NoteService {
  private readonly db: Database;
  private readonly policySlot;
  readonly preferencesPolicy: PreferencesNotePolicy;
  setPreferencesPolicy(policy: PreferencesNotePolicy): () => void { return this.policySlot.set(policy); }
  private readonly tree: TreeService;
  private readonly files: NoteFiles;
  private readonly extract: ExtractMarkdownFacts;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly statements = new Map<string, StatementSync>();
  private readonly listeners = new Set<(event: NoteEvent) => void>();
  private readonly readAccess = new Set<string>();
  private readonly creates = new Map<string, number[]>();
  private readonly changes = new Map<string, number[]>();
  private readonly chars = new Map<string, number>();
  /** The title that the first heading of each note's current text gives; a text change compares the new one with it. */
  private readonly headings = new Map<string, string | undefined>();
  /** The ids of the pending proposals per note: the foreign key has removed the rows when the tree tells us a leaf is gone. */
  private readonly pending = new Map<string, Set<string>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly off: Unsubscribe;
  private readonly damagedProposals = new DamagedRows('Ignoring invalid note proposal');

  constructor(private readonly options: SqliteNoteServiceOptions) {
    this.db = options.db;
    this.tree = options.tree;
    this.policySlot = preferencesPolicySlot(this.tree, this);
    this.preferencesPolicy = this.policySlot.facade;
    this.files = options.files;
    this.extract = options.extract;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    migrate(this.db, NOTES_MODULE, notesMigrations);
    // The owner of a sealed folder judges an unfinished leaf in it.
    this.db.exec(`WITH RECURSIVE sealed(id) AS (SELECT id FROM tree_nodes WHERE sealed_by IS NOT NULL UNION SELECT n.id FROM tree_nodes n JOIN sealed s ON n.parent_id = s.id)
      DELETE FROM tree_nodes WHERE surface_type = 'note' AND surface_id NOT IN (SELECT id FROM notes) AND id NOT IN (SELECT id FROM sealed)`);
    this.db.exec('DELETE FROM note_recovery WHERE note_id IN (SELECT id FROM notes)');
    for (const proposal of this.all<ProposalRow>("SELECT * FROM note_proposals WHERE state = 'pending'")) if (this.changeOf(proposal) !== undefined) this.pendingOf(proposal.note_id).add(proposal.id);
    this.off = this.tree.subscribe((event) => {
      if (event.type === 'tree.node_renamed') this.followRename(event.node.id, event.node.title);
      else if (event.type === 'tree.subtree_removed') this.followRemoval(event.removed);
    });
  }

  async drain(): Promise<void> {
    await Promise.all([...this.locks.values()]);
  }

  dispose(): void {
    this.off();
    this.listeners.clear();
  }

  subscribe(listener: (event: NoteEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The notes whose file the watcher follows. */
  fileNotes(): { readonly id: string; readonly path: string; readonly stamp: NoteFileStamp }[] {
    return this.all<NoteRow>(`SELECT ${ROW} FROM notes WHERE storage = 'file'`).map((row) => ({ id: row.id, path: row.file_path as string, stamp: stampOf(row) as NoteFileStamp }));
  }

  // Creating and reading

  create(input: CreateNoteInput, caller: NoteCaller, sealed?: SealedTree): Note {
    const folder = this.tree.get(input.folderId);
    if (!folder) throw new NoteError('not_found', `no folder ${input.folderId}`);
    if (caller.kind === 'agent') this.requireInFolder(input.folderId, caller);
    if (folder.kind !== 'folder') throw new NoteError('invalid_input', `${input.folderId} is not a folder`);
    if (caller.kind === 'agent') {
      if ((input.body ?? '').length > NOTE_AGENT_TEXT_MAX) throw new NoteError('invalid_input', `an agent's note body has at most ${String(NOTE_AGENT_TEXT_MAX)} characters`);
      this.checkRate(this.creates, caller.sessionId, NOTE_CREATES_PER_WINDOW, 'new notes');
    }
    const fields = { parentId: input.folderId, title: input.title, titleSource: input.titleSource, format: input.format, body: input.body, index: input.index };
    const note = this.view(this.insert(fields, caller.kind === 'agent' ? { kind: 'agent', sessionId: caller.sessionId } : { kind: 'user' }, sealed));
    if (caller.kind === 'agent') this.recordRate(this.creates, caller.sessionId);
    return note;
  }

  get(id: string): Note | undefined {
    const row = this.find(id);
    return row === undefined ? undefined : this.view(row);
  }

  read(id: string, range: { offset?: number; maxChars?: number }, caller: NoteCaller, options: { viaRequest?: boolean } = {}): NoteText {
    const row = this.require(id);
    if (caller.kind === 'agent') {
      this.requireInFolder(row.node_id, caller, `note ${row.id}`);
      if (row.observe === 'off' && options.viaRequest !== true) throw new NoteError('access_needed', 'the note is not open to agents; the user can allow a read');
      if (options.viaRequest === true) this.readAccess.add(accessKey(caller.sessionId, id));
      this.requireReadableFile(row);
      this.ensureRevision(row);
    } else this.requireReadableFile(row);
    const text = this.textOf(row);
    const cap = caller.kind === 'agent' ? NOTE_READ_MAX_CHARS : NOTE_BODY_MAX;
    const offset = Math.max(0, range.offset ?? 0);
    const length = Math.min(range.maxChars ?? NOTE_READ_DEFAULT_CHARS, cap);
    const part = text.slice(offset, offset + length);
    return { note: this.view(row), text: part, offset, totalChars: text.length, truncated: offset + part.length < text.length };
  }

  // The user's writes

  save(id: string, text: string, expectedRevision: number): Promise<SaveResult> {
    return this.locked(id, async () => {
      const row = this.require(id);
      if (text.length > NOTE_BODY_MAX) throw new NoteError('invalid_input', `a note has at most ${String(NOTE_BODY_MAX)} characters`);
      if (row.revision !== expectedRevision) return { status: 'conflict', current: this.view(row) };
      if (text === this.textOf(row)) return { status: 'saved', note: this.view(row) };
      const facts = this.factsOf(row.format, text);
      let stamp: NoteFileStamp | undefined;
      if (row.storage === 'file') {
        const written = await this.files.write(row.file_path as string, text, { overwrite: true, expected: stampOf(row) as NoteFileStamp });
        if (!written.ok) {
          if (written.reason === 'conflict') {
            this.setFileState(row, 'changed');
            return { status: 'conflict', current: this.view(this.require(id)) };
          }
          this.setFileState(row, written.reason === 'missing' ? 'missing' : 'refused', written.refusal);
          throw new NoteError('failed', `the file of the note cannot be saved: ${written.reason === 'refused' ? describeFileRefusal(written.refusal) : written.reason}`);
        }
        stamp = written.stamp;
      }
      const changed = this.setText(this.require(id), text, facts, stamp);
      this.keepTypingRevision(changed);
      this.emit({ type: 'note.changed', noteId: id, revision: changed.revision, by: 'user' });
      return { status: 'saved', note: this.view(this.require(id)) };
    });
  }

  // Agent changes

  change(id: string, change: NoteChange, caller: AgentCaller, how: 'apply' | 'propose' | (() => 'apply' | 'propose'), options: { readGranted?: boolean | (() => boolean) } = {}): Promise<ChangeResult> {
    return this.locked(id, async () => {
      const row = this.require(id);
      const assistant = this.preferencesPolicy.isAssistantSession(caller.sessionId);
      if (assistant || this.preferencesPolicy.isProtected(id)) this.preferencesPolicy.requireProposal(id, caller);
      this.requireInFolder(row.node_id, { ...caller, folderId: folderOf(this.tree, caller.sessionId) ?? '' }, `note ${row.id}`);
      if (row.agent_writes === 'none') throw new NoteError('refused', NOTE_AGENT_WRITES_OFF_TEXT);
      if (!assistant && change.kind === 'edit' && row.observe === 'off' && (typeof options.readGranted === 'function' ? options.readGranted() : options.readGranted) !== true && !this.readAccess.has(accessKey(caller.sessionId, id))) throw new NoteError('refused', NOTE_EDIT_NEEDS_READ_TEXT);
      this.requireReadableFile(row);
      const requested = typeof how === 'function' ? how() : how;
      const decision = assistant ? 'propose' : requested;
      this.checkLimits(row, caller, decision);
      const baseRevision = this.validate(row, change);
      if (decision === 'propose') {
        const proposal = this.addProposal(row, change, baseRevision, caller.sessionId);
        this.recordRate(this.changes, caller.sessionId);
        this.emit({ type: 'note.proposal_changed', noteId: id, proposalId: proposal.id, state: 'pending' });
        this.emit({ type: 'note.meta_changed', noteId: id });
        return { status: 'proposed', proposalId: proposal.id };
      }
      const applied = applyNoteChange(this.textOf(row), change, row.revision);
      if (!applied.ok) throw new NoteError('refused', `the note changed since revision ${String(baseRevision)} and the edit no longer applies (${describeEditFailure(applied)}); the current revision is ${String(row.revision)}; read the note again`);
      if (row.storage === 'inline') {
        const proposal = { id: this.newId(), session_id: caller.sessionId };
        this.ensureRevision(row);
        const revision = this.commitProposal(row, applied.text, proposal, undefined, () => this.addProposal(row, change, baseRevision, caller.sessionId, proposal.id, false));
        this.recordRate(this.changes, caller.sessionId);
        return { status: 'applied', revision, proposalId: proposal.id, rebased: applied.rebased };
      }
      const proposal = this.addProposal(row, change, baseRevision, caller.sessionId);
      this.recordRate(this.changes, caller.sessionId);
      const revision = await this.applyProposal(row, proposal, applied);
      return { status: 'applied', revision, proposalId: proposal.id, rebased: applied.rebased };
    });
  }

  preview(proposalIds: readonly string[]): NotePreview {
    const proposals = this.pendingOfOneNote(proposalIds);
    if (this.strict(proposals)) this.preferencesPolicy.requireAcceptance(proposals[0]!.note_id, proposals.map(p => p.session_id));
    const simulated = this.simulate(proposals);
    if (!this.strict(proposals)) return simulated;
    this.requireCompletePreferencesPreview(simulated);
    return { ...simulated, preferences: true, digest: proposalDigest(proposalIds) };
  }

  private simulate(proposals: readonly ProposalRow[]): NotePreview {
    const row = this.require(proposals[0]?.note_id ?? '');
    const before = this.textOf(row);
    let text = before;
    let revision = row.revision;
    const results = proposals.map((proposal) => {
      const result = applyNoteChange(text, this.changeOf(proposal)!, revision);
      if (result.ok) {
        text = result.text;
        revision += 1;
      }
      return { proposalId: proposal.id, result };
    });
    return { revision: row.revision, before, after: text, proposals: results };
  }

  private strict(proposals: readonly ProposalRow[]): boolean {
    return proposals.some(p => this.preferencesPolicy.isProtected(p.note_id) || this.preferencesPolicy.isAssistantSession(p.session_id));
  }

  private requireCompletePreferencesPreview(value: NotePreview): void {
    if (value.proposals.some(p => !p.result.ok) || value.after.length > NOTE_BODY_MAX) throw new NoteError('refused', 'The complete preferences change cannot be applied; refresh the preview');
  }

  private async acceptPreferences(proposals: readonly ProposalRow[], expectedRevision: number, expected?: { readonly digest?: string | undefined; readonly requestId?: string }): Promise<Note> {
    const id = proposals[0]!.note_id;
    const ids = proposals.map(p => p.id);
    const row = this.require(id);
    this.preferencesPolicy.requireAcceptance(id, proposals.map(p => p.session_id));
    this.requireReadableFile(row);
    const leafBefore = this.tree.get(row.node_id);
    const check = (): void => {
      if (this.require(id).revision !== expectedRevision || expected?.digest !== proposalDigest(ids)) throw new NoteError('conflict', 'The preferences preview changed; refresh it');
      this.pendingOfOneNote(ids);
      const leaf = this.tree.get(row.node_id);
      if (leaf?.parentId !== leafBefore?.parentId || leaf?.kind !== 'leaf' || leafBefore?.kind !== 'leaf' || leaf.surfaceId !== leafBefore.surfaceId) throw new NoteError('conflict', 'The preferences location changed');
      if (expected?.requestId !== undefined) {
        const pending = this.proposals(id).filter(p => p.requestId === expected.requestId && p.state === 'pending').map(p => p.id);
        if (!sameProposalIds(ids, pending)) throw new NoteError('conflict', 'The proposal list changed; refresh the complete preview');
      }
    };
    check();
    const preview = this.simulate(proposals);
    this.requireCompletePreferencesPreview(preview);
    const facts = this.factsOf(row.format, preview.after);
    let stamp: NoteFileStamp | undefined;
    if (row.storage === 'file') {
      const written = await this.files.write(row.file_path as string, preview.after, { overwrite: true, expected: stampOf(row) as NoteFileStamp });
      if (!written.ok) {
        this.setFileState(row, written.reason === 'conflict' ? 'changed' : written.reason === 'missing' ? 'missing' : 'refused', written.refusal);
        throw new NoteError('conflict', 'The preferences file changed or cannot be written');
      }
      stamp = written.stamp;
      this.preferencesPolicy.requireIdentity?.(id);
      check();
    }
    const current = this.require(id);
    const revision = row.revision + 1;
    const first = proposals[0]!;
    const heading = facts === undefined ? undefined : titleFromFacts(facts);
    const title = current.title === row.title && heading !== undefined && this.headingTitle(current) !== heading ? heading : current.title;
    try {
      this.transaction(() => {
        this.ensureRevision(row);
        this.run('UPDATE notes SET revision = ?, updated_at = ?, title = ? WHERE id = ?', revision, this.stamp(), title, id);
        if (row.storage === 'inline') this.run('UPDATE notes SET body = ? WHERE id = ?', preview.after, id);
        if (stamp) this.run('UPDATE notes SET file_sha256 = ?, file_size = ?, file_mtime_ms = ?, file_dev = ?, file_ino = ?, file_state = ?, file_refusal = NULL WHERE id = ?', stamp.sha256, stamp.size, stamp.mtimeMs, stamp.dev ?? null, stamp.ino ?? null, 'ok', id);
        this.run('UPDATE notes_fts SET title = ?, body = ? WHERE rowid = ?', title, preview.after, row.rowid);
        this.replaceLinks(id, facts);
        this.run("INSERT INTO note_revisions (note_id, revision, body, author, session_id, proposal_id, created_at) VALUES (?, ?, ?, 'agent', ?, ?, ?)", id, revision, preview.after, first.session_id, first.id, this.stamp());
        for (const proposal of proposals) this.run("UPDATE note_proposals SET state = 'accepted', applied_revision = ?, decided_at = ? WHERE id = ?", revision, this.stamp(), proposal.id);
      });
    } catch { throw new NoteError('conflict', 'The preferences metadata could not be committed; inspect the note'); }
    this.chars.set(id, preview.after.length);
    this.headings.set(id, heading);
    for (const proposal of proposals) this.pending.get(id)?.delete(proposal.id);
    if (title !== current.title) this.tree.rename(row.node_id, title, 'external');
    for (const proposal of proposals) this.emit({ type: 'note.proposal_changed', noteId: id, proposalId: proposal.id, state: 'accepted' });
    this.emit({ type: 'note.changed', noteId: id, revision, by: 'agent', acceptedBy: 'user' });
    this.emit({ type: 'note.meta_changed', noteId: id });
    return this.view(this.require(id));
  }

  proposals(noteId: string): NoteProposal[] {
    this.require(noteId);
    return this.all<ProposalRow>('SELECT * FROM note_proposals WHERE note_id = ? ORDER BY rowid', noteId).map((row) => this.proposalOf(row)).filter((proposal) => proposal !== undefined);
  }

  proposal(proposalId: string): NoteProposal | undefined {
    const row = this.get1<ProposalRow>('SELECT * FROM note_proposals WHERE id = ?', proposalId);
    return row && this.proposalOf(row);
  }

  attachRequest(proposalIds: readonly string[], requestId: string): void {
    const proposals = this.pendingOfOneNote(proposalIds);
    this.transaction(() => {
      for (const proposal of proposals) this.run('UPDATE note_proposals SET item_id = ? WHERE id = ?', requestId, proposal.id);
    });
  }

  async decide(proposalIds: readonly string[], decision: 'accept' | 'reject', expectedRevision: number, expected?: { readonly digest?: string | undefined; readonly requestId?: string }): Promise<Note> {
    const noteId = this.pendingOfOneNote(proposalIds)[0]?.note_id ?? '';
    return this.locked(noteId, async () => {
      const before = this.require(noteId);
      if (before.storage === 'file' && this.get1("SELECT id FROM note_proposals WHERE note_id = ? AND state = 'pending' AND write_sha256 IS NOT NULL", noteId)) {
        await this.takeDisk(before, true);
        if (proposalIds.every(id => this.proposal(id)?.state === 'accepted')) return this.view(this.require(noteId));
      }
      const proposals = this.pendingOfOneNote(proposalIds);
      const row = this.require(noteId);
      if (decision === 'accept' && this.strict(proposals)) return this.acceptPreferences(proposals, expectedRevision, expected);
      if (decision === 'accept' && row.revision !== expectedRevision) throw new NoteError('conflict', `the note is at revision ${String(row.revision)}, not ${String(expectedRevision)}; look at the diff again`);
      for (const proposal of proposals) {
        if (decision === 'reject') {
          this.finish(proposal.id, noteId, 'rejected');
          continue;
        }
        const current = this.require(noteId);
        const applied = applyNoteChange(this.textOf(current), this.changeOf(proposal)!, current.revision);
        if (applied.ok) await this.applyProposal(current, proposal, applied, 'user');
        else this.finish(proposal.id, noteId, 'stale');
      }
      this.emit({ type: 'note.meta_changed', noteId });
      return this.view(this.require(noteId));
    });
  }

  async rejectRequest(noteId: string, requestId: string): Promise<void> {
    return this.locked(noteId, async () => {
      if (this.find(noteId) === undefined) return;
      // A proposal whose change cannot be read is rejected too: the change stays in its row, and the proposal does not wait for ever.
      for (const { id } of this.all<{ id: string }>("SELECT id FROM note_proposals WHERE note_id = ? AND item_id = ? AND state = 'pending' ORDER BY rowid", noteId, requestId)) this.finish(id, noteId, 'rejected');
    });
  }

  // Removal and recovery

  notesUnder(nodeIds: readonly NodeId[]): Note[] {
    if (nodeIds.length === 0) return [];
    return this.all<NoteRow>(`${SUBTREE} SELECT n.rowid, n.* FROM notes n WHERE n.node_id IN (SELECT id FROM sub) ORDER BY n.created_at, n.id`, JSON.stringify(nodeIds)).map((row) => this.view(row));
  }

  removeLeaves(nodeIds: readonly NodeId[], caller: AgentCaller, context: { requestId?: string } = {}): readonly NodeId[] {
    const nodes = this.tree.list();
    const parents = new Map(nodes.map((node) => [node.id, node.parentId]));
    const allowed = new Set(subtree(nodes, caller.folderId).map(node => node.id));
    for (const id of nodeIds) {
      if (!parents.has(id)) throw new NoteError('not_found', `no node ${id}`);
      if (id === caller.folderId || !allowed.has(id)) throw new NoteError('out_of_scope', `node ${id} is not in your folder`);
    }
    const now = this.now();
    const expires = new Date(now.getTime() + this.options.settings().recoveryDays * DAY_MS).toISOString();
    const kept: string[] = [];
    const removal = this.newId();
    /** The folders that the copies of this removal share. */
    const folders = new Set<NodeId>();
    this.transaction(() => {
      for (const note of this.notesUnder(nodeIds)) {
        const row = this.require(note.id);
        if (row.storage === 'file') continue;
        const id = this.newId();
        const folderId = parents.get(row.node_id) ?? null;
        for (let folder = folderId; folder !== null && !folders.has(folder); folder = parents.get(folder) ?? null) {
          folders.add(folder);
          this.run('INSERT INTO note_recovery_folders (removal_id, folder_id, parent_id) VALUES (?, ?, ?)', removal, folder, parents.get(folder) ?? null);
        }
        kept.push(id);
        this.run(
          'INSERT INTO note_recovery (id, note_id, folder_id, removal_id, title, format, body, observe, agent_writes, created_by, changed_at, removed_by_session_id, request_id, removed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          id, row.id, folderId ?? '', removal, row.title, row.format, row.body as string, row.observe, row.agent_writes, row.created_by, row.updated_at, caller.sessionId, context.requestId ?? null, now.toISOString(), expires,
        );
      }
    });
    const removed: NodeId[] = [];
    const chosen = new Set(nodeIds);
    try {
      // Parents come first in the list, and what lies below a removed node is gone at its turn.
      for (const { id } of nodes) if (chosen.has(id) && this.tree.get(id)) for (const node of this.tree.remove(id)) removed.push(node.id);
    } catch (error) {
      if (removed.length === 0) for (const id of kept) this.run('DELETE FROM note_recovery WHERE id = ?', id);
      throw error;
    }
    return removed;
  }

  recoverable(filter: { requestId?: string } = {}): RecoveryCopy[] {
    const rows = this.all<RecoveryRow>(
      `SELECT * FROM note_recovery WHERE expires_at > ?${filter.requestId === undefined ? '' : ' AND request_id = ?'} ORDER BY removed_at DESC, id`,
      ...(filter.requestId === undefined ? [this.now().toISOString()] : [this.now().toISOString(), filter.requestId]),
    );
    return rows.map((copy) => ({
      id: copy.id,
      noteId: copy.note_id,
      folderId: copy.folder_id,
      title: copy.title,
      format: copy.format,
      chars: copy.body.length,
      createdBy: copy.created_by,
      changedAt: copy.changed_at,
      removedBySessionId: copy.removed_by_session_id,
      ...(copy.request_id === null ? {} : { requestId: copy.request_id }),
      removedAt: copy.removed_at,
      expiresAt: copy.expires_at,
    }));
  }

  restore(recoveryId: string): RestoredNote {
    const copy = this.get1<RecoveryRow>('SELECT * FROM note_recovery WHERE id = ?', recoveryId);
    if (!copy || copy.expires_at <= this.now().toISOString()) throw new NoteError('not_found', `no recoverable note ${recoveryId}`);
    const chain = this.foldersOf(copy);
    const nodes = new Map(this.tree.list().map((node) => [node.id, node]));
    const found = chain.findIndex((id) => {
      if (nodes.get(id)?.kind !== 'folder') return false;
      try { checkPlacement((parent) => nodes.get(parent), id); return true; }
      catch (error) { if (error instanceof TreeError && error.code === 'depth_limit') return false; throw error; }
    });
    const folderId = found === -1 ? null : (chain[found] as NodeId);
    const row = this.insert({ parentId: folderId, title: copy.title, titleSource: 'unknown', format: copy.format, body: copy.body, observe: copy.observe, agentWrites: copy.agent_writes }, { kind: 'user' }, undefined, recoveryId);
    return { note: this.view(row), folderId, placement: found === 0 || chain.length === 0 ? 'stored' : found === -1 ? 'top' : 'ancestor' };
  }

  prune(): { copies: number; revisions: number } {
    const now = this.now();
    const copies = Number(this.run('DELETE FROM note_recovery WHERE expires_at <= ?', now.toISOString()).changes);
    const cutoff = new Date(now.getTime() - this.options.settings().revisionDays * DAY_MS).toISOString();
    const revisions = Number(
      this.run('DELETE FROM note_revisions WHERE created_at < ? AND revision <> (SELECT max(r.revision) FROM note_revisions r WHERE r.note_id = note_revisions.note_id)', cutoff).changes,
    );
    return { copies, revisions };
  }

  // Files

  saveToFile(id: string, path: string, overwrite: boolean): Promise<Note> {
    return this.locked(id, async () => {
      const row = this.require(id);
      if (row.storage === 'file') throw new NoteError('invalid_input', 'the note is a file note already');
      let written = await this.files.write(path, this.textOf(row), { overwrite });
      if (!written.ok && written.reason === 'exists') {
        const read = await this.files.read(path);
        if (read.ok && read.text === this.textOf(row)) written = { ok: true, realPath: read.realPath, stamp: read.stamp };
      }
      if (!written.ok) throw new NoteError(written.reason === 'exists' ? 'conflict' : 'refused', written.reason === 'exists' ? 'the file exists' : `the file cannot be used: ${written.reason === 'refused' ? describeFileRefusal(written.refusal) : written.reason}`);
      const current = this.require(id);
      this.ensureRevision(current);
      this.run(
        "UPDATE notes SET storage = 'file', body = NULL, file_path = ?, file_sha256 = ?, file_size = ?, file_mtime_ms = ?, file_dev = ?, file_ino = ?, file_state = 'ok', file_refusal = NULL, updated_at = ? WHERE id = ?",
        written.realPath, written.stamp.sha256, written.stamp.size, written.stamp.mtimeMs, written.stamp.dev ?? null, written.stamp.ino ?? null, this.stamp(), id,
      );
      this.emit({ type: 'note.meta_changed', noteId: id });
      return this.view(this.require(id));
    });
  }

  relocate(id: string, path: string): Promise<Note> {
    return this.locked(id, async () => {
      const row = this.require(id);
      if (row.storage !== 'file') throw new NoteError('invalid_input', 'the note is inline');
      const read = await this.files.read(path);
      if (!read.ok) throw new NoteError(read.reason === 'refused' ? 'refused' : 'failed', read.reason === 'refused' ? `the file cannot be used: ${describeFileRefusal(read.refusal)}` : 'the file is missing');
      const before = row.file_state;
      this.takeText(this.require(row.id), read.text, read.stamp, read.realPath);
      this.emit({ type: 'note.meta_changed', noteId: id });
      if (before !== 'ok') this.emit({ type: 'note.file_state', noteId: id, state: 'ok' });

      return this.view(this.require(id));
    });
  }

  makeInline(id: string): Promise<Note> {
    return this.locked(id, () => {
      const row = this.require(id);
      if (row.storage !== 'file') throw new NoteError('invalid_input', 'the note is inline already');
      this.ensureRevision(row);
      this.run(
        "UPDATE notes SET storage = 'inline', body = ?, file_path = NULL, file_sha256 = NULL, file_size = NULL, file_mtime_ms = NULL, file_dev = NULL, file_ino = NULL, file_state = NULL, file_refusal = NULL, updated_at = ? WHERE id = ?",
        this.textOf(row), this.stamp(), id,
      );
      this.emit({ type: 'note.meta_changed', noteId: id });
      return Promise.resolve(this.view(this.require(id)));
    });
  }

  reloadFromDisk(id: string): Promise<Note> {
    return this.locked(id, async () => {
      await this.takeDisk(this.requireFileNote(id), false);
      return this.view(this.require(id));
    });
  }

  checkFile(id: string): Promise<Note> {
    return this.locked(id, async () => {
      await this.takeDisk(this.requireFileNote(id), true);
      return this.view(this.require(id));
    });
  }

  // Settings of the user

  setObserve(id: string, mode: NoteObserve): Note {
    const changed = this.require(id).observe !== mode;
    const note = this.setMeta(id, 'observe', mode);
    if (changed) this.emit({ type: 'note.observe_changed', noteId: id, mode });
    return note;
  }

  setAgentWrites(id: string, mode: AgentWrites): Note {
    return this.setMeta(id, 'agent_writes', mode);
  }

  setFormat(id: string, format: NoteFormat): Note {
    const row = this.require(id);
    const facts = this.factsOf(format, this.textOf(row));
    this.transaction(() => this.replaceLinks(id, facts));
    this.headings.delete(id);
    return this.setMeta(id, 'format', format);
  }

  dismissSuggestion(id: string): Note {
    return this.setMeta(id, 'suggest_file', 'dismissed');
  }

  // Queries

  list(scope: { folderId: NodeId | null }, caller: NoteCaller): Note[] {
    const within = this.scopeFolder(scope.folderId, caller);
    const rows =
      within === null
        ? this.all<NoteRow>(`SELECT ${ROW} FROM notes ORDER BY updated_at DESC, id`)
        : this.all<NoteRow>(`${SUBTREE} SELECT n.rowid, n.* FROM notes n WHERE n.node_id IN (SELECT id FROM sub) ORDER BY n.updated_at DESC, n.id`, JSON.stringify([within]));
    return rows.map((row) => this.view(row));
  }

  search(query: string, scope: { folderId: NodeId | null; limit?: number }, caller: NoteCaller): NoteHit[] {
    const within = this.scopeFolder(scope.folderId, caller);
    const match = ftsQuery(query);
    if (match === '') return [];
    const limit = Math.min(Math.max(scope.limit ?? 20, 1), 50);
    const rows = this.all<{ id: string; node_id: string; title: string; snippet: string; score: number }>(
      `${within === null ? '' : SUBTREE}
       SELECT n.id, n.node_id, n.title, snippet(notes_fts, 1, '${SNIPPET_START}', '${SNIPPET_END}', '…', 12) AS snippet, ${caller.kind === 'agent' ? MATCH_RANK : 'bm25(notes_fts)'} AS score
       FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
       WHERE notes_fts MATCH ?${within === null ? '' : ' AND n.node_id IN (SELECT id FROM sub)'}${caller.kind === 'agent' ? " AND n.observe <> 'off'" : ''}
       ORDER BY score, n.id LIMIT ?`,
      ...(within === null ? [match, limit] : [JSON.stringify([within]), match, limit]),
    );
    return rows.map((row) => ({ noteId: row.id, nodeId: row.node_id, title: row.title, snippet: row.snippet, rank: row.score }));
  }

  links(noteId: string): NoteLink[] {
    this.require(noteId);
    return this.all<{ target_kind: NoteLinkKind; target: string; line: number; task_line: number }>('SELECT * FROM note_links WHERE note_id = ? ORDER BY ordinal', noteId).map((link) => ({
      targetKind: link.target_kind,
      target: link.target,
      line: link.line,
      taskLine: link.task_line === 1,
    }));
  }

  backlinks(target: { kind: NoteLinkKind; target: string }, caller: NoteCaller): Note[] {
    const rows = this.all<NoteRow>(
      `SELECT n.rowid, n.* FROM notes n WHERE n.id IN (SELECT note_id FROM note_links WHERE target_kind = ? AND target = ?) ORDER BY n.updated_at DESC, n.id`,
      target.kind,
      target.target,
    );
    return rows
      .filter((row) => caller.kind === 'ui' || (this.tree.isWithin(row.node_id, caller.folderId) && row.observe !== 'off'))
      .map((row) => this.view(row));
  }

  revisions(noteId: string): RevisionInfo[] {
    this.require(noteId);
    return this.all<RevisionRow>('SELECT revision, author, session_id, created_at FROM note_revisions WHERE note_id = ? ORDER BY revision DESC', noteId).map((revision) => ({
      revision: revision.revision,
      author: revision.author === 'agent' ? { kind: 'agent', sessionId: revision.session_id as string } : { kind: revision.author },
      createdAt: revision.created_at,
    }));
  }

  revisionText(noteId: string, revision: number): string {
    this.require(noteId);
    const kept = this.get1<{ body: string }>('SELECT body FROM note_revisions WHERE note_id = ? AND revision = ?', noteId, revision);
    if (!kept) throw new NoteError('not_found', `revision ${String(revision)} of the note is not kept`);
    return kept.body;
  }

  endSession(sessionId: string): void {
    for (const key of [...this.readAccess]) if (key.startsWith(`${sessionId}\u0000`)) this.readAccess.delete(key);
    this.creates.delete(sessionId);
    this.changes.delete(sessionId);
  }

  // Storage helpers

  private prepared(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private all<T>(sql: string, ...params: Param[]): T[] {
    return this.prepared(sql).all(...params) as unknown as T[];
  }

  private get1<T>(sql: string, ...params: Param[]): T | undefined {
    return this.prepared(sql).get(...params) as unknown as T | undefined;
  }

  private run(sql: string, ...params: Param[]): { changes: number | bigint } {
    return this.prepared(sql).run(...params);
  }

  private transaction<T>(work: () => T): T {
    return transaction(this.db, work);
  }

  /** Runs `work` after the earlier operation on the same note ended, so awaits on a file never interleave two changes of one note. */
  private locked<T>(noteId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(noteId) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => undefined);
    this.locks.set(noteId, tail);
    void tail.then(() => {
      if (this.locks.get(noteId) === tail) this.locks.delete(noteId);
    });
    return next;
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private find(id: string): NoteRow | undefined {
    return this.get1<NoteRow>(`SELECT ${ROW} FROM notes WHERE id = ?`, id);
  }

  private require(id: string): NoteRow {
    const row = this.find(id);
    if (!row) throw new NoteError('not_found', `no note ${id}`);
    return row;
  }

  private requireFileNote(id: string): NoteRow {
    const row = this.require(id);
    if (row.storage !== 'file') throw new NoteError('invalid_input', 'the note is inline');
    return row;
  }

  private textOf(row: NoteRow): string {
    if (row.storage === 'inline') return row.body as string;
    return this.get1<{ body: string }>('SELECT body FROM notes_fts WHERE rowid = ?', row.rowid)?.body ?? '';
  }

  private view(row: NoteRow): Note {
    let chars = this.chars.get(row.id);
    if (chars === undefined) {
      chars = this.textOf(row).length;
      this.chars.set(row.id, chars);
    }
    const pending = this.pending.get(row.id)?.size ?? 0;
    return {
      id: row.id,
      nodeId: row.node_id,
      title: row.title,
      format: row.format,
      storage: row.storage,
      revision: row.revision,
      chars,
      observe: row.observe,
      agentWrites: row.agent_writes,
      suggestFile: row.suggest_file,
      createdBy: row.created_by === 'agent' ? { kind: 'agent', sessionId: row.created_session_id as string } : { kind: 'user' },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.storage === 'file'
        ? {
            file: {
              path: row.file_path as string,
              sha256: row.file_sha256 as string,
              size: row.file_size as number,
              mtimeMs: row.file_mtime_ms as number,
              state: row.file_state as FileState,
              ...(row.file_refusal === null ? {} : { refusal: row.file_refusal }),
            },
          }
        : {}),
      pendingProposals: pending,
    };
  }

  private pendingOf(noteId: string): Set<string> {
    let ids = this.pending.get(noteId);
    if (!ids) {
      ids = new Set();
      this.pending.set(noteId, ids);
    }
    return ids;
  }

  // Scope, access and limits

  /** `object` is what the refusal names: the note that the caller asked for, since the id of a leaf elsewhere is not the caller's to know. */
  private requireInFolder(nodeId: NodeId, caller: AgentCaller, object = `node ${nodeId}`): void {
    if (!this.tree.get(nodeId)) throw new NoteError('not_found', `no ${object}`);
    if (!this.tree.isWithin(nodeId, caller.folderId)) throw new NoteError('out_of_scope', `${object} is not in your folder ${caller.folderId}`);
  }

  /** The folder a listing or search covers: the caller's folder for an agent, any folder or everything for the user. */
  private scopeFolder(folderId: NodeId | null, caller: NoteCaller): NodeId | null {
    if (caller.kind === 'ui') return folderId;
    const folder = folderId ?? caller.folderId;
    this.requireInFolder(folder, caller);
    return folder;
  }

  private requireReadableFile(row: NoteRow): void {
    if (row.storage === 'file' && (row.file_state === 'missing' || row.file_state === 'refused')) throw new NoteError('failed', `the file of the note is ${String(row.file_state)}`);
  }

  private window(map: Map<string, number[]>, sessionId: string): number[] {
    const since = this.now().getTime() - NOTE_RATE_WINDOW_MS;
    const recent = (map.get(sessionId) ?? []).filter((at) => at > since);
    map.set(sessionId, recent);
    return recent;
  }

  private checkRate(map: Map<string, number[]>, sessionId: string, limit: number, what: string): void {
    const recent = this.window(map, sessionId);
    if (recent.length >= limit) throw new NoteError('limit_reached', `at most ${String(limit)} ${what} in ten minutes; wait and try again`);
  }

  private recordRate(map: Map<string, number[]>, sessionId: string): void {
    this.window(map, sessionId).push(this.now().getTime());
  }

  private checkLimits(row: NoteRow, caller: AgentCaller, how: 'apply' | 'propose'): void {
    if (this.window(this.changes, caller.sessionId).length >= NOTE_CHANGES_PER_WINDOW) throw new NoteError('limit_reached', `at most ${String(NOTE_CHANGES_PER_WINDOW)} appends and edits in ten minutes; wait and try again`);
    const pending = this.get1<{ n: number }>("SELECT count(*) AS n FROM note_proposals WHERE note_id = ? AND session_id = ? AND state = 'pending'", row.id, caller.sessionId)?.n ?? 0;
    if (how === 'propose' && pending >= NOTE_PENDING_PER_SESSION) throw new NoteError('limit_reached', `this note has ${String(NOTE_PENDING_PER_SESSION)} changes of yours waiting for the user`);
  }

  /** Checks the shape of a change and an edit against its base revision; returns the base revision. */
  private validate(row: NoteRow, change: NoteChange): number {
    if (change.kind === 'append') {
      if (change.text.length < 1 || change.text.length > NOTE_AGENT_TEXT_MAX) throw new NoteError('invalid_input', `appended text has 1 to ${String(NOTE_AGENT_TEXT_MAX)} characters`);
      return row.revision;
    }
    if (change.changes.length < 1 || change.changes.length > 20) throw new NoteError('invalid_input', 'an edit has 1 to 20 changes');
    if (change.changes.some((entry) => entry.oldText.length > NOTE_AGENT_TEXT_MAX || entry.newText.length > NOTE_AGENT_TEXT_MAX)) throw new NoteError('invalid_input', `text of a change has at most ${String(NOTE_AGENT_TEXT_MAX)} characters`);
    if (!Number.isInteger(change.baseRevision) || change.baseRevision < 1 || change.baseRevision > row.revision) throw new NoteError('invalid_input', `baseRevision must be a revision you read, at most ${String(row.revision)}`);
    this.ensureRevision(row);
    const base = this.get1<{ body: string }>('SELECT body FROM note_revisions WHERE note_id = ? AND revision = ?', row.id, change.baseRevision);
    if (!base) throw new NoteError('refused', `revision ${String(change.baseRevision)} is no longer kept; the current revision is ${String(row.revision)}; read the note again`);
    const fits = applyChanges(base.body, change.changes);
    if (!fits.ok) throw new NoteError('invalid_input', describeEditFailure(fits));
    return change.baseRevision;
  }

  // Writes

  private insert(input: InsertInput, author: NoteAuthor, sealed?: SealedTree, recoveryId?: string): NoteRow {
    const body = input.body ?? '';
    if (body.length > NOTE_BODY_MAX) throw new NoteError('invalid_input', `a note has at most ${String(NOTE_BODY_MAX)} characters`);
    const format = input.format ?? 'markdown';
    const facts = this.factsOf(format, body);
    const heading = facts === undefined ? undefined : titleFromFacts(facts);
    const { title, titleSource } = newNoteTitle(input, heading, author);
    const id = this.newId();
    let nodeId: NodeId;
    try {
      nodeId = (sealed ?? this.tree).createLeaf({ title, titleSource, parentId: input.parentId, surfaceType: SURFACE_NOTE, surfaceId: id, ...(input.index === undefined ? {} : { index: input.index }) }).id;
    } catch (error) {
      if (error instanceof TreeError) throw new NoteError(error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
      throw error;
    }
    const at = this.stamp();
    const settings = this.options.settings();
    let suggested = false;
    try {
      this.transaction(() => {
        this.run(
          `INSERT INTO notes (id, node_id, title, format, storage, body, revision, observe, agent_writes, suggest_file, created_by, created_session_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'inline', ?, 1, ?, ?, 'pending', ?, ?, ?, ?)`,
          id, nodeId, title, format, body, input.observe ?? settings.defaultObserve, input.agentWrites ?? settings.defaultAgentWrites, author.kind, author.kind === 'agent' ? author.sessionId : null, at, at,
        );
        const rowid = (this.get1<{ rowid: number }>('SELECT rowid FROM notes WHERE id = ?', id) as { rowid: number }).rowid;
        this.run('INSERT INTO notes_fts (rowid, title, body) VALUES (?, ?, ?)', rowid, title, body);
        this.replaceLinks(id, facts);
        this.run('INSERT INTO note_revisions (note_id, revision, body, author, session_id, created_at) VALUES (?, 1, ?, ?, ?, ?)', id, body, author.kind, author.kind === 'agent' ? author.sessionId : null, at);
        suggested = this.suggestIfLong(this.require(id));
        if (recoveryId) this.run('DELETE FROM note_recovery WHERE id = ?', recoveryId);
      });
    } catch (error) {
      (sealed ?? this.tree).remove(nodeId);
      throw error;
    }
    this.chars.set(id, body.length);
    this.headings.set(id, heading);
    if (suggested) this.emit({ type: 'note.meta_changed', noteId: id });
    return this.require(id);
  }

  /** The headings and links of a Markdown text; `undefined` for plain text. The extraction never throws. */
  private factsOf(format: NoteFormat, text: string): MarkdownFacts | undefined {
    return format === 'markdown' ? this.extract(text) : undefined;
  }

  /** The title that the first heading of the note's current text gives. */
  private headingTitle(row: NoteRow): string | undefined {
    if (this.headings.has(row.id)) return this.headings.get(row.id);
    const facts = this.factsOf(row.format, this.textOf(row));
    const heading = facts === undefined ? undefined : titleFromFacts(facts);
    this.headings.set(row.id, heading);
    return heading;
  }

  /** The folders that were above a removed note, nearest first. */
  private foldersOf(copy: RecoveryRow): NodeId[] {
    if (copy.removal_id === null) {
      // Without readable ancestors the note goes to its own folder, or to the top when that folder is gone.
      const ancestors = storedJson(ancestorSchema, copy.ancestor_ids);
      if (ancestors === undefined) console.warn('Ignoring invalid ancestors of a note recovery', copy.id);
      const stored = ancestors ?? [];
      return stored.length === 0 && copy.folder_id !== '' ? [copy.folder_id] : stored;
    }
    const rows = this.all<{ folder_id: NodeId; parent_id: NodeId | null }>('SELECT folder_id, parent_id FROM note_recovery_folders WHERE removal_id = ?', copy.removal_id);
    const parents = new Map(rows.map((row) => [row.folder_id, row.parent_id]));
    const chain: NodeId[] = [];
    for (let folder = copy.folder_id === '' ? null : copy.folder_id; folder !== null; folder = parents.get(folder) ?? null) chain.push(folder);
    return chain;
  }

  private replaceLinks(noteId: string, facts: MarkdownFacts | undefined): void {
    this.run('DELETE FROM note_links WHERE note_id = ?', noteId);
    if (facts === undefined) return;
    for (const [ordinal, link] of facts.links.entries()) {
      this.run('INSERT INTO note_links (note_id, ordinal, target_kind, target, line, task_line) VALUES (?, ?, ?, ?, ?, ?)', noteId, ordinal, link.targetKind, link.target, link.line, link.taskLine ? 1 : 0);
    }
  }

  /**
   * The text changed: a new revision number, the index, the links, the file stamp of a file note, and the title from a changed
   * first heading. `facts` are the facts of `text`, extracted once by the caller before it wrote anything. Returns the note as it is now.
   */
  private setText(row: NoteRow, text: string, facts: MarkdownFacts | undefined, fileStamp?: NoteFileStamp, commit?: () => void): NoteRow {
    const after = facts === undefined ? undefined : titleFromFacts(facts);
    let title = row.title;
    if (after !== undefined && after !== row.title && this.headingTitle(row) !== after) title = after;
    let suggested = false;
    this.transaction(() => {
      this.run('UPDATE notes SET revision = revision + 1, updated_at = ?, title = ? WHERE id = ?', this.stamp(), title, row.id);
      if (row.storage === 'inline') this.run('UPDATE notes SET body = ? WHERE id = ?', text, row.id);
      if (fileStamp) {
        this.run('UPDATE notes SET file_sha256 = ?, file_size = ?, file_mtime_ms = ?, file_dev = ?, file_ino = ?, file_state = ?, file_refusal = NULL WHERE id = ?', fileStamp.sha256, fileStamp.size, fileStamp.mtimeMs, fileStamp.dev ?? null, fileStamp.ino ?? null, 'ok', row.id);
      }
      this.run('UPDATE notes_fts SET title = ?, body = ? WHERE rowid = ?', title, text, row.rowid);
      this.replaceLinks(row.id, facts);
      suggested = this.suggestIfLong(this.require(row.id));
      commit?.();
    });
    this.chars.set(row.id, text.length);
    this.headings.set(row.id, after);
    if (title !== row.title) this.tree.rename(row.node_id, title, 'external');
    if (suggested) this.emit({ type: 'note.meta_changed', noteId: row.id });
    return this.require(row.id);
  }

  /** Marks a long inline note for the offer to keep it in a file, in the transaction that stores its text. */
  private suggestIfLong(row: NoteRow): boolean {
    if (row.storage === 'file' || row.suggest_file !== 'pending' || this.textOf(row).length < this.options.settings().suggestFileAtChars) return false;
    this.run("UPDATE notes SET suggest_file = 'shown' WHERE id = ?", row.id);
    return true;
  }

  /** Keeps the current text as a revision when none holds it: text typed by the user since the last typing revision. */
  private ensureRevision(row: NoteRow): void {
    this.run("INSERT OR IGNORE INTO note_revisions (note_id, revision, body, author, session_id, created_at) VALUES (?, ?, ?, 'user', NULL, ?)", row.id, row.revision, this.textOf(row), row.updated_at);
  }

  private keepTypingRevision(row: NoteRow): void {
    const last = this.get1<{ at: string | null }>("SELECT max(created_at) AS at FROM note_revisions WHERE note_id = ? AND author = 'user'", row.id)?.at;
    const now = this.now().getTime();
    if (last && now - new Date(last).getTime() < this.options.settings().typingRevisionMinutes * 60_000) return;
    this.run("INSERT OR REPLACE INTO note_revisions (note_id, revision, body, author, session_id, created_at) VALUES (?, ?, ?, 'user', NULL, ?)", row.id, row.revision, this.textOf(row), this.stamp());
  }

  private setMeta(id: string, column: 'observe' | 'agent_writes' | 'format' | 'suggest_file', value: string): Note {
    this.require(id);
    this.run(`UPDATE notes SET ${column} = ?, updated_at = ? WHERE id = ?`, value, this.stamp(), id);
    this.emit({ type: 'note.meta_changed', noteId: id });
    return this.view(this.require(id));
  }

  private addProposal(row: NoteRow, change: NoteChange, baseRevision: number, sessionId: string, id = this.newId(), track = true): { id: string; session_id: string } {
    this.run(
      'INSERT INTO note_proposals (id, note_id, kind, base_revision, text, changes, session_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, row.id, change.kind, baseRevision, change.kind === 'append' ? change.text : null, change.kind === 'edit' ? JSON.stringify(change.changes) : null, sessionId, 'pending', this.stamp(),
    );
    if (track) this.pendingOf(row.id).add(id);
    return { id, session_id: sessionId };
  }

  /** Applies an accepted proposal that fits: keeps the text it replaces first, writes the file of a file note, then the revision. Returns the new revision. */
  private async applyProposal(row: NoteRow, proposal: { id: string; session_id: string }, applied: Extract<RebaseResult, { ok: true }>, acceptedBy?: 'user'): Promise<number> {
    const facts = this.factsOf(row.format, applied.text);
    this.ensureRevision(row);
    let stamp: NoteFileStamp | undefined;
    if (row.storage === 'file') {
      this.run('UPDATE note_proposals SET write_sha256 = ? WHERE id = ?', sha256(applied.text), proposal.id);
      const written = await this.files.write(row.file_path as string, applied.text, { overwrite: true, expected: stampOf(row) as NoteFileStamp });
      if (!written.ok) {
        this.setFileState(row, written.reason === 'conflict' ? 'changed' : written.reason === 'missing' ? 'missing' : 'refused', written.refusal);
        this.finish(proposal.id, row.id, 'stale');
        throw new NoteError('conflict', `the file of the note changed or is gone (${written.reason}); the change was not applied`);
      }
      stamp = written.stamp;
    }
    return this.commitProposal(row, applied.text, proposal, stamp, undefined, facts, acceptedBy);
  }

  private commitProposal(row: NoteRow, text: string, proposal: { id: string; session_id: string }, stamp?: NoteFileStamp, create?: () => unknown, facts = this.factsOf(row.format, text), acceptedBy?: 'user'): number {
    const changed = this.setText(this.require(row.id), text, facts, stamp, () => {
      create?.();
      this.run("INSERT INTO note_revisions (note_id, revision, body, author, session_id, proposal_id, created_at) VALUES (?, ?, ?, 'agent', ?, ?, ?)", row.id, row.revision + 1, text, proposal.session_id, proposal.id, this.stamp());
      this.run("UPDATE note_proposals SET state = 'accepted', applied_revision = ?, decided_at = ? WHERE id = ?", row.revision + 1, this.stamp(), proposal.id);
    });
    this.pending.get(row.id)?.delete(proposal.id);
    this.emit({ type: 'note.proposal_changed', noteId: row.id, proposalId: proposal.id, state: 'accepted' });
    this.emit({ type: 'note.changed', noteId: row.id, revision: changed.revision, by: 'agent', ...(acceptedBy === undefined ? {} : { acceptedBy }) });
    return changed.revision;
  }

  private finish(proposalId: string, noteId: string, state: Exclude<ProposalState, 'pending'>, appliedRevision?: number): void {
    this.run('UPDATE note_proposals SET state = ?, applied_revision = ?, decided_at = ? WHERE id = ?', state, appliedRevision ?? null, this.stamp(), proposalId);
    this.pending.get(noteId)?.delete(proposalId);
    this.emit({ type: 'note.proposal_changed', noteId, proposalId, state });
  }

  /** The change of a proposal. `undefined` for a row that cannot be read: it is in no list, and nobody can accept it. */
  private changeOf(proposal: ProposalRow): NoteChange | undefined {
    const change = proposalChange(proposal);
    if (change === undefined) this.damagedProposals.name(proposal.id);
    return change;
  }

  private proposalOf(row: ProposalRow): NoteProposal | undefined {
    const change = this.changeOf(row);
    return change && { ...proposalView(row, change), ...(this.strict([row]) ? { preferences: true as const } : {}) };
  }

  private pendingOfOneNote(proposalIds: readonly string[]): ProposalRow[] {
    const proposals = proposalIds.map((id) => {
      const proposal = this.get1<ProposalRow>('SELECT * FROM note_proposals WHERE id = ?', id);
      if (!proposal || this.changeOf(proposal) === undefined) throw new NoteError('not_found', `no readable proposal ${id}`);
      return proposal;
    });
    if (proposals.length === 0) throw new NoteError('invalid_input', 'name at least one proposal');
    if (new Set(proposalIds).size !== proposalIds.length) throw new NoteError('invalid_input', 'a proposal is named twice');
    if (proposals.some((proposal) => proposal.note_id !== proposals[0]?.note_id)) throw new NoteError('invalid_input', 'the proposals belong to different notes');
    const decided = proposals.find((proposal) => proposal.state !== 'pending');
    if (decided) throw new NoteError('invalid_input', `proposal ${decided.id} is ${decided.state} already`);
    return proposals;
  }

  // Files

  private setFileFields(id: string, path: string, stamp: NoteFileStamp, state: FileState, updatedAt = this.stamp()): void {
    this.run(
      'UPDATE notes SET file_path = ?, file_sha256 = ?, file_size = ?, file_mtime_ms = ?, file_dev = ?, file_ino = ?, file_state = ?, file_refusal = NULL, updated_at = ? WHERE id = ?',
      path, stamp.sha256, stamp.size, stamp.mtimeMs, stamp.dev ?? null, stamp.ino ?? null, state, updatedAt, id,
    );
  }

  /** Sets the state of a file note's file; `refusal` says why a refused file is refused. The text the note shows is kept as a revision when the file turns missing or refused. */
  private setFileState(row: NoteRow, state: FileState, refusal?: FileRefusal): void {
    if (row.storage !== 'file') return;
    const why = state === 'refused' ? (refusal ?? null) : null;
    if (row.file_state === state && row.file_refusal === why) return;
    if ((state === 'missing' || state === 'refused') && row.file_state !== state) this.ensureRevision(row);
    this.run('UPDATE notes SET file_state = ?, file_refusal = ? WHERE id = ?', state, why, row.id);
    this.emit({ type: 'note.file_state', noteId: row.id, state });
  }

  /** Reads the file; a text that differs becomes a revision by the disk. A `quiet` read (the watcher's) sets the state and does not throw. */
  private async takeDisk(row: NoteRow, quiet: boolean): Promise<void> {
    const read = await this.files.read(row.file_path as string, { trusted: trustedOf(row) });
    const refusal: FileRefusal | undefined = !read.ok ? read.refusal : read.realPath !== row.file_path ? 'link' : undefined;
    const state: FileState | undefined = !read.ok ? read.reason : read.realPath !== row.file_path ? 'refused' : undefined;
    if (state !== undefined) {
      this.setFileState(row, state, refusal);
      if (!quiet) throw new NoteError('failed', state === 'refused' ? `the file of the note cannot be used: ${describeFileRefusal(refusal)}` : `the file of the note is ${state}`);
      return;
    }
    if (!read.ok) return;
    const stored = this.get1<ProposalRow & { write_sha256: string }>("SELECT * FROM note_proposals WHERE note_id = ? AND state = 'pending' AND write_sha256 IS NOT NULL", row.id);
    const marked = stored && this.changeOf(stored) !== undefined ? stored : undefined;
    // A byte order mark belongs to the file and not to the text, so the texts are compared and not the files.
    if (marked && marked.write_sha256 === sha256(read.text)) {
      this.commitProposal(row, read.text, marked, read.stamp);
      return;
    }
    if (marked) this.run('UPDATE note_proposals SET write_sha256 = NULL WHERE id = ?', marked.id);
    this.takeText(this.require(row.id), read.text, read.stamp);
    if (row.file_state !== 'ok') this.emit({ type: 'note.file_state', noteId: row.id, state: 'ok' });
  }

  private takeText(row: NoteRow, text: string, stamp: NoteFileStamp, path = row.file_path as string): void {
    if (text === this.textOf(row)) {
      this.setFileFields(row.id, path, stamp, 'ok', path === row.file_path ? row.updated_at : this.stamp());
      return;
    }
    const oldText = this.textOf(row);
    const changed = this.setText(row, text, this.factsOf(row.format, text), stamp, () => {
      this.run("INSERT OR IGNORE INTO note_revisions (note_id, revision, body, author, session_id, created_at) VALUES (?, ?, ?, 'user', NULL, ?)", row.id, row.revision, oldText, row.updated_at);
      this.setFileFields(row.id, path, stamp, 'ok');
      this.run("INSERT OR REPLACE INTO note_revisions (note_id, revision, body, author, session_id, created_at) VALUES (?, ?, ?, 'disk', NULL, ?)", row.id, row.revision + 1, text, this.stamp());
    });
    this.emit({ type: 'note.changed', noteId: row.id, revision: changed.revision, by: 'disk' });
  }

  // The tree

  private followRename(nodeId: NodeId, title: string): void {
    const row = this.get1<NoteRow>(`SELECT ${ROW} FROM notes WHERE node_id = ?`, nodeId);
    const next = cutAtCharacter(title, NOTE_TITLE_MAX);
    if (!row || row.title === next) return;
    this.transaction(() => {
      this.run('UPDATE notes SET title = ? WHERE id = ?', next, row.id);
      this.run('UPDATE notes_fts SET title = ? WHERE rowid = ?', next, row.rowid);
    });
    this.emit({ type: 'note.meta_changed', noteId: row.id });
  }

  private followRemoval(removed: readonly { id: NodeId; kind: string; surfaceType?: string; surfaceId?: string }[]): void {
    for (const node of removed) {
      if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_NOTE || node.surfaceId === undefined) continue;
      const noteId = node.surfaceId;
      for (const proposalId of [...(this.pending.get(noteId) ?? [])]) this.emit({ type: 'note.proposal_changed', noteId, proposalId, state: 'withdrawn' });
      this.pending.delete(noteId);
      this.chars.delete(noteId);
      this.headings.delete(noteId);
      this.locks.delete(noteId);
      for (const key of [...this.readAccess]) if (key.endsWith(`\u0000${noteId}`)) this.readAccess.delete(key);
      this.emit({ type: 'note.removed', noteId, nodeId: node.id });
    }
  }

  private emit(event: NoteEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

const accessKey = (sessionId: string, noteId: string): string => `${sessionId}\u0000${noteId}`;

/**
 * The rank of a hit for an agent: the number of matches in the title and the text, negated, as `InMemoryNoteService` ranks.
 * `bm25` weighs a word by the number of notes in the whole index that have it, so its value and its order tell an agent about
 * the notes of other folders and the notes that are off.
 */
const MATCH_RANK = "-(length(highlight(notes_fts, 0, '*', '')) - length(notes_fts.title) + length(highlight(notes_fts, 1, '*', '')) - length(notes_fts.body))";

/** The subtrees of the ids in the first parameter (a JSON array), as the set `sub`. */
const SUBTREE = `WITH RECURSIVE sub(id) AS (
  SELECT value FROM json_each(?)
  UNION
  SELECT t.id FROM tree_nodes t JOIN sub ON t.parent_id = sub.id
)`;

const ancestorSchema = z.array(z.string());
const changesSchema = z.array(z.object({ oldText: z.string().min(1), newText: z.string() })).min(1);

function proposalChange(proposal: ProposalRow): NoteChange | undefined {
  const changes = proposal.kind === 'edit' && proposal.changes !== null ? storedJson(changesSchema, proposal.changes) : undefined;
  if (Number.isSafeInteger(proposal.base_revision) && proposal.base_revision > 0 && ['pending', 'accepted', 'rejected', 'withdrawn', 'stale'].includes(proposal.state)) {
    if (proposal.kind === 'append' && typeof proposal.text === 'string') return { kind: 'append', text: proposal.text };
    if (proposal.kind === 'edit' && changes !== undefined) return { kind: 'edit', baseRevision: proposal.base_revision, changes };
  }
  return undefined;
}

function proposalView(proposal: ProposalRow, change: NoteChange): NoteProposal {
  return {
    id: proposal.id,
    noteId: proposal.note_id,
    change,
    baseRevision: proposal.base_revision,
    sessionId: proposal.session_id,
    state: proposal.state,
    ...(proposal.applied_revision === null ? {} : { appliedRevision: proposal.applied_revision }),
    ...(proposal.item_id === null ? {} : { requestId: proposal.item_id }),
    createdAt: proposal.created_at,
    ...(proposal.decided_at === null ? {} : { decidedAt: proposal.decided_at }),
  };
}
