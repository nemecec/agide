import { AccessError, type AccessBroker, type AccessCallResult } from '../access/types';
import { CommandError, type CommandContext } from '../commands/types';
import type { SessionRefsStore } from '../import/types';
import type { SessionService } from '../session/types';
import { SURFACE_CLAUDE_SESSION } from '../surfaces/types';
import type { NodeId, TreeService } from '../tree/types';
import { parseUserRef } from './extractRefs';
import { hasRoomForAgentLabel, labelProposalOf, visibleLabels, type LabelApplied } from './labelAccess';

export type AddReviewLabelResult =
  | LabelApplied
  | { readonly applied: false; readonly access: 'pending'; readonly requestId: string }
  | { readonly applied: false; readonly reason: 'not_a_reference' | 'cap_reached' | 'removed_by_user' };

export interface AddReviewLabelDeps {
  readonly store: Pick<SessionRefsStore, 'labelsOf' | 'upsert'>;
  readonly sessions: Pick<SessionService, 'get'>;
  readonly tree: Pick<TreeService, 'list'>;
  /** Without a broker a proposal cannot be filed; a reference that the user typed is labelled. */
  readonly access?: AccessBroker;
  /** Reads the transcript of a session up to its end at the time of the call, so a message typed a moment ago has its references in the store. */
  readonly catchUp: (sessionId: string) => Promise<void>;
  readonly now?: () => Date;
}

const REFUSED_OPEN = 'then propose the label again';

function deniedText(answer: Extract<AccessCallResult, { access: 'denied' }>): string {
  const detail = answer.message === undefined ? '' : `: ${answer.message}`;
  return answer.reason === 'user' ? `The user declined the label${detail}.` : `The app did not add the label${detail || ` (${answer.reason})`}.`;
}

/**
 * `session_label_add` (0051 section 8.1): an agent attaches a `review` label to its own session. A pull request that occurs
 * in text the user typed in this session is labelled at once; any other proposal goes to the user as an access request, whose
 * answer is the labels, or a request id that `access_request_result` reads.
 */
export function createAddReviewLabel(deps: AddReviewLabelDeps) {
  const { store, sessions, tree, access, catchUp } = deps;
  const now = deps.now ?? (() => new Date());

  const leafOf = (sessionId: string): NodeId | undefined =>
    tree.list().find((node) => node.kind === 'leaf' && node.surfaceType === SURFACE_CLAUDE_SESSION && node.surfaceId === sessionId)?.id;

  function runningSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (session === undefined) throw new CommandError('not_found', 'Session not found.');
    if (session.status === 'exited') throw new CommandError('out_of_scope', 'This session is not running.');
  }

  async function propose(caller: Extract<CommandContext['caller'], { kind: 'mcp' }>, key: string, signal: AbortSignal | undefined): Promise<AddReviewLabelResult> {
    if (access === undefined) throw new CommandError('refused', 'The app has no way to ask the user about this label.');
    const nodeId = leafOf(caller.sessionId);
    if (nodeId === undefined) throw new CommandError('not_found', 'This session has no place in the tree to show a request.');
    let answer: LabelApplied | AccessCallResult;
    try {
      answer = await access.request<LabelApplied>(caller, 'session.label', { kind: 'session', id: caller.sessionId, nodeId }, { ...labelProposalOf(key) }, signal ?? new AbortController().signal);
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
      if (error.code === 'refused') throw new CommandError('refused', `${error.message}, ${REFUSED_OPEN}`);
      throw new CommandError(error.code === 'limit_reached' ? 'limit_reached' : 'failed', error.message);
    }
    if (!('access' in answer)) return answer;
    if (answer.access === 'pending') return { applied: false, access: 'pending', requestId: answer.requestId };
    throw new CommandError('refused', deniedText(answer));
  }

  return async (input: { readonly ref: string }, ctx: CommandContext): Promise<AddReviewLabelResult> => {
    const { caller } = ctx;
    if (caller.kind !== 'mcp') throw new CommandError('out_of_scope', 'Only an agent can add a review label.');
    const sessionId = caller.sessionId;
    runningSession(sessionId);
    const parsed = parseUserRef(input.ref);
    if (parsed?.kind !== 'pr') return { applied: false, reason: 'not_a_reference' };
    const key = parsed.key;

    await catchUp(sessionId);
    runningSession(sessionId);
    const labels = store.labelsOf(sessionId);
    const existing = labels.find((label) => label.refKey === key && label.relation === 'review');
    if (existing?.suppressed) return { applied: false, reason: 'removed_by_user' };
    if (existing !== undefined) return { applied: true, labels: visibleLabels(store, sessionId) };
    if (!hasRoomForAgentLabel(labels)) return { applied: false, reason: 'cap_reached' };

    const typedByUser = labels.some((label) => label.refKind === 'pr' && label.refKey === key && label.inUserMessage && !label.suppressed);
    if (!typedByUser) return propose(caller, key, ctx.signal);
    const written = store.upsert(sessionId, [{ refKind: 'pr', refKey: key, relation: 'review', addedBy: 'agent', inUserMessage: false, suppressed: false, firstSeenAt: now().toISOString() }]);
    if (written.status === 'capacity') return { applied: false, reason: 'cap_reached' };
    return { applied: true, labels: visibleLabels(store, sessionId) };
  };
}
