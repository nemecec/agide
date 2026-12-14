import { describe, expect, it } from 'vitest';
import { DEFAULT_COORD_SETTINGS, TRUSTED_SENDERS_MAX } from '../../../../core/coord/settings';
import { changedSettings, settingsFormOf, settingsInputOf, type SettingsForm } from './settingsModel';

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
      swarmMayMessageStartedTasks: 'ask',
    });
  });

  it('sends the switches and the trusted senders as set', () => {
    const { input } = settingsInputOf(form({}, { messagesEnabled: false, cliCrossSession: true, trustedSenders: ['leaf-1'] }));
    expect(input, 'the switches and the list').toMatchObject({ messages: { enabled: false }, cliCrossSession: true, trustedSenders: ['leaf-1'] });
  });

  it('fills the choice about the task sessions of a swarm agent from the settings and sends it back', () => {
    for (const choice of ['ask', 'allow', 'never'] as const) {
      const opened = settingsFormOf({ ...DEFAULT_COORD_SETTINGS, swarmMayMessageStartedTasks: choice });
      expect(opened.swarmMayMessageStartedTasks, `the form shows ${choice}`).toBe(choice);
      expect(settingsInputOf(opened).input?.swarmMayMessageStartedTasks, `${choice} goes back unchanged`).toBe(choice);
    }
  });

  it('says what changed about the task sessions of a swarm agent and nothing when it did not', () => {
    const input = (choice: 'ask' | 'allow' | 'never') => settingsInputOf(form({}, { swarmMayMessageStartedTasks: choice })).input!;
    expect(changedSettings(DEFAULT_COORD_SETTINGS, input('never')), 'ask to never').toEqual({ swarmMayMessageStartedTasks: 'never' });
    expect(changedSettings({ ...DEFAULT_COORD_SETTINGS, swarmMayMessageStartedTasks: 'allow' }, input('ask')), 'allow to ask').toEqual({ swarmMayMessageStartedTasks: 'ask' });
    expect(changedSettings(DEFAULT_COORD_SETTINGS, input('ask')), 'ask to ask').toEqual({});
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
