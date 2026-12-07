import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempDir } from './copyFixtures';
import { nodeCopyFs, type CopyFs } from './fsPort';
import { isInside, overlaps, sensitivePaths } from './links';

const dirs: string[] = [];
const fresh = (prefix: string): string => {
  const made = tempDir(prefix);
  dirs.push(made);
  return made;
};
afterEach(() => {
  for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true });
});

describe('isInside and overlaps', () => {
  it('compare the parts of a path exactly without folding', () => {
    expect(isInside('/u/.ssh/id', '/u/.ssh'), 'below').toBe(true);
    expect(isInside('/u/.ssh', '/u/.ssh/'), 'the folder itself, with a trailing slash').toBe(true);
    expect(isInside('/u/.sshx', '/u/.ssh'), 'a longer name is not inside').toBe(false);
    expect(isInside('/u/.SSH/id', '/u/.ssh'), 'another case is another folder').toBe(false);
  });

  it('ignore the case of letters with folding', () => {
    expect(isInside('/u/.SSH/id', '/u/.ssh', true), 'below, in another case').toBe(true);
    expect(isInside('/U/.Ssh', '/u/.sSH', true), 'the folder itself').toBe(true);
    expect(isInside('/u/.SSHX', '/u/.ssh', true), 'a longer name stays outside').toBe(false);
  });

  it('hold in both directions for overlaps', () => {
    expect([overlaps('/u', '/u/.ssh'), overlaps('/u/.ssh/k', '/u/.ssh'), overlaps('/u/a', '/u/.ssh')], 'above, below, beside').toEqual([true, true, false]);
    expect(overlaps('/U', '/u/.ssh', true), 'above, folded').toBe(true);
    expect(overlaps('/U', '/u/.ssh', false), 'above, not folded').toBe(false);
  });
});

describe('sensitivePaths', () => {
  const base = { appRoot: undefined, foldCase: false, claudeFolders: [] };

  it('refuses a target that holds a sensitive path and one inside it, and guards only what lies inside', () => {
    const sensitive = sensitivePaths(nodeCopyFs, { ...base, homes: ['/h'], sourceReal: '/h/.claude', accountFile: '/h/.claude.json' });
    expect(['/h', '/h/.config', '/h/.ssh/k', '/h/.claude', '/h/.claude.json', '/h/.agents'].map((path) => sensitive.refusesTarget(path)), 'refused targets').toEqual([true, true, true, true, true, false]);
    expect(['/h', '/h/.config', '/h/.ssh/k', '/h/.claude/.credentials.json', '/h/.claude/skills'].map((path) => sensitive.isSensitive(path)), 'guarded paths').toEqual([false, false, true, true, false]);
  });

  it('names the secret folders of every home folder it is given', () => {
    const sensitive = sensitivePaths(nodeCopyFs, { ...base, homes: ['/env-home', '/account-home'], sourceReal: '/s', accountFile: '/s/.claude.json' });
    expect([sensitive.isSensitive('/env-home/.aws/c'), sensitive.isSensitive('/account-home/.gnupg/k'), sensitive.isSensitive('/other/.ssh/k')], 'both homes, no other').toEqual([true, true, false]);
  });

  it('names the login and account file of ~/.claude of every home and of the other Claude folders, and the sessions and history of the source', () => {
    const sensitive = sensitivePaths(nodeCopyFs, { ...base, homes: ['/h', '/a'], claudeFolders: ['/c', '/p/claude'], sourceReal: '/s', accountFile: '/s/.claude.json' });
    const guarded = ['/h/.claude/.credentials.json', '/a/.claude.json', '/c/.credentials.json', '/p/claude/.claude.json', '/s/projects/x', '/s/history.jsonl', '/s/sessions/y', '/s/shell-snapshots/z'];
    expect(guarded.filter((path) => !sensitive.isSensitive(path)), 'every one guarded').toEqual([]);
    expect(['/h/.claude', '/c', '/s'].map((path) => sensitive.refusesTarget(path)), 'the folders that hold them refused').toEqual([true, true, true]);
    expect(['/h/.claude/skills', '/c/skills', '/s/plugins', '/s/ide'].map((path) => sensitive.refusesTarget(path)), 'their other folders not').toEqual([false, false, false, false]);
  });

  it('guards the app root except the source inside it, and refuses every link into the app root', () => {
    const sensitive = sensitivePaths(nodeCopyFs, { ...base, homes: ['/h'], appRoot: '/r', sourceReal: '/r/profiles/b/claude', accountFile: '/r/profiles/b/claude/.claude.json' });
    expect(sensitive.isSensitive('/r/profiles/b/claude/skills/a'), 'the source inside the app root is walked').toBe(false);
    expect(sensitive.isSensitive('/r/profiles/b/claude/.credentials.json'), 'its login is not').toBe(true);
    expect(sensitive.isSensitive('/r/profiles/c/claude/skills/a'), 'another profile is not').toBe(true);
    expect(sensitive.refusesTarget('/r/profiles/b/claude/agents'), 'a link into the app root').toBe(true);
  });

  it('resolves a sensitive path that exists to its real path and keeps one that does not as written', () => {
    const real = fresh('realhome');
    mkdirSync(join(real, '.ssh'));
    const fs: CopyFs = { ...nodeCopyFs, realpath: (path) => (path === '/linked-home/.ssh' ? join(real, '.ssh') : nodeCopyFs.realpath(path)) };
    const sensitive = sensitivePaths(fs, { ...base, homes: ['/linked-home'], sourceReal: '/s', accountFile: '/s/.claude.json' });
    expect([sensitive.isSensitive(join(real, '.ssh', 'k')), sensitive.isSensitive('/linked-home/.ssh/k'), sensitive.isSensitive('/linked-home/.aws/c')], 'the real path, the written path, a missing folder').toEqual([true, true, true]);
  });
});

describe('nodeCopyFs.realpath', () => {
  it('answers the case of the names on disk for a case variant on a volume that folds case', (context) => {
    const dir = fresh('case');
    mkdirSync(join(dir, 'Mixed'));
    writeFileSync(join(dir, 'Probe'), 'x');
    if (!existsSync(join(dir, 'probe'))) context.skip();
    expect(nodeCopyFs.realpath(join(dir, 'mIXED')), 'the name as it is on disk').toBe(join(dir, 'Mixed'));
  });
});
