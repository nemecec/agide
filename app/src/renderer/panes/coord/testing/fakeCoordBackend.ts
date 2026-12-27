import type { CommandErrorCode, CommandResult } from '../../../../core/commands/types';
import { COORD_COMMAND_INPUTS } from '../../../../core/coord/commands';
import { resourceDefinitionInputSchema } from '../../../../core/coord/schemas';
import { coordSettingsSchema, pruneTrustedSenders, resolveCoordSettings, type CoordSettingsInput } from '../../../../core/coord/settings';
import { builtinDefinition } from '../../../../core/coord/builtins';
import { BUILTIN_RESOURCES, LEASES_HELD_PER_SESSION, type BuiltinResourceId, type HolderView, type Lease, type MessageRecord, type ResourceDefinition, type ResourceFigure, type ResourceView } from '../../../../core/coord/types';
import type { PaneResourceView, QueueEntryView } from '../coordModel';

/**
 * A stand-in for the handlers of the coordination commands that the user interface calls, over tables a test fills. It answers the
 * shapes the views read: `resource_list` as `{ resources }` with the queue of each resource, the history as `{ leases }`, the
 * messages as `{ messages, muted }`, the settings as `{ settings }`. Inputs pass the contract's schemas (`invalid_input` with the
 * first issue's message otherwise), and a definition passes `resourceDefinitionInputSchema`. It follows the rules of the real
 * handlers where the views show them, and answers their shapes:
 * - a revoke ends the lease with the user's message; an ended lease is `refused`, a lease no longer kept is `not_found`;
 * - the user's release of an own lease that ended answers the lease;
 * - a move puts a request at the head and answers the lease; each resource numbers its queue from 1; an unknown lease is
 *   `not_found`, one that does not wait `refused`;
 * - the user's hold is granted on a free resource, queued behind a holder, and refused with `too_large`, `held` or `limit` as the
 *   lease service refuses it;
 * - a mute answers `{ sessionId, muted }`; the mute of a session of the assistant (`assistants`) holds for all of them, and the
 *   messages come with `mutedAssistant` while it holds;
 * - pausing answers the definition, a removal `{ removed }`, a reorder `{ resources }` and takes some of the ids, the rest after
 *   them in their order;
 * - a definition of an existing id is `invalid_input`, the id of a built-in restores the built-in, and a change of a built-in keeps
 *   its title and measure and has no capacity;
 * - `coord_settings_set` merges the keys it is given, `messages` per key, and an array replaces the stored one; a trusted sender
 *   whose leaf is gone (`leafExists`) is dropped.
 * The unit tests of the views and the end-to-end tests (`e2e/coordBackend.ts`) both use it.
 */

export interface FakeCoordInitial {
  readonly definitions?: readonly ResourceDefinition[];
  readonly figures?: Readonly<Record<string, ResourceFigure>>;
  readonly leases?: readonly Lease[];
  /** Session titles by session id, as the tree has them. */
  readonly titles?: Readonly<Record<string, string>>;
  readonly messages?: readonly MessageRecord[];
  readonly muted?: readonly string[];
  /** The sessions of the assistant, present and former. */
  readonly assistants?: readonly string[];
  readonly settings?: CoordSettingsInput;
  /** The time the fake reads as now. */
  readonly now?: () => Date;
  /** The home folder that `disk-home` measures when it is turned on again. */
  readonly homeDir?: string;
  /** Whether a leaf of the tree still exists; by default every leaf does. */
  readonly leafExists?: (leafId: string) => boolean;
}

export interface FakeCoord {
  invoke(command: string, input: unknown): CommandResult;
  readonly calls: { readonly command: string; readonly input: unknown }[];
  callsOf(command: string): unknown[];
  readonly state: {
    definitions: ResourceDefinition[];
    figures: Record<string, ResourceFigure>;
    leases: Lease[];
    titles: Record<string, string>;
    messages: MessageRecord[];
    muted: Set<string>;
    settings: CoordSettingsInput;
  };
  /** Makes the next call of a command fail with this code and message. */
  failNext(command: string, code: CommandErrorCode, message: string): void;
}

export const FAKE_COORD_COMMANDS = [
  'resource_list',
  'resource_acquire',
  'resource_release',
  'resource_lease_revoke',
  'resource_queue_move',
  'resource_set_paused',
  'resource_define',
  'resource_update',
  'resource_delete',
  'resource_reorder',
  'resource_set_builtin',
  'coord_lease_log',
  'message_list',
  'message_mute_sender',
  'coord_settings',
  'coord_settings_set',
] as const;

const fail = (code: CommandErrorCode, message: string): CommandResult => ({ ok: false, error: { code, message } });
const ok = (value: unknown): CommandResult => ({ ok: true, value });

let counter = 0;
/** A lease id of the contract's form. */
export function fakeLeaseId(): string {
  counter += 1;
  return `lease_${counter.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

/** A definition with the defaults of the schema; `over` sets the rest. */
export function definition(over: Partial<ResourceDefinition> & Pick<ResourceDefinition, 'id' | 'title' | 'kind'>): ResourceDefinition {
  return {
    measure: { source: 'none' },
    defaultHoldMinutes: 30,
    maxHoldMinutes: 120,
    idleReleaseMinutes: 5,
    yieldGraceMinutes: 2,
    folderId: null,
    rank: 0,
    builtin: false,
    paused: false,
    ...over,
  };
}

/** A lease held by a session since `grantedAt`. */
export function heldLease(over: Partial<Lease> & Pick<Lease, 'parts'>): Lease {
  return {
    leaseId: fakeLeaseId(),
    holder: { kind: 'session', sessionId: 's1' },
    reason: 'a test run',
    state: 'held',
    requestedAt: '2026-12-06T09:00:00.000Z',
    grantedAt: '2026-12-06T09:00:00.000Z',
    expiresAt: '2026-12-06T09:30:00.000Z',
    ...over,
  };
}

export function createFakeCoord(initial: FakeCoordInitial = {}): FakeCoord {
  const now = initial.now ?? (() => new Date());
  const state: FakeCoord['state'] = {
    definitions: [...(initial.definitions ?? [])],
    figures: { ...(initial.figures ?? {}) },
    leases: [...(initial.leases ?? [])],
    titles: { ...(initial.titles ?? {}) },
    messages: [...(initial.messages ?? [])],
    muted: new Set(initial.muted ?? []),
    settings: { ...(initial.settings ?? {}) },
  };
  const calls: FakeCoord['calls'] = [];
  const failures = new Map<string, { code: CommandErrorCode; message: string }>();

  const isAssistant = (sessionId: string): boolean => initial.assistants?.includes(sessionId) === true;
  const live = (lease: Lease): boolean => lease.state !== 'ended';
  const onResource = (lease: Lease, id: string): boolean => lease.parts.some((part) => part.resourceId === id);
  const queued = (id: string): Lease[] => state.leases.filter((lease) => lease.state === 'queued' && onResource(lease, id)).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const renumber = (): void => {
    const order = state.leases.filter((lease) => lease.state === 'queued').sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    order.forEach((lease, index) => replace({ ...lease, position: index + 1 }));
  };
  const replace = (next: Lease): void => {
    state.leases = state.leases.map((lease) => (lease.leaseId === next.leaseId ? next : lease));
  };
  const end = (lease: Lease, endReason: NonNullable<Lease['endReason']>, extra: Partial<Lease> = {}): Lease => {
    const { position: _position, ...rest } = lease;
    const ended: Lease = { ...rest, ...extra, state: 'ended', endReason, endedAt: now().toISOString() };
    replace(ended);
    return ended;
  };
  /** The head of each queue gets the resource when nobody holds it any more (exclusive only, as the views need). */
  const pump = (): void => {
    for (const def of state.definitions) {
      if (def.kind !== 'exclusive' || def.paused) continue;
      if (state.leases.some((lease) => (lease.state === 'held' || lease.state === 'offered') && onResource(lease, def.id))) continue;
      const head = queued(def.id)[0];
      if (head === undefined) continue;
      const { position: _position, ...rest } = head;
      replace({ ...rest, state: head.holder.kind === 'session' ? 'offered' : 'held', offeredAt: now().toISOString(), ...(head.holder.kind === 'session' ? {} : { grantedAt: now().toISOString() }) });
    }
    renumber();
  };

  const holderView = (lease: Lease, id: string): HolderView => {
    const holder = lease.holder;
    return {
      state: lease.state as 'offered' | 'held',
      holderKind: holder.kind,
      inScope: true,
      leaseId: lease.leaseId,
      reason: lease.reason,
      amount: lease.parts.find((part) => part.resourceId === id)?.amount ?? 0,
      since: lease.grantedAt ?? lease.offeredAt ?? lease.requestedAt,
      ...(lease.expiresAt === undefined ? {} : { expiresAt: lease.expiresAt }),
      ...(lease.reportedUse === undefined ? {} : { reportedUse: lease.reportedUse }),
      ...(holder.kind === 'session' ? { sessionId: holder.sessionId, title: state.titles[holder.sessionId] ?? '' } : {}),
      ...(holder.kind === 'app' ? { label: holder.label } : {}),
    };
  };
  const queueView = (lease: Lease, id: string): QueueEntryView => {
    const holder = lease.holder;
    return {
      leaseId: lease.leaseId,
      position: queued(id).findIndex((one) => one.leaseId === lease.leaseId) + 1,
      holderKind: holder.kind,
      reason: lease.reason,
      amount: lease.parts.find((part) => part.resourceId === id)?.amount ?? 0,
      requestedAt: lease.requestedAt,
      ...(holder.kind === 'session' ? { sessionId: holder.sessionId, title: state.titles[holder.sessionId] ?? '' } : {}),
      ...(holder.kind === 'app' ? { label: holder.label } : {}),
    };
  };
  const view = (def: ResourceDefinition): PaneResourceView => {
    const holding = state.leases.filter((lease) => (lease.state === 'held' || lease.state === 'offered') && onResource(lease, def.id));
    const amountOf = (lease: Lease): number => lease.parts.find((part) => part.resourceId === def.id)?.amount ?? 0;
    const outstanding = holding.reduce((sum, lease) => sum + Math.max(0, amountOf(lease) - (lease.reportedUse ?? 0)), 0);
    const amounts = holding.reduce((sum, lease) => sum + amountOf(lease), 0);
    const figure = state.figures[def.id];
    const reserved = def.measure.source === 'none' ? amounts : outstanding;
    let available: number | undefined;
    if (def.kind === 'counted') {
      if (def.measure.source === 'none') available = Math.max(0, (def.capacity ?? 0) - amounts);
      else if (figure !== undefined && def.measure.source === 'disk') available = Math.max(0, figure.value - def.measure.floorMiB - outstanding);
      else if (figure !== undefined && def.measure.source === 'docker-disk') available = Math.max(0, def.measure.limitMiB - figure.value - outstanding);
    }
    const base: ResourceView = {
      definition: def,
      ...(figure === undefined ? {} : { figure }),
      reserved,
      ...(available === undefined ? {} : { available }),
      elsewhere: { held: false, reserved: 0 },
      holders: holding.map((lease) => holderView(lease, def.id)),
      queueLength: queued(def.id).length,
      own: state.leases.filter((lease) => live(lease) && lease.holder.kind === 'user' && onResource(lease, def.id)),
    };
    return { ...base, queue: queued(def.id).map((lease) => queueView(lease, def.id)) };
  };

  const find = (leaseId: string): Lease | undefined => state.leases.find((lease) => lease.leaseId === leaseId);
  const def = (id: string): ResourceDefinition | undefined => state.definitions.find((candidate) => candidate.id === id);
  const nextRank = (): number => state.definitions.reduce((max, candidate) => Math.max(max, candidate.rank), -1) + 1;

  const handlers: Record<(typeof FAKE_COORD_COMMANDS)[number], (input: any) => CommandResult> = {
    resource_list: () => ok({ resources: [...state.definitions].sort((a, b) => a.rank - b.rank).map(view) }),
    resource_acquire: (input: { parts: { resourceId: string; amount: number }[]; reason: string }) => {
      const parts = input.parts.map((part) => ({ resourceId: part.resourceId, amount: part.amount }));
      for (const part of parts) {
        const target = def(part.resourceId);
        if (target === undefined) return fail('not_found', `no resource ${part.resourceId}`);
        if (target.kind === 'counted' && target.maxAmount !== undefined && part.amount > target.maxAmount) return ok({ status: 'refused', reason: 'too_large', message: `A lease of ${part.resourceId} may reserve at most ${target.maxAmount}.` });
        if (target.paused) return ok({ status: 'refused', reason: 'paused', message: `${target.title} is paused.` });
      }
      const mine = state.leases.filter((lease) => live(lease) && lease.holder.kind === 'user');
      if (mine.filter((lease) => lease.state !== 'queued').length >= LEASES_HELD_PER_SESSION) return ok({ status: 'refused', reason: 'limit', message: `You hold ${LEASES_HELD_PER_SESSION} leases, the most a session may hold. Release one first.` });
      if (mine.some((lease) => lease.state === 'queued')) return ok({ status: 'refused', reason: 'limit', message: 'You already wait for a lease. Release that request or wait for it.' });
      const busy = parts.some((part) => state.leases.some((lease) => (lease.state === 'held' || lease.state === 'offered' || lease.state === 'queued') && onResource(lease, part.resourceId)));
      if (busy && mine.length > 0) return ok({ status: 'refused', reason: 'held', message: 'You hold other resources. Release them and acquire them together in one call.' });
      const base = { leaseId: fakeLeaseId(), holder: { kind: 'user' as const }, parts, reason: input.reason, requestedAt: now().toISOString() };
      if (!busy) {
        const lease: Lease = { ...base, state: 'held', grantedAt: now().toISOString() };
        state.leases.push(lease);
        return ok({ status: 'granted', lease });
      }
      const lease: Lease = { ...base, state: 'queued', position: state.leases.filter((one) => one.state === 'queued').length + 1 };
      state.leases.push(lease);
      return ok({ status: 'queued', lease: { ...lease, position: queued(parts[0]!.resourceId).length }, note: 'Others hold this resource.' });
    },
    resource_release: (input: { leaseId: string }) => {
      const lease = find(input.leaseId);
      if (lease === undefined || lease.holder.kind !== 'user') return fail('not_found', `no lease ${input.leaseId} of yours`);
      if (!live(lease)) return ok(lease);
      const ended = end(lease, 'released');
      pump();
      return ok(ended);
    },
    resource_lease_revoke: (input: { leaseId: string; message?: string }) => {
      const lease = find(input.leaseId);
      if (lease === undefined) return fail('not_found', `no lease ${input.leaseId}`);
      if (!live(lease)) return fail('refused', `lease ${input.leaseId} has ended`);
      const ended = end(lease, 'user', input.message === undefined || input.message === '' ? {} : { userMessage: input.message });
      pump();
      return ok(ended);
    },
    resource_queue_move: (input: { leaseId: string }) => {
      const lease = find(input.leaseId);
      if (lease === undefined) return fail('not_found', `no lease ${input.leaseId}`);
      if (lease.state !== 'queued') return fail('refused', `lease ${input.leaseId} does not wait`);
      replace({ ...lease, position: 0 });
      renumber();
      return ok(find(input.leaseId));
    },
    resource_set_paused: (input: { resourceId: string; paused: boolean }) => {
      const target = def(input.resourceId);
      if (target === undefined) return fail('not_found', `no resource ${input.resourceId}`);
      const updated = { ...target, paused: input.paused };
      state.definitions = state.definitions.map((candidate) => (candidate.id === target.id ? updated : candidate));
      if (!input.paused) pump();
      return ok(updated);
    },
    resource_define: (input: { definition: unknown }) => {
      const parsed = resourceDefinitionInputSchema.safeParse(input.definition);
      if (!parsed.success) return fail('invalid_input', parsed.error.issues[0]?.message ?? 'invalid definition');
      if (def(parsed.data.id) !== undefined) return fail('invalid_input', `a resource ${parsed.data.id} exists; change it with resource_update`);
      if ((BUILTIN_RESOURCES as readonly string[]).includes(parsed.data.id)) {
        const base = builtinDefinition(parsed.data.id as BuiltinResourceId, initial.homeDir ?? '/home/user', nextRank());
        const restored = { ...base, ...(parsed.data.measure.source === base.measure.source ? { measure: parsed.data.measure } : {}) } as ResourceDefinition;
        state.definitions.push(restored);
        return ok(restored);
      }
      const created: ResourceDefinition = { ...parsed.data, rank: nextRank(), builtin: false, paused: false } as ResourceDefinition;
      state.definitions.push(created);
      return ok(created);
    },
    resource_update: (input: { resourceId: string; changes: Record<string, unknown> }) => {
      const target = def(input.resourceId);
      if (target === undefined) return fail('not_found', `no resource ${input.resourceId}`);
      const merged: Record<string, unknown> = { ...target, ...input.changes };
      for (const [key, value] of Object.entries(input.changes)) if (value === null && (key === 'maxAmount' || key === 'advice')) delete merged[key];
      const { rank, builtin, paused, ...checked } = merged as unknown as ResourceDefinition;
      if (target.builtin) {
        if (checked.title !== target.title) return fail('invalid_input', `title: ${target.id} is built in and keeps its title`);
        if (checked.measure.source !== target.measure.source) return fail('invalid_input', `measure: ${target.id} is built in and keeps its measure`);
        if (checked.capacity !== undefined) return fail('invalid_input', `capacity: ${target.id} is measured and has no capacity`);
        if (checked.defaultHoldMinutes > checked.maxHoldMinutes) return fail('invalid_input', 'defaultHoldMinutes: the default hold is not above the maximum');
      } else {
        const parsed = resourceDefinitionInputSchema.safeParse(checked);
        if (!parsed.success) return fail('invalid_input', parsed.error.issues[0]?.message ?? 'invalid definition');
      }
      const updated = { ...(merged as unknown as ResourceDefinition), rank, builtin, paused };
      state.definitions = state.definitions.map((candidate) => (candidate.id === target.id ? updated : candidate));
      return ok(updated);
    },
    resource_delete: (input: { resourceId: string }) => {
      const target = def(input.resourceId);
      if (target === undefined) return fail('not_found', `no resource ${input.resourceId}`);
      state.definitions = state.definitions.filter((candidate) => candidate.id !== target.id);
      for (const lease of state.leases.filter((one) => live(one) && onResource(one, target.id))) end(lease, 'resource_removed');
      renumber();
      return ok({ removed: target.id });
    },
    resource_reorder: (input: { resourceIds: string[] }) => {
      const missing = input.resourceIds.find((id) => def(id) === undefined);
      if (missing !== undefined) return fail('not_found', `no resource ${missing}`);
      const rest = [...state.definitions].sort((a, b) => a.rank - b.rank).map((candidate) => candidate.id).filter((id) => !input.resourceIds.includes(id));
      const order = [...input.resourceIds, ...rest];
      state.definitions = state.definitions.map((candidate) => ({ ...candidate, rank: order.indexOf(candidate.id) }));
      return ok({ resources: [...state.definitions].sort((a, b) => a.rank - b.rank) });
    },
    resource_set_builtin: (input: { resourceId: string; on: boolean }) => {
      if (!(BUILTIN_RESOURCES as readonly string[]).includes(input.resourceId)) return fail('invalid_input', `${input.resourceId} is not built in`);
      const present = def(input.resourceId);
      if (!input.on) return present === undefined ? ok({ removed: input.resourceId }) : handlers.resource_delete({ resourceId: input.resourceId });
      if (present !== undefined) return ok(present);
      const restored = builtinDefinition(input.resourceId as BuiltinResourceId, initial.homeDir ?? '/home/user', nextRank());
      state.definitions.push(restored);
      return ok(restored);
    },
    coord_lease_log: (input: { limit?: number }) =>
      ok({ leases: state.leases.filter((lease) => lease.state === 'ended').sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? '')).slice(0, input.limit ?? 100) }),
    message_list: (input: { limit?: number }) => {
      const mutedAssistant = [...state.muted].find(isAssistant);
      const muted = mutedAssistant === undefined ? state.muted : new Set([...state.muted, ...(initial.assistants ?? [])]);
      return ok({ messages: [...state.messages].sort((a, b) => a.seq - b.seq).slice(-(input.limit ?? 100)), muted: [...muted], ...(mutedAssistant === undefined ? {} : { mutedAssistant }) });
    },
    message_mute_sender: (input: { sessionId: string; muted: boolean }) => {
      if (input.muted) state.muted.add(input.sessionId);
      else for (const id of isAssistant(input.sessionId) ? [...state.muted].filter(isAssistant) : [input.sessionId]) state.muted.delete(id);
      return ok({ sessionId: input.sessionId, muted: input.muted });
    },
    coord_settings: () => ok({ settings: resolveCoordSettings(state.settings) }),
    coord_settings_set: (input: CoordSettingsInput) => {
      const merged = { ...state.settings, ...input, ...(input.messages === undefined ? {} : { messages: { ...state.settings.messages, ...input.messages } }) };
      if (merged.trustedSenders !== undefined) merged.trustedSenders = pruneTrustedSenders(merged.trustedSenders, initial.leafExists ?? (() => true));
      const parsed = coordSettingsSchema.safeParse(merged);
      if (!parsed.success) return fail('invalid_input', parsed.error.issues[0]?.message ?? 'invalid settings');
      state.settings = parsed.data;
      return ok({ settings: resolveCoordSettings(state.settings) });
    },
  };

  type Parser = { safeParse(value: unknown): { success: boolean; data?: unknown; error?: { issues: { message: string }[] } } };
  const schemaOf = (command: string): Parser | undefined => (COORD_COMMAND_INPUTS as unknown as Record<string, Parser | undefined>)[command];

  return {
    state,
    calls,
    callsOf: (command) => calls.filter((call) => call.command === command).map((call) => call.input),
    failNext: (command, code, message) => void failures.set(command, { code, message }),
    invoke(command, input) {
      calls.push({ command, input });
      const failure = failures.get(command);
      if (failure !== undefined) {
        failures.delete(command);
        return fail(failure.code, failure.message);
      }
      const handler = (handlers as Record<string, ((input: unknown) => CommandResult) | undefined>)[command];
      if (handler === undefined) return fail('not_found', `no command ${command}`);
      const schema = schemaOf(command);
      if (schema === undefined) return handler(input ?? {});
      const parsed = schema.safeParse(input ?? {});
      if (!parsed.success) return fail('invalid_input', parsed.error?.issues[0]?.message ?? 'invalid input');
      return handler(parsed.data);
    },
  };
}
