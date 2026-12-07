import { specOf } from '../../../core/setup/steps';
import type { StepId, StepState, StepStatus } from '../../../core/setup/types';
import { STEP_IDS } from '../../../core/setup/types';
import { SURFACE_CLAUDE_SESSION } from '../../../core/surfaces/types';
import type { SessionStatus } from '../../../core/session/types';
import type { TreeNode } from '../../../core/tree/types';

export const isStepId = (value: string): value is StepId => (STEP_IDS as readonly string[]).includes(value);

export const STATE_WORDS: Readonly<Record<StepState, string>> = { done: 'Done', open: 'Open', skipped: 'Skipped' };

/** The sentence under the title of a step: what it does. */
export const stepSummary = (id: StepId): string => specOf(id).summary;

export const findStep = (steps: readonly StepStatus[] | undefined, id: string): StepStatus | undefined => steps?.find((step) => step.id === id);

/** Steps whose state a tool check decides: the footer offers "Check again" for them. */
export const CHECKABLE: readonly StepId[] = ['login', 'github'];

/** The "Skip this step" action: a step that is not done and still has an open reminder. */
export const canSkip = (step: StepStatus): boolean => step.state === 'open' && step.itemId !== undefined;

/** Facts that stay true after a step is done, so the views show them in every state. */
export const AGENT_ACCESS_NOTE = 'Agents run as your user on this computer. This profile keeps credentials and settings apart, but an agent can read what your user can read.';
export const SSH_DEFAULT_KEYS_NOTE = 'Plain ssh and scp outside git still use your default keys.';
export const PERMISSION_MODE_NOTE =
  'New sessions start in auto mode unless you choose another: Claude decides with its safety classifier, and outward actions such as pushes, comments and messages still ask. Change this in the profile settings.';

/**
 * The session leaf of the newest login terminal that has not exited: among the session leaves of the setup folder, the one
 * with the highest order whose session is known and running. An exited terminal that comes first in the folder does not count.
 */
export function newestLiveSession(nodes: readonly TreeNode[], folderId: string | null, statuses: ReadonlyMap<string, SessionStatus>): string | undefined {
  const live = nodes
    .filter((node) => node.kind === 'leaf' && node.parentId === folderId && node.surfaceType === SURFACE_CLAUDE_SESSION)
    .filter((node) => node.kind === 'leaf' && (statuses.get(node.surfaceId) ?? 'exited') !== 'exited')
    .sort((a, b) => b.order - a.order);
  const newest = live[0];
  return newest?.kind === 'leaf' ? newest.surfaceId : undefined;
}
