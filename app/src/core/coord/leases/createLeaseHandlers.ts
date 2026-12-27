import { CommandError, type Caller } from '../../commands/types';
import type { NodeId } from '../../tree/types';
import { builtinDefinition } from '../builtins';
import { toCommandError, type LeaseCommandHandlers } from '../commands';
import type { ResourceDefinitionInput } from '../schemas';
import { ASSISTANT_SENDER_REASON, pruneTrustedSenders, resolveCoordSettings, type CoordSettings, type CoordSettingsInput } from '../settings';
import type { BuiltinResourceId, CoordEvent, LeaseService, LeaseSummary, ResourceDefinition, ResourceId, ResourceView } from '../types';
import type { QueueEntryView } from './SessionLeaseService';
import type { ResourceStore } from './SqliteResourceStore';

/** What the lease handlers use. */
export interface LeaseHandlerDeps {
  readonly leases: LeaseService & {
    /** The queue of one resource, head first. */
    queueOf(resourceId: ResourceId): readonly QueueEntryView[];
    /** Each session's leases, for the chips of the tree. */
    summaries(): readonly LeaseSummary[];
  };
  /** The definitions the settings section edits. */
  readonly resources: ResourceStore;
  readonly settings: () => CoordSettings;
  /** The profile's `coord` settings as stored, which `coord_settings_set` writes. */
  readonly profileSettings: CoordSettingsPort;
  /** Whether a leaf of the tree still exists: a trusted sender whose leaf is gone is dropped at each write. */
  readonly leafExists: (leafId: NodeId) => boolean;
  readonly isAssistantLeaf: (leafId: NodeId) => boolean;
  /** The folder of the built-in `disk-home`. */
  readonly homeDir: string;
  /** `coord.settings_changed` after a write that changed a resolved setting. */
  readonly emit: (event: CoordEvent) => void;
}

/** The profile's `coord` settings: read as stored and written whole. */
export interface CoordSettingsPort {
  stored(): CoordSettingsInput | undefined;
  write(next: CoordSettingsInput): void;
}

/**
 * What `resource_list` answers: the resources in the caller's scope; for the user each resource also carries its queue, and the
 * answer the leases of each session, for the chips of the tree.
 */
export interface ResourceListResult {
  readonly resources: readonly (ResourceView & { readonly queue?: readonly QueueEntryView[] })[];
  readonly sessions?: readonly LeaseSummary[];
}

/**
 * The handlers of the lease commands (0050 section 5.8). The agent tools reach the resources in the caller's scope and the caller's
 * own leases, which the lease service checks; the commands that end another holder's lease, change a queue, pause a resource, edit
 * the definitions, switch a built-in, read the history or read and change the settings are the user's, and each handler refuses an
 * agent caller itself, besides the registry, which offers them to no agent. A pause is stored with the definition and given to the
 * lease service, which frees the queue behind it. A built-in switched off is removed as `resource_delete` removes a definition, so
 * its leases end `resource_removed`; switched on again, it has its defaults.
 */
export function createLeaseHandlers(deps: LeaseHandlerDeps): LeaseCommandHandlers {
  const { leases, resources } = deps;
  return {
    resource_list: (_input, ctx) =>
      guarded((): ResourceListResult => {
        const views = leases.resources(ctx.caller);
        if (ctx.caller.kind !== 'ui') return { resources: views };
        return { resources: views.map((view) => ({ ...view, queue: leases.queueOf(view.definition.id) })), sessions: leases.summaries() };
      }),
    resource_acquire: (input, ctx) =>
      guardedAsync(() =>
        leases.acquire(
          ctx.caller,
          { parts: input.parts, reason: input.reason, ...(input.minutes === undefined ? {} : { minutes: input.minutes }), ...(input.waitSeconds === undefined ? {} : { waitSeconds: input.waitSeconds }) },
          ctx.signal,
        ),
      ),
    resource_lease_status: (input, ctx) => guarded(() => leases.status(ctx.caller, input.leaseId)),
    resource_renew: (input, ctx) =>
      guarded(() => leases.renew(ctx.caller, input.leaseId, { ...(input.minutes === undefined ? {} : { minutes: input.minutes }), ...(input.reportedUse === undefined ? {} : { reportedUse: input.reportedUse }) })),
    resource_release: (input, ctx) => guarded(() => leases.release(ctx.caller, input.leaseId)),
    resource_lease_revoke: (input, ctx) => userOnly(ctx.caller, 'resource_lease_revoke', () => leases.revoke(input.leaseId, input.message, input.expected)),
    resource_queue_move: (input, ctx) =>
      userOnly(ctx.caller, 'resource_queue_move', () => {
        leases.moveToFront(input.leaseId);
        return leases.status(ctx.caller, input.leaseId);
      }),
    resource_set_paused: (input, ctx) =>
      userOnly(ctx.caller, 'resource_set_paused', (): ResourceDefinition => {
        const definition = resources.setPaused(input.resourceId, input.paused);
        leases.setPaused(input.resourceId, input.paused);
        return definition;
      }),
    resource_define: (input, ctx) => userOnly(ctx.caller, 'resource_define', () => resources.define(input.definition)),
    resource_update: (input, ctx) => userOnly(ctx.caller, 'resource_update', () => resources.update(input.resourceId, input.changes)),
    resource_delete: (input, ctx) =>
      userOnly(ctx.caller, 'resource_delete', (): { readonly removed: ResourceId } => {
        resources.remove(input.resourceId);
        return { removed: input.resourceId };
      }),
    resource_reorder: (input, ctx) => userOnly(ctx.caller, 'resource_reorder', () => ({ resources: resources.reorder(input.resourceIds) })),
    resource_set_builtin: (input, ctx) =>
      userOnly(ctx.caller, 'resource_set_builtin', (): ResourceDefinition | { readonly removed: ResourceId } => {
        const present = resources.get(input.resourceId);
        if (input.on) return present ?? resources.define(builtinInput(input.resourceId, deps.homeDir));
        if (present !== undefined) resources.remove(input.resourceId);
        return { removed: input.resourceId };
      }),
    coord_settings: (_input, ctx) => userOnly(ctx.caller, 'coord_settings', () => ({ settings: deps.settings() })),
    coord_settings_set: (input, ctx) => userOnly(ctx.caller, 'coord_settings_set', () => ({ settings: writeCoordSettings(deps, input) })),
    coord_lease_log: (input, ctx) => userOnly(ctx.caller, 'coord_lease_log', () => ({ leases: leases.history({ limit: input.limit, ...(input.since === undefined ? {} : { since: input.since }) }) })),
  };
}

/**
 * Merges the given keys, which the registry checked against `coordSettingsSchema`, into the stored settings: `messages` per key,
 * a list in place of the stored list. Trusted senders whose leaf is gone are dropped. Nothing is written or announced when no
 * resolved value changed.
 */
export function writeCoordSettings(deps: Pick<LeaseHandlerDeps, 'profileSettings' | 'leafExists' | 'isAssistantLeaf' | 'emit'>, input: CoordSettingsInput): CoordSettings {
  if (input.trustedSenders?.some(deps.isAssistantLeaf)) throw new CommandError('refused', 'The assistant cannot be a trusted sender', { reason: ASSISTANT_SENDER_REASON });
  const stored = deps.profileSettings.stored() ?? {};
  const messages = input.messages === undefined ? stored.messages : { ...stored.messages, ...input.messages };
  const merged: CoordSettingsInput = { ...stored, ...input, ...(messages === undefined ? {} : { messages }) };
  if (merged.trustedSenders !== undefined) merged.trustedSenders = pruneTrustedSenders(merged.trustedSenders, deps.leafExists);
  const before = resolveCoordSettings(stored);
  const after = resolveCoordSettings(merged);
  const keys = (Object.keys(after) as (keyof CoordSettings)[]).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  if (keys.length === 0) return after;
  deps.profileSettings.write(merged);
  deps.emit({ type: 'coord.settings_changed', keys });
  return after;
}

/** The input that defines a built-in with its defaults. */
function builtinInput(id: BuiltinResourceId, homeDir: string): ResourceDefinitionInput {
  const { rank: _rank, builtin: _builtin, paused: _paused, ...defaults } = builtinDefinition(id, homeDir, 0);
  return defaults;
}

function guarded<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw toCommandError(error);
  }
}

async function guardedAsync<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw toCommandError(error);
  }
}

/** The user's commands: an agent caller is refused here too, whatever the registry offers. */
function userOnly<T>(caller: Caller, id: string, run: () => T): T {
  if (caller.kind !== 'ui') throw new CommandError('refused', `${id} is the user's; an agent cannot call it`);
  return guarded(run);
}
