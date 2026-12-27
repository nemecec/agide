import { proposalDigest } from './preferencesPreview';
import { subtree } from '../tree/traversal';
import {
  ACCESS_QUIET_DENY_TEXT,
  AccessError,
  AccessRefusal,
  type AccessActionHandler,
  type AccessBroker,
  type AccessCallResult,
  type AccessDetail,
  type AccessRequestRecord,
  type AccessTarget,
} from '../access/types';
import type { ObservationOutcome } from '../browser/types';
import { CommandError, type Caller } from '../commands/types';
import type { RemovalGuard } from '../commands/removalGuard';
import type { Unsubscribe } from '../events/EventBus';
import type { InboxService } from '../inbox/types';
import type { NodeId, TreeService } from '../tree/types';
import { noteReadInput } from './schemas';
import { removalDigest, removalItem } from './removal';
import { NoteError, type AgentCaller, type Note, type NoteProposal, type NoteService, type NoteText } from './types';

/**
 * The access actions of notes (0044 section 4.6, 0043 section 4.10) and the removal guard: `note.read`, `note.change` and
 * `note.remove` on the broker. The tool handlers raise the requests; these handlers answer for the broker the card's detail,
 * what the allowed action does and what "Always" changes. Every `perform` checks the folder scope and the facts again.
 */

export type McpCaller = Caller & { readonly kind: 'mcp' };

/** One line of the observation log of notes (0044 section 4.13): the tool, the node, the size and the outcome, never content. */
export type NoteLog = (entry: { readonly sessionId: string; readonly folderId: NodeId; readonly nodeId: NodeId; readonly kind: string; readonly bytes: number; readonly outcome: ObservationOutcome }) => void;

export interface NoteAccessDeps {
  readonly broker: AccessBroker;
  readonly notes: NoteService;
  readonly tree: TreeService;
  readonly inbox: InboxService;
  readonly log: NoteLog;
}

export const isAccessResult = (value: unknown): value is AccessCallResult =>
  typeof value === 'object' && value !== null && 'access' in value && ((value as { access: unknown }).access === 'pending' || (value as { access: unknown }).access === 'denied');

/** What `note_read` returns; the access handler's `perform` returns the same. */
export interface ReadResult {
  readonly noteId: string;
  readonly title: string;
  readonly format: string;
  readonly storage: string;
  readonly revision: number;
  readonly offset: number;
  readonly totalChars: number;
  readonly truncated: boolean;
  readonly text: string;
  readonly untrusted: true;
}

export function readResult(read: NoteText): ReadResult {
  const { note } = read;
  return { noteId: note.id, title: note.title, format: note.format, storage: note.storage, revision: note.revision, offset: read.offset, totalChars: read.totalChars, truncated: read.truncated, text: read.text, untrusted: true };
}

/** What `note_append` and `note_edit` return when the change was applied. A request that carried several changes answers all of them. */
export interface AppliedResult {
  readonly status: 'applied';
  readonly revision: number;
  readonly proposalId: string;
  readonly proposalIds: readonly string[];
  readonly rebased: boolean;
  readonly staleProposalIds?: readonly string[];
}

export interface RemovedResult {
  readonly removedIds: readonly NodeId[];
}

export const targetOf = (note: Pick<Note, 'id' | 'nodeId'>): AccessTarget => ({ kind: 'note', id: note.id, nodeId: note.nodeId });

export interface NoteAccess {
  /** After the user decided on proposals in the merge view: a request whose proposals are all decided ends with the outcome. */
  settleRequests(requestIds: readonly string[]): Promise<void>;
  /** The agent caller of a request: its session and the folder the item was posted in. */
  agentOf(request: AccessRequestRecord): AgentCaller;
  readonly removalGuard: RemovalGuard;
  /** Unregisters the actions, the guard's listeners and the subscriptions. */
  dispose(): void;
}

/** Registers the three actions on the broker and follows the tree and the notes so requests for removed targets end. */
export function registerNoteAccess(deps: NoteAccessDeps): NoteAccess {
  const { broker, notes, tree, inbox, log } = deps;
  const removing = new Set<NodeId>();
  const protectedTargetOrAssistant = (target: AccessTarget, sessionId: string): boolean => notes.preferencesPolicy.isProtected(target.id) || notes.preferencesPolicy.isAssistantSession(sessionId);
  const requireCurrent = (request: AccessRequestRecord): void => {
    try { notes.preferencesPolicy.requireAcceptance(request.target.id, [request.sessionId]); }
    catch { throw new AccessRefusal('stale', 'Ask the current assistant to propose this change again'); }
  };

  const agentOf = (request: AccessRequestRecord): AgentCaller => {
    const folderId = inbox.get(request.requestId)?.folderId;
    if (folderId === undefined || folderId === null) throw new AccessRefusal('scope', 'the folder of the session is gone');
    return { kind: 'agent', sessionId: request.sessionId, folderId };
  };

  const inScope = (nodeId: NodeId, agent: AgentCaller): boolean => tree.get(nodeId) !== undefined && tree.isWithin(nodeId, agent.folderId);

  const refusal = (error: unknown): AccessRefusal => {
    if (error instanceof AccessRefusal) return error;
    if (error instanceof NoteError) return new AccessRefusal(error.code === 'conflict' ? 'conflict' : error.code === 'out_of_scope' || error.code === 'not_found' ? 'scope' : 'failed', error.message);
    return new AccessRefusal('failed', 'the action failed');
  };

  /** The changes of a request, decided ones included: the proposals of the calls that opened or joined it. */
  const proposalsOf = (request: AccessRequestRecord): NoteProposal[] => (notes.get(request.target.id) === undefined ? [] : notes.proposals(request.target.id).filter((proposal) => proposal.requestId === request.requestId));
  const pendingOf = (request: AccessRequestRecord): string[] => proposalsOf(request).flatMap((proposal) => (proposal.state === 'pending' ? [proposal.id] : []));

  const read: AccessActionHandler<ReadResult> = {
    action: 'note.read',
    readAvailable: (target) => notes.get(target.id)?.observe !== 'off',
    offered: () => ['once', 'session', 'always'],
    detail: (request): Promise<AccessDetail> => Promise.resolve({ targetTitle: notes.get(request.target.id)?.title ?? '' }),
    perform: (request, _expected, folderId) => {
      const note = notes.get(request.target.id);
      if (!note) return Promise.reject(new AccessRefusal('scope', 'the note is gone'));
      const parsed = noteReadInput.safeParse(request.input);
      if (!parsed.success) return Promise.reject(new AccessRefusal('failed', 'the request holds no valid read'));
      try {
        const agent = folderId === undefined ? agentOf(request) : { kind: 'agent' as const, sessionId: request.sessionId, folderId };
        const text = notes.read(note.id, { ...(parsed.data.offset === undefined ? {} : { offset: parsed.data.offset }), ...(parsed.data.maxChars === undefined ? {} : { maxChars: parsed.data.maxChars }) }, agent, { viaRequest: true });
        log({ sessionId: agent.sessionId, folderId: agent.folderId, nodeId: note.nodeId, kind: 'note_read', bytes: text.text.length, outcome: 'allowed' });
        return Promise.resolve(readResult(text));
      } catch (error) {
        return Promise.reject(refusal(error));
      }
    },
    applyAlways: (target) => void notes.setObserve(target.id, 'on-demand'),
  };

  const change: AccessActionHandler<AppliedResult> = {
    action: 'note.change',
    validate: request => { if (protectedTargetOrAssistant(request.target, request.sessionId)) requireCurrent(request); },
    offered: (target, sessionId) => protectedTargetOrAssistant(target, sessionId) ? ['once'] : ['once', 'session', 'always'],
    asked: (request, input) => {
      const proposal = notes.proposal(String(input['proposalId']));
      if (proposal?.state === 'pending') notes.attachRequest([proposal.id], request.requestId);
    },
    detail: (request): Promise<AccessDetail> => {
      const strict = protectedTargetOrAssistant(request.target, request.sessionId);
      const preferences: Pick<AccessDetail, 'preferences'> = strict ? { preferences: { sessionId: request.sessionId } } : {};
      if (strict && notes.preferencesPolicy.isCurrentSession?.(request.sessionId) === false) {
        return Promise.resolve({ targetTitle: notes.get(request.target.id)?.title ?? '', preferences: { sessionId: request.sessionId, refusal: 'session_ended' } });
      }
      const note = notes.get(request.target.id);
      if (!note) return Promise.resolve({ targetTitle: '', ...preferences });
      const ids = pendingOf(request);
      const digest = proposalDigest(ids);
      try {
        if (strict) { requireCurrent(request); if (ids.length === 0) throw new AccessError('refused', 'No pending preferences change'); }
        if (ids.length === 0) {
          const text = notes.read(note.id, { maxChars: note.chars }, { kind: 'ui' }).text;
          return Promise.resolve({ targetTitle: note.title, ...preferences, digest, diff: { before: text, after: text, revision: note.revision } });
        }
        const preview = notes.preview(ids);
        return Promise.resolve({ targetTitle: note.title, ...preferences, digest, diff: { before: preview.before, after: preview.after, revision: preview.revision } });
      } catch (error) {
        if (strict && error instanceof NoteError && error.code === 'refused') return Promise.resolve({ targetTitle: note.title, digest, preferences: { sessionId: request.sessionId, refusal: 'conflict' } });
        return Promise.resolve({ targetTitle: note.title, ...preferences, digest });
      }
    },
    perform: async (request, expected, folderId) => {
      const note = notes.get(request.target.id);
      if (!note) throw new AccessRefusal('scope', 'the note is gone');
      const strict = protectedTargetOrAssistant(request.target, request.sessionId);
      if (strict) {
        requireCurrent(request);
        if (expected.digest === undefined || expected.revision === undefined) throw new AccessError('refused', 'Read the complete preferences preview first');
      }
      const agent = folderId === undefined ? agentOf(request) : { kind: 'agent' as const, sessionId: request.sessionId, folderId };
      if (!inScope(note.nodeId, agent)) throw new AccessRefusal('scope', 'the note is no longer in the folder of the session');
      const pending = pendingOf(request);
      if (expected.digest !== undefined && proposalDigest(pending) !== expected.digest) throw new AccessError('refused', 'the proposal list changed after the card showed it');
      let rebased = false;
      let failure: NoteError | undefined;
      if (pending.length > 0) {
        try {
          rebased = notes.preview(pending).proposals.some((entry) => entry.result.ok && entry.result.rebased);
          await notes.decide(pending, 'accept', expected.revision ?? note.revision, { digest: expected.digest, requestId: request.requestId });
        } catch (error) {
          if (strict) requireCurrent(request);
          if (!(error instanceof NoteError) || notes.get(note.id) === undefined) throw refusal(error);
          // The merge view decided one of the changes, or the revision moved, while the allow waited: the card shows what is left.
          // A file that refused the first write ends the request with all of its changes.
          const after = proposalsOf(request);
          const fileRefused = error.code === 'conflict' && after.some((proposal) => proposal.state === 'stale' && pending.includes(proposal.id));
          const applied = after.some((proposal) => proposal.state === 'accepted');
          if (pendingOf(request).length > 0 && (applied || !fileRefused)) throw new AccessError('refused', error.message);
          failure = error;
        }
      }
      const states = proposalsOf(request);
      const accepted = states.filter((proposal) => proposal.state === 'accepted');
      const stale = states.filter((proposal) => proposal.state === 'stale').map((proposal) => proposal.id);
      const last = accepted.at(-1);
      if (last === undefined) {
        if (failure !== undefined) throw refusal(failure);
        const current = notes.get(note.id) ?? note;
        if (current.file !== undefined && current.file.state !== 'ok') throw new AccessRefusal('conflict', `the file of the note is ${current.file.state}; the change was not applied`);
        throw new AccessRefusal('stale', `the note changed and the change no longer applies; the current revision is ${String(current.revision)}; read the note again`);
      }
      return {
        status: 'applied',
        revision: last.appliedRevision ?? note.revision,
        proposalId: last.id,
        proposalIds: accepted.map((proposal) => proposal.id),
        rebased,
        ...(stale.length === 0 ? {} : { staleProposalIds: stale }),
      };
    },
    applyAlways: (target) => {
      if (notes.preferencesPolicy.isProtected(target.id)) throw new AccessError('refused', 'Preferences changes need approval each time');
      notes.setAgentWrites(target.id, 'apply');
    },
    settled: request => {
      const proposals = proposalsOf(request);
      if (proposals.some(p => p.state === 'pending')) return undefined;
      const accepted = proposals.filter(p => p.state === 'accepted');
      const last = accepted.reduce<NoteProposal | undefined>((latest, proposal) => (proposal.appliedRevision ?? 0) >= (latest?.appliedRevision ?? 0) ? proposal : latest, undefined);
      if (!last) {
        if (proposals.every(proposal => proposal.state === 'rejected')) return { decision: 'deny' };
        const note = notes.get(request.target.id);
        const conflict = note?.file !== undefined && note.file.state !== 'ok';
        return { decision: 'deny', reason: conflict ? 'conflict' : 'stale', message: conflict ? 'The file of the note changed or is gone' : 'The change cannot be applied to the current note' };
      }
      const stale = proposals.filter(p => p.state === 'stale').map(p => p.id);
      return { decision: 'allow', result: { status: 'applied', revision: last.appliedRevision, proposalId: last.id, proposalIds: accepted.map(p => p.id), rebased: accepted.some(p => p.change.kind === 'edit' && p.baseRevision !== (p.appliedRevision ?? 0) - 1), ...(stale.length ? { staleProposalIds: stale } : {}) } };
    },
    ended: (request) => {
      void notes.rejectRequest(request.target.id, request.requestId).catch(() => {
        console.error('Failed to reject proposals for an ended access request', request.requestId);
      });
    },
  };

  const subtreeOf = (rootId: NodeId): NodeId[] => subtree(tree.list(), rootId).map((node) => node.id);
  const rootOf = (request: AccessRequestRecord): NodeId | undefined => {
    const id = request.input['rootId'];
    return typeof id === 'string' ? id : undefined;
  };

  const remove: AccessActionHandler<RemovedResult> = {
    action: 'note.remove',
    offered: () => ['once'],
    detail: (request): Promise<AccessDetail> => {
      const root = rootOf(request);
      const rootNode = root === undefined ? undefined : tree.get(root);
      const found = root === undefined || rootNode === undefined ? [] : notes.notesUnder(subtreeOf(root));
      return Promise.resolve({ targetTitle: rootNode?.title ?? '', items: found.map(removalItem), digest: removalDigest(found) });
    },
    perform: (request, expected) => {
      const root = rootOf(request);
      if (root === undefined || tree.get(root) === undefined) return Promise.reject(new AccessRefusal('stale', 'the node is gone'));
      const subtree = subtreeOf(root);
      const digest = removalDigest(notes.notesUnder(subtree));
      if (digest !== (expected.digest ?? request.input['digest'])) return Promise.reject(new AccessRefusal('stale', 'the notes below the node changed since the request; ask again'));
      removing.add(root);
      try {
        return Promise.resolve({ removedIds: [...notes.removeLeaves(subtree, agentOf(request), { requestId: request.requestId })] });
      } catch (error) {
        return Promise.reject(refusal(error));
      } finally {
        removing.delete(root);
      }
    },
  };

  const offs: Unsubscribe[] = [
    broker.register(read as AccessActionHandler),
    broker.register(change as AccessActionHandler),
    broker.register(remove as AccessActionHandler),
    notes.subscribe((event) => {
      if (event.type === 'note.observe_changed' && event.mode === 'off') broker.invalidateReads(event.noteId);
      if (event.type === 'note.removed') broker.withdrawTarget(event.noteId);
    }),
    tree.subscribe((event) => {
      if (event.type !== 'tree.subtree_removed') return;
      for (const node of event.removed) if (!removing.has(node.id)) broker.withdrawTarget(node.id);
    }),
  ];

  const removalGuard: RemovalGuard = async (nodeIds, caller, signal) => {
    const found = notes.notesUnder(nodeIds);
    const root = nodeIds[0];
    if (found.length === 0 || root === undefined) return 'proceed';
    const target: AccessTarget = { kind: 'note', id: root, nodeId: root };
    if (broker.check(caller.sessionId, 'note.remove', target) === 'quiet_deny') {
      for (const note of found) log({ sessionId: caller.sessionId, folderId: caller.folderId, nodeId: note.nodeId, kind: 'note_remove', bytes: note.chars, outcome: 'denied' });
      throw new CommandError('refused', ACCESS_QUIET_DENY_TEXT);
    }
    let result: RemovedResult | AccessCallResult;
    try {
      result = await broker.request<RemovedResult>(caller, 'note.remove', target, { rootId: root, digest: removalDigest(found) }, signal);
    } catch (error) {
      if (error instanceof AccessError) throw new CommandError(error.code === 'limit_reached' ? 'limit_reached' : 'failed', error.message);
      throw error;
    }
    const outcome: ObservationOutcome = isAccessResult(result) ? (result.access === 'pending' ? 'requested' : 'denied') : 'allowed';
    for (const note of found) log({ sessionId: caller.sessionId, folderId: caller.folderId, nodeId: note.nodeId, kind: 'note_remove', bytes: note.chars, outcome });
    return isAccessResult(result) ? result : { removedIds: [...result.removedIds] };
  };

  return {
    agentOf,
    removalGuard,
    settleRequests: async (requestIds) => {
      for (const requestId of new Set(requestIds)) {
        const request = broker.get(requestId);
        if (request?.state !== 'pending') continue;
        broker.refresh(requestId);
        if (pendingOf(request).length > 0) continue;
        await broker.settle(requestId).catch((error: unknown) => { if (!(error instanceof AccessError) || error.code !== 'refused' && error.code !== 'invalid_state') throw error; });
      }
    },
    dispose: () => {
      for (const off of offs) off();
    },
  };
}
