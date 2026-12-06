import type { Caller } from '../../commands/types';
import type { SessionId } from '../../session/types';
import { messageRelation } from '../rules';
import { CoordError, type MessageFacts, type MessageSendInput } from '../types';

type Mcp = Caller & { kind: 'mcp' };

/** The recipients in scope that an address names, and how many agents of a swarm address the caller may not message. */
export interface AddressedRecipients {
  readonly inScope: readonly SessionId[];
  readonly outOfScope: number;
}

/** Whether the scope table of 0050 section 5.5 lets the caller message the session. */
export function mayMessage(facts: MessageFacts, caller: Mcp, sessionId: SessionId): boolean {
  return messageRelation(facts, caller.sessionId, caller.folderId, sessionId) !== undefined;
}

/**
 * The recipients of an address (0050 section 5.5 and the `message_send` row of section 14). `senderOfReceived` gives the sender
 * of a message that the caller received, and `undefined` for a message it did not receive (a delivery left out at the cap is no
 * message received). An unknown session or swarm answers as one out of scope, and so does a swarm none of whose agents the caller
 * may message, so an answer says nothing about what the caller may not see. `agent` and `role` narrow the agents in scope only;
 * `outOfScope` counts the others of the whole swarm, whatever the narrowing. The sender is never its own recipient.
 */
export function addressedRecipients(facts: MessageFacts, caller: Mcp, to: MessageSendInput['to'], senderOfReceived: (messageId: string) => SessionId | undefined): AddressedRecipients {
  if ('replyTo' in to) {
    const sender = senderOfReceived(to.replyTo);
    if (sender === undefined) throw new CoordError('not_found', `no message ${to.replyTo} to you`);
    if (facts.session(sender) === undefined) throw new CoordError('not_found', 'the sender of that message is gone');
    return { inScope: [sender], outOfScope: 0 };
  }
  if ('session' in to) {
    if (!mayMessage(facts, caller, to.session)) throw outOfScopeError(to);
    return { inScope: [to.session], outOfScope: 0 };
  }
  const others = (facts.swarm(to.swarm)?.agents ?? []).filter((agent) => agent.sessionId !== caller.sessionId);
  const allowed = others.filter((agent) => mayMessage(facts, caller, agent.sessionId));
  if (allowed.length === 0) throw outOfScopeError(to);
  const named = allowed.filter((agent) => (to.agent === undefined || agent.agent === to.agent) && (to.role === undefined || agent.role === to.role));
  if (named.length === 0) throw new CoordError('not_found', 'the address names no agent you may message; call message_peers');
  return { inScope: named.map((agent) => agent.sessionId), outOfScope: others.length - allowed.length };
}

/** The one answer for an address the caller may not message, whether it names something unknown or something out of scope. */
function outOfScopeError(to: { readonly session: SessionId } | { readonly swarm: string }): CoordError {
  const named = 'session' in to ? `session ${to.session}` : `swarm ${to.swarm}`;
  return new CoordError('out_of_scope', `you may not message ${named}; call message_peers to see whom you may message`);
}
