import { mkdirSync, mkdtempSync, rmSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assistantWorkingDirectory, prepareWorkingDirectory, type DirectoryPorts } from './workingDirectory';
let home: string;
let directory: string;
let ports: DirectoryPorts;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'assistant-home-'))); directory = assistantWorkingDirectory('profile', home); ports = { home, insideAppData: vi.fn(() => false), writableByOthers: vi.fn(() => ({ paths: [] })), log: vi.fn() }; });
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
it('uses only the supplied home and makes a private directory', () => {
  vi.stubEnv('AGIDE_SESSION_CWD', '/unrelated'); vi.stubEnv('AGIDE_TASK_BASE', '/tasks');
  expect(assistantWorkingDirectory('profile', home), 'dedicated profile directory').toBe(join(home, '.agide-assistant', 'profile'));
  expect(prepareWorkingDirectory(directory, ports), 'empty directory passes').toBeUndefined();
  expect(statSync(directory).mode & 0o777, 'private directory').toBe(0o700);
});
it.each(['file', '.hidden', 'subdirectory'])('refuses an entry %s', (name) => {
  mkdirSync(directory, { recursive: true }); const path = join(directory, name);
  if (name === 'subdirectory') mkdirSync(path); else writeFileSync(path, 'text');
  expect(prepareWorkingDirectory(directory, ports), 'entry path').toEqual({ reason: 'directory_files', paths: [path] });
  expect(ports.writableByOthers, 'files precede writers').not.toHaveBeenCalled();
});
it('sorts and caps directory entries', () => { mkdirSync(directory, { recursive: true }); const names = Array.from({ length: 12 }, (_, i) => String(i)); names.forEach((n) => writeFileSync(join(directory, n), '')); expect(prepareWorkingDirectory(directory, ports)?.paths, 'first ten by name').toEqual(names.sort().slice(0, 10).map((n) => join(directory, n))); });
it.each(['CLAUDE.md', 'CLAUDE.local.md'])('refuses parent instructions %s at either level and as a link', (name) => {
  mkdirSync(directory, { recursive: true }); const above = join(home, name); const parent = join(home, '.agide-assistant', name);
  writeFileSync(above, ''); symlinkSync(join(home, 'absent'), parent);
  expect(prepareWorkingDirectory(directory, ports), 'all ancestor instructions including links').toEqual({ reason: 'parent_claude_md', paths: [parent, above] });
  expect(ports.writableByOthers, 'parent files precede writers').not.toHaveBeenCalled();
});
it('checks app data before making the directory', () => { ports.insideAppData = () => true; expect(prepareWorkingDirectory(directory, ports)?.reason, 'app data refuses').toBe('launch_failed'); expect(() => statSync(directory), 'no directory created').toThrow(); expect(ports.log, 'reason logged').toHaveBeenCalled(); });
it('logs directory creation failures', () => { writeFileSync(join(home, '.agide-assistant'), ''); expect(prepareWorkingDirectory(directory, ports)?.reason, 'creation failed').toBe('launch_failed'); expect(ports.log, 'error logged').toHaveBeenCalled(); });
it.each([undefined, 'forget paths'])('returns writable paths with command %s', (command) => { const result = { paths: ['/writer'], ...(command === undefined ? {} : { command }) }; ports.writableByOthers = () => result; expect(prepareWorkingDirectory(directory, ports), 'writer refusal').toEqual({ reason: 'directory_writable', ...result }); });
it('fails closed when writers cannot be read', () => { ports.writableByOthers = () => { throw new Error('unreadable'); }; expect(prepareWorkingDirectory(directory, ports), 'writer lookup failed').toEqual({ reason: 'launch_failed' }); expect(ports.log, 'error logged').toHaveBeenCalled(); });

it.each(['profile', '.agide-assistant'])('refuses a link at %s', part => {
  const target = join(home, 'target'); mkdirSync(target);
  mkdirSync(join(home, '.agide-assistant'), { recursive: true });
  const link = part === 'profile' ? directory : join(home, 'linked', '.agide-assistant');
  if (part !== 'profile') mkdirSync(join(home, 'linked'));
  symlinkSync(target, link);
  const path = part === 'profile' ? directory : join(link, 'profile');
  expect(prepareWorkingDirectory(path, ports), 'link path refuses startup').toEqual({ reason: 'directory_files', paths: [link] });
});
it.each(['instructions', 'app-data', 'writers'])('checks the real ancestors for %s', kind => {
  const real = join(home, 'real'); mkdirSync(real);
  const alias = join(home, 'alias'); symlinkSync(real, alias);
  const path = assistantWorkingDirectory('profile', alias);
  const resolved = assistantWorkingDirectory('profile', real);
  if (kind === 'instructions') writeFileSync(join(real, 'CLAUDE.md'), 'instructions');
  if (kind === 'app-data') ports.insideAppData = value => value === resolved;
  if (kind === 'writers') ports.writableByOthers = value => ({ paths: value === resolved ? [value] : [] });
  expect(prepareWorkingDirectory(path, ports)?.reason, 'real path refuses').toBe(kind === 'instructions' ? 'parent_claude_md' : kind === 'app-data' ? 'launch_failed' : 'directory_writable');
});

it.each(['CLAUDE.md', 'CLAUDE.local.md', 'rules'])('refuses ancestor .claude/%s outside the supplied home', name => {
  const parent = join(home, '.agide-assistant', '.claude'); mkdirSync(parent, { recursive: true });
  const path = join(parent, name);
  if (name === 'rules') { mkdirSync(path); writeFileSync(join(path, 'rule.md'), 'rule'); } else writeFileSync(path, 'instructions');
  expect(prepareWorkingDirectory(directory, ports), 'ancestor Claude instructions refuse').toEqual({ reason: 'parent_claude_md', paths: [path] });
});
it('permits the supplied home Claude folder and an empty ancestor rules folder', () => {
  const claude = join(home, '.claude'); mkdirSync(join(claude, 'rules'), { recursive: true });
  for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'rules/rule.md']) writeFileSync(join(claude, name), 'instructions');
  mkdirSync(join(home, '.agide-assistant', '.claude', 'rules'), { recursive: true });
  expect(prepareWorkingDirectory(directory, ports), 'home Claude profile is separate from parent instructions').toBeUndefined();
});
it.each(['CLAUDE.md', 'CLAUDE.local.md', 'rules'])('checks both parent path forms for .claude/%s', name => {
  const real = join(home, 'real'); const alias = join(home, 'alias'); mkdirSync(real); symlinkSync(real, alias);
  const claude = join(real, '.claude'); mkdirSync(claude);
  const path = join(claude, name);
  if (name === 'rules') { mkdirSync(path); writeFileSync(join(path, 'r.md'), 'rule'); } else writeFileSync(path, 'instructions');
  expect(prepareWorkingDirectory(assistantWorkingDirectory('profile', alias), ports)?.paths, 'lexical and resolved parent files checked').toEqual(expect.arrayContaining([join(alias, '.claude', name), path]));
});
it('excludes the real form of a supplied home alias', () => {
  const real = join(home, 'real'); const alias = join(home, 'alias'); mkdirSync(real); symlinkSync(real, alias);
  mkdirSync(join(real, '.claude')); writeFileSync(join(real, '.claude', 'CLAUDE.md'), 'profile instructions');
  expect(prepareWorkingDirectory(assistantWorkingDirectory('profile', alias), { ...ports, home: alias }), 'both spellings of home profile excluded').toBeUndefined();
});
