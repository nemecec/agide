import { z } from 'zod';
import type { NodeId } from '../tree/types';
import { WAIT_SECONDS_MAX } from './types';

/** The most leaf ids `coord.trustedSenders` holds. */
export const TRUSTED_SENDERS_MAX = 200;

/** The `reason` in the details of the refusal of a change that names a leaf of the assistant as a trusted sender. */
export const ASSISTANT_SENDER_REASON = 'assistant_sender';

/**
 * What a swarm agent may do about a task session it started (0051 section 9.2): `ask` sends nothing until the user allows the
 * pair, `allow` lets it message the task session as any session messages the sessions it started, `never` keeps it out of scope.
 */
export const STARTED_TASK_REACH = ['ask', 'allow', 'never'] as const;
export type StartedTaskReach = (typeof STARTED_TASK_REACH)[number];

/** Profile settings of agent coordination (0050 section 5.10). Every key is optional; absent keys read as the defaults. */
export const coordSettingsSchema = z
  .object({
    /** How long `resource_acquire` waits in the call. */
    waitSeconds: z.number().int().min(0).max(WAIT_SECONDS_MAX).optional(),
    /** How long an offered lease waits for its claim after the notice was delivered. */
    claimSeconds: z.number().int().min(10).max(3600).optional(),
    /** The outer limit of an offer, from the offer on. */
    offerMinutes: z.number().int().min(1).max(120).optional(),
    diskPollSeconds: z.number().int().min(1).max(3600).optional(),
    dockerPollSeconds: z.number().int().min(10).max(3600).optional(),
    /** A request that waited this long raises the wait alert. */
    waitAlertMinutes: z.number().int().min(1).max(1440).optional(),
    messages: z
      .object({
        retentionDays: z.number().int().min(1).max(365).optional(),
        enabled: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** The leaves of the sessions whose messages carry the trusted line (0050 section 14, amendment 1). */
    trustedSenders: z.array(z.string().min(1).max(64)).max(TRUSTED_SENDERS_MAX).optional(),
    /** On: sessions that Agide launches keep the CLI's own cross-session channel (0050 section 14, amendment 4). */
    cliCrossSession: z.boolean().optional(),
    /** Whether a swarm agent may message the task sessions it started with `task_start`. */
    swarmMayMessageStartedTasks: z.enum(STARTED_TASK_REACH).optional(),
  })
  .strict();

export type CoordSettingsInput = z.infer<typeof coordSettingsSchema>;

export interface CoordSettings {
  readonly waitSeconds: number;
  readonly claimSeconds: number;
  readonly offerMinutes: number;
  readonly diskPollSeconds: number;
  readonly dockerPollSeconds: number;
  readonly waitAlertMinutes: number;
  readonly messages: { readonly retentionDays: number; readonly enabled: boolean };
  readonly trustedSenders: readonly NodeId[];
  readonly cliCrossSession: boolean;
  readonly swarmMayMessageStartedTasks: StartedTaskReach;
}

export const DEFAULT_COORD_SETTINGS: CoordSettings = {
  waitSeconds: WAIT_SECONDS_MAX,
  claimSeconds: 120,
  offerMinutes: 10,
  diskPollSeconds: 5,
  dockerPollSeconds: 60,
  waitAlertMinutes: 15,
  messages: { retentionDays: 7, enabled: true },
  trustedSenders: [],
  cliCrossSession: false,
  swarmMayMessageStartedTasks: 'ask',
};

export function resolveCoordSettings(input: CoordSettingsInput | undefined): CoordSettings {
  const d = DEFAULT_COORD_SETTINGS;
  return {
    waitSeconds: input?.waitSeconds ?? d.waitSeconds,
    claimSeconds: input?.claimSeconds ?? d.claimSeconds,
    offerMinutes: input?.offerMinutes ?? d.offerMinutes,
    diskPollSeconds: input?.diskPollSeconds ?? d.diskPollSeconds,
    dockerPollSeconds: input?.dockerPollSeconds ?? d.dockerPollSeconds,
    waitAlertMinutes: input?.waitAlertMinutes ?? d.waitAlertMinutes,
    messages: {
      retentionDays: input?.messages?.retentionDays ?? d.messages.retentionDays,
      enabled: input?.messages?.enabled ?? d.messages.enabled,
    },
    trustedSenders: [...new Set(input?.trustedSenders ?? d.trustedSenders)],
    cliCrossSession: input?.cliCrossSession ?? d.cliCrossSession,
    swarmMayMessageStartedTasks: input?.swarmMayMessageStartedTasks ?? d.swarmMayMessageStartedTasks,
  };
}

/** The trusted senders whose leaf still exists, in their order. The module writes the result back when a leaf is removed. */
export function pruneTrustedSenders(leafIds: readonly NodeId[], exists: (leafId: NodeId) => boolean): NodeId[] {
  return [...new Set(leafIds)].filter(exists);
}
