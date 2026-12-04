import { CommandError, type CommandContext, type CommandErrorCode } from '../commands/types';
import type { AccessCommandHandlers } from './accessCommands';
import type { AccessSettings } from './settings';
import { accessPathOf, AccessError, type AccessBroker, type AccessDecision, type AccessErrorCode, type AccessExpected } from './types';

export interface AccessHandlerDeps {
  readonly broker: AccessBroker;
  readonly settings: () => AccessSettings;
}

/** How a broker error reads as a command error (0043 section 14): `invalid_state` is a second decision or answer. */
const CODES: Readonly<Record<AccessErrorCode, CommandErrorCode>> = {
  not_found: 'not_found',
  invalid: 'invalid_input',
  refused: 'refused',
  limit_reached: 'limit_reached',
  invalid_state: 'failed',
};

async function mapped<T>(work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AccessError) throw new CommandError(CODES[error.code], error.message);
    throw error;
  }
}

const never = (): AbortSignal => new AbortController().signal;

/**
 * The handlers of the access commands (0043 sections 4.8 and 4.10). `access_request_result` reads the caller's own request
 * only and waits at most the profile's access wait; the other commands are the user's and reach no agent (`mcpExempt`).
 */
export function createAccessHandlers(deps: AccessHandlerDeps): AccessCommandHandlers {
  const { broker } = deps;
  return {
    requestResult: (input, ctx: CommandContext) => {
      const { caller } = ctx;
      if (caller.kind !== 'mcp') return Promise.reject(new CommandError('not_found', `no access request ${input.requestId}`));
      const waitSeconds = Math.min(input.waitSeconds, deps.settings().waitSeconds);
      return mapped(() => broker.result(caller, input.requestId, waitSeconds, ctx.signal ?? never()));
    },
    requestGet: (input) =>
      mapped(async () => {
        const record = broker.get(input.requestId);
        if (record === undefined) throw new AccessError('not_found', `no access request ${input.requestId}`);
        return { record, detail: await broker.detail(input.requestId) };
      }),
    decide: (input) => {
      const decision: AccessDecision = input.decision === 'deny' ? { deny: true, ...(input.message === undefined ? {} : { message: input.message }) } : { allow: input.decision };
      const expected: AccessExpected = {
        ...(input.expectedRevision === undefined ? {} : { revision: input.expectedRevision }),
        ...(input.expectedSha256 === undefined ? {} : { sha256: input.expectedSha256 }),
        ...(input.expectedDigest === undefined ? {} : { digest: input.expectedDigest }),
      };
      return mapped(() => broker.decide(input.requestId, decision, Object.keys(expected).length === 0 ? undefined : expected));
    },
    grantsList: (input) => broker.grants(input.sessionId),
    grantRevoke: ({ sessionId, action, targetId, path }) => {
      const held = broker.grants(sessionId).some((grant) => grant.action === action && grant.target.id === targetId && (path === undefined || accessPathOf(grant.target) === path));
      broker.revoke({ sessionId, action, targetId, ...(path === undefined ? {} : { path }) });
      return { revoked: held };
    },
  };
}
