import { z } from 'zod';
import { coordSettingsSchema } from './settings';
import {
  BUILTIN_RESOURCES,
  LEASE_PARTS_MAX,
  LEASE_REASON_MAX,
  MESSAGE_BODY_MAX,
  MESSAGE_READ_MAX,
  MESSAGE_SUBJECT_MAX,
  RESOURCE_ADVICE_MAX,
  RESOURCE_ID_PATTERN,
  RESOURCE_TITLE_MAX,
  USER_MESSAGE_MAX,
  WAIT_SECONDS_MAX,
} from './types';

export const resourceIdSchema = z.string().regex(RESOURCE_ID_PATTERN, 'a lower-case id of up to 32 letters, digits and dashes, starting with a letter');
const leaseIdSchema = z.string().min(1).max(64);
const sessionIdSchema = z.string().min(1).max(64);
const minutesSchema = z.number().int().min(1).max(1440);

export const resourceMeasureSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('none') }).strict(),
  z.object({ source: z.literal('disk'), folder: z.string().startsWith('/').max(4096), floorMiB: z.number().int().min(0).max(10_000_000) }).strict(),
  z.object({ source: z.literal('docker-disk'), limitMiB: z.number().int().min(1).max(10_000_000) }).strict(),
  z.object({ source: z.literal('app-started') }).strict(),
]);

/**
 * A definition as the settings section sends it, with the rules of the `coord_resources` table: an exclusive resource has no
 * unit, capacity or maximum amount; a counted one has a unit, and a capacity exactly when nothing measures it; the default hold
 * is not above the maximum. `app-started` is the built-in `app-agents` and no definition of the user's.
 */
export const resourceDefinitionInputSchema = z
  .object({
    id: resourceIdSchema,
    title: z.string().trim().min(1).max(RESOURCE_TITLE_MAX),
    kind: z.enum(['exclusive', 'counted']),
    unit: z.enum(['MiB', 'count']).optional(),
    capacity: z.number().int().min(1).optional(),
    maxAmount: z.number().int().min(1).optional(),
    measure: resourceMeasureSchema.default({ source: 'none' }),
    advice: z.string().max(RESOURCE_ADVICE_MAX).optional(),
    defaultHoldMinutes: minutesSchema.default(30),
    maxHoldMinutes: minutesSchema.default(120),
    idleReleaseMinutes: z.number().int().min(1).max(240).nullable().default(5),
    yieldGraceMinutes: z.number().int().min(1).max(60).nullable().default(2),
    folderId: z.string().min(1).max(64).nullable().default(null),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string): void => ctx.addIssue({ code: 'custom', path: [path], message });
    if (value.kind === 'exclusive') {
      if (value.unit !== undefined) issue('unit', 'an exclusive resource has no unit');
      if (value.capacity !== undefined) issue('capacity', 'an exclusive resource has no capacity');
      if (value.maxAmount !== undefined) issue('maxAmount', 'an exclusive resource has no maximum amount');
      if (value.measure.source !== 'none') issue('measure', 'nothing measures an exclusive resource');
    } else {
      if (value.unit === undefined) issue('unit', 'a counted resource has a unit');
      if (value.measure.source === 'none' && value.capacity === undefined) issue('capacity', 'a counted resource that nothing measures has a capacity');
      if (value.measure.source !== 'none' && value.capacity !== undefined) issue('capacity', 'a measured resource has no capacity');
      if (value.measure.source !== 'none' && value.unit !== 'MiB') issue('unit', 'a disk figure is in MiB');
    }
    if (value.measure.source === 'app-started') issue('measure', 'app-agents is built in');
    if (value.defaultHoldMinutes > value.maxHoldMinutes) issue('defaultHoldMinutes', 'the default hold is not above the maximum');
  });

export type ResourceDefinitionInput = z.input<typeof resourceDefinitionInputSchema>;

export const leasePartSchema = z.object({ resourceId: resourceIdSchema, amount: z.number().int().min(1).max(10_000_000).default(1) }).strict();

export const resourceListInput = z.object({}).strict();

export const resourceAcquireInput = z
  .object({
    parts: z
      .array(leasePartSchema)
      .min(1)
      .max(LEASE_PARTS_MAX)
      .refine((parts) => new Set(parts.map((part) => part.resourceId)).size === parts.length, 'each resource once'),
    reason: z.string().trim().min(1).max(LEASE_REASON_MAX),
    minutes: minutesSchema.optional(),
    waitSeconds: z.number().int().min(0).max(WAIT_SECONDS_MAX).optional(),
  })
  .strict();

export const resourceLeaseStatusInput = z.object({ leaseId: leaseIdSchema }).strict();
export const resourceRenewInput = z.object({ leaseId: leaseIdSchema, minutes: minutesSchema.optional(), reportedUse: z.number().int().min(0).max(10_000_000).optional() }).strict();
export const resourceReleaseInput = z.object({ leaseId: leaseIdSchema }).strict();
export const resourceLeaseRevokeInput = z.object({ expected: z.object({ state: z.enum(['queued', 'offered', 'held', 'ended']), resourceIds: z.array(z.string()) }).optional(), leaseId: leaseIdSchema, message: z.string().max(USER_MESSAGE_MAX).optional() }).strict();
export const resourceQueueMoveInput = z.object({ leaseId: leaseIdSchema }).strict();
export const resourceSetPausedInput = z.object({ resourceId: resourceIdSchema, paused: z.boolean() }).strict();
export const resourceDefineInput = z.object({ definition: resourceDefinitionInputSchema }).strict();
/** Every field but the id; the handler checks the changed definition with `resourceDefinitionInputSchema`. */
export const resourceUpdateInput = z
  .object({
    resourceId: resourceIdSchema,
    changes: z
      .object({
        title: z.string().trim().min(1).max(RESOURCE_TITLE_MAX).optional(),
        capacity: z.number().int().min(1).optional(),
        maxAmount: z.number().int().min(1).nullable().optional(),
        measure: resourceMeasureSchema.optional(),
        advice: z.string().max(RESOURCE_ADVICE_MAX).nullable().optional(),
        defaultHoldMinutes: minutesSchema.optional(),
        maxHoldMinutes: minutesSchema.optional(),
        idleReleaseMinutes: z.number().int().min(1).max(240).nullable().optional(),
        yieldGraceMinutes: z.number().int().min(1).max(60).nullable().optional(),
        folderId: z.string().min(1).max(64).nullable().optional(),
      })
      .strict(),
  })
  .strict();
export const resourceDeleteInput = z.object({ resourceId: resourceIdSchema }).strict();
export const resourceReorderInput = z
  .object({ resourceIds: z.array(resourceIdSchema).min(1).max(200).refine((ids) => new Set(ids).size === ids.length, 'each resource once') })
  .strict();
/** A built-in switched on with its defaults at the end of the order, or off as `resource_delete` does. */
export const resourceSetBuiltinInput = z.object({ resourceId: z.enum(BUILTIN_RESOURCES), on: z.boolean() }).strict();
export const coordSettingsInput = z.object({}).strict();
/** The keys to change; `coord_settings_set` merges them into the stored settings. */
export const coordSettingsSetInput = coordSettingsSchema;
export const coordLeaseLogInput = z.object({ since: z.iso.datetime().optional(), limit: z.number().int().min(1).max(500).default(100) }).strict();

const swarmRoleSchema = z.enum(['worker', 'reviewer', 'mechanical']);
export const messageAddressSchema = z.union([
  z.object({ session: sessionIdSchema }).strict(),
  z.object({ swarm: z.string().min(1).max(64), agent: z.string().min(1).max(32).optional(), role: swarmRoleSchema.optional() }).strict(),
  z.object({ replyTo: z.string().min(1).max(64) }).strict(),
]);

export const messagePeersInput = z.object({}).strict();
export const messageSendInput = z
  .object({
    to: messageAddressSchema,
    subject: z.string().trim().min(1).max(MESSAGE_SUBJECT_MAX),
    body: z.string().max(MESSAGE_BODY_MAX),
  })
  .strict();
export const messageReadInput = z
  .object({ limit: z.number().int().min(1).max(MESSAGE_READ_MAX).default(MESSAGE_READ_MAX), waitSeconds: z.number().int().min(0).max(WAIT_SECONDS_MAX).default(0) })
  .strict();
export const messageListInput = z.object({ sessionId: sessionIdSchema.optional(), since: z.iso.datetime().optional(), limit: z.number().int().min(1).max(500).default(100) }).strict();
export const messageMuteSenderInput = z.object({ sessionId: sessionIdSchema, muted: z.boolean() }).strict();
