import { describe, expect, it } from 'vitest';
import type { ProviderCapabilities } from '../isolation/types';
import { ACTION_CLASSES } from './classTable';
import { defaultPermissionSettings } from './defaults';
import { inspectorCommandFor, PermissionLaunchContributor } from './launchContributor';
import { DefaultPolicyBuilder } from './policyBuilder';
import type { PermissionSettings } from './types';

const LOCAL: ProviderCapabilities = { filesystem: 'host-user', network: 'none', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' };
const plain = defaultPermissionSettings({ isDefaultProfile: true });

function launch(settings: () => PermissionSettings, options: { readonly capabilities?: ProviderCapabilities; readonly write?: () => Promise<string>; readonly command?: string | undefined } = {}) {
  const files: { name: string; content: string }[] = [];
  const gates: string[] = [];
  const contributor = new PermissionLaunchContributor({
    settings,
    table: ACTION_CLASSES,
    builder: new DefaultPolicyBuilder(),
    inspectorCommand: (gateFile) => {
      gates.push(gateFile);
      return 'command' in options ? options.command : 'run-inspector';
    },
  });
  const context = {
    session: { id: 's1' },
    permissionMode: 'auto',
    provider: { id: 'local', capabilities: options.capabilities ?? LOCAL },
    hookDir: '/hooks',
    writeSessionFile: (name: string, content: string) => {
      files.push({ name, content });
      return options.write?.() ?? Promise.resolve('/files/gate.json');
    },
  } as never;
  return { files, gates, contribute: () => contributor.contribute(context) };
}

describe('the inspector command', () => {
  it('quotes the executable, the script and the gate file, so no path adds a word or a command', () => {
    const command = inspectorCommandFor("/Apps/It's here/app", '/a b/inspect.js')('/files/$(x); y/gate.json');
    expect(command, 'the command line').toBe(`ELECTRON_RUN_AS_NODE=1 '/Apps/It'\\''s here/app' '/a b/inspect.js' '/files/$(x); y/gate.json'`);
  });
});

describe('the permission rules of a launch', () => {
  it('carry the refused classes as deny rules, also without an inspector', async () => {
    const settings: PermissionSettings = { ...plain, outward: { 'git.push': 'deny' } };
    for (const command of ['run-inspector', undefined]) {
      const result = await launch(() => settings, { command }).contribute();
      expect(result.settings?.permissions?.deny, `the deny rules with the command ${command}`).toEqual(['Bash(git push)', 'Bash(git push *)']);
      expect(result.settings?.permissions?.ask, 'no ask rule for the refused class').not.toContain('Bash(git push *)');
    }
  });

  it('follow the settings of the moment of the launch', async () => {
    let settings = plain;
    const { contribute, files } = launch(() => settings);
    await contribute();
    settings = { ...plain, outward: { 'slack.send': 'deny' } };
    const result = await contribute();
    expect(result.settings?.permissions?.deny, 'the deny rule of the later launch').toContain('mcp__claude_ai_Slack__slack_send_message');
    expect(JSON.parse(files[1]!.content), 'the gate file of the later launch').toMatchObject({ outward: { 'slack.send': 'deny' } });
  });

  it('point the inspector at the gate file the environment wrote', async () => {
    const { contribute, files, gates } = launch(() => plain, { write: () => Promise.resolve('/inside/gate.json') });
    await contribute();
    expect(files.map((file) => file.name), 'one session file').toEqual(['gate.json']);
    expect(gates, 'the path inside the environment').toEqual(['/inside/gate.json']);
  });

  it('stop the launch when the gate file cannot be written', async () => {
    const { contribute } = launch(() => plain, { write: () => Promise.reject(new Error('disk full')) });
    await expect(contribute(), 'no launch without a gate file').rejects.toThrow('disk full');
  });

  it('leave out the sandbox and its environment when the profile has it off', async () => {
    const result = await launch(() => plain).contribute();
    expect(result.settings, 'no sandbox key').not.toHaveProperty('sandbox');
    expect(result.env, 'no variables').toEqual({});
  });
});
