import { AccessError, type AccessBroker, type AccessCallResult } from '../../access/types';
import { CommandError, type Caller, type CommandContext } from '../../commands/types';
import type { SessionId } from '../../session/types';
import type { NodeId } from '../../tree/types';
import { toCommandError, type MessageCommandHandlers } from '../commands';
import { renderMessageRead } from '../rules';
import type { CoordSettings } from '../settings';
import type { MessageAddress, MessageSendResult, MessageService } from '../types';
import type { ReachDelivered, ReachInput } from './reachAccess';
import { outOfScopeError } from './scope';

/** What the message handlers use. */
export interface MessageHandlerDeps {
  readonly messages: MessageService;
  readonly settings: () => CoordSettings;
  /** The broker that holds the requests `message.reach`; a send that needs the user's yes files one. */
  readonly access: Pick<AccessBroker, 'request' | 'openRequestId'>;
  /** The leaf of a session in the tree, where the request is shown; absent when the session has none. */
  readonly leafOf: (sessionId: SessionId) => NodeId | undefined;
}

type Mcp = Caller & { kind: 'mcp' };

async function mapped<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toCommandError(error);
  }
}

/** The parsed address without the keys that zod leaves undefined. */
function addressOf(to: { readonly session: string } | { readonly swarm: string; readonly agent?: string | undefined; readonly role?: 'worker' | 'reviewer' | 'mechanical' | undefined } | { readonly replyTo: string }): MessageAddress {
  if (!('swarm' in to)) return to;
  return { swarm: to.swarm, ...(to.agent === undefined ? {} : { agent: to.agent }), ...(to.role === undefined ? {} : { role: to.role }) };
}

/** The agent tools answer a session only: the user reads the messages through `message_list`. */
function session(ctx: CommandContext): Mcp {
  if (ctx.caller.kind !== 'mcp') throw new CommandError('refused', 'only an agent session sends and reads messages; the Messages tab lists them');
  return ctx.caller;
}

type RecipientResult = MessageSendResult['results'][number];

/** What the agent wrote: the text of the message, to carry into the request of each task session that needs one. */
type Written = Omit<ReachInput, 'messageId'>;

/**
 * The entry of a recipient that `send` left `access_pending`: the open request of the pair when there is one, else a request that
 * `message_send` files and waits for up to `access.waitSeconds`. A task session without a leaf has no place to show a request in,
 * so it answers `undefined`, as one the caller may not message.
 */
async function askAbout(deps: MessageHandlerDeps, caller: Mcp, recipientId: SessionId, messageId: string, written: Written, signal: AbortSignal | undefined): Promise<RecipientResult | undefined> {
  const { access } = deps;
  const open = access.openRequestId(caller.sessionId, 'message.reach', recipientId);
  if (open !== undefined) return { sessionId: recipientId, outcome: 'request_open', requestId: open };
  const nodeId = deps.leafOf(recipientId);
  if (nodeId === undefined) return undefined;
  const input: ReachInput = { messageId, ...written };
  let answer: ReachDelivered | AccessCallResult;
  try {
    answer = await access.request<ReachDelivered>(caller, 'message.reach', { kind: 'session', id: recipientId, nodeId }, { ...input }, signal ?? new AbortController().signal);
  } catch (error) {
    if (!(error instanceof AccessError)) throw error;
    if (error.code === 'limit_reached') return { sessionId: recipientId, outcome: 'limit_reached' };
    const raised = error.code === 'refused' ? access.openRequestId(caller.sessionId, 'message.reach', recipientId) : undefined;
    if (raised === undefined) throw new CommandError(error.code === 'refused' ? 'refused' : 'failed', error.message);
    return { sessionId: recipientId, outcome: 'request_open', requestId: raised };
  }
  if ('access' in answer) return { sessionId: recipientId, outcome: 'access_pending', requestId: answer.requestId };
  return { sessionId: recipientId, outcome: answer.outcome };
}

/** Answers the recipients that need the user's yes at once, so the wait for the decision is one `access.waitSeconds` for all of them. */
async function sendAndAsk(deps: MessageHandlerDeps, caller: Mcp, to: MessageAddress, written: Written, signal: AbortSignal | undefined): Promise<MessageSendResult> {
  const sent = deps.messages.send(caller, { to, ...written });
  if (!sent.results.some((entry) => entry.outcome === 'access_pending')) return sent;
  const answered = await Promise.all(sent.results.map((entry) => (entry.outcome === 'access_pending' ? askAbout(deps, caller, entry.sessionId, sent.messageId, written, signal) : entry)));
  const results = answered.filter((entry): entry is RecipientResult => entry !== undefined);
  if ('session' in to && results.length === 0) throw outOfScopeError(to);
  return { ...sent, recipients: results.filter((entry) => entry.outcome === 'delivered').length, results, outOfScope: sent.outOfScope + answered.length - results.length };
}

/**
 * The handlers of the message commands (0050 section 5.8). `message_peers`, `message_send` and `message_read` are the tools of an
 * agent session; `message_read` answers the text of `renderMessageRead` (the preamble, the trusted line where it applies, and
 * each message in an untrusted-data block) and waits at most the profile's `coord.waitSeconds`. `message_list` (the messages,
 * the muted senders and, while the user mutes the assistant, a muted session of it) and `message_mute_sender` are the user's, and
 * each refuses an agent caller itself, besides the registry, which offers them to no agent. A swarm agent that sends to a task
 * session it started, while the setting asks, gets an access request for each such session (`message.reach`) that waits for the
 * user up to `access.waitSeconds`; the entry of that recipient is `delivered` or `limit_reached` when the user decides in time,
 * `access_pending` with the id of the request otherwise, and `request_open` with the id of the open request when one is open for
 * the pair, in which case nothing new is filed.
 */
export function createMessageHandlers(deps: MessageHandlerDeps): MessageCommandHandlers {
  const { messages } = deps;
  return {
    message_peers: (_input, ctx) =>
      mapped(() => {
        const caller = session(ctx);
        if (!deps.settings().messages.enabled) throw new CommandError('refused', 'messages between sessions are off in this profile');
        return messages.peers(caller);
      }),
    message_send: (input, ctx) => mapped(() => sendAndAsk(deps, session(ctx), addressOf(input.to), { subject: input.subject, body: input.body }, ctx.signal)),
    message_read: (input, ctx) =>
      mapped(async () => {
        const caller = session(ctx);
        const waitSeconds = Math.min(input.waitSeconds, deps.settings().waitSeconds);
        const batch = await messages.read(caller, { limit: input.limit, waitSeconds }, ctx.signal);
        return renderMessageRead(batch, undefined, messages.unreadCount(caller.sessionId));
      }),
    message_list: (input, ctx) =>
      userOnly(ctx, 'message_list', () => {
        const mutedAssistant = messages.mutedAssistant();
        return {
          messages: messages.list({ limit: input.limit, ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }), ...(input.since === undefined ? {} : { since: input.since }) }),
          muted: messages.mutedSenders(),
          ...(mutedAssistant === undefined ? {} : { mutedAssistant }),
        };
      }),
    message_mute_sender: (input, ctx) =>
      userOnly(ctx, 'message_mute_sender', () => {
        messages.mute(input.sessionId, input.muted);
        return { sessionId: input.sessionId, muted: input.muted };
      }),
  };
}

/** The user's commands: an agent caller is refused here too, whatever the registry offers. */
function userOnly<T>(ctx: CommandContext, id: string, run: () => T): T {
  if (ctx.caller.kind !== 'ui') throw new CommandError('refused', `${id} is the user's; an agent cannot call it`);
  return run();
}
