import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../../commands/CommandRegistry';
import type { Caller } from '../../commands/types';
import { InMemoryNoticeDelivery } from '../../inbox/delivery/InMemoryNoticeDelivery';
import { SqliteTreeService } from '../../tree/SqliteTreeService';
import { registerCoordCommands } from '../commands';
import { FakeClock, FakeCoordWorld, FakeMeasurer, settle } from '../fakes';
import { ASSISTANT_SENDER_REASON, DEFAULT_COORD_SETTINGS, resolveCoordSettings, type CoordSettings, type CoordSettingsInput } from '../settings';
import { LEASE_COMMANDS } from '../commands';
import { builtinDefinition } from '../builtins';
import { DISK_HOME_FLOOR_MIB, DOCKER_DISK_LIMIT_MIB, QUEUED_NOTE, noReadingNote, type AcquireResult, type CoordEvent, type Lease, type ResourceDefinition } from '../types';
import { createLeaseHandlers } from './createLeaseHandlers';
import { SqliteResourceStore } from './SqliteResourceStore';
import { coordDatabase, sessionLeaseService } from './testing';

const ui: Caller = { kind: 'ui' };
const mcp = (sessionId: string, folderId = 'root'): Caller => ({ kind: 'mcp', sessionId, folderId });

function setup() {
  const db = coordDatabase();
  const tree = new SqliteTreeService(db);
  const clock = new FakeClock();
  const world = new FakeCoordWorld(clock);
  const measurer = new FakeMeasurer(clock);
  const settings = { ...DEFAULT_COORD_SETTINGS };
  const resources = new SqliteResourceStore(db, { homeDir: '/home/u', now: () => clock.now(), isFolder: (id) => tree.get(id)?.kind === 'folder' });
  const leases = sessionLeaseService({ clock, settings: () => settings, world, resources, measurer, delivery: new InMemoryNoticeDelivery(world), db });
  resources.subscribe((event) => {
    if (event.type === 'removed') leases.resourceRemoved(event.resourceId);
  });
  measurer.set('disk-home', 50_000);
  const profile: { stored: CoordSettingsInput | undefined; writes: CoordSettingsInput[] } = { stored: undefined, writes: [] };
  const events: CoordEvent[] = [];
  const leaves = new Set(['leaf-a', 'leaf-b']);
  const deps = {
    leases,
    resources,
    settings: () => resolveCoordSettings(profile.stored),
    profileSettings: {
      stored: () => profile.stored,
      write: (next: CoordSettingsInput) => {
        profile.writes.push(next);
        profile.stored = next;
      },
    },
    leafExists: (leafId: string) => leaves.has(leafId),
    isAssistantLeaf: (leafId: string) => ['live-assistant', 'former-assistant', 'deleted-assistant'].includes(leafId),
    homeDir: '/home/u',
    emit: (event: CoordEvent) => events.push(event),
  };
  const registry = new CommandRegistry();
  registerCoordCommands(registry, createLeaseHandlers(deps));
  for (const id of ['s1', 's2']) world.add(id, { status: 'busy' });
  resources.define({ id: 'desktop', title: 'E2E desktop', kind: 'exclusive' });
  const invoke = async (id: string, input: unknown, caller: Caller = ui) => registry.invoke(id, input, caller);
  const value = async <T>(id: string, input: unknown, caller: Caller = ui): Promise<T> => {
    const result = await invoke(id, input, caller);
    if (!result.ok) throw new Error(`${id}: ${result.error.code} ${result.error.message}`);
    return result.value as T;
  };
  const acquire = (sessionId: string, resourceId = 'desktop') => value<AcquireResult>('resource_acquire', { parts: [{ resourceId }], reason: `work of ${sessionId}`, waitSeconds: 0 }, mcp(sessionId));
  return { db, tree, clock, world, measurer, settings, resources, leases, registry, invoke, value, acquire, deps, profile, events, leaves };
}

const leaseOf = (result: AcquireResult): Lease => (result as { lease: Lease }).lease;

describe('the lease handlers (coordinates: the commands of 0050 section 5.8)', () => {
  it('resource_list answers the resources of an agent, and for the user each queue and the sessions of the chips', async () => {
    const h = setup();
    await h.acquire('s1');
    const waiting = leaseOf(await h.acquire('s2'));
    const agent = await h.value<{ resources: { definition: { id: string }; queue?: unknown }[]; sessions?: unknown }>('resource_list', {}, mcp('s1'));
    expect(agent.resources.map((view) => view.definition.id), 'the resources in scope').toEqual(['disk-home', 'app-agents', 'desktop']);
    expect([agent.resources[2]?.queue, agent.sessions], 'no queue and no sessions for an agent').toEqual([undefined, undefined]);
    const user = await h.value<{ resources: { definition: { id: string }; queue: { leaseId: string; position: number }[] }[]; sessions: unknown[] }>('resource_list', {});
    expect(user.resources[2]?.queue.map((entry) => [entry.leaseId, entry.position]), 'the queue of the desktop').toEqual([[waiting.leaseId, 1]]);
    expect(user.sessions, 'a holder and a waiter').toHaveLength(2);
  });

  it('resource_acquire, resource_lease_status, resource_renew and resource_release act on the caller own leases', async () => {
    const h = setup();
    const granted = await h.acquire('s1', 'disk-home');
    expect(granted.status, 'granted').toBe('granted');
    const leaseId = leaseOf(granted).leaseId;
    expect((await h.value<Lease>('resource_lease_status', { leaseId }, mcp('s1'))).state, 'held').toBe('held');
    expect(await h.invoke('resource_lease_status', { leaseId }, mcp('s2')), 'another session').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect((await h.value<Lease>('resource_renew', { leaseId, minutes: 60, reportedUse: 10 }, mcp('s1'))).reportedUse, 'the use').toBe(10);
    expect(await h.invoke('resource_renew', { leaseId }, mcp('s2')), 'another session cannot renew').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await h.invoke('resource_release', { leaseId }, mcp('s2')), 'nor release').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect((await h.value<Lease>('resource_release', { leaseId }, mcp('s1'))).endReason, 'released').toBe('released');
  });

  it('resource_acquire answers the refusals of the service and maps its errors', async () => {
    const h = setup();
    expect(await h.value('resource_acquire', { parts: [{ resourceId: 'app-agents' }], reason: 'x', waitSeconds: 0 }, mcp('s1')), 'read only').toMatchObject({ status: 'refused', reason: 'read_only' });
    expect(await h.invoke('resource_acquire', { parts: [{ resourceId: 'nope' }], reason: 'x', waitSeconds: 0 }, mcp('s1')), 'unknown').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await h.invoke('resource_acquire', { parts: [{ resourceId: 'desktop' }], reason: '' }, mcp('s1')), 'the schema').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  });

  it('resource_acquire says that a request for a resource with no reading waits for the reading', async () => {
    const h = setup();
    h.measurer.clear('disk-home');
    const waiting = await h.value<AcquireResult>('resource_acquire', { parts: [{ resourceId: 'disk-home', amount: 1024 }], reason: 'build', waitSeconds: 0 }, mcp('s1'));
    expect(waiting, 'queued with the note').toMatchObject({ status: 'queued', note: noReadingNote('disk-home') });
    expect(noReadingNote('disk-home'), 'the words').toMatch(/^disk-home has no reading yet; the request waits until it has one\./);
    await h.acquire('s2');
    h.world.add('s3', { status: 'busy' });
    expect(await h.acquire('s3'), 'behind a holder: the usual note').toMatchObject({ status: 'queued', note: QUEUED_NOTE });
  });

  it('holds an app run that asks for a resource with no reading until the reading comes', async () => {
    const h = setup();
    h.measurer.clear('disk-home');
    let granted = false;
    void h.leases.app.acquire('review-check', 'run-1', [{ resourceId: 'disk-home', amount: 1024 }], new AbortController().signal).then(() => (granted = true));
    await h.clock.advance(60_000);
    expect(granted, 'no reading, no grant').toBe(false);
    h.measurer.set('disk-home', 50_000);
    await h.clock.advance(60_000);
    expect(granted, 'granted after the reading').toBe(true);
  });

  it('resource_define of a built-in id keeps the built-in measure when the input names another source', async () => {
    const h = setup();
    const docker = await h.value<{ builtin: boolean; measure: unknown }>('resource_define', { definition: { id: 'docker-disk', title: 'Docker', kind: 'counted', unit: 'MiB', capacity: 5, measure: { source: 'none' } } });
    expect([docker.builtin, docker.measure], 'the built-in measure').toEqual([true, { source: 'docker-disk', limitMiB: DOCKER_DISK_LIMIT_MIB }]);
  });

  it('resource_acquire from the user holds the resource for the user (Hold for me), which the user releases', async () => {
    const h = setup();
    const held = await h.value<AcquireResult>('resource_acquire', { parts: [{ resourceId: 'desktop' }], reason: 'I use the desktop' });
    expect(leaseOf(held).holder, 'the user').toEqual({ kind: 'user' });
    expect(leaseOf(held).expiresAt, 'no expiry').toBeUndefined();
    expect((await h.value<Lease>('resource_release', { leaseId: leaseOf(held).leaseId })).state, 'released').toBe('ended');
    const timed = await h.value<AcquireResult>('resource_acquire', { parts: [{ resourceId: 'desktop' }], reason: 'a short run', minutes: 5, waitSeconds: 0 }, mcp('s1'));
    expect(leaseOf(timed).expiresAt, 'the hold the agent asked for').toBe(new Date(h.clock.now().getTime() + 5 * 60_000).toISOString());
  });

  it("resource_lease_revoke and resource_queue_move act on any holder's lease for the user", async () => {
    const h = setup();
    const held = leaseOf(await h.acquire('s1'));
    const waiting = leaseOf(await h.acquire('s2'));
    const moved = await h.value<Lease>('resource_queue_move', { leaseId: waiting.leaseId });
    expect([moved.leaseId, moved.position], 'the moved request').toEqual([waiting.leaseId, 1]);
    const revoked = await h.value<Lease>('resource_lease_revoke', { leaseId: held.leaseId, message: 'I need it' });
    expect([revoked.endReason, revoked.userMessage], 'ended by the user with the message').toEqual(['user', 'I need it']);
  });

  it('resource_set_paused stores the pause and stops grants', async () => {
    const h = setup();
    const paused = await h.value<{ paused: boolean }>('resource_set_paused', { resourceId: 'desktop', paused: true });
    expect(paused.paused, 'the stored definition').toBe(true);
    expect(await h.acquire('s1'), 'refused').toMatchObject({ status: 'refused', reason: 'paused' });
    await h.value('resource_set_paused', { resourceId: 'desktop', paused: false });
    expect((await h.acquire('s1')).status, 'granted after the resume').toBe('granted');
  });

  it('resource_set_paused frees a request held back by the pause at the resume, with no wait for the sweep', async () => {
    const h = setup();
    await h.value('resource_set_paused', { resourceId: 'desktop', paused: true });
    let granted = false;
    void h.leases.app.acquire('review-check', 'run-1', [{ resourceId: 'desktop', amount: 1 }], new AbortController().signal).then(() => (granted = true));
    await settle();
    expect(granted, 'the run waits while the resource is paused').toBe(false);
    await h.value('resource_set_paused', { resourceId: 'desktop', paused: false });
    await settle();
    expect(granted, 'granted at the resume itself; the clock did not move').toBe(true);
  });

  it('resource_define, resource_update, resource_reorder and resource_delete edit the definitions, and a delete ends the leases at once', async () => {
    const h = setup();
    const defined = await h.value<{ id: string; rank: number }>('resource_define', { definition: { id: 'runs', title: 'Container runs', kind: 'counted', unit: 'count', capacity: 2 } });
    expect([defined.id, defined.rank], 'appended').toEqual(['runs', 3]);
    expect(await h.invoke('resource_define', { definition: { id: 'runs', title: 'Again', kind: 'exclusive' } }), 'a taken id').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect((await h.value<{ capacity: number }>('resource_update', { resourceId: 'runs', changes: { capacity: 4 } })).capacity, 'updated').toBe(4);
    expect(await h.invoke('resource_update', { resourceId: 'runs', changes: { defaultHoldMinutes: 500 } }), 'checked as a whole').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    const order = await h.value<{ resources: { id: string }[] }>('resource_reorder', { resourceIds: ['runs'] });
    expect(order.resources.map((definition) => definition.id), 'runs first').toEqual(['runs', 'disk-home', 'app-agents', 'desktop']);
    const held = leaseOf(await h.acquire('s1'));
    expect(await h.value('resource_delete', { resourceId: 'desktop' }), 'removed').toEqual({ removed: 'desktop' });
    const log = await h.value<{ leases: Lease[] }>('coord_lease_log', { limit: 10 });
    expect(log.leases.map((lease) => [lease.leaseId, lease.endReason]), 'its lease ended in the same step').toEqual([[held.leaseId, 'resource_removed']]);
    expect(await h.invoke('resource_delete', { resourceId: 'desktop' }), 'gone').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('coord_lease_log answers the ended leases, newest first', async () => {
    const h = setup();
    const first = leaseOf(await h.acquire('s1'));
    await h.value('resource_release', { leaseId: first.leaseId }, mcp('s1'));
    await h.clock.advance(1000);
    const second = leaseOf(await h.acquire('s2'));
    const secondEnded = await h.value<Lease>('resource_release', { leaseId: second.leaseId }, mcp('s2'));
    const log = await h.value<{ leases: Lease[] }>('coord_lease_log', { limit: 10 });
    expect(log.leases.map((lease) => lease.leaseId), 'newest first').toEqual([second.leaseId, first.leaseId]);
    expect((await h.value<{ leases: Lease[] }>('coord_lease_log', { limit: 1 })).leases, 'the limit').toHaveLength(1);
    expect((await h.value<{ leases: Lease[] }>('coord_lease_log', { limit: 10, since: secondEnded.endedAt })).leases.map((lease) => lease.leaseId), 'since the second end').toEqual([second.leaseId]);
  });

  it("refuses an agent every command of the user's in the handler itself", async () => {
    const h = setup();
    const handlers = createLeaseHandlers(h.deps);
    const userOnly = Object.entries(LEASE_COMMANDS)
      .filter(([, spec]) => !spec.mcp)
      .map(([id]) => id as keyof typeof handlers);
    expect(userOnly.sort(), 'the commands of the user').toEqual(['coord_lease_log', 'coord_settings', 'coord_settings_set', 'resource_define', 'resource_delete', 'resource_lease_revoke', 'resource_queue_move', 'resource_reorder', 'resource_set_builtin', 'resource_set_paused', 'resource_update']);
    const held = leaseOf(await h.acquire('s1'));
    const inputs: Record<string, unknown> = {
      coord_lease_log: { limit: 10 },
      resource_define: { definition: { id: 'x', title: 'X', kind: 'exclusive', measure: { source: 'none' }, defaultHoldMinutes: 30, maxHoldMinutes: 120, idleReleaseMinutes: 5, yieldGraceMinutes: 2, folderId: null } },
      resource_delete: { resourceId: 'desktop' },
      resource_lease_revoke: { leaseId: held.leaseId },
      resource_queue_move: { leaseId: held.leaseId },
      resource_reorder: { resourceIds: ['desktop'] },
      resource_set_paused: { resourceId: 'desktop', paused: true },
      resource_update: { resourceId: 'desktop', changes: { title: 'Mine' } },
      resource_set_builtin: { resourceId: 'disk-home', on: false },
      coord_settings: {},
      coord_settings_set: { waitAlertMinutes: 1 },
    };
    for (const id of userOnly) {
      expect(() => (handlers[id] as (input: unknown, ctx: { caller: Caller }) => unknown)(inputs[id], { caller: mcp('s1') }), `${id} refuses an agent`).toThrow(/is the user's/);
    }
    expect((await h.value<Lease>('resource_lease_status', { leaseId: held.leaseId }, mcp('s1'))).state, 'the lease is untouched').toBe('held');
    expect(h.resources.get('desktop')?.title, 'the definition is untouched').toBe('E2E desktop');
    expect(h.resources.get('disk-home'), 'the built-in is still on').toBeDefined();
    expect([h.profile.writes, h.events], 'no settings written or announced').toEqual([[], []]);
  });
});

describe('resource_set_builtin (coordinates: the built-ins of 0050 sections 5.2 and 5.11)', () => {
  it('switches a built-in off and on again with its defaults at the end of the order, so a changed floor is lost', async () => {
    const h = setup();
    await h.value('resource_update', { resourceId: 'disk-home', changes: { measure: { source: 'disk', folder: '/home/u', floorMiB: 9000 }, maxAmount: 100 } });
    expect(await h.value('resource_set_builtin', { resourceId: 'disk-home', on: false }), 'off answers as a delete').toEqual({ removed: 'disk-home' });
    expect(h.resources.get('disk-home'), 'gone while off').toBeUndefined();
    const on = await h.value<ResourceDefinition>('resource_set_builtin', { resourceId: 'disk-home', on: true });
    expect(on, 'the defaults, last in the order').toEqual(builtinDefinition('disk-home', '/home/u', 3));
    expect(on.measure, 'the default floor of the home folder').toEqual({ source: 'disk', folder: '/home/u', floorMiB: DISK_HOME_FLOOR_MIB });
  });

  it('answers the stored definition when the built-in is on already, and off twice answers the same', async () => {
    const h = setup();
    await h.value('resource_update', { resourceId: 'disk-home', changes: { maxAmount: 100 } });
    const again = await h.value<ResourceDefinition>('resource_set_builtin', { resourceId: 'disk-home', on: true });
    expect([again.rank, again.maxAmount], 'the stored definition, unchanged').toEqual([0, 100]);
    expect(await h.value('resource_set_builtin', { resourceId: 'docker-disk', on: false }), 'off while off').toEqual({ removed: 'docker-disk' });
  });

  it('switches app-agents and docker-disk with their own measures', async () => {
    const h = setup();
    const docker = await h.value<ResourceDefinition>('resource_set_builtin', { resourceId: 'docker-disk', on: true });
    expect([docker.builtin, docker.measure, docker.rank], 'Docker disk on, last').toEqual([true, { source: 'docker-disk', limitMiB: DOCKER_DISK_LIMIT_MIB }, 3]);
    await h.value('resource_set_builtin', { resourceId: 'app-agents', on: false });
    expect(h.resources.list().map((definition) => definition.id), 'app-agents off').toEqual(['disk-home', 'desktop', 'docker-disk']);
    const agents = await h.value<ResourceDefinition>('resource_set_builtin', { resourceId: 'app-agents', on: true });
    expect([agents.measure, agents.rank], 'app-agents on again, last').toEqual([{ source: 'app-started' }, 4]);
  });

  it('ends a lease on a built-in switched off, and refuses an id that is not built in', async () => {
    const h = setup();
    const held = leaseOf(await h.acquire('s1', 'disk-home'));
    await h.value('resource_set_builtin', { resourceId: 'disk-home', on: false });
    expect((await h.value<Lease>('resource_lease_status', { leaseId: held.leaseId }, mcp('s1'))).endReason, 'the lease ended with its resource').toBe('resource_removed');
    expect(await h.invoke('resource_set_builtin', { resourceId: 'desktop', on: true }), 'a resource of the user').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await h.invoke('resource_set_builtin', { resourceId: 'desktop', on: false }), 'not deleted through the switch').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(h.resources.get('desktop'), 'the definition stays').toBeDefined();
  });
});

describe('coord_settings and coord_settings_set (coordinates: the settings of 0050 section 5.10)', () => {
  it('answers the resolved settings', async () => {
    const h = setup();
    h.profile.stored = { waitAlertMinutes: 30 };
    expect(await h.value('coord_settings', {}), 'the defaults filled in').toEqual({ settings: { ...DEFAULT_COORD_SETTINGS, waitAlertMinutes: 30 } });
  });

  it('merges one key and keeps the others, and answers the resolved settings', async () => {
    const h = setup();
    h.profile.stored = { waitAlertMinutes: 30, messages: { retentionDays: 3 } };
    const answer = await h.value<{ settings: CoordSettings }>('coord_settings_set', { diskPollSeconds: 20 });
    expect(h.profile.stored, 'the stored settings').toEqual({ waitAlertMinutes: 30, messages: { retentionDays: 3 }, diskPollSeconds: 20 });
    expect(answer.settings, 'resolved').toEqual({ ...DEFAULT_COORD_SETTINGS, waitAlertMinutes: 30, diskPollSeconds: 20, messages: { retentionDays: 3, enabled: true } });
  });

  it('merges messages per key, so messages.enabled alone keeps retentionDays', async () => {
    const h = setup();
    h.profile.stored = { messages: { retentionDays: 3 } };
    await h.value('coord_settings_set', { messages: { enabled: false } });
    expect(h.profile.stored?.messages, 'both keys').toEqual({ retentionDays: 3, enabled: false });
  });

  it('replaces the trusted senders and drops those whose leaf is gone', async () => {
    const h = setup();
    h.profile.stored = { trustedSenders: ['leaf-a'] };
    const answer = await h.value<{ settings: CoordSettings }>('coord_settings_set', { trustedSenders: ['leaf-b', 'leaf-gone'] });
    expect([h.profile.stored?.trustedSenders, answer.settings.trustedSenders], 'the list replaced, the gone leaf dropped').toEqual([['leaf-b'], ['leaf-b']]);
    h.leaves.delete('leaf-b');
    await h.value('coord_settings_set', { waitAlertMinutes: 5 });
    expect(h.profile.stored?.trustedSenders, 'dropped at a write of another key too').toEqual([]);
  });

  it('changes the choice for messages to started tasks, keeps the other keys and announces the key', async () => {
    const h = setup();
    h.profile.stored = { waitAlertMinutes: 30 };
    const answer = await h.value<{ settings: CoordSettings }>('coord_settings_set', { swarmMayMessageStartedTasks: 'allow' });
    expect(h.profile.stored, 'the choice stored beside the others').toEqual({ waitAlertMinutes: 30, swarmMayMessageStartedTasks: 'allow' });
    expect(answer.settings.swarmMayMessageStartedTasks, 'resolved').toBe('allow');
    expect(h.events, 'the key is announced, with no value').toEqual([{ type: 'coord.settings_changed', keys: ['swarmMayMessageStartedTasks'] }]);
    await h.value('coord_settings_set', { swarmMayMessageStartedTasks: 'allow' });
    expect(h.events.length, 'the same choice again announces nothing').toBe(1);
  });

  it('answers invalid_input for a value out of bounds and stores nothing', async () => {
    const h = setup();
    h.profile.stored = { waitAlertMinutes: 30 };
    for (const input of [{ swarmMayMessageStartedTasks: 'sometimes' }, { waitSeconds: 116 }, { diskPollSeconds: 0 }, { messages: { retentionDays: 0 } }, { waitAlertMinutes: 2, claimSeconds: 1 }, { unknown: 1 }]) {
      expect(await h.invoke('coord_settings_set', input), `${JSON.stringify(input)} is refused`).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    }
    expect([h.profile.stored, h.profile.writes, h.events], 'nothing stored or announced').toEqual([{ waitAlertMinutes: 30 }, [], []]);
  });

  it('announces one coord.settings_changed with the names of the changed keys, and none when nothing changed', async () => {
    const h = setup();
    await h.value('coord_settings_set', { waitAlertMinutes: 2, diskPollSeconds: DEFAULT_COORD_SETTINGS.diskPollSeconds, messages: { enabled: false } });
    expect(h.events, 'one event, no values').toEqual([{ type: 'coord.settings_changed', keys: ['waitAlertMinutes', 'messages'] }]);
    await h.value('coord_settings_set', { waitAlertMinutes: 2 });
    expect([h.events.length, h.profile.writes.length], 'the same value again: no event and no write').toEqual([1, 1]);
  });
});

it('refuses submitted assistant trust atomically before pruning, including deleted leaves', async () => {
  const h = setup();
  for (const leaf of ['live-assistant', 'former-assistant', 'deleted-assistant']) {
    if (leaf !== 'deleted-assistant') h.leaves.add(leaf);
    expect(await h.invoke('coord_settings_set', { trustedSenders: ['leaf-a', leaf, 'absent'] }), `${leaf} refused with the reason that the views word`).toMatchObject({ ok: false, error: { code: 'refused', details: { reason: ASSISTANT_SENDER_REASON } } });
    expect(h.profile.writes, 'no partial write').toEqual([]);
    expect(h.events, 'no settings event').toEqual([]);
  }
  h.profile.stored = { trustedSenders: ['live-assistant'] };
  expect(await h.invoke('coord_settings_set', { waitSeconds: 1 }), 'unrelated edit accepts existing trust').toMatchObject({ ok: true });
});
