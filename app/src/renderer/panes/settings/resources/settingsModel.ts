import { coordSettingsSchema, type CoordSettings, type CoordSettingsInput, type StartedTaskReach } from '../../../../core/coord/settings';
import { issueMessage } from './definitionModel';

/** The form of the coordination settings Dialog (0050 section 5.10) and its check with the contract's `coordSettingsSchema`. */

export const NUMBER_FIELDS = ['waitSeconds', 'claimSeconds', 'offerMinutes', 'diskPollSeconds', 'dockerPollSeconds', 'waitAlertMinutes', 'retentionDays'] as const;
export type NumberField = (typeof NUMBER_FIELDS)[number];

export interface SettingsForm {
  readonly numbers: Readonly<Record<NumberField, string>>;
  readonly messagesEnabled: boolean;
  /** Leaf ids. */
  readonly trustedSenders: readonly string[];
  readonly cliCrossSession: boolean;
  /** What a swarm agent may do about a task session it started when it wants to message it. */
  readonly swarmMayMessageStartedTasks: StartedTaskReach;
}

export type SettingsErrors = Partial<Record<NumberField | 'trustedSenders', string>>;

export function settingsFormOf(settings: CoordSettings): SettingsForm {
  return {
    numbers: {
      waitSeconds: String(settings.waitSeconds),
      claimSeconds: String(settings.claimSeconds),
      offerMinutes: String(settings.offerMinutes),
      diskPollSeconds: String(settings.diskPollSeconds),
      dockerPollSeconds: String(settings.dockerPollSeconds),
      waitAlertMinutes: String(settings.waitAlertMinutes),
      retentionDays: String(settings.messages.retentionDays),
    },
    messagesEnabled: settings.messages.enabled,
    trustedSenders: [...settings.trustedSenders],
    cliCrossSession: settings.cliCrossSession,
    swarmMayMessageStartedTasks: settings.swarmMayMessageStartedTasks,
  };
}

const WHOLE = /^\d+$/;

/** The settings the form describes, checked with the schema, or a message per field. Every number is required. */
export function settingsInputOf(form: SettingsForm): { readonly input?: CoordSettingsInput; readonly errors: SettingsErrors } {
  const errors: SettingsErrors = {};
  const value = (field: NumberField): number => {
    const typed = form.numbers[field].trim();
    if (typed === '') errors[field] = 'Required';
    else if (!WHOLE.test(typed)) errors[field] = 'A whole number';
    return Number(typed);
  };
  const raw = {
    waitSeconds: value('waitSeconds'),
    claimSeconds: value('claimSeconds'),
    offerMinutes: value('offerMinutes'),
    diskPollSeconds: value('diskPollSeconds'),
    dockerPollSeconds: value('dockerPollSeconds'),
    waitAlertMinutes: value('waitAlertMinutes'),
    messages: { retentionDays: value('retentionDays'), enabled: form.messagesEnabled },
    trustedSenders: [...form.trustedSenders],
    cliCrossSession: form.cliCrossSession,
    swarmMayMessageStartedTasks: form.swarmMayMessageStartedTasks,
  };
  if (Object.keys(errors).length > 0) return { errors };
  const parsed = coordSettingsSchema.safeParse(raw);
  if (parsed.success) return { input: parsed.data, errors };
  for (const issue of parsed.error.issues) {
    const [first, second] = issue.path;
    const field: NumberField | 'trustedSenders' = first === 'messages' && second === 'retentionDays' ? 'retentionDays' : first === 'trustedSenders' ? 'trustedSenders' : (first as NumberField);
    errors[field] ??= issueMessage(issue as unknown as Parameters<typeof issueMessage>[0]);
  }
  return { errors };
}

/**
 * Only the settings that differ from the ones the Dialog opened with; `messages` only with its changed keys. The handler merges
 * what it is given, so a setting the user did not touch keeps whatever another view saved meanwhile.
 */
export function changedSettings(before: CoordSettings, input: CoordSettingsInput): CoordSettingsInput {
  const changes: Record<string, unknown> = {};
  for (const key of ['waitSeconds', 'claimSeconds', 'offerMinutes', 'diskPollSeconds', 'dockerPollSeconds', 'waitAlertMinutes', 'cliCrossSession', 'swarmMayMessageStartedTasks'] as const) {
    if (input[key] !== undefined && input[key] !== before[key]) changes[key] = input[key];
  }
  if (input.trustedSenders !== undefined && JSON.stringify(input.trustedSenders) !== JSON.stringify(before.trustedSenders)) changes.trustedSenders = input.trustedSenders;
  const messages: Record<string, unknown> = {};
  if (input.messages?.retentionDays !== undefined && input.messages.retentionDays !== before.messages.retentionDays) messages.retentionDays = input.messages.retentionDays;
  if (input.messages?.enabled !== undefined && input.messages.enabled !== before.messages.enabled) messages.enabled = input.messages.enabled;
  if (Object.keys(messages).length > 0) changes.messages = messages;
  return changes as CoordSettingsInput;
}
