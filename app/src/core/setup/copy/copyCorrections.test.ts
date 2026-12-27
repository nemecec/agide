import { existsSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeRig, write } from './copyFixtures';
import { rewriteSettings, previewSettings, sourceSpellings } from './settingsFile';
import { removeTempDirs } from '../../fixtures/tempTrees';
afterEach(removeTempDirs);
const folders = sourceSpellings('/home/test/.claude', '/home/test/.claude', ['/home/test']);
const target = '/profiles/Application Support/client';
const rewrite = (value: unknown) => rewriteSettings(JSON.stringify(value), folders, target, true);
describe('copy path decisions', () => {
  it('recognizes escaped paths and adjacent quotes in shell words', () => {
    const first = rewrite({ command: '"$HOME"/.claude/hooks/check.sh' });
    expect(first.hookPathsRewritten).toBe(1);
    const second = rewriteSettings(first.text, [target], '/profiles/next', true);
    expect(second.hookPathsRewritten).toBe(1);
    expect(JSON.parse(second.text).command).toBe('/profiles/next/hooks/check.sh');
    expect(previewSettings(first.text, [target]).sourcePathReferences).toBe(1);
  });
  it('leaves nested shell and variable commands for manual editing', () => {
    for (const command of ["bash -c '~/.claude/hooks/check.sh'", 'H=~/.claude/hooks; $H/check.sh', 'eval ~/.claude/hooks/check.sh']) {
      const result = rewrite({ command });
      expect(result.hookPathsRewritten).toBe(0);
      expect(result.sourcePathReferencesLeft).toBe(1);
    }
  });
  it('writes program paths and absolute file permission rules', () => {
    const result = rewrite({ command: '~/.claude/hooks/check.sh', args: [], permissions: { deny: ['Edit(~/.claude/hooks/**)', 'Read(//home/test/.claude/hooks/**)'] } });
    expect(JSON.parse(result.text)).toEqual({ command: `${target}/hooks/check.sh`, args: [], permissions: { deny: [`Edit(/${target}/hooks/**)`, `Read(/${target}/hooks/**)`] } });
  });
  it('leaves a hook reference when its script is not copied', () => {
    const rig = makeRig();
    write(join(rig.source, 'settings.json'), JSON.stringify({ command: `${rig.source}/hooks/missing.sh` }));
    const preview = rig.engine.preview({ source: rig.source });
    const result = rig.engine.apply({ source: rig.source, items: preview.items.map((item) => item.id), mcpServers: [], replace: false });
    expect(result.hookPathsRewritten).toBe(0);
    expect(result.sourcePathReferencesLeft).toBe(1);
    expect(readFileSync(join(rig.target, 'settings.json'), 'utf8')).toContain(rig.source);
  });

});

import { SetupRig } from '../setupRig';
import { renderGitConfig, renderSshConfig, writeToolFiles } from '../../profile/toolFiles';
import { defaultSettings } from '../../profile/schemas';
import { profilePaths } from '../../profile/paths';
import { tempDir, derived } from './copyFixtures';
import { previewServer, isSecretLikeName } from './claudeJson';
import { listPlugins } from './plugins';
import { nodeCopyFs } from './fsPort';

describe('setup status and tool files', () => {
  it('escapes percent signs in ssh file names', () => {
    const settings = { ...defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' }), tools: { mode: 'isolated' as const, ssh: { agentSocket: '/run/agent', publicKeyFile: '/keys/100%/id.pub' } } };
    expect(renderSshConfig(settings, profilePaths('/profiles', 'default'))).toContain('/keys/100%%/id.pub');
  });
  it('does not call an absent ssh socket done', async () => {
    const key = join(tempDir('ssh'), 'key.pub'); write(key, 'public key');
    const rig = new SetupRig({ settings: { tools: { mode: 'isolated', ssh: { agentSocket: '/missing/socket', publicKeyFile: key } } } });
    const service = await rig.start();
    expect(service.status().steps.find((step) => step.id === 'ssh')?.state).not.toBe('done');
    service.dispose();
  });
  it('includes the profile git configuration in the Terminal command', async () => {
    const rig = new SetupRig();
    const service = await rig.start();
    expect(service.githubInfo().command).toContain("GIT_CONFIG_GLOBAL='/p/tools/gitconfig'");
    service.dispose();
  });
  it('marks credentials in arguments and secret environment names', () => {
    expect(previewServer('server', { command: 'server', args: [`postgres://user:${derived('argument')}@example.test/db`] }, false).marks).toContain('url-credentials');
    for (const name of ['GITHUB_PAT', 'OTEL_EXPORTER_OTLP_HEADERS', 'SERVICE_DSN']) expect(isSecretLikeName(name)).toBe(true);
  });
  it('keeps an empty copy pending', async () => {
    const copy = makeRig();
    write(join(copy.target, 'CLAUDE.md'), 'existing');
    const rig = new SetupRig();
    const service = await rig.start({ copy: copy.engine });
    service.copyApply({ source: copy.source, items: ['CLAUDE.md'], mcpServers: [], replace: false });
    expect(rig.state.read().copy).toBeUndefined();
    service.dispose();
  });
  it.each(['ref', 'path', 'headers'])('does not drop marketplace option %s', (option) => {
    const rig = makeRig();
    write(join(rig.source, 'plugins/known_marketplaces.json'), JSON.stringify({ custom: { source: { source: 'github', repo: 'team/tools', [option]: 'custom' } } }));
    expect(listPlugins(nodeCopyFs, rig.source, rig.target).marketplaces[0]?.command).toBeUndefined();
  });
  it('preserves session git settings across tool file updates', () => {
    const paths = profilePaths(tempDir('tools'), 'default');
    const settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' });
    writeToolFiles(settings, paths);
    write(paths.tools.gitconfig, readFileSync(paths.tools.gitconfig, 'utf8') + '\n[pull]\n\trebase = true\n');
    writeToolFiles(settings, paths);
    const config = readFileSync(paths.tools.gitconfig, 'utf8');
    expect(config).toContain('rebase = true');
    expect(config.indexOf('# END AGIDE')).toBeLessThan(config.indexOf('[pull]'));
    expect(config.match(/# BEGIN AGIDE/g)).toHaveLength(1);
  });
});

describe('selected source links', () => {
  it('previews environment names after consent to a settings link', () => {
    const rig = makeRig();
    const outside = join(rig.root, 'outside/settings.json');
    write(outside, JSON.stringify({ env: { SERVICE_DSN: derived('setting') } }));
    const linked = join(rig.root, 'linked');
    write(join(linked, 'CLAUDE.md'), 'notes');
    symlinkSync(outside, join(linked, 'settings.json'));
    const first = rig.engine.preview({ source: linked });
    expect(first.settings).toBeUndefined();
    expect(() => rig.engine.apply({ source: linked, items: ['settings.json'], mcpServers: [], outsideLinks: ['settings.json'], replace: false })).toThrow('environment names have not been previewed');
    const next = rig.engine.preview({ source: linked, outsideLinks: ['settings.json'] });
    expect(next.settings?.envNames).toEqual([{ name: 'SERVICE_DSN', secretLike: true }]);
  });
  it('refuses a source link that leads to another folder than at the preview', () => {
    const rig = makeRig();
    const other = join(rig.root, 'other');
    write(join(other, 'CLAUDE.md'), 'another folder');
    const linked = join(rig.root, 'linked');
    symlinkSync(rig.source, linked);
    rig.engine.preview({ source: linked });
    unlinkSync(linked);
    symlinkSync(other, linked);
    expect(() => rig.engine.apply({ source: linked, items: ['CLAUDE.md'], mcpServers: [], replace: false }), 'the folder behind the link is another one').toThrow('the source link changed');
    expect(existsSync(join(rig.target, 'CLAUDE.md')), 'nothing is copied').toBe(false);
  });
  it('writes the settings after the hooks they name, in any order of the ticks', () => {
    const rig = makeRig();
    rig.engine.preview({ source: rig.source });
    const result = rig.engine.apply({ source: rig.source, items: ['settings.json', 'hooks'], mcpServers: [], replace: false });
    expect(result.hookPathsRewritten, 'the hook of the profile is there when the settings are written').toBe(1);
    expect(result.copied.at(-1), 'the settings come last').toBe('settings.json');
  });
});




it('converts a generated git configuration and preserves appended settings', () => {
  const paths = profilePaths(tempDir('legacy-tools'), 'default');
  const settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' });
  write(paths.tools.gitconfig, renderGitConfig(settings, paths) + '\teditor = editor-tool\n\n[pull]\n\trebase = true\n');
  writeToolFiles(settings, paths);
  const text = readFileSync(paths.tools.gitconfig, 'utf8');
  expect(text).toContain('rebase = true');
  expect(text).toContain('useConfigOnly');
  expect(text).toContain('[core]\n\teditor = editor-tool');
  expect(text).toContain('# BEGIN AGIDE');
});

it('withholds the Terminal command when the profile git file is missing', async () => {
  const rig = new SetupRig();
  const service = await rig.start({ toolEnv: () => ({ GIT_CONFIG_GLOBAL: '/missing/profile/gitconfig' }) });
  expect(() => service.githubInfo()).toThrow('git configuration');
  service.dispose();
});

it('marks helper headers, uninspected arguments and source paths without returning values', () => {
  const entry = { command: 'server', headersHelper: '/tools/headers', args: [`--dsn=postgres://user:${derived('embedded argument')}@example.test/db`, '/source/hooks/server'] };
  const preview = previewServer('server', entry, false, ['/source']);
  expect(preview.marks).toEqual(['url-credentials', 'headers', 'arguments', 'source-path']);
  expect(JSON.stringify(preview)).not.toContain(derived('embedded argument'));
});
