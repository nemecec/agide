import { afterEach, expect, it } from 'vitest';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { removeTempDirs } from '../../fixtures/tempTrees';
import { gitConfigProblem, updateGitConfig } from '../../profile/toolFiles';
import { rewriteSettings } from './settingsFile';
import { makeRig, tempDir, write } from './copyFixtures';
import { nodeCopyFs } from './fsPort';
import { SetupRig } from '../setupRig';
afterEach(removeTempDirs);
const generated = '[user]\n name = Profile\n[credential]\n helper =\n helper = !gh auth git-credential\n';
const block = '# BEGIN AGIDE\n' + generated + '# END AGIDE\n';
it('checks generated values and accepts foreign entries', () => {
  const file = join(tempDir('git'), 'config');
  write(file, block + '[alias]\n st = status\n');
  expect(gitConfigProblem(file, generated)).toBeUndefined();
  write(file, block + '[user]\n name = Session\n');
  expect(gitConfigProblem(file, generated)).toContain('settings');
});
it('puts the app block first and removes plain session identities', () => {
  const text = updateGitConfig(block + '[user]\n name = Session\n[includeIf "gitdir:~/work/"]\n path = work\n', generated);
  expect(text.startsWith('# BEGIN AGIDE')).toBe(true);
  expect(text).not.toContain('Session');
  expect(text).toContain('[includeIf "gitdir:~/work/"]');
});
it('rejects invalid Git text', () => {
  const file = join(tempDir('git'), 'config');
  for (const invalid of ['[user]\n gpgsign # signing\n', 'key = value\n', '[user]\n name = "open\n', '[user]\n bad_key = value\n']) {
    write(file, invalid);
    expect(gitConfigProblem(file)).toBeDefined();
    expect(gitConfigProblem(file, generated)).toBeDefined();
    expect(() => updateGitConfig(invalid, generated)).toThrow();
  }
});
it.each(['MODE=fast bash -c', 'timeout 10 bash -lc', 'bash --norc -c', 'bash -e -c', 'echo ok\nbash -c', 'xargs sh -c', 'eval', 'perl -e', 'python -c', 'node -e', 'osascript -e'])('leaves program text after %s', (prefix) => {
  expect(rewriteSettings(JSON.stringify({ command: `${prefix} '/source/hooks/a.sh'` }), ['/source'], '/target space', true).hookPathsRewritten).toBe(0);
});
it('leaves assignments containing source paths', () => {
  expect(rewriteSettings(JSON.stringify({ command: 'HOOK=/source/hooks/a.sh; $HOOK' }), ['/source'], '/target space', true).hookPathsRewritten).toBe(0);
});
it.each(['FOO=1 /source/hooks/a.sh', '/source/hooks/a.sh "${CLAUDE_PROJECT_DIR}"', "/source/hooks/a.sh '*.ts'", '# note\n/source/hooks/a.sh'])('moves a simple command %s', (command) => {
  expect(rewriteSettings(JSON.stringify({ command }), ['/source'], '/target space', true).hookPathsRewritten).toBe(1);
});
it('requires a successful settings preview', () => {
  let readable = false;
  const rig = makeRig({ fs: { ...nodeCopyFs, readFile: (path) => path.endsWith('settings.json') && !readable ? undefined : nodeCopyFs.readFile(path) } });
  rig.engine.preview({ source: rig.source }); readable = true;
  expect(() => rig.engine.apply({ source: rig.source, items: ['settings.json'], mcpServers: [], replace: false })).toThrow('environment names have not been previewed');
});
it('moves folder deny rules with the hooks', () => {
  const rig = makeRig();
  write(join(rig.source, 'settings.json'), JSON.stringify({ permissions: { deny: [`Read(/${rig.source}/hooks/**)`, `Edit(/${rig.source}/hooks/**)`] } }));
  rig.engine.preview({ source: rig.source });
  rig.engine.apply({ source: rig.source, items: ['settings.json', 'hooks'], mcpServers: [], replace: false });
  expect(readFileSync(join(rig.target, 'settings.json'), 'utf8')).not.toContain(rig.source);
});
it('offers copy advice only for hooks the source holds', () => {
  const rig = makeRig();
  write(join(rig.source, 'settings.json'), JSON.stringify({ command: `${rig.source}/hooks/absent.sh` }));
  rig.engine.preview({ source: rig.source });
  const result = rig.engine.apply({ source: rig.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(result.missingHookFiles).toEqual([]);
  expect(result.sourcePathPlaces).toEqual(['settings.json.command']);
});
it('expires a dismissal when the repair succeeds', async () => {
  let problem: string | undefined = 'repair';
  const rig = new SetupRig(); const service = await rig.start({ gitProblem: () => problem });
  rig.inbox.resolve(service.status().steps.find((s) => s.id === 'git')!.itemId!, 'dismissed');
  expect(rig.state.read().dismissedRepairs).toContain('git');
  problem = undefined; service.status();
  expect(rig.state.read().dismissedRepairs ?? []).not.toContain('git');
  problem = 'repair'; expect(service.status().steps.find((s) => s.id === 'git')?.state).toBe('open');
  service.dispose();
});
it.each(['leaf', 'folder', 'isolation'])('does not store an app dismissal for %s', async (kind) => {
  const rig = new SetupRig(); const service = await rig.start({ gitProblem: () => 'repair' });
  const status = service.status();
  if (kind === 'isolation') { rig.settings = { ...rig.settings, tools: { mode: 'inherit' } }; service.status(); }
  else rig.tree.remove(kind === 'folder' ? status.folderId! : status.steps.find((s) => s.id === 'git')!.leafId!);
  expect(rig.state.read().dismissedRepairs ?? []).not.toContain('git');
  service.dispose();
});
it('separates copy advice from manual places', () => {
  const rig = makeRig();
  write(join(rig.source, 'settings.json'), JSON.stringify({ command: `${rig.source}/hooks/pre.sh` }));
  rig.engine.preview({ source: rig.source });
  const result = rig.engine.apply({ source: rig.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(result.missingHookFiles).toEqual(['hooks/pre.sh']);
  expect(result.sourcePathPlaces).toEqual([]);
});

it('preserves a doubled backslash at the end of a Git value', () => {
  const foreign = '[diff]\n tool = a' + '\\'.repeat(2) + '\n';
  expect(updateGitConfig(block + foreign, generated)).toContain(foreign);
});
it('copies invalid settings bytes', () => {
  const rig = makeRig();
  write(join(rig.source, 'settings.json'), '{');
  rig.engine.preview({ source: rig.source });
  rig.engine.apply({ source: rig.source, items: ['settings.json'], mcpServers: [], replace: false });
  expect(readFileSync(join(rig.target, 'settings.json'), 'utf8')).toBe('{');
});
it('ends a block without an end marker at foreign content', () => {
  const tail = '[alias]\n st = status\n[credential]\n helper = session\n';
  expect(updateGitConfig(block.replace('# END AGIDE\n', '') + tail, generated)).toContain(tail);
  const own = '[alias]\n st = status\n[core]\n sshCommand = ssh -F own\n';
  const withSsh = generated + '[core]\n sshCommand = ssh\n';
  expect(updateGitConfig('# BEGIN AGIDE\n' + withSsh + own, withSsh), 'a setting of the user under a name that the app writes too').toContain(own);
});
