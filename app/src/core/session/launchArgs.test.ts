import { describe, expect, it } from 'vitest';
import { httpHookEntries } from '../hooks/httpHookSettings';
import { HTTP_HOOK_EVENTS } from '../hooks/types';
import { buildLaunchArgs, cliPermissionMode, launchSettings } from './launchArgs';
import type { SettingsFragment } from './launchContributions';

const base = { sessionId: '11111111-1111-4111-8111-111111111111', inboxDir: '/tmp/inbox' } as const;

describe('launch arguments', () => {
  it('start a new session with --session-id and an explicit permission mode', () => {
    const args = buildLaunchArgs({ ...base, resume: false, permissionMode: 'acceptEdits' });
    expect(args.slice(0, 4), 'session id and permission mode').toEqual(['--session-id', base.sessionId, '--permission-mode', 'acceptEdits']);
    expect(args, 'user settings only').toContain('--setting-sources');
    expect(args[args.indexOf('--setting-sources') + 1], 'setting sources').toBe('user');
    expect(args, 'no resume flag').not.toContain('--resume');
  });

  it('reopen a session with --resume and the same id', () => {
    const args = buildLaunchArgs({ ...base, resume: true, permissionMode: 'plan' });
    expect(args.slice(0, 2), 'resume flag and id').toEqual(['--resume', base.sessionId]);
    expect(args, 'no session id flag').not.toContain('--session-id');
  });

  it('carry the hook settings as JSON and put the integrator arguments last', () => {
    const args = buildLaunchArgs({ ...base, resume: false, permissionMode: 'default', extraArgs: ['--mcp-config', '{}'] });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? '') as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks), 'hooks in --settings').toContain('Stop');
    expect(args.slice(-2), 'extra arguments').toEqual(['--mcp-config', '{}']);
  });

  it('add permission rules that deny reading and editing the listed paths', () => {
    const args = buildLaunchArgs({ ...base, resume: false, permissionMode: 'default', denyPaths: ['/app/root'] });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? '') as { permissions?: { deny: string[] } };
    expect(settings.permissions?.deny, 'absolute paths use a double slash').toEqual(['Read(//app/root/**)', 'Edit(//app/root/**)', 'ListAgents']);
    const open = buildLaunchArgs({ ...base, resume: false, permissionMode: 'default', cliCrossSession: true });
    const none = JSON.parse(open[open.indexOf('--settings') + 1] ?? '') as object;
    expect(Object.keys(none), 'no permissions without paths and with the channel open').toEqual(['hooks']);
  });

  it('name the prompting mode manual for the CLI', () => {
    expect(cliPermissionMode('default'), 'default maps to manual').toBe('manual');
    expect(cliPermissionMode('bypassPermissions'), 'other modes pass through').toBe('bypassPermissions');
  });

  it('pass the MCP config as a file path before the integrator arguments', () => {
    const args = buildLaunchArgs({ ...base, resume: false, permissionMode: 'default', mcpConfigPath: '/s/mcp.json', extraArgs: ['--model', 'haiku'] });
    expect(args.slice(-4), 'config path then extra arguments').toEqual(['--mcp-config', '/s/mcp.json', '--model', 'haiku']);
  });
});

describe('launch settings of the http hook transport', () => {
  const token = 'b'.repeat(64);
  const httpHooks = httpHookEntries({ url: 'http://127.0.0.1:4321/hooks/s1', token }, { approvalWaitMinutes: 15 });
  type Settings = { hooks: Record<string, { hooks: { type: string; url?: string; command?: string }[] }[]>; sandbox?: { network?: { allowedDomains?: string[] } } };

  it('posts every http event and keeps SessionStart and SessionEnd as commands that write into the hook directory', () => {
    const settings = launchSettings({ inboxDir: '/tmp/inbox', httpHooks }) as Settings;
    for (const event of HTTP_HOOK_EVENTS) expect(settings.hooks[event]?.[0]?.hooks[0], `${event} is an http entry`).toMatchObject({ type: 'http', url: 'http://127.0.0.1:4321/hooks/s1' });
    for (const event of ['SessionStart', 'SessionEnd']) expect(settings.hooks[event]?.[0]?.hooks[0]?.command, `${event} stays a command`).toContain('/tmp/inbox');
  });

  it('never lets a contribution replace an http entry, and adds the contribution after it', () => {
    const settings = launchSettings({
      inboxDir: '/tmp/inbox',
      httpHooks,
      replacesBaseHooks: ['PreToolUse'],
      settings: { hooks: { PreToolUse: [{ type: 'command', command: 'inspect' }] } },
    }) as Settings;
    expect(settings.hooks['PreToolUse']?.map((group) => group.hooks[0]?.type), 'the http entry, then the inspector').toEqual(['http', 'command']);
  });

  it('adds the loopback entry to the sandbox of a contribution and keeps its other hosts', () => {
    const settings = launchSettings({
      inboxDir: '/tmp/inbox',
      httpHooks,
      loopbackEntry: '127.0.0.1:4321',
      settings: { sandbox: { enabled: true, network: { allowedDomains: ['github.com'], strictAllowlist: true } } },
    }) as Settings;
    expect(settings.sandbox?.network?.allowedDomains, 'the profile hosts and the listener').toEqual(['github.com', '127.0.0.1:4321']);
    expect(settings.sandbox, 'the other sandbox keys stay').toMatchObject({ enabled: true, network: { strictAllowlist: true } });
  });

  it('copies the user\'s sandbox with its hosts when no contribution brings one, since the file\'s list replaces the user\'s', () => {
    const settings = launchSettings({ inboxDir: '/tmp/inbox', httpHooks, loopbackEntry: '127.0.0.1:4321', userSandbox: { enabled: true, network: { allowedDomains: ['example.org'] } } }) as Settings;
    expect(settings.sandbox, 'the user sandbox with the entry').toEqual({ enabled: true, network: { allowedDomains: ['example.org', '127.0.0.1:4321'] } });
  });

  it('writes no loopback entry without one, and no sandbox the session does not have', () => {
    const withSandbox = launchSettings({ inboxDir: '/tmp/inbox', httpHooks, settings: { sandbox: { enabled: true, network: { allowedDomains: ['github.com'] } } } }) as Settings;
    expect(withSandbox.sandbox?.network?.allowedDomains, 'the profile hosts only').toEqual(['github.com']);
    expect((launchSettings({ inboxDir: '/tmp/inbox', httpHooks, loopbackEntry: '127.0.0.1:4321' }) as Settings).sandbox, 'no sandbox to add to').toBeUndefined();
  });

  it('passes the settings file path, so no argument holds the token', () => {
    const args = buildLaunchArgs({ ...base, resume: false, permissionMode: 'default', httpHooks, settingsPath: '/s/settings.json' });
    expect(args[args.indexOf('--settings') + 1], 'the path of the settings file').toBe('/s/settings.json');
    expect(args.join(' '), 'no argument holds the token').not.toContain(token);
  });
});

describe('launch settings of the CLI\'s channel between sessions', () => {
  type Settings = { crossSessionInbound?: string; permissions?: { deny?: string[]; ask?: string[]; allow?: string[] } };
  const contributed: SettingsFragment = { permissions: { deny: ['Edit(/src/**)'], ask: ['Bash(git push:*)'], allow: ['Read(/docs/**)'] } };

  it('refuses inbound peer messages and denies ListAgents after the app\'s and the contributed rules, keeping SendMessage', () => {
    const settings = launchSettings({ inboxDir: '/tmp/inbox', denyPaths: ['/app/root'], settings: contributed }) as Settings;
    expect(settings.crossSessionInbound, 'the session refuses inbound peer messages').toBe('refuse');
    expect(settings.permissions?.deny, 'the deny list is extended, not replaced').toEqual(['Read(//app/root/**)', 'Edit(//app/root/**)', 'Edit(/src/**)', 'ListAgents']);
    expect([settings.permissions?.ask, settings.permissions?.allow], 'the ask and allow rules stay').toEqual([['Bash(git push:*)'], ['Read(/docs/**)']]);
    expect(JSON.stringify(settings), 'subagent messaging stays allowed').not.toContain('SendMessage');
  });

  it('closes the channel when the profile setting is off and when it is absent', () => {
    const off = launchSettings({ inboxDir: '/tmp/inbox', cliCrossSession: false }) as Settings;
    const absent = launchSettings({ inboxDir: '/tmp/inbox' }) as Settings;
    expect([off.crossSessionInbound, off.permissions?.deny], 'setting off').toEqual(['refuse', ['ListAgents']]);
    expect([absent.crossSessionInbound, absent.permissions?.deny], 'setting absent').toEqual(['refuse', ['ListAgents']]);
  });

  it('leaves the setting and the rule out when the profile opens the channel, and keeps the other rules', () => {
    const settings = launchSettings({ inboxDir: '/tmp/inbox', denyPaths: ['/app/root'], settings: contributed, cliCrossSession: true }) as Settings;
    expect('crossSessionInbound' in settings, 'no inbound setting').toBe(false);
    expect(settings.permissions?.deny, 'the other deny rules without ListAgents').toEqual(['Read(//app/root/**)', 'Edit(//app/root/**)', 'Edit(/src/**)']);
  });

  it('does not let a contribution reopen a closed channel', () => {
    const settings = launchSettings({ inboxDir: '/tmp/inbox', settings: { crossSessionInbound: 'accept' } }) as Settings;
    expect(settings.crossSessionInbound, 'the app\'s value wins').toBe('refuse');
  });

  it('carries the closed channel in the inline --settings of a launch', () => {
    const args = buildLaunchArgs({ ...base, resume: false, permissionMode: 'default' });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1] ?? '') as Settings;
    expect([settings.crossSessionInbound, settings.permissions?.deny], 'inline settings').toEqual(['refuse', ['ListAgents']]);
  });
});
