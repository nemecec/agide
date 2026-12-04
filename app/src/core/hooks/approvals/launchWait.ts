import type { SessionId } from '../../session/types';
import type { HookEndpoint } from '../types';

/**
 * The hook endpoint as the session service sees it, with the grant of each launch reported to the approval broker.
 * `PtySessionService` reads the hook settings and grants the session's token in the same synchronous step of a
 * launch, so the wait the broker records at the grant is the one whose entry timeout the launch writes into the
 * session's settings file.
 */
export function withLaunchWaits(endpoint: HookEndpoint, broker: { launched(sessionId: SessionId): void; forget(sessionId: SessionId): void }): HookEndpoint {
  return {
    grant: (sessionId, hostHeader) => {
      const grant = endpoint.grant(sessionId, hostHeader);
      broker.launched(sessionId);
      return grant;
    },
    revoke: (sessionId) => {
      endpoint.revoke(sessionId);
      broker.forget(sessionId);
    },
    addContributor: (contributor) => endpoint.addContributor(contributor),
    subscribe: (listener) => endpoint.subscribe(listener),
  };
}
