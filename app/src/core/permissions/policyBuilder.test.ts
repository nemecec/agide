import { describe, expect, it } from 'vitest';
import type { ProviderCapabilities } from '../isolation/types';
import { ACTION_CLASSES } from './classTable';
import { defaultPermissionSettings } from './defaults';
import { DefaultPolicyBuilder, isBashSandboxed, withLoopbackEntry } from './policyBuilder';
import type { ActionClassId, OutwardMode, PermissionSettings } from './types';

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

  it('adds nothing but the entry to a list of an odd shape', () => {
    for (const network of [null, 'github.com', { allowedDomains: 'github.com' }, { allowedDomains: [5, null] }]) {
      expect(withLoopbackEntry({ network }, '127.0.0.1')['network'], JSON.stringify(network)).toMatchObject({ allowedDomains: ['127.0.0.1'] });
    }
  });
});

describe('the rules of a launch', () => {
  const settings = (outward?: Partial<Record<ActionClassId, OutwardMode>>, over: Partial<PermissionSettings['network']> = {}): PermissionSettings => ({
    defaultMode: 'auto',
    ...(outward === undefined ? {} : { outward }),
    network: { bashSandbox: true, allow: ['github.com'], deny: ['x.github.com'], ...over },
    trustAppCreatedFolders: false,
  });
  const build = (value: PermissionSettings, network: ProviderCapabilities['network'] = 'none', extra: { readonly ownBranch?: string } = {}) =>
    new DefaultPolicyBuilder().build({ sessionId: 's1', permissionMode: 'auto', settings: value, table: ACTION_CLASSES, capabilities: { filesystem: 'host-user', network, login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' }, ...extra });
  const PUBLISH = 'Bash(npm publish *)';

  it.each([
    ['allow', false, false],
    ['notify', false, false],
    ['draft', true, false],
    ['approve', true, false],
    ['deny', false, true],
  ] as const)('writes a class in mode %s as an ask rule: %s, as a deny rule: %s', (mode, ask, deny) => {
    const policy = build(settings({ 'package.publish': mode }));
    expect(policy.ask.includes(PUBLISH), 'the ask rule').toBe(ask);
    expect(policy.deny.includes(PUBLISH), 'the deny rule').toBe(deny);
  });

  it('asks for a class whose stored mode is no mode of the app', () => {
    const policy = build(settings({ 'package.publish': 'sometimes' as OutwardMode }));
    expect(policy.ask, 'the ask rule').toContain(PUBLISH);
  });

  it.each(['allow', 'notify', 'draft'] as const)('keeps the ask rule of a merge of agent work when the profile says %s', (mode) => {
    expect(build(settings({ 'app.merge': mode })).ask, 'the ask rule of the merge tool').toContain('mcp__app__swarm_merge');
  });

  it('refuses a merge of agent work by rule when the profile denies it', () => {
    const policy = build(settings({ 'app.merge': 'deny' }));
    expect(policy.deny, 'the deny rule').toContain('mcp__app__swarm_merge');
    expect(policy.ask, 'no ask rule beside it').not.toContain('mcp__app__swarm_merge');
  });

  it('writes the table defaults for a profile without overrides, and no deny rule', () => {
    const policy = build(settings());
    expect(policy.ask, 'the ask rules').toEqual(ACTION_CLASSES.filter((row) => row.defaultMode !== 'notify').flatMap((row) => row.askRules));
    expect(policy.deny, 'the deny rules').toEqual([]);
    expect(policy.gate.outward, 'the overrides for the inspector').toEqual({});
  });

  it('hands the denied hosts to the sandbox and closes its way out', () => {
    expect(build(settings()).sandbox, 'the sandbox settings').toEqual({
      enabled: true,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: ['github.com'], deniedDomains: ['x.github.com'], strictAllowlist: true },
    });
  });

  it('keeps an empty host list empty', () => {
    const policy = build(settings(undefined, { allow: [], deny: [] }));
    expect(policy.sandbox?.['network'], 'the sandbox reaches no host').toMatchObject({ allowedDomains: [], strictAllowlist: true });
    expect(policy.gate.allowedHosts, 'no host for the inspector').toEqual([]);
    expect(build(settings(undefined, { allow: [], deny: [] }), 'allowlist').network, 'no host for the provider').toEqual({ mode: 'allowlist', allow: [], deny: [] });
  });

  it('gives a provider with its own allowlist the hosts, and every other provider none it would claim to enforce', () => {
    expect(build(settings(), 'allowlist').network, 'the provider limits the process').toEqual({ mode: 'allowlist', allow: [{ host: 'github.com' }], deny: ['x.github.com'] });
    expect(build(settings(), 'allowlist').sandbox, 'no Bash sandbox inside it').toBeUndefined();
    expect(build(settings(), 'none').network, 'no limit').toEqual({ mode: 'unrestricted' });
    expect(build(settings(), 'bash-allowlist').network, 'the Bash sandbox is no process limit').toEqual({ mode: 'unrestricted' });
  });

  it('sends both ssh forms of a GitHub remote over https in a sandboxed launch', () => {
    expect(build(settings()).env, 'the git configuration').toEqual({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'url.https://github.com/.insteadOf',
      GIT_CONFIG_VALUE_0: 'git@github.com:',
      GIT_CONFIG_KEY_1: 'url.https://github.com/.insteadOf',
      GIT_CONFIG_VALUE_1: 'ssh://git@github.com/',
    });
    expect(build(settings(undefined, { bashSandbox: false })).env, 'nothing without the sandbox').toEqual({});
  });

  it('names the branch of the task for the inspector only when the launch has one', () => {
    expect(build(settings(), 'none', { ownBranch: 'agide/x' }).gate.ownBranch, 'the branch').toBe('agide/x');
    expect(build(settings()).gate, 'no branch').not.toHaveProperty('ownBranch');
  });
});

it('carries host denials into the provider and the tool gate', () => {
  const settings = defaultPermissionSettings({ isDefaultProfile: false });
  const policy = new DefaultPolicyBuilder().build({ sessionId: 's1', permissionMode: 'auto', table: [], settings: { ...settings, network: { ...settings.network, allow: ['*.example.com'], deny: ['private.example.com'] } }, capabilities: { filesystem: 'enforced', network: 'allowlist', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' } });
  expect(policy.network).toEqual({ mode: 'allowlist', allow: [{ host: '*.example.com' }], deny: ['private.example.com'] });
  expect(policy.gate.deniedHosts).toEqual(['private.example.com']);
});
