import { AccessRefusal, type AccessActionHandler, type AccessBroker, type AccessDetail, type AccessRequestRecord, type AccessScope } from '../../access/types';
import { CoordError, MESSAGE_BODY_MAX, MESSAGE_ID_PATTERN, MESSAGE_SUBJECT_MAX, type GrantedMessage, type GrantedOutcome, type MessageFacts, type MessageReachGrants, type MessageService } from '../types';

/**
 * The input of a `message.reach` request. All three are strings, and the body of a message that waits for the user lives only here
 * until it is delivered.
 */
export type ReachInput = GrantedMessage;

/** What the action returns when the user allows it: the id of the message and what the delivery to the task session came to. */
export interface ReachDelivered {
  readonly messageId: string;
  readonly outcome: GrantedOutcome;
}

export interface ReachAccessDeps {
  readonly messages: Pick<MessageService, 'deliverGranted'>;
  /** The titles of the sender and of the task session for the card. */
  readonly facts: Pick<MessageFacts, 'session'>;
  /** Sets `coord.swarmMayMessageStartedTasks` to `allow` as `coord_settings_set` would, for the always choice. */
  readonly allowStartedTasks: () => void;
}

const text = (value: unknown): value is string => typeof value === 'string';

function messageOf(request: Pick<AccessRequestRecord, 'input'>): GrantedMessage {
  const { messageId, subject, body } = request.input;
  if (!text(messageId) || !MESSAGE_ID_PATTERN.test(messageId) || !text(subject) || !text(body)) throw new AccessRefusal('failed', 'the request holds no message');
  return { messageId, subject, body };
}

const cut = (value: string, limit: number): string => [...value].slice(0, limit).join('');

/**
 * The `message.reach` action of the access broker: a swarm agent asks to message a task session it started. The card shows the
 * message as the agent wrote it. When the user allows, the message goes to that one task session through `deliverGranted`, which
 * keeps the limits and the mute; a deny, an expiry and a withdrawal send nothing, since nothing is stored for a pending
 * request. The always choice sets the setting for every swarm agent after the message has been delivered.
 */
export function createReachAccessHandler(deps: ReachAccessDeps): AccessActionHandler<ReachDelivered> {
  const { messages, facts } = deps;
  return {
    action: 'message.reach',
    offered: (): readonly AccessScope[] => ['once', 'session', 'always'],
    detail: async (request): Promise<AccessDetail> => {
      const message = messageOf(request);
      return {
        targetTitle: facts.session(request.target.id)?.title ?? '',
        message: { fromTitle: facts.session(request.sessionId)?.title ?? '', subject: cut(message.subject, MESSAGE_SUBJECT_MAX), body: cut(message.body, MESSAGE_BODY_MAX) },
      };
    },
    perform: async (request): Promise<ReachDelivered> => {
      const message = messageOf(request);
      try {
        return { messageId: message.messageId, outcome: messages.deliverGranted(request.sessionId, request.target.id, message) };
      } catch (error) {
        if (!(error instanceof CoordError)) throw error;
        throw new AccessRefusal(error.code === 'not_found' ? 'stale' : 'failed', error.message);
      }
    },
    applyAlways: () => deps.allowStartedTasks(),
  };
}

/** The grants of `message.reach` that the broker holds, as the message service reads them. A grant is keyed by the sender and the task session, not by the leaf. */
export function brokerReachGrants(access: Pick<AccessBroker, 'check'>): MessageReachGrants {
  return { granted: (senderId, recipientId) => access.check(senderId, 'message.reach', { kind: 'session', id: recipientId, nodeId: '' }) === 'allow' };
}
