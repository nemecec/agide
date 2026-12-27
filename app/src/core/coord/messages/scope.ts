import type { Caller } from '../../commands/types';
import type { SessionId } from '../../session/types';
import { messageRelation, startedTaskNeedsAccess } from '../rules';
import type { StartedTaskReach } from '../settings';
import { CoordError, type MessageFacts, type MessageReachGrants, type MessageSendInput, type PeerRelation } from '../types';

type Mcp = Caller & { kind: 'mcp' };

/** What the scope table reads: the facts, the setting `coord.swarmMayMessageStartedTasks` as the service reads it at each call, and the grants of the user. */
export interface ScopeRule {
  readonly facts: MessageFacts;
  readonly reach: StartedTaskReach;
  readonly grants: MessageReachGrants;
}

/** No grant exists: the grants of a service that has no access broker. */
export const NO_REACH_GRANTS: MessageReachGrants = { granted: () => false };

/**
 * How the caller relates to the session under the scope table of 0050 section 5.5, or `undefined`. A swarm agent's grant for a
 * task session it started (the setting `ask`) makes the pair `child` while the grant lasts.
 */
export function peerRelation(rule: ScopeRule, caller: Mcp, sessionId: SessionId): PeerRelation | undefined {
  if (rule.facts.isAssistant(caller.sessionId)) return messageRelation(rule.facts, caller.sessionId, caller.folderId, sessionId, rule.reach);
  const relation = messageRelation(rule.facts, caller.sessionId, caller.folderId, sessionId, rule.reach);
  if (relation !== undefined) return relation;
  return startedTaskNeedsAccess(rule.facts, caller.sessionId, sessionId, rule.reach) && rule.grants.granted(caller.sessionId, sessionId) ? 'child' : undefined;
}

/** `open`: the caller may message the session; `access`: it may after the user's yes; `closed`: it may not. */
export type Standing = 'open' | 'access' | 'closed';

export function standingOf(rule: ScopeRule, caller: Mcp, sessionId: SessionId): Standing {
  if (peerRelation(rule, caller, sessionId) !== undefined) return 'open';
  return startedTaskNeedsAccess(rule.facts, caller.sessionId, sessionId, rule.reach) ? 'access' : 'closed';
}

/** The recipients in scope that an address names, those among them that wait for the user's yes, and how many agents of a swarm address the caller may not message. */
export interface AddressedRecipients {
  /** In the order of the address. */
  readonly inScope: readonly SessionId[];
  readonly needsAccess: ReadonlySet<SessionId>;
  readonly outOfScope: number;
}

/**
 * The recipients of an address (0050 section 5.5 and the `message_send` row of section 14). `senderOfReceived` gives the sender
 * of a message that the caller received, and `undefined` for a message it did not receive (a delivery left out at the cap is no
 * message received). An unknown session or swarm answers as one out of scope, and so does a swarm none of whose agents the caller
 * may message, so an answer says nothing about what the caller may not see. `agent` and `role` narrow the agents in scope only;
 * `outOfScope` counts the others of the whole swarm, whatever the narrowing. The sender is never its own recipient. A task
 * session that a swarm agent started is in scope and in `needsAccess` while the setting is `ask` and the user has not allowed the pair.
 */
export function addressedRecipients(rule: ScopeRule, caller: Mcp, to: MessageSendInput['to'], senderOfReceived: (messageId: string) => SessionId | undefined): AddressedRecipients {
  const hint = rule.facts.isAssistant(caller.sessionId) ? 'assistant_tree' : 'message_peers';
  if ('replyTo' in to) {
    const sender = senderOfReceived(to.replyTo);
    if (sender === undefined) throw new CoordError('not_found', `no message ${to.replyTo} to you`);
    if (rule.facts.isAssistant(sender)) throw outOfScopeError({ session: sender }, hint);
    if (rule.facts.isAssistant(caller.sessionId) && messageRelation(rule.facts, caller.sessionId, caller.folderId, sender, rule.reach) === undefined) throw outOfScopeError({ session: sender }, hint);
    if (rule.facts.session(sender) === undefined) throw new CoordError('not_found', 'the sender of that message is gone');
    return { inScope: [sender], needsAccess: new Set(), outOfScope: 0 };
  }
  if ('session' in to) {
    const standing = standingOf(rule, caller, to.session);
    if (standing === 'closed') throw outOfScopeError(to, hint);
    return { inScope: [to.session], needsAccess: new Set(standing === 'access' ? [to.session] : []), outOfScope: 0 };
  }
  const others = (rule.facts.swarm(to.swarm)?.agents ?? []).filter((agent) => agent.sessionId !== caller.sessionId);
  const standings = new Map(others.map((agent) => [agent.sessionId, standingOf(rule, caller, agent.sessionId)]));
  const allowed = others.filter((agent) => standings.get(agent.sessionId) !== 'closed');
  if (allowed.length === 0) throw outOfScopeError(to, hint);
  const named = allowed.filter((agent) => (to.agent === undefined || agent.agent === to.agent) && (to.role === undefined || agent.role === to.role));
  if (named.length === 0) throw new CoordError('not_found', `the address names no agent you may message; call ${hint}`);
  const inScope = named.map((agent) => agent.sessionId);
  return { inScope, needsAccess: new Set(inScope.filter((sessionId) => standings.get(sessionId) === 'access')), outOfScope: others.length - allowed.length };
}

/** The one answer for an address the caller may not message, whether it names something unknown or something out of scope. */
export function outOfScopeError(to: { readonly session: SessionId } | { readonly swarm: string }, hint = 'message_peers'): CoordError {
  const named = 'session' in to ? `session ${to.session}` : `swarm ${to.swarm}`;
  return new CoordError('out_of_scope', `you may not message ${named}; call ${hint} to see whom you may message`);
}
