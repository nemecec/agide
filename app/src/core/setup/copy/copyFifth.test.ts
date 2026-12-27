import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { existsSync, readFileSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { removeTempDirs } from '../../fixtures/tempTrees';
import { gitConfigProblem, renderGitConfig, updateGitConfig } from '../../profile/toolFiles';
import { rewriteSettings } from './settingsFile';
import { makeRig, tempDir, write } from './copyFixtures';
import { SetupRig } from '../setupRig';
import { nodeCopyFs } from './fsPort';
afterEach(() => { vi.restoreAllMocks(); removeTempDirs(); });
const generated = '[user]\n name = Profile\n[credential]\n helper =\n helper = !gh auth git-credential\n[core]\n sshCommand = ssh\n';
const block = '# BEGIN AGIDE\n' + generated + '# END AGIDE\n';
it.each(['linked', 'dangling', 'invalid'])('copies other items with %s settings', (kind) => {
  const r = makeRig();
  const file = join(r.source, 'settings.json');
  if (kind === 'invalid') write(file, '{');
  else { const moved = join(r.root, 'settings'); renameSync(file, moved); symlinkSync(kind === 'linked' ? moved : join(r.root, 'absent'), file); }
  r.engine.preview({ source: r.source });
  const result = r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: false });
  expect(result.copied).toContain('CLAUDE.md');
  if (kind === 'invalid') expect(readFileSync(join(r.target, 'settings.json'), 'utf8')).toBe('{');
  else expect(result.skipped.map((entry) => entry.path)).toContain('settings.json');
});
it('moves references to hooks present in the profile without selecting hooks', () => {
  const r = makeRig(); write(join(r.target, 'hooks/pre.sh'), 'hook');
  r.engine.preview({ source: r.source });
  const result = r.engine.apply({ source: r.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(result.hookPathsRewritten).toBe(1);
});
it('lists a reference whose destination hooks folder is linked', () => {
  const r = makeRig(); write(join(r.target, 'placeholder'), ''); symlinkSync(join(r.source, 'hooks'), join(r.target, 'hooks'));
  write(join(r.source, 'settings.json'), JSON.stringify({ command: `${r.source}/hooks/pre.sh` }));
  r.engine.preview({ source: r.source });
  const result = r.engine.apply({ source: r.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
});
it.each(['[credential]\n helper = cache\n', '[credential]\n useHttpPath = true\n', '[core]\n sshCommand = custom\n'])('accepts user entries outside the app block: %s', (tail) => {
  const file = join(tempDir('git'), 'config'); write(file, block + tail);
  expect(gitConfigProblem(file, generated)).toBeUndefined();
});
it.each([' helper = cache', ' helper'])('moves extra helpers behind the app block: %s', (helper) => {
  const extra = block.replace('[core]', helper + '\n[core]');
  const file = join(tempDir('git'), 'config'); write(file, extra);
  expect(gitConfigProblem(file, generated)).toBeUndefined();
  const next = updateGitConfig(extra, generated);
  expect(next.slice(next.indexOf('# END AGIDE'))).toContain(helper + '\n');
  expect(updateGitConfig(next, generated)).toBe(next);
});
it('keeps a dismissed lock while the first check observes it', async () => {
  const file = join(tempDir('git'), 'gitconfig');
  const r = new SetupRig({ state: { dismissedRepairs: ['git'] } });
  write(file, updateGitConfig('', renderGitConfig(r.settings, { tools: { sshConfig: join(file, '..', 'ssh_config') } })));
  write(`${file}.lock`, '');
  let now = 1000; vi.spyOn(Date, 'now').mockImplementation(() => now);
  const service = await r.start({ toolEnv: () => ({ GIT_CONFIG_GLOBAL: file }), gitProblem: gitConfigProblem });
  expect(r.state.read().dismissedRepairs).toContain('git');
  now += 200; service.status(); expect(r.state.read().dismissedRepairs).toContain('git');
  unlinkSync(`${file}.lock`); service.status(); expect(r.state.read().dismissedRepairs ?? []).not.toContain('git');
  service.dispose();
});
it.each(['terminal-notifier -execute', 'flock -c', 'tool --run', 'tool -e', 'tcsh -c', 'csh -c', 'fish --command', 'env --split-string', 'bash 2>&1 -c'])('lists command text after %s', (prefix) => {
  const result = rewriteSettings(JSON.stringify({ command: `${prefix} '/source/hooks/a.sh'` }), ['/source'], '/target space', true);
  expect(result.hookPathsRewritten).toBe(0);
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
});
it.each(['terminal-notifier -execute', 'flock /tmp/lock -c', 'tool --run', 'fish --command'])('moves a plain path in the command text after %s only when the path needs no escape', (prefix) => {
  const settings = JSON.stringify({ command: `${prefix} /source/hooks/a.sh` });
  const spaced = rewriteSettings(settings, ['/source'], '/target space', true);
  expect([spaced.hookPathsRewritten, spaced.sourcePathPlaces], 'the inner shell would split the path').toEqual([0, ['settings.json.command']]);
  expect(JSON.parse(rewriteSettings(settings, ['/source'], '/target', true).text)).toEqual({ command: `${prefix} /target/hooks/a.sh` });
});
it.each([
  ['[ -e "/source/hooks/a.sh" ] && "/source/hooks/a.sh"', '[ -e "/target space/hooks/a.sh" ] && "/target space/hooks/a.sh"'],
  ["test -f x -a -e '/source/hooks/a.sh'", "test -f x -a -e '/target space/hooks/a.sh'"],
  ['MODE=fast bash -e "/source/hooks/a.sh"', 'MODE=fast bash -e "/target space/hooks/a.sh"'],
  ['! test -e /source/hooks/a.sh', '! test -e /target\\ space/hooks/a.sh'],
])('moves the path after a file test or a shell flag: %s', (command, moved) => {
  const result = rewriteSettings(JSON.stringify({ command }), ['/source'], '/target space', true);
  expect(JSON.parse(result.text)).toEqual({ command: moved });
  expect(result.sourcePathPlaces, 'nothing is left for a change by hand').toEqual([]);
});
it('parses a long backslash value within the status budget', () => {
  const file = join(tempDir('git'), 'config'); write(file, block + '[diff]\n tool = ' + '\\'.repeat(40000));
  const start = performance.now(); expect(gitConfigProblem(file, generated)).toBeUndefined();
  expect(performance.now() - start).toBeLessThan(1000);
});
it('rejects a comment after a bare Git boolean', () => {
  const file = join(tempDir('git'), 'config'); write(file, block + '[user]\n gpgsign # text\n');
  expect(gitConfigProblem(file)).toContain('parsed');
});
it('copies other items when existing settings are skipped without a preview', () => {
  const r = makeRig(); write(join(r.target, 'settings.json'), '{}');
  const result = r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: false });
  expect(result.copied).toContain('CLAUDE.md');
  expect(result.skipped).toContainEqual({ path: 'settings.json', reason: 'exists' });
});
it('refuses invalid settings whose bytes changed after preview', () => {
  const r = makeRig(); write(join(r.source, 'settings.json'), '{'); r.engine.preview({ source: r.source });
  write(join(r.source, 'settings.json'), '{ changed');
  expect(() => r.engine.apply({ source: r.source, items: ['settings.json'], mcpServers: [], replace: false })).toThrow('read again');
});

it('keeps skipped settings out of a copy when the destination disappears', () => {
  let targetSettings = '';
  let removed = false;
  const r = makeRig({ fs: { ...nodeCopyFs, lstat: (path) => {
    const info = nodeCopyFs.lstat(path);
    if (path === targetSettings && !removed) { unlinkSync(path); removed = true; }
    return info;
  } } });
  targetSettings = join(r.target, 'settings.json'); write(targetSettings, '{}');
  const result = r.engine.apply({ source: r.source, items: ['settings.json', 'CLAUDE.md'], mcpServers: [], replace: false });
  expect(result.copied).toEqual(['CLAUDE.md']);
  expect(existsSync(targetSettings)).toBe(false);
});

it('copies an unrelated item after previewing settings', () => {
  const r = makeRig();
  r.engine.preview({ source: r.source });
  expect(r.engine.apply({ source: r.source, items: ['CLAUDE.md'], mcpServers: [], replace: false }).copied).toEqual(['CLAUDE.md']);
});
