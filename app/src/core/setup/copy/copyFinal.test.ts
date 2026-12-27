import { removeTempDirs } from '../../fixtures/tempTrees';
afterEach(removeTempDirs);
import { afterEach, expect, it, vi } from 'vitest';
import { updateGitConfig } from '../../profile/toolFiles';
import { rewriteSettings } from './settingsFile';
import { makeRig, write } from './copyFixtures';
import { join } from 'node:path';
const generated = '[user]\n\tuseConfigOnly = true\n\tname = "Profile"\n[core]\n\tsshCommand = ssh\n';
const block = `# BEGIN AGIDE\n${generated}# END AGIDE\n`;
it.each([block, block.replaceAll('\n', '\r\n'), block.trimEnd(), block.replace('# END AGIDE\n', '')])('replaces markers independently of position and line endings', (old) => {
  const text = updateGitConfig('# comment\n' + old, generated.replace('Profile', 'Next'));
  expect(text.match(/# BEGIN AGIDE/g)).toHaveLength(1);
  expect(text).not.toContain('Profile');
  expect(text).toContain('# comment\n');
  expect(text.startsWith('# BEGIN AGIDE\n')).toBe(true);
});
it('keeps logical values and the section of the tail', () => {
  const old = block.replace('[user]', '[user]\n signingkey = "first\\\n name = last"').replace('[core]', '[alias] co = checkout\n[core]') + ' editor = custom\n';
  const result = updateGitConfig(old, generated);
  expect(result).toContain('[user]\n signingkey = "first\\\n name = last"');
  expect(result).toContain('[alias] co = checkout');
  expect(result).toContain('[core]\n editor = custom');
  expect(updateGitConfig(result, generated)).toBe(result);
});
it('keeps an identity the app does not set', () => {
  const minimal = '[user]\n\tuseConfigOnly = true\n';
  expect(updateGitConfig('# BEGIN AGIDE\n' + minimal + ' name = Session\n# END AGIDE\n', minimal)).toContain(' name = Session');
});
it.each(['bash ~/.claude/hooks/a.sh', '/usr/bin/env node ~/.claude/hooks/a.sh', '[ -f ~/.claude/hooks/a.sh ] && bash ~/.claude/hooks/a.sh', '~/.claude/hooks/a.sh "$CLAUDE_PROJECT_DIR"', '~/.claude/hooks/a.sh # comment', '~/.claude/hooks/a.sh read', 'sh ~/.claude/hooks/a.sh'])('rewrites plain commands: %s', (command) => {
  const result = rewriteSettings(JSON.stringify({ command }), ['~/.claude'], '/profile', true);
  expect(result.sourcePathReferencesLeft).toBe(0);
  expect(result.hookPathsRewritten).toBeGreaterThan(0);
});
it.each(["'${HOME}/.claude/hooks/a.sh'", "osascript -e 'do shell script \"/source/hooks/a.sh\"'", "perl -e 'system \"/source/hooks/a.sh\"'"])('keeps literal or program text: %s', (command) => {
  expect(rewriteSettings(JSON.stringify({ command }), ['${HOME}/.claude', '/source'], '/profile', true).hookPathsRewritten).toBe(0);
});
it('rewrites an absolute Bash rule', () => {
  expect(rewriteSettings(JSON.stringify({ permissions: { allow: ['Bash(/source/hooks/a.sh:*)'] } }), ['/source'], '/profile', true).hookPathsRewritten).toBe(1);
});
it('refuses changed settings content after preview', () => {
  const rig = makeRig(); const source = join(rig.root, 'source');
  write(join(source, 'settings.json'), '{}'); rig.engine.preview({ source });
  write(join(source, 'settings.json'), '{"env":{"NEW":"value"}}');
  expect(() => rig.engine.apply({ source, items: ['settings.json'], mcpServers: [], replace: false })).toThrow('read again');
});

import { readFileSync, writeFileSync } from 'node:fs';
import { defaultSettings } from '../../profile/schemas';
import { profilePaths } from '../../profile/paths';
import { gitConfigProblem, renderGitConfig, writeToolFiles } from '../../profile/toolFiles';
import { tempDir } from './copyFixtures';
import { SetupRig } from '../setupRig';
it('reports persistent locks and settings mismatches', () => {
  const paths = profilePaths(tempDir('git-status'), 'default');
  const settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' });
  const expected = renderGitConfig(settings, paths);
  expect(gitConfigProblem(paths.tools.gitconfig, expected)).toContain('missing');
  writeToolFiles(settings, paths);
  expect(gitConfigProblem(paths.tools.gitconfig, expected)).toBeUndefined();
  writeFileSync(paths.tools.gitconfig + '.lock', '');
  expect(gitConfigProblem(paths.tools.gitconfig, expected)).toBeUndefined();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 200);
  expect(gitConfigProblem(paths.tools.gitconfig, expected)).toContain('remove gitconfig.lock');
  clock.mockRestore();
  const other = join(tempDir('mismatch'), 'gitconfig'); write(other, '[user]\nname = Other\n');
  expect(gitConfigProblem(other, expected)).toContain('does not match');
});
it('leaves a BOM untouched and explains the repair', () => {
  const paths = profilePaths(tempDir('bom'), 'default');
  write(paths.tools.gitconfig, '\uFEFF[user]\nname = Local\n');
  writeToolFiles(defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' }), paths);
  expect(readFileSync(paths.tools.gitconfig, 'utf8')).toBe('\uFEFF[user]\nname = Local\n');
  expect(gitConfigProblem(paths.tools.gitconfig)).toContain('BOM');
});
it('leaves directory commands for manual editing and lists their places', () => {
  const rig = makeRig();
  write(join(rig.source, 'hooks/lib/a.sh'), 'echo ok');
  write(join(rig.source, 'settings.json'), JSON.stringify({ command: `cd ${rig.source}/hooks/lib && ./a.sh` }));
  rig.engine.preview({ source: rig.source });
  const result = rig.engine.apply({ source: rig.source, items: ['settings.json', 'hooks'], mcpServers: [], replace: false });
  expect(result.hookPathsRewritten).toBe(0);
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
  expect(result.missingHookFiles).toEqual([]);
});
it.each([true, false])('reports missing hook files with hooks selected: %s', (hooks) => {
  const rig = makeRig();
  write(join(rig.source, 'settings.json'), JSON.stringify({ command: `${rig.source}/hooks/missing.sh` }));
  rig.engine.preview({ source: rig.source });
  const result = rig.engine.apply({ source: rig.source, items: hooks ? ['settings.json', 'hooks'] : ['settings.json'], mcpServers: [], replace: false });
  expect(result.missingHookFiles).toEqual([]);
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
});
it('reopens completion and supplies a Git reminder', async () => {
  const rig = new SetupRig({ login: { ok: true }, settings: { tools: { mode: 'isolated', git: { userName: 'Profile', userEmail: '' } } }, state: { seededAt: '2025-01-01T00:00:00.000Z' } });
  const service = await rig.start({ gitProblem: () => 'Repair the Git file.' });
  const status = service.status();
  expect(status.allSet).toBe(false);
  expect(status.steps.find((step) => step.id === 'git')?.itemId).toBeDefined();
  service.dispose();
});
it('keeps a dismissed repair after inbox retention', async () => {
  const rig = new SetupRig({ settings: { tools: { mode: 'isolated', ssh: { agentSocket: '/fixture/socket', publicKeyFile: '/fixture/key' } } } });
  const service = await rig.start();
  const item = service.status().steps.find((step) => step.id === 'ssh')!.itemId!;
  rig.inbox.resolve(item, 'dismissed');
  expect(rig.state.read().dismissedRepairs).toContain('ssh');
  rig.inbox.purgeDone('2099-01-01T00:00:00.000Z');
  expect(service.status().steps.find((step) => step.id === 'ssh')?.state).toBe('skipped');
  expect(service.status().steps.find((step) => step.id === 'ssh')?.itemId).toBeUndefined();
  service.dispose();
});
import { SetupService } from '../SetupService';
it('waits for checks before creating repair reminders', async () => {
  const rig = new SetupRig({ settings: { tools: { mode: 'isolated', ssh: { agentSocket: '/fixture/socket', publicKeyFile: '/fixture/key' } } } });
  let finish!: (value: { ok: boolean }) => void;
  const service = new SetupService({ ...rig.deps(), runners: { claude: () => new Promise((resolve) => { finish = resolve; }), gh: async () => ({ ok: false }) } });
  await Promise.resolve();
  service.status();
  expect(rig.tree.children(null)).toEqual([]);
  finish({ ok: false }); await service.started; service.dispose();
});
it.each(['/usr/bin/env bash -lc "/source/hooks/a.sh"', '/usr/bin/env node -e "/source/hooks/a.sh"', 'bash -c "/source/hooks/a.sh"', '/source/hooks/[ab].sh'])('keeps shell program text and globs: %s', (command) => {
  expect(rewriteSettings(JSON.stringify({ command }), ['/source'], '/target', true).hookPathsRewritten).toBe(0);
});
import { nodeCopyFs } from './fsPort';
import { symlinkSync, unlinkSync } from 'node:fs';
it('previews the resolved file from the walk', () => {
  let link = ''; let second = '';
  const rig = makeRig({ fs: { ...nodeCopyFs, readFile: (path) => {
    if (path === link) { unlinkSync(link); symlinkSync(second, link); }
    return nodeCopyFs.readFile(path);
  } } });
  link = join(rig.source, 'settings.json'); unlinkSync(link);
  const first = join(rig.root, 'outside/first'); second = join(rig.root, 'outside/second');
  write(first, '{"env":{"FIRST":"value"}}'); write(second, '{"env":{"SECOND":"value"}}'); symlinkSync(first, link);
  expect(rig.engine.preview({ source: rig.source, outsideLinks: ['settings.json'] }).settings?.envNames.map((entry) => entry.name)).toEqual(['FIRST']);
});
it('copies the checked settings bytes when a later read changes the source', () => {
  let settings = ''; let copying = false;
  const rig = makeRig({ fs: { ...nodeCopyFs, readFile: (path) => {
    if (copying && path.includes('/hooks/')) write(settings, '{"env":{"CHANGED":"value"}}');
    return nodeCopyFs.readFile(path);
  } } });
  settings = join(rig.source, 'settings.json'); write(settings, '{"env":{"REVIEWED":"value"}}');
  rig.engine.preview({ source: rig.source }); copying = true;
  rig.engine.apply({ source: rig.source, items: ['settings.json', 'hooks'], mcpServers: [], replace: false });
  expect(JSON.parse(readFileSync(join(rig.target, 'settings.json'), 'utf8')).env).toEqual({ REVIEWED: 'value' });
});
it('removes every block and stops a broken block at foreign content', () => {
  const outside = '[alias]\nco = checkout\n[user]\nname = Foreign\n';
  const old = '# BEGIN AGIDE\n' + generated + outside + block + block;
  const result = updateGitConfig(old, generated);
  expect(result.match(/# BEGIN AGIDE/g)).toHaveLength(1);
  expect(result).toContain('[alias]\nco = checkout\n');
  expect(result).not.toContain('name = Foreign');
  expect(result.startsWith('# BEGIN AGIDE\n')).toBe(true);
});
it('removes a generated value as a complete continued entry', () => {
  const old = block.replace('name = "Profile"', 'name = "First\\\n Second"');
  expect(updateGitConfig(old, generated)).not.toContain('Second');
});
import { FileSetupStateStore } from '../stateStore';
it('reads dismissed repairs after reopening the state file', () => {
  const path = join(tempDir('repair-state'), 'setup.json');
  new FileSetupStateStore(path).update({ dismissedRepairs: ['ssh'] });
  expect(new FileSetupStateStore(path).read().dismissedRepairs).toEqual(['ssh']);
});
it('compares settings bytes before decoding', () => {
  const rig = makeRig(); const file = join(rig.source, 'settings.json');
  writeFileSync(file, Buffer.from([255])); rig.engine.preview({ source: rig.source });
  writeFileSync(file, Buffer.from([254]));
  expect(() => rig.engine.apply({ source: rig.source, items: ['settings.json'], mcpServers: [], replace: false })).toThrow('read again');
});
