import { expect, it } from 'vitest';
import { profilePaths } from '../profile/paths';
import type { ProfileSettings } from '../profile/types';
import { profileLaunchSpec } from './profileLaunch';

const credentials = ['ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_IDENTITY_TOKEN_FILE'];
const paths = profilePaths('/profiles-root', 'example');
const settings: ProfileSettings = { schema: 1, claudeConfig: { mode: 'cli-default' }, tools: { mode: 'inherit' }, isolation: { provider: 'local' }, showBadge: true, shareUnread: true };

it.each(credentials)('removes inherited %s even when tool credentials are inherited', (name) => {
  const base = { [name]: 'inherited-value', PATH: '/bin' };
  const spec = profileLaunchSpec(settings, paths, base);
  expect(spec.env).not.toHaveProperty(name);
  expect(base[name]).toBe('inherited-value');
  expect(spec.env.PATH).toBe('/bin');
});

it('selects the same isolated gh directory for the provider and the environment', () => {
  const spec = profileLaunchSpec({ ...settings, tools: { mode: 'isolated' } }, paths, { GH_CONFIG_DIR: '/inherited', UNKNOWN_CREDENTIAL: 'inherited-value' });
  expect(spec.ghConfigDir).toBe(paths.tools.gh);
  expect(spec.env.GH_CONFIG_DIR).toBe(spec.ghConfigDir);
  expect(spec.env).not.toHaveProperty('UNKNOWN_CREDENTIAL');
});
