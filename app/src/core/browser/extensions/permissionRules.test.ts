import { describe, expect, it } from 'vitest';
import { addedPermissions, compareVersions, permissionKey } from './permissionRules';
import type { PermissionSummary } from './types';

/** A summary written out by hand: the expected results below do not depend on how a manifest is read. */
const summary = (over: Partial<PermissionSummary> = {}): PermissionSummary => ({
  manifestVersion: 3,
  name: 'Vault',
  version: '1.0',
  permissions: [],
  optionalPermissions: [],
  hostPermissions: [],
  contentScriptMatches: [],
  webAccessible: [],
  commands: [],
  ...over,
});

describe('compareVersions', () => {
  it('compares dotted integers by number, a missing part being zero', () => {
    const cases: readonly (readonly [string, string, number])[] = [
      ['2026.10.2', '2026.9.9', 1],
      ['1.2', '1.2.0', 0],
      ['1.0.0', '1', 0],
      ['1.2.3', '1.2.4', -1],
      ['2.0', '10.0', -1],
      ['1.2', '1.10', -1],
      ['3', '3.0.1', -1],
      ['0', '0', 0],
      ['2026.10.2', '2026.9.30', 1],
    ];
    for (const [a, b, sign] of cases) {
      expect(Math.sign(compareVersions(a, b)), `${a} against ${b}`).toBe(sign);
      expect(Math.sign(compareVersions(b, a)), `${b} against ${a}`).toBe(-sign || 0);
    }
  });

  it('weighs the first differing part, not the last', () => {
    expect(compareVersions('2.0.0', '1.9.9'), 'the first part decides').toBeGreaterThan(0);
    expect(compareVersions('1.0.9', '1.1.0'), 'the second part decides').toBeLessThan(0);
  });
});

describe('addedPermissions', () => {
  it('lists what the newer version adds, by kind and in the order permission, optional, host, content script', () => {
    const older = summary({ permissions: ['storage'], optionalPermissions: ['clipboardRead'], hostPermissions: ['https://a.test/*'], contentScriptMatches: ['https://a.test/*'] });
    const newer = summary({
      permissions: ['storage', 'tabs'],
      optionalPermissions: ['clipboardRead', 'notifications'],
      hostPermissions: ['https://a.test/*', 'https://b.test/*'],
      contentScriptMatches: ['https://a.test/*', 'https://b.test/*'],
    });
    expect(addedPermissions(older, newer), 'one entry per addition').toEqual([
      { kind: 'permission', value: 'tabs' },
      { kind: 'optional_permission', value: 'notifications' },
      { kind: 'host', value: 'https://b.test/*' },
      { kind: 'content_script', value: 'https://b.test/*' },
    ]);
    expect(addedPermissions(older, older), 'the same version adds nothing').toEqual([]);
  });

  it('does not list a permission the older version had, in the kind it had it', () => {
    const same = summary({ permissions: ['storage'], optionalPermissions: ['clipboardRead'], hostPermissions: ['https://a.test/*'], contentScriptMatches: ['https://a.test/*'] });
    expect(addedPermissions(same, { ...same }), 'each kind held before').toEqual([]);
  });

  it('does not list an optional permission that was a required one before, and lists a required one that was optional before', () => {
    const required = summary({ permissions: ['clipboardWrite'] });
    const optional = summary({ optionalPermissions: ['clipboardWrite'] });
    expect(addedPermissions(required, optional), 'required before, optional now: nothing new is asked').toEqual([]);
    expect(addedPermissions(optional, required), 'optional before, required now: the extension asks for it for good').toEqual([{ kind: 'permission', value: 'clipboardWrite' }]);
  });

  it('does not list a permission that the newer version drops', () => {
    expect(addedPermissions(summary({ permissions: ['storage', 'tabs'], hostPermissions: ['https://a.test/*'] }), summary({ permissions: ['storage'] })), 'dropped').toEqual([]);
  });

  it('keeps a host and a content script match of the same pattern apart', () => {
    const hostOnly = summary({ hostPermissions: ['https://a.test/*'] });
    const scriptOnly = summary({ contentScriptMatches: ['https://a.test/*'] });
    expect(addedPermissions(hostOnly, scriptOnly), 'a match that was only a host permission before').toEqual([{ kind: 'content_script', value: 'https://a.test/*' }]);
    expect(addedPermissions(scriptOnly, hostOnly), 'a host permission that was only a match before').toEqual([{ kind: 'host', value: 'https://a.test/*' }]);
  });

  it('lists a permission once per kind it is added in', () => {
    expect(addedPermissions(summary(), summary({ permissions: ['tabs'], optionalPermissions: ['tabs'] })), 'the same name in two kinds').toEqual([
      { kind: 'permission', value: 'tabs' },
      { kind: 'optional_permission', value: 'tabs' },
    ]);
  });
});

describe('permissionKey', () => {
  it('is the kind, a colon and the value, the key that a tick of the approval carries', () => {
    expect(permissionKey({ kind: 'host', value: 'https://new.example/*' }), 'a host').toBe('host:https://new.example/*');
    expect(permissionKey({ kind: 'permission', value: 'tabs' }), 'a permission').toBe('permission:tabs');
    expect(permissionKey({ kind: 'optional_permission', value: 'notifications' }), 'an optional permission').toBe('optional_permission:notifications');
    expect(permissionKey({ kind: 'content_script', value: 'https://b.test/*' }), 'a content script match').toBe('content_script:https://b.test/*');
  });
});
