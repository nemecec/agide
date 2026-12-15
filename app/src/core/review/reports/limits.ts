import { REPORT_LIMITS } from './types';

/** The limits of one read of the reports; a test passes smaller ones to reach a limit with a small input. */
export type ReportLimits = { -readonly [K in keyof typeof REPORT_LIMITS]: number };

export function reportLimits(overrides: Partial<ReportLimits> = {}): ReportLimits {
  return { ...REPORT_LIMITS, ...overrides };
}
