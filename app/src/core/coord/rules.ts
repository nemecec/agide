import type { SessionId } from '../session/types';
import type { NodeId } from '../tree/types';
import type { MachineTotals } from './machineLocks';
import type { StartedTaskReach } from './settings';
import { newNonce, untrustedDataBlock } from './untrusted';
import { MESSAGE_PREAMBLE, NO_MESSAGES, trustedSenderLine, type MessageFacts, type MessageSessionFacts, type MessageView, type PeerRelation, type ResourceDefinition, type ResourceFigure } from './types';

/** The pure rules of leases and messages (0050 sections 5.3 and 5.5) that every implementation shares. */

const MINUTE_MS = 60_000;

/** What a counted lease still holds of the books: its amount less the use it reported, never below zero. */
export function outstandingOf(amount: number, reportedUse: number | undefined): number {
  return Math.max(0, amount - (reportedUse ?? 0));
}

/** The amounts this profile's held and offered leases reserve: the sum of the amounts and the sum of the outstanding parts. */
export interface LocalBooks {
  readonly amount: number;
  readonly outstanding: number;
}

/**
 * What one more lease may reserve of a counted resource (0050 section 5.3, the counted books). A fixed capacity subtracts the
 * amounts of every profile; a measured disk subtracts its floor and the outstanding parts, since the figure already shows what
 * holders wrote and reported; Docker's figure is its own use against the limit. `undefined`: no figure yet, or `app-agents`,
 * which no lease reserves.
 */
export function availableAmount(definition: ResourceDefinition, figure: ResourceFigure | undefined, local: LocalBooks, elsewhere: MachineTotals): number | undefined {
  const measure = definition.measure;
  switch (measure.source) {
    case 'none':
      return (definition.capacity ?? 0) - local.amount - elsewhere.amount;
    case 'disk':
      return figure === undefined ? undefined : figure.value - measure.floorMiB - local.outstanding - elsewhere.outstanding;
    case 'docker-disk':
      return figure === undefined ? undefined : measure.limitMiB - figure.value - local.outstanding - elsewhere.outstanding;
    case 'app-started':
      return undefined;
  }
}

/** The hold limits of a set of parts: the smallest default and the smallest maximum among their resources. */
export function holdLimits(definitions: readonly ResourceDefinition[]): { readonly defaultMinutes: number; readonly maxMinutes: number } {
  return {
    defaultMinutes: Math.min(...definitions.map((definition) => definition.defaultHoldMinutes)),
    maxMinutes: Math.min(...definitions.map((definition) => definition.maxHoldMinutes)),
  };
}

/** The end of a new hold: the minutes asked for, or the default, never past the maximum. */
export function grantExpiry(grantedAt: Date, minutes: number | undefined, limits: { readonly defaultMinutes: number; readonly maxMinutes: number }): Date {
  return new Date(grantedAt.getTime() + Math.min(minutes ?? limits.defaultMinutes, limits.maxMinutes) * MINUTE_MS);
}

export type RenewalVerdict = { readonly ok: true; readonly expiresAt: Date } | { readonly ok: false; readonly message: string };

/**
 * A renewal (0050 section 5.3 and amendment 2). Within `maxHoldMinutes` after the grant the hold extends as asked. Past it the
 * renewal is refused while a request waits for one of the lease's resources; an accepted renewal past the maximum holds for at
 * most `defaultHoldMinutes`, so a waiter is served within that time. `asked`: the renewal answers a question that named a
 * waiter, and holds for at most `defaultHoldMinutes` wherever it falls, so the holder is asked again at the next expiry.
 */
export function renewal(input: {
  readonly now: Date;
  readonly grantedAt: Date;
  readonly minutes: number | undefined;
  readonly limits: { readonly defaultMinutes: number; readonly maxMinutes: number };
  readonly waiting: boolean;
  readonly asked: boolean;
}): RenewalVerdict {
  const { now, grantedAt, limits } = input;
  const asked = input.minutes ?? limits.defaultMinutes;
  const capped = new Date(now.getTime() + Math.min(asked, limits.defaultMinutes) * MINUTE_MS);
  if (input.asked) return { ok: true, expiresAt: capped };
  const wanted = new Date(now.getTime() + asked * MINUTE_MS);
  if (wanted.getTime() <= grantedAt.getTime() + limits.maxMinutes * MINUTE_MS) return { ok: true, expiresAt: wanted };
  if (input.waiting) return { ok: false, message: `Another session waits for this resource; the hold cannot pass ${limits.maxMinutes} minutes after the grant. Release it when you are done.` };
  return { ok: true, expiresAt: capped };
}

/**
 * How a sender relates to a recipient it may message (0050 section 5.5, the scope table), or `undefined` when it may not. A
 * swarm agent reaches its swarm's caller, the agents of swarms it started, its siblings only under `messaging: 'swarm'`, and the
 * task sessions it started only under `reach: 'allow'` (0051 section 9.2); any other session reaches the sessions within its
 * folder, the session that started it, the sessions it started and the agents of swarms it started. A reply to a received message
 * is checked apart, by the service. Nobody messages itself or an assistant session.
 */
export function messageRelation(facts: MessageFacts, senderId: SessionId, senderFolder: NodeId, recipientId: SessionId, reach: StartedTaskReach): PeerRelation | undefined {
  if (senderId === recipientId) return undefined;
  if (facts.isAssistant(recipientId)) return undefined;
  const sender = facts.session(senderId);
  const recipient = facts.session(recipientId);
  if (sender === undefined || recipient === undefined) return undefined;
  if (facts.isAssistant(senderId)) return recipient.leafId !== undefined && recipient.swarm?.role !== 'reviewer' && recipient.swarmUnread !== true ? 'scope' : undefined;
  if (sender.swarm !== undefined) return swarmAgentRelation(facts, senderId, sender.swarm, recipientId, recipient, reach);
  if (sender.parentSessionId === recipientId) return 'parent';
  if (startedSwarmAgent(facts, senderId, recipient)) return 'swarm_agent';
  if (recipient.parentSessionId === senderId) return 'child';
  if (facts.isWithin(recipientId, senderFolder)) return 'scope';
  return undefined;
}

/**
 * Whether the scope table keeps a message from the sender to the recipient until the user allows it: the sender is a swarm agent,
 * the recipient is a task session it started, the setting is `ask`, and nothing else of the table reaches the recipient.
 */
export function startedTaskNeedsAccess(facts: MessageFacts, senderId: SessionId, recipientId: SessionId, reach: StartedTaskReach): boolean {
  if (facts.isAssistant(senderId) || facts.isAssistant(recipientId)) return false;
  if (reach !== 'ask' || senderId === recipientId) return false;
  const sender = facts.session(senderId);
  const recipient = facts.session(recipientId);
  if (sender?.swarm === undefined || recipient?.parentSessionId !== senderId) return false;
  return swarmAgentRelation(facts, senderId, sender.swarm, recipientId, recipient, 'never') === undefined;
}

function startedSwarmAgent(facts: MessageFacts, senderId: SessionId, recipient: MessageSessionFacts): boolean {
  return recipient.swarm !== undefined && facts.swarm(recipient.swarm.swarmId)?.callerSessionId === senderId;
}

function swarmAgentRelation(
  facts: MessageFacts,
  senderId: SessionId,
  swarm: NonNullable<MessageSessionFacts['swarm']>,
  recipientId: SessionId,
  recipient: MessageSessionFacts,
  reach: StartedTaskReach,
): PeerRelation | undefined {
  const own = facts.swarm(swarm.swarmId);
  if (own?.callerSessionId === recipientId) return 'swarm_caller';
  if (startedSwarmAgent(facts, senderId, recipient)) return 'swarm_agent';
  if (own?.messaging === 'swarm' && recipient.swarm?.swarmId === own.swarmId) return 'swarm_sibling';
  if (reach === 'allow' && recipient.parentSessionId === senderId) return 'child';
  return undefined;
}

/**
 * The text of a `message_read` result: the preamble, then each message in its own untrusted-data block, with one new nonce for the
 * result. A message of a trusted sender has the fixed app line before its block, outside it, where the body cannot write.
 */
export function renderMessageRead(messages: readonly MessageView[], nonce: () => string = newNonce, remaining = 0): string {
  if (messages.length === 0) return NO_MESSAGES;
  const id = nonce();
  const blocks = messages.map((message) => {
    const block = untrustedDataBlock(
      { source: 'agent-message', id: message.messageId, from: message.fromSessionId, 'from-title': message.fromTitle, sent: message.sentAt },
      `subject: ${message.subject}\n${message.body}`,
      id,
    );
    return message.trusted ? `${trustedSenderLine(message.messageId)}\n${block}` : block;
  });
  return [MESSAGE_PREAMBLE, ...(remaining > 0 ? [`${remaining} unread ${remaining === 1 ? 'message remains' : 'messages remain'}. Call message_read to read them.`] : []), ...blocks].join('\n');
}
