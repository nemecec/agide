import { describe, expect, it } from 'vitest';
import type { Schedule } from '../../../core/inbox/types';
import { blankForm, checkForm, defaultStart, formFromSchedule, formatInZone, presetOfRule, presetRule, previewLine, repeatLabel, reminderUpdateInput, zoneOptions, type ReminderForm, type StoredTiming } from './reminderModel';

const NOW = Date.parse('2026-11-17T12:00:00Z');

const form = (patch: Partial<ReminderForm> = {}): ReminderForm => ({ title: 'Standup', details: '', start: '2026-11-18T09:00', tzid: 'Europe/Tallinn', preset: 'none', custom: '', catchUp: 'latest', ...patch });

describe('presetRule', () => {
  it('builds each preset from the start day', () => {
    expect(presetRule('none', '2026-11-18T09:00'), 'one-off').toBeUndefined();
    expect(presetRule('daily', '2026-11-18T09:00'), 'daily').toBe('FREQ=DAILY');
    expect(presetRule('weekdays', '2026-11-18T09:00'), 'weekdays').toBe('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    expect(presetRule('weekly', '2026-11-18T09:00'), 'weekly on a Wednesday').toBe('FREQ=WEEKLY;BYDAY=WE');
    expect(presetRule('weekly', '2026-11-22T09:00'), 'weekly on a Sunday').toBe('FREQ=WEEKLY;BYDAY=SU');
    expect(presetRule('monthly', '2026-11-18T09:00'), 'monthly on the 18th').toBe('FREQ=MONTHLY;BYMONTHDAY=18');
    expect(presetRule('daily', 'soon'), 'a start that is not a time gives no rule').toBeUndefined();
  });
});

describe('presetOfRule', () => {
  it('recognises a stored preset rule and treats any other rule as custom', () => {
    expect(presetOfRule(undefined, '2026-11-18T09:00'), 'no rule').toEqual({ preset: 'none', custom: '' });
    expect(presetOfRule('FREQ=WEEKLY;BYDAY=WE', '2026-11-18T09:00'), 'weekly on the start day').toEqual({ preset: 'weekly', custom: '' });
    expect(presetOfRule('FREQ=WEEKLY;BYDAY=MO', '2026-11-18T09:00'), 'weekly on another day is custom').toEqual({ preset: 'custom', custom: 'FREQ=WEEKLY;BYDAY=MO' });
    expect(presetOfRule('RRULE:FREQ=DAILY', '2026-11-18T09:00'), 'the RRULE prefix is ignored').toEqual({ preset: 'daily', custom: '' });
  });
});

describe('forms', () => {
  it('starts a new reminder at the next whole hour in its zone', () => {
    expect(defaultStart(NOW, 'Europe/Tallinn'), '12:00 UTC is 14:00 in Tallinn, so 15:00').toBe('2026-11-17T15:00');
    expect(defaultStart(NOW + 60_000, 'UTC'), 'after the hour, the next one').toBe('2026-11-17T13:00');
    expect(blankForm(NOW, 'UTC'), 'blank form').toEqual({ title: '', details: '', start: '2026-11-17T13:00', tzid: 'UTC', preset: 'none', custom: '', catchUp: 'latest' });
  });

  it('fills the form from a stored reminder with its preset', () => {
    const schedule = { id: 's', kind: 'reminder', folderId: null, title: 'T', details: 'D', dtstart: '2026-11-18T09:00', tzid: 'UTC', rrule: 'FREQ=DAILY', catchUp: 'each', enabled: true, createdAt: '', updatedAt: '' } satisfies Schedule;
    expect(formFromSchedule(schedule), 'form of a daily reminder').toEqual({ title: 'T', details: 'D', start: '2026-11-18T09:00', tzid: 'UTC', preset: 'daily', custom: '', catchUp: 'each' });
  });

  it('offers the current zone first and no duplicate', () => {
    const zones = zoneOptions('Asia/Tokyo');
    expect(zones[0], 'the current zone leads').toBe('Asia/Tokyo');
    expect(new Set(zones).size, 'no duplicates').toBe(zones.length);
    expect(zones, 'UTC is offered').toContain('UTC');
  });
});

describe('checkForm', () => {
  const failure = (patch: Partial<ReminderForm>) => {
    const result = checkForm(form(patch), NOW);
    return result.ok ? undefined : { field: result.field, message: result.message };
  };

  it('accepts a one-off and previews its time', () => {
    const result = checkForm(form(), NOW);
    expect(result.ok, 'valid').toBe(true);
    if (!result.ok) return;
    expect(result.values, 'values for the command').toEqual({ title: 'Standup', details: null, dtstart: '2026-11-18T09:00', tzid: 'Europe/Tallinn', rrule: null, catchUp: 'latest' });
    expect(result.next, 'one occurrence').toEqual([Date.parse('2026-11-18T07:00:00Z')]);
    expect(previewLine(result.next, 'Europe/Tallinn'), 'preview of a one-off').toBe('Next: Wed, Nov 18, 09:00, then no more');
  });

  it('previews the next two occurrences of a preset rule and keeps details as typed', () => {
    const result = checkForm(form({ preset: 'weekdays', start: '2026-11-18T09:00', details: ' Bring notes ' }), NOW);
    expect(result.ok, 'valid').toBe(true);
    if (!result.ok) return;
    expect(result.values.rrule, 'rule from the preset').toBe('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    expect(result.values.details, 'details keep their text').toBe(' Bring notes ');
    expect(previewLine(result.next, 'Europe/Tallinn'), 'two occurrences').toBe('Next: Wed, Nov 18, 09:00, then Thu, Nov 19, 09:00');
  });

  it('skips occurrences before now when the start lies in the past', () => {
    const result = checkForm(form({ preset: 'daily', start: '2026-11-01T09:00' }), NOW);
    expect(result.ok && result.next[0], 'the first occurrence from now on').toBe(Date.parse('2026-11-18T07:00:00Z'));
  });

  it('shows the message of the rule parser for a custom rule', () => {
    expect(failure({ preset: 'custom', custom: 'FREQ=HOURLY' }), 'unsupported frequency').toEqual({ field: 'rule', message: 'FREQ must be DAILY, WEEKLY, MONTHLY or YEARLY' });
    expect(failure({ preset: 'custom', custom: 'FREQ=DAILY;BYHOUR=25' }), 'bad hour').toEqual({ field: 'rule', message: 'BYHOUR must list numbers from 0 to 23' });
    expect(failure({ preset: 'custom', custom: '   ' })?.field, 'empty custom rule').toBe('rule');
    const ok = checkForm(form({ preset: 'custom', custom: 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE' }), NOW);
    expect(ok.ok && ok.values.rrule, 'the prefix is dropped').toBe('FREQ=WEEKLY;BYDAY=MO,WE');
  });

  it('refuses an empty or long title, an unknown zone, a start that is not a time, and a start or rule in the past', () => {
    expect(failure({ title: '  ' })?.field, 'empty title').toBe('title');
    expect(failure({ title: 'x'.repeat(141) })?.field, 'long title').toBe('title');
    expect(failure({ tzid: 'Mars/Olympus' })?.field, 'zone').toBe('zone');
    expect(failure({ start: '' })?.field, 'empty start').toBe('start');
    expect(failure({ start: '2026-11-10T09:00' }), 'one-off in the past').toEqual({ field: 'start', message: 'The start is in the past' });
    expect(failure({ start: '9999-12-31T23:30', tzid: 'America/New_York' }), 'the year 10000 in UTC').toEqual({ field: 'start', message: 'The start is after the year 9999' });
    expect(failure({ preset: 'custom', custom: 'FREQ=DAILY;COUNT=1', start: '2026-11-10T09:00' }), 'rule that ended').toEqual({ field: 'rule', message: 'The rule has no occurrence from now on' });
  });
});

describe('checkForm of an existing reminder', () => {
  const past: StoredTiming = { dtstart: '2026-11-10T09:00', tzid: 'Europe/Tallinn' };
  const pastForm = form({ start: '2026-11-10T09:00', title: 'Renamed' });

  it('lets the title, details and catch-up change while the timing stays, even when no occurrence is left', () => {
    const result = checkForm(pastForm, NOW, past);
    expect(result.ok, 'a past one-off renames').toBe(true);
    if (!result.ok) return;
    expect(result.values, 'the stored timing goes back unchanged').toMatchObject({ title: 'Renamed', dtstart: '2026-11-10T09:00', tzid: 'Europe/Tallinn', rrule: null });
    expect(result.next, 'no time is left to preview').toEqual([]);
    const ended = checkForm(form({ preset: 'custom', custom: 'FREQ=DAILY;COUNT=1', start: '2026-11-10T09:00' }), NOW, { ...past, rrule: 'FREQ=DAILY;COUNT=1' });
    expect(ended.ok, 'a rule that ended renames too').toBe(true);
  });

  it('treats a stored rule with the RRULE: prefix as the same rule when the form shows it without', () => {
    const stored: StoredTiming = { ...past, rrule: 'RRULE:FREQ=DAILY;COUNT=1' };
    const ended = form({ preset: 'custom', custom: 'FREQ=DAILY;COUNT=1', start: '2026-11-10T09:00', title: 'Renamed' });
    const result = checkForm(ended, NOW, stored);
    expect(result.ok, 'an ended rule stored with the prefix renames').toBe(true);
    if (!result.ok) return;
    expect(reminderUpdateInput('r1', result.values, stored), 'the unchanged timing is left out of the update').toEqual({ reminderId: 'r1', title: 'Renamed', details: null, catchUp: 'latest' });
  });

  it('sends the timing again as soon as one of start, zone or rule differs from the stored one', () => {
    const stored: StoredTiming = { dtstart: '2026-11-18T09:00', tzid: 'Europe/Tallinn', rrule: 'FREQ=DAILY' };
    const values = (patch: Partial<ReminderForm>) => {
      const result = checkForm(form({ preset: 'daily', ...patch }), NOW, stored);
      if (!result.ok) throw new Error(result.message);
      return reminderUpdateInput('r1', result.values, stored);
    };
    expect(values({}), 'nothing of the timing when it is the stored one').not.toHaveProperty('dtstart');
    expect(values({ start: '2026-11-19T09:00' }), 'a new start').toMatchObject({ dtstart: '2026-11-19T09:00', tzid: 'Europe/Tallinn', rrule: 'FREQ=DAILY' });
    expect(values({ tzid: 'UTC' }), 'a new zone').toMatchObject({ dtstart: '2026-11-18T09:00', tzid: 'UTC' });
    expect(values({ preset: 'none' }), 'a rule removed').toMatchObject({ rrule: null });
  });

  it('checks the occurrence again as soon as the start, the zone or the rule changes', () => {
    const outcome = (patch: Partial<ReminderForm>, stored: StoredTiming = past) => {
      const result = checkForm({ ...pastForm, ...patch }, NOW, stored);
      return result.ok ? 'ok' : result.field;
    };
    expect(outcome({ start: '2026-11-11T09:00' }), 'another past start').toBe('start');
    expect(outcome({ tzid: 'UTC' }), 'another zone with the start in the past').toBe('start');
    expect(outcome({ preset: 'custom', custom: 'FREQ=DAILY;COUNT=1' }), 'a new rule that has ended').toBe('rule');
    expect(outcome({ start: '2026-11-19T09:00' }), 'a start in the future').toBe('ok');
  });

  it('takes a stored rule that a new reminder may not have, and refuses the same rule for a new one', () => {
    const rrule = 'FREQ=DAILY;INTERVAL=2,5';
    const old = form({ preset: 'custom', custom: rrule });
    const kept = checkForm({ ...old, title: 'Renamed' }, NOW, { dtstart: '2026-11-18T09:00', tzid: 'Europe/Tallinn', rrule: `RRULE:${rrule}` });
    expect(kept.ok, 'the stored rule stays').toBe(true);
    expect(checkForm(old, NOW), 'a new reminder').toEqual({ ok: false, field: 'rule', message: 'INTERVAL must be one number from 1 to 1000' });
  });

  it('still refuses a rule the parser rejects and an empty title', () => {
    const stored = { ...past, rrule: 'FREQ=HOURLY' };
    const result = checkForm(form({ preset: 'custom', custom: 'FREQ=HOURLY', start: '2026-11-10T09:00' }), NOW, stored);
    expect(result.ok ? '' : result.field, 'the rule is parsed even when unchanged').toBe('rule');
    expect(checkForm(form({ title: ' ', start: '2026-11-10T09:00' }), NOW, past).ok, 'empty title').toBe(false);
  });
});

describe('formatInZone', () => {
  it('writes weekday, date and a 24-hour time in the zone', () => {
    expect(formatInZone(Date.parse('2026-11-18T07:00:00Z'), 'Europe/Tallinn'), 'Tallinn').toBe('Wed, Nov 18, 09:00');
    expect(formatInZone(Date.parse('2026-11-18T00:00:00Z'), 'UTC'), 'midnight').toBe('Wed, Nov 18, 00:00');
  });
});

describe('repeatLabel', () => {
  it('names a preset and shows an unusual rule as stored', () => {
    expect(repeatLabel({ dtstart: '2026-11-18T09:00' }), 'one-off').toBe('Does not repeat');
    expect(repeatLabel({ dtstart: '2026-11-18T09:00', rrule: 'FREQ=MONTHLY;BYMONTHDAY=18' }), 'monthly').toBe('Every month on the start date');
    expect(repeatLabel({ dtstart: '2026-11-18T09:00', rrule: 'FREQ=DAILY;BYHOUR=9,17' }), 'custom').toBe('FREQ=DAILY;BYHOUR=9,17');
  });
});
