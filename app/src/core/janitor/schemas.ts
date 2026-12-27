import { z } from 'zod';
const id = z.string().min(1).max(200);
const subject = z.enum(['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab']);
const afterDays = z.number().int().min(1).max(365);
const approval = z.enum(['ask', 'always']);
export const janitorRuleProposeInput = z.strictObject({ subject, folderId: id.nullable(), afterDays });
export const janitorRuleDefineInput = janitorRuleProposeInput.extend({ approval: approval.optional() });
export const janitorRuleUpdateInput = z.strictObject({ ruleId: id, folderId: id.nullable().optional(), afterDays: afterDays.optional(), approval: approval.optional() });
export const janitorRuleIdInput = z.strictObject({ ruleId: id });
export const janitorRuleSetEnabledInput = janitorRuleIdInput.extend({ enabled: z.boolean() });
export const janitorPreviewInput = janitorRuleProposeInput;
export const janitorEmptyInput = z.strictObject({});
export const janitorUnkeepInput = z.strictObject({ nodeIds: z.array(id).min(1).max(200) });

import { cleanupPayloadSchema, cleanupPreviewSchema, cleanupResultSchema, cleanupPreviewFits } from '../proposals/cleanupSchemas';
export const automaticRunSchema = z.strictObject({
  id: z.string().regex(/^janrun_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i),
  payload: cleanupPayloadSchema, preview: cleanupPreviewSchema, result: cleanupResultSchema,
  state: z.enum(['running', 'ended', 'interrupted']), createdAt: z.iso.datetime(), endedAt: z.iso.datetime().exactOptional(),
  statusDelivered: z.boolean(), reportDelivered: z.boolean(),
}).refine(run => cleanupPreviewFits(run.preview, run.payload) && new Set(run.result.outcomes.map(o => o.nodeId)).size === run.result.outcomes.length && run.result.outcomes.every(o => run.payload.matches.some(m => m.nodeId === o.nodeId)));
