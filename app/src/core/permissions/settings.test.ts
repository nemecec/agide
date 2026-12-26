import { describe, expect, it } from 'vitest';
import { DEFAULT_NETWORK_ALLOWLIST, defaultPermissionSettings } from './defaults';
import { permissionSettingsSchema } from './schemas';
import type { PermissionSettings } from './types';

const base = defaultPermissionSettings({ isDefaultProfile: false });
const accepts = (value: unknown): boolean => permissionSettingsSchema.safeParse(value).success;
const withHosts = (hosts: unknown, list: 'allow' | 'deny' = 'allow') => ({ ...base, network: { ...base.network, [list]: hosts } });
const without = (key: keyof PermissionSettings) => Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));

describe('the default permission settings', () => {
  it('ask before they trust a folder, deny no host and override no class', () => {
    for (const isDefaultProfile of [true, false]) {
      const settings = defaultPermissionSettings({ isDefaultProfile });
      expect(settings.trustAppCreatedFolders, 'folder trust').toBe(false);
      expect(settings.network.deny, 'denied hosts').toEqual([]);
      expect(settings.outward, 'overrides').toBeUndefined();
    }
  });

  it('allow GitHub and the package registries by their exact hosts', () => {
    expect(base.network.allow, 'the allowlist').toEqual([
      'github.com',
      'api.github.com',
      'codeload.github.com',
      'objects.githubusercontent.com',
      'registry.npmjs.org',
      'pypi.org',
      'files.pythonhosted.org',
      'repo.maven.apache.org',
    ]);
    expect(DEFAULT_NETWORK_ALLOWLIST.filter((host) => host.includes('*')), 'no wildcard').toEqual([]);
  });
});

describe('the schema of the permission settings', () => {
  it('refuses a default mode that is not a choice of a profile', () => {
    for (const mode of ['bypassPermissions', 'dontAsk', 'manual', '', undefined, 3]) expect(accepts({ ...base, defaultMode: mode }), `the mode ${String(mode)}`).toBe(false);
    for (const mode of ['auto', 'default', 'acceptEdits', 'plan']) expect(accepts({ ...base, defaultMode: mode }), mode).toBe(true);
  });

  it('refuses an outward mode or a class it does not know', () => {
    expect(accepts({ ...base, outward: { 'git.push': 'sometimes' } }), 'an unknown mode').toBe(false);
    expect(accepts({ ...base, outward: { 'git.push': null } }), 'no mode').toBe(false);
    expect(accepts({ ...base, outward: { push: 'allow' } }), 'an unknown class').toBe(false);
    for (const mode of ['allow', 'notify', 'draft', 'approve', 'deny']) expect(accepts({ ...base, outward: { 'git.push': mode } }), mode).toBe(true);
  });

  it('refuses a missing setting, so no limit is read from a gap', () => {
    for (const key of ['defaultMode', 'network', 'trustAppCreatedFolders'] as const) expect(accepts(without(key)), `without ${key}`).toBe(false);
    for (const key of ['bashSandbox', 'allow', 'deny'] as const) {
      const network = Object.fromEntries(Object.entries(base.network).filter(([name]) => name !== key));
      expect(accepts({ ...base, network }), `without network.${key}`).toBe(false);
    }
  });

  it('refuses a setting it does not know, so a misspelt limit is not dropped in silence', () => {
    expect(accepts({ ...base, outwards: {} }), 'beside the settings').toBe(false);
    expect(accepts({ ...base, network: { ...base.network, denied: ['x.test'] } }), 'beside the network settings').toBe(false);
  });

  it.each(['allow', 'deny'] as const)('refuses an entry of the %s list that is not a host or a wildcard in front of a domain', (list) => {
    for (const host of ['', '   ', '*', '*.', '**.x.test', 'x.*', 'a.*.test', '*x.test', 'https://x.test', 'x.test/a', 'x.test:443', 'x test', 'x.test,y.test', 'x.test\ny.test', 'a'.repeat(254), 5]) {
      expect(accepts(withHosts([host], list)), JSON.stringify(host)).toBe(false);
    }
    for (const host of ['x.test', '*.x.test', 'localhost', '127.0.0.1', 'a-b.x.test', 'a'.repeat(253)]) expect(accepts(withHosts([host], list)), host).toBe(true);
  });

  it.each(['allow', 'deny'] as const)('limits the %s list to 200 hosts', (list) => {
    const hosts = Array.from({ length: 201 }, (_, i) => `h${i}.test`);
    expect(accepts(withHosts(hosts, list)), 'one host over the limit').toBe(false);
    expect(accepts(withHosts(hosts.slice(1), list)), 'at the limit').toBe(true);
    expect(accepts(withHosts('x.test', list)), 'text in place of a list').toBe(false);
  });

  it('stores a host without the space around it', () => {
    expect(permissionSettingsSchema.parse(withHosts([' x.test '])).network.allow, 'the stored host').toEqual(['x.test']);
  });

  it('takes only true or false for the sandbox and for folder trust', () => {
    expect(accepts({ ...base, network: { ...base.network, bashSandbox: 'off' } }), 'the sandbox').toBe(false);
    expect(accepts({ ...base, trustAppCreatedFolders: 1 }), 'folder trust').toBe(false);
  });
});
