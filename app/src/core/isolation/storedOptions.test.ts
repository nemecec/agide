import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createIsolationProviders } from './defaultProviders';
import { SrtProvider } from './SrtProvider';
import type { EnvironmentSpec, AgentEnvironment } from './types';

let dir: string;
let stored: Record<string, unknown>;
let spec: EnvironmentSpec;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stored-options-')));
  mkdirSync(join(dir, 'bin'));
  for (const name of ['srt', 'claude', 'node']) writeFileSync(join(dir, 'bin', name), '#!/bin/sh\n', { mode: 0o755 });
  vi.stubEnv('AGIDE_CLAUDE_BIN', join(dir, 'bin', 'claude'));
  stored = { srtBinary: join(dir, 'bin', 'srt'), extraDenyRead: ['/private/first'] };
  spec = { key: { profileId: 'default' }, profile: { claudeConfigDir: join(dir, 'claude'), env: {}, toolFiles: [] }, workspace: { mode: 'bind', hostPath: join(dir, 'work') }, network: { mode: 'unrestricted' }, appEndpoint: { port: 1 } };
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
const providers = () => createIsolationProviders({ dataDir: dir, sessionFilesDir: join(dir, 'sessions'), options: () => stored, appState: { root: '/nonexistent/app' } });
async function denials(environment: AgentEnvironment, sessionId: string): Promise<string[]> {
  const command = await environment.processCommand!({ sessionId, cwd: join(dir, 'work'), args: [] });
  return JSON.parse(readFileSync(command.args[1]!, 'utf8')).filesystem.denyRead;
}

it.each([
  { extraDenyRead: ['/private/first', '~/.kube'] },
  { extraWritePaths: ['relative'] },
  { misspelled: ['/private/second'] },
  { srtBinary: ' ' },
  { extraDenyRead: Array.from({ length: 65 }, (_, i) => `/private/${i}`) },
])('retains valid denials and refuses checks and launches beside invalid options: %j', async (invalid) => {
  stored = { ...stored, ...invalid };
  const provider = providers().get('srt') as SrtProvider;
  const expected = (stored['extraDenyRead'] as string[]).filter((entry) => entry.startsWith('/'));
  expect(provider.options.extraDenyRead).toEqual(expect.arrayContaining(expected));
  const check = await provider.check();
  expect(check.ok).toBe(false);
  if (check.ok) throw new Error('expected refusal');
  expect(check.fix).toContain(provider.options.invalidOptions![0]);
  const environment = await provider.prepare(spec);
  await expect(denials(environment, 'invalid')).rejects.toMatchObject({ message: `${check.reason}. ${check.fix}` });
  const tool = environment.toolCommand({ key: 'check', cwd: join(dir, 'work'), argv: ['true'], env: {}, network: 'none', writeDirs: [] });
  await expect(tool, 'a program of the project').rejects.toMatchObject({ message: `${check.reason}. ${check.fix}` });
});

it('sees hand edits at the next check and launch while prepared environments retain their denials', async () => {
  const registry = providers();
  const first = registry.get('srt');
  const running = await first.prepare(spec);
  expect(await denials(running, 'first')).toContain('/private/first');
  expect(registry.get('srt')).toBe(first);
  (stored['extraDenyRead'] as string[]).push('/private/second', '~/.kube');
  const invalid = registry.get('srt');
  expect(await invalid.check()).toMatchObject({ ok: false, fix: expect.stringContaining('~/.kube') });
  await expect(denials(await invalid.prepare(spec), 'bad')).rejects.toThrow('~/.kube');
  (stored['extraDenyRead'] as string[]).pop();
  const corrected = registry.get('srt');
  expect(await corrected.check()).toEqual({ ok: true });
  expect(await denials(await corrected.prepare(spec), 'corrected')).toContain('/private/second');
  expect(await denials(running, 'running')).not.toContain('/private/second');
});

it('rejects a directory supplied as the Claude executable', async () => {
  vi.stubEnv('AGIDE_CLAUDE_BIN', join(dir, 'bin'));
  expect(await providers().get('srt').check()).toMatchObject({ ok: false, reason: 'The Claude CLI is not executable at the configured path' });
});


it('denies session and check settings while the check launcher can read its settings', async () => {
  const provider = providers().get('srt');
  const environment = await provider.prepare(spec);
  const denied = await denials(environment, 'session');
  for (const name of ['srt', 'srt-checks']) expect(denied).toContain(join(dir, 'isolation', name));
  const command = await environment.toolCommand({ key: 'check', cwd: join(dir, 'work'), argv: ['true'], env: {}, network: 'none', writeDirs: [] });
  const settings = JSON.parse(readFileSync(command.args[1]!, 'utf8'));
  for (const name of ['srt', 'srt-checks']) expect(settings.filesystem.denyRead).toContain(join(dir, 'isolation', name));
});
