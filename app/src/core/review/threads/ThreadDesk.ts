import { randomBytes } from 'node:crypto';
import { EDITOR_LIMITS } from '../../editor/limits';
import type { ReviewCommandInput } from '../commands';
import { seenScope, type AnchorSnapshot, type ChangesetFile, type ChangesetRecord, type ReplyInput, type ThreadAnchor, type ThreadMessage, type ThreadRecord } from '../schemas';
import { ReviewError, type BlobReader, type ChangesetStore, type FileTextResult, type ReviewEvent, type SymbolFinder } from '../types';
import { checkRange } from './anchorRange';
import { captureContext } from './context';
import { reanchor } from './reanchor';

export interface ThreadDeskDeps {
  readonly store: ChangesetStore;
  /** ISO times that increase between calls. */
  readonly clock: () => string;
  readonly emit: (event: ReviewEvent) => void;
  /** The text of the blobs of a changeset; without it a thread outside the hunks and `review_file_text` are refused. */
  readonly blobs?: BlobReader | undefined;
  /** The lexical symbol rule; without it the hunk's section is the hit. */
  readonly symbolOf?: SymbolFinder | undefined;
}

const newId = (prefix: 'th' | 'tm'): string => `${prefix}_${randomBytes(6).toString('hex')}`;
const pathOf = (file: ChangesetFile): string => file.newPath ?? (file.oldPath as string);
const NO_CONTEXT = { version: 1, context: 'none' } as const;
/** What the tool result says about a reply that was dropped. */
export const REPLY_DROPPED_WHY = 'not one of your open threads';

/**
 * The comment threads of the review (0047 sections 5.8 and 5.13): creation with the context captured at that moment, the
 * user's edits, replies, resolve and reopen, the carrying of threads across an agent's changesets, and the agent's replies. The
 * review manager owns one and keeps the changeset, send-back and event rules itself.
 */
export class ThreadDesk {
  constructor(private readonly deps: ThreadDeskDeps) {}

  // Reading

  /** The threads of the changeset's agent whose anchor is for this changeset; a thread of the earlier schema gets its context from the stored hunk. */
  threadsOf(changeset: ChangesetRecord): ThreadRecord[] {
    return this.deps.store
      .threads(seenScope(changeset.swarmId, changeset.agent))
      .filter((thread) => thread.anchoredIn === changeset.id)
      .map((thread) => this.withContext(thread));
  }

  private withContext(thread: ThreadRecord): ThreadRecord {
    if (!('legacy' in thread.snapshot) || thread.anchor.level !== 'line' || thread.anchorState === 'outdated') return thread;
    const changeset = this.deps.store.get(thread.anchoredIn);
    if (changeset === undefined) return thread;
    const { anchor } = thread;
    const hunks = this.deps.store.hunks(changeset.id, anchor.fileIdx);
    if (!checkRange(hunks, anchor.side, anchor.startLine, anchor.endLine).ok) return thread;
    const snapshot = captureContext({ changeset, path: anchor.filePath, side: anchor.side, startLine: anchor.startLine, endLine: anchor.endLine, hunks, ...(this.deps.symbolOf === undefined ? {} : { symbolOf: this.deps.symbolOf }) });
    const filled = { ...thread, snapshot };
    this.deps.store.putThread(filled);
    return filled;
  }

  /** The whole text of one side of a file of a changeset. */
  async fileText(changeset: ChangesetRecord, input: { readonly file: number; readonly side: 'old' | 'new' }): Promise<FileTextResult> {
    const file = this.deps.store.files(changeset.id).find((candidate) => candidate.idx === input.file);
    if (file === undefined) throw new ReviewError('not_found', `no file ${String(input.file)}`);
    const blobId = input.side === 'new' ? file.newBlob : file.oldBlob;
    if (blobId === null) throw new ReviewError('refused', `the file has no ${input.side} side`, { reason: 'missing' });
    if (this.deps.blobs === undefined) throw new ReviewError('failed', 'the text of files is not available');
    const read = await this.deps.blobs.text(changeset.swarmId, blobId, EDITOR_LIMITS.reviewMaxBytes);
    if (!read.ok) throw new ReviewError('refused', { missing: 'the file text is not in the repository', binary: 'the file is not text', too_large: 'the file is larger than the limit' }[read.reason], { reason: read.reason });
    return { text: read.text, blobId, bytes: read.bytes };
  }

  private async newText(changeset: ChangesetRecord, file: ChangesetFile): Promise<string | undefined> {
    if (file.kind !== 'text' || file.newBlob === null || this.deps.blobs === undefined) return undefined;
    try {
      const read = await this.deps.blobs.text(changeset.swarmId, file.newBlob, EDITOR_LIMITS.reviewMaxBytes);
      return read.ok ? read.text : undefined;
    } catch {
      return undefined;
    }
  }

  // The user's actions

  async apply(input: ReviewCommandInput<'review_thread'>): Promise<ThreadRecord | { readonly deleted: true }> {
    switch (input.action) {
      case 'create':
        return this.create(input);
      case 'edit':
        return this.edit(input.threadId, input.messageId, input.body);
      case 'reply':
        return this.reply(input.threadId, input.body);
      case 'delete':
        return this.remove(input.threadId);
      case 'delete_message':
        return this.removeMessage(input.threadId, input.messageId);
      case 'resolve':
        return this.resolve(input.threadId);
      case 'reopen':
        return this.reopen(input.threadId);
      case 'to_file':
        return this.toFile(input.threadId);
    }
  }

  private require(threadId: string): ThreadRecord {
    const found = this.deps.store.thread(threadId);
    if (found === undefined) throw new ReviewError('not_found', `no thread ${threadId}`);
    return found;
  }

  private save(thread: ThreadRecord): ThreadRecord {
    const saved = { ...thread, updatedAt: this.deps.clock() };
    this.deps.store.putThread(saved);
    this.deps.emit({ type: 'review.thread', changesetId: saved.anchoredIn, threadId: saved.id, state: saved.state });
    return saved;
  }

  private draftMessage(body: string): ThreadMessage {
    return { id: newId('tm'), author: 'user', sessionId: null, body, replyState: null, state: 'draft', sentIn: null, createdAt: this.deps.clock() };
  }

  private async create(input: Extract<ReviewCommandInput<'review_thread'>, { action: 'create' }>): Promise<ThreadRecord> {
    const { store } = this.deps;
    const changeset = store.get(input.changesetId);
    if (changeset === undefined) throw new ReviewError('not_found', `no changeset ${input.changesetId}`);
    if (changeset.state === 'superseded') throw new ReviewError('refused', 'the changeset was superseded; comment on the newer one');
    const files = store.files(changeset.id);
    const request = input.anchor;
    let anchor: ThreadAnchor;
    let snapshot: ThreadRecord['snapshot'] = NO_CONTEXT;
    if (request.level === 'changeset') anchor = { level: 'changeset' };
    else {
      const file = files.find((candidate) => candidate.idx === request.file);
      if (file === undefined) throw new ReviewError('not_found', `no file ${String(request.file)}`);
      if (request.level === 'file') anchor = { level: 'file', filePath: pathOf(file), fileIdx: file.idx };
      else {
        if (file.kind !== 'text') throw new ReviewError('invalid_input', file.kind === 'large' ? 'a large file takes comments on the file only' : 'only a text file takes comments on lines');
        const hunks = store.hunks(changeset.id, file.idx);
        const text = request.side === 'new' ? await this.newText(changeset, file) : undefined;
        const range = checkRange(hunks, request.side, request.startLine, request.endLine, text === undefined ? undefined : text.split('\n').length);
        if (!range.ok) throw new ReviewError('invalid_input', range.why);
        anchor = { level: 'line', filePath: pathOf(file), fileIdx: file.idx, side: request.side, startLine: request.startLine, endLine: request.endLine, hunkHash: range.hunkHash };
        snapshot = captureContext({ changeset, path: pathOf(file), side: request.side, startLine: request.startLine, endLine: request.endLine, hunks, ...(text === undefined ? {} : { text }), ...(this.deps.symbolOf === undefined ? {} : { symbolOf: this.deps.symbolOf }) });
      }
    }
    const now = this.deps.clock();
    const saved = this.save({
      id: newId('th'),
      scope: seenScope(changeset.swarmId, changeset.agent),
      changesetId: changeset.id,
      anchoredIn: changeset.id,
      anchor,
      snapshot,
      anchorState: 'current',
      state: 'draft',
      messages: [this.draftMessage(input.body)],
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
    });
    if (store.get(changeset.id)?.state === 'superseded') {
      await this.carry(changeset, store.latest(changeset.swarmId, changeset.agent)!);
    }
    return this.require(saved.id);
  }

  private edit(threadId: string, messageId: string, body: string): ThreadRecord {
    const thread = this.require(threadId);
    const message = thread.messages.find((candidate) => candidate.id === messageId);
    if (message === undefined) throw new ReviewError('not_found', `no message ${messageId}`);
    if (message.state !== 'draft') throw new ReviewError('refused', 'a message that was sent stays as it was');
    return this.save({ ...thread, messages: thread.messages.map((candidate) => (candidate.id === messageId ? { ...candidate, body } : candidate)) });
  }

  private reply(threadId: string, body: string): ThreadRecord {
    const thread = this.require(threadId);
    if (thread.state === 'resolved') throw new ReviewError('refused', 'the thread is resolved; reopen it to reply');
    return this.save({ ...thread, messages: [...thread.messages, this.draftMessage(body)] });
  }

  private remove(threadId: string): { readonly deleted: true } {
    const thread = this.require(threadId);
    if (thread.messages.some((message) => message.state !== 'draft')) throw new ReviewError('refused', 'a thread that was sent stays; resolve it instead');
    this.deps.store.deleteThread(threadId);
    this.deps.emit({ type: 'review.thread', changesetId: thread.anchoredIn, threadId, state: thread.state });
    return { deleted: true };
  }

  private removeMessage(threadId: string, messageId: string): ThreadRecord | { readonly deleted: true } {
    const thread = this.require(threadId);
    const message = thread.messages.find((candidate) => candidate.id === messageId);
    if (message === undefined) throw new ReviewError('not_found', `no message ${messageId}`);
    if (message.state !== 'draft') throw new ReviewError('refused', 'a message that was sent stays as it was');
    const messages = thread.messages.filter((candidate) => candidate.id !== messageId);
    if (messages.length === 0) return this.remove(threadId);
    return this.save({ ...thread, messages });
  }

  private resolve(threadId: string): ThreadRecord {
    const thread = this.require(threadId);
    if (thread.state === 'resolved') return thread;
    return this.save({ ...thread, state: 'resolved', resolvedAt: this.deps.clock() });
  }

  private reopen(threadId: string): ThreadRecord {
    const thread = this.require(threadId);
    if (thread.state !== 'resolved') throw new ReviewError('refused', 'the thread is not resolved');
    const anchoredIn = this.deps.store.get(thread.anchoredIn);
    const latest = anchoredIn === undefined ? undefined : this.deps.store.latest(anchoredIn.swarmId, anchoredIn.agent);
    if (latest?.id !== thread.anchoredIn) throw new ReviewError('refused', 'the thread belongs to an earlier changeset of the agent; it stays resolved');
    return this.save({ ...thread, state: thread.messages.some((message) => message.state !== 'draft') ? 'open' : 'draft', resolvedAt: null });
  }

  private toFile(threadId: string): ThreadRecord {
    const thread = this.require(threadId);
    const line = thread.anchor;
    if (line.level !== 'line' || thread.anchorState !== 'outdated') throw new ReviewError('refused', 'only an outdated comment on lines becomes a comment on the file');
    const file = this.deps.store.files(thread.anchoredIn).find((candidate) => candidate.newPath === line.filePath || candidate.oldPath === line.filePath);
    const { previousSnapshot: _dropped, ...rest } = thread;
    const anchor: ThreadAnchor = file === undefined ? { level: 'file', filePath: line.filePath, fileIdx: line.fileIdx } : { level: 'file', filePath: pathOf(file), fileIdx: file.idx };
    return this.save({ ...rest, anchor, snapshot: NO_CONTEXT, anchorState: file === undefined ? 'outdated' : 'current' });
  }

  // The send-back and the agent

  markUnsent(scope: string, decisionId: string): void {
    for (const thread of this.deps.store.threads(scope)) {
      if (!thread.messages.some((message) => message.sentIn === decisionId)) continue;
      const messages = thread.messages.map((message) => message.sentIn === decisionId ? { ...message, state: 'draft' as const, sentIn: null } : message);
      this.save({ ...thread, messages, state: thread.state === 'open' && messages.every((message) => message.state === 'draft') ? 'draft' : thread.state });
    }
  }

  /** Marks the draft messages of the threads sent in the decision, and opens the threads that were drafts. */
  markSent(threads: readonly ThreadRecord[], decisionId: string): void {
    for (const thread of threads) {
      const current = this.deps.store.thread(thread.id);
      if (current === undefined) continue;
      const messages = current.messages.map((message) => (message.state === 'draft' ? { ...message, state: 'sent' as const, sentIn: decisionId } : message));
      this.save({ ...current, messages, state: current.state === 'draft' ? 'open' : current.state });
    }
  }

  /**
   * The agent's answers to its threads (0047 section 5.13): a reply is stored for a thread of the agent's own scope that is
   * open, as a received message; it changes nothing else. Any other id is dropped and counted.
   */
  storeReplies(swarmId: string, agent: string, sessionId: string, replies: readonly ReplyInput[]): { readonly stored: number; readonly dropped: number } {
    const scope = seenScope(swarmId, agent);
    let stored = 0;
    for (const reply of replies) {
      const thread = this.deps.store.thread(reply.thread);
      if (thread === undefined || thread.scope !== scope || thread.state !== 'open') continue;
      const message: ThreadMessage = { id: newId('tm'), author: 'agent', sessionId, body: reply.text, replyState: reply.state, state: 'received', sentIn: null, createdAt: this.deps.clock() };
      this.save({ ...thread, messages: [...thread.messages, message] });
      stored += 1;
    }
    return { stored, dropped: replies.length - stored };
  }

  // Carrying across changesets

  /** Moves the agent's threads that are not resolved from the changeset they were anchored in to the one that follows (0047 section 5.8). */
  async carry(previous: ChangesetRecord, next: ChangesetRecord): Promise<void> {
    const { store } = this.deps;
    const unresolved = (): ThreadRecord[] => this.threadsOf(previous).filter((thread) => thread.state !== 'resolved');
    if (unresolved().length === 0) return;
    const files = store.files(next.id);
    const texts = new Map<number, string | undefined>();
    for (;;) {
      const paths = new Set(unresolved().flatMap((thread) => (thread.anchor.level === 'line' ? [thread.anchor.filePath] : [])));
      const file = files.find((candidate) => !texts.has(candidate.idx) && (paths.has(candidate.newPath ?? '') || paths.has(candidate.oldPath ?? '')));
      if (file === undefined) break;
      texts.set(file.idx, await this.newText(next, file));
    }
    if (store.get(next.id)?.state === 'superseded') {
      return this.carry(previous, store.latest(next.swarmId, next.agent)!);
    }
    const from = { files: store.files(previous.id), hunks: store.hunks(previous.id) };
    const to = {
      changeset: next,
      files,
      hunks: store.hunks(next.id),
      textOf: (fileIdx: number, side: 'new' | 'old') => (side === 'new' ? texts.get(fileIdx) : undefined),
      ...(this.deps.symbolOf === undefined ? {} : { symbolOf: this.deps.symbolOf }),
    };
    for (const thread of unresolved()) {
      const result = thread.anchorState === 'outdated' ? { kind: 'outdated' as const } : reanchor(thread, from, to);
      if (result.kind === 'outdated') {
        this.save({ ...thread, anchoredIn: next.id, anchorState: 'outdated' });
        continue;
      }
      const snapshot: AnchorSnapshot | ThreadRecord['snapshot'] = result.snapshot ?? thread.snapshot;
      const { previousSnapshot: earlier, ...rest } = thread;
      const previousSnapshot = result.previousSnapshot ?? (result.kind === 'current' ? earlier : undefined);
      this.save({ ...rest, ...(previousSnapshot === undefined ? {} : { previousSnapshot }), anchoredIn: next.id, anchor: result.anchor, snapshot, anchorState: result.kind });
    }
  }
}
