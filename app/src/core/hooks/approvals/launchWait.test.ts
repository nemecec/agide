import { describe, expect, it } from 'vitest';
import { InMemoryHookEndpoint } from '../InMemoryHookEndpoint';
import { withLaunchWaits } from './launchWait';

function setup() {
  const endpoint = new InMemoryHookEndpoint();
  const calls: string[] = [];
  const view = withLaunchWaits(endpoint, { launched: (id) => calls.push(`launched ${id}`), forget: (id) => calls.push(`forget ${id}`) });
  return { endpoint, view, calls };
}

describe('withLaunchWaits', () => {
  it('records the wait of a launch when the session service grants its hook token, and forgets it at the revoke', async () => {
    const { endpoint, view, calls } = setup();
    const grant = view.grant('s1');
    expect(calls, 'the grant of a launch').toEqual(['launched s1']);
    const accepted = await endpoint.receive({ sessionId: 's1', token: grant.token, body: JSON.stringify({ session_id: 's1', hook_event_name: 'Stop' }) });
    expect(accepted.status, 'the grant reaches the endpoint').toBe(200);
    view.revoke('s1');
    expect(calls, 'the revoke').toEqual(['launched s1', 'forget s1']);
    expect((await endpoint.receive({ sessionId: 's1', token: grant.token, body: '{}' })).status, 'the revoke reaches the endpoint').toBe(401);
  });

  it('passes subscriptions and contributors to the endpoint', async () => {
    const { endpoint, view } = setup();
    const seen: string[] = [];
    const off = view.subscribe((request) => seen.push(request.event));
    const context = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'a note' } } as const;
    const offContributor = view.addContributor({ id: 'c', events: ['UserPromptSubmit'], reply: () => context });
    const { token } = endpoint.grant('s2');
    const result = await endpoint.receive({ sessionId: 's2', token, body: JSON.stringify({ session_id: 's2', hook_event_name: 'UserPromptSubmit', prompt: 'go' }) });
    expect([seen, result.reply], 'the listener and the contributor').toEqual([['UserPromptSubmit'], context]);
    off();
    offContributor();
  });
});
