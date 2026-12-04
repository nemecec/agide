import type { Unsubscribe } from '../../events/EventBus';
import { PERMISSION_REQUEST_CLOSED } from '../../session/status';
import type { HookApproval, HookEndpoint, HookRequest } from '../types';

/**
 * The hook endpoint as the session service sees it: the authenticated requests of the endpoint, and after a held
 * request closed without `PostToolUse` or `Stop`, one request made by the app whose payload names the close signal
 * (`PERMISSION_REQUEST_CLOSED`). The session service passes it through its status machine and as `session.hook` to
 * the hook mapper, in order with the session's other hooks. The event of that request is `PermissionRequest`, the
 * event it closes, since the service takes only the events of the `http` transport; the payload carries the signal.
 */
export function withCloseSignals(endpoint: HookEndpoint, broker: { onDismissed(listener: (approval: HookApproval) => void): Unsubscribe }, now: () => Date = () => new Date()): HookEndpoint {
  return {
    grant: (sessionId, hostHeader) => endpoint.grant(sessionId, hostHeader),
    revoke: (sessionId) => endpoint.revoke(sessionId),
    addContributor: (contributor) => endpoint.addContributor(contributor),
    subscribe(listener) {
      const offRequests = endpoint.subscribe(listener);
      const offClosed = broker.onDismissed((approval) => listener(closeRequest(approval, now())));
      return () => {
        offRequests();
        offClosed();
      };
    },
  };
}

export function closeRequest(approval: HookApproval, at: Date): HookRequest {
  return {
    sessionId: approval.sessionId,
    event: 'PermissionRequest',
    payload: { hook_event_name: PERMISSION_REQUEST_CLOSED, session_id: approval.sessionId, agide_approval: { itemId: approval.itemId, toolName: approval.toolName, requestHash: approval.requestHash } },
    receivedAt: at.toISOString(),
    signal: AbortSignal.abort(),
  };
}
