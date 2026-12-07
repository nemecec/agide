import { pendingSteps } from './steps';
import type { SetupStatus, StepId } from './types';

/** What seeding or `setup_open` creates for the steps that are not done. */
export interface SeedingPlan {
  /** The setup folder is missing and a leaf has to go in it. */
  readonly createFolder: boolean;
  /** Steps without a leaf, in table order. */
  readonly createLeaves: readonly StepId[];
  /** Steps without an open reminder, skipped ones included, in table order. */
  readonly postReminders: readonly StepId[];
}

/** Done steps get nothing. A step with its leaf and its reminder gets nothing, so a second pass is a no-op. */
export function planSeeding(status: SetupStatus): SeedingPlan {
  if (!status.needed) return { createFolder: false, createLeaves: [], postReminders: [] };
  const pending = pendingSteps(status);
  const createLeaves = pending.filter((step) => step.leafId === undefined).map((step) => step.id);
  return {
    createFolder: status.folderId === undefined && createLeaves.length > 0,
    createLeaves,
    postReminders: pending.filter((step) => step.itemId === undefined).map((step) => step.id),
  };
}

/**
 * What opening one step creates: its leaf (and the folder when that is missing) whatever its state, and its reminder when
 * the step is not done and has none. The other steps are left as they are.
 */
export function planStep(status: SetupStatus, step: StepId): SeedingPlan {
  const target = status.steps.find((candidate) => candidate.id === step);
  if (!status.needed || target === undefined) return { createFolder: false, createLeaves: [], postReminders: [] };
  const needsLeaf = target.leafId === undefined;
  return {
    createFolder: status.folderId === undefined && needsLeaf,
    createLeaves: needsLeaf ? [step] : [],
    postReminders: target.state !== 'done' && target.itemId === undefined ? [step] : [],
  };
}
