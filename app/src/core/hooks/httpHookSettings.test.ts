import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_HOOK_SETTINGS } from './hookSettings';
import { hookRouting, httpHookEntries, LOOPBACK_ENTRY_FORM, loopbackEntry, readUserSandbox, routingOf, USER_SETTINGS_MAX_BYTES } from './httpHookSettings';
import { HTTP_HOOK_EVENTS } from './types';

const grant = { url: 'http://127.0.0.1:4321/hooks/s1', token: 'a'.repeat(64) };

describe('the http hook entries of a session', () => {
  it('posts every http event to the grant URL with the token as a bearer header', () => {
    const entries = httpHookEntries(grant, DEFAULT_HOOK_SETTINGS);
    expect(Object.keys(entries).sort(), 'one entry per http event').toEqual([...HTTP_HOOK_EVENTS].sort());
    for (const event of HTTP_HOOK_EVENTS) {
      expect(entries[event], `${event} posts to the app`).toMatchObject({ type: 'http', url: grant.url, headers: { Authorization: `Bearer ${grant.token}` } });
    }
  });

  it('waits 30 seconds, 10 for UserPromptSubmit and the approval wait plus 60 seconds for PermissionRequest', () => {
    const entries = httpHookEntries(grant, { approvalWaitMinutes: 15 });
    expect(entries.PermissionRequest?.timeout, 'the default wait of 15 minutes plus a minute').toBe(960);
    expect(entries.UserPromptSubmit?.timeout, 'UserPromptSubmit').toBe(10);
    expect(entries.Stop?.timeout, 'other events').toBe(30);
    expect(httpHookEntries(grant, { approvalWaitMinutes: 2 }).PermissionRequest?.timeout, 'a lowered wait').toBe(180);
  });

  it('never makes a failed receiver block the user\'s work', () => {
    for (const entry of Object.values(httpHookEntries(grant, DEFAULT_HOOK_SETTINGS))) {
      expect(entry, 'no entry sets onFailure').not.toHaveProperty('onFailure');
    }
  });
});

describe('the hook transport of a session', () => {
  const settings = { transport: 'http' as const, bashSandboxLoopback: true };

  it('uses http with the loopback entry for a Bash-sandbox session while the switch is on', () => {
    expect(hookRouting({ settings, bashSandbox: true, endpoint: true }), 'sandboxed, switch on').toEqual({ transport: 'http', loopbackInSandbox: true });
  });

  it('keeps inbox-dir for a Bash-sandbox session with the switch off', () => {
    expect(hookRouting({ settings: { ...settings, bashSandboxLoopback: false }, bashSandbox: true, endpoint: true }), 'sandboxed, switch off').toEqual({ transport: 'inbox-dir', loopbackInSandbox: false });
  });

  it('uses http without a loopback entry for a session without the Bash sandbox, whatever the switch says', () => {
    expect(hookRouting({ settings, bashSandbox: false, endpoint: true }), 'switch on').toEqual({ transport: 'http', loopbackInSandbox: false });
    expect(hookRouting({ settings: { ...settings, bashSandboxLoopback: false }, bashSandbox: false, endpoint: true }), 'switch off').toEqual({ transport: 'http', loopbackInSandbox: false });
  });

  it('uses inbox-dir when the profile chose it or no endpoint serves the route', () => {
    expect(hookRouting({ settings: { ...settings, transport: 'inbox-dir' }, bashSandbox: false, endpoint: true }), 'the profile chose files').toEqual({ transport: 'inbox-dir', loopbackInSandbox: false });
    expect(hookRouting({ settings, bashSandbox: true, endpoint: false }), 'no endpoint').toEqual({ transport: 'inbox-dir', loopbackInSandbox: false });
  });

  it('reads the routing of a hook target, and inbox-dir from a target that names none', () => {
    expect(routingOf({ inboxHostDir: '/i', httpPath: '/hooks/s1', token: 't' }), 'a plain target').toEqual({ transport: 'inbox-dir', loopbackInSandbox: false });
    expect(routingOf({ transport: 'http', loopbackInSandbox: true }), 'a routed target').toEqual({ transport: 'http', loopbackInSandbox: true });
    expect(routingOf({ transport: 'http', loopbackInSandbox: 'yes' }), 'only a true flag adds the entry').toEqual({ transport: 'http', loopbackInSandbox: false });
  });
});

describe('the loopback entry', () => {
  it('is the port form, chosen from the real-CLI checks', () => {
    expect(LOOPBACK_ENTRY_FORM, 'the form the build writes').toBe('port');
  });

  it('names the host and the port of the listener in the port form and the host alone in the host form', () => {
    expect(loopbackEntry('http://127.0.0.1:4321/hooks/s1'), 'the form the build writes').toBe('127.0.0.1:4321');
    expect(loopbackEntry('http://127.0.0.1:4321/hooks/s1', 'port'), 'port form').toBe('127.0.0.1:4321');
    expect(loopbackEntry('http://127.0.0.1:4321/hooks/s1', 'host'), 'host form').toBe('127.0.0.1');
  });
});

describe('the Bash sandbox of the user\'s own settings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agide-user-sandbox-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (where: string, settings: unknown): void => {
    mkdirSync(where, { recursive: true });
    writeFileSync(join(where, 'settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings));
  };

  it('reads an enabled sandbox from the settings file of the profile\'s Claude directory', () => {
    const sandbox = { enabled: true, network: { allowedDomains: ['example.org'] } };
    write(join(dir, 'claude'), { sandbox, model: 'x' });
    expect(readUserSandbox(join(dir, 'claude'), join(dir, 'home')), 'the sandbox object').toEqual(sandbox);
  });

  it('reads ~/.claude when the profile names no Claude directory', () => {
    write(join(dir, 'home', '.claude'), { sandbox: { enabled: true } });
    expect(readUserSandbox(undefined, join(dir, 'home')), 'the default directory').toEqual({ enabled: true });
  });

  it('reads the settings file through a link, as a user who keeps it among other dotfiles has it', () => {
    write(join(dir, 'dotfiles'), { sandbox: { enabled: true } });
    mkdirSync(join(dir, 'linked'));
    symlinkSync(join(dir, 'dotfiles', 'settings.json'), join(dir, 'linked', 'settings.json'));
    expect(readUserSandbox(join(dir, 'linked'), dir), 'the sandbox of the file behind the link').toEqual({ enabled: true });
  });

  it('stops reading a settings file above the size limit', () => {
    write(join(dir, 'huge'), JSON.stringify({ sandbox: { enabled: true } }).padEnd(USER_SETTINGS_MAX_BYTES + 1, ' '));
    expect(readUserSandbox(join(dir, 'huge'), dir), 'nothing is taken from it').toBeUndefined();
  });

  it('reads no sandbox when it is off, absent, or the file is missing or not JSON', () => {
    write(join(dir, 'off'), { sandbox: { enabled: false } });
    expect(readUserSandbox(join(dir, 'off'), dir), 'turned off').toBeUndefined();
    write(join(dir, 'none'), { model: 'x' });
    expect(readUserSandbox(join(dir, 'none'), dir), 'no sandbox key').toBeUndefined();
    write(join(dir, 'text'), { sandbox: { enabled: 'true' } });
    expect(readUserSandbox(join(dir, 'text'), dir), 'a text in place of true, which the CLI refuses').toBeUndefined();
    expect(readUserSandbox(join(dir, 'missing'), dir), 'no file').toBeUndefined();
    write(join(dir, 'broken'), '{ not json');
    expect(readUserSandbox(join(dir, 'broken'), dir), 'not JSON').toBeUndefined();
  });
});
