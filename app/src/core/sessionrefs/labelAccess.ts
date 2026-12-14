import { AccessRefusal, type AccessActionHandler, type AccessDetail, type AccessRequestRecord, type AccessScope } from '../access/types';
import { LABELS_PER_SESSION, type Label, type SessionRefsStore } from '../import/types';
import type { SessionService } from '../session/types';
import { parseRef } from './extractRefs';

/**
 * The input of a `session.label` request: the normalised key of a pull request and the relation. Both are strings, so two
 * calls with the same proposal carry the same stored input and join one request, and another proposal is refused.
 */
export interface LabelProposal {
  readonly ref: string;
  readonly relation: 'review';
}

/** What the tool returns when it attaches the label, and what the action returns when the user allows it. */
export interface LabelApplied {
  readonly applied: true;
  readonly labels: readonly Label[];
}

export const labelProposalOf = (key: string): LabelProposal => ({ ref: key, relation: 'review' });

/** The labels of a session that the user sees: the ones the user removed stay in the store as suppressed rows. */
export const visibleLabels = (store: Pick<SessionRefsStore, 'labelsOf'>, sessionId: string): Label[] => store.labelsOf(sessionId).filter((label) => !label.suppressed);

/** How many labels of the session an agent added and the user has not removed. A label that the user confirmed is the user's. */
export const agentLabelCount = (labels: readonly Label[]): number => labels.filter((label) => label.addedBy === 'agent' && !label.suppressed).length;

export const hasRoomForAgentLabel = (labels: readonly Label[]): boolean => agentLabelCount(labels) < LABELS_PER_SESSION;

export interface LabelAccessDeps {
  readonly store: Pick<SessionRefsStore, 'labelsOf' | 'upsert'>;
  readonly sessions: Pick<SessionService, 'get'>;
  readonly now?: () => Date;
}

function proposalKey(request: Pick<AccessRequestRecord, 'input'>): string {
  const { ref, relation } = request.input;
  const parsed = typeof ref === 'string' ? parseRef(ref) : undefined;
  if (relation !== 'review' || parsed?.kind !== 'pr') throw new AccessRefusal('failed', 'the request holds no review label');
  return parsed.key;
}

/**
 * The `session.label` action of the access broker: an agent proposed a review label on its own session. Nothing is stored for a
 * pending request, so a deny, an expiry and a withdrawal have nothing to clean. When the user allows, the label is added as the
 * user's, unless the user removed it meanwhile.
 */
export function createLabelAccessHandler(deps: LabelAccessDeps): AccessActionHandler<LabelApplied> {
  const { store, sessions } = deps;
  const now = deps.now ?? (() => new Date());
  return {
    action: 'session.label',
    offered: (): readonly AccessScope[] => ['once'],
    detail: async (request): Promise<AccessDetail> => {
      const ref = proposalKey(request);
      return { targetTitle: sessions.get(request.target.id)?.title ?? '', label: { ref, relation: 'review' } };
    },
    perform: async (request) => {
      const key = proposalKey(request);
      const sessionId = request.target.id;
      if (sessions.get(sessionId) === undefined) throw new AccessRefusal('stale', 'the session is gone');
      if (store.labelsOf(sessionId).some((label) => label.refKey === key && label.relation === 'review' && label.suppressed)) {
        throw new AccessRefusal('conflict', 'the user removed the label meanwhile');
      }
      const written = store.upsert(sessionId, [{ refKind: 'pr', refKey: key, relation: 'review', addedBy: 'user', inUserMessage: false, suppressed: false, firstSeenAt: now().toISOString() }]);
      if (written.status === 'capacity') throw new AccessRefusal('failed', 'the session has too many labels');
      return { applied: true, labels: visibleLabels(store, sessionId) };
    },
  };
}
