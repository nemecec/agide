import { expect, it } from 'vitest';
import { CommandRegistry } from '../../core/commands/CommandRegistry';
import { defaultPermissionSettings } from '../../core/permissions/defaults';
import type { ProfileService } from '../../core/profile/types';
import { LaunchContributors } from '../../core/session/launchContributions';
import type { ModuleContext } from '../context';
import { init } from './permissions';

it('forwards saved denied entries through the permissions service', () => {
  const stored = { ...defaultPermissionSettings({ isDefaultProfile: false }), network: { bashSandbox: true, allow: ['*.example.com'], deny: ['internal', '*.com', 'PRIVATE.EXAMPLE.COM.'] } };
  const profile = { id: 'test', settings: () => ({ permissions: stored }) } as unknown as ProfileService;
  const handle = init({ commands: new CommandRegistry() } as ModuleContext, { profile, launch: new LaunchContributors() }, { inspectScript: '/missing/inspect.js' });
  expect(handle.service.networkPolicy('s1'), 'the policy carries the saved denials').toEqual({ mode: 'allowlist', allow: [{ host: '*.example.com' }], deny: stored.network.deny });
  handle.dispose?.();
});
