import { z } from 'zod';
import { DISK_HOME_MAX_AMOUNT_MIB } from '../coord/types';
import { userPolicySchema, type UserPolicy } from './policy/schema';

/** Profile settings of the review module (0040 sections 6, 8.4, 13 and 16). Every key is optional. */
export const reviewSettingsSchema = z
  .object({
    /** List-price equivalent per local day, lowered by the effective policy's `reviewer.dailyBudgetUsd`. */
    dailyBudgetUsd: z.number().min(0).max(1_000).optional(),
    maxConcurrentChecks: z.number().int().min(1).max(8).optional(),
    /** The free disk in MiB a check run books on `disk-home` while it runs (0050 section 5.3), at most what one lease of it may reserve. */
    checkDiskMiB: z.number().int().min(1).max(DISK_HOME_MAX_AMOUNT_MIB).optional(),
    /** How long a summary or half a hunk must be in view in a focused window to count as seen. */
    dwellMs: z.number().int().min(200).max(30_000).optional(),
    /** The reading pace of rung E (0047 section 5.7): a hunk counts as read by dwell when all of it was in view for `dwellMs` plus `perLineMs` for each changed line, up to `maxMs`. */
    lineByLine: z
      .object({
        perLineMs: z.number().int().min(0).max(5_000).optional(),
        maxMs: z.number().int().min(1_000).max(120_000).optional(),
      })
      .strict()
      .optional(),
    /** The user-level overlay; it only tightens the project policy. */
    policy: userPolicySchema.optional(),
  })
  .strict();

export type ReviewSettingsInput = z.infer<typeof reviewSettingsSchema>;

export interface ReviewSettings {
  readonly dailyBudgetUsd: number;
  readonly maxConcurrentChecks: number;
  readonly checkDiskMiB: number;
  readonly dwellMs: number;
  readonly lineByLine: { readonly perLineMs: number; readonly maxMs: number };
  readonly policy: UserPolicy | undefined;
}

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = { dailyBudgetUsd: 5, maxConcurrentChecks: 1, checkDiskMiB: 2_048, dwellMs: 1_500, lineByLine: { perLineMs: 100, maxMs: 10_000 }, policy: undefined };

/** How long all of a hunk with `changedLines` changed lines must be in view at rung E: the dwell time plus the per-line time, up to the maximum (never below the dwell time itself). */
export function lineByLineDwellMs(settings: Pick<ReviewSettings, 'dwellMs' | 'lineByLine'>, changedLines: number): number {
  return Math.max(settings.dwellMs, Math.min(settings.dwellMs + settings.lineByLine.perLineMs * changedLines, settings.lineByLine.maxMs));
}

export function resolveReviewSettings(input: ReviewSettingsInput | undefined): ReviewSettings {
  return {
    dailyBudgetUsd: input?.dailyBudgetUsd ?? DEFAULT_REVIEW_SETTINGS.dailyBudgetUsd,
    maxConcurrentChecks: input?.maxConcurrentChecks ?? DEFAULT_REVIEW_SETTINGS.maxConcurrentChecks,
    checkDiskMiB: input?.checkDiskMiB ?? DEFAULT_REVIEW_SETTINGS.checkDiskMiB,
    dwellMs: input?.dwellMs ?? DEFAULT_REVIEW_SETTINGS.dwellMs,
    lineByLine: {
      perLineMs: input?.lineByLine?.perLineMs ?? DEFAULT_REVIEW_SETTINGS.lineByLine.perLineMs,
      maxMs: input?.lineByLine?.maxMs ?? DEFAULT_REVIEW_SETTINGS.lineByLine.maxMs,
    },
    policy: input?.policy,
  };
}
