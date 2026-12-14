import { describe, expect, it } from 'vitest';
import { profileSettingsSchema, defaultSettings } from '../profile/schemas';
import { coordSettingsSchema, DEFAULT_COORD_SETTINGS, pruneTrustedSenders, resolveCoordSettings, TRUSTED_SENDERS_MAX } from './settings';

describe('coordination settings', () => {
  it('reads absent keys as the defaults of the record', () => {
    expect(resolveCoordSettings(undefined), 'no settings').toEqual(DEFAULT_COORD_SETTINGS);
    expect(DEFAULT_COORD_SETTINGS, 'the defaults').toEqual({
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

  it('keeps the keys a profile sets and fills the rest', () => {
    const resolved = resolveCoordSettings({ waitSeconds: 30, messages: { enabled: false }, trustedSenders: ['n1', 'n1', 'n2'], cliCrossSession: true });
    expect(resolved.waitSeconds, 'a set key').toBe(30);
    expect(resolved.claimSeconds, 'an absent key').toBe(120);
    expect(resolved.messages, 'one key of the group').toEqual({ retentionDays: 7, enabled: false });
    expect(resolved.trustedSenders, 'each leaf once').toEqual(['n1', 'n2']);
    expect(resolved.cliCrossSession, 'the CLI channel switched on').toBe(true);
    expect(resolved.swarmMayMessageStartedTasks, 'absent: ask').toBe('ask');
  });

  it.each(['ask', 'allow', 'never'] as const)('keeps the choice %s for messages from a swarm agent to a task session it started', (choice) => {
    expect(resolveCoordSettings({ swarmMayMessageStartedTasks: choice }).swarmMayMessageStartedTasks, 'the stored choice').toBe(choice);
    expect(coordSettingsSchema.safeParse({ swarmMayMessageStartedTasks: choice }).success, 'accepted').toBe(true);
  });

  it.each([
    ['a wait above 115 seconds', { waitSeconds: 116 }],
    ['a negative wait', { waitSeconds: -1 }],
    ['a claim window under 10 seconds', { claimSeconds: 9 }],
    ['an offer of 0 minutes', { offerMinutes: 0 }],
    ['a disk poll of 0 seconds', { diskPollSeconds: 0 }],
    ['a Docker poll under 10 seconds', { dockerPollSeconds: 9 }],
    ['a retention of 0 days', { messages: { retentionDays: 0 } }],
    ['too many trusted senders', { trustedSenders: Array.from({ length: TRUSTED_SENDERS_MAX + 1 }, (_, index) => `n${index}`) }],
    ['an empty leaf id', { trustedSenders: [''] }],
    ['a switch that is not a boolean', { cliCrossSession: 'yes' }],
    ['a choice for started tasks that is none of ask, allow and never', { swarmMayMessageStartedTasks: 'always' }],
    ['a boolean for the choice for started tasks', { swarmMayMessageStartedTasks: true }],
    ['an unknown key', { pollEverything: true }],
  ])('refuses %s', (_name, input) => {
    expect(coordSettingsSchema.safeParse(input).success, 'refused').toBe(false);
  });

  it('takes the bounds themselves', () => {
    expect(coordSettingsSchema.safeParse({ waitSeconds: 0, claimSeconds: 10, trustedSenders: Array.from({ length: TRUSTED_SENDERS_MAX }, (_, index) => `n${index}`) }).success, 'at the bounds').toBe(true);
  });

  it('is part of the profile settings', () => {
    const base = defaultSettings({ isDefaultProfile: true, claudeConfigDir: '/tmp/x' });
    expect(profileSettingsSchema.safeParse({ ...base, coord: { trustedSenders: ['n1'], cliCrossSession: false } }).success, 'accepted').toBe(true);
    expect(profileSettingsSchema.safeParse({ ...base, coord: { waitSeconds: 500 } }).success, 'checked').toBe(false);
  });

  it('drops the trusted senders whose leaf is gone', () => {
    expect(pruneTrustedSenders(['n1', 'gone', 'n2', 'n1'], (id) => id !== 'gone'), 'kept in order, each once').toEqual(['n1', 'n2']);
  });
});
