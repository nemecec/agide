import { z } from 'zod';
import { cleanupPayloadSchema, cleanupPreviewSchema, cleanupResultSchema, cleanupPreviewFits } from '../proposals/cleanupSchemas';
import type { CleanupPayload, CleanupPreview, CleanupResult } from '../proposals/types';
import type { InboxItem } from '../inbox/types';
export interface AutomaticStatus {
  readonly kind: 'janitor-run'; readonly version: 1; readonly runId: string;
  readonly payload: CleanupPayload; readonly preview: CleanupPreview; readonly result: CleanupResult; readonly interrupted: boolean;
}
export const automaticStatusSchema = z.strictObject({ kind: z.literal('janitor-run'), version: z.literal(1), runId: z.string().regex(/^janrun_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i), payload: cleanupPayloadSchema, preview: cleanupPreviewSchema, result: cleanupResultSchema, interrupted: z.boolean() }).refine(value => cleanupPreviewFits(value.preview, value.payload) && new Set(value.result.outcomes.map(o => o.nodeId)).size === value.result.outcomes.length && value.result.outcomes.every(o => value.payload.matches.some(m => m.nodeId === o.nodeId)));
export function automaticStatusOf(item: Pick<InboxItem, 'source' | 'textAuthor' | 'kind' | 'origin' | 'payload'>): AutomaticStatus | undefined {
  if (item.source !== 'app' || item.textAuthor !== 'app' || item.kind !== 'status') return undefined;
  const parsed = automaticStatusSchema.safeParse(item.payload);
  return parsed.success && item.origin === `janitor:${parsed.data.payload.subject}` ? parsed.data : undefined;
}
