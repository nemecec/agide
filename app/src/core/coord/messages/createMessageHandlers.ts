import { CommandError, type Caller, type CommandContext } from '../../commands/types';
import { toCommandError, type MessageCommandHandlers } from '../commands';
import { renderMessageRead } from '../rules';
import type { CoordSettings } from '../settings';
import type { MessageAddress, MessageService } from '../types';

/** What the message handlers use. */
export interface MessageHandlerDeps {
  readonly messages: MessageService;
  readonly settings: () => CoordSettings;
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

/**
 * The handlers of the message commands (0050 section 5.8). `message_peers`, `message_send` and `message_read` are the tools of an
 * agent session; `message_read` answers the text of `renderMessageRead` (the preamble, the trusted line where it applies, and
 * each message in an untrusted-data block) and waits at most the profile's `coord.waitSeconds`. `message_list` (the messages
 * and the muted senders) and `message_mute_sender` are the user's, and each refuses an agent caller itself, besides the registry,
 * which offers them to no agent.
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
    message_send: (input, ctx) => mapped(() => messages.send(session(ctx), { to: addressOf(input.to), subject: input.subject, body: input.body })),
    message_read: (input, ctx) =>
      mapped(async () => {
        const caller = session(ctx);
        const waitSeconds = Math.min(input.waitSeconds, deps.settings().waitSeconds);
        return renderMessageRead(await messages.read(caller, { limit: input.limit, waitSeconds }, ctx.signal));
      }),
    message_list: (input, ctx) =>
      userOnly(ctx, 'message_list', () => ({
        messages: messages.list({ limit: input.limit, ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }), ...(input.since === undefined ? {} : { since: input.since }) }),
        muted: messages.mutedSenders(),
      })),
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
