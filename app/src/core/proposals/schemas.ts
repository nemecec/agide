import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stableJson } from '../inbox/itemText';
import type { AppLine } from '../inbox/types';
import { HIDDEN } from '../summary/summaryText';
import { WAIT_SECONDS_MAX } from '../coord/types';
import { launchSourceOf } from './launchSource';
import type { CleanupPayload, CleanupPreview, ProposalContents, ProposalKind } from './types';

export const PREVIEW_LINE_MAX = 20_000;
export const PREVIEW_VALUE_MAX = 20_000;
export const PREVIEW_TEXT_MAX = 20_000;
export const PREVIEW_LABEL_MAX = 200;
export const PREVIEW_FACTS_MAX = 200;
export const PREVIEW_QUOTES_MAX = 200;
export const PREVIEW_MATCHES_MAX = 20;
const id = z.string().min(1).max(200);
const title = z.string().min(1).max(60).refine(text => !HIDDEN.test(text));
const subject = z.enum(['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab']);
const afterDays = z.number().int().min(1).max(365);
const check = z.enum(['clean', 'branch', 'pushed', 'merged', 'quiet', 'content', 'protected']);
const line = z.strictObject({
  line: z.string().min(1).max(PREVIEW_LINE_MAX),
  facts: z.array(z.strictObject({ label: z.string().min(1).max(PREVIEW_LABEL_MAX), value: z.string().max(PREVIEW_VALUE_MAX) })).max(PREVIEW_FACTS_MAX),
  quotes: z.array(z.strictObject({ label: z.string().min(1).max(PREVIEW_LABEL_MAX), text: z.string().max(PREVIEW_TEXT_MAX) })).max(PREVIEW_QUOTES_MAX),
});
export const payloadSchemas = {
  cleanup: z.strictObject({ ruleId: id, subject, folderId: id.nullable(), afterDays, matches: z.array(z.strictObject({
    nodeId: id, removes: z.array(id).max(10_000), since: z.string(),
    worktree: z.strictObject({ path: z.string(), branch: z.string(), deletesBranch: z.boolean(), mergedAt: z.string().exactOptional(), ignored: z.array(z.string()).max(10_000), listedAt: z.string() }).exactOptional(),
    directoryStays: z.string().exactOptional(),
  })).min(1).max(20) }),
  rule: z.strictObject({ subject, folderId: id.nullable(), afterDays }),
  suggestion: z.strictObject({ runId: id, readFrom: z.enum(['pull-request', 'tab']), parentId: id.nullable(), newFolderTitle: title.exactOptional(),
    launch: z.strictObject({ source: z.string(), site: z.string().exactOptional() }).refine(value => launchSourceOf(value) !== undefined).exactOptional(), taskTitle: title.exactOptional(),
  }).refine(value => value.newFolderTitle !== undefined || value.launch !== undefined)
    .refine(value => value.taskTitle === undefined || value.launch !== undefined)
    .refine(value => value.launch === undefined || value.newFolderTitle !== undefined || value.parentId !== null),
} satisfies { [K in ProposalKind]: z.ZodType<ProposalContents[K]['payload']> };
export const previewSchemas = {
  cleanup: line.extend({ matches: z.array(line.extend({ nodeId: id })).min(1).max(PREVIEW_MATCHES_MAX) }), rule: line, suggestion: line,
} satisfies { [K in ProposalKind]: z.ZodType<ProposalContents[K]['preview']> };
export const resultSchemas = {
  cleanup: z.strictObject({ outcomes: z.array(z.strictObject({ nodeId: id, outcome: z.enum(['cleaned', 'kept', 'skipped', 'failed']), check: check.exactOptional(), worktree: z.literal('removed').exactOptional(), branch: z.enum(['deleted', 'stays']).exactOptional(), reason: z.string().max(500).exactOptional() })) }),
  rule: z.strictObject({ outcomes: z.array(z.strictObject({ outcome: z.enum(['done', 'failed']), ruleId: id.exactOptional() })) }),
  suggestion: z.strictObject({ outcomes: z.array(z.strictObject({ action: z.enum(['create_folder', 'launch', 'rename']), outcome: z.enum(['done', 'skipped', 'failed']), code: z.string().exactOptional(), nodeId: id.exactOptional(), sessionId: id.exactOptional() })) }),
} satisfies { [K in ProposalKind]: z.ZodType<ProposalContents[K]['result']> };
export function previewFits<K extends ProposalKind>(kind: K, preview: ProposalContents[K]['preview'], payload: ProposalContents[K]['payload']): boolean {
  if (kind !== 'cleanup') return true;
  const lines = (preview as CleanupPreview).matches;
  const matches = (payload as CleanupPayload).matches;
  return lines.length === matches.length && lines.every((line, index) => line.nodeId === matches[index]?.nodeId);
}
export function proposalRevision(preview: AppLine, payload: unknown): string {
  return createHash('sha256').update(stableJson(JSON.parse(JSON.stringify({ preview, payload })))).digest('hex');
}
const commandId = z.string().min(1).max(64);
export const suggestionApplyInput = z.strictObject({ runId: commandId, use: z.array(z.enum(['newFolderTitle', 'launch', 'taskTitle', 'placement'])).min(1).max(4).refine(values => new Set(values).size === values.length) });
export const proposalResultInput = z.strictObject({ proposalId: commandId, waitSeconds: z.number().int().min(0).max(WAIT_SECONDS_MAX).default(0) });
export const proposalDecideInput = z.strictObject({ proposalId: commandId, decision: z.enum(['approve', 'reject', 'keep']), revision: z.string().regex(/^[0-9a-f]{64}$/i).optional(), nodeIds: z.array(id).min(1).max(200).optional() }).superRefine((value, ctx) => {
  if ((value.decision === 'approve') !== (value.revision !== undefined)) ctx.addIssue({ code: 'custom', message: 'Only approve requires revision' });
  if ((value.decision === 'keep') !== (value.nodeIds !== undefined)) ctx.addIssue({ code: 'custom', message: 'Only keep requires nodeIds' });
});
export const proposalListInput = z.strictObject({ proposalId: commandId.optional() });
