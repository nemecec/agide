import { describe, expect, it } from 'vitest';
import { profileSettingsSchema } from '../../profile/schemas';
import { EXTENSION_CATALOG } from './catalog';
import { DEFAULT_EXTENSION_SETTINGS, browserExtensionSettingsSchema, resolveExtensionSettings } from './settings';

const ID = EXTENSION_CATALOG[0]!.id;

describe('browserExtensionSettingsSchema', () => {
  it('accepts an empty object and every key with a value in range', () => {
    expect(browserExtensionSettingsSchema.safeParse({}).success, 'empty').toBe(true);
    expect(browserExtensionSettingsSchema.safeParse({ enabled: { [ID]: { services: ['web'], allowHosts: ['bitwarden.com'] } }, staleAfterDays: 14, scanBrowsersAtStart: false, scanIntervalMinutes: 0 }).success, 'every key').toBe(true);
    expect(browserExtensionSettingsSchema.safeParse({ scanIntervalMinutes: 1440 }).success, 'the longest interval').toBe(true);
    expect(browserExtensionSettingsSchema.safeParse({ staleAfterDays: 365 }).success, 'the upper bound').toBe(true);
  });

  it('refuses an unknown key, an out-of-range age, an id that is not an id and an unknown service', () => {
    expect(browserExtensionSettingsSchema.safeParse({ extra: 1 }).success, 'an unknown key').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ staleAfterDays: 13 }).success, 'below 14 days').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ staleAfterDays: 366 }).success, 'above 365 days').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ staleAfterDays: 90.5 }).success, 'a fraction').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ scanIntervalMinutes: -1 }).success, 'a negative interval').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ scanIntervalMinutes: 1441 }).success, 'an interval above a day').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ scanIntervalMinutes: 2.5 }).success, 'a fraction of a minute').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ scanChromeAtStart: true }).success, 'the key of the Chrome scan, which no profile holds').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ enabled: { nope: {} } }).success, 'an id that is not 32 letters').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ enabled: { [ID]: { services: ['mail'] } } }).success, 'a service that does not exist').toBe(false);
    expect(browserExtensionSettingsSchema.safeParse({ enabled: { [ID]: { extra: 1 } } }).success, 'an unknown key of an extension').toBe(false);
  });

  it('holds the lists to six services and a hundred host patterns', () => {
    const hosts = (count: number): string[] => Array.from({ length: count }, (_, index) => `h${String(index)}.example.com`);
    const accepts = (value: unknown): boolean => browserExtensionSettingsSchema.safeParse({ enabled: { [ID]: value } }).success;
    expect(accepts({ services: ['jira', 'github', 'notion', 'slack', 'discord', 'web'] }), 'six services').toBe(true);
    expect(accepts({ services: ['jira', 'github', 'notion', 'slack', 'discord', 'web', 'web'] }), 'seven entries').toBe(false);
    expect(accepts({ allowHosts: hosts(100) }), 'a hundred patterns').toBe(true);
    expect(accepts({ allowHosts: hosts(101) }), 'a hundred and one patterns').toBe(false);
  });

  it('keeps a bad host pattern from invalidating the whole settings file', () => {
    expect(browserExtensionSettingsSchema.safeParse({ enabled: { [ID]: { allowHosts: ['*.com', 'bitwarden.com'] } } }).success, 'a pattern that parseHostPattern refuses').toBe(true);
  });
});

describe('the profile settings file', () => {
  const base = { schema: 1, claudeConfig: { mode: 'cli-default' }, tools: { mode: 'inherit' }, isolation: { provider: 'local' }, showBadge: true, shareUnread: false };

  it('accepts the extension settings under browserExtensions and refuses a bad one there', () => {
    expect(profileSettingsSchema.safeParse(base).success, 'a file without them').toBe(true);
    expect(profileSettingsSchema.safeParse({ ...base, browserExtensions: { enabled: { [ID]: { services: ['web'] } }, staleAfterDays: 30 } }).success, 'valid settings').toBe(true);
    expect(profileSettingsSchema.safeParse({ ...base, browserExtensions: { staleAfterDays: 3 } }).success, 'an age out of range').toBe(false);
    expect(profileSettingsSchema.safeParse({ ...base, browserExtensions: { extra: true } }).success, 'an unknown key').toBe(false);
  });
});

describe('resolveExtensionSettings', () => {
  it('reads absent keys as the defaults: nothing enabled, 90 days, a scan of the browsers at start and every 60 minutes', () => {
    expect(resolveExtensionSettings(undefined), 'no settings').toEqual({ enabled: {}, staleAfterDays: 90, scanBrowsersAtStart: true, scanIntervalMinutes: 60 });
    expect(resolveExtensionSettings({}), 'empty settings').toEqual(DEFAULT_EXTENSION_SETTINGS);
  });

  it('keeps the stored scan settings, an interval of 0 included', () => {
    expect(resolveExtensionSettings({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 }), 'both stored').toMatchObject({ scanBrowsersAtStart: false, scanIntervalMinutes: 0 });
    expect(resolveExtensionSettings({ scanIntervalMinutes: 15 }), 'the interval only').toMatchObject({ scanBrowsersAtStart: true, scanIntervalMinutes: 15 });
  });

  it('gives an enabled extension no services and the catalog hosts unless the user chose others', () => {
    const resolved = resolveExtensionSettings({ enabled: { [ID]: {} } });
    expect(resolved.enabled[ID]?.services, 'no service by default').toEqual([]);
    expect(resolved.enabled[ID]?.allowHosts, 'the catalog hosts by default').toEqual(EXTENSION_CATALOG[0]!.defaultAllowHosts);
  });

  it('keeps the user\'s services and hosts, including an empty host list', () => {
    const chosen = resolveExtensionSettings({ enabled: { [ID]: { services: ['web', 'jira'], allowHosts: ['vault.example.org'] } } });
    expect(chosen.enabled[ID], 'the user\'s choice').toEqual({ services: ['web', 'jira'], allowHosts: ['vault.example.org'] });
    expect(resolveExtensionSettings({ enabled: { [ID]: { allowHosts: [] } } }).enabled[ID]?.allowHosts, 'an empty list stays empty').toEqual([]);
  });

  it('drops an id that is not in the catalog and the host patterns that cannot be used', () => {
    const other = 'p'.repeat(32);
    const resolved = resolveExtensionSettings({ enabled: { [other]: { services: ['web'] }, [ID]: { allowHosts: ['*.com', 'bitwarden.com', 'Bitwarden.com', 'bitwarden.com', 'https://x'] } } });
    expect(Object.keys(resolved.enabled), 'only the catalog id').toEqual([ID]);
    expect(resolved.enabled[ID]?.allowHosts, 'only the valid, canonical, unique pattern').toEqual(['bitwarden.com']);
  });

  it('resolves the ids of the catalog it is given, with the defaults of that catalog', () => {
    const other = 'p'.repeat(32);
    const entry = { id: other, name: 'Other', defaultAllowHosts: ['other.test'], pageHosts: [] };
    const resolved = resolveExtensionSettings({ enabled: { [other]: { services: ['web'] }, [ID]: { services: ['jira'] } } }, (id) => (id === other ? entry : undefined));
    expect(resolved.enabled, 'only the id the lookup knows, with its default hosts').toEqual({ [other]: { services: ['web'], allowHosts: ['other.test'] } });
  });

  it('lists each service once', () => {
    expect(resolveExtensionSettings({ enabled: { [ID]: { services: ['web', 'web', 'jira'] } } }).enabled[ID]?.services, 'a service repeated').toEqual(['web', 'jira']);
  });
});
