import { describe, expect, it } from 'vitest';
import { describeProvider } from './capabilityStatement';
import { ContainerProvider } from './ContainerProvider';
import { LocalProvider } from './LocalProvider';
import { SrtProvider } from './SrtProvider';

const local = new LocalProvider({ sessionFilesDir: '/nonexistent/s', claudeBinary: '/bin/sh' });
const srt = new SrtProvider({ sessionFilesDir: '/nonexistent/s', srtBinary: 'srt', settingsDir: '/nonexistent/t', appState: { root: '/nonexistent/app' } });
const container = new ContainerProvider({ sessionFilesDir: '/nonexistent/s', dockerBinary: 'docker', image: 'i', claudeConfigDir: '/nonexistent/c', appState: { root: '/nonexistent/app' }, user: '1:1' });

describe('describeProvider', () => {
  it('says that srt limits writes and the network, leaves reads, loopback and the login open, and allows bypass', () => {
    const statement = describeProvider('srt', srt.capabilities);
    expect(statement.isolated.join(' '), 'what srt limits').toMatch(/Writes.*Network/s);
    const open = statement.notIsolated.join(' ');
    expect(open, 'reads stay open').toContain('Reads');
    expect(open, 'loopback stays open').toContain('Loopback');
    expect(open, 'the login stays readable').toContain('Login');
    expect(statement.bypass.allowed, 'bypass allowed for a limited filesystem and a process-wide allowlist').toBe(true);
    expect(statement.verifiedWithClaude, 'srt ran a real claude (I1)').toBe(true);
  });

  it('says that the container has no network limit, refuses bypass and is not verified with Claude', () => {
    const statement = describeProvider('container', container.capabilities);
    expect(statement.notIsolated.join(' '), 'network is open').toContain('Network');
    expect(statement.bypass, 'bypass refused with the reason').toMatchObject({ allowed: false, reason: expect.stringContaining('limits the network') });
    expect(statement.verifiedWithClaude, 'no real claude ran in a container').toBe(false);
  });

  it('says that the local provider isolates nothing and refuses bypass', () => {
    const statement = describeProvider('local', local.capabilities);
    expect(statement.isolated, 'nothing isolated').toEqual([]);
    expect(statement.bypass.allowed, 'bypass refused').toBe(false);
  });

  it('names among what stays open each thing that the capabilities of the provider leave open', () => {
    for (const { id, capabilities } of [local, srt, container]) {
      const open = describeProvider(id, capabilities).notIsolated;
      const about = (topic: string): string => open.filter((line) => line.startsWith(`${topic}:`)).join(' ');
      if (capabilities.filesystem === 'host-user') expect(about('Files'), `${id}: files`).toContain('read and write whatever your user can');
      if (capabilities.network === 'none') expect(about('Network'), `${id}: network`).toContain('no limit');
      if (capabilities.login !== 'held-outside') expect(about('Login'), `${id}: login`).toContain('the agent can read');
      if (capabilities.inspectorHook === 'unavailable') expect(about('Tool-call check'), `${id}: the check of every tool call`).toContain('cannot run');
    }
  });

  it('describes an id without text from its capabilities alone', () => {
    const statement = describeProvider('openshell', container.capabilities);
    expect(statement.label, 'label falls back to the id').toBe('openshell');
    expect(statement.verifiedWithClaude, 'unknown providers are unverified').toBe(false);
  });
});

it('describes session reads, host denials and scripts shared with unconfined sessions', () => {
  const statement = describeProvider('srt', srt.capabilities);
  expect(statement.isolated.join(' ')).toContain('launch files, hook inboxes and sandbox settings of other sessions are out of reach');
  expect(statement.notIsolated.join(' ')).toContain('also the transcripts and working directories of other sessions');
  expect(statement.isolated.join(' ')).toContain('Denied hosts supported by srt take precedence');
  const [writes] = statement.isolated;
  for (const name of ['settings', 'instructions', 'keybindings', 'commands', 'agents', 'skills', 'plugins', 'hooks', 'output styles', 'rules']) expect(writes, `${name} is named as read-only`).toContain(name);
  expect(statement.notIsolated.join(' ')).toContain('runs with your rights in the next session without a sandbox, also in your own terminal');
  for (const name of ['shell-snapshots', 'session-env', 'jobs', 'daemon', 'daemon.json', 'remote-settings.json']) {
    expect(writes, `${name} is not named as read-only`).not.toContain(name);
    expect(statement.notIsolated.join(' '), `${name} is named as writable`).toContain(name);
  }
  expect(statement.notIsolated.join(' ')).toContain('Host denials cannot close these direct loopback connections');
});
