import { occurrences, parseRRule, parseStoredRRule, type RuleSpec } from '../../../core/inbox/rrule';
import type { CatchUp, Schedule } from '../../../core/inbox/types';
import { formatWall, isValidZone, parseWall, utcToWall, type Wall } from '../../../core/inbox/zoned';
import { systemZone } from './taskModel';

export type RepeatPreset = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom';

export const REPEAT_LABELS: Readonly<Record<RepeatPreset, string>> = {
  none: 'Does not repeat',
  daily: 'Every day',
  weekdays: 'Every weekday',
  weekly: 'Every week on the start day',
  monthly: 'Every month on the start date',
  custom: 'Custom rule',
};

export const CATCH_UP_LABELS: Readonly<Record<CatchUp, string>> = {
  latest: 'Remind once about the latest missed time',
  each: 'Remind about every missed time',
  none: 'Skip missed times',
};

const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

/** The form of the reminder dialog. `start` is the value of a `datetime-local` input, in `tzid`. */
export interface ReminderForm {
  readonly title: string;
  readonly details: string;
  readonly start: string;
  readonly tzid: string;
  readonly preset: RepeatPreset;
  readonly custom: string;
  readonly catchUp: CatchUp;
}

const startWall = (start: string): Wall | undefined => {
  try {
    return parseWall(start);
  } catch {
    return undefined;
  }
};

/** The rule a preset stands for, from the start day; `undefined` for a one-off, and for a start that is not a time. */
export function presetRule(preset: Exclude<RepeatPreset, 'custom'>, start: string): string | undefined {
  const wall = startWall(start);
  if (wall === undefined) return undefined;
  switch (preset) {
    case 'none':
      return undefined;
    case 'daily':
      return 'FREQ=DAILY';
    case 'weekdays':
      return 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
    case 'weekly':
      return `FREQ=WEEKLY;BYDAY=${WEEKDAYS[(new Date(Date.UTC(wall.y, wall.m - 1, wall.d)).getUTCDay() + 6) % 7]}`;
    case 'monthly':
      return `FREQ=MONTHLY;BYMONTHDAY=${wall.d}`;
  }
}

const PRESETS: readonly Exclude<RepeatPreset, 'custom'>[] = ['none', 'daily', 'weekdays', 'weekly', 'monthly'];

const bareRule = (rule: string): string => rule.trim().replace(/^RRULE:/, '');

/** The preset that stands for a stored rule from this start, or `custom` with the rule text. */
export function presetOfRule(rrule: string | undefined, start: string): { preset: RepeatPreset; custom: string } {
  const stored = rrule === undefined ? undefined : bareRule(rrule);
  const match = PRESETS.find((preset) => presetRule(preset, start) === stored);
  return match === undefined ? { preset: 'custom', custom: stored ?? '' } : { preset: match, custom: '' };
}

/** The first whole hour after `nowMs` in `zone`, as the start of a new reminder. */
export function defaultStart(nowMs: number, zone: string = systemZone()): string {
  const hour = 3_600_000;
  return formatWall(utcToWall(Math.floor(nowMs / hour) * hour + hour, zone));
}

export const blankForm = (nowMs: number, zone: string = systemZone()): ReminderForm => ({ title: '', details: '', start: defaultStart(nowMs, zone), tzid: zone, preset: 'none', custom: '', catchUp: 'latest' });

export function formFromSchedule(schedule: Schedule): ReminderForm {
  return {
    title: schedule.title,
    details: schedule.details ?? '',
    start: schedule.dtstart,
    tzid: schedule.tzid,
    ...presetOfRule(schedule.rrule, schedule.dtstart),
    catchUp: schedule.catchUp,
  };
}

/** The zones the dialog offers: the current one first, then the system zone, UTC and every zone the runtime knows. */
export function zoneOptions(current: string): string[] {
  let known: string[] = [];
  try {
    known = Intl.supportedValuesOf('timeZone');
  } catch {
    known = [];
  }
  return [...new Set([current, systemZone(), 'UTC', ...known])].filter(isValidZone);
}

/** The values the reminder commands take, from a checked form. `rrule` and `details` are `null` where an update clears them. */
export interface ReminderValues {
  readonly title: string;
  readonly details: string | null;
  readonly dtstart: string;
  readonly tzid: string;
  readonly rrule: string | null;
  readonly catchUp: CatchUp;
}

export type FormField = 'title' | 'start' | 'zone' | 'rule';

export type FormCheck =
  | { readonly ok: true; readonly values: ReminderValues; readonly next: readonly number[] }
  | { readonly ok: false; readonly field: FormField; readonly message: string };

/** The timing a stored reminder has now; while a form leaves it as it is, the store asks for no occurrence from now on. */
export type StoredTiming = Pick<Schedule, 'dtstart' | 'tzid' | 'rrule'>;

export type TimingCheck =
  | { readonly ok: true; readonly rrule: string | null; readonly next: readonly number[] }
  | { readonly ok: false; readonly field: Exclude<FormField, 'title'>; readonly message: string };

/** The rule text of a stored timing without the `RRULE:` prefix, which the parser reads the same way; `null` for a one-off or without a stored timing. */
const storedRule = (stored: StoredTiming | undefined): string | null => (stored?.rrule === undefined ? null : bareRule(stored.rrule));

/** Whether start, zone and rule are the stored ones. */
const keepsTiming = (stored: StoredTiming | undefined, start: string, tzid: string, rrule: string | null): boolean =>
  stored !== undefined && stored.dtstart === start && stored.tzid === tzid && storedRule(stored) === rrule;

function upcoming(wall: Wall, tzid: string, rule: RuleSpec | undefined, nowMs: number, count: number): number[] {
  const found: number[] = [];
  for (const instant of occurrences(wall, tzid, rule, nowMs)) {
    if (instant < nowMs) continue;
    found.push(instant);
    if (found.length >= count) break;
  }
  return found;
}

/** The problem with a title, if any. */
export const titleProblem = (title: string): string | undefined => (title.trim() === '' || title.trim().length > 140 ? 'Enter a title of 1 to 140 characters' : undefined);

/**
 * Checks the zone, the start and the rule the way the store does, so a rule that the store refuses shows as an error line before the user
 * saves: the text of the rule parser's error, or that no occurrence is left from now on. On success it gives the next two occurrences.
 * For a reminder that exists, `stored` is its timing: a form that keeps start, zone and rule needs no occurrence, as in the store, so a
 * reminder with no time left can still change its title.
 */
export function checkTiming(form: Pick<ReminderForm, 'start' | 'tzid' | 'preset' | 'custom'>, nowMs: number, stored?: StoredTiming): TimingCheck {
  if (!isValidZone(form.tzid)) return { ok: false, field: 'zone', message: `${form.tzid} is not a time zone` };
  const wall = startWall(form.start);
  if (wall === undefined) return { ok: false, field: 'start', message: 'Enter the start as a date and a time' };
  const rrule = form.preset === 'custom' ? bareRule(form.custom) : (presetRule(form.preset, form.start) ?? null);
  if (rrule === '') return { ok: false, field: 'rule', message: 'Enter a rule such as FREQ=WEEKLY;BYDAY=MO,WE' };
  let rule: RuleSpec | undefined;
  try {
    rule = rrule === null ? undefined : rrule === storedRule(stored) ? parseStoredRRule(rrule) : parseRRule(rrule);
  } catch (error) {
    return { ok: false, field: 'rule', message: error instanceof Error ? error.message : String(error) };
  }
  const next = upcoming(wall, form.tzid, rule, nowMs, 2);
  if (next.length > 0 || keepsTiming(stored, form.start, form.tzid, rrule)) return { ok: true, rrule, next };
  return rrule === null ? { ok: false, field: 'start', message: wall.y === 9999 ? 'The start is after the year 9999' : 'The start is in the past' } : { ok: false, field: 'rule', message: 'The rule has no occurrence from now on' };
}

/** The title, then the timing; the first problem wins. */
export function checkForm(form: ReminderForm, nowMs: number, stored?: StoredTiming): FormCheck {
  const problem = titleProblem(form.title);
  if (problem !== undefined) return { ok: false, field: 'title', message: problem };
  const timing = checkTiming(form, nowMs, stored);
  if (!timing.ok) return timing;
  const details = form.details.trim();
  return { ok: true, values: { title: form.title.trim(), details: details === '' ? null : form.details, dtstart: form.start, tzid: form.tzid, rrule: timing.rrule, catchUp: form.catchUp }, next: timing.next };
}

/**
 * The input of `reminder_update` for a checked form. Start, zone and rule are left out while they are the stored ones, so the store does
 * not compute the next time again for a rename and does not see the rule text of the dialog as another rule.
 */
export function reminderUpdateInput(reminderId: string, values: ReminderValues, stored: StoredTiming): Record<string, unknown> {
  const { dtstart, tzid, rrule, ...rest } = values;
  return keepsTiming(stored, dtstart, tzid, rrule) ? { reminderId, ...rest } : { reminderId, ...rest, dtstart, tzid, rrule };
}

/** `Wed, Nov 18, 09:00` in the zone of the reminder. */
export function formatInZone(ms: number, tzid: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tzid, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms);
  const part = (type: string): string => parts.find((candidate) => candidate.type === type)?.value ?? '';
  return `${part('weekday')}, ${part('month')} ${part('day')}, ${part('hour')}:${part('minute')}`;
}

/** The line under the form: `Next: Wed, Nov 18, 09:00, then Thu, Nov 19, 09:00`. */
export function previewLine(next: readonly number[], tzid: string): string {
  const [first, second] = next;
  if (first === undefined) return '';
  return second === undefined ? `Next: ${formatInZone(first, tzid)}, then no more` : `Next: ${formatInZone(first, tzid)}, then ${formatInZone(second, tzid)}`;
}

/** The repeat column of the reminder list. The rule text of an unusual rule is shown as it is stored. */
export function repeatLabel(schedule: Pick<Schedule, 'rrule' | 'dtstart'>): string {
  const { preset, custom } = presetOfRule(schedule.rrule, schedule.dtstart);
  return preset === 'custom' ? custom : REPEAT_LABELS[preset];
}
