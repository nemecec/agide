import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDirs } from '../../fixtures/tempTrees';
import { COPY_MAX_FILES, CopyError, type CopyApplyInput, type CopyPreview } from './types';
import { nodeCopyFs, type CopyFs } from './fsPort';
import { derived, listTree, makeRig, secretValues, tempDir, write, type Rig } from './copyFixtures';
import { walkItem } from './walk';
import { CopyEngine } from './CopyEngine';

afterEach(() => removeTempDirs());

const everything = (source: string): CopyApplyInput => ({ source, items: ['settings.json', 'CLAUDE.md', 'skills', 'commands', 'agents', 'hooks'], mcpServers: [], replace: false });
const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof CopyError ? error.code : `not a CopyError: ${String(error)}`;
  }
};

describe('listSources', () => {
  it('offers the default folder, the folder of the environment when it differs, and other profiles, without the target', () => {
    const r = makeRig({ env: {}, others: () => [] });
    const env = tempDir('env');
    const other = tempDir('other');
    const sources = makeRig({ env: { CLAUDE_CONFIG_DIR: env }, others: () => [{ name: 'Home', claudeDir: other }, { name: 'Gone', claudeDir: join(other, 'missing') }] });
    expect(sources.engine.listSources().sources.map((source) => [source.origin, source.path]), 'folders that exist').toEqual([
      ['home', sources.source],
      ['environment', env],
      ['profile', other],
    ]);
    expect(r.engine.listSources().sources.map((source) => source.path), 'default folder only').toEqual([r.source]);
  });

  it('lists a folder once and never the target', () => {
    let home = '';
    const r = makeRig({ env: {}, others: () => [{ name: 'Self', claudeDir: join(home, '.claude') }] });
    home = r.home;
    expect(r.engine.listSources().sources.map((source) => source.origin), 'the default folder appears once, not again as a profile').toEqual(['home']);
    mkdirSync(r.target, { recursive: true });
    const asEnv = makeRig({ env: { CLAUDE_CONFIG_DIR: r.target } });
    expect(asEnv.engine.listSources().sources.map((source) => source.origin), 'a folder named by the environment is listed').toContain('environment');
    const asOwn = makeRig();
    mkdirSync(asOwn.target, { recursive: true });
    makeRig({ env: { CLAUDE_CONFIG_DIR: asOwn.target } });
    expect(asOwn.engine.listSources().sources.map((source) => source.path), 'the target of this profile is never offered').not.toContain(asOwn.target);
  });

  it('offers nothing when the profile has no folder of its own', () => {
    const r = makeRig();
    const noTarget = new (r.engine.constructor as new (deps: unknown) => typeof r.engine)({
      fs: nodeCopyFs, home: r.home, env: {}, now: () => new Date(), target: () => undefined, others: () => [], hasRunningSession: () => false,
    });
    expect(noTarget.listSources(), 'no sources').toEqual({ sources: [] });
    expect(codeOf(() => noTarget.preview({ source: r.source })), 'no target').toBe('invalid');
  });
});

describe('preview', () => {
  const preview = (r: Rig): CopyPreview => r.engine.preview({ source: r.source });

  it('lists the allow-listed items and nothing else, with counts', () => {
    const p = preview(makeRig());
    expect(p.items.map((item) => [item.id, item.kind]), 'only the names of the allow-list').toEqual([
      ['settings.json', 'file'],
      ['CLAUDE.md', 'file'],
      ['skills', 'directory'],
      ['commands', 'directory'],
      ['agents', 'directory'],
      ['hooks', 'directory'],
    ]);
    expect(p.items.find((item) => item.id === 'skills'), 'files below a directory item').toMatchObject({ files: 2, existsInTarget: false, overLimit: false });
  });

  it('names the environment variables of settings.json, marks secret-like names, and counts the places that name the source', () => {
    const settings = preview(makeRig()).settings;
    expect(settings?.envNames, 'names only, secret-like ones marked').toEqual([
      { name: 'API_TOKEN', secretLike: true },
      { name: 'EDITOR', secretLike: false },
      { name: 'SERVICE_KEY', secretLike: true },
    ]);
    expect(settings?.sourcePathReferences, 'hook command and status line, not the sibling folder').toBe(2);
    expect(settings?.unreadable, 'valid JSON').toBe(false);
  });

  it('shows servers by name, transport and marks, with no value of an entry', () => {
    const p = preview(makeRig());
    expect(p.mcpServers, 'names, transports and marks').toEqual([
      { name: 'leaky', transport: 'sse', marks: ['url-credentials'], existsInTarget: false },
      { name: 'plain', transport: 'stdio', marks: ['arguments'], existsInTarget: false },
      { name: 'remote', transport: 'http', marks: ['headers'], existsInTarget: false },
      { name: 'withEnv', transport: 'stdio', marks: ['env'], existsInTarget: false },
    ]);
  });

  it('carries no value of a setting, variable, header, entry or file anywhere in its output', () => {
    const text = JSON.stringify(preview(makeRig()));
    for (const [name, value] of Object.entries(secretValues)) expect(text.includes(value), `${name} value is not in the preview`).toBe(false);
    for (const word of ['Bearer', 'mcp.example.test', 'server.js', 'never', 'statusline.sh', 'vim']) expect(text.includes(word), `${word} is not in the preview`).toBe(false);
  });

  it('reads nothing outside the allow-list of the source', () => {
    const reads: string[] = [];
    const spy: CopyFs = { ...nodeCopyFs, readFile: (path) => (reads.push(path), nodeCopyFs.readFile(path)), readdir: (path) => (reads.push(path), nodeCopyFs.readdir(path)) };
    const r = makeRig({ fs: spy });
    r.engine.preview({ source: r.source });
    const allowed = ['settings.json', 'CLAUDE.md', 'skills', 'commands', 'agents', 'hooks', 'plugins/known_marketplaces.json', 'plugins/installed_plugins.json'].map((name) => join(r.source, name));
    const claudeJson = join(r.home, '.claude.json');
    const outside = reads.filter((path) => path !== claudeJson && !allowed.some((name) => path === name || path.startsWith(`${name}/`)));
    expect(outside, 'no read of projects, history, credentials, caches or other names').toEqual([]);
    expect(reads.length, 'the preview did read the allowed names').toBeGreaterThan(5);
  });

  it('lists marketplaces and user plugins with commands that set the folder of the target, and leaves out what a command cannot take', () => {
    const r = makeRig();
    const p = preview(r);
    const prefix = `CLAUDE_CONFIG_DIR='${r.target}'`;
    expect(p.marketplaces.map((m) => [m.name, m.command]), 'commands per marketplace').toEqual([
      ['internal', `${prefix} claude plugin marketplace add https://git.example.test/team/market.git`],
      ['local', `${prefix} claude plugin marketplace add '/opt/my market'`],
      ['odd', undefined],
      ['official', `${prefix} claude plugin marketplace add owner/plugins`],
      ['secretive', undefined],
    ]);
    expect(p.marketplaces.find((m) => m.name === 'secretive'), 'a source with credentials is not shown').toEqual({ name: 'secretive', note: expect.stringContaining('credentials') });
    expect(JSON.stringify(p).includes(derived('git password')), 'the password is not in the preview').toBe(false);
    expect(p.plugins, 'user plugins get a command, project plugins a note, odd names are dropped').toEqual([
      { id: 'proj@internal', note: expect.stringContaining('project') },
      { id: 'tool@official', command: `${prefix} claude plugin install tool@official` },
    ]);
  });

  it('builds commands that give the shell the exact folder, also for a path with a space and a quote', () => {
    const r = makeRig();
    const odd = join(r.root, `it's a "folder"`, 'claude');
    const engine = new (r.engine.constructor as new (deps: unknown) => typeof r.engine)({
      fs: nodeCopyFs, home: r.home, env: {}, now: () => new Date(), target: () => odd, others: () => [], hasRunningSession: () => false,
    });
    const command = engine.preview({ source: r.source }).plugins.find((plugin) => plugin.id === 'tool@official')?.command ?? '';
    const swapped = command.replace(' claude plugin install tool@official', ' printenv CLAUDE_CONFIG_DIR');
    expect(execFileSync('/bin/sh', ['-c', swapped], { encoding: 'utf8' }).trim(), 'the shell sees the folder unchanged').toBe(odd);
    const argv = command.replace(/^CLAUDE_CONFIG_DIR='(?:[^']|'\\'')*' /, '');
    expect(argv, 'the rest of the command is the plain program and words').toBe('claude plugin install tool@official');
  });

  it('reports a source without .claude.json as having no servers', () => {
    const r = makeRig();
    const bare = join(r.root, 'bare');
    write(join(bare, 'CLAUDE.md'), 'x');
    const p = r.engine.preview({ source: bare });
    expect([p.mcpServers, p.mcpUnreadable, p.marketplaces, p.plugins], 'nothing else is offered').toEqual([[], false, [], []]);
    expect(p.items.map((item) => item.id), 'only the file that exists').toEqual(['CLAUDE.md']);
  });

  it('reads the server list of the default folder from the file beside it, and of other folders from inside them', () => {
    const r = makeRig();
    const inside = join(r.root, 'other-folder');
    write(join(inside, '.claude.json'), JSON.stringify({ mcpServers: { inner: { command: 'x' } } }));
    expect(r.engine.preview({ source: inside }).mcpServers.map((server) => server.name), 'inside the folder').toEqual(['inner']);
    expect(preview(r).mcpServers.map((server) => server.name), 'beside ~/.claude').toContain('plain');
  });

  it('marks an unreadable .claude.json and a settings.json that is not JSON', () => {
    const r = makeRig();
    writeFileSync(join(r.home, '.claude.json'), '{ not json');
    writeFileSync(join(r.source, 'settings.json'), `{ broken ${r.source}/hooks`);
    const p = preview(r);
    expect(p.mcpUnreadable, 'unreadable server file').toBe(true);
    expect(p.settings, 'unreadable settings still count the places that name the source').toMatchObject({ unreadable: true, envNames: [], sourcePathReferences: 1 });
  });

  it('refuses a relative source, a source that is not a folder, and the target itself', () => {
    const r = makeRig();
    mkdirSync(r.target, { recursive: true });
    expect(codeOf(() => r.engine.preview({ source: 'relative' })), 'relative').toBe('invalid');
    expect(codeOf(() => r.engine.preview({ source: join(r.root, 'missing') })), 'missing').toBe('not_found');
    expect(codeOf(() => r.engine.preview({ source: join(r.source, 'CLAUDE.md') })), 'a file').toBe('not_found');
    expect(codeOf(() => r.engine.preview({ source: r.target })), 'the target').toBe('invalid');
  });
});

describe('apply: what is copied', () => {
  it('copies the allow-listed items and nothing else, with owner-only modes and the exec bit kept', () => {
    const r = makeRig();
    r.engine.preview({ source: r.source });
    const result = r.engine.apply(everything(r.source));
    expect(listTree(r.target), 'only the allow-listed names are in the target').toEqual([
      'CLAUDE.md',
      'agents',
      'agents/b.md',
      'commands',
      'commands/a.md',
      'hooks',
      'hooks/pre.sh',
      'settings.json',
      'skills',
      'skills/review',
      'skills/review/SKILL.md',
      'skills/review/nested',
      'skills/review/nested/deep.md',
    ]);
    expect(result.appliedAt, 'the injected clock').toBe('2026-12-07T12:00:00.000Z');
    expect(result.copied, 'every written file is listed').toContain('skills/review/nested/deep.md');
    expect(result.skipped, 'nothing skipped').toEqual([]);
    expect(statSync(join(r.target, 'hooks', 'pre.sh')).mode & 0o777, 'script keeps the owner exec bit').toBe(0o700);
    expect(statSync(join(r.target, 'CLAUDE.md')).mode & 0o777, 'file mode').toBe(0o600);
    expect(statSync(join(r.target, 'skills')).mode & 0o777, 'directory mode').toBe(0o700);
    expect(readFileSync(join(r.target, 'skills', 'review', 'SKILL.md'), 'utf8'), 'content copied').toBe('skill');
    expect(existsSync(join(r.target, '.claude.json')), 'no .claude.json without servers').toBe(false);
    expect(readFileSync(join(r.source, 'CLAUDE.md'), 'utf8'), 'the source is unchanged').toBe('# Notes\n');
  });

  it('copies only the items that are ticked', () => {
    const r = makeRig();
    r.engine.apply({ source: r.source, items: ['commands'], mcpServers: [], replace: false });
    expect(listTree(r.target), 'one item').toEqual(['commands', 'commands/a.md']);
  });

  it('writes nothing but the allow-listed names even through a read of the whole source', () => {
    const reads: string[] = [];
    const writes: string[] = [];
    const spy: CopyFs = {
      ...nodeCopyFs,
      readFile: (path) => (reads.push(path), nodeCopyFs.readFile(path)),
      writeNew: (path, data, mode) => (writes.push(path), nodeCopyFs.writeNew(path, data, mode)),
      writeReplace: (path, data, mode) => (writes.push(path), nodeCopyFs.writeReplace(path, data, mode)),
    };
    const r = makeRig({ fs: spy });
    r.engine.preview({ source: r.source });
    r.engine.apply({ ...everything(r.source), mcpServers: ['plain'] });
    for (const path of reads) expect(/projects|history|credentials|shell-snapshots|plugins\/cache|\/ide\//.test(path), `${path} is not a name that may be read`).toBe(false);
    for (const path of writes) expect(path.startsWith(`${r.target}/`), `${path} lies inside the target`).toBe(true);
  });

  it('refuses nothing ticked, an unknown name, a relative source and the target itself', () => {
    const r = makeRig();
    expect(codeOf(() => r.engine.apply({ source: r.source, items: [], mcpServers: [], replace: false })), 'nothing ticked').toBe('invalid');
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['projects' as never], mcpServers: [], replace: false })), 'a name outside the allow-list').toBe('invalid');
    expect(codeOf(() => r.engine.apply({ ...everything('rel') })), 'relative source').toBe('invalid');
    mkdirSync(r.target, { recursive: true });
    expect(codeOf(() => r.engine.apply({ ...everything(r.target) })), 'source equals target').toBe('invalid');
    expect(existsSync(join(r.target, 'projects')), 'nothing was written for a refused name').toBe(false);
  });
});

describe('apply: existing files', () => {
  it('overwrites nothing without the replace flag and lists what it skipped', () => {
    const r = makeRig();
    write(join(r.target, 'CLAUDE.md'), 'mine');
    write(join(r.target, 'skills', 'review', 'SKILL.md'), 'my skill');
    r.engine.preview({ source: r.source });
    const result = r.engine.apply(everything(r.source));
    expect(readFileSync(join(r.target, 'CLAUDE.md'), 'utf8'), 'file kept').toBe('mine');
    expect(readFileSync(join(r.target, 'skills', 'review', 'SKILL.md'), 'utf8'), 'file in a directory kept').toBe('my skill');
    expect(result.skipped.filter((entry) => entry.reason === 'exists').map((entry) => entry.path).sort(), 'both are reported as existing').toEqual(['CLAUDE.md', 'skills/review/SKILL.md']);
    expect(result.copied, 'the other files of the directory are still copied').toContain('skills/review/nested/deep.md');
    expect(result.replaced, 'nothing replaced').toEqual([]);
  });

  it('overwrites with the replace flag and lists the replaced files as copied and replaced', () => {
    const r = makeRig();
    write(join(r.target, 'CLAUDE.md'), 'mine');
    r.engine.preview({ source: r.source });
    const result = r.engine.apply({ ...everything(r.source), replace: true });
    expect(readFileSync(join(r.target, 'CLAUDE.md'), 'utf8'), 'file replaced').toBe('# Notes\n');
    expect(result.replaced, 'listed as replaced').toEqual(['CLAUDE.md']);
    expect(result.copied, 'listed as copied').toContain('CLAUDE.md');
    expect(statSync(join(r.target, 'CLAUDE.md')).mode & 0o777, 'mode of a replaced file').toBe(0o600);
  });

  it('does not write through a link of the target or into a place that is a file', () => {
    const r = makeRig();
    const outside = tempDir('outside');
    mkdirSync(r.target, { recursive: true });
    symlinkSync(outside, join(r.target, 'commands'));
    write(join(r.target, 'agents'), 'a file where a directory should be');
    r.engine.preview({ source: r.source });
    const result = r.engine.apply({ ...everything(r.source), replace: true });
    expect(existsSync(join(outside, 'a.md')), 'nothing written through the link').toBe(false);
    expect(result.skipped.map((entry) => [entry.path, entry.reason]).sort(), 'both are reported').toEqual([['agents/b.md', 'exists'], ['commands/a.md', 'target-is-a-link']]);
  });
});

describe('apply: symbolic links that stay inside the item', () => {
  it('follows a link to a file and to a directory of the item without a tick, and skips a dangling link, a device and a loop with their names', () => {
    const r = makeRig();
    symlinkSync('review/SKILL.md', join(r.source, 'skills', 'file-link.md'));
    symlinkSync('review/nested', join(r.source, 'skills', 'dir-link'));
    symlinkSync(join(r.source, 'skills', 'missing'), join(r.source, 'skills', 'dangling'));
    symlinkSync('/dev/null', join(r.source, 'skills', 'device'));
    symlinkSync('..', join(r.source, 'skills', 'review', 'loop'));
    const preview = r.engine.preview({ source: r.source });
    expect(preview.outsideLinks, 'a link inside the item is not an outside link').toEqual([]);
    const result = r.engine.apply({ source: r.source, items: ['skills'], mcpServers: [], replace: false });
    expect(readFileSync(join(r.target, 'skills', 'file-link.md'), 'utf8'), 'content of the linked file').toBe('skill');
    expect(readFileSync(join(r.target, 'skills', 'dir-link', 'deep.md'), 'utf8'), 'content below the linked directory').toBe('deep');
    expect(lstatSync(join(r.target, 'skills', 'file-link.md')).isSymbolicLink(), 'the copy is a regular file').toBe(false);
    expect(result.skipped.map((entry) => [entry.path, entry.reason]).sort(), 'what the rule skips').toEqual([
      ['skills/dangling', 'missing-target'],
      ['skills/device', 'not-a-regular-file'],
      ['skills/review/loop', 'link-loop'],
    ]);
    expect(existsSync(join(r.target, 'skills', 'device')), 'no device in the target').toBe(false);
  });


  it('reports a source file that is a link to a device', () => {
    const r = makeRig();
    rmSync(join(r.source, 'CLAUDE.md'));
    symlinkSync('/dev/null', join(r.source, 'CLAUDE.md'));
    const result = r.engine.apply({ source: r.source, items: ['CLAUDE.md'], mcpServers: [], replace: false });
    expect(result.skipped, 'skipped by name').toEqual([{ path: 'CLAUDE.md', reason: 'not-a-regular-file' }]);
    expect(existsSync(join(r.target, 'CLAUDE.md')), 'nothing written').toBe(false);
  });
});

describe('apply: symbolic links that leave the source', () => {
  /** The user's own layout: `~/.claude/skills/x` is a relative link to `~/.agents/skills/x`. */
  const ownLayout = (r: Rig): void => {
    write(join(r.home, '.agents', 'skills', 'x', 'SKILL.md'), 'shared skill');
    symlinkSync('../../.agents/skills/x', join(r.source, 'skills', 'x'));
  };
  const tick = (r: Rig, ids: string[], items: CopyApplyInput['items'] = ['skills']) => r.engine.apply({ source: r.source, items, mcpServers: [], outsideLinks: ids, replace: false });

  it('lists a relative link out of the source in the preview with its folder shown from ~, and does not copy it unless ticked', () => {
    const r = makeRig();
    ownLayout(r);
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'the link, its item, name and target folder').toEqual([{ id: 'skills/x', item: 'skills', name: 'x', targetDir: '~/.agents/skills/x' }]);
    const result = tick(r, []);
    expect(existsSync(join(r.target, 'skills', 'x')), 'not followed by default').toBe(false);
    expect(result.copied.some((path) => path.startsWith('skills/x')), 'not reported as copied').toBe(false);
    expect(readFileSync(join(r.target, 'skills', 'review', 'SKILL.md'), 'utf8'), 'the rest of the item is copied').toBe('skill');
  });

  it('copies a ticked link as content, a regular directory, and reports its files among the copied', () => {
    const r = makeRig();
    ownLayout(r);
    const result = tick(r, ['skills/x']);
    expect(readFileSync(join(r.target, 'skills', 'x', 'SKILL.md'), 'utf8'), 'content of the linked folder').toBe('shared skill');
    expect(lstatSync(join(r.target, 'skills', 'x')).isSymbolicLink(), 'a directory, not a link').toBe(false);
    expect(result.copied, 'the linked files are in the result').toContain('skills/x/SKILL.md');
  });

  it('copies a ticked link to a file as a regular file and shows the folder that holds the file', () => {
    const r = makeRig();
    write(join(r.home, 'shared', 'rules.md'), 'rules');
    symlinkSync(join(r.home, 'shared', 'rules.md'), join(r.source, 'agents', 'rules.md'));
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'folder of the file').toEqual([{ id: 'agents/rules.md', item: 'agents', name: 'rules.md', targetDir: '~/shared' }]);
    tick(r, ['agents/rules.md'], ['agents']);
    expect(readFileSync(join(r.target, 'agents', 'rules.md'), 'utf8'), 'content').toBe('rules');
    expect(lstatSync(join(r.target, 'agents', 'rules.md')).isSymbolicLink(), 'a regular file').toBe(false);
  });

  it('treats an allow-listed name that is itself a link out of the source like any other link', () => {
    const r = makeRig();
    const real = tempDir('realcommands');
    write(join(real, 'only', 'SKILL.md'), 'x');
    rmSync(join(r.source, 'commands'), { recursive: true });
    symlinkSync(real, join(r.source, 'commands'));
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'the item is the link').toEqual([{ id: 'commands', item: 'commands', name: 'commands', targetDir: real }]);
    tick(r, [], ['commands']);
    expect(existsSync(join(r.target, 'commands')), 'not followed by default').toBe(false);
    tick(r, ['commands'], ['commands']);
    expect(readFileSync(join(r.target, 'commands', 'only', 'SKILL.md'), 'utf8'), 'copied once ticked').toBe('x');
  });

  it('reproduces the review finding: a link to ~/.ssh is listed as refused, is never copied and cannot be ticked', () => {
    const r = makeRig();
    write(join(r.home, '.ssh', 'id_test'), derived('ssh stand-in'));
    symlinkSync(join(r.home, '.ssh'), join(r.source, 'skills', 'keys'));
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'refused as sensitive').toEqual([{ id: 'skills/keys', item: 'skills', name: 'keys', targetDir: '~/.ssh', refused: 'sensitive' }]);
    tick(r, []);
    expect(existsSync(join(r.target, 'skills', 'keys')), 'not copied by default').toBe(false);
    rmSync(r.target, { recursive: true });
    expect(codeOf(() => tick(r, ['skills/keys'])), 'ticking a refused link is an error').toBe('invalid');
    expect(existsSync(r.target), 'nothing at all was copied').toBe(false);
  });

  it.each([['.aws'], ['.gnupg'], [join('.config', 'gh')], [join('Library', 'Keychains')]])('refuses a link into ~/%s', (folder) => {
    const r = makeRig();
    write(join(r.home, folder, 'file'), 'x');
    symlinkSync(join(r.home, folder), join(r.source, 'agents', 'secret'));
    const [link] = r.engine.preview({ source: r.source }).outsideLinks;
    expect(link, 'refused as sensitive').toMatchObject({ id: 'agents/secret', refused: 'sensitive' });
    expect(codeOf(() => tick(r, ['agents/secret'], ['agents'])), 'cannot be ticked').toBe('invalid');
  });

  it('refuses a link to a file inside a sensitive folder and a link into the app root', () => {
    const appRoot = tempDir('approot');
    const r = makeRig({ appRoot });
    write(join(r.home, '.ssh', 'id_test'), 'x');
    write(join(appRoot, 'profiles', 'other', 'claude', 'creds'), 'x');
    symlinkSync(join(r.home, '.ssh', 'id_test'), join(r.source, 'agents', 'key'));
    symlinkSync(join(appRoot, 'profiles', 'other', 'claude'), join(r.source, 'agents', 'other'));
    const refused = r.engine.preview({ source: r.source }).outsideLinks.map((link) => [link.id, link.refused]);
    expect(refused, 'both are refused').toEqual([['agents/key', 'sensitive'], ['agents/other', 'sensitive']]);
    expect(codeOf(() => tick(r, ['agents/other'], ['agents'])), 'the app root cannot be ticked').toBe('invalid');
  });

  it('refuses an id that no link in the ticked items has, and copies nothing', () => {
    const r = makeRig();
    ownLayout(r);
    expect(codeOf(() => tick(r, ['skills/nothing'])), 'unknown id').toBe('invalid');
    expect(existsSync(r.target), 'nothing was written').toBe(false);
  });

  it('ignores the id of a link whose item is not ticked: no error, not copied, while a refused or unknown id still is an error', () => {
    const r = makeRig();
    ownLayout(r);
    write(join(r.home, '.ssh', 'id_test'), 'x');
    symlinkSync(join(r.home, '.ssh'), join(r.source, 'commands', 'keys'));
    const result = tick(r, ['skills/x'], ['agents']);
    expect(result.copied, 'the ticked item is copied and the link of the other item is not').toEqual(['agents/b.md']);
    expect(existsSync(join(r.target, 'skills')), 'nothing of the unticked item').toBe(false);
    expect(codeOf(() => tick(r, ['skills/x', 'commands/keys'], ['agents'])), 'a refused link of an unticked item stays an error').toBe('invalid');
    expect(codeOf(() => tick(r, ['skills/x', 'skills/none'], ['agents'])), 'an unknown id stays an error').toBe('invalid');
  });

  it('applies the file and byte limits to the content of a ticked link', () => {
    const r = makeRig();
    const outside = join(r.home, '.agents', 'big');
    mkdirSync(outside, { recursive: true });
    const big = join(outside, 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, 50 * 1024 * 1024 + 1);
    symlinkSync(outside, join(r.source, 'skills', 'big'));
    expect(codeOf(() => tick(r, [])), 'unticked it counts nothing').toBeUndefined();
    rmSync(r.target, { recursive: true });
    expect(codeOf(() => tick(r, ['skills/big'])), 'ticked it counts against the byte limit').toBe('limit');
  }, 30_000);

  it('does not follow a link inside a ticked folder that leaves the source again', () => {
    const r = makeRig();
    ownLayout(r);
    write(join(r.home, 'elsewhere', 'f.md'), 'elsewhere');
    symlinkSync(join(r.home, 'elsewhere'), join(r.home, '.agents', 'skills', 'x', 'more'));
    const result = tick(r, ['skills/x']);
    expect(existsSync(join(r.target, 'skills', 'x', 'SKILL.md')), 'the ticked folder is copied').toBe(true);
    expect(existsSync(join(r.target, 'skills', 'x', 'more')), 'the link inside it is not followed').toBe(false);
    expect(result.copied.some((path) => path.includes('more')), 'not reported as copied').toBe(false);
    expect(result.skipped, 'the link that is not followed is reported').toContainEqual({ path: 'skills/x/more', reason: 'outside-link' });
  });

  it('reproduces the review finding: a link in a ticked outside folder that leaves it again is reported as skipped', () => {
    const r = makeRig();
    write(join(r.home, '.agents', 'skills', 'x', 'SKILL.md'), 'x');
    write(join(r.home, 'elsewhere', 'y', 'SKILL.md'), 'y');
    symlinkSync(join(r.home, 'elsewhere', 'y'), join(r.home, '.agents', 'skills', 'y'));
    symlinkSync('../../.agents/skills', join(r.source, 'skills', 'shared'));
    expect(r.engine.preview({ source: r.source }).outsideLinks.map((link) => link.id), 'only the link of the item is listed').toEqual(['skills/shared']);
    const result = tick(r, ['skills/shared']);
    expect(result.copied.filter((path) => path.startsWith('skills/shared')), 'the folder of the ticked link').toEqual(['skills/shared/x/SKILL.md']);
    expect(result.skipped, 'the link out of it, with its reason').toEqual([{ path: 'skills/shared/y', reason: 'outside-link' }]);
  });

  it('follows a link inside a ticked outside folder that stays inside that folder', () => {
    const r = makeRig();
    write(join(r.home, '.agents', 'skills', 'x', 'SKILL.md'), 'x');
    symlinkSync('x', join(r.home, '.agents', 'skills', 'alias'));
    symlinkSync('../../.agents/skills', join(r.source, 'skills', 'shared'));
    const result = tick(r, ['skills/shared']);
    expect(result.copied.filter((path) => path.startsWith('skills/shared')).sort(), 'both names of the folder').toEqual(['skills/shared/alias/SKILL.md', 'skills/shared/x/SKILL.md']);
  });
});

describe('apply: a link that points elsewhere inside the source', () => {
  const tick = (r: Rig, ids: string[], items: CopyApplyInput['items'] = ['skills']) => r.engine.apply({ source: r.source, items, mcpServers: [], outsideLinks: ids, replace: false });

  /** The shapes of the review: a link to the source itself and a link to its login, beside names that are never copied. */
  const backIntoSource = (r: Rig): void => {
    symlinkSync('..', join(r.source, 'skills', 'all'));
    symlinkSync('../.credentials.json', join(r.source, 'skills', 'c.json'));
    write(join(r.source, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: secretValues.account } }));
  };

  it('reproduces the review finding: links back to the source and to its login are listed as refused and copy nothing outside the allow-list', () => {
    const r = makeRig();
    backIntoSource(r);
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'both are outside links that cannot be ticked').toEqual([
      { id: 'skills/all', item: 'skills', name: 'all', targetDir: '~/.claude', refused: 'sensitive' },
      { id: 'skills/c.json', item: 'skills', name: 'c.json', targetDir: '~/.claude', refused: 'sensitive' },
    ]);
    const result = tick(r, []);
    expect(listTree(r.target), 'only the skills of the source').toEqual(['skills', 'skills/review', 'skills/review/SKILL.md', 'skills/review/nested', 'skills/review/nested/deep.md']);
    expect(result.skipped, 'both links are reported').toEqual([
      { path: 'skills/all', reason: 'sensitive' },
      { path: 'skills/c.json', reason: 'sensitive' },
    ]);
    rmSync(r.target, { recursive: true });
    expect(codeOf(() => tick(r, ['skills/all'])), 'the link to the source cannot be ticked').toBe('invalid');
    expect(codeOf(() => tick(r, ['skills/c.json'])), 'the link to the login cannot be ticked').toBe('invalid');
    expect(existsSync(r.target), 'nothing was written').toBe(false);
  });

  it('lists a link to another folder of the source, copies it only when ticked, and as content', () => {
    const r = makeRig();
    symlinkSync('../agents', join(r.source, 'skills', 'sibling'));
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'listed with the folder it leads to').toEqual([{ id: 'skills/sibling', item: 'skills', name: 'sibling', targetDir: '~/.claude/agents' }]);
    const unticked = tick(r, []);
    expect(existsSync(join(r.target, 'skills', 'sibling')), 'not followed without a tick').toBe(false);
    expect(unticked.skipped, 'reported as a link that was not followed').toEqual([{ path: 'skills/sibling', reason: 'outside-link' }]);
    tick(r, ['skills/sibling']);
    expect(readFileSync(join(r.target, 'skills', 'sibling', 'b.md'), 'utf8'), 'copied once ticked').toBe('agent');
  });

  it('treats an item that is a link to a sibling of the item as an outside link', () => {
    const r = makeRig();
    rmSync(join(r.source, 'commands'), { recursive: true });
    symlinkSync('agents', join(r.source, 'commands'));
    rmSync(join(r.source, 'CLAUDE.md'));
    write(join(r.source, 'notes', 'x', 'CLAUDE.md'), 'project notes');
    symlinkSync('notes/x/CLAUDE.md', join(r.source, 'CLAUDE.md'));
    const preview = r.engine.preview({ source: r.source });
    expect(preview.outsideLinks, 'both items are listed by their own name').toEqual([
      { id: 'CLAUDE.md', item: 'CLAUDE.md', name: 'CLAUDE.md', targetDir: '~/.claude/notes/x' },
      { id: 'commands', item: 'commands', name: 'commands', targetDir: '~/.claude/agents' },
    ]);
    tick(r, [], ['commands', 'CLAUDE.md']);
    expect(listTree(r.target), 'nothing without a tick').toEqual([]);
    tick(r, ['commands', 'CLAUDE.md'], ['commands', 'CLAUDE.md']);
    expect(readFileSync(join(r.target, 'commands', 'b.md'), 'utf8'), 'the folder the item link leads to').toBe('agent');
    expect(readFileSync(join(r.target, 'CLAUDE.md'), 'utf8'), 'the file the item link leads to').toBe('project notes');
  });

  it('reproduces the review finding: with the home folder as the source, a link to ~/.ssh is refused', () => {
    const r = makeRig();
    write(join(r.home, '.ssh', 'id_test'), derived('ssh stand-in'));
    write(join(r.home, 'skills', 'own', 'SKILL.md'), 'own');
    symlinkSync('../.ssh', join(r.home, 'skills', 'k'));
    expect(r.engine.preview({ source: r.home }).outsideLinks, 'refused').toEqual([{ id: 'skills/k', item: 'skills', name: 'k', targetDir: '~/.ssh', refused: 'sensitive' }]);
    const result = r.engine.apply({ source: r.home, items: ['skills'], mcpServers: [], replace: false });
    expect(result.copied, 'only the own skill').toEqual(['skills/own/SKILL.md']);
    expect(existsSync(join(r.target, 'skills', 'k')), 'no key in the target').toBe(false);
  });
});

describe('apply: a link to a folder that holds a sensitive folder', () => {
  const tick = (r: Rig, ids: string[]) => r.engine.apply({ source: r.source, items: ['skills'], mcpServers: [], outsideLinks: ids, replace: false });

  it('reproduces the review finding: a link to ~/.config is refused and its gh login is never copied', () => {
    const r = makeRig();
    write(join(r.home, '.config', 'gh', 'hosts.yml'), derived('gh stand-in'));
    symlinkSync(join(r.home, '.config'), join(r.source, 'skills', 'cfg'));
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'refused').toEqual([{ id: 'skills/cfg', item: 'skills', name: 'cfg', targetDir: '~/.config', refused: 'sensitive' }]);
    expect(codeOf(() => tick(r, ['skills/cfg'])), 'a tick is an error').toBe('invalid');
    expect(existsSync(r.target), 'nothing was copied').toBe(false);
  });

  it.each([
    ['the home folder', (r: Rig) => r.home],
    ['~/Library', (r: Rig) => join(r.home, 'Library')],
    ['the parent of the app root', (_r: Rig, appRoot: string) => dirname(appRoot)],
  ])('refuses a link to %s', (_name, folder) => {
    const parent = tempDir('approot-parent');
    const appRoot = join(parent, 'agide');
    mkdirSync(appRoot);
    const r = makeRig({ appRoot });
    mkdirSync(join(r.home, 'Library', 'Keychains'), { recursive: true });
    symlinkSync(folder(r, appRoot), join(r.source, 'skills', 'up'));
    expect(r.engine.preview({ source: r.source }).outsideLinks.find((link) => link.id === 'skills/up'), 'refused').toMatchObject({ refused: 'sensitive' });
    expect(codeOf(() => tick(r, ['skills/up'])), 'a tick is an error').toBe('invalid');
    expect(existsSync(r.target), 'nothing was copied').toBe(false);
  });

  it('refuses a link into a sensitive folder of the account home when the environment names another home', () => {
    const r = makeRig();
    const account = tempDir('account');
    write(join(account, '.ssh', 'id_test'), derived('ssh stand-in'));
    symlinkSync(join(account, '.ssh'), join(r.source, 'skills', 'k'));
    const engine = new CopyEngine({ fs: nodeCopyFs, home: r.home, sensitiveHomes: [r.home, account], env: {}, now: () => new Date(), target: () => r.target, others: () => [], hasRunningSession: () => false });
    expect(engine.preview({ source: r.source }).outsideLinks, 'refused through the account home').toMatchObject([{ id: 'skills/k', refused: 'sensitive' }]);
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'with only the home of the environment it is not known').toMatchObject([{ id: 'skills/k' }]);
  });
});

describe('the login of a Claude folder that is not the source', () => {
  const tick = (r: Rig, source: string, ids: string[]) => r.engine.apply({ source, items: ['skills'], mcpServers: [], outsideLinks: ids, replace: false });

  it('reproduces the review finding: links from another Claude folder to the login, the account file and the folder of ~/.claude are refused', () => {
    const r = makeRig();
    const work = join(r.home, '.claude-work');
    write(join(work, 'skills', 'a', 'SKILL.md'), 'own');
    symlinkSync(join(r.source, '.credentials.json'), join(work, 'skills', 'c.json'));
    symlinkSync(join(r.home, '.claude.json'), join(work, 'skills', 'acct.json'));
    symlinkSync(r.source, join(work, 'skills', 'def'));
    expect(r.engine.preview({ source: work }).outsideLinks, 'all three refused').toEqual([
      { id: 'skills/acct.json', item: 'skills', name: 'acct.json', targetDir: '~', refused: 'sensitive' },
      { id: 'skills/c.json', item: 'skills', name: 'c.json', targetDir: '~/.claude', refused: 'sensitive' },
      { id: 'skills/def', item: 'skills', name: 'def', targetDir: '~/.claude', refused: 'sensitive' },
    ]);
    for (const id of ['skills/c.json', 'skills/acct.json', 'skills/def']) expect(codeOf(() => tick(r, work, [id])), `${id} cannot be ticked`).toBe('invalid');
    expect(existsSync(r.target), 'nothing was written').toBe(false);
    expect(tick(r, work, []).copied, 'only the own skill').toEqual(['skills/a/SKILL.md']);
  });

  it('reproduces the review finding: with the home folder as the source, a link to ~/.claude/.credentials.json is refused', () => {
    const r = makeRig();
    write(join(r.home, 'skills', 'a.md'), 'own');
    symlinkSync(join(r.source, '.credentials.json'), join(r.home, 'skills', 'c.json'));
    expect(r.engine.preview({ source: r.home }).outsideLinks, 'refused').toEqual([{ id: 'skills/c.json', item: 'skills', name: 'c.json', targetDir: '~/.claude', refused: 'sensitive' }]);
    expect(codeOf(() => tick(r, r.home, ['skills/c.json'])), 'a tick is an error').toBe('invalid');
    expect(existsSync(r.target), 'nothing was written').toBe(false);
  });

  it('refuses links to the login and account file of the folder CLAUDE_CONFIG_DIR names and of the other profiles', () => {
    const outer = tempDir('folders');
    const configured = join(outer, 'configured');
    const other = join(outer, 'other');
    write(join(configured, '.credentials.json'), derived('configured login'));
    write(join(other, '.claude.json'), JSON.stringify({ oauthAccount: {} }));
    const r = makeRig({ env: { CLAUDE_CONFIG_DIR: configured }, others: () => [{ name: 'o', claudeDir: other }] });
    symlinkSync(join(configured, '.credentials.json'), join(r.source, 'skills', 'cfg.json'));
    symlinkSync(join(other, '.claude.json'), join(r.source, 'skills', 'other.json'));
    expect(r.engine.preview({ source: r.source }).outsideLinks.map((link) => [link.id, link.refused]), 'both refused').toEqual([
      ['skills/cfg.json', 'sensitive'],
      ['skills/other.json', 'sensitive'],
    ]);
  });

  it('lists the own layout and a link to ~/.claude/skills from another Claude folder as tickable, and copies them', () => {
    const r = makeRig();
    const work = join(r.home, '.claude-work');
    write(join(r.home, '.agents', 'skills', 'x', 'SKILL.md'), 'shared skill');
    write(join(work, 'skills', 'a.md'), 'own');
    symlinkSync('../../.agents/skills/x', join(work, 'skills', 'x'));
    symlinkSync(join(r.source, 'skills'), join(work, 'skills', 'cli'));
    expect(r.engine.preview({ source: work }).outsideLinks, 'neither is refused').toEqual([
      { id: 'skills/cli', item: 'skills', name: 'cli', targetDir: '~/.claude/skills' },
      { id: 'skills/x', item: 'skills', name: 'x', targetDir: '~/.agents/skills/x' },
    ]);
    expect([...tick(r, work, ['skills/cli', 'skills/x']).copied].sort(), 'both copied as content').toEqual(['skills/a.md', 'skills/cli/review/SKILL.md', 'skills/cli/review/nested/deep.md', 'skills/x/SKILL.md']);
  });
});

describe('a file named like a login', () => {
  it('is never copied from inside an item', () => {
    const r = makeRig();
    write(join(r.source, 'skills', 'review', '.credentials.json'), derived('login in item'));
    write(join(r.source, 'agents', 'deep', '.claude.json'), derived('account in item'));
    const result = r.engine.apply({ source: r.source, items: ['skills', 'agents'], mcpServers: [], replace: false });
    expect(result.skipped, 'both skipped as sensitive').toEqual([
      { path: 'skills/review/.credentials.json', reason: 'sensitive' },
      { path: 'agents/deep/.claude.json', reason: 'sensitive' },
    ]);
    expect(listTree(r.target).filter((path) => path.endsWith('.json')), 'neither is in the target').toEqual([]);
  });

  it('is never copied through a ticked outside link, while the other files of the link are', () => {
    const r = makeRig();
    const outside = join(r.home, 'shared');
    write(join(outside, 'a.md'), 'shared');
    write(join(outside, '.claude.json'), derived('account outside'));
    write(join(outside, 'x', '.credentials.json'), derived('login outside'));
    symlinkSync(outside, join(r.source, 'skills', 'shared'));
    const result = r.engine.apply({ source: r.source, items: ['skills'], mcpServers: [], outsideLinks: ['skills/shared'], replace: false });
    expect(result.copied, 'the other file').toContain('skills/shared/a.md');
    expect(result.skipped, 'both logins skipped').toEqual([
      { path: 'skills/shared/.claude.json', reason: 'sensitive' },
      { path: 'skills/shared/x/.credentials.json', reason: 'sensitive' },
    ]);
  });

  it('is never copied when a link of another name leads to it', () => {
    const r = makeRig();
    const outside = join(r.home, 'elsewhere');
    write(join(outside, '.credentials.json'), derived('login elsewhere'));
    symlinkSync(join(outside, '.credentials.json'), join(r.source, 'skills', 'plain.json'));
    const walked = walkItem(nodeCopyFs, r.source, 'skills', { ticked: new Set(['skills/plain.json']), refusesTarget: () => false, isSensitive: () => false });
    expect(walked.files.map((file) => file.rel), 'not walked').not.toContain('skills/plain.json');
    expect(walked.skipped, 'skipped as sensitive').toEqual([{ path: 'skills/plain.json', reason: 'sensitive' }]);
  });

  it('is never written into the profile when a link of that name leads to another file', () => {
    const r = makeRig();
    symlinkSync('review/SKILL.md', join(r.source, 'skills', '.claude.json'));
    const walked = walkItem(nodeCopyFs, r.source, 'skills', { ticked: new Set(), refusesTarget: () => false, isSensitive: () => false });
    expect(walked.skipped, 'skipped as sensitive').toEqual([{ path: 'skills/.claude.json', reason: 'sensitive' }]);
  });
});

describe('a file named like a login with other letter case', () => {
  const spellings = ['.Credentials.json', '.CREDENTIALS.JSON', '.Claude.json'];

  /**
   * Every spelling as a regular file, as the target of a link of another name and inside a ticked outside folder. Each lies in
   * a folder of its own, so a volume that folds case does not make two of them one file.
   */
  const layout = (r: Rig) => {
    const paths = { regular: [] as string[], linked: [] as string[], outside: [] as string[] };
    const ticked = ['skills/shared'];
    spellings.forEach((name, index) => {
      write(join(r.source, 'skills', `own${index}`, name), derived(`own ${name}`));
      paths.regular.push(`skills/own${index}/${name}`);
      write(join(r.home, 'elsewhere', String(index), name), derived(`linked ${name}`));
      symlinkSync(join(r.home, 'elsewhere', String(index), name), join(r.source, 'skills', `plain${index}.json`));
      ticked.push(`skills/plain${index}.json`);
      paths.linked.push(`skills/plain${index}.json`);
      write(join(r.home, 'shared', `x${index}`, name), derived(`outside ${name}`));
      paths.outside.push(`skills/shared/x${index}/${name}`);
    });
    write(join(r.home, 'shared', 'a.md'), 'shared');
    symlinkSync(join(r.home, 'shared'), join(r.source, 'skills', 'shared'));
    return { paths, ticked };
  };
  const engine = (r: Rig, foldCase: boolean) =>
    new CopyEngine({ fs: nodeCopyFs, home: r.home, foldCase, env: {}, now: () => new Date(), target: () => r.target, others: () => [], hasRunningSession: () => false });

  it('reproduces the review finding: with the case folded, each spelling is skipped as a file, behind a link of another name and inside a ticked link', () => {
    const r = makeRig();
    const { paths, ticked } = layout(r);
    const result = engine(r, true).apply({ source: r.source, items: ['skills'], mcpServers: [], outsideLinks: ticked, replace: false });
    const all = [...paths.regular, ...paths.linked, ...paths.outside];
    expect(result.skipped.filter((entry) => entry.reason === 'sensitive').map((entry) => entry.path).sort(), 'all nine skipped as sensitive').toEqual([...all].sort());
    expect(result.copied.filter((path) => all.includes(path)), 'none of them copied').toEqual([]);
    expect(result.copied, 'the other file of the ticked link is').toContain('skills/shared/a.md');
    expect(listTree(r.target).filter((path) => /\.(credentials|claude)\.json$/i.test(path)), 'none is in the target').toEqual([]);
  });

  it('copies them when the case is not folded, since a volume that keeps case holds other files under those names', () => {
    const r = makeRig();
    const { paths, ticked } = layout(r);
    const result = engine(r, false).apply({ source: r.source, items: ['skills'], mcpServers: [], outsideLinks: ticked, replace: false });
    const all = [...paths.regular, ...paths.linked, ...paths.outside];
    expect(result.copied.filter((path) => all.includes(path)).sort(), 'all nine copied').toEqual([...all].sort());
    expect(result.skipped.filter((entry) => entry.reason === 'sensitive'), 'nothing skipped as sensitive').toEqual([]);
  });

  it('skips the exact names whatever the flag says', () => {
    for (const foldCase of [true, false]) {
      const r = makeRig();
      write(join(r.source, 'skills', 'review', '.credentials.json'), derived('exact login'));
      write(join(r.source, 'skills', 'review', '.claude.json'), derived('exact account'));
      const result = engine(r, foldCase).apply({ source: r.source, items: ['skills'], mcpServers: [], replace: false });
      expect(result.skipped.map((entry) => entry.path).sort(), `both skipped with foldCase ${String(foldCase)}`).toEqual(['skills/review/.claude.json', 'skills/review/.credentials.json']);
    }
  });
});

describe('a link to a name of the source that is never copied', () => {
  it('reproduces the review finding: links to history.jsonl and projects are refused', () => {
    const r = makeRig();
    symlinkSync('../history.jsonl', join(r.source, 'skills', 'h'));
    symlinkSync('../projects', join(r.source, 'skills', 'p'));
    symlinkSync('../sessions', join(r.source, 'skills', 's'));
    symlinkSync('../shell-snapshots/snap', join(r.source, 'skills', 'snap'));
    mkdirSync(join(r.source, 'sessions'));
    expect(r.engine.preview({ source: r.source }).outsideLinks.map((link) => [link.id, link.refused]), 'all refused').toEqual([
      ['skills/h', 'sensitive'],
      ['skills/p', 'sensitive'],
      ['skills/s', 'sensitive'],
      ['skills/snap', 'sensitive'],
    ]);
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['skills'], mcpServers: [], outsideLinks: ['skills/p'], replace: false })), 'a tick is an error').toBe('invalid');
    expect(existsSync(r.target), 'nothing was written').toBe(false);
  });

  it('keeps a link to plugins and ide tickable', () => {
    const r = makeRig();
    symlinkSync('../plugins', join(r.source, 'skills', 'pl'));
    symlinkSync('../ide', join(r.source, 'skills', 'ide'));
    expect(r.engine.preview({ source: r.source }).outsideLinks.map((link) => [link.id, link.refused]), 'neither refused').toEqual([
      ['skills/ide', undefined],
      ['skills/pl', undefined],
    ]);
  });
});

describe('the case of letters in a sensitive path', () => {
  /** True when the volume of the temporary folder treats names that differ only in case as the same name. */
  const foldsCase = (): boolean => {
    const probe = tempDir('case');
    write(join(probe, 'Probe'), 'x');
    const folds = existsSync(join(probe, 'probe'));
    rmSync(probe, { recursive: true });
    return folds;
  };

  it('reproduces the review finding: a link to ~/.SSH is refused on a volume that folds case', (context) => {
    if (!foldsCase()) context.skip();
    const r = makeRig();
    write(join(r.home, '.ssh', 'id_test'), derived('ssh stand-in'));
    symlinkSync(join(r.home, '.SSH'), join(r.source, 'skills', 'k'));
    expect(r.engine.preview({ source: r.source }).outsideLinks, 'refused, shown with the case on disk').toEqual([{ id: 'skills/k', item: 'skills', name: 'k', targetDir: '~/.ssh', refused: 'sensitive' }]);
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['skills'], mcpServers: [], outsideLinks: ['skills/k'], replace: false })), 'a tick is an error').toBe('invalid');
  });

  it('refuses a case variant of ~/.ssh also when only the comparison folds case', () => {
    const r = makeRig();
    write(join(r.home, '.SSH', 'id_test'), 'x');
    // The sensitive path as written is not resolved, so only the comparison can match it to the link target.
    const keepsCase: CopyFs = { ...nodeCopyFs, realpath: (path) => (path === join(r.home, '.ssh') ? undefined : nodeCopyFs.realpath(path)) };
    symlinkSync(join(r.home, '.SSH'), join(r.source, 'skills', 'k'));
    const engine = (foldCase: boolean) => new CopyEngine({ fs: keepsCase, home: r.home, foldCase, env: {}, now: () => new Date(), target: () => r.target, others: () => [], hasRunningSession: () => false });
    expect(engine(true).preview({ source: r.source }).outsideLinks, 'folded: refused').toMatchObject([{ id: 'skills/k', refused: 'sensitive' }]);
    expect(engine(false).preview({ source: r.source }).outsideLinks[0]?.refused, 'not folded: another folder').toBeUndefined();
  });
});

describe('walkItem guard', () => {
  it('skips a directory and a file inside a sensitive path with the reason, also inside the item', () => {
    const r = makeRig();
    const guarded = (real: string) => real.startsWith(join(r.source, 'skills', 'review', 'nested')) || real === join(r.source, 'skills', 'review', 'SKILL.md');
    const walked = walkItem(nodeCopyFs, r.source, 'skills', { ticked: new Set(), refusesTarget: () => false, isSensitive: guarded });
    expect(walked.files, 'nothing of the sensitive paths is walked').toEqual([]);
    expect(walked.skipped, 'both are named').toEqual([
      { path: 'skills/review/SKILL.md', reason: 'sensitive' },
      { path: 'skills/review/nested', reason: 'sensitive' },
    ]);
  });

  it('skips a sensitive path reached through a link inside the item', () => {
    const r = makeRig();
    symlinkSync('review', join(r.source, 'skills', 'alias'));
    const guarded = (real: string) => real === join(r.source, 'skills', 'review');
    const walked = walkItem(nodeCopyFs, r.source, 'skills', { ticked: new Set(), refusesTarget: () => false, isSensitive: guarded });
    expect(walked.skipped, 'the link and the folder are both skipped').toEqual([
      { path: 'skills/alias', reason: 'sensitive' },
      { path: 'skills/review', reason: 'sensitive' },
    ]);
  });
});

describe('walkItem and a ticked link that is refused', () => {
  it('does not follow it even when its id is ticked', () => {
    const r = makeRig();
    write(join(r.home, '.ssh', 'id_test'), 'x');
    symlinkSync(join(r.home, '.ssh'), join(r.source, 'agents', 'keys'));
    const ticked = new Set(['agents/keys']);
    const inSsh = (real: string) => real.startsWith(join(r.home, '.ssh'));
    const walked = walkItem(nodeCopyFs, r.source, 'agents', { ticked, refusesTarget: inSsh, isSensitive: inSsh });
    expect(walked.files.map((file) => file.rel), 'only the ordinary file is walked').toEqual(['agents/b.md']);
    expect(walked.outsideLinks.map((link) => [link.id, link.refused]), 'the link is reported as refused').toEqual([['agents/keys', true]]);
  });

  it('does not follow a ticked link to a folder that holds a sensitive folder, so its other files stay out too', () => {
    const r = makeRig();
    write(join(r.home, '.config', 'gh', 'hosts-test'), 'x');
    write(join(r.home, '.config', 'other.txt'), 'x');
    symlinkSync(join(r.home, '.config'), join(r.source, 'agents', 'cfg'));
    const gh = join(r.home, '.config', 'gh');
    const holdsGh = (real: string) => real === gh || real.startsWith(`${gh}/`) || gh.startsWith(`${real}/`);
    const inGh = (real: string) => real === gh || real.startsWith(`${gh}/`);
    const walked = walkItem(nodeCopyFs, r.source, 'agents', { ticked: new Set(['agents/cfg']), refusesTarget: holdsGh, isSensitive: inGh });
    expect(walked.files.map((file) => file.rel), 'nothing below the refused link is walked').toEqual(['agents/b.md']);
    expect(walked.skipped, 'the unfollowed link is named').toContainEqual({ path: 'agents/cfg', reason: 'sensitive' });
  });
});

describe('the source path', () => {
  it('is resolved before anything is read: a link to the folder and a path with .. give the same real source', () => {
    const r = makeRig();
    const viaLink = join(r.root, 'link-to-claude');
    symlinkSync(r.source, viaLink);
    mkdirSync(join(r.home, 'x'));
    for (const typed of [viaLink, `${r.home}/x/../.claude`, `${r.source}/`]) {
      expect(r.engine.preview({ source: typed }).source, `${typed} resolves to the real folder`).toBe(r.source);
    }
    r.engine.preview({ source: viaLink });
    expect(r.engine.apply({ source: viaLink, items: ['CLAUDE.md'], mcpServers: [], replace: false }).source, 'apply resolves too').toBe(r.source);
  });

  it('refuses the target reached through a link or a .. segment', () => {
    const r = makeRig();
    mkdirSync(r.target, { recursive: true });
    const viaLink = join(r.root, 'link-to-target');
    symlinkSync(r.target, viaLink);
    expect(codeOf(() => r.engine.preview({ source: viaLink })), 'through a link').toBe('invalid');
    expect(codeOf(() => r.engine.preview({ source: `${r.target}/../claude` })), 'through ..').toBe('invalid');
  });

  it('rewrites the hooks paths of a source that was typed with .. or as a link, in the real and in the typed spelling', () => {
    const r = makeRig();
    mkdirSync(join(r.home, 'x'));
    const viaLink = join(r.root, 'link-to-claude');
    symlinkSync(r.source, viaLink);
    for (const name of ['a.sh', 'b.sh']) write(join(r.source, 'hooks', name), 'hook');
    const command = (text: string) => ({ type: 'command', command: text });
    writeFileSync(join(r.source, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [command(`${r.source}/hooks/a.sh`), command(`${viaLink}/hooks/b.sh`)] }] } }));
    for (const typed of [`${r.home}/x/../.claude`, viaLink]) {
      r.engine.preview({ source: typed });
      const result = r.engine.apply({ ...everything(typed), replace: true });
      const commands = (JSON.parse(readFileSync(join(r.target, 'settings.json'), 'utf8')) as { hooks: { Stop: { hooks: { command: string }[] }[] } }).hooks.Stop[0]!.hooks.map((entry) => entry.command);
      const spelledAsTyped = typed === viaLink;
      expect(commands, `typed ${typed}`).toEqual([`${r.target}/hooks/a.sh`, spelledAsTyped ? `${r.target}/hooks/b.sh` : `${viaLink}/hooks/b.sh`]);
      expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], `counts for ${typed}`).toEqual(spelledAsTyped ? [2, 0] : [1, 0]);
    }
  });

  it('reads the server list beside the home folder when the default folder is reached through a link', () => {
    const r = makeRig();
    const viaLink = join(r.root, 'link-to-claude');
    symlinkSync(r.source, viaLink);
    expect(r.engine.preview({ source: viaLink }).mcpServers.map((server) => server.name), 'the file ~/.claude.json is read').toEqual(['leaky', 'plain', 'remote', 'withEnv']);
  });
});

describe('apply: limits', () => {
  it('stops with an error above the byte limit and writes nothing', () => {
    const r = makeRig();
    const big = join(r.source, 'skills', 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, 50 * 1024 * 1024 + 1);
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['skills', 'commands'], mcpServers: [], replace: false })), 'limit error').toBe('limit');
    expect(existsSync(r.target), 'no file was written').toBe(false);
    expect(r.engine.preview({ source: r.source }).items.find((item) => item.id === 'skills')?.overLimit, 'the preview flags the item').toBe(true);
  }, 30_000);

  it('stops with an error above the file limit', () => {
    const r = makeRig();
    const many = join(r.source, 'agents');
    for (let index = 0; index <= COPY_MAX_FILES; index++) writeFileSync(join(many, `f${index}.md`), '');
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['agents'], mcpServers: [], replace: false })), 'limit error').toBe('limit');
    expect(existsSync(r.target), 'nothing written').toBe(false);
  }, 30_000);

  it('counts the ticked items together', () => {
    const r = makeRig();
    for (const name of ['agents', 'commands']) for (let index = 0; index < COPY_MAX_FILES / 2 + 1; index++) writeFileSync(join(r.source, name, `f${index}.md`), '');
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['agents'], mcpServers: [], replace: false })), 'one item is within the limit').toBeUndefined();
    expect(codeOf(() => r.engine.apply({ source: r.source, items: ['agents', 'commands'], mcpServers: [], replace: true })), 'both together are over it').toBe('limit');
  }, 30_000);
});

describe('apply: settings.json and the hooks paths', () => {
  it('rewrites the paths of the source hooks folder when hooks is copied with settings.json, and leaves other paths and reports them', () => {
    const r = makeRig();
    r.engine.preview({ source: r.source });
    const result = r.engine.apply(everything(r.source));
    const copied = JSON.parse(readFileSync(join(r.target, 'settings.json'), 'utf8')) as { hooks: unknown; statusLine: { command: string }; other: string; env: Record<string, string> };
    expect(JSON.stringify(copied.hooks), 'hook command points into the target').toContain(`${r.target}/hooks/pre.sh --check`);
    expect(JSON.stringify(copied.hooks).includes(r.source), 'no path into the source hooks folder remains in the hooks').toBe(false);
    expect(copied.statusLine.command, 'another path into the source stays').toBe(`${r.source}/statusline.sh`);
    expect(copied.other, 'a sibling folder with the same prefix stays').toBe(`${r.source}-other/hooks/x`);
    expect(copied.env['API_TOKEN'], 'values are copied unchanged').toBe(secretValues.token);
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'one rewritten, one left and reported').toEqual([1, 1]);
  });

  it('rewrites the forms ~/..., $HOME/... and ${HOME}/... of the hooks folder as well as the full path, and counts what is left', () => {
    const r = makeRig();
    for (const name of ['a.sh', 'b.sh', 'c.sh', 'd.sh']) write(join(r.source, 'hooks', name), 'hook');
    const command = (text: string) => ({ type: 'command', command: text });
    const settings = {
      hooks: {
        Stop: [{ hooks: [command('~/.claude/hooks/a.sh'), command('"$HOME/.claude/hooks/a.sh" --x'), command('${HOME}/.claude/hooks/b.sh'), command(`${r.source}/hooks/c.sh`), command('bash ~/.claude/hooks/d.sh')] }],
      },
      statusLine: command('~/.claude/statusline.sh'),
      other: [command('~/.claude-other/hooks/x.sh'), command('$HOME/.claude-other/hooks/y.sh'), command(`${r.source}-other/hooks/z.sh`), command('~/.claude/hooksx/q.sh')],
    };
    writeFileSync(join(r.source, 'settings.json'), JSON.stringify(settings));
    r.engine.preview({ source: r.source });
    const result = r.engine.apply(everything(r.source));
    const copied = readFileSync(join(r.target, 'settings.json'), 'utf8');
    const commands = (JSON.parse(copied) as typeof settings).hooks.Stop[0]!.hooks.map((entry) => entry.command);
    expect(commands, 'every form of the hooks folder now names the target').toEqual([
      `${r.target}/hooks/a.sh`,
      `"${r.target}/hooks/a.sh" --x`,
      `${r.target}/hooks/b.sh`,
      `${r.target}/hooks/c.sh`,
      `bash ${r.target}/hooks/d.sh`,
    ]);
    const other = (JSON.parse(copied) as typeof settings).other.map((entry) => entry.command);
    expect(other, 'a longer name that starts with the source stays').toEqual(['~/.claude-other/hooks/x.sh', '$HOME/.claude-other/hooks/y.sh', `${r.source}-other/hooks/z.sh`, '~/.claude/hooksx/q.sh']);
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'status line and longer hooks name need review').toEqual([5, 2]);
    expect(r.engine.preview({ source: r.source }).settings?.sourcePathReferences, 'the preview counts every form before the copy').toBe(7);
  });

  it('writes no home form for a source outside the home folder', () => {
    const r = makeRig();
    const elsewhere = tempDir('elsewhere');
    write(join(elsewhere, 'hooks', 'a.sh'), '#!/bin/sh\n');
    write(join(elsewhere, 'settings.json'), JSON.stringify({ a: '~/.claude/hooks/a.sh', b: `${elsewhere}/hooks/a.sh` }));
    r.engine.preview({ source: elsewhere });
    const result = r.engine.apply({ source: elsewhere, items: ['settings.json', 'hooks'], mcpServers: [], replace: false });
    expect(JSON.parse(readFileSync(join(r.target, 'settings.json'), 'utf8')), 'the home form names another folder and stays').toEqual({ a: '~/.claude/hooks/a.sh', b: `${r.target}/hooks/a.sh` });
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'one rewritten, none left').toEqual([1, 0]);
  });

  it('copies settings.json byte for byte when hooks is not ticked and the profile has no matching hook, and reports the places that name the source', () => {
    const r = makeRig();
    r.engine.preview({ source: r.source });
    const result = r.engine.apply({ source: r.source, items: ['settings.json'], mcpServers: [], replace: false });
    expect(readFileSync(join(r.target, 'settings.json')).equals(readFileSync(join(r.source, 'settings.json'))), 'identical bytes').toBe(true);
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'none rewritten, two left').toEqual([0, 2]);
  });

  it('copies a settings.json that is not JSON as it is', () => {
    const r = makeRig();
    writeFileSync(join(r.source, 'settings.json'), `{ broken ${r.source}/hooks`);
    r.engine.preview({ source: r.source });
    const result = r.engine.apply(everything(r.source));
    expect(readFileSync(join(r.target, 'settings.json'), 'utf8'), 'unchanged text').toBe(`{ broken ${r.source}/hooks`);
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'nothing rewritten, one place reported').toEqual([0, 1]);
  });

  it('reports no leftover places when settings.json was skipped because it exists', () => {
    const r = makeRig();
    write(join(r.target, 'settings.json'), '{}');
    r.engine.preview({ source: r.source });
    const result = r.engine.apply(everything(r.source));
    expect(readFileSync(join(r.target, 'settings.json'), 'utf8'), 'existing settings kept').toBe('{}');
    expect([result.hookPathsRewritten, result.sourcePathReferencesLeft], 'nothing to report').toEqual([0, 0]);
  });
});

describe('apply: servers merged into .claude.json', () => {
  const ticked = (r: Rig, names: string[], replace = false): CopyApplyInput => ({ source: r.source, items: [], mcpServers: names, replace });
  const readTarget = (r: Rig): { [key: string]: unknown; mcpServers: Record<string, unknown> } => JSON.parse(readFileSync(join(r.target, '.claude.json'), 'utf8')) as never;

  it('merges the ticked servers into a new file with mode 0600 and copies no other key of the source file', () => {
    const r = makeRig();
    const result = r.engine.apply(ticked(r, ['plain', 'withEnv']));
    const written = readTarget(r);
    expect(Object.keys(written), 'only the servers key').toEqual(['mcpServers']);
    expect(Object.keys(written.mcpServers).sort(), 'only the ticked servers').toEqual(['plain', 'withEnv']);
    expect(written.mcpServers['withEnv'], 'the entry is copied with its values').toMatchObject({ env: { TOKEN_VALUE: secretValues.mcpEnv } });
    expect(statSync(join(r.target, '.claude.json')).mode & 0o777, 'mode').toBe(0o600);
    expect([...result.copied].sort(), 'listed by name').toEqual(['mcpServers/plain', 'mcpServers/withEnv']);
  });

  it('keeps every other key and the other servers of an existing file', () => {
    const r = makeRig();
    write(join(r.target, '.claude.json'), JSON.stringify({ numStartups: 7, oauthAccount: { id: derived('mine') }, mcpServers: { mine: { command: 'x' } } }));
    r.engine.apply(ticked(r, ['plain']));
    const written = readTarget(r);
    expect(written['numStartups'], 'unrelated key kept').toBe(7);
    expect(written['oauthAccount'], 'unrelated object kept').toEqual({ id: derived('mine') });
    expect(Object.keys(written.mcpServers).sort(), 'old and new servers').toEqual(['mine', 'plain']);
  });

  it('keeps an existing server without the replace flag and replaces it with it', () => {
    const r = makeRig();
    write(join(r.target, '.claude.json'), JSON.stringify({ mcpServers: { plain: { command: 'mine' } } }));
    const kept = r.engine.apply(ticked(r, ['plain', 'remote']));
    expect(readTarget(r).mcpServers['plain'], 'existing entry kept').toEqual({ command: 'mine' });
    expect(kept.skipped, 'reported as existing').toEqual([{ path: 'mcpServers/plain', reason: 'exists' }]);
    const replaced = r.engine.apply(ticked(r, ['plain'], true));
    expect(readTarget(r).mcpServers['plain'], 'entry replaced').toMatchObject({ type: 'stdio', command: 'node' });
    expect(replaced.replaced, 'listed as replaced').toEqual(['mcpServers/plain']);
  });

  it('is refused while a session of the profile runs, before any file is written', () => {
    const r = makeRig();
    r.running = true;
    r.engine.preview({ source: r.source });
    expect(codeOf(() => r.engine.apply({ ...everything(r.source), mcpServers: ['plain'] })), 'refused').toBe('session_running');
    expect(existsSync(r.target), 'no file was written').toBe(false);
    r.running = false;
    r.engine.preview({ source: r.source });
    expect(codeOf(() => r.engine.apply({ ...everything(r.source), mcpServers: ['plain'] })), 'allowed after the session ended').toBeUndefined();
  });

  it('copies files while a session runs when no server is ticked', () => {
    const r = makeRig();
    r.running = true;
    r.engine.preview({ source: r.source });
    expect(codeOf(() => r.engine.apply(everything(r.source))), 'files do not need the lock').toBeUndefined();
  });

  it('is refused when a session starts between the files and the merge, and nothing is merged', () => {
    const holder: { rig?: Rig } = {};
    const starting: CopyFs = { ...nodeCopyFs, writeNew: (path, data, mode) => (holder.rig && (holder.rig.running = true), nodeCopyFs.writeNew(path, data, mode)) };
    const r = makeRig({ fs: starting });
    holder.rig = r;
    r.engine.preview({ source: r.source });
    expect(codeOf(() => r.engine.apply({ ...everything(r.source), mcpServers: ['plain'] })), 'refused at the merge').toBe('session_running');
    expect(existsSync(join(r.target, '.claude.json')), 'no server file was written').toBe(false);
  });

  it('refuses a name the source does not hold, and a source without a readable server file', () => {
    const r = makeRig();
    expect(codeOf(() => r.engine.apply(ticked(r, ['nope']))), 'unknown server').toBe('not_found');
    expect(codeOf(() => r.engine.apply(ticked(r, ['__proto__']))), 'unsafe name').toBe('not_found');
    const bare = join(r.root, 'bare');
    mkdirSync(bare);
    expect(codeOf(() => r.engine.apply({ source: bare, items: [], mcpServers: ['plain'], replace: false })), 'no file').toBe('not_found');
    expect(existsSync(join(r.target, '.claude.json')), 'nothing written').toBe(false);
  });

  it('refuses to merge into a target file that is not valid JSON and leaves it alone', () => {
    const r = makeRig();
    write(join(r.target, '.claude.json'), '{ not json');
    expect(codeOf(() => r.engine.apply(ticked(r, ['plain']))), 'unreadable target').toBe('unreadable_target');
    expect(readFileSync(join(r.target, '.claude.json'), 'utf8'), 'file untouched').toBe('{ not json');
  });

  it('marks servers that exist in the target in the preview', () => {
    const r = makeRig();
    write(join(r.target, '.claude.json'), JSON.stringify({ mcpServers: { plain: {} } }));
    expect(r.engine.preview({ source: r.source }).mcpServers.find((server) => server.name === 'plain')?.existsInTarget, 'exists in target').toBe(true);
  });

  it('leaves no temporary file next to the written file', () => {
    const r = makeRig();
    write(join(r.target, '.claude.json'), '{}');
    r.engine.apply(ticked(r, ['plain']));
    expect(listTree(r.target).filter((name) => name.endsWith('.tmp')), 'no temporary file').toEqual([]);
    chmodSync(r.target, 0o700);
  });
});
