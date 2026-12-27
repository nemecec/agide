// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { coordCall, failureText, readLeases, readMessages, readMuted, readMutedAssistant, readResources, readSettings } from './coordCommands';
import { installCoord } from './testing/installCoord';
import { ASSISTANT_SENDER_REASON } from '../../../core/coord/settings';

afterEach(() => {
  document.body.replaceChildren();
});

describe('the answers of the commands', () => {
  it('reads a list or an object that holds it, and nothing else', () => {
    expect(readResources([{ a: 1 }]), 'a list').toEqual([{ a: 1 }]);
    expect(readResources({ resources: [{ a: 2 }] }), 'wrapped').toEqual([{ a: 2 }]);
    expect(readResources('no'), 'something else').toEqual([]);
    expect(readLeases({ leases: [1] }), 'leases').toEqual([1]);
    expect(readMessages({ messages: [2] }), 'messages').toEqual([2]);
    expect(readMessages([3]), 'a bare list of messages').toEqual([3]);
    expect(readMuted({ messages: [], muted: ['s1', 3] }), 'the muted senders that are ids').toEqual(['s1']);
    expect(readMuted([]), 'a bare list names no mutes').toEqual([]);
    expect(readMuted({ messages: [] }), 'no muted key').toEqual([]);
    expect(readMutedAssistant({ messages: [], muted: ['s1'], mutedAssistant: 's1' }), 'the muted assistant').toBe('s1');
    for (const answer of [{ messages: [], muted: ['s1'] }, { mutedAssistant: 3 }, [], null]) expect(readMutedAssistant(answer), `no muted assistant in ${JSON.stringify(answer)}`).toBeUndefined();
    expect(readSettings({ settings: { waitSeconds: 1, messages: {}, trustedSenders: [] } }), 'wrapped settings').toEqual({ waitSeconds: 1, messages: {}, trustedSenders: [] });
    expect(readSettings({ waitSeconds: 1, messages: null, trustedSenders: [] }), 'no messages object').toBeUndefined();
    expect(readSettings(null), 'nothing').toBeUndefined();
  });

  it('words each failure by its code and keeps ids and handler text out', async () => {
    const failed = (code: string, message: string) => ({ ok: false as const, code, message });
    expect(failureText(failed('not_found', 'no lease lease_1 of yours')), 'a missing lease').toBe('That lease or resource no longer exists.');
    expect(failureText(failed('not_found', 'no lease lease_1 of yours'), 'That lease already ended.'), 'the view’s own words').toBe('That lease already ended.');
    expect(failureText(failed('refused', "resource_lease_revoke is the user's; an agent cannot call it")), 'refused').toBe('The lease or resource may have changed since you opened it. Read its current state before deciding.');
    expect(failureText(failed('invalid_input', 'Invalid input')), 'invalid').toBe('Agide did not accept these values.');
    expect(failureText(failed('out_of_scope', 'lease_1')), 'out of scope').toBe('That lease or resource is outside this profile.');
    expect(failureText(failed('limit_reached', 'x')), 'a limit').toBe('Agide has reached a limit for this. End a lease or remove a resource first.');
    expect(failureText(failed('failed', 'SQLITE_BUSY')), 'failed').toBe('Agide could not do this. Try again; the app log has the details.');
    expect(failureText(failed('something new', 'x')), 'an unknown code').toBe('Agide could not do this. Try again; the app log has the details.');
    expect(failureText({ ...failed('refused', 'x'), reason: ASSISTANT_SENDER_REASON }), 'a refusal with a reason of its own').toBe('The assistant cannot be a trusted sender. Remove it from the trusted senders in the coordination settings.');
    expect(failureText({ ...failed('refused', 'x'), reason: 'conflict' }), 'a reason without words').toBe('The lease or resource may have changed since you opened it. Read its current state before deciding.');
    const installed = installCoord();
    installed.api.respond('unknown_command', () => installed.coord.invoke('unknown_command', {}));
    expect(await coordCall('unknown_command'), 'a failure passes through').toMatchObject({ ok: false, code: 'not_found', message: 'no command unknown_command' });
  });
});
