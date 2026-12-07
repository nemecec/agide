import type { Resolution } from '../inbox/types';
import type { ProfileSettings } from '../profile/types';
import type { CheckedStep, CheckResult, SetupState, SetupStatus, StepId, StepStatus } from './types';

export interface StepSpec {
  readonly id: StepId;
  readonly title: string;
  readonly required: boolean;
  /** The sentence of the reminder's details. Plain ASCII. */
  readonly summary: string;
}

/** The steps in the order of the tree (0052 section 3). */
export const STEP_TABLE: readonly StepSpec[] = [
  { id: 'login', title: 'Sign in to Claude', required: true, summary: 'Start a terminal for this profile and sign in to Claude there. The app does not read the credential.' },
  { id: 'git', title: 'Set the git identity', required: true, summary: 'Name and e-mail address that the commits of this profile carry.' },
  { id: 'copy', title: 'Copy settings from a Claude folder', required: false, summary: 'Copy the skills, commands and settings you tick from an existing Claude folder. The source is not changed.' },
  { id: 'github', title: 'Sign in to GitHub', required: false, summary: 'Sign in with the gh tool for this profile, so that pull requests and pushes work.' },
  { id: 'ssh', title: 'Choose an ssh key', required: false, summary: 'Name the ssh agent socket and the public key file that this profile uses.' },
];

export const specOf = (id: StepId): StepSpec => STEP_TABLE.find((spec) => spec.id === id) ?? STEP_TABLE[0]!;

/** What the inbox holds for one step: the open reminder, if any, and the latest one of all. */
export interface ReminderFacts {
  readonly open?: { readonly id: string };
  readonly latest?: { readonly id: string; readonly resolution?: Resolution };
}

export interface StepInputs {
  readonly settings: Pick<ProfileSettings, 'tools' | 'claudeConfig'>;
  /** The seeding marker and the copy record, from the state file of the profile. */
  readonly state: SetupState;
  /** The latest result of each tool check. Absent until the check ran once. */
  readonly checks: Readonly<Partial<Record<CheckedStep, CheckResult>>>;
  readonly reminders: Readonly<Partial<Record<StepId, ReminderFacts>>>;
  /** The leaf of each step in the setup folder. */
  readonly leaves: Readonly<Partial<Record<StepId, string>>>;
  readonly folderId?: string | undefined;
}

export const isIsolated = (settings: Pick<ProfileSettings, 'tools'>): boolean => settings.tools.mode === 'isolated';

/**
 * The copy step needs a Claude folder of the profile's own to copy into. A profile that uses the CLI's own folder has no
 * copy step: no leaf, no reminder, not in the status.
 */
export const stepApplies = (id: StepId, settings: Pick<ProfileSettings, 'tools' | 'claudeConfig'>): boolean => id !== 'copy' || (isIsolated(settings) && settings.claudeConfig.mode === 'directory');

function doneFromSettings(id: StepId, inputs: StepInputs): boolean | undefined {
  const tools = inputs.settings.tools;
  switch (id) {
    case 'git':
      return tools.mode === 'isolated' && tools.git !== undefined;
    case 'ssh':
      return tools.mode === 'isolated' && tools.ssh !== undefined;
    case 'copy':
      return inputs.state.copy !== undefined;
    default:
      return undefined;
  }
}

/**
 * A step is done by its check or its settings. Before a tool check has run, a step whose latest reminder the app resolved
 * as done keeps counting as done, so the status does not flicker at start.
 */
function isDone(id: StepId, inputs: StepInputs): boolean {
  const fromSettings = doneFromSettings(id, inputs);
  if (fromSettings !== undefined) return fromSettings;
  const check = inputs.checks[id as CheckedStep];
  return check?.ok ?? inputs.reminders[id]?.latest?.resolution === 'acted';
}

/**
 * The state of every step. A step that is not done is `open` before the first seeding. After it, a step is `open` while
 * its reminder is open, and `skipped` when none is: the user dismissed it, deleted its leaf, or the reminder is gone.
 * The one exception is the login: a login that was done and fails now is open, and `loginRepostDue` tells the caller to
 * post the reminder again.
 */
export function computeSteps(inputs: StepInputs): SetupStatus {
  if (!isIsolated(inputs.settings)) return { needed: false, steps: [], allSet: true };
  const seeded = inputs.state.seededAt !== undefined;
  const steps: StepStatus[] = STEP_TABLE.filter((spec) => stepApplies(spec.id, inputs.settings)).map((spec) => {
    const facts = inputs.reminders[spec.id];
    const leafId = inputs.leaves[spec.id];
    const detail = inputs.checks[spec.id as CheckedStep]?.detail;
    let state: StepStatus['state'];
    if (isDone(spec.id, inputs)) state = 'done';
    else if (!seeded || facts?.open !== undefined) state = 'open';
    else if (spec.id === 'login' && loginRepostDue(inputs)) state = 'open';
    else state = 'skipped';
    return {
      id: spec.id,
      title: spec.title,
      required: spec.required,
      state,
      ...(detail === undefined ? {} : { detail }),
      ...(leafId === undefined ? {} : { leafId }),
      ...(facts?.open === undefined ? {} : { itemId: facts.open.id }),
    };
  });
  return { needed: true, ...(inputs.folderId === undefined ? {} : { folderId: inputs.folderId }), steps, allSet: steps.every((step) => !step.required || step.state === 'done') };
}

/**
 * The login check failed, the latest login reminder was resolved as done by the app, and none is open: the sign-in was lost.
 * Only the login is posted again (0052 section 4).
 */
export function loginRepostDue(inputs: Pick<StepInputs, 'checks' | 'reminders' | 'state'>): boolean {
  if (inputs.state.seededAt === undefined) return false;
  const facts = inputs.reminders['login'];
  return inputs.checks.login?.ok === false && facts?.open === undefined && facts?.latest?.resolution === 'acted';
}

/** The steps that still need the user, in table order: not done, skipped ones included. */
export const pendingSteps = (status: SetupStatus): StepStatus[] => status.steps.filter((step) => step.state !== 'done');
