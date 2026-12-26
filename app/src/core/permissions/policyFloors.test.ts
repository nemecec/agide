import { describe, expect, it } from 'vitest';
import type { ProviderCapabilities } from '../isolation/types';
import type { LaunchContext } from '../session/launchContributions';
import { ACTION_CLASSES } from './classTable';
import { defaultPermissionSettings } from './defaults';
import { ToolCallInspector } from './inspector';
import { PermissionLaunchContributor } from './launchContributor';
import { DefaultPolicyBuilder } from './policyBuilder';
import { PermissionError, type PermissionSettings } from './types';

const settings = defaultPermissionSettings({ isDefaultProfile: true });
const local: ProviderCapabilities = { filesystem: 'host-user', network: 'none', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' };
const isolated: ProviderCapabilities = { ...local, filesystem: 'enforced', network: 'allowlist' };
const providers = [
  ['local', local, false], ['fake', local, false], ['srt', isolated, true],
  ['container', { ...isolated, network: 'none', inspectorHook: 'unavailable' }, false],
] as const;
const build = (outward: NonNullable<PermissionSettings['outward']>) => new DefaultPolicyBuilder().build({ sessionId: 's1', permissionMode: 'auto', settings: { ...settings, outward }, table: ACTION_CLASSES, capabilities: local });

function launch(provider: string, capabilities: ProviderCapabilities, kind: string, command: string | undefined = 'inspect-gate', permissionMode = 'bypassPermissions') {
  const contributor = new PermissionLaunchContributor({ settings: () => settings, table: ACTION_CLASSES, builder: new DefaultPolicyBuilder(), inspectorCommand: () => command });
  return contributor.contribute({ session: { id: kind === 'swarm agent' ? 'agent-1' : 'session-1', launchPath: kind === 'swarm agent' ? 'stream-json' : 'pty' }, resume: kind === 'resume', permissionMode, provider: { id: provider, capabilities }, hookDir: '/hooks', writeSessionFile: async () => '/files/gate.json' } as unknown as LaunchContext);
}

describe('contributor provider capabilities', () => {
  const kind = 'new launch';
  it.each(providers)('checks the %s provider', async (provider, capabilities, allowed) => {
    if (allowed) {
      const result = await launch(provider, capabilities, kind);
      expect(result.settings?.hooks?.PreToolUse).toEqual([{ type: 'command', command: 'inspect-gate', timeout: 10 }]);
      expect(result.settings?.permissions?.ask).toContain('Bash(git push *)');
      expect(result.replacesBaseHooks).toEqual(['PreToolUse']);
    } else {
      await expect(launch(provider, capabilities, kind)).rejects.toBeInstanceOf(PermissionError);
      await expect(launch(provider, capabilities, kind)).rejects.toMatchObject({ code: 'bypass_refused', message: expect.stringContaining(provider) });
    }
  });
  it.each(['resume', 'swarm agent'])('checks the provider of a %s', async (launchKind) => {
    await expect(launch('local', local, launchKind)).rejects.toMatchObject({ code: 'bypass_refused' });
    expect((await launch('srt', isolated, launchKind)).replacesBaseHooks).toEqual(['PreToolUse']);
  });
  it('refuses bypass without the inspector script', async () => {
    const contributor = new PermissionLaunchContributor({ settings: () => settings, table: ACTION_CLASSES, builder: new DefaultPolicyBuilder(), inspectorCommand: () => undefined });
    await expect(contributor.contribute({ session: { id: 's1' }, resume: false, permissionMode: 'bypassPermissions', provider: { id: 'srt', capabilities: isolated }, hookDir: '/hooks', writeSessionFile: async () => '/files/gate.json' } as unknown as LaunchContext)).rejects.toMatchObject({ code: 'bypass_refused', message: expect.stringContaining('inspector') });
  });
  it('refuses bypass when an isolating provider cannot run the inspector', async () => {
    await expect(launch('srt', { ...isolated, inspectorHook: 'unavailable' }, kind)).rejects.toMatchObject({ code: 'bypass_refused' });
  });
  it.each(providers)('includes the available inspector hook in auto settings on %s', async (provider, capabilities) => {
    const result = await launch(provider, capabilities, kind, 'inspect-gate', 'auto');
    expect(result.settings?.hooks?.PreToolUse).toEqual(provider === 'container' ? undefined : [{ type: 'command', command: 'inspect-gate', timeout: 10 }]);
    expect(result.replacesBaseHooks).toEqual(provider === 'container' ? undefined : ['PreToolUse']);
  });
});

it.each(['allow', 'notify'] as const)('keeps forced push and deletion asks when pushes %s', (mode) => {
  const policy = build({ 'git.push': mode });
  for (const rule of ['Bash(git push --force*)', 'Bash(git push * --force*)', 'Bash(git push -f*)', 'Bash(git push * -f*)', 'Bash(git push --delete*)', 'Bash(git push * --delete*)', 'Bash(git push -d*)', 'Bash(git push * -d*)', 'Bash(git push +*)', 'Bash(git push * +*)']) expect(policy.ask).toContain(rule);
  expect(policy.ask).not.toContain('Bash(git push *)');
  expect(policy.deny).toEqual([]);
});

it.each(['allow', 'notify'] as const)('keeps approval review asks when comments %s', (mode) => {
  const policy = build({ 'github.comment': mode });
  for (const rule of ['Bash(gh pr review --approve*)', 'Bash(gh pr review * --approve*)', 'Bash(gh pr review --request-changes*)', 'Bash(gh pr review * --request-changes*)', 'Bash(gh pr review -a*)', 'Bash(gh pr review * -a*)', 'Bash(gh pr review -r*)', 'Bash(gh pr review * -r*)']) expect(policy.ask).toContain(rule);
  expect(policy.ask).not.toContain('Bash(gh pr review *)');
});

it.each(['draft', 'approve', 'deny'] as const)('writes Slack reaction rules for %s', (mode) => {
  expect(build({ 'slack.react': mode })[mode === 'deny' ? 'deny' : 'ask']).toContain('mcp__claude_ai_Slack__slack_add_reaction');
});
it('writes a WebFetch deny rule without adding host-independent asks', () => {
  expect(build({ 'web.fetch': 'deny' }).deny).toContain('WebFetch');
  for (const mode of ['allow', 'notify', 'draft', 'approve', 'deny'] as const) expect(build({ 'web.fetch': mode }).ask).not.toContain('WebFetch');
});
it.each(['auto', 'bypassPermissions'])('treats PowerShell as unreadable in %s', (permission_mode) => {
  const inspector = new ToolCallInspector();
  for (const tool_input of [{ command: 'git push' }, { command: 'Get-Content file' }, {}]) {
    expect(inspector.inspect({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'PowerShell', tool_input, permission_mode }, { ...build({}).gate, inboxDir: '/hooks' })).toMatchObject({ classId: 'shell.opaque', decision: permission_mode === 'auto' ? 'ask' : 'deny' });
  }
});

/** The CLI reads `:*` at the end of a rule as ` *`. */
function matchesBash(rule: string, command: string): boolean {
  if (!rule.startsWith('Bash(') || !rule.endsWith(')')) return false;
  const pattern = rule.slice(5, -1).replace(/:\*$/, ' *').split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${pattern}$`).test(command);
}

it.each([
  'git push', 'git push origin main', 'git push -u origin my-feature',
  'git push origin my-docs', 'git push origin feature+fix', 'git push origin HEAD:main',
  'git push origin tag v1.0', 'git push origin branch--force', 'git push origin branch--delete',
])('generates no floor rule matching an ordinary push in the test matcher: %s', (command) => {
  expect(build({ 'git.push': 'allow' }).ask.filter((rule) => matchesBash(rule, command))).toEqual([]);
});

it.each(['--mirror', '--prune', '--force', '--force-with-lease', '--force-with-lease=main', '--force-if-includes', '-f', '--delete', '-d', '+HEAD:main'])('generates a rule matching a push marker in the test matcher: %s', (marker) => {
  const policy = build({ 'git.push': 'allow' });
  for (const command of [`git push ${marker} origin main`, `git push origin ${marker}`]) {
    expect(policy.ask.some((rule) => matchesBash(rule, command)), command).toBe(true);
  }
});

it.each(['git push origin :old', 'git push :old'])('leaves a deletion by an empty source to the floor of the inspector: %s', (command) => {
  const policy = build({ 'git.push': 'allow' });
  const payload = (text: string) => ({ hook_event_name: 'PreToolUse' as const, session_id: 's1', tool_name: 'Bash', tool_input: { command: text }, permission_mode: 'auto' });
  expect(policy.ask.filter((rule) => matchesBash(rule, command)), 'no rule').toEqual([]);
  expect(new ToolCallInspector().inspect(payload(command), { ...policy.gate, inboxDir: '/hooks' }), 'the deletion').toMatchObject({ decision: 'ask', classId: 'git.push' });
  expect(new ToolCallInspector().inspect(payload('git push origin old'), { ...policy.gate, inboxDir: '/hooks' }), 'an ordinary push').toMatchObject({ decision: 'none' });
});

it('ends no rule in a colon and a star, which the CLI reads as a blank and a star', () => {
  const policies = (['allow', 'approve', 'deny'] as const).map((mode) => build(Object.fromEntries(ACTION_CLASSES.map((row) => [row.id, mode]))));
  expect(policies.flatMap((policy) => [...policy.ask, ...policy.deny]).filter((rule) => rule.endsWith(':*)'))).toEqual([]);
});

it.each(['looks-all-right', 'please-review', 'text--approve', 'text--request-changes', 'looks+fine', 'note:ready'])('generates no approval rule matching comment text in the test matcher: %s', (body) => {
  const command = `gh pr review 12 --comment --body "${body}"`;
  expect(build({ 'github.comment': 'allow' }).ask.filter((rule) => matchesBash(rule, command))).toEqual([]);
});

it.each(['--approve', '--request-changes', '-a', '-r'])('generates a rule matching a review action in the test matcher: %s', (flag) => {
  const policy = build({ 'github.comment': 'allow' });
  for (const command of [`gh pr review ${flag} 12`, `gh pr review 12 ${flag}`]) {
    expect(policy.ask.some((rule) => matchesBash(rule, command)), command).toBe(true);
  }
});

it('offers another permission mode when a new launch refuses bypass', async () => {
  await expect(launch('local', local, 'new launch')).rejects.toMatchObject({ code: 'bypass_refused', message: expect.stringContaining('Start a new session in another permission mode') });
});
