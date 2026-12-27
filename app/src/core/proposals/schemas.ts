import { cleanupPayloadSchema, cleanupPreviewSchema, cleanupResultSchema, cleanupPreviewFits, appLineSchema as line } from './cleanupSchemas';
export { PREVIEW_LINE_MAX, PREVIEW_VALUE_MAX, PREVIEW_TEXT_MAX, PREVIEW_LABEL_MAX, PREVIEW_FACTS_MAX, PREVIEW_QUOTES_MAX, PREVIEW_MATCHES_MAX } from './cleanupSchemas';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stableJson } from '../inbox/itemText';
import type { AppLine } from '../inbox/types';
import { HIDDEN } from '../summary/summaryText';
import { WAIT_SECONDS_MAX } from '../coord/types';
import { launchSourceOf } from './launchSource';
import type { CleanupPayload, CleanupPreview, ProposalContents, ProposalKind } from './types';

const id = z.string().min(1).max(200);
const title = z.string().min(1).max(60).refine(text => !HIDDEN.test(text));
const subject = z.enum(['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab']);
const afterDays = z.number().int().min(1).max(365);
export const payloadSchemas = {
  cleanup: cleanupPayloadSchema,
  rule: z.strictObject({ subject, folderId: id.nullable(), afterDays }),
  suggestion: z.strictObject({ runId: id, readFrom: z.enum(['pull-request', 'tab']), parentId: id.nullable(), newFolderTitle: title.exactOptional(),
    launch: z.strictObject({ source: z.string(), site: z.string().exactOptional() }).refine(value => launchSourceOf(value) !== undefined).exactOptional(), taskTitle: title.exactOptional(),
  }).refine(value => value.newFolderTitle !== undefined || value.launch !== undefined)
    .refine(value => value.taskTitle === undefined || value.launch !== undefined)
    .refine(value => value.launch === undefined || value.newFolderTitle !== undefined || value.parentId !== null),
} satisfies { [K in ProposalKind]: z.ZodType<ProposalContents[K]['payload']> };
export const previewSchemas = {
  cleanup: cleanupPreviewSchema, rule: line, suggestion: line,
} satisfies { [K in ProposalKind]: z.ZodType<ProposalContents[K]['preview']> };
export const resultSchemas = {
  cleanup: cleanupResultSchema,
  rule: z.strictObject({ outcomes: z.array(z.strictObject({ outcome: z.enum(['done', 'failed']), ruleId: id.exactOptional() })) }),
  suggestion: z.strictObject({ outcomes: z.array(z.strictObject({ action: z.enum(['create_folder', 'launch', 'rename']), outcome: z.enum(['done', 'skipped', 'failed']), code: z.string().exactOptional(), nodeId: id.exactOptional(), sessionId: id.exactOptional() })) }),
} satisfies { [K in ProposalKind]: z.ZodType<ProposalContents[K]['result']> };
export function previewFits<K extends ProposalKind>(kind: K, preview: ProposalContents[K]['preview'], payload: ProposalContents[K]['payload']): boolean {
  if (kind !== 'cleanup') return true;
  return cleanupPreviewFits(preview as CleanupPreview, payload as CleanupPayload);
}
export function proposalRevision(preview: AppLine, payload: unknown): string {
  return createHash('sha256').update(stableJson(JSON.parse(JSON.stringify({ preview, payload })))).digest('hex');
}
const commandId = z.string().min(1).max(64);
export const suggestionApplyInput = z.strictObject({ runId: commandId, use: z.array(z.enum(['newFolderTitle', 'launch', 'taskTitle', 'placement'])).min(1).max(4).refine(values => new Set(values).size === values.length) });
export const proposalResultInput = z.strictObject({ proposalId: commandId, waitSeconds: z.number().int().min(0).max(WAIT_SECONDS_MAX).default(0) });
export const proposalDecideInput = z.strictObject({ proposalId: commandId, decision: z.enum(['approve', 'approve_always', 'reject', 'keep']), revision: z.string().regex(/^[0-9a-f]{64}$/i).optional(), nodeIds: z.array(id).min(1).max(200).optional() }).superRefine((value, ctx) => {
  if ((value.decision === 'approve' || value.decision === 'approve_always') !== (value.revision !== undefined)) ctx.addIssue({ code: 'custom', message: 'Only approve requires revision' });
  if ((value.decision === 'keep') !== (value.nodeIds !== undefined)) ctx.addIssue({ code: 'custom', message: 'Only keep requires nodeIds' });
});
export const proposalListInput = z.strictObject({ proposalId: commandId.optional() });
