import { z } from 'zod';
import type { CommandRegistry } from '../commands/CommandRegistry';
import { notBuilt } from '../commands/notBuilt';
import { CommandError, type Caller, type CommandContext } from '../commands/types';
import { ASK_ANSWER_TEXT_MAX, ASK_MAX_SECONDS, ASK_MIN_SECONDS, AskError, type AskService, type InboxAskInput, type InboxAskResult, type InboxAskResultValue } from './askTypes';
import { postLink } from './inboxCommands';
import type { PostRate } from './postRate';
import { InboxError } from './types';

export { APP_MCP_TIMEOUT_MS, ASK_MAX_SECONDS, ASK_MIN_SECONDS, ASK_OPEN_PER_SESSION, ASK_RETURN_MARGIN_MS } from './askTypes';

/** The commands of `inbox_ask` (0043 sections 4.4 and 4.8): the schemas, and the registration with the handlers a builder fills. */

const askOption = z
  .object({
    id: z.string().regex(/^[a-z0-9_-]{1,32}$/).describe('Lower case letters, digits, hyphen and underscore'),
    label: z.string().min(1).max(60),
  })
  .strict();

export const inboxAskInput = z
  .object({
    question: z.string().min(1).max(140).describe('One line the user reads in the list and the notification'),
    details: z.string().max(8000).optional().describe('The longer description; plain text'),
    options: z.array(askOption).max(6).default([]).describe('Answers the user picks from; the result carries the id'),
    allowFreeText: z.boolean().optional().describe('Default: true when there are no options'),
    timeoutSeconds: z.number().int().min(ASK_MIN_SECONDS).max(ASK_MAX_SECONDS).default(600).describe('How long the call waits for the answer'),
    wait: z.boolean().default(true).describe('false returns at once; read the answer later with inbox_ask_result'),
    link: postLink.optional(),
  })
  .strict()
  .refine((value) => new Set(value.options.map((option) => option.id)).size === value.options.length, 'option ids must differ')
  .refine((value) => value.options.length > 0 || value.allowFreeText !== false, 'a question needs options or free text');

export type { InboxAskInput } from './askTypes';

export const inboxAskResultInput = z.object({ askId: z.string().min(1).max(64) }).strict();

export const inboxAnswerInput = z
  .object({ itemId: z.string().min(1).max(64), choice: z.string().regex(/^[a-z0-9_-]{1,32}$/).optional(), text: z.string().min(1).max(ASK_ANSWER_TEXT_MAX).optional() })
  .strict()
  .refine((value) => value.choice !== undefined || value.text !== undefined, 'an answer needs a choice or text');

export interface AskCommandHandlers {
  ask(input: InboxAskInput, ctx: CommandContext): Promise<InboxAskResult> | InboxAskResult;
  result(input: z.output<typeof inboxAskResultInput>, ctx: CommandContext): InboxAskResultValue;
  answer(input: z.output<typeof inboxAnswerInput>, ctx: CommandContext): unknown;
}

/** Until w-ask fills them, each handler answers `not_built`. */
export const NOT_BUILT_ASK_HANDLERS: AskCommandHandlers = {
  ask: () => notBuilt('inbox_ask'),
  result: () => notBuilt('inbox_ask_result'),
  answer: () => notBuilt('inbox_answer'),
};

/** Registers `inbox_ask` and `inbox_ask_result` (agent tools) and `inbox_answer` (the user's answer from the card). */
export function registerAskCommands(registry: CommandRegistry, handlers: AskCommandHandlers = NOT_BUILT_ASK_HANDLERS): () => void {
  const off = [
    registry.register({
      id: 'inbox_ask',
      title: 'Ask the user a question',
      description:
        'Asks the user a question through the inbox and, by default, waits for the answer. Give one line as the question and up to six options with a short id and a label, or allow free text. Returns the answer as { status: "answered", choice?, text? }; { status: "timeout" } when the wait ended first (the answer is announced later; read it with inbox_ask_result); { status: "queued" } with wait false; { status: "dismissed" } when the user withdrew the question. At most three questions of a session stay open. Use it when you cannot go on without the user; use inbox_post for updates.',
      input: inboxAskInput,
      ui: false,
      mcp: true,
      run: (input, ctx) => handlers.ask(input, ctx),
    }),
    registry.register({
      id: 'inbox_ask_result',
      title: 'Read the answer to a question',
      description:
        'Reads the answer to a question you asked with inbox_ask: { status: "answered" | "pending" | "dismissed" | "cancelled" }, with the choice or the text of the user. Call it when you are told that an inbox question was answered. A question of another session answers not_found.',
      input: inboxAskResultInput,
      ui: false,
      mcp: true,
      run: (input, ctx) => handlers.result(input, ctx),
    }),
    registry.register({
      id: 'inbox_answer',
      title: 'Answer an inbox question',
      description: 'Answers a question an agent asked with inbox_ask: an option id or free text. The user answers from the card of the item.',
      input: inboxAnswerInput,
      ui: {},
      mcp: false,
      mcpExempt: 'Only the user answers questions; an agent must not answer for the user.',
      run: (input, ctx) => handlers.answer(input, ctx),
    }),
  ];
  return () => off.forEach((unregister) => unregister());
}

// The handlers of w-ask (0043 section 5): the contract part above stays as the contracts step wrote it.

export interface AskHandlerDeps {
  readonly ask: AskService;
  /** Throws a `CommandError` when the node is not in the caller's folder: `not_found` for an unknown id, `out_of_scope` for a node elsewhere. */
  linkInScope(caller: Caller & { kind: 'mcp' }, nodeId: string): Promise<void> | void;
  /** The post rate that `inbox_post` takes from too (0043 section 7); the module passes the same object to both. */
  readonly rate?: PostRate;
}

/** Never aborted: the signal of a call whose caller cannot cancel. */
const NO_CANCEL = new AbortController().signal;

/**
 * Maps a service error to a command error (0043 section 14): `not_found` and `limit_reached` keep their names,
 * `invalid` becomes `invalid_input`, and `invalid_state` (a second answer, a withdrawn question) becomes `failed`
 * with the service's message. An inbox error of the item (an unknown link node) is invalid input.
 */
export function askCommandError(error: unknown): never {
  if (error instanceof AskError) {
    const code = error.code === 'invalid' ? 'invalid_input' : error.code === 'invalid_state' ? 'failed' : error.code;
    throw new CommandError(code, error.message);
  }
  if (error instanceof InboxError) throw new CommandError(error.code === 'not_found' ? 'not_found' : 'invalid_input', error.message);
  throw error;
}

function agentCaller(caller: Caller, tool: string): Caller & { kind: 'mcp' } {
  if (caller.kind !== 'mcp') throw new CommandError('invalid_input', `${tool} is for agent sessions; the user answers questions with inbox_answer`);
  return caller;
}

/** The handlers of `inbox_ask`, `inbox_ask_result` and `inbox_answer` over an `AskService`. */
export function createAskHandlers(deps: AskHandlerDeps): AskCommandHandlers {
  return {
    ask: async (input, ctx) => {
      const caller = agentCaller(ctx.caller, 'inbox_ask');
      if (input.link?.nodeId !== undefined) await deps.linkInScope(caller, input.link.nodeId);
      if (deps.rate?.take(caller.sessionId) === false) throw new CommandError('limit_reached', 'this session posted too many inbox items and questions in a short time; ask again later');
      const withCall: InboxAskInput = ctx.toolUseId === undefined ? input : { ...input, toolUseId: ctx.toolUseId };
      try {
        return await deps.ask.ask(caller, withCall, ctx.signal ?? NO_CANCEL);
      } catch (error) {
        // A question refused at the open-ask limit, or whose item the inbox refused, posted nothing, so it takes no place of the post rate.
        if ((error instanceof AskError && error.code === 'limit_reached') || error instanceof InboxError) deps.rate?.giveBack(caller.sessionId);
        return askCommandError(error);
      }
    },
    result: (input, ctx) => {
      const caller = agentCaller(ctx.caller, 'inbox_ask_result');
      try {
        return deps.ask.result(caller, input.askId);
      } catch (error) {
        return askCommandError(error);
      }
    },
    answer: (input) => {
      try {
        return deps.ask.answer(input.itemId, {
          ...(input.choice === undefined ? {} : { choice: input.choice }),
          ...(input.text === undefined ? {} : { text: input.text }),
        });
      } catch (error) {
        return askCommandError(error);
      }
    },
  };
}
