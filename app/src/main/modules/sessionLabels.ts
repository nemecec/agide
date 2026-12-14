import type { AccessBroker } from '../../core/access/types';
import { CommandError } from '../../core/commands/types';
import type { ImportCommandHandlers } from '../../core/import/commands';
import { unpagedListMax } from '../../core/import/schemas';
import type { SessionRefsStore } from '../../core/import/types';
import type { SessionService } from '../../core/session/types';
import { createAddReviewLabel } from '../../core/sessionrefs/addReviewLabel';
import { parseUserRef } from '../../core/sessionrefs/extractRefs';
import { SURFACE_CLAUDE_SESSION } from '../../core/surfaces/types';
import { matchesText } from '../../core/text/matchesText';
import type { TreeService } from '../../core/tree/types';

export type SessionLabelHandlers = Pick<ImportCommandHandlers,
  'session_refs_find' | 'session_labels_get' | 'session_labels_open' | 'session_label_set' | 'session_label_remove' | 'session_label_add'>;

export interface SessionLabelAgentDeps {
  /** Where a proposal of an agent goes. Without it the tool labels only what the user typed. */
  readonly access?: AccessBroker;
  /** Reads the transcript of a session up to its end at the time of the call, before the tool decides. */
  readonly catchUp?: (sessionId: string) => Promise<void>;
}

function reference(value: string) {
  const ref = parseUserRef(value);
  if (!ref) throw new CommandError('invalid_input', 'Enter a Jira key or a pull request.');
  return ref;
}

export function createSessionLabelHandlers(store: SessionRefsStore, tree: TreeService, sessions: SessionService, agent: SessionLabelAgentDeps = {}) {
  function requireSession(id: string) {
    if (!sessions.get(id)) throw new CommandError('not_found', 'Session not found.');
  }

  function labelsOf(id: string) {
    return { labels: store.labelsOf(id).filter(row => !row.suppressed) };
  }

  return {
    session_refs_find({ text, ref, relation }) {
      const key = ref === undefined ? undefined : reference(ref).key;
      const matchingSessions = key || relation
        ? new Set(store.find({ ...(key && { ref: key }), ...(relation && { relation }) }))
        : undefined;
      const matchingFolders = new Set<string>();
      const leafIds: string[] = [];
      for (const node of tree.list()) {
        const titleMatches = (node.parentId !== null && matchingFolders.has(node.parentId)) || matchesText(node.title, text);
        if (node.kind === 'folder') {
          if (titleMatches) matchingFolders.add(node.id);
          continue;
        }
        const isSession = node.surfaceType === SURFACE_CLAUDE_SESSION;
        if (matchingSessions && (!isSession || !matchingSessions.has(node.surfaceId))) continue;
        const session = isSession && (matchingSessions || !titleMatches) ? sessions.get(node.surfaceId) : undefined;
        if (matchingSessions && !session) continue;
        if (titleMatches || (session && matchesText(session.cwd, text))) {
          if (leafIds.length === unpagedListMax) throw new CommandError('limit_reached', 'Too many matching leaves. Narrow the filter.');
          leafIds.push(node.id);
        }
      }
      return { leafIds };
    },
    session_labels_get({ sessionId }) {
      requireSession(sessionId);
      return labelsOf(sessionId);
    },
    session_labels_open({ nodeId }) {
      const node = tree.get(nodeId);
      if (!node) throw new CommandError('not_found', 'Tree node not found.');
      if (node.kind !== 'leaf' || node.surfaceType !== SURFACE_CLAUDE_SESSION) {
        throw new CommandError('invalid_input', 'Choose a Claude session leaf.');
      }
      requireSession(node.surfaceId);
      return { opened: true };
    },
    session_label_set({ sessionId, ref, relation }) {
      requireSession(sessionId);
      const { kind, key } = reference(ref);
      const result = store.set(sessionId, { refKind: kind, refKey: key, relation, addedBy: 'user',
        inUserMessage: false, suppressed: false, firstSeenAt: new Date().toISOString() });
      if (result.status === 'capacity') throw new CommandError('limit_reached', 'This session has too many labels.');
      return labelsOf(sessionId);
    },
    session_label_remove({ sessionId, ref, relation }) {
      requireSession(sessionId);
      store.remove(sessionId, reference(ref).key, relation);
      return labelsOf(sessionId);
    },
    session_label_add: createAddReviewLabel({
      store, sessions, tree, catchUp: agent.catchUp ?? (() => Promise.resolve()), ...(agent.access && { access: agent.access }),
    }),
  } satisfies SessionLabelHandlers;
}
