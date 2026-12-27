import { showSurface } from '../../layout/showSurface';
import { openSurface } from '../openSurface';
import type { SetupOpenResult, StepId } from '../../../core/setup/types';
import { api } from '../../api';
import { applySetupStatus } from './setupStore';

/**
 * Shows the leaf of a setup step. `setup_open` with a step recreates and focuses only that leaf and posts only that reminder
 * again. When the answer names no focused node, the leaf in the status is focused. Answers the words of a problem, or
 * undefined when the leaf is shown.
 */
export async function openSetupStep(step: StepId): Promise<string | undefined> {
  const opened = await api().invoke<SetupOpenResult>('setup_open', { step });
  if (!opened.ok) return opened.error.message;
  applySetupStatus(opened.value.status);
  const { status, focusedNodeId } = opened.value;
  if (!status.needed) return 'This profile uses the sign-ins of your environment, so it has no setup steps.';
  if (focusedNodeId !== undefined) { showSurface(); return undefined; }
  const leafId = status.steps.find((candidate) => candidate.id === step)?.leafId;
  if (leafId === undefined) return 'This step is done already.';
  const focused = await openSurface(leafId);
  return focused.ok ? undefined : focused.error.message;
}
