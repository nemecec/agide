import { describe, expect, it } from 'vitest';
import { DEFAULT_COORD_SETTINGS, TRUSTED_SENDERS_MAX } from '../../../../core/coord/settings';
import { settingsFormOf, settingsInputOf, type SettingsForm } from './settingsModel';

const form = (over: Partial<SettingsForm['numbers']> = {}, rest: Partial<Omit<SettingsForm, 'numbers'>> = {}): SettingsForm => {
  const base = settingsFormOf(DEFAULT_COORD_SETTINGS);
  return { ...base, ...rest, numbers: { ...base.numbers, ...over } };
};

describe('the coordination settings form', () => {
  it('sends back the defaults it was filled with', () => {
    const { input, errors } = settingsInputOf(form());
    expect(errors, 'no message').toEqual({});
    expect(input, 'every setting').toEqual({
      waitSeconds: 115,
      claimSeconds: 120,
      offerMinutes: 10,
      diskPollSeconds: 5,
      dockerPollSeconds: 60,
      waitAlertMinutes: 15,
      messages: { retentionDays: 7, enabled: true },
      trustedSenders: [],
      cliCrossSession: false,
    });
  });

  it('sends the switches and the trusted senders as set', () => {
    const { input } = settingsInputOf(form({}, { messagesEnabled: false, cliCrossSession: true, trustedSenders: ['leaf-1'] }));
    expect(input, 'the switches and the list').toMatchObject({ messages: { enabled: false }, cliCrossSession: true, trustedSenders: ['leaf-1'] });
  });

  it('says an empty field and a number that is not whole', () => {
    expect(settingsInputOf(form({ waitSeconds: '', retentionDays: '2.5' })).errors, 'the messages').toEqual({ waitSeconds: 'Required', retentionDays: 'A whole number' });
  });

  it('shows the bounds of the contract’s schema at their fields', () => {
    expect(settingsInputOf(form({ waitSeconds: '116', claimSeconds: '9', retentionDays: '0' })).errors, 'the bounds').toEqual({ waitSeconds: 'At most 115', claimSeconds: 'At least 10', retentionDays: 'At least 1' });
    const many = Array.from({ length: TRUSTED_SENDERS_MAX + 1 }, (_, index) => `leaf-${index}`);
    expect(settingsInputOf(form({}, { trustedSenders: many })).errors.trustedSenders, 'too many trusted senders').toBe(`At most ${TRUSTED_SENDERS_MAX} entries`);
  });
});
