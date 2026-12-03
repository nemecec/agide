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
import { NoteError, type AgentCaller, type Note, type NoteService, type NoteText } from './types';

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

const sessionKey = (sessionId: string, noteId: string): string => `${sessionId}\u0000${noteId}`;

export interface NoteAccess {
  /** The open `note.change` request of the session for the note, which a new proposal of the session joins. */
  openChangeRequest(sessionId: string, noteId: string): string | undefined;
  /** The pending proposals of one session on a note: the changes the card of the session's request lists. */
  pendingProposalIds(sessionId: string, noteId: string): string[];
  /** After the user decided on proposals in the merge view: a request whose proposals are all decided ends with the outcome. */
  settleRequests(noteId: string, requestIds: readonly string[]): Promise<void>;
  /** The agent caller of a request: its session and the folder the item was posted in. */
  agentOf(request: AccessRequestRecord): AgentCaller;
  readonly removalGuard: RemovalGuard;
  /** Unregisters the actions, the guard's listeners and the subscriptions. */
  dispose(): void;
}

/** Registers the three actions on the broker and follows the tree and the notes so requests for removed targets end. */
export function registerNoteAccess(deps: NoteAccessDeps): NoteAccess {
  const { broker, notes, tree, inbox, log } = deps;
  const openChange = new Map<string, string>();
  const removing = new Set<NodeId>();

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

  const pendingProposalIds = (sessionId: string, noteId: string): string[] =>
    notes
      .proposals(noteId)
      .filter((proposal) => proposal.state === 'pending' && proposal.sessionId === sessionId)
      .map((proposal) => proposal.id);

  const pendingOfRequest = (record: AccessRequestRecord): string[] => (notes.get(record.target.id) === undefined ? [] : pendingProposalIds(record.sessionId, record.target.id));

  const attachOpen = (record: AccessRequestRecord): void => {
    const unnamed = notes
      .proposals(record.target.id)
      .filter((proposal) => proposal.state === 'pending' && proposal.sessionId === record.sessionId && proposal.requestId === undefined)
      .map((proposal) => proposal.id);
    if (unnamed.length > 0) notes.attachRequest(unnamed, record.requestId);
  };

  const read: AccessActionHandler<ReadResult> = {
    action: 'note.read',
    offered: () => ['once', 'session', 'always'],
    detail: (request): Promise<AccessDetail> => Promise.resolve({ targetTitle: notes.get(request.target.id)?.title ?? '' }),
    perform: (request) => {
      const note = notes.get(request.target.id);
      if (!note) return Promise.reject(new AccessRefusal('scope', 'the note is gone'));
      const parsed = noteReadInput.safeParse(request.input);
      if (!parsed.success) return Promise.reject(new AccessRefusal('failed', 'the request holds no valid read'));
      try {
        const agent = agentOf(request);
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
    offered: () => ['once', 'session', 'always'],
    detail: (request): Promise<AccessDetail> => {
      const note = notes.get(request.target.id);
      if (!note) return Promise.resolve({ targetTitle: '' });
      const ids = pendingOfRequest(request);
      try {
        if (ids.length === 0) {
          const text = notes.read(note.id, { maxChars: note.chars }, { kind: 'ui' }).text;
          return Promise.resolve({ targetTitle: note.title, diff: { before: text, after: text, revision: note.revision } });
        }
        const preview = notes.preview(ids);
        return Promise.resolve({ targetTitle: note.title, diff: { before: preview.before, after: preview.after, revision: preview.revision } });
      } catch {
        return Promise.resolve({ targetTitle: note.title });
      }
    },
    perform: async (request) => {
      const note = notes.get(request.target.id);
      if (!note) throw new AccessRefusal('scope', 'the note is gone');
      const agent = agentOf(request);
      if (!inScope(note.nodeId, agent)) throw new AccessRefusal('scope', 'the note is no longer in the folder of the session');
      const named = notes.proposals(note.id).filter((proposal) => proposal.requestId === request.requestId || (proposal.requestId === undefined && proposal.sessionId === request.sessionId));
      const pending = named.filter((proposal) => proposal.state === 'pending').map((proposal) => proposal.id);
      let rebased = false;
      if (pending.length > 0) {
        try {
          rebased = notes.preview(pending).proposals.some((entry) => entry.result.ok && entry.result.rebased);
          await notes.decide(pending, 'accept', notes.get(note.id)?.revision ?? note.revision);
        } catch (error) {
          throw refusal(error);
        }
      }
      const states = notes.proposals(note.id).filter((proposal) => named.some((entry) => entry.id === proposal.id));
      const accepted = states.filter((proposal) => proposal.state === 'accepted');
      const stale = states.filter((proposal) => proposal.state === 'stale').map((proposal) => proposal.id);
      const last = accepted.at(-1);
      if (last === undefined) throw new AccessRefusal('stale', `the note changed and the change no longer applies; the current revision is ${String(notes.get(note.id)?.revision ?? note.revision)}; read the note again`);
      return {
        status: 'applied',
        revision: last.appliedRevision ?? note.revision,
        proposalId: last.id,
        proposalIds: accepted.map((proposal) => proposal.id),
        rebased,
        ...(stale.length === 0 ? {} : { staleProposalIds: stale }),
      };
    },
    applyAlways: (target) => void notes.setAgentWrites(target.id, 'apply'),
    ended: (request) => {
      const ids = pendingOfRequest(request);
      const note = notes.get(request.target.id);
      if (ids.length > 0 && note) void notes.decide(ids, 'reject', note.revision).catch(() => undefined);
    },
  };

  const subtreeOf = (rootId: NodeId): NodeId[] => tree.list().filter((node) => tree.isWithin(node.id, rootId)).map((node) => node.id);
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
    broker.subscribe((record) => {
      if (record.action !== 'note.change') return;
      const key = sessionKey(record.sessionId, record.target.id);
      if (record.state === 'pending') {
        openChange.set(key, record.requestId);
        if (notes.get(record.target.id)) attachOpen(record);
      } else if (openChange.get(key) === record.requestId) openChange.delete(key);
    }),
    notes.subscribe((event) => {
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
    openChangeRequest: (sessionId, noteId) => openChange.get(sessionKey(sessionId, noteId)),
    pendingProposalIds,
    agentOf,
    removalGuard,
    settleRequests: async (noteId, requestIds) => {
      for (const requestId of new Set(requestIds)) {
        if (broker.get(requestId)?.state !== 'pending') continue;
        const ofRequest = notes.proposals(noteId).filter((proposal) => proposal.requestId === requestId);
        if (ofRequest.some((proposal) => proposal.state === 'pending')) continue;
        const taken = ofRequest.some((proposal) => proposal.state === 'accepted');
        await broker.decide(requestId, taken ? { allow: 'once' } : { deny: true }).catch(() => undefined);
      }
    },
    dispose: () => {
      for (const off of offs) off();
    },
  };
}
