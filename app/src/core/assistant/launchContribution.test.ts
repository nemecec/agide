import { expect, it, vi } from 'vitest';
import { AssistantLaunchContributor, assistantAllowRules, assistantContribution, ASSISTANT_DENY_RULES, ASSISTANT_PERMISSION_MODE } from './launchContribution';
import { mergeContributions, type LaunchContext } from '../session/launchContributions';
import { buildLaunchArgs } from '../session/launchArgs';
import { PermissionLaunchContributor } from '../permissions/launchContributor';
import { MessageLaunchContributor, MESSAGE_ALLOW_RULES, LABEL_ALLOW_RULES } from '../coord/messages/messageLaunchContributor';
import { ACTION_CLASSES } from '../permissions/classTable';
import { defaultPermissionSettings } from '../permissions/defaults';
import { DefaultPolicyBuilder } from '../permissions/policyBuilder';
function rig(id = 'assistant', transport = 'http') {
  const writeSessionFile = vi.fn(async (name: string) => `/session/${name}`);
  const context = { session: { id, launchPath: 'pty' }, permissionMode: 'default', hookTransport: transport, hookDir: '/hooks', provider: { id: 'local', capabilities: { filesystem: 'host-user', network: 'none', login: 'host-keychain', hookTransports: ['http'], transcripts: 'host-files' } }, writeSessionFile } as unknown as LaunchContext;
  const deps = { launchClass: () => 'approve' as import('../permissions/types').OutwardMode, isAssistantSession: (id: string) => id !== 'other', current: () => 'assistant', model: () => 'sonnet' as const, toolIds: () => ['assistant_tree', 'message_send'], handover: () => 'trusted handover', requireGrant: vi.fn(), refused: vi.fn() };
  return { context, deps, writeSessionFile, contributor: new AssistantLaunchContributor(deps) };
}
it('contributes nothing for another session', async () => { const r = rig('other'); expect(await r.contributor.contribute(r.context), 'empty contribution').toEqual({}); expect(r.writeSessionFile, 'no file').not.toHaveBeenCalled(); expect(r.deps.requireGrant, 'no grant lookup').not.toHaveBeenCalled(); });
it.each(['inbox-dir', ''])('refuses transport %s before checking grant or writing', async (transport) => { const r = rig('assistant', transport); await expect(r.contributor.contribute(r.context), 'transport refusal').rejects.toThrow('http'); expect(r.deps.refused, 'reason reported').toHaveBeenCalledWith({ reason: 'hook_transport' }); expect(r.deps.requireGrant, 'transport precedes grant').not.toHaveBeenCalled(); expect(r.writeSessionFile, 'no file').not.toHaveBeenCalled(); });
it('reports a missing grant before writing', async () => { const r = rig(); r.deps.requireGrant.mockImplementation(() => { throw new Error('missing'); }); await expect(r.contributor.contribute(r.context), 'grant refusal').rejects.toThrow('grant'); expect(r.deps.refused, 'reason reported').toHaveBeenCalledWith({ reason: 'no_grant' }); expect(r.writeSessionFile, 'no file').not.toHaveBeenCalled(); });
it('writes the handover and contributes the exact restricted arguments', async () => {
  const r = rig(); const result = await r.contributor.contribute(r.context);
  expect(r.writeSessionFile, 'session file and content').toHaveBeenCalledWith('assistant.md', 'trusted handover');
  expect(result.args, 'all required arguments').toEqual(['--restricted', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome', '--model', 'sonnet', '--append-system-prompt-file', '/session/assistant.md']);
  const args = buildLaunchArgs({ sessionId: 'assistant', inboxDir: '/hooks', resume: false, permissionMode: ASSISTANT_PERMISSION_MODE, extraArgs: result.args ?? [] });
  expect(args.filter((arg) => arg === '--permission-mode'), 'one mode flag').toHaveLength(1);
  expect(args[args.indexOf('--permission-mode') + 1], 'manual CLI mode').toBe('manual');
  expect(args, 'fresh session').not.toContain('--resume'); expect(args, 'no continue').not.toContain('--continue');
});
it.each(['allow', 'notify', 'approve', 'draft', 'deny'] as const)('allows launch only under allow or notify: %s', (mode) => { expect(assistantAllowRules(['assistant_tree', 'assistant_launch'], mode), 'allow rules from current tools').toEqual(['mcp__app__assistant_tree', ...(['allow', 'notify'].includes(mode) ? ['mcp__app__assistant_launch'] : [])]); });
it('merges with permission and message contributors while denying every external tool', async () => {
  const r = rig(); const permission = new PermissionLaunchContributor({ settings: () => defaultPermissionSettings({ isDefaultProfile: false }), table: ACTION_CLASSES, builder: new DefaultPolicyBuilder(), inspectorCommand: () => 'inspect' });
  const merged = mergeContributions([{ id: permission.id, contribution: await permission.contribute(r.context) }, { id: 'coord-messages', contribution: new MessageLaunchContributor().contribute(r.context) }, { id: 'assistant', contribution: await r.contributor.contribute(r.context) }]);
  const expected = 'Agent Bash CronCreate CronDelete CronList Edit EnterWorktree ExitWorktree Glob Grep ListAgents ListMcpResourcesTool LSP McpTaskCheck Monitor NotebookEdit PublishPlugin PushNotification Read ReadMcpResourceDirTool ReadMcpResourceTool RemoteTrigger ReportFindings SavePlugin ScheduleWakeup SendMessage ShareOnboardingGuide Skill Task TaskStop ToolSearch WebFetch WebSearch Workflow Write MultiEdit TodoWrite mcp__claude_ai_* mcp__agide-browser'.split(' ');
  expect(ASSISTANT_DENY_RULES, 'complete deny list').toEqual([...expected, ...MESSAGE_ALLOW_RULES.filter(rule => rule !== 'mcp__app__message_send'), ...LABEL_ALLOW_RULES]);
  for (const rule of ASSISTANT_DENY_RULES) expect(merged.settings.permissions?.deny, rule).toContain(rule);
  expect(merged.settings.permissions?.allow, 'send allowed').toContain('mcp__app__message_send');
  expect(merged.settings.permissions?.deny, 'send is not denied').not.toContain('mcp__app__message_send');
  expect(merged.settings['crossSessionInbound'], 'channel closed').toBe('refuse');
  expect(merged.settings['disableAllHooks'], 'app hooks retained').toBeUndefined();
  expect(assistantContribution({ model: 'haiku', systemPromptPath: '/file', allowRules: [] }).settings?.permissions?.allow, 'passed allow rules').toEqual([]);
});
it('refuses a durable assistant session that is not current', async () => {
  const r = rig('former');
  await expect(r.contributor.contribute(r.context), 'former assistant cannot launch unrestricted').rejects.toThrow('not current');
  expect(r.writeSessionFile, 'refusal precedes file writes').not.toHaveBeenCalled();
});

it('reads the launch class for each contribution', async () => {
  const r = rig(); r.deps.toolIds = () => ['assistant_launch'];
  for (const mode of ['allow', 'notify', 'approve', 'draft', 'deny'] as const) {
    r.deps.launchClass = () => mode;
    const result = await r.contributor.contribute(r.context);
    expect(result.settings?.permissions?.allow, `rules for ${mode}`).toEqual(assistantAllowRules(['assistant_launch'], mode));
  }
});
