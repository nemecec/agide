import { CommandError, type Caller } from '../commands/types';
import type { SessionId } from '../session/types';
import type { NodeId } from '../tree/types';
import type { AssistantRegistry } from './registry';

export type AssistantCaller = Caller & { readonly kind: 'mcp'; readonly toolSet: 'assistant' };

export const isAssistantCaller = (caller: Caller): caller is AssistantCaller => caller.kind === 'mcp' && caller.toolSet === 'assistant';

export const NOT_THE_ASSISTANT = "only the user's personal assistant can call this";

/** Throws `refused` unless the caller is the profile's assistant: an MCP caller with the tool set `assistant` and its session id. */
export function requireAssistant(caller: Caller, registry: AssistantRegistry): AssistantCaller {
  if (!isAssistantCaller(caller) || caller.sessionId !== registry.current) {
    throw new CommandError('refused', NOT_THE_ASSISTANT);
  }
  return caller;
}

/** The caller that a launch by the assistant gives the start command: the assistant, scoped to the chosen folder. */
export function derivedCaller(caller: AssistantCaller, folderId: NodeId): AssistantCaller {
  return { ...caller, folderId };
}

/** Refuses an MCP caller that names a session of the assistant; the user and the assistant itself pass. */
export function refuseAssistantSession(registry: AssistantRegistry, caller: Caller, sessionId: SessionId): void {
  if (caller.kind === 'ui' || isAssistantCaller(caller)) return;
  if (registry.isAssistantSession(sessionId)) throw new CommandError('out_of_scope', `session ${sessionId} is not in your folder`);
}
