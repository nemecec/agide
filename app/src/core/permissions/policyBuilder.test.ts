import { describe, expect, it } from 'vitest';
import { defaultPermissionSettings } from './defaults';
import { DefaultPolicyBuilder, isBashSandboxed, withLoopbackEntry } from './policyBuilder';

const network = (bashSandbox: boolean) => ({ network: { bashSandbox, allow: [], deny: [] } });

describe('the Bash sandbox of a launch', () => {
  it('is on when the profile turns it on and the provider has no allowlist of its own', () => {
    expect(isBashSandboxed(network(true), { network: 'none' }), 'local').toBe(true);
    expect(isBashSandboxed(network(true), { network: 'bash-allowlist' }), 'bash allowlist').toBe(true);
    expect(isBashSandboxed(network(true), { network: 'allowlist' }), 'srt enforces its own allowlist').toBe(false);
    expect(isBashSandboxed(network(false), { network: 'none' }), 'profile off').toBe(false);
  });
});

describe('the loopback entry in the sandbox settings', () => {
  it('adds the entry once and keeps the other keys', () => {
    const sandbox = { enabled: true, network: { allowedDomains: ['github.com'], deniedDomains: ['x.org'] } };
    expect(withLoopbackEntry(sandbox, '127.0.0.1:4321'), 'appended').toEqual({ enabled: true, network: { allowedDomains: ['github.com', '127.0.0.1:4321'], deniedDomains: ['x.org'] } });
    expect(withLoopbackEntry(withLoopbackEntry(sandbox, '127.0.0.1:4321'), '127.0.0.1:4321').network, 'not twice').toMatchObject({ allowedDomains: ['github.com', '127.0.0.1:4321'] });
    expect(sandbox.network.allowedDomains, 'the input is not changed').toEqual(['github.com']);
  });

  it('starts a list when the sandbox has none', () => {
    expect(withLoopbackEntry({ enabled: true }, '127.0.0.1:4321'), 'a new network list').toEqual({ enabled: true, network: { allowedDomains: ['127.0.0.1:4321'] } });
  });
});

it('carries host denials into the provider and the tool gate', () => {
  const settings = defaultPermissionSettings({ isDefaultProfile: false });
  const policy = new DefaultPolicyBuilder().build({ sessionId: 's1', permissionMode: 'auto', table: [], settings: { ...settings, network: { ...settings.network, allow: ['*.example.com'], deny: ['private.example.com'] } }, capabilities: { filesystem: 'enforced', network: 'allowlist', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' } });
  expect(policy.network).toEqual({ mode: 'allowlist', allow: [{ host: '*.example.com' }], deny: ['private.example.com'] });
  expect(policy.gate.deniedHosts).toEqual(['private.example.com']);
});
