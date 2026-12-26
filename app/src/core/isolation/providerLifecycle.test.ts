import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocalProvider } from './LocalProvider';
import { SrtProvider } from './SrtProvider';
import { ContainerProvider } from './ContainerProvider';
import { FakeProvider } from './FakeProvider';
import { HostTools } from './hostTools';
import { SessionFiles } from './SessionFiles';
import type { EnvironmentSpec } from './types';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'provider-lifecycle-')); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
const spec = (port = 1234): EnvironmentSpec => ({ key: { profileId: 'default' }, profile: { claudeConfigDir: undefined, env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: dir }, network: { mode: 'unrestricted' }, appEndpoint: { port } });
const local = () => new LocalProvider({ sessionFilesDir: join(dir, 'sessions'), claudeBinary: '/bin/sh' });

it('each dispose releases the sessions present at its call', async () => {
  const provider = local(); const a = await provider.prepare(spec()); const b = await provider.prepare(spec());
  await a.writeSessionFile('alpha', 'mcp.json', '{}');
  const first = a.dispose();
  const late = b.writeSessionFile('beta', 'mcp.json', '{}');
  const second = b.dispose();
  await Promise.all([first, second]);
  expect(existsSync(await late), 'concurrent dispose covers the later session').toBe(false);
});

it('disposal attempts every session and retains failed releases for retry', async () => {
  const environment = await local().prepare(spec());
  for (const id of ['alpha', 'beta', 'gamma']) await environment.writeSessionFile(id, 'mcp.json', '{}');
  const remove = SessionFiles.prototype.remove;
  const attempted: string[] = [];
  const mocked = vi.spyOn(SessionFiles.prototype, 'remove').mockImplementation(function (this: SessionFiles, id) {
    attempted.push(id);
    if (id !== 'beta') throw new Error(id);
    remove.call(this, id);
  });
  const failure = await environment.dispose().catch((error: AggregateError) => error);
  expect(attempted, 'every session gets a release attempt').toEqual(['alpha', 'beta', 'gamma']);
  expect((failure as AggregateError).errors.map((error: Error) => error.message), 'failures are reported together').toEqual(['alpha', 'gamma']);
  mocked.mockRestore();
  await environment.dispose();
  for (const id of ['alpha', 'beta', 'gamma']) expect(existsSync(join(dir, 'sessions', id)), 'retry releases retained files').toBe(false);
});

it('fake launches preserve their endpoint and share session release', async () => {
  const provider = new FakeProvider({ sessionFilesDir: join(dir, 'sessions') });
  const first = await provider.prepare(spec()); const second = await provider.prepare(spec(5678));
  expect(first, 'launches differ').not.toBe(second);
  expect(first.mcpEndpoint('alpha').url, 'first endpoint is preserved').toContain(':1234/');
  expect(second.mcpEndpoint('beta').url, 'next endpoint belongs to its launch').toContain(':5678/');
  const path = await first.writeSessionFile('alpha', 'mcp.json', '{}');
  await second.dispose();
  expect(existsSync(path), 'dispose covers every launch of the key').toBe(false);
});

it('local finds a CLI installed after construction at check and command time', async () => {
  const home = join(dir, 'home'); mkdirSync(home);
  vi.stubEnv('HOME', home); vi.stubEnv('PATH', '/usr/bin:/bin'); vi.stubEnv('AGIDE_CLAUDE_BIN', '');
  const tools = new HostTools({ appPath: '/usr/bin:/bin', fixedDirectories: [], excluded: () => [] });
  const provider = new LocalProvider({ sessionFilesDir: join(dir, 'sessions'), hostTools: tools });
  const environment = await provider.prepare({ ...spec(), workspace: { mode: 'bind', hostPath: join(dir, 'work') } });
  expect((await provider.check()).ok, 'CLI is absent').toBe(false);
  const binary = join(home, '.local', 'bin', 'claude'); mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  writeFileSync(binary, '#!/bin/sh\n'); chmodSync(binary, 0o755);
  expect((await provider.check()).ok, 'installed CLI is found').toBe(true);
  const command = await environment.processCommand({ sessionId: 'alpha', cwd: join(dir, 'work'), args: [] });
  expect(command.file, 'launch finds the installed CLI').toBe(binary);
});

it('srt finds a CLI installed after construction at check and command time', async () => {
  const home = join(dir, 'home'); mkdirSync(home);
  vi.stubEnv('HOME', home); vi.stubEnv('PATH', '/usr/bin:/bin'); vi.stubEnv('AGIDE_CLAUDE_BIN', join(dir, 'absent', 'claude'));
  const srt = join(dir, 'srt'); writeFileSync(srt, '#!/bin/sh\n'); chmodSync(srt, 0o755);
  const tools = new HostTools({ appPath: '/usr/bin:/bin', fixedDirectories: [], excluded: () => [] });
  const provider = new SrtProvider({ sessionFilesDir: join(dir, 'sessions'), settingsDir: join(dir, 'srt-settings'), srtBinary: srt, hostTools: tools, home, appState: { root: '/nonexistent/app' } });
  expect(await provider.check(), 'CLI is absent').toMatchObject({ ok: false, reason: 'The Claude CLI is not executable at the configured path' });
  vi.stubEnv('AGIDE_CLAUDE_BIN', '');
  const binary = join(home, '.local', 'bin', 'claude'); mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  writeFileSync(binary, '#!/bin/sh\n'); chmodSync(binary, 0o755);
  expect(await provider.check(), 'installed CLI is found').toEqual({ ok: true });
  const environment = await provider.prepare({ ...spec(), workspace: { mode: 'bind', hostPath: join(dir, 'work') } });
  const command = await environment.processCommand({ sessionId: 'alpha', cwd: join(dir, 'work'), args: ['--last'] });
  expect(command.args.slice(-2), 'the launch names the installed CLI').toEqual([binary, '--last']);
});

it('srt status construction preserves settings and cleanup runs only before the first launch', async () => {
  const settingsDir = join(dir, 'srt');
  const options = { settingsDir, sessionFilesDir: join(dir, 'sessions'), srtBinary: '/absent/srt', appState: { root: '/nonexistent/app' } };
  const files = new SessionFiles(settingsDir); const stale = files.writePrivate('stale', 'srt.json', '{}');
  const first = new SrtProvider(options); await first.check();
  expect(existsSync(stale), 'status does not remove settings').toBe(true);
  await first.prepare(spec());
  expect(existsSync(stale), 'first launch removes leftovers').toBe(false);
  const live = files.writePrivate('live', 'srt.json', '{}');
  const reset = new SrtProvider(options); await reset.check(); await reset.prepare(spec());
  expect(existsSync(live), 'provider reset preserves active settings').toBe(true);
});

it.each(['srt', 'container'] as const)('%s preparation removes the session files that a crash left, and keeps those of a running session', async (id) => {
  const shared = { sessionFilesDir: join(dir, 'sessions'), appState: { root: '/nonexistent/app' } };
  const create = () => id === 'srt'
    ? new SrtProvider({ ...shared, settingsDir: join(dir, 'srt'), srtBinary: '/absent/srt' })
    : new ContainerProvider({ ...shared, dockerBinary: '/absent/docker', image: 'image', claudeConfigDir: join(dir, 'claude'), user: '1:1' });
  const stale = new SessionFiles(join(dir, 'sessions')).write('stale', 'mcp.json', '{}');
  const environment = await create().prepare(spec());
  expect(existsSync(stale), 'the leftover with the token of its session').toBe(false);
  const live = await environment.writeSessionFile('live', 'mcp.json', '{}');
  await create().prepare(spec());
  expect(existsSync(live), 'the file of a running session').toBe(true);
});

it('srt release removes the session files also when the settings cannot be removed, and dispose tries the settings again', async () => {
  const settingsDir = join(dir, 'srt');
  const provider = new SrtProvider({ settingsDir, sessionFilesDir: join(dir, 'sessions'), srtBinary: '/absent/srt', appState: { root: '/nonexistent/app' } });
  const environment = await provider.prepare(spec());
  const token = await environment.writeSessionFile('alpha', 'mcp.json', '{}');
  const settings = new SessionFiles(settingsDir).writePrivate('alpha', 'srt.json', '{}');
  const remove = SessionFiles.prototype.remove;
  const mocked = vi.spyOn(SessionFiles.prototype, 'remove').mockImplementation(function (this: SessionFiles, id) {
    if (this.root === settingsDir) throw new Error('settings are busy');
    remove.call(this, id);
  });
  await expect(environment.releaseSession('alpha'), 'the failure reaches the caller').rejects.toThrow('settings are busy');
  expect(existsSync(token), 'the file with the token').toBe(false);
  mocked.mockRestore();
  await environment.dispose();
  expect(existsSync(settings), 'the settings after the next try').toBe(false);
});

it('container cleanup is awaited and shared across provider resets', async () => {
  let finish!: (value: { stdout: string; stderr: string }) => void;
  const tools = new HostTools({ excluded: () => [] });
  const run = vi.spyOn(tools, 'run').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const options = { sessionFilesDir: join(dir, 'sessions'), dockerBinary: 'docker', image: 'image', claudeConfigDir: join(dir, 'claude'), user: '1:1', ownerId: dir, hostTools: tools, appState: { root: '/nonexistent/app' } };
  const first = new ContainerProvider(options);
  expect(run, 'construction does not clean containers').not.toHaveBeenCalled();
  let prepared = false;
  const launch = first.prepare(spec()).then(() => { prepared = true; });
  const second = new ContainerProvider(options); const next = second.prepare(spec());
  await new Promise((resolve) => setImmediate(resolve));
  expect(prepared, 'launch waits for cleanup').toBe(false);
  expect(run, 'cleanup is shared').toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0]?.[2]?.excluded, 'cleanup excludes the launch workspace').toEqual([dir]);
  finish({ stdout: '', stderr: '' }); await launch; await next;
  await new ContainerProvider(options).prepare(spec());
  expect(run, 'reset does not repeat cleanup').toHaveBeenCalledTimes(1);
});

it('local status preserves files and preparation cleans leftovers once', async () => {
  const files = new SessionFiles(join(dir, 'sessions'));
  const stale = files.write('stale', 'mcp.json', '{}');
  const first = local(); await first.check();
  expect(existsSync(stale), 'status preserves files').toBe(true);
  const environment = await first.prepare(spec());
  expect(existsSync(stale), 'first launch removes leftovers').toBe(false);
  const live = await environment.writeSessionFile('live', 'mcp.json', '{}');
  const next = local(); await next.check(); await next.prepare(spec());
  expect(existsSync(live), 'reset preserves session files').toBe(true);
});
