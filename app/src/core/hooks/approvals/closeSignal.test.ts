import { describe, expect, it } from 'vitest';
import { PERMISSION_REQUEST_CLOSED } from '../../session/status';
import { InMemoryHookEndpoint } from '../InMemoryHookEndpoint';
import type { HookApproval, HookRequest } from '../types';
import { closeRequest, withCloseSignals } from './closeSignal';

const approval: HookApproval = { itemId: 'item-1', sessionId: 's1', toolName: 'Bash', requestHash: 'h1', state: 'closed', openedAt: 'a', expiresAt: 'b' };

function setup() {
  const endpoint = new InMemoryHookEndpoint();
  const dismissed = new Set<(approval: HookApproval) => void>();
  const broker = {
    onDismissed: (listener: (approval: HookApproval) => void) => {
      dismissed.add(listener);
      return () => dismissed.delete(listener);
    },
  };
  const view = withCloseSignals(endpoint, broker, () => new Date('2026-12-04T10:00:00Z'));
  return { endpoint, view, dismiss: () => dismissed.forEach((listener) => listener(approval)), dismissed };
}

describe('the close signal', () => {
  it('passes the requests of the endpoint and one app request per refusal in the terminal', async () => {
    const { endpoint, view, dismiss } = setup();
    const seen: HookRequest[] = [];
    view.subscribe((request) => seen.push(request));
    const { token } = view.grant('s1');
    await endpoint.receive({ sessionId: 's1', token, body: JSON.stringify({ hook_event_name: 'Stop', session_id: 's1' }) });
    dismiss();
    expect(seen.map((request) => [request.event, request.payload['hook_event_name']]), 'the Stop, then the close').toEqual([
      ['Stop', 'Stop'],
      ['PermissionRequest', PERMISSION_REQUEST_CLOSED],
    ]);
    expect(seen[1]?.payload['agide_approval'], 'names the approval item and no text of the request').toEqual({ itemId: 'item-1', toolName: 'Bash', requestHash: 'h1' });
  });

  it('stops both feeds on unsubscribe', () => {
    const { view, dismiss, dismissed } = setup();
    const seen: HookRequest[] = [];
    const off = view.subscribe((request) => seen.push(request));
    off();
    dismiss();
    expect([seen, dismissed.size], 'nothing after unsubscribe').toEqual([[], 0]);
  });

  it('makes a request whose signal is aborted, so no contributor waits on it', () => {
    const request = closeRequest(approval, new Date('2026-12-04T10:00:00Z'));
    expect([request.sessionId, request.receivedAt, request.signal.aborted], 'session, time and an aborted signal').toEqual(['s1', '2026-12-04T10:00:00.000Z', true]);
  });

  it('delegates grant and revoke to the endpoint', async () => {
    const { endpoint, view } = setup();
    const { token } = view.grant('s1');
    view.revoke('s1');
    const result = await endpoint.receive({ sessionId: 's1', token, body: '{"hook_event_name":"Stop","session_id":"s1"}' });
    expect(result.status, 'the revoked token is refused').toBe(401);
  });
});
