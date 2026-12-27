import { z } from 'zod';
import type { StoredReason } from '../schemas';

export const UNREADABLE = 'stored review data cannot be read';
/** The reason of a changeset with a stored value that cannot be read. */
export const UNREADABLE_REASON = 'data.unreadable';

const told = new Set<string>();

/** Names a stored row that cannot be read in the log: its id, once in a run of the app, and nothing of its content. */
export function nameUnreadable(id: string): void {
  if (told.has(id)) return;
  told.add(id);
  console.warn(UNREADABLE, id);
}

/**
 * One stored row, or undefined when it holds a value that the app does not know. The log names the row.
 *
 * The schemas are those of the records, whose limits on a length are for the input: the app stores longer text of its own, such as
 * the message of a send-back or the error of a capture as the reason of a decision. A text or a list over a limit is readable.
 */
export function readStored<T>(schema: z.ZodType<T>, row: Record<string, unknown>, decode: () => unknown): T | undefined {
  try {
    const value = decode();
    if (timesValid(value)) {
      const parsed = schema.safeParse(value);
      if (parsed.success) return parsed.data;
      if (parsed.error.issues.every(isOverLength)) return value as T;
    }
  } catch { /* The stored value is not readable. */ }
  nameUnreadable(String(row['id'] ?? row['changeset_id'] ?? row['hash'] ?? row['job_id'] ?? row['check_id'] ?? row['report_id'] ?? row['scope']));
  return undefined;
}

/** A length that the schema gives exactly, as that of a hash, is no limit. */
const isOverLength = (issue: z.core.$ZodIssue): boolean => issue.code === 'too_big' && (issue.origin === 'string' || issue.origin === 'array') && issue.exact !== true;

export function unreadableReason(changesetId: string, part: string): StoredReason {
  return { changesetId, id: UNREADABLE_REASON, subject: '', source: 'policy', evidence: { part, message: UNREADABLE }, minRung: 'E', hard: true, createdAt: '1970-01-01T00:00:00.000Z' };
}

/** The times of a record (`createdAt`, or `requested_at` of a row) and of the messages of a thread. The evidence of a reason is free, so nothing else is looked into. */
function timesValid(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, child]) => {
    if (/(At|_at)$/.test(key)) return child === null || (typeof child === 'string' && Number.isFinite(Date.parse(child)));
    return key !== 'messages' || !Array.isArray(child) || child.every(timesValid);
  });
}

const baseJobSchema = z
  .object({
    id: z.string(),
    swarm_id: z.string(),
    commit_id: z.string(),
    policy_hash: z.string(),
    trigger: z.enum(['swarm_start', 'capture', 'user']),
    state: z.enum(['queued', 'running', 'confirming', 'green', 'red', 'not_run', 'cancelled']),
    check_ids: z.array(z.string()),
    requested_at: z.string(),
    ended_at: z.string().nullable(),
  })
  .refine((row) => ['queued', 'running', 'confirming'].includes(row.state) === (row.ended_at === null));

export function readBaseJob(row: Record<string, unknown>) {
  return readStored(baseJobSchema, row, () => ({ ...row, check_ids: JSON.parse(row['check_ids'] as string) }));
}
