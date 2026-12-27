import { preferencesPolicySlot } from './preferencesPolicy';
import { proposalDigest, sameProposalIds } from './preferencesPreview';
import type { PreferencesNotePolicy } from './types';
import { cutAtCharacter } from '../inbox/text';
import type { SealedTree } from '../tree/types';
import { newNoteTitle } from './noteTitle';
import type { TitleSource } from '../tree/types';
import { folderOf } from '../commands/presentCaller';
import { randomUUID } from 'node:crypto';
import type { Unsubscribe } from '../events/EventBus';
import { TreeError, type NodeId, type TreeService } from '../tree/types';
import { SURFACE_NOTE } from '../surfaces/types';
import { InMemoryNoteFiles } from './InMemoryNoteFiles';
import { appendText, applyChanges, applyNoteChange, describeEditFailure } from './edits';
import { scanMarkdown, titleFromFacts, type ExtractMarkdownFacts } from './markdown';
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
  type NoteText,
  type ProposalState,
  type RebaseResult,
  type RecoveryCopy,
  type RestoredNote,
  type RevisionInfo,
  type SaveResult,
  type SuggestFile,
} from './types';

export interface InMemoryNoteServiceOptions {
  readonly tree: TreeService;
  readonly settings: () => NotesSettings;
  readonly files?: NoteFiles;
  readonly extract?: ExtractMarkdownFacts;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

interface Revision {
  readonly revision: number;
  readonly text: string;
  readonly author: NoteAuthor | { readonly kind: 'disk' };
  readonly proposalId?: string;
  readonly createdAt: string;
}

interface Proposal {
  readonly id: string;
  readonly noteId: string;
  readonly change: NoteChange;
  readonly baseRevision: number;
  readonly sessionId: string;
  readonly createdAt: string;
  state: ProposalState;
  appliedRevision?: number;
  requestId?: string;
  decidedAt?: string;
}

interface Row {
  readonly id: string;
  readonly nodeId: NodeId;
  title: string;
  format: NoteFormat;
  /** The text; for a file note the text last read from or written to the file. */
  text: string;
  file?: { path: string; stamp: NoteFileStamp; state: FileState };
  revision: number;
  observe: NoteObserve;
  agentWrites: AgentWrites;
  suggestFile: SuggestFile;
  readonly createdBy: NoteAuthor;
  readonly createdAt: string;
  updatedAt: string;
  readonly revisions: Map<number, Revision>;
  /** When the last revision of the user's typing was kept. */
  typingRevisionAt: number | undefined;
}

interface Copy extends RecoveryCopy {
  readonly text: string;
  readonly observe: NoteObserve;
  readonly agentWrites: AgentWrites;
  /** The ancestor folders of the note at the removal, nearest first. */
  readonly ancestors: readonly NodeId[];
}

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
 * The notes service in memory. It keeps the rules that `SqliteNoteService` of w-notes keeps over the tables of
 * `notesMigrations`; `noteServiceContract` holds both to them.
 */
export class InMemoryNoteService implements NoteService {
  private readonly policySlot;
  readonly preferencesPolicy: PreferencesNotePolicy;
  setPreferencesPolicy(policy: PreferencesNotePolicy): () => void { return this.policySlot.set(policy); }
  private readonly tree: TreeService;
  private readonly files: NoteFiles;
  private readonly extract: ExtractMarkdownFacts;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly rows = new Map<string, Row>();
  private readonly proposalList: Proposal[] = [];
  private readonly copies = new Map<string, Copy>();
  private readonly readAccess = new Set<string>();
  private readonly creates = new Map<string, number[]>();
  private readonly changes = new Map<string, number[]>();
  private readonly listeners = new Set<(event: NoteEvent) => void>();
  private readonly off: Unsubscribe;

  constructor(private readonly options: InMemoryNoteServiceOptions) {
    this.tree = options.tree;
    this.policySlot = preferencesPolicySlot(this.tree, this);
    this.preferencesPolicy = this.policySlot.facade;
    this.files = options.files ?? new InMemoryNoteFiles();
    this.extract = options.extract ?? scanMarkdown;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? randomUUID;
    this.off = this.tree.subscribe((event) => {
      if (event.type === 'tree.node_renamed') this.followRename(event.node.id, event.node.title);
      else if (event.type === 'tree.subtree_removed') this.followRemoval(event.removed.map((node) => node.id));
    });
  }

  dispose(): void {
    this.off();
    this.listeners.clear();
  }

  subscribe(listener: (event: NoteEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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
    return this.view(this.insert(fields, caller.kind === 'agent' ? { kind: 'agent', sessionId: caller.sessionId } : { kind: 'user' }, sealed));
  }

  get(id: string): Note | undefined {
    const row = this.rows.get(id);
    return row === undefined ? undefined : this.view(row);
  }

  read(id: string, range: { offset?: number; maxChars?: number }, caller: NoteCaller, options: { viaRequest?: boolean } = {}): NoteText {
    const row = this.require(id);
    if (caller.kind === 'agent') {
      this.requireInFolder(row.nodeId, caller, `note ${row.id}`);
      if (row.observe === 'off' && options.viaRequest !== true) throw new NoteError('access_needed', 'the note is not open to agents; the user can allow a read');
      if (options.viaRequest === true) this.readAccess.add(this.accessKey(caller.sessionId, id));
      this.requireReadableFile(row);
      this.ensureRevision(row);
    } else this.requireReadableFile(row);
    const cap = caller.kind === 'agent' ? NOTE_READ_MAX_CHARS : NOTE_BODY_MAX;
    const offset = Math.max(0, range.offset ?? 0);
    const length = Math.min(range.maxChars ?? NOTE_READ_DEFAULT_CHARS, cap);
    const text = row.text.slice(offset, offset + length);
    return { note: this.view(row), text, offset, totalChars: row.text.length, truncated: offset + text.length < row.text.length };
  }

  // The user's writes

  async save(id: string, text: string, expectedRevision: number): Promise<SaveResult> {
    return this.locked(id, () => this.saveInQueue(id, text, expectedRevision));
  }
  private async saveInQueue(id: string, text: string, expectedRevision: number): Promise<SaveResult> {
    const row = this.require(id);
    if (text.length > NOTE_BODY_MAX) throw new NoteError('invalid_input', `a note has at most ${String(NOTE_BODY_MAX)} characters`);
    if (row.revision !== expectedRevision) return { status: 'conflict', current: this.view(row) };
    if (text === row.text) return { status: 'saved', note: this.view(row) };
    if (row.file) {
      const written = await this.files.write(row.file.path, text, { overwrite: true, expected: row.file.stamp });
      if (!written.ok) {
        if (written.reason === 'conflict') {
          this.setFileState(row, 'changed');
          return { status: 'conflict', current: this.view(row) };
        }
        this.setFileState(row, written.reason === 'missing' ? 'missing' : 'refused');
        throw new NoteError('failed', `the file of the note cannot be saved: ${written.reason}`);
      }
      row.file = { path: row.file.path, stamp: written.stamp, state: 'ok' };
    }
    this.setText(row, text);
    this.keepTypingRevision(row);
    this.emit({ type: 'note.changed', noteId: row.id, revision: row.revision, by: 'user' });
    return { status: 'saved', note: this.view(row) };
  }

  // Agent changes

  async change(id: string, change: NoteChange, caller: AgentCaller, how: 'apply' | 'propose' | (() => 'apply' | 'propose'), options: { readGranted?: boolean | (() => boolean) } = {}): Promise<ChangeResult> {
    return this.locked(id, async () => {
      const row = this.require(id);
      const assistant = this.preferencesPolicy.isAssistantSession(caller.sessionId);
      if (assistant || this.preferencesPolicy.isProtected(id)) this.preferencesPolicy.requireProposal(id, caller);
      this.requireInFolder(row.nodeId, { ...caller, folderId: folderOf(this.tree, caller.sessionId) ?? '' }, `note ${row.id}`);
      if (row.agentWrites === 'none') throw new NoteError('refused', NOTE_AGENT_WRITES_OFF_TEXT);
      this.requireReadableFile(row);
      if (!assistant && change.kind === 'edit' && row.observe === 'off' && (typeof options.readGranted === 'function' ? options.readGranted() : options.readGranted) !== true && !this.readAccess.has(this.accessKey(caller.sessionId, id))) throw new NoteError('refused', NOTE_EDIT_NEEDS_READ_TEXT);
      const requested = typeof how === 'function' ? how() : how;
      const decision = assistant ? 'propose' : requested;
      this.checkLimits(row, caller, decision);
      const baseRevision = this.validate(row, change);
      if (decision === 'propose') {
        this.recordRate(this.changes, caller.sessionId);
        const proposal = this.addProposal(row, change, baseRevision, caller.sessionId);
        this.emit({ type: 'note.proposal_changed', noteId: row.id, proposalId: proposal.id, state: 'pending' });
        this.emit({ type: 'note.meta_changed', noteId: row.id });
        return { status: 'proposed', proposalId: proposal.id };
      }
      const applied = applyNoteChange(row.text, change, row.revision);
      if (!applied.ok) throw new NoteError('refused', `the note changed since revision ${String(baseRevision)} and the edit no longer applies (${describeEditFailure(applied)}); the current revision is ${String(row.revision)}; read the note again`);
      this.recordRate(this.changes, caller.sessionId);
      const proposal = this.addProposal(row, change, baseRevision, caller.sessionId);
      await this.applyProposal(row, proposal, applied);
      return { status: 'applied', revision: row.revision, proposalId: proposal.id, rebased: applied.rebased };
    });
  }

  preview(proposalIds: readonly string[]): NotePreview {
    const proposals = this.pendingOfOneNote(proposalIds);
    if (this.strict(proposals)) this.preferencesPolicy.requireAcceptance(proposals[0]!.noteId, proposals.map(p => p.sessionId));
    const simulated = this.simulate(proposals);
    if (!this.strict(proposals)) return simulated;
    this.requireCompletePreferencesPreview(simulated);
    return { ...simulated, preferences: true, digest: proposalDigest(proposalIds) };
  }

  private simulate(proposals: readonly Proposal[]): NotePreview {
    const row = this.require(proposals[0]?.noteId ?? '');
    let text = row.text;
    let revision = row.revision;
    const results = proposals.map((proposal) => {
      const result = applyNoteChange(text, proposal.change, revision);
      if (result.ok) {
        text = result.text;
        revision += 1;
      }
      return { proposalId: proposal.id, result };
    });
    return { revision: row.revision, before: row.text, after: text, proposals: results };
  }

  private strict(proposals: readonly Proposal[]): boolean {
    return proposals.some(p => this.preferencesPolicy.isProtected(p.noteId) || this.preferencesPolicy.isAssistantSession(p.sessionId));
  }

  private proposalView(proposal: Proposal): NoteProposal {
    return { ...proposalView(proposal), ...(this.strict([proposal]) ? { preferences: true as const } : {}) };
  }

  private requireCompletePreferencesPreview(value: NotePreview): void {
    if (value.proposals.some(p => !p.result.ok) || value.after.length > NOTE_BODY_MAX) throw new NoteError('refused', 'The complete preferences change cannot be applied; refresh the preview');
  }

  private async acceptPreferences(proposals: readonly Proposal[], expectedRevision: number, expected?: { readonly digest?: string | undefined; readonly requestId?: string }): Promise<Note> {
    const id = proposals[0]!.noteId;
    const ids = proposals.map(p => p.id);
    const row = this.require(id);
    this.preferencesPolicy.requireAcceptance(id, proposals.map(p => p.sessionId));
    this.requireReadableFile(row);
    const leafBefore = this.tree.get(row.nodeId);
    const titleBefore = row.title;
    const check = (): void => {
      if (this.require(id).revision !== expectedRevision || expected?.digest !== proposalDigest(ids)) throw new NoteError('conflict', 'The preferences preview changed; refresh it');
      this.pendingOfOneNote(ids);
      const leaf = this.tree.get(row.nodeId);
      if (leaf?.parentId !== leafBefore?.parentId || leaf?.kind !== 'leaf' || leafBefore?.kind !== 'leaf' || leaf.surfaceId !== leafBefore.surfaceId) throw new NoteError('conflict', 'The preferences location changed');
      if (expected?.requestId !== undefined) {
        const pending = this.proposals(id).filter(p => p.requestId === expected.requestId && p.state === 'pending').map(p => p.id);
        if (!sameProposalIds(ids, pending)) throw new NoteError('conflict', 'The proposal list changed; refresh the complete preview');
      }
    };
    check();
    const preview = this.simulate(proposals);
    this.requireCompletePreferencesPreview(preview);
    let file = row.file;
    if (file) {
      const written = await this.files.write(file.path, preview.after, { overwrite: true, expected: file.stamp });
      if (!written.ok) {
        this.setFileState(row, written.reason === 'conflict' ? 'changed' : written.reason === 'missing' ? 'missing' : 'refused');
        throw new NoteError('conflict', 'The preferences file changed or cannot be written');
      }
      file = { path: file.path, stamp: written.stamp, state: 'ok' };
      this.preferencesPolicy.requireIdentity?.(id);
      check();
    }
    this.ensureRevision(row);
    if (file) row.file = file;
    this.setText(row, preview.after, row.title !== titleBefore);
    const first = proposals[0]!;
    const at = this.now().toISOString();
    row.revisions.set(row.revision, { revision: row.revision, text: row.text, author: { kind: 'agent', sessionId: first.sessionId }, proposalId: first.id, createdAt: at });
    for (const proposal of proposals) { proposal.appliedRevision = row.revision; proposal.state = 'accepted'; proposal.decidedAt = at; }
    for (const proposal of proposals) this.emit({ type: 'note.proposal_changed', noteId: id, proposalId: proposal.id, state: 'accepted' });
    this.emit({ type: 'note.changed', noteId: id, revision: row.revision, by: 'agent', acceptedBy: 'user' });
    this.emit({ type: 'note.meta_changed', noteId: id });
    return this.view(row);
  }

  proposals(noteId: string): NoteProposal[] {
    this.require(noteId);
    return this.proposalList.filter((proposal) => proposal.noteId === noteId).map(p => this.proposalView(p));
  }

  proposal(proposalId: string): NoteProposal | undefined {
    const proposal = this.proposalList.find((entry) => entry.id === proposalId);
    return proposal && this.proposalView(proposal);
  }

  attachRequest(proposalIds: readonly string[], requestId: string): void {
    for (const proposal of this.pendingOfOneNote(proposalIds)) proposal.requestId = requestId;
  }

  async decide(proposalIds: readonly string[], decision: 'accept' | 'reject', expectedRevision: number, expected?: { readonly digest?: string | undefined; readonly requestId?: string }): Promise<Note> {
    const noteId = this.pendingOfOneNote(proposalIds)[0]?.noteId ?? '';
    return this.locked(noteId, async () => {
      const proposals = this.pendingOfOneNote(proposalIds);
      const row = this.require(proposals[0]?.noteId ?? '');
      if (decision === 'accept' && this.strict(proposals)) return this.acceptPreferences(proposals, expectedRevision, expected);
      if (decision === 'accept' && row.revision !== expectedRevision) throw new NoteError('conflict', `the note is at revision ${String(row.revision)}, not ${String(expectedRevision)}; look at the diff again`);
      for (const proposal of proposals) {
        if (decision === 'reject') {
          this.finish(proposal, 'rejected');
          continue;
        }
        const applied = applyNoteChange(row.text, proposal.change, row.revision);
        if (applied.ok) await this.applyProposal(row, proposal, applied, 'user');
        else this.finish(proposal, 'stale');
      }
      this.emit({ type: 'note.meta_changed', noteId: row.id });
      return this.view(row);
    });
  }

  async rejectRequest(noteId: string, requestId: string): Promise<void> {
    return this.locked(noteId, async () => {
      for (const proposal of this.proposalList) {
        if (proposal.noteId === noteId && proposal.requestId === requestId && proposal.state === 'pending') this.finish(proposal, 'rejected');
      }
    });
  }

  private readonly locks = new Map<string, Promise<unknown>>();

  private locked<T>(noteId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.locks.get(noteId) ?? Promise.resolve()).then(work, work);
    const tail = next.catch(() => undefined);
    this.locks.set(noteId, tail);
    void tail.then(() => {
      if (this.locks.get(noteId) === tail) this.locks.delete(noteId);
    });
    return next;
  }

  // Removal and recovery

  notesUnder(nodeIds: readonly NodeId[]): Note[] {
    return this.tree
      .list()
      .map((node) => (node.kind === 'leaf' && node.surfaceType === SURFACE_NOTE ? this.rowOfNode(node.id) : undefined))
      .filter((row): row is Row => row !== undefined && nodeIds.some((id) => this.tree.isWithin(row.nodeId, id)))
      .map((row) => this.view(row));
  }

  removeLeaves(nodeIds: readonly NodeId[], caller: AgentCaller, context: { requestId?: string } = {}): readonly NodeId[] {
    for (const id of nodeIds) {
      if (!this.tree.get(id)) throw new NoteError('not_found', `no node ${id}`);
      if (id === caller.folderId || !this.tree.isWithin(id, caller.folderId)) throw new NoteError('out_of_scope', `node ${id} is not in your folder`);
    }
    const now = this.now();
    const expires = new Date(now.getTime() + this.options.settings().recoveryDays * 86_400_000);
    for (const note of this.notesUnder(nodeIds)) {
      const row = this.rows.get(note.id) as Row;
      if (row.file) continue;
      const ancestors = this.ancestorsOf(row.nodeId);
      const copy: Copy = {
        id: this.newId(),
        noteId: row.id,
        folderId: ancestors[0] ?? '',
        ancestors,
        title: row.title,
        format: row.format,
        chars: row.text.length,
        createdBy: row.createdBy.kind,
        changedAt: row.updatedAt,
        removedBySessionId: caller.sessionId,
        ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
        removedAt: now.toISOString(),
        expiresAt: expires.toISOString(),
        text: row.text,
        observe: row.observe,
        agentWrites: row.agentWrites,
      };
      this.copies.set(copy.id, copy);
    }
    const removed: NodeId[] = [];
    for (const id of nodeIds) if (this.tree.get(id)) removed.push(...this.tree.remove(id).map((node) => node.id));
    return removed;
  }

  recoverable(filter: { requestId?: string } = {}): RecoveryCopy[] {
    const now = this.now().toISOString();
    return [...this.copies.values()]
      .filter((copy) => copy.expiresAt > now && (filter.requestId === undefined || copy.requestId === filter.requestId))
      .sort((a, b) => b.removedAt.localeCompare(a.removedAt) || a.id.localeCompare(b.id))
      .map(({ text: _text, ancestors: _ancestors, observe: _observe, agentWrites: _agentWrites, ...copy }) => copy);
  }

  restore(recoveryId: string): RestoredNote {
    const copy = this.copies.get(recoveryId);
    if (!copy || copy.expiresAt <= this.now().toISOString()) throw new NoteError('not_found', `no recoverable note ${recoveryId}`);
    const found = copy.ancestors.findIndex((id) => this.tree.get(id)?.kind === 'folder');
    const folderId = found === -1 ? null : (copy.ancestors[found] as NodeId);
    const row = this.insert({ parentId: folderId, title: copy.title, titleSource: 'unknown', format: copy.format, body: copy.text, observe: copy.observe, agentWrites: copy.agentWrites }, { kind: 'user' });
    this.copies.delete(recoveryId);
    return { note: this.view(row), folderId, placement: found === 0 || copy.ancestors.length === 0 ? 'stored' : found === -1 ? 'top' : 'ancestor' };
  }

  private ancestorsOf(nodeId: NodeId): NodeId[] {
    const chain: NodeId[] = [];
    for (let parent = this.tree.get(nodeId)?.parentId ?? null; parent !== null; parent = this.tree.get(parent)?.parentId ?? null) chain.push(parent);
    return chain;
  }

  prune(): { copies: number; revisions: number } {
    const now = this.now();
    let copies = 0;
    for (const [id, copy] of this.copies) {
      if (copy.expiresAt <= now.toISOString()) {
        this.copies.delete(id);
        copies += 1;
      }
    }
    const cutoff = new Date(now.getTime() - this.options.settings().revisionDays * 86_400_000).toISOString();
    let revisions = 0;
    for (const row of this.rows.values()) {
      const latest = Math.max(...row.revisions.keys());
      for (const [revision, kept] of row.revisions) {
        if (kept.createdAt < cutoff && revision !== latest) {
          row.revisions.delete(revision);
          revisions += 1;
        }
      }
    }
    return { copies, revisions };
  }

  // Files

  async saveToFile(id: string, path: string, overwrite: boolean): Promise<Note> {
    const row = this.require(id);
    if (row.file) throw new NoteError('invalid_input', 'the note is a file note already');
    const written = await this.files.write(path, row.text, { overwrite });
    if (!written.ok) throw new NoteError(written.reason === 'exists' ? 'conflict' : 'refused', written.reason === 'exists' ? 'the file exists' : `the file cannot be used: ${written.reason}`);
    this.ensureRevision(row);
    row.file = { path: written.realPath, stamp: written.stamp, state: 'ok' };
    this.touch(row);
    this.emit({ type: 'note.meta_changed', noteId: row.id });
    return this.view(row);
  }

  async relocate(id: string, path: string): Promise<Note> {
    const row = this.require(id);
    if (!row.file) throw new NoteError('invalid_input', 'the note is inline');
    const read = await this.files.read(path);
    if (!read.ok) throw new NoteError(read.reason === 'refused' ? 'refused' : 'failed', read.reason === 'refused' ? 'the file cannot be used: it is in a place that file notes may not use' : 'the file is missing');
    const before = row.file.state;
    row.file = { path: read.realPath, stamp: read.stamp, state: 'ok' };
    this.touch(row);
    this.emit({ type: 'note.meta_changed', noteId: row.id });
    if (before !== 'ok') this.emit({ type: 'note.file_state', noteId: row.id, state: 'ok' });
    this.takeText(row, read.text);
    return this.view(row);
  }

  makeInline(id: string): Promise<Note> {
    const row = this.require(id);
    if (!row.file) return Promise.reject(new NoteError('invalid_input', 'the note is inline already'));
    this.ensureRevision(row);
    delete row.file;
    this.touch(row);
    this.emit({ type: 'note.meta_changed', noteId: row.id });
    return Promise.resolve(this.view(row));
  }

  async reloadFromDisk(id: string): Promise<Note> {
    const row = this.require(id);
    if (!row.file) throw new NoteError('invalid_input', 'the note is inline');
    await this.takeDisk(row, row.file);
    return this.view(row);
  }

  async checkFile(id: string): Promise<Note> {
    const row = this.require(id);
    if (!row.file) throw new NoteError('invalid_input', 'the note is inline');
    await this.takeDisk(row, row.file, true);
    return this.view(row);
  }

  // Settings of the user

  setObserve(id: string, mode: NoteObserve): Note {
    const changed = this.require(id).observe !== mode;
    const note = this.setMeta(id, (row) => (row.observe = mode));
    if (changed) this.emit({ type: 'note.observe_changed', noteId: id, mode });
    return note;
  }

  setAgentWrites(id: string, mode: AgentWrites): Note {
    return this.setMeta(id, (row) => (row.agentWrites = mode));
  }

  setFormat(id: string, format: NoteFormat): Note {
    return this.setMeta(id, (row) => (row.format = format));
  }

  dismissSuggestion(id: string): Note {
    return this.setMeta(id, (row) => (row.suggestFile = 'dismissed'));
  }

  // Queries

  list(scope: { folderId: NodeId | null }, caller: NoteCaller): Note[] {
    const within = this.scopeFolder(scope.folderId, caller);
    return [...this.rows.values()]
      .filter((row) => within === null || this.tree.isWithin(row.nodeId, within))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .map((row) => this.view(row));
  }

  search(query: string, scope: { folderId: NodeId | null; limit?: number }, caller: NoteCaller): NoteHit[] {
    const within = this.scopeFolder(scope.folderId, caller);
    const words = queryWords(query);
    if (words.length === 0) return [];
    const hits: NoteHit[] = [];
    for (const row of this.rows.values()) {
      if (within !== null && !this.tree.isWithin(row.nodeId, within)) continue;
      if (caller.kind === 'agent' && row.observe === 'off') continue;
      const matched = matchNote(row.title, row.text, words);
      if (matched) hits.push({ noteId: row.id, nodeId: row.nodeId, title: row.title, snippet: matched.snippet, rank: -matched.count });
    }
    hits.sort((a, b) => a.rank - b.rank || a.title.localeCompare(b.title) || a.noteId.localeCompare(b.noteId));
    return hits.slice(0, Math.min(Math.max(scope.limit ?? 20, 1), 50));
  }

  links(noteId: string): NoteLink[] {
    const row = this.require(noteId);
    return row.format === 'markdown' ? [...this.extract(row.text).links] : [];
  }

  backlinks(target: { kind: NoteLinkKind; target: string }, caller: NoteCaller): Note[] {
    return [...this.rows.values()]
      .filter((row) => caller.kind === 'ui' || (this.tree.isWithin(row.nodeId, caller.folderId) && row.observe !== 'off'))
      .filter((row) => this.links(row.id).some((link) => link.targetKind === target.kind && link.target === target.target))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .map((row) => this.view(row));
  }

  revisions(noteId: string): RevisionInfo[] {
    return [...this.require(noteId).revisions.values()].sort((a, b) => b.revision - a.revision).map(({ revision, author, createdAt }) => ({ revision, author, createdAt }));
  }

  revisionText(noteId: string, revision: number): string {
    const kept = this.require(noteId).revisions.get(revision);
    if (!kept) throw new NoteError('not_found', `revision ${String(revision)} of the note is not kept`);
    return kept.text;
  }

  endSession(sessionId: string): void {
    for (const key of [...this.readAccess]) if (key.startsWith(`${sessionId}\u0000`)) this.readAccess.delete(key);
    this.creates.delete(sessionId);
    this.changes.delete(sessionId);
  }

  // Helpers

  private insert(input: InsertInput, author: NoteAuthor, sealed?: SealedTree): Row {
    const body = input.body ?? '';
    if (body.length > NOTE_BODY_MAX) throw new NoteError('invalid_input', `a note has at most ${String(NOTE_BODY_MAX)} characters`);
    const format = input.format ?? 'markdown';
    const heading = format === 'markdown' ? titleFromFacts(this.extract(body)) : undefined;
    const { title, titleSource } = newNoteTitle(input, heading, author);
    const id = this.newId();
    let nodeId: NodeId;
    try {
      nodeId = (sealed ?? this.tree).createLeaf({ title, titleSource, parentId: input.parentId, surfaceType: SURFACE_NOTE, surfaceId: id, ...(input.index === undefined ? {} : { index: input.index }) }).id;
    } catch (error) {
      if (error instanceof TreeError) throw new NoteError(error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
      throw error;
    }
    const at = this.now().toISOString();
    const settings = this.options.settings();
    const row: Row = {
      id,
      nodeId,
      title,
      format,
      text: body,
      revision: 1,
      observe: input.observe ?? settings.defaultObserve,
      agentWrites: input.agentWrites ?? settings.defaultAgentWrites,
      suggestFile: 'pending',
      createdBy: author,
      createdAt: at,
      updatedAt: at,
      revisions: new Map([[1, { revision: 1, text: body, author, createdAt: at }]]),
      typingRevisionAt: author.kind === 'user' ? this.now().getTime() : undefined,
    };
    this.rows.set(id, row);
    this.suggestIfLong(row);
    return row;
  }

  private view(row: Row): Note {
    return {
      id: row.id,
      nodeId: row.nodeId,
      title: row.title,
      format: row.format,
      storage: row.file ? 'file' : 'inline',
      revision: row.revision,
      chars: row.text.length,
      observe: row.observe,
      agentWrites: row.agentWrites,
      suggestFile: row.suggestFile,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.file ? { file: { path: row.file.path, sha256: row.file.stamp.sha256, size: row.file.stamp.size, mtimeMs: row.file.stamp.mtimeMs, state: row.file.state } } : {}),
      pendingProposals: this.proposalList.filter((proposal) => proposal.noteId === row.id && proposal.state === 'pending').length,
    };
  }

  private require(id: string): Row {
    const row = this.rows.get(id);
    if (!row) throw new NoteError('not_found', `no note ${id}`);
    return row;
  }

  private rowOfNode(nodeId: NodeId): Row | undefined {
    return [...this.rows.values()].find((row) => row.nodeId === nodeId);
  }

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

  private requireReadableFile(row: Row): void {
    if (row.file && (row.file.state === 'missing' || row.file.state === 'refused')) throw new NoteError('failed', `the file of the note is ${row.file.state}`);
  }

  private accessKey = (sessionId: string, noteId: string): string => `${sessionId}\u0000${noteId}`;

  private window(map: Map<string, number[]>, sessionId: string): number[] {
    const since = this.now().getTime() - NOTE_RATE_WINDOW_MS;
    const recent = (map.get(sessionId) ?? []).filter((at) => at > since);
    map.set(sessionId, recent);
    return recent;
  }

  private checkRate(map: Map<string, number[]>, sessionId: string, limit: number, what: string): void {
    const recent = this.window(map, sessionId);
    if (recent.length >= limit) throw new NoteError('limit_reached', `at most ${String(limit)} ${what} in ten minutes; wait and try again`);
    recent.push(this.now().getTime());
  }

  private recordRate(map: Map<string, number[]>, sessionId: string): void {
    this.window(map, sessionId).push(this.now().getTime());
  }

  private checkLimits(row: Row, caller: AgentCaller, how: 'apply' | 'propose'): void {
    if (this.window(this.changes, caller.sessionId).length >= NOTE_CHANGES_PER_WINDOW) throw new NoteError('limit_reached', `at most ${String(NOTE_CHANGES_PER_WINDOW)} appends and edits in ten minutes; wait and try again`);
    const pending = this.proposalList.filter((proposal) => proposal.noteId === row.id && proposal.sessionId === caller.sessionId && proposal.state === 'pending').length;
    if (how === 'propose' && pending >= NOTE_PENDING_PER_SESSION) throw new NoteError('limit_reached', `this note has ${String(NOTE_PENDING_PER_SESSION)} changes of yours waiting for the user`);
  }

  /** Checks the shape of a change and an edit against its base revision; returns the base revision. */
  private validate(row: Row, change: NoteChange): number {
    if (change.kind === 'append') {
      if (change.text.length < 1 || change.text.length > NOTE_AGENT_TEXT_MAX) throw new NoteError('invalid_input', `appended text has 1 to ${String(NOTE_AGENT_TEXT_MAX)} characters`);
      return row.revision;
    }
    if (change.changes.length < 1 || change.changes.length > 20) throw new NoteError('invalid_input', 'an edit has 1 to 20 changes');
    if (change.changes.some((entry) => entry.oldText.length > NOTE_AGENT_TEXT_MAX || entry.newText.length > NOTE_AGENT_TEXT_MAX)) throw new NoteError('invalid_input', `text of a change has at most ${String(NOTE_AGENT_TEXT_MAX)} characters`);
    if (!Number.isInteger(change.baseRevision) || change.baseRevision < 1 || change.baseRevision > row.revision) throw new NoteError('invalid_input', `baseRevision must be a revision you read, at most ${String(row.revision)}`);
    this.ensureRevision(row);
    const base = row.revisions.get(change.baseRevision);
    if (!base) throw new NoteError('refused', `revision ${String(change.baseRevision)} is no longer kept; the current revision is ${String(row.revision)}; read the note again`);
    const fits = applyChanges(base.text, change.changes);
    if (!fits.ok) throw new NoteError('invalid_input', describeEditFailure(fits));
    return change.baseRevision;
  }

  private addProposal(row: Row, change: NoteChange, baseRevision: number, sessionId: string): Proposal {
    const proposal: Proposal = { id: this.newId(), noteId: row.id, change, baseRevision, sessionId, createdAt: this.now().toISOString(), state: 'pending' };
    this.proposalList.push(proposal);
    return proposal;
  }

  /** Applies an accepted proposal that fits: keeps the text it replaces first, writes the file of a file note, then the revision. */
  private async applyProposal(row: Row, proposal: Proposal, applied: Extract<RebaseResult, { ok: true }>, acceptedBy?: 'user'): Promise<void> {
    this.ensureRevision(row);
    if (row.file) {
      const written = await this.files.write(row.file.path, applied.text, { overwrite: true, expected: row.file.stamp });
      if (!written.ok) {
        this.setFileState(row, written.reason === 'conflict' ? 'changed' : written.reason === 'missing' ? 'missing' : 'refused');
        this.finish(proposal, 'stale');
        throw new NoteError('conflict', `the file of the note changed or is gone (${written.reason}); the change was not applied`);
      }
      row.file = { path: row.file.path, stamp: written.stamp, state: 'ok' };
    }
    this.setText(row, applied.text);
    const at = this.now().toISOString();
    row.revisions.set(row.revision, { revision: row.revision, text: row.text, author: { kind: 'agent', sessionId: proposal.sessionId }, proposalId: proposal.id, createdAt: at });
    proposal.appliedRevision = row.revision;
    this.finish(proposal, 'accepted');
    this.emit({ type: 'note.changed', noteId: row.id, revision: row.revision, by: 'agent', ...(acceptedBy === undefined ? {} : { acceptedBy }) });
  }

  private finish(proposal: Proposal, state: ProposalState): void {
    proposal.state = state;
    proposal.decidedAt = this.now().toISOString();
    this.emit({ type: 'note.proposal_changed', noteId: proposal.noteId, proposalId: proposal.id, state });
  }

  private pendingOfOneNote(proposalIds: readonly string[]): Proposal[] {
    const proposals = proposalIds.map((id) => {
      const proposal = this.proposalList.find((candidate) => candidate.id === id);
      if (!proposal) throw new NoteError('not_found', `no proposal ${id}`);
      return proposal;
    });
    if (proposals.length === 0) throw new NoteError('invalid_input', 'name at least one proposal');
    if (new Set(proposalIds).size !== proposalIds.length) throw new NoteError('invalid_input', 'a proposal is named twice');
    if (proposals.some((proposal) => proposal.noteId !== proposals[0]?.noteId)) throw new NoteError('invalid_input', 'the proposals belong to different notes');
    const decided = proposals.find((proposal) => proposal.state !== 'pending');
    if (decided) throw new NoteError('invalid_input', `proposal ${decided.id} is ${decided.state} already`);
    return proposals;
  }

  /** Keeps the current text as a revision when none holds it: text typed by the user since the last typing revision. */
  private ensureRevision(row: Row): void {
    if (row.revisions.has(row.revision)) return;
    row.revisions.set(row.revision, { revision: row.revision, text: row.text, author: { kind: 'user' }, createdAt: row.updatedAt });
  }

  private keepTypingRevision(row: Row): void {
    const at = this.now().getTime();
    if (row.typingRevisionAt !== undefined && at - row.typingRevisionAt < this.options.settings().typingRevisionMinutes * 60_000) return;
    row.revisions.set(row.revision, { revision: row.revision, text: row.text, author: { kind: 'user' }, createdAt: this.now().toISOString() });
    row.typingRevisionAt = at;
  }

  /** The text changed: a new revision number, the title from a changed first heading, the suggestion to save to a file. */
  private setText(row: Row, text: string, preserveTitle = false): void {
    const before = row.format === 'markdown' ? titleFromFacts(this.extract(row.text)) : undefined;
    row.text = text;
    row.revision += 1;
    this.touch(row);
    const after = row.format === 'markdown' ? titleFromFacts(this.extract(text)) : undefined;
    if (!preserveTitle && after !== undefined && after !== before && after !== row.title) {
      row.title = after;
      this.tree.rename(row.nodeId, after, 'external');
    }
    this.suggestIfLong(row);
  }

  private suggestIfLong(row: Row): void {
    if (row.file || row.suggestFile !== 'pending' || row.text.length < this.options.settings().suggestFileAtChars) return;
    row.suggestFile = 'shown';
    this.emit({ type: 'note.meta_changed', noteId: row.id });
  }

  private touch(row: Row): void {
    row.updatedAt = this.now().toISOString();
  }

  private setMeta(id: string, change: (row: Row) => unknown): Note {
    const row = this.require(id);
    change(row);
    this.touch(row);
    this.emit({ type: 'note.meta_changed', noteId: id });
    return this.view(row);
  }

  private setFileState(row: Row, state: FileState): void {
    if (!row.file || row.file.state === state) return;
    row.file = { ...row.file, state };
    this.emit({ type: 'note.file_state', noteId: row.id, state });
  }

  /** Reads the file; a text that differs becomes a revision by the disk. A `quiet` read (the watcher's) sets the state and does not throw. */
  private async takeDisk(row: Row, file: NonNullable<Row['file']>, quiet = false): Promise<void> {
    const read = await this.files.read(file.path);
    if (!read.ok) {
      this.setFileState(row, read.reason);
      if (!quiet) throw new NoteError('failed', `the file of the note is ${read.reason}`);
      return;
    }
    row.file = { path: file.path, stamp: read.stamp, state: 'ok' };
    if (file.state !== 'ok') this.emit({ type: 'note.file_state', noteId: row.id, state: 'ok' });
    this.takeText(row, read.text);
  }

  /** The text read from the file becomes the note's text, as a revision by the disk, when it differs. */
  private takeText(row: Row, text: string): void {
    if (text === row.text) return;
    this.setText(row, text);
    row.revisions.set(row.revision, { revision: row.revision, text: row.text, author: { kind: 'disk' }, createdAt: row.updatedAt });
    this.emit({ type: 'note.changed', noteId: row.id, revision: row.revision, by: 'disk' });
  }

  private followRename(nodeId: NodeId, title: string): void {
    const row = this.rowOfNode(nodeId);
    const next = cutAtCharacter(title, NOTE_TITLE_MAX);
    if (!row || row.title === next) return;
    row.title = next;
    this.emit({ type: 'note.meta_changed', noteId: row.id });
  }

  private followRemoval(nodeIds: readonly NodeId[]): void {
    for (const row of [...this.rows.values()]) {
      if (!nodeIds.includes(row.nodeId)) continue;
      for (const proposal of this.proposalList) if (proposal.noteId === row.id && proposal.state === 'pending') this.finish(proposal, 'withdrawn');
      this.rows.delete(row.id);
      for (const key of [...this.readAccess]) if (key.endsWith(`\u0000${row.id}`)) this.readAccess.delete(key);
      for (let n = this.proposalList.length - 1; n >= 0; n -= 1) if (this.proposalList[n]?.noteId === row.id) this.proposalList.splice(n, 1);
      this.emit({ type: 'note.removed', noteId: row.id, nodeId: row.nodeId });
    }
  }

  private emit(event: NoteEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function proposalView(proposal: Proposal): NoteProposal {
  return {
    id: proposal.id,
    noteId: proposal.noteId,
    change: proposal.change,
    baseRevision: proposal.baseRevision,
    sessionId: proposal.sessionId,
    state: proposal.state,
    ...(proposal.appliedRevision === undefined ? {} : { appliedRevision: proposal.appliedRevision }),
    ...(proposal.requestId === undefined ? {} : { requestId: proposal.requestId }),
    createdAt: proposal.createdAt,
    ...(proposal.decidedAt === undefined ? {} : { decidedAt: proposal.decidedAt }),
  };
}

// Search in memory: words of the query against the words of title and body, folded like FTS5's `unicode61 remove_diacritics 2`.

interface QueryWord {
  readonly token: string;
  readonly prefix: boolean;
}

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function queryWords(query: string): QueryWord[] {
  const words: QueryWord[] = [];
  for (const raw of query.split(/\s+/u).filter((word) => word !== '')) {
    const letters = [...raw.slice(0, -1)].filter((char) => /\p{L}/u.test(char)).length;
    const prefix = raw.endsWith('*') && letters >= 2;
    for (const token of fold(prefix ? raw.slice(0, -1) : raw).split(/[^\p{L}\p{N}]+/u).filter((part) => part !== '')) words.push({ token, prefix });
  }
  return words;
}

const matches = (word: QueryWord, token: string): boolean => (word.prefix ? token.startsWith(word.token) : token === word.token);

function matchNote(title: string, body: string, words: readonly QueryWord[]): { count: number; snippet: string } | undefined {
  const tokens = [...`${title} ${body}`.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => fold(match[0]));
  if (!words.every((word) => tokens.some((token) => matches(word, token)))) return undefined;
  const count = tokens.filter((token) => words.some((word) => matches(word, token))).length;
  const spans = [...body.matchAll(/[\p{L}\p{N}]+/gu)].map((match) => ({ start: match.index, end: match.index + match[0].length, folded: fold(match[0]) }));
  const first = spans.findIndex((span) => words.some((word) => matches(word, span.folded)));
  const from = Math.max(0, first - 4);
  const window = spans.slice(from, from + 12);
  if (window.length === 0) return { count, snippet: cutAtCharacter(body, 80) };
  let snippet = '';
  let at = (window[0] as { start: number }).start;
  for (const span of window) {
    snippet += body.slice(at, span.start);
    const text = body.slice(span.start, span.end);
    snippet += words.some((word) => matches(word, span.folded)) ? `${SNIPPET_START}${text}${SNIPPET_END}` : text;
    at = span.end;
  }
  return { count, snippet: `${from > 0 ? '…' : ''}${snippet}${from + 12 < spans.length ? '…' : ''}` };
}
