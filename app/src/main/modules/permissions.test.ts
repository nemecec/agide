import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../../core/commands/index';
import type { ProviderCapabilities } from '../../core/isolation/types';
import type { PermissionSettings } from '../../core/permissions/index';
import { DEFAULT_PROFILE_ID, type ProfileService } from '../../core/profile/index';
import { LaunchContributors } from '../../core/session/index';
import type { ModuleContext } from '../context';
import { init } from './permissions';

const ISOLATED: ProviderCapabilities = { filesystem: 'enforced', network: 'allowlist', login: 'host-keychain', hookTransports: ['inbox-dir'], transcripts: 'host-files' };
const BYPASS = { requested: 'bypassPermissions', confirmBypassPermissions: true, capabilities: ISOLATED } as const;
const UI = { kind: 'ui' } as const;

let dir: string;
let script: string;
let warn: ReturnType<typeof vi.spyOn>;
const mode = process.env['AGIDE_PERMISSION_MODE'];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agide-permissions-module-'));
  script = join(dir, 'inspect.js');
  writeFileSync(script, '');
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  delete process.env['AGIDE_PERMISSION_MODE'];
});
afterEach(() => {
  vi.restoreAllMocks();
  if (mode === undefined) delete process.env['AGIDE_PERMISSION_MODE'];
  else process.env['AGIDE_PERMISSION_MODE'] = mode;
  rmSync(dir, { recursive: true, force: true });
});

function start(options: { readonly id?: string; readonly permissions?: PermissionSettings; readonly script?: string; readonly refuse?: unknown } = {}) {
  const commands = new CommandRegistry();
  const launch = new LaunchContributors();
  const updates: { id: string; change: unknown }[] = [];
  const profile = {
    id: options.id ?? DEFAULT_PROFILE_ID,
    settings: () => ({ isolation: { provider: 'srt' }, ...(options.permissions === undefined ? {} : { permissions: options.permissions }) }),
    store: {
      updateSettings: (id: string, change: unknown) => {
        if (options.refuse !== undefined) throw options.refuse;
        updates.push({ id, change });
      },
    },
  } as unknown as ProfileService;
  const handle = init({ commands } as unknown as ModuleContext, { profile, launch }, { inspectScript: options.script ?? script, executable: '/app/exe' });
  return { ...handle, commands, launch, updates };
}
const stored: PermissionSettings = { defaultMode: 'plan', network: { bashSandbox: true, allow: ['x.test'], deny: ['y.test'] }, trustAppCreatedFolders: false };

describe('the permissions module', () => {
  it('refuses bypass when the inspector script is missing, and says so at the start', () => {
    const { service } = start({ script: join(dir, 'absent.js') });
    expect(() => service.resolveMode(BYPASS), 'bypass without an inspector').toThrow('needs the tool-call inspector');
    expect(() => service.resolveMode({ ...BYPASS, inspectorAvailable: true }), 'the caller cannot claim one').toThrow('needs the tool-call inspector');
    expect(warn, 'the warning names the script').toHaveBeenCalledWith(expect.stringContaining('absent.js is missing'));
  });

  it('refuses bypass on a provider whose CLI cannot run the inspector, and allows it where it can', () => {
    const { service } = start();
    expect(() => service.resolveMode({ ...BYPASS, capabilities: { ...ISOLATED, inspectorHook: 'unavailable' } }), 'no inspector inside the provider').toThrow('needs the tool-call inspector');
    expect(service.resolveMode(BYPASS), 'an isolating provider with the inspector').toBe('bypassPermissions');
    expect(warn, 'no warning').not.toHaveBeenCalled();
  });

  it('takes the mode of the profile, then the test variable, and refuses a variable that names no mode', () => {
    const { service } = start({ permissions: stored });
    expect(service.resolveMode({ capabilities: ISOLATED }), 'the profile default').toBe('plan');
    process.env['AGIDE_PERMISSION_MODE'] = 'acceptEdits';
    expect(service.resolveMode({ capabilities: ISOLATED }), 'the variable').toBe('acceptEdits');
    process.env['AGIDE_PERMISSION_MODE'] = 'bypassPermissions';
    expect(() => service.resolveMode({ capabilities: ISOLATED }), 'bypass from the variable').toThrow('AGIDE_PERMISSION_MODE must be one of');
  });

  it('turns the Bash sandbox off only for the default profile', () => {
    expect(start().service.settings().network.bashSandbox, 'the default profile').toBe(false);
    expect(start({ id: 'work' }).service.settings().network.bashSandbox, 'another profile').toBe(true);
  });

  it('limits a provider to the allowed hosts of the profile, also when there are none', () => {
    expect(start({ permissions: stored }).service.networkPolicy('s1'), 'the hosts of the profile').toEqual({ mode: 'allowlist', allow: [{ host: 'x.test' }], deny: ['y.test'] });
    const none: PermissionSettings = { ...stored, network: { ...stored.network, allow: [] } };
    expect(start({ permissions: none }).service.networkPolicy('s1'), 'no host').toEqual({ mode: 'allowlist', allow: [], deny: ['y.test'] });
  });

  it('contributes the inspector command to every launch, and only the rules without the script', async () => {
    const context = { session: { id: 's1' }, permissionMode: 'auto', provider: { id: 'local', capabilities: ISOLATED }, hookDir: '/hooks', writeSessionFile: () => Promise.resolve('/files/gate.json') } as never;
    const [contributor] = start().launch.list();
    expect((await contributor!.contribute(context))?.settings?.hooks?.PreToolUse?.[0]?.command, 'the command').toBe(`ELECTRON_RUN_AS_NODE=1 '/app/exe' '${script}' '/files/gate.json'`);
    const [bare] = start({ script: join(dir, 'absent.js') }).launch.list();
    const result = await bare!.contribute(context);
    expect(result?.settings?.hooks, 'no hook').toBeUndefined();
    expect(result?.settings?.permissions?.ask, 'the ask rules stay').toContain('Bash(git push *)');
  });

  it('stores valid settings for its own profile and refuses the rest', async () => {
    const { commands, updates } = start({ id: 'work' });
    expect(await commands.invoke('permissions_set', { settings: stored }, UI), 'valid settings').toEqual({ ok: true, value: { saved: true } });
    expect(updates, 'one update of the profile').toEqual([{ id: 'work', change: { permissions: stored } }]);
    for (const settings of [undefined, {}, { ...stored, defaultMode: 'bypassPermissions' }, { ...stored, extra: 1 }]) {
      expect(await commands.invoke('permissions_set', { settings }, UI), JSON.stringify(settings) ?? 'no settings').toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    }
    expect(updates, 'nothing else stored').toHaveLength(1);
  });

  it('reports settings the store refuses as invalid input, not as saved', async () => {
    for (const refuse of [new Error('the file is read-only'), 'the file is read-only']) {
      const result = await start({ refuse }).commands.invoke('permissions_set', { settings: stored }, UI);
      expect(result, 'the refusal').toMatchObject({ ok: false, error: { code: 'invalid_input', message: 'the file is read-only' } });
    }
  });

  it('keeps both commands from agents', async () => {
    const { commands, updates } = start();
    const agent = { kind: 'mcp', sessionId: 's1', folderId: 'f1' } as const;
    expect(await commands.invoke('permissions_options', {}, agent), 'reading the options').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await commands.invoke('permissions_set', { settings: stored }, agent), 'saving settings').toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(updates, 'nothing stored').toEqual([]);
  });

  it('takes its commands and its launch contribution with it when it ends', () => {
    const { commands, launch, dispose } = start();
    expect([commands.list().map((command) => command.id), launch.list().map((contributor) => contributor.id)], 'registered').toEqual([['permissions_options', 'permissions_set'], ['permissions']]);
    void dispose?.();
    expect([commands.list(), launch.list()], 'nothing left').toEqual([[], []]);
  });
});
