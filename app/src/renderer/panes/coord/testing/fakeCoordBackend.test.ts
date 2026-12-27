import { describe, expect, it } from 'vitest';
import { builtinDefinition } from '../../../../core/coord/builtins';
import { createFakeCoord, definition, heldLease } from './fakeCoordBackend';

const desktop = definition({ id: 'e2e-desktop', title: 'E2E desktop', kind: 'exclusive', rank: 0 });
const device = definition({ id: 'device', title: 'Device', kind: 'exclusive', rank: 1 });
const value = (result: unknown): any => (result as { ok: true; value: unknown }).value;

describe('the stand-in follows the rules of the real handlers that the views show', () => {
  it('refuses a second request while the user waits, a wait while the user holds, and a fifth lease', () => {
    const coord = createFakeCoord({ definitions: [desktop, device], leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] })] });
    const ask = (resourceId: string) => value(coord.invoke('resource_acquire', { parts: [{ resourceId, amount: 1 }], reason: 'r', waitSeconds: 0 }));
    expect(ask('e2e-desktop').status, 'queued behind the holder').toBe('queued');
    expect(ask('device'), 'a second request while waiting').toMatchObject({ status: 'refused', reason: 'limit' });
    const holding = createFakeCoord({ definitions: [desktop, device], leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] }), { ...heldLease({ parts: [{ resourceId: 'device', amount: 1 }] }), holder: { kind: 'user' } }] });
    expect(value(holding.invoke('resource_acquire', { parts: [{ resourceId: 'e2e-desktop', amount: 1 }], reason: 'r', waitSeconds: 0 })), 'no wait while holding').toMatchObject({ status: 'refused', reason: 'held' });
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const full = createFakeCoord({ definitions: ids.map((id, rank) => definition({ id, title: id, kind: 'exclusive', rank })), leases: ids.slice(0, 4).map((id) => ({ ...heldLease({ parts: [{ resourceId: id, amount: 1 }] }), holder: { kind: 'user' as const } })) });
    expect(value(full.invoke('resource_acquire', { parts: [{ resourceId: 'e', amount: 1 }], reason: 'r', waitSeconds: 0 })), 'a fifth lease').toMatchObject({ status: 'refused', reason: 'limit' });
  });

  it('refuses an existing id, restores a built-in from its id, and keeps a built-in’s measure', () => {
    const coord = createFakeCoord({ definitions: [desktop, builtinDefinition('disk-home', '/home/u', 1)], homeDir: '/home/u' });
    const again = coord.invoke('resource_define', { definition: { id: 'e2e-desktop', title: 'Again', kind: 'exclusive' } });
    expect(again, 'an existing id').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const docker = coord.invoke('resource_define', { definition: { id: 'docker-disk', title: 'Mine', kind: 'counted', unit: 'MiB', measure: { source: 'docker-disk', limitMiB: 1024 } } });
    expect(value(docker), 'the built-in with the user’s limit').toMatchObject({ id: 'docker-disk', builtin: true, measure: { source: 'docker-disk', limitMiB: 1024 } });
    expect(value(docker).title, 'the built-in keeps its title').not.toBe('Mine');
    expect(coord.invoke('resource_update', { resourceId: 'disk-home', changes: { measure: { source: 'none' } } }), 'the measure stays').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(coord.invoke('resource_update', { resourceId: 'disk-home', changes: { capacity: 5 } }), 'no capacity').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('answers the messages with the muted senders and merges the settings it is given', () => {
    const coord = createFakeCoord({ muted: ['s1'], settings: { waitSeconds: 30, messages: { retentionDays: 3 } } });
    expect(value(coord.invoke('message_list', {})), 'messages and mutes').toEqual({ messages: [], muted: ['s1'] });
    coord.invoke('coord_settings_set', { messages: { enabled: false } });
    expect(value(coord.invoke('coord_settings', {})).settings, 'merged per key').toMatchObject({ waitSeconds: 30, messages: { retentionDays: 3, enabled: false } });
  });

  it('answers a mute with the sender and the state, and drops a trusted sender whose leaf is gone', () => {
    const coord = createFakeCoord({ leafExists: (leafId) => leafId !== 'gone' });
    expect(value(coord.invoke('message_mute_sender', { sessionId: 's1', muted: true })), 'the mute').toEqual({ sessionId: 's1', muted: true });
    const withAssistant = createFakeCoord({ assistants: ['old', 'new'], muted: ['s1', 'old'] });
    expect(value(withAssistant.invoke('message_list', {})), 'the mute of the assistant').toEqual({ messages: [], muted: ['s1', 'old', 'new'], mutedAssistant: 'old' });
    withAssistant.invoke('message_mute_sender', { sessionId: 'new', muted: false });
    expect(value(withAssistant.invoke('message_list', {})), 'the mute of the assistant taken back').toEqual({ messages: [], muted: ['s1'] });
    expect(value(coord.invoke('coord_settings_set', { trustedSenders: ['kept', 'gone'] })).settings.trustedSenders, 'the gone leaf dropped').toEqual(['kept']);
  });

  it('refuses a part above the most a lease may reserve', () => {
    const scratch = definition({ id: 'scratch', title: 'Scratch', kind: 'counted', unit: 'MiB', capacity: 4096, maxAmount: 1024, rank: 0 });
    const coord = createFakeCoord({ definitions: [scratch] });
    expect(value(coord.invoke('resource_acquire', { parts: [{ resourceId: 'scratch', amount: 2048 }], reason: 'r', waitSeconds: 0 })), 'too large').toMatchObject({ status: 'refused', reason: 'too_large' });
  });

  it('refuses the revoke of an ended lease, does not find a lease no longer kept, and answers a release of an ended own lease', () => {
    const held = heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] });
    const own = { ...heldLease({ parts: [{ resourceId: 'device', amount: 1 }] }), holder: { kind: 'user' as const } };
    const coord = createFakeCoord({ definitions: [desktop, device], leases: [held, own] });
    expect(coord.invoke('resource_lease_revoke', { leaseId: held.leaseId }).ok, 'the first revoke ends it').toBe(true);
    expect(coord.invoke('resource_lease_revoke', { leaseId: held.leaseId }), 'an ended lease').toMatchObject({ ok: false, error: { code: 'refused' } });
    coord.state.leases = coord.state.leases.filter((lease) => lease.leaseId !== held.leaseId);
    expect(coord.invoke('resource_lease_revoke', { leaseId: held.leaseId }), 'a lease no longer kept').toMatchObject({ ok: false, error: { code: 'not_found' } });
    coord.invoke('resource_release', { leaseId: own.leaseId });
    expect(value(coord.invoke('resource_release', { leaseId: own.leaseId })), 'the ended own lease').toMatchObject({ leaseId: own.leaseId, state: 'ended' });
  });

  it('numbers each resource’s queue from 1 and answers a move with the lease', () => {
    const waiting = (resourceId: string, sessionId: string, position: number) => ({ ...heldLease({ parts: [{ resourceId, amount: 1 }] }), holder: { kind: 'session' as const, sessionId }, state: 'queued' as const, position });
    const first = waiting('e2e-desktop', 's2', 1);
    const second = waiting('device', 's3', 2);
    const third = waiting('device', 's4', 3);
    const coord = createFakeCoord({
      definitions: [desktop, device],
      leases: [heldLease({ parts: [{ resourceId: 'e2e-desktop', amount: 1 }] }), heldLease({ parts: [{ resourceId: 'device', amount: 1 }] }), first, second, third],
    });
    const queues = () => value(coord.invoke('resource_list', {})).resources.map((view: any) => view.queue.map((entry: any) => [entry.leaseId, entry.position]));
    expect(queues(), 'each queue from 1').toEqual([[[first.leaseId, 1]], [[second.leaseId, 1], [third.leaseId, 2]]]);
    expect(value(coord.invoke('resource_queue_move', { leaseId: third.leaseId })), 'the moved lease').toMatchObject({ leaseId: third.leaseId, state: 'queued' });
    expect(queues()[1], 'the moved request is the head').toEqual([[third.leaseId, 1], [second.leaseId, 2]]);
    expect(coord.invoke('resource_queue_move', { leaseId: 'lease_unknown' }), 'an unknown lease').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(coord.invoke('resource_queue_move', { leaseId: coord.state.leases[0]!.leaseId }), 'a lease that does not wait').toMatchObject({ ok: false, error: { code: 'refused' } });
  });

  it('answers the definition, the removed id and the order, takes some of the ids, and keeps a built-in’s title', () => {
    const coord = createFakeCoord({ definitions: [desktop, device, builtinDefinition('disk-home', '/home/u', 2)] });
    expect(value(coord.invoke('resource_set_paused', { resourceId: 'device', paused: true })), 'the paused definition').toMatchObject({ id: 'device', paused: true });
    expect(value(coord.invoke('resource_reorder', { resourceIds: ['disk-home'] })).resources.map((one: any) => one.id), 'the named id first, the rest in order').toEqual(['disk-home', 'e2e-desktop', 'device']);
    expect(coord.invoke('resource_reorder', { resourceIds: ['nope'] }), 'an unknown id').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(value(coord.invoke('resource_delete', { resourceId: 'device' })), 'the removed id').toEqual({ removed: 'device' });
    expect(coord.invoke('resource_update', { resourceId: 'disk-home', changes: { title: 'Mine' } }), 'a built-in keeps its title').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });
});
