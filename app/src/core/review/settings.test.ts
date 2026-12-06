import { describe, expect, it } from 'vitest';
import { DISK_HOME_MAX_AMOUNT_MIB } from '../coord/types';
import { resolveReviewSettings, reviewSettingsSchema } from './settings';

describe('review settings: the free disk a check books', () => {
  it('reads 2,048 MiB when the profile names none, and the profile value otherwise', () => {
    expect(resolveReviewSettings(undefined).checkDiskMiB, 'no review settings').toBe(2_048);
    expect(resolveReviewSettings({ maxConcurrentChecks: 2 }).checkDiskMiB, 'review settings without the key').toBe(2_048);
    expect(resolveReviewSettings({ checkDiskMiB: 4_096 }).checkDiskMiB, 'the profile value').toBe(4_096);
  });

  it('accepts whole MiB from 1 up to what one lease of disk-home may reserve', () => {
    const accepted = (value: number): boolean => reviewSettingsSchema.safeParse({ checkDiskMiB: value }).success;
    expect([accepted(1), accepted(DISK_HOME_MAX_AMOUNT_MIB)], 'the two ends').toEqual([true, true]);
    expect([accepted(0), accepted(DISK_HOME_MAX_AMOUNT_MIB + 1), accepted(1.5), accepted(-1)], 'zero, past the most of one lease, a fraction, negative').toEqual([false, false, false, false]);
  });
});
