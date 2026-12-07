import { MESSAGE_MAX, type NewItem } from '../inbox/types';
import { specOf } from './steps';
import type { StepId } from './types';

export const SETUP_ORIGIN = 'setup';
export const reminderKey = (step: StepId): string => `setup:${step}`;

export interface ReminderOptions {
  /** The login reminder of a sign-in that was lost. */
  readonly again?: boolean;
}

/** The inbox item of a step (0052 section 4): low urgency, at the top level, linked to the step's leaf. */
export function buildReminder(step: StepId, leafId: string, options: ReminderOptions = {}): NewItem {
  const spec = specOf(step);
  const again = options.again === true && step === 'login';
  const message = again ? 'Sign in to Claude again' : spec.title;
  const details = again ? 'The sign-in of this profile no longer works. Start the login terminal from this step and sign in again.' : spec.summary;
  if (message.length > MESSAGE_MAX) throw new Error(`the reminder of step ${step} is longer than ${MESSAGE_MAX} characters`);
  return {
    folderId: null,
    kind: 'reminder',
    urgency: 'low',
    source: 'app',
    origin: SETUP_ORIGIN,
    linkNodeId: leafId,
    message,
    details,
    textAuthor: 'app',
    payload: { step },
    dedupeKey: reminderKey(step),
  };
}
