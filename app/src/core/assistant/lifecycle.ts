import { randomUUID } from 'node:crypto';
import { CommandError } from '../commands/types';
import type { NoteService } from '../notes/types';
import type { SessionService, SessionId, SessionStatus } from '../session/types';
import { SURFACE_CLAUDE_SESSION, SURFACE_NOTE } from '../surfaces/types';
import type { NodeId, TreeService, SealedTree } from '../tree/types';
import { ASSISTANT_PERMISSION_MODE } from './launchContribution';
import { PREFERENCES_TITLE, PREFERENCES_STARTER, type TrustedPreferences } from './preferences';
import type { AssistantRegistry } from './registry';
import type { AssistantStateStore } from './stateStore';
import type { AssistantState, AssistantStateView, AssistantSettings, AssistantStatus, AssistantBlocked, AssistantEvent } from './types';

export const ASSISTANT_TITLE = 'Assistant';
export const ASSISTANT_OFF_TEXT = 'This is a former assistant session; turn the assistant on to start it fresh';
export const PRESENT_LEAF_TEXT = 'The assistant runs in its present leaf';
const WRITE_FAILED = "The app could not write the assistant's state";
const REASONS: Record<AssistantBlocked['reason'], string> = {
  preferences_missing: 'The recorded preferences note is missing',
  preferences_moved: 'The preferences note is outside its recorded Assistant folder',
  preferences_leaf: 'The preferences note has a missing or mismatched leaf',
  preferences_setup: 'The preferences setup needs recovery',
  hook_transport: "The assistant needs the app's hook connection, which this profile's hook or isolation settings do not give it",
  directory_files: "The assistant's folder on disk holds files the app did not make",
  directory_writable: "Other sessions can write the assistant's folder on disk",
  parent_claude_md: "A parent of the assistant's folder holds Claude instructions",
  no_grant: "The assistant needs a connection to the app's tools",
  login_check: 'The Claude sign-in check had no answer. Try again.',
  stop_failed: "The app could not stop the assistant's session, so that session runs on",
  launch_failed: 'The app could not start the assistant',
};
export interface LifecyclePorts {
  overBudget(): boolean;
  readonly offered: boolean;
  readonly registry: AssistantRegistry;
  readonly tree: TreeService;
  readonly sessions: Pick<SessionService, 'create' | 'get' | 'stop' | 'close'>;
  readonly notes: Pick<NoteService, 'create' | 'get' | 'read' | 'setAgentWrites'>;
  readonly store: AssistantStateStore;
  readonly preferences: TrustedPreferences;
  readonly directory: string;
  prepareDirectory(): AssistantBlocked | undefined;
  signedIn(): Promise<boolean | undefined>;
  focus(leafId: NodeId): Promise<void>;
  changed(event: Extract<AssistantEvent, { type: 'assistant.changed' }>): void;
  log(message: string, error?: unknown): void;
}

export class AssistantLifecycle {
  private state: AssistantState;
  private unreadable: boolean;
  private status: AssistantStatus = 'off';
  private blocked: AssistantBlocked | undefined;
  private refused: AssistantBlocked | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private disposed = false;
  private ending: string | undefined;
  private lastEvent = '';
  private readonly leftover = new Set<string>();
  constructor(private readonly ports: LifecyclePorts) {
    const read = ports.store.get();
    this.state = read.state;
    this.unreadable = read.unreadable;
    this.lastEvent = JSON.stringify({ type: 'assistant.changed', enabled: this.state.enabled, status: this.status });
  }
  private queue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.chain.then(run);
    this.chain = result.catch(() => undefined);
    return result;
  }
  private shown(): AssistantStatus { return this.status === 'ready' && this.ports.overBudget() ? 'over_budget' : this.status; }
  refresh(): void { this.emit(this.status, this.blocked); }
  private emit(status = this.status, blocked?: AssistantBlocked): void {
    this.status = status;
    this.blocked = blocked;
    const event = { type: 'assistant.changed' as const, enabled: this.state.enabled, status: this.shown(), ...(blocked ? { blocked } : {}) };
    const key = JSON.stringify(event);
    if (key !== this.lastEvent) { this.lastEvent = key; this.ports.changed(event); }
  }
  private write(state: AssistantState): void {
    try { this.ports.store.set(state); }
    catch (error) { this.ports.log(WRITE_FAILED, error); throw new CommandError('failed', WRITE_FAILED); }
    this.state = state;
    this.unreadable = false;
  }
  private validFolder(id: string | undefined): id is string {
    if (id === undefined) return false;
    const node = this.ports.tree.get(id);
    return node?.kind === 'folder' && node.parentId === null &&
      (node.sealedBy === 'assistant' || this.ports.registry.folderIds().includes(id));
  }
  private stateFolder(): string[] { return this.validFolder(this.state.folderId) ? [this.state.folderId] : []; }
  private folder(): string | undefined {
    return this.stateFolder()[0] ?? [...this.ports.registry.sessions()].reverse().map((row) => row.folderId).find((id) => this.validFolder(id)) ??
      this.ports.tree.children(null).find((node) => node.kind === 'folder' && node.sealedBy === 'assistant')?.id;
  }
  private sealFolder(id: string): void {
    const node = this.ports.tree.get(id);
    if (node?.kind !== 'folder' || node.parentId !== null) return;
    try { this.ports.tree.seal(id, 'assistant'); } catch (error) { this.ports.log('Cannot seal the assistant folder', error); }
  }
  sealAll(): void {
    for (const folderId of new Set([...this.ports.registry.folderIds(), ...this.stateFolder()])) this.sealFolder(folderId);
  }
  private identityReason(id: string | undefined, folderId: string | undefined): AssistantBlocked['reason'] | undefined {
    if (id === undefined) return 'preferences_setup';
    const note = this.ports.notes.get(id);
    if (!note) return 'preferences_missing';
    const leaf = this.ports.tree.get(note.nodeId);
    if (leaf?.kind !== 'leaf' || leaf.surfaceType !== SURFACE_NOTE || leaf.surfaceId !== id) return 'preferences_leaf';
    const folder = this.ports.tree.get(folderId ?? '');
    if (leaf.parentId !== folderId || folder?.kind !== 'folder' || folder.parentId !== null || folder.sealedBy !== 'assistant') return 'preferences_moved';
    return undefined;
  }
  private blockPreferences(reason: AssistantBlocked['reason']): never {
    this.emit('blocked', { reason });
    throw new CommandError('refused', REASONS[reason]);
  }
  private reconcilePreferences(): void {
    const pending = this.ports.preferences.pendingRecovery();
    if (!pending) return;
    const reason = this.identityReason(pending.noteId, pending.folderId);
    if (reason) this.blockPreferences(reason);
    try {
      this.write({ ...this.state, folderId: pending.folderId, preferencesNoteId: pending.noteId });
      this.ports.preferences.finishRecovery(pending.noteId);
    } catch { this.blockPreferences('preferences_setup'); }
  }
  private handoff(noteId: string, folderId: string, oldNoteId?: string): void {
    try {
      this.ports.preferences.replaceForRecovery(oldNoteId, noteId, folderId);
      this.write({ ...this.state, folderId, preferencesNoteId: noteId });
      this.ports.preferences.finishRecovery(noteId);
    } catch { this.blockPreferences('preferences_setup'); }
  }
  private open(): { folderId: string; sealed: SealedTree } {
    this.reconcilePreferences();
    const { tree, notes, preferences } = this.ports;
    if (this.state.preferencesNoteId !== undefined) {
      const reason = this.identityReason(this.state.preferencesNoteId, this.state.folderId);
      if (reason) this.blockPreferences(reason);
      const folderId = this.state.folderId!;
      notes.setAgentWrites(this.state.preferencesNoteId, 'review');
      this.write({ ...this.state, folderId });
      return { folderId, sealed: tree.seal(folderId, 'assistant') };
    }
    const folderId = this.folder() ?? tree.createFolder({ title: ASSISTANT_TITLE, parentId: null, index: 0, titleSource: 'app', sealedBy: 'assistant' }).id;
    const sealed = tree.seal(folderId, 'assistant');
    const children = tree.children(folderId);
    const folder = tree.get(folderId);
    if (preferences.noteIds().length > 0 || folder?.titleSource !== 'app' || children.length > 1 || children.some(node => node.kind !== 'leaf' || node.surfaceType !== SURFACE_NOTE || node.titleSource !== 'app')) this.blockPreferences('preferences_setup');
    const leaf = children[0];
    const candidateNote = leaf?.kind === 'leaf' ? notes.get(leaf.surfaceId) : undefined;
    if (candidateNote && (candidateNote.nodeId !== leaf?.id || candidateNote.storage !== 'inline' || candidateNote.format !== 'markdown' || candidateNote.createdBy.kind !== 'user')) this.blockPreferences('preferences_setup');
    const candidate = candidateNote ? notes.read(candidateNote.id, { maxChars: 1_000_000 }, { kind: 'ui' }) : undefined;
    const reuse = candidate !== undefined && candidate.text === PREFERENCES_STARTER;
    const note = reuse ? candidate.note : notes.create({ folderId, title: PREFERENCES_TITLE, body: PREFERENCES_STARTER, titleSource: 'app' }, { kind: 'ui' }, sealed);
    this.handoff(note.id, folderId);
    notes.setAgentWrites(note.id, 'review');
    return { folderId, sealed };
  }
  preferencesNoteId(): string | undefined {
    const pending = this.ports.preferences.pendingRecovery();
    const id = pending?.noteId ?? this.state.preferencesNoteId;
    const folderId = pending?.folderId ?? this.state.folderId;
    return this.identityReason(id, folderId) === undefined ? id : undefined;
  }
  checkPreferences(): Promise<void> {
    return this.queue(async () => {
      if (!this.state.enabled || !this.running() || this.preferencesNoteId() !== undefined) return;
      await this.endSession(this.ports.registry.current);
      this.emit('blocked', { reason: this.identityReason(this.state.preferencesNoteId, this.state.folderId) ?? 'preferences_setup' });
    });
  }
  makePreferences(): Promise<AssistantStateView> {
    return this.queue(async () => {
      this.requireOffered();
      if (this.disposed) throw new CommandError('refused', 'The assistant is closing');
      if (this.preferencesNoteId() !== undefined) throw new CommandError('refused', 'The original preferences note is valid; try again');
      const epoch = ++this.epoch;
      await this.endSession();
      await this.endSession(this.ports.registry.current);
      if (this.disposed || epoch !== this.epoch) throw new CommandError('refused', 'Preferences recovery is cancelled');
      if (this.preferencesNoteId() !== undefined) throw new CommandError('refused', 'The original preferences note is valid; try again');
      const { tree, notes, preferences } = this.ports;
      const oldNoteId = preferences.pendingRecovery()?.noteId ?? this.state.preferencesNoteId;
      const folderId = this.folder() ?? tree.createFolder({ title: ASSISTANT_TITLE, parentId: null, index: 0, titleSource: 'app', sealedBy: 'assistant' }).id;
      const sealed = tree.seal(folderId, 'assistant');
      const note = notes.create({ folderId, title: PREFERENCES_TITLE, body: PREFERENCES_STARTER, titleSource: 'app' }, { kind: 'ui' }, sealed);
      this.handoff(note.id, folderId, oldNoteId);
      notes.setAgentWrites(note.id, 'review');
      if (this.state.enabled) await this.attempt(epoch);
      else this.emit('off');
      return this.view();
    });
  }
  private running() {
    const id = this.ports.registry.current;
    const session = id === undefined ? undefined : this.ports.sessions.get(id);
    return session?.status !== 'exited' ? session : undefined;
  }
  private active(epoch: number): boolean { return epoch === this.epoch && !this.disposed && this.state.enabled; }
  private async endSession(id = this.ending, close = false): Promise<void> {
    if (!id) return;
    this.ending = id;
    this.ports.registry.clear(id);
    try {
      const session = this.ports.sessions.get(id);
      if (session && (close || session.status !== 'exited')) {
        if (close) await this.ports.sessions.close(id);
        else await this.ports.sessions.stop(id);
      }
      const remaining = this.ports.sessions.get(id);
      if (remaining && remaining.status !== 'exited') throw new Error('session has not exited');
      this.ending = undefined;
    } catch (error) {
      this.ports.log('Cannot stop the assistant session', error);
      this.emit('blocked', { reason: 'stop_failed' });
      throw new CommandError('refused', REASONS.stop_failed);
    }
  }
  private async start(epoch = this.epoch): Promise<string | undefined> {
    try { return await this.startSession(epoch); }
    catch (error) {
      if (this.status === 'starting') this.emit('blocked', this.refused ?? { reason: 'launch_failed' });
      throw error instanceof CommandError ? error : new CommandError('failed', REASONS.launch_failed);
    } finally {
      if (this.status === 'starting') this.emit(this.active(epoch) ? 'blocked' : 'off', this.active(epoch) ? { reason: 'launch_failed' } : undefined);
    }
  }
  private async startSession(epoch = this.epoch): Promise<string | undefined> {
    if (!this.active(epoch)) return undefined;
    await this.endSession();
    if (!this.active(epoch)) return undefined;
    const previous = this.state.leafId;
    const running = this.running();
    this.refused = undefined;
    this.emit('starting');
    let place: ReturnType<AssistantLifecycle['open']>;
    try { place = this.open(); } catch (error) { if (this.blocked?.reason.startsWith('preferences_')) { await this.endSession(this.ports.registry.current); throw error; } this.ports.log('Cannot open the assistant folder', error); this.emit(this.running() ? 'ready' : 'blocked', this.running() ? undefined : { reason: 'launch_failed' }); throw error instanceof CommandError ? error : new CommandError('failed', REASONS.launch_failed); }
    let signedIn: boolean | undefined;
    try { signedIn = await this.ports.signedIn(); } catch (error) { this.ports.log('Cannot check the assistant login', error); }
    if (!this.active(epoch)) return undefined;
    if (signedIn === undefined) { this.emit(this.running() ? 'ready' : 'blocked', this.running() ? undefined : { reason: 'login_check' }); throw new CommandError('refused', REASONS.login_check); }
    if (!signedIn) { this.emit(this.running() ? 'ready' : 'signed_out'); throw new CommandError('refused', 'Sign in to Claude to start the assistant'); }
    const blocked = this.ports.prepareDirectory();
    if (blocked) { this.emit(this.running() ? 'ready' : 'blocked', this.running() ? undefined : blocked); throw new CommandError('refused', REASONS[blocked.reason]); }
    if (running) {
      await this.endSession(running.id);
      if (!this.active(epoch)) return undefined;
    }
    const { folderId, sealed } = place;
    const sessionId = randomUUID();
    try {
      this.ports.registry.begin(sessionId, folderId);
      await this.ports.sessions.create({ id: sessionId, folderId, cwd: this.ports.directory, title: ASSISTANT_TITLE, permissionMode: ASSISTANT_PERMISSION_MODE, launchPath: 'pty' });
    } catch (error) {
      await this.endSession(sessionId, true);
      this.ports.log('Cannot start the assistant', error);
      if (this.active(epoch)) this.emit('blocked', this.refused ?? { reason: 'launch_failed' });
      return undefined;
    }
    if (!this.active(epoch)) { await this.endSession(sessionId, true); return undefined; }
    if (this.ports.registry.current !== sessionId || this.ports.sessions.get(sessionId)?.status === 'exited') {
      await this.endSession(sessionId, true);
      this.emit('blocked', { reason: 'launch_failed' });
      return undefined;
    }
    let leafId: string | undefined;
    try {
      const index = this.ports.tree.children(folderId).findIndex((node) => node.id === previous);
      const leaf = sealed.createLeaf({ title: ASSISTANT_TITLE, parentId: folderId, surfaceType: SURFACE_CLAUDE_SESSION, surfaceId: sessionId, index: index < 0 ? 0 : index, titleSource: 'app' });
      leafId = leaf.id;
      this.ports.registry.setLeaf(sessionId, leafId);
    } catch (error) {
      this.ports.registry.clear(sessionId);
      this.ports.log('Cannot create the assistant leaf', error);
      await this.endSession(sessionId, true);
      if (leafId) sealed.remove(leafId);
      if (this.active(epoch)) this.emit('blocked', { reason: 'launch_failed' });
      return undefined;
    }
    const next = { ...this.state, leafId, sessionId };
    try { this.write(next); } catch { this.state = next; }
    this.emit('ready');
    await this.retire(previous, leafId, sealed, epoch);
    if (!this.active(epoch)) return undefined;
    return leafId;
  }
  private discoveredLeaves(): string[] {
    return this.ports.tree.list().filter((node) => node.kind === 'leaf' &&
      node.surfaceType === SURFACE_CLAUDE_SESSION && this.ports.registry.isAssistantSession(node.surfaceId) &&
      node.parentId !== null && this.validFolder(node.parentId)).map((node) => node.id);
  }
  private retirable(id: string): boolean {
    const node = this.ports.tree.get(id);
    return node !== undefined && node.parentId !== null && this.validFolder(node.parentId) &&
      node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && this.ports.registry.isAssistantSession(node.surfaceId);
  }
  private async retire(previous: string | undefined, current: string, sealed: SealedTree, epoch: number): Promise<void> {
    const candidates = new Set([previous, ...this.discoveredLeaves(), ...this.ports.registry.sessions().filter((row) => !row.retiredAt).map((row) => row.leafId)]);
    for (const id of candidates) {
      if (!id || id === current) continue;
      if (!this.retirable(id)) { if (this.ports.tree.get(id)) this.leftover.add(id); continue; }
      const node = this.ports.tree.get(id)!;
      if (node.kind !== 'leaf') continue;
      try {
        if (this.ports.sessions.get(node.surfaceId)) await this.ports.sessions.close(node.surfaceId);
        if (!this.active(epoch)) return;
        (node.parentId === this.state.folderId ? sealed : this.ports.tree.seal(node.parentId!, 'assistant')).remove(id);
        this.leftover.delete(id);
        this.ports.registry.retire(node.surfaceId);
      } catch (error) { this.ports.log('Cannot retire an assistant leaf', error); }
    }
  }
  private async attempt(epoch: number): Promise<void> {
    try { await this.start(epoch); } catch (error) { if (!(error instanceof CommandError && error.code === 'refused')) throw error; }
  }
  private requireOffered(): void {
    if (!this.ports.offered) throw new CommandError('refused', "The personal assistant is not offered yet: checks of Claude in a terminal are open (record 0054, section 11).");
  }
  startIfEnabled(): Promise<void> { const epoch = this.epoch; return this.queue(async () => { this.reconcilePreferences(); if (this.ports.offered && this.state.enabled) await this.attempt(epoch); }); }
  enable(): Promise<AssistantStateView> {
    const epoch = this.epoch;
    return this.queue(async () => {
      this.requireOffered();
      if (this.disposed) return this.view();
      this.reconcilePreferences();
      if (this.running() && this.preferencesNoteId() === undefined) {
        await this.endSession(this.ports.registry.current);
        this.emit('blocked', { reason: this.identityReason(this.state.preferencesNoteId, this.state.folderId) ?? 'preferences_setup' });
      }
      if (!this.ending && this.running()) return this.view();
      this.write({ ...this.state, enabled: true });
      await this.attempt(epoch);
      return this.view();
    });
  }
  disable(remove: boolean): Promise<AssistantStateView> {
    ++this.epoch;
    return this.queue(async () => {
      let writeError: unknown;
      try { this.write({ ...this.state, enabled: false }); } catch (error) { writeError = error; }
      this.emit('off');
      await this.endSession();
      await this.endSession(this.ports.registry.current);
      if (writeError) throw writeError;
      if (!remove) this.reconcilePreferences();
      const folderId = this.folder();
      if (remove && folderId) {
        try {
          const noteId = this.ports.preferences.pendingRecovery()?.noteId ?? this.state.preferencesNoteId;
          const sealed = this.ports.tree.seal(folderId, 'assistant');
          for (const node of this.ports.tree.children(folderId)) {
            if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_CLAUDE_SESSION || !this.ports.registry.isAssistantSession(node.surfaceId)) continue;
            if (this.ports.sessions.get(node.surfaceId)) await this.ports.sessions.close(node.surfaceId);
            this.ports.registry.retire(node.surfaceId);
          }
          const removedIds = this.ports.preferences.noteIds().filter(id => { const note = this.ports.notes.get(id); return note !== undefined && this.ports.tree.isWithin(note.nodeId, folderId); });
          sealed.remove(folderId);
          for (const id of removedIds) this.ports.preferences.forget(id);
          if (noteId) { this.ports.preferences.forget(noteId); this.ports.preferences.finishRecovery(noteId); }
          this.write({ enabled: false, settings: this.state.settings });
        } catch (error) { this.ports.log('Cannot remove the assistant folder', error); if (error instanceof CommandError && error.message === WRITE_FAILED) throw error; throw new CommandError('failed', 'The app could not remove the assistant folder'); }
      } else if (remove) {
        const noteId = this.ports.preferences.pendingRecovery()?.noteId ?? this.state.preferencesNoteId;
        if (noteId) { this.ports.preferences.forget(noteId); this.ports.preferences.finishRecovery(noteId); }
        this.write({ enabled: false, settings: this.state.settings });
      }
      return this.view();
    });
  }
  private async fresh(epoch: number): Promise<{ leafId: string }> {
    const leafId = await this.start(epoch);
    if (!leafId) throw new CommandError('refused', this.blocked ? REASONS[this.blocked.reason] : 'The assistant did not start');
    return { leafId };
  }
  restart(): Promise<{ leafId: NodeId }> {
    const epoch = this.epoch;
    return this.queue(async () => {
      this.requireOffered();
      if (!this.state.enabled) throw new CommandError('refused', 'The assistant is off; turn it on first');
      return this.fresh(epoch);
    });
  }
  resume(sessionId: SessionId): Promise<{ sessionId: SessionId; leafId: NodeId; status: SessionStatus }> {
    const epoch = this.epoch;
    return this.queue(async () => {
      this.requireOffered();
      if (!this.state.enabled) throw new CommandError('refused', ASSISTANT_OFF_TEXT);
      if (this.preferencesNoteId() === undefined) { await this.endSession(this.ports.registry.current); this.blockPreferences(this.identityReason(this.state.preferencesNoteId, this.state.folderId) ?? 'preferences_setup'); }
      const running = this.running();
      if (running && this.state.leafId) {
        if (sessionId !== running.id) {
          try { await this.ports.focus(this.state.leafId); } catch (error) { this.ports.log('Cannot focus the assistant leaf', error); }
          throw new CommandError('refused', PRESENT_LEAF_TEXT);
        }
        return { sessionId: running.id, leafId: this.state.leafId, status: running.status };
      }
      const { leafId } = await this.fresh(epoch);
      const current = this.ports.sessions.get(this.state.sessionId!)!;
      return { sessionId: current.id, leafId, status: current.status };
    });
  }
  retryAfterSignIn(): Promise<void> { const epoch = this.epoch; return this.queue(async () => { if (this.ports.offered && this.state.enabled && (this.status === 'signed_out' || this.blocked?.reason === 'login_check')) await this.attempt(epoch); }); }
  launchRefused(blocked: AssistantBlocked): void { this.refused = blocked; }
  sessionEnded(sessionId: SessionId): void {
    this.ports.registry.clear(sessionId);
    if (this.ending === sessionId) { this.ending = undefined; if (this.blocked?.reason === 'stop_failed') this.emit(this.state.enabled ? 'ready' : 'off'); }
  }
  view(): AssistantStateView {
    const rows = this.ports.registry.sessions().filter((row) => !row.retiredAt && row.leafId && row.leafId !== this.state.leafId && this.ports.tree.get(row.leafId)).map((row) => row.leafId!);
    const unretired = [...new Set([...rows, ...this.discoveredLeaves(), ...this.leftover])].filter((id) => id !== this.state.leafId && this.ports.tree.get(id));
    const noteId = this.preferencesNoteId();
    const preferences = this.ports.preferences.view(noteId);
    const { preferencesNoteId: _noteId, folderId: _folderId, ...rest } = this.state;
    const folderId = this.folder();
    const state = { ...rest, ...(folderId === undefined ? {} : { folderId }), ...(noteId === undefined ? {} : { preferencesNoteId: noteId }) };
    return { offered: this.ports.offered, state: structuredClone(state), status: this.shown(), unreadable: this.unreadable, unretired, ...(this.blocked ? { blocked: this.blocked } : {}), ...(preferences ? { preferences } : {}) };
  }
  settings(): AssistantSettings { return structuredClone(this.state.settings); }
  setSettings(settings: AssistantSettings): AssistantSettings { this.write({ ...this.state, settings }); this.refresh(); return this.settings(); }
  dispose(): Promise<void> { ++this.epoch; this.disposed = true; return this.queue(async () => { await this.endSession(); await this.endSession(this.ports.registry.current); this.emit('off'); }); }
}
