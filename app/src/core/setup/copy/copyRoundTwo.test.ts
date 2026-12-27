import { describe, expect, it } from 'vitest';
import { readFileSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { rewriteSettings } from './settingsFile';
import { makeRig, tempDir, write } from './copyFixtures';
import { defaultSettings } from '../../profile/schemas';
import { profilePaths } from '../../profile/paths';
import { renderSshConfig, writeToolFiles } from '../../profile/toolFiles';
const folders = ['~/.claude', '/home/test/.claude'];
describe('commands requiring manual review', () => {
  it.each(['~/.clau\\\nde/hooks/a.sh', "$'~/.claude/hooks/a.sh'", 'cat <<EOF\n~/.claude/hooks/a.sh\nEOF', 'for f in ~/.claude/hooks/a.sh; do $f; done', 'set -- ~/.claude/hooks; $1/a.sh', "trap '~/.claude/hooks/a.sh' EXIT", 'eval ~/.claude/hooks/a.sh', "env -S '~/.claude/hooks/a.sh'", '~/.claude/hooks/*.sh', 'cd ~/.claude/hooks && ./a.sh'])('retains %s', (command) => {
    for (const target of ['/profile/space here', '/profile/plain']) {
    const result = rewriteSettings(JSON.stringify({ command }), folders, target, true);
    expect(JSON.parse(result.text).command).toBe(command);
    expect(result.hookPathsRewritten).toBe(0);
    expect(result.sourcePathReferencesLeft).toBeGreaterThan(0);
    }
  });
  it('keeps relative permission rules and escapes Bash paths', () => {
    const rules = ['Read(/home/test/.claude/hooks/**)', 'NotebookEdit(//home/test/.claude/hooks/**)', 'Glob(~/.claude/hooks/**)', 'Grep(~/.claude/hooks/**)', 'Bash(~/.claude/hooks/a.sh:*)'];
    const result = rewriteSettings(JSON.stringify({ permissions: { allow: rules } }), folders, '/profile/space here', true);
    expect(JSON.parse(result.text).permissions.allow).toEqual([rules[0], 'NotebookEdit(//profile/space here/hooks/**)', 'Glob(//profile/space here/hooks/**)', 'Grep(//profile/space here/hooks/**)', 'Bash(/profile/space here/hooks/a.sh:*)']);
  });
});
describe('profile tool files', () => {
  it('moves unknown block keys behind the block and preserves the tail', () => {
    const paths = profilePaths(tempDir('block'), 'default');
    const settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' });
    writeToolFiles(settings, paths);
    const first = readFileSync(paths.tools.gitconfig, 'utf8');
    expect(first).toContain('# BEGIN AGIDE');
    const tail = '\n[pull]\n\trebase = true\n';
    write(paths.tools.gitconfig, first.replace('[user]', '[user]\n\tsigningkey = local-key') + tail);
    writeToolFiles(settings, paths);
    const next = readFileSync(paths.tools.gitconfig, 'utf8');
    expect(next).toContain('[user]\n\tsigningkey = local-key');
    expect(next.indexOf('signingkey')).toBeGreaterThan(next.indexOf('# END AGIDE'));
    expect(next).toContain(tail);
    expect(next).not.toContain('gitconfig.managed');
  });
  it.each(['link', 'encoding', 'large', 'binary'])('leaves an unreadable %s alone', (kind) => {
    const paths = profilePaths(tempDir('unreadable'), 'default');
    const settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' });
    if (kind === 'link') { const other = join(tempDir('linked'), 'config'); write(other, 'user text'); write(paths.tools.sshConfig, ''); symlinkSync(other, paths.tools.gitconfig); }
    else { write(paths.tools.gitconfig, ''); writeFileSync(paths.tools.gitconfig, kind === 'large' ? Buffer.alloc(1024 * 1024 + 1) : Buffer.from([kind === 'binary' ? 0 : 255])); }
    const before = readFileSync(paths.tools.gitconfig);
    expect(() => writeToolFiles(settings, paths)).not.toThrow();
    expect(readFileSync(paths.tools.gitconfig)).toEqual(before);
  });
  it('escapes the socket percent sign', () => {
    const settings = { ...defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' }), tools: { mode: 'isolated' as const, ssh: { agentSocket: '/run/100%/agent', publicKeyFile: '/keys/id.pub' } } };
    expect(renderSshConfig(settings, profilePaths('/profiles', 'default'))).toContain('IdentityAgent "/run/100%%/agent"');
  });
});
it('refuses a settings link retargeted after review', () => {
  const rig = makeRig();
  const first = join(rig.root, 'outside/first'); const second = join(rig.root, 'outside/second');
  write(first, '{}'); write(second, '{}');
  const source = join(rig.root, 'linked'); write(join(source, 'CLAUDE.md'), 'notes');
  symlinkSync(first, join(source, 'settings.json'));
  rig.engine.preview({ source, outsideLinks: ['settings.json'] });
  unlinkSync(join(source, 'settings.json')); symlinkSync(second, join(source, 'settings.json'));
  expect(() => rig.engine.apply({ source, items: ['settings.json'], mcpServers: [], outsideLinks: ['settings.json'], replace: false })).toThrow('settings file path or content changed');
});

import { SetupRig } from '../setupRig';
it('shows the Git file problem in setup', async () => {
  const path = join(tempDir('git-problem'), 'gitconfig'); writeFileSync(path, Buffer.from([255]));
  const rig = new SetupRig(); const service = await rig.start({ toolEnv: () => ({ GIT_CONFIG_GLOBAL: path }) });
  expect(service.status().steps.find((step) => step.id === 'git')?.detail).toContain('repair');
  service.dispose();
});
it('offers a reminder when configured ssh paths disappear', async () => {
  const rig = new SetupRig({ settings: { tools: { mode: 'isolated', ssh: { agentSocket: '/fixture/socket', publicKeyFile: '/fixture/key.pub' } } } });
  let present = true;
  const fs = rig.deps().fs;
  const service = await rig.start({ fs: { ...fs, stat: (path) => path.startsWith('/fixture/') ? (present ? { kind: 'file', size: 0, mode: 0o600 } : undefined) : fs.stat(path) } });
  expect(service.status().steps.find((step) => step.id === 'ssh')?.state).toBe('done');
  present = false;
  const step = service.status().steps.find((step) => step.id === 'ssh');
  expect(step?.state).toBe('open');
  expect(step?.itemId).toBeDefined();
  rig.inbox.resolve(step!.itemId!, 'dismissed');
  expect(service.status().steps.find((step) => step.id === 'ssh')?.state).toBe('skipped');
  service.dispose();
});

import { previewServer } from './claudeJson';
it('does not mark a longer source folder name', () => {
  expect(previewServer('server', { command: '~/.claude-other/hooks/run' }, false, ['~/.claude']).marks).not.toContain('source-path');
});

it('rewrites HOME braces and absolute Bash permission paths', () => {
  const result = rewriteSettings(JSON.stringify({ command: '${HOME}/.claude/hooks/a.sh', permissions: { allow: ['Bash(//home/test/.claude/hooks/a.sh:*)', 'Bash(//other/run:*)'] } }), [...folders, '${HOME}/.claude'], '/profile/space here', true);
  expect(JSON.parse(result.text)).toEqual({ command: '/profile/space\\ here/hooks/a.sh', permissions: { allow: ['Bash(/profile/space here/hooks/a.sh:*)', 'Bash(//other/run:*)'] } });
});
it('leaves the Git file and a session lock untouched', () => {
  const paths = profilePaths(tempDir('git-lock'), 'default');
  const settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' });
  const original = '[pull]\n\trebase = true\n';
  write(paths.tools.gitconfig, original);
  write(`${paths.tools.gitconfig}.lock`, 'session lock');
  writeToolFiles(settings, paths);
  expect(readFileSync(paths.tools.gitconfig, 'utf8')).toBe(original);
  expect(readFileSync(`${paths.tools.gitconfig}.lock`, 'utf8')).toBe('session lock');
});

it('counts double-slash paths in directory settings', () => {
  const result = rewriteSettings(JSON.stringify({ additionalDirectories: ['//home/test/.claude/hooks'] }), folders, '/target', false);
  expect(result.sourcePathReferencesLeft).toBe(1);
});
