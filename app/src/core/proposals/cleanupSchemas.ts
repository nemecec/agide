import { z } from 'zod';
import type { CleanupPreview, CleanupPayload } from './types';
export const PREVIEW_LINE_MAX = 20_000;
export const PREVIEW_VALUE_MAX = 20_000;
export const PREVIEW_TEXT_MAX = 20_000;
export const PREVIEW_LABEL_MAX = 200;
export const PREVIEW_FACTS_MAX = 200;
export const PREVIEW_QUOTES_MAX = 200;
export const PREVIEW_MATCHES_MAX = 20;
const id = z.string().min(1).max(200);
const subject = z.enum(['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab']);
const afterDays = z.number().int().min(1).max(365);
const check = z.enum(['clean', 'branch', 'pushed', 'merged', 'quiet', 'content', 'protected']);
export const appLineSchema = z.strictObject({
  line: z.string().min(1).max(PREVIEW_LINE_MAX),
  facts: z.array(z.strictObject({ label: z.string().min(1).max(PREVIEW_LABEL_MAX), value: z.string().max(PREVIEW_VALUE_MAX) })).max(PREVIEW_FACTS_MAX),
  quotes: z.array(z.strictObject({ label: z.string().min(1).max(PREVIEW_LABEL_MAX), text: z.string().max(PREVIEW_TEXT_MAX) })).max(PREVIEW_QUOTES_MAX),
});

export const cleanupPayloadSchema = z.strictObject({ ruleId: id, subject, folderId: id.nullable(), afterDays, matches: z.array(z.strictObject({
    nodeId: id, removes: z.array(id).max(10_000), since: z.string(),
    worktree: z.strictObject({ identity: z.string().min(1), path: z.string(), branch: z.string(), deletesBranch: z.boolean(), mergedAt: z.string().exactOptional(), ignored: z.array(z.string()).max(10_000), listedAt: z.string() }).exactOptional(),
    reviewReason: z.enum(['ignored', 'startup', 'live-view', 'rejected']).exactOptional(), startupBacklog: z.literal(true).exactOptional(), liveViewNodeIds: z.array(id).max(10_000).refine(ids => new Set(ids).size === ids.length).exactOptional(),
    directoryStays: z.string().exactOptional(),
  }).refine(match => match.liveViewNodeIds?.every(id => match.removes.includes(id)) ?? true)).min(1).max(20) });
export const cleanupResultSchema = z.strictObject({ outcomes: z.array(z.strictObject({ nodeId: id, outcome: z.enum(['cleaned', 'kept', 'skipped', 'failed']), check: check.exactOptional(), worktree: z.literal('removed').exactOptional(), branch: z.enum(['deleted', 'stays']).exactOptional(), branchFailed: z.literal(true).exactOptional(), reason: z.string().max(500).exactOptional() })) });
export const cleanupPreviewSchema = appLineSchema.extend({ alwaysRule: appLineSchema.exactOptional(), matches: z.array(appLineSchema.extend({ nodeId: id })).min(1).max(PREVIEW_MATCHES_MAX) });
export function cleanupPreviewFits(preview: CleanupPreview, payload: CleanupPayload): boolean {
 return preview.matches.length === payload.matches.length && preview.matches.every((line, index) => line.nodeId === payload.matches[index]?.nodeId);
}
