import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { sessionDirectories, type WriteAllowanceInput } from './agentWritable';
import { checkDirectories } from './launchDirectories';
import { SRT_PROTECTED } from './protectedPlaces';
import { ANTHROPIC_HOSTS, buildSrtSettings, buildToolSrtSettings, CLAUDE_CONFIG_PROTECTED, claudeTempDir, DEVELOPMENT_HOSTS, srtAllowedDomains, type SrtSettings, type SrtSettingsInput, type SrtWriteEntry } from './srtSettings';

/** An app root that no directory of these tests touches. */
const appState = { root: '/nonexistent/app' };
const base = { appState, writeDirs: ['/work/project'], claudeConfigDir: '/data/claude', network: { mode: 'unrestricted' } as const, home: '/home/u', uid: 501, platform: 'darwin' as const };

/** The settings of a session over its own allowances. */
const settingsFor = (input: Omit<SrtSettingsInput, 'directories'> & WriteAllowanceInput): SrtSettings => buildSrtSettings({ ...input, directories: sessionDirectories(input) });

describe('buildSrtSettings', () => {
  it('hides sibling sessions and inboxes with exceptions for the own directories', () => {
    const profileDirectory = '/missing/profiles/p';
    const sessionDirectory = `${profileDirectory}/data/sessions/own`;
    const inbox = `${profileDirectory}/data/session-events/own`;
    const input = { ...base, profilesDirectory: '/missing/profiles', profileDirectory, sessionDirectory, inbox };
    const fs = settingsFor(input).filesystem;
    expect(fs.denyRead).toEqual(expect.arrayContaining([`${profileDirectory}/data/session[s]`, `${profileDirectory}/data/session-event[s]`]));
    expect(fs.allowRead).toEqual(expect.arrayContaining([profileDirectory, sessionDirectory, inbox]));
    for (const extraDenyRead of [[profileDirectory], [sessionDirectory, inbox], ['/missing/profiles/*/data/*']]) {
      const denied = settingsFor({ ...input, extraDenyRead }).filesystem;
      expect(denied.allowRead).not.toContain(sessionDirectory);
      expect(denied.allowRead).not.toContain(inbox);
    }
  });

  it('keeps explicit host denials including the hosts the CLI needs', () => {
    const deny = ['private.example.com', '*.anthropic.com', 'localhost', '*:8443'];
    const settings = settingsFor({ ...base, network: { mode: 'allowlist', allow: [{ host: '*.example.com' }], deny } });
    expect(settings.network.deniedDomains).toEqual(deny);
    expect(settings.network.allowedDomains).toContain('*.example.com');
  });

  it('protects the configuration that a later session loads, and leaves the names that the CLI writes or may write', () => {
    const denied = settingsFor(base).filesystem.denyWrite.map((entry) => (typeof entry === 'string' ? entry : entry.path)).filter((path) => path.startsWith('/data/claude/'));
    const names = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'keybindings.json', 'commands', 'agents', 'skills', 'plugins', 'hooks', 'output-styles', 'rules'];
    expect(denied.map((path) => basename(path)).sort(), 'the read-only names of the Claude directory').toEqual(names.sort());
  });

  it('sets the keys the TUI and the loopback MCP server need', () => {
    const settings = settingsFor(base);
    expect(settings.allowPty, 'pseudo-terminal ioctls allowed').toBe(true);
    expect(settings.network.allowLocalBinding, 'loopback allowed for the app MCP server').toBe(true);
  });

  it('allows writes to the workspace, the Claude directory and the CLI temp directory of the platform', () => {
    const { allowWrite } = settingsFor(base).filesystem;
    expect(allowWrite, 'write paths').toEqual(expect.arrayContaining(['/work/project', '/data/claude', '/private/tmp/claude-501']));
    expect(settingsFor({ ...base, platform: 'linux' }).filesystem.allowWrite, 'Linux temp directory').toContain(join(realpathSync('/tmp'), 'claude-501'));
    expect(claudeTempDir(7, 'darwin'), 'macOS temp directory').toBe('/private/tmp/claude-7');
  });

  it('writes the profile Claude directory only, and the default login files only when the profile has none', () => {
    expect(settingsFor(base).filesystem.allowWrite, 'profile directory excludes the user files').not.toContain('/home/u/.claude.json');
    const cliDefault = settingsFor({ ...base, claudeConfigDir: undefined }).filesystem.allowWrite;
    expect(cliDefault, 'CLI default login files').toEqual(expect.arrayContaining(['/home/u/.claude', '/home/u/.claude.json']));
  });

  it('denies writes to the settings, instructions, commands, agents, skills and plugins of the Claude directory', () => {
    const { denyWrite, allowWrite } = settingsFor(base).filesystem;
    expect(denyWrite, 'protected entries of the profile directory').toEqual(
      expect.arrayContaining(['/data/claude/settings.json', '/data/claude/settings.local.json', '/data/claude/CLAUDE.md', '/data/claude/commands', '/data/claude/agents', '/data/claude/skills', '/data/claude/plugins', '/data/claude/hooks']),
    );
    expect(allowWrite, 'the directory itself stays writable for transcripts').toContain('/data/claude');
    expect(denyWrite, 'transcripts are not denied').not.toContain('/data/claude/projects');
    expect(settingsFor({ ...base, claudeConfigDir: undefined }).filesystem.denyWrite, 'default directory of the user').toEqual(expect.arrayContaining(['/home/u/.claude/settings.json', '/home/u/.claude/CLAUDE.md']));
  });

  it('adds extra write and deny-read paths and leaves reads open otherwise', () => {
    const { filesystem } = settingsFor({ ...base, extraWritePaths: ['/cache'], extraDenyRead: ['/secrets'] });
    expect(filesystem.allowWrite, 'extra write path').toContain('/cache');
    expect(filesystem.denyRead, 'extra deny-read path').toEqual(['/secrets']);
    expect(settingsFor(base).filesystem.denyRead, 'no deny-read by default').toEqual([]);
  });

  it('denies the reads of the user where each denial leads as well: a link, a path behind a link that does not exist yet, and a pattern behind a link', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-user-denials-')));
    try {
      const vault = join(dir, 'vault');
      const link = join(dir, 'link');
      mkdirSync(vault);
      symlinkSync(vault, link);
      const extraDenyRead = [link, join(link, 'later'), `${link}/*.pem`];
      const both = [link, vault, join(link, 'later'), join(vault, 'later'), `${link}/*.pem`, `${vault}/*.pem`];
      expect(settingsFor({ ...base, extraDenyRead }).filesystem.denyRead, 'a session').toEqual(both);
      const check = buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: false, extraDenyRead });
      expect(check.filesystem.denyRead, 'a check').toEqual(both);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protects the names of a Claude directory with a wildcard character in its own name as literal paths, which srt would read as patterns for other places', () => {
    const claudeConfigDir = '/data/[work] claude';
    const { denyWrite } = settingsFor({ ...base, claudeConfigDir }).filesystem;
    expect(denyWrite, 'the settings, the instructions and the hooks').toEqual(expect.arrayContaining(['settings.json', 'CLAUDE.md', 'hooks'].map((name) => ({ path: join(claudeConfigDir, name), literal: true }))));
    expect(denyWrite.filter((entry) => typeof entry === 'string'), 'entries that srt reads as a pattern').toEqual([]);
  });

  it('protects a settings file of the Claude directory that is a link where the link leads as well, in a directory that the session writes', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-linked-settings-')));
    try {
      const claudeConfigDir = join(dir, 'claude');
      mkdirSync(claudeConfigDir);
      mkdirSync(join(dir, 'dotfiles'));
      writeFileSync(join(dir, 'dotfiles', 'claude.json'), '{}');
      symlinkSync(join(dir, 'dotfiles', 'claude.json'), join(claudeConfigDir, 'settings.json'));
      const { allowWrite, denyWrite } = settingsFor({ ...base, claudeConfigDir, extraWritePaths: [join(dir, 'dotfiles')] }).filesystem;
      expect(allowWrite, 'the directory of the file is writable').toContain(join(dir, 'dotfiles'));
      expect(denyWrite, 'the file is not, by either name').toEqual(expect.arrayContaining([join(claudeConfigDir, 'settings.json'), join(dir, 'dotfiles', 'claude.json')]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies reading the profile database and its journal files, in both spellings of their directory, and nothing else of the data directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-database-'));
    try {
      const { denyRead } = settingsFor({ ...base, profileDatabase: join(dir, 'app.db') }).filesystem;
      const names = ['app.db', 'app.db-wal', 'app.db-shm', 'app.db-journal'];
      expect(new Set(denyRead), 'the four files under the spelling given and under the real directory').toEqual(new Set([...names.map((name) => join(dir, name)), ...names.map((name) => join(realpathSync(dir), name))]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies reading the database files of every profile below the profiles directory, as globs in both spellings of the directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-profiles-'));
    mkdirSync(join(dir, 'profiles'));
    try {
      const { denyRead } = settingsFor({ ...base, profileDatabase: join(dir, 'profiles', 'p1', 'data', 'app.db'), profilesDirectory: join(dir, 'profiles') }).filesystem;
      const patterns = (root: string): string[] => ['app.db', 'app.db-wal', 'app.db-shm', 'app.db-journal'].map((name) => join(root, 'profiles', '*', 'data', name));
      expect(denyRead, 'a pattern for each file of a database of any profile, under the spelling given and under the real directory').toEqual(expect.arrayContaining([...patterns(dir), ...patterns(realpathSync(dir))]));
      expect(settingsFor({ ...base, profilesDirectory: join(dir, 'profiles') }).filesystem.denyRead, 'imports are protected without a database name').toEqual(expect.arrayContaining([join(dir, 'imports')]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies reading the profiles directory and allows reading the own profile directory below it, both in both spellings of the directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-own-profile-'));
    const alias = join(dir, 'alias');
    mkdirSync(join(dir, 'profiles', 'work'), { recursive: true });
    symlinkSync(realpathSync(dir), alias);
    try {
      const profiles = join(alias, 'profiles');
      const own = join(profiles, 'work');
      const { denyRead, allowRead } = settingsFor({ ...base, profileDatabase: join(own, 'data', 'app.db'), profilesDirectory: profiles, profileDirectory: own }).filesystem;
      expect(denyRead, 'the profiles directory, which holds every other profile, as spelled and resolved').toEqual(expect.arrayContaining([profiles, join(realpathSync(dir), 'profiles')]));
      expect(allowRead, 'only the own profile directory, as spelled and resolved').toEqual([own, join(realpathSync(dir), 'profiles', 'work')]);
      expect(denyRead, 'no profile is denied by its own name: the others fall under the profiles directory').not.toContain(join(profiles, 'other'));
      expect(denyRead, 'the database files stay denied below the own directory').toEqual(expect.arrayContaining([join(own, 'data', 'app.db'), join(profiles, '*', 'data', 'app.db')]));
      expect(allowRead, 'the own directory is not the whole profiles directory').not.toContain(profiles);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('with a denial of the user (extraDenyRead) that lies where the own profile directory is', () => {
    const settingsWith = (extraDenyRead: readonly string[], dir: string) => {
      const profiles = join(dir, 'profiles');
      const own = join(profiles, 'work');
      return { own, profiles, filesystem: settingsFor({ ...base, extraDenyRead, profileDatabase: join(own, 'data', 'app.db'), profilesDirectory: profiles, profileDirectory: own }).filesystem };
    };
    const inDirectory = (check: (dir: string) => void): void => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-extra-deny-')));
      mkdirSync(join(dir, 'profiles', 'work'), { recursive: true });
      mkdirSync(join(dir, 'profiles', 'work2'), { recursive: true });
      mkdirSync(join(dir, 'elsewhere'));
      try {
        check(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it.each([
      ['a parent of the app root', (dir: string) => dirname(dir)],
      ['the app root', (dir: string) => dir],
      ['the profiles directory', (dir: string) => join(dir, 'profiles')],
      ['the own profile directory itself', (dir: string) => join(dir, 'profiles', 'work')],
      ['the own profile directory with a trailing separator', (dir: string) => `${join(dir, 'profiles', 'work')}/`],
      ['everything in a parent of the app root (a glob)', (dir: string) => `${dirname(dir)}/*`],
      ['everything below the app root (a trailing /**)', (dir: string) => `${dir}/**`],
      ['everything in the profiles directory (a glob)', (dir: string) => `${join(dir, 'profiles')}/*`],
      ['a name of the profiles directory with a ? that stands for the last letter of the own one', (dir: string) => `${join(dir, 'profiles')}/wor?`],
      ['the names of the profiles directory that begin like the own one', (dir: string) => `${join(dir, 'profiles')}/wor*`],
      ['the own profile directory as a set of letters', (dir: string) => `${join(dir, 'profiles')}/[w]ork`],
      ['a directory above the profiles directory by a prefix of its name', (dir: string) => `${dir}/prof*`],
      ['the own profile directory below any directory (a **)', (dir: string) => `${dirname(dir)}/**/work`],
      ['the own profile directory with no directory between (a **/ that stands for none)', (dir: string) => `${join(dir, 'profiles')}/**/work`],
      ['the own profile directory and everything below it (a trailing /**)', (dir: string) => `${join(dir, 'profiles', 'work')}/**`],
      ['a directory above the own one, by a name with a ? (the pattern matches the ancestor and covers what is below it)', (dir: string) => `${dir}/pr?files`],
      ['a name of the profiles directory by a run of three stars and a slash (a star and any directories)', (dir: string) => `${join(dir, 'profiles')}/***/work`],
      ['a prefix of the profiles name, a run of three stars and a slash, and the rest of the path', (dir: string) => `${dir}/pr***/les/work`],
      ['a run of four stars and a slash, which stands for any characters', (dir: string) => `${join(dir, 'profiles')}/****/ork`],
      ['a run of four stars and a slash above the own directory, with a name that begins later', (dir: string) => `${dirname(dir)}/****/${basename(dir).slice(2)}/profiles/work`],
      ['a run of four stars and a slash above the app root, with a name that begins later (matches the ancestor)', (dir: string) => `${dirname(dir)}/****/${basename(dir).slice(3)}`],
    ])('leaves the own profile directory out of allowRead when the user denies %s, so the denial holds', (_name, entry) => {
      inDirectory((dir) => {
        const { filesystem } = settingsWith([entry(dir)], dir);
        expect(filesystem.allowRead, 'nothing is re-allowed below the denial').toEqual([]);
        expect(filesystem.denyRead, 'the denial of the user and the profiles directory stay').toEqual(expect.arrayContaining([entry(dir), join(dir, 'profiles')]));
      });
    });

    it('leaves the own profile directory out of allowRead when the denial is spelled through a link and the own directory by its real path, and the other way round', () => {
      inDirectory((dir) => {
        const alias = `${dir}-alias`;
        symlinkSync(dir, alias);
        try {
          const own = join(dir, 'profiles', 'work');
          const aliasedOwn = join(alias, 'profiles', 'work');
          const direct = settingsFor({ ...base, extraDenyRead: [alias], profilesDirectory: join(dir, 'profiles'), profileDirectory: own }).filesystem.allowRead;
          const reversed = settingsFor({ ...base, extraDenyRead: [dir], profilesDirectory: join(alias, 'profiles'), profileDirectory: aliasedOwn }).filesystem.allowRead;
          expect([direct, reversed], 'a denial in one spelling covers the directory in the other').toEqual([[], []]);
        } finally {
          rmSync(alias, { force: true });
        }
      });
    });

    it.each([
      ['an unrelated directory', (dir: string) => join(dir, 'elsewhere')],
      ['another profile with the same beginning of the name', (dir: string) => join(dir, 'profiles', 'work2')],
      ['a directory below the own profile directory, which srt keeps denied below an allowed directory', (dir: string) => join(dir, 'profiles', 'work', 'tools')],
      ['everything below the own profile directory (a glob)', (dir: string) => `${join(dir, 'profiles', 'work')}/*`],
      ['the log files of its data directory (a glob below it)', (dir: string) => `${join(dir, 'profiles', 'work', 'data')}/*.log`],
      ['the data directory of every profile (a glob that does not reach the profile directory)', (dir: string) => `${join(dir, 'profiles')}/*/data`],
      ['the names that begin like another profile (a glob that does not match the own name)', (dir: string) => `${join(dir, 'profiles')}/work2*`],
      ['a ? that stands for one more letter than the own name has', (dir: string) => `${join(dir, 'profiles')}/work?`],
      ['everything below an unrelated directory (a glob)', (dir: string) => `${join(dir, 'elsewhere')}/*`],
      ['everything below an unrelated directory (a trailing /**)', (dir: string) => `${join(dir, 'elsewhere')}/**`],
      ['a run of three stars and a slash below an unrelated directory', (dir: string) => `${join(dir, 'elsewhere')}/***/x`],
      ['three runs of stars below an unrelated directory (read by matching)', (dir: string) => `${join(dir, 'elsewhere')}/*/*/*`],
    ])('keeps the own profile directory in allowRead when the user denies %s', (_name, entry) => {
      inDirectory((dir) => {
        const { own, filesystem } = settingsWith([entry(dir)], dir);
        expect(filesystem.allowRead, 'the own directory stays readable').toEqual([own]);
        expect(filesystem.denyRead, 'the denial of the user stays').toContain(entry(dir));
      });
    });

    it('decides by any entry of the user: one that covers the directory among others that do not', () => {
      inDirectory((dir) => {
        expect(settingsWith([join(dir, 'elsewhere'), dir], dir).filesystem.allowRead, 'the covering entry wins').toEqual([]);
        expect(settingsWith([join(dir, 'elsewhere'), join(dir, 'profiles', 'work2')], dir).filesystem.allowRead, 'no covering entry').toEqual([join(dir, 'profiles', 'work')]);
        expect(settingsWith([`${join(dir, 'elsewhere')}/*`, `${join(dir, 'profiles')}/wo*`], dir).filesystem.allowRead, 'a covering glob among others that do not').toEqual([]);
      });
    });

    it('leaves the own profile directory out of allowRead when a glob that covers it is spelled through a link, and the own directory by its real path, and the other way round', () => {
      inDirectory((dir) => {
        const alias = `${dir}-alias`;
        symlinkSync(dir, alias);
        try {
          const direct = settingsFor({ ...base, extraDenyRead: [`${alias}/profiles/*`], profilesDirectory: join(dir, 'profiles'), profileDirectory: join(dir, 'profiles', 'work') }).filesystem.allowRead;
          const reversed = settingsFor({ ...base, extraDenyRead: [`${dir}/profiles/*`], profilesDirectory: join(alias, 'profiles'), profileDirectory: join(alias, 'profiles', 'work') }).filesystem.allowRead;
          expect([direct, reversed], 'a glob in one spelling covers the directory in the other').toEqual([[], []]);
        } finally {
          rmSync(alias, { force: true });
        }
      });
    });

    it('counts a pattern with more than three runs of stars as covering without matching it, so a hostile pattern cannot hold the launch', () => {
      const deep = `/private/var/${'a'.repeat(60)}/Library/agide/profiles/work`;
      const input = { ...base, profilesDirectory: dirname(deep), profileDirectory: deep };
      const above = dirname(dirname(dirname(deep)));
      for (const hostile of [`${above}/*a*a*a*q`, `${above}/*?*?*?*q`, `${above}/*a*a*a*a*a*a*a*a*a*q`]) {
        const started = Date.now();
        const filesystem = settingsFor({ ...input, extraDenyRead: [hostile] }).filesystem;
        expect(Date.now() - started, `${hostile} is not matched: it takes no time`).toBeLessThan(500);
        expect(filesystem.allowRead, `a doubt about what ${hostile} covers drops the allowance`).toEqual([]);
      }
      const three = settingsFor({ ...input, extraDenyRead: [`${above}/*a*a*q`] }).filesystem;
      expect(three.allowRead, 'a pattern with three runs is matched, and this one does not reach the own directory').toEqual([deep]);
    });

    describe('with an own directory whose names hold bracket spans that spell no set', () => {
      const own = '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[z-a*]k';
      const allowRead = (entry: string): readonly string[] => settingsFor({ ...base, extraDenyRead: [entry], profilesDirectory: dirname(own), profileDirectory: own }).filesystem.allowRead;

      it.each([
        ['a wildcard of each kind inside a reversed range, a ? for each letter of a name', '/data/Li[z-a]b/ag[b-a*?]ide/pr??iles/w[z-a*]k'],
        ['a run of stars inside a reversed range', '/data/Li[z-a]b/ag[b-***]ide/profiles/w[z-a*]k'],
        ['a star inside a reversed range at the end of a name', '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[z-a*]k'],
        ['a ? inside a reversed range that stands for the letter', '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[z-a?]k'],
        ['a bracket that nothing closes, as a text', '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[z-*'],
      ])('leaves the own directory out of allowRead when the user denies %s', (_name, entry) => {
        expect(allowRead(entry), entry).toEqual([]);
      });

      it.each([
        ['a valid set of letters that is not the text of the own name', '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[a-z*]k'],
        ['a name that differs in the text of the span', '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[z-b*]k'],
        ['a directory beside the own one', '/data/Li[z-a]b/ag[b-a*]ide/profiles/other*'],
        ['an empty bracket pair, which is the text [] and not the text of the own name', '/data/Li[]b/ag[b-a*]ide/profiles/*'],
      ])('keeps the own directory in allowRead when the user denies %s, which does not reach it', (_name, entry) => {
        expect(allowRead(entry), entry).toEqual([own]);
      });
    });

    it('reads every character that is not a wildcard as itself, also one that a regular expression would read as a pattern', () => {
      inDirectory((dir) => {
        const pattern = `${join(dir, 'profiles')}/w.rk*`;
        expect(settingsWith([pattern], dir).filesystem.allowRead, 'a dot is a dot: w.rk does not match work').toEqual([join(dir, 'profiles', 'work')]);
        expect(settingsWith([`${join(dir, 'profiles')}/(work|x)*`], dir).filesystem.allowRead, 'parentheses and a bar are text').toEqual([join(dir, 'profiles', 'work')]);
      });
    });
  });

  it('denies the profiles directory only together with the own profile directory, so a session of the unknown profile is not locked out of its own files', () => {
    const profiles = join(tmpdir(), 'srt-own-profile-missing', 'profiles');
    expect([settingsFor({ ...base, profilesDirectory: profiles }).filesystem.denyRead.includes(profiles), settingsFor({ ...base, profilesDirectory: profiles }).filesystem.allowRead], 'without the own directory: nothing denied, nothing allowed').toEqual([false, []]);
    expect([settingsFor({ ...base, profileDirectory: join(profiles, 'a') }).filesystem.denyRead, settingsFor({ ...base, profileDirectory: join(profiles, 'a') }).filesystem.allowRead], 'without the profiles directory: nothing').toEqual([[], []]);
  });

  it('denies reading the lock directory of the machine, in both spellings, for a session of any profile, and not the paths beside it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-coord-'));
    const root = join(dir, 'root');
    mkdirSync(join(root, 'coord'), { recursive: true });
    try {
      const lockDirectory = join(root, 'coord');
      const sessionOf = (profileId: string): readonly string[] =>
        settingsFor({ ...base, profileDatabase: join(root, 'profiles', profileId, 'data', 'app.db'), profilesDirectory: join(root, 'profiles'), machineLockDirectory: lockDirectory }).filesystem.denyRead;
      for (const profileId of ['default', 'work']) {
        expect(sessionOf(profileId), `the lock directory for a session of profile ${profileId}`).toEqual(expect.arrayContaining([lockDirectory, join(realpathSync(root), 'coord')]));
      }
      const beside = [join(root, 'coord-notes'), join(root, 'registry'), root];
      expect(beside.filter((path) => sessionOf('default').includes(path)), 'no path beside the lock directory and not the app root').toEqual([]);
      expect(settingsFor(base).filesystem.denyRead, 'nothing without the directory').toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies both spellings of the lock directory under an app root that is a link, before the directory exists', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-coord-link-')));
    const target = join(dir, 'target');
    mkdirSync(target);
    const linked = join(dir, 'linked');
    symlinkSync(target, linked);
    try {
      const { denyRead } = settingsFor({ ...base, machineLockDirectory: join(linked, 'coord') }).filesystem;
      expect([existsSync(join(target, 'coord')), denyRead], 'the spelling through the link and the resolved one').toEqual([false, [join(linked, 'coord'), join(target, 'coord')]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies access to the import log under both spellings of the app root before the directory exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'srt-imports-'));
    const alias = join(root, 'alias');
    symlinkSync(realpathSync(root), alias);
    try {
      const fs = settingsFor({ ...base, profilesDirectory: join(alias, 'profiles'), extraWritePaths: [root] }).filesystem;
      const paths = [join(alias, 'imports'), join(realpathSync(root), 'imports')];
      expect(fs.denyRead, 'import history is private').toEqual(expect.arrayContaining(paths));
      expect(fs.denyWrite, 'jobs and places are protected').toEqual(expect.arrayContaining(paths));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('allows a workspace that is a link where the link leads, and not the link: Seatbelt matches resolved paths, and an agent that may write the link could point it elsewhere', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-linked-')));
    mkdirSync(join(dir, 'project'));
    symlinkSync(join(dir, 'project'), join(dir, 'link'));
    try {
      const { allowWrite } = settingsFor({ ...base, writeDirs: [join(dir, 'link')] }).filesystem;
      expect([allowWrite.includes(join(dir, 'project')), allowWrite.includes(join(dir, 'link'))], 'the project and not the link').toEqual([true, false]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('protects the settings and hooks of a Claude directory that is a link where the link leads as well, also those that do not exist', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-linked-claude-')));
    mkdirSync(join(dir, 'dotfiles', 'claude'), { recursive: true });
    symlinkSync(join(dir, 'dotfiles', 'claude'), join(dir, '.claude'));
    try {
      const real = join(dir, 'dotfiles', 'claude');
      for (const claudeConfigDir of [join(dir, '.claude'), undefined]) {
        const { allowWrite, denyWrite } = settingsFor({ ...base, claudeConfigDir, home: dir }).filesystem;
        expect(allowWrite, 'the directory that the link leads to is writable').toContain(real);
        expect(denyWrite, 'its settings and hooks are not, by either name').toEqual(expect.arrayContaining(['settings.json', 'settings.local.json', 'hooks'].flatMap((name) => [join(dir, '.claude', name), join(real, name)])));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the protection of srt in the directories beside its working directory', () => {
  let dir: string;
  const at = (...names: string[]): string => join(dir, ...names);
  const make = (...names: string[]): string => {
    mkdirSync(at(...names), { recursive: true });
    return at(...names);
  };
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'srt-beside-')));
    make('project');
    make('claude');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** What the settings of a session in `project` deny to write apart from the Claude directory. */
  const denied = (input: Partial<Omit<SrtSettingsInput, 'directories'> & WriteAllowanceInput> = {}): readonly SrtWriteEntry[] => {
    const session = { ...base, writeDirs: [at('project')], claudeConfigDir: at('claude'), cwd: at('project'), home: at('home'), ...input };
    const plain = new Set(CLAUDE_CONFIG_PROTECTED.map((name) => join(session.claudeConfigDir ?? at('home', '.claude'), name)));
    return settingsFor(session).filesystem.denyWrite.filter((entry) => typeof entry !== 'string' || !plain.has(entry));
  };
  const patterns = (directory: string): string[] => SRT_PROTECTED.map((place) => `${directory}/**/${place}`);

  it('names every protected place below an entry of extraWritePaths, and by path those that exist and the hooks and the configuration of its repository', () => {
    const cache = make('cache');
    const plain = denied({ extraWritePaths: [cache] });
    expect(plain, 'a directory without a repository').toEqual([]);
    expect(denied({ extraWritePaths: [make('temporary')] }), 'an existing temporary directory').toEqual([]);
    make('cache', '.idea');
    expect(denied({ extraWritePaths: [cache] }), 'existing top-level protection').toEqual([at('cache', '.idea')]);
    make('cache', '.vscode');
    make('cache', '.git');
    writeFileSync(at('cache', '.mcp.json'), '{}');
    expect(denied({ extraWritePaths: [join(cache, '**')] }), 'a repository, also one without hooks').toEqual([...patterns(cache), at('cache', '.mcp.json'), at('cache', '.vscode'), at('cache', '.idea'), at('cache', '.git', 'hooks'), at('cache', '.git', 'config')]);
  });

  it('names an entry of extraWritePaths by its real path, as the allowance does', () => {
    const cache = make('cache');
    symlinkSync(cache, at('link'));
    expect(denied({ extraWritePaths: [at('link')] }), 'the end of the link').toEqual([]);
  });

  it('protects a git directory that is itself the entry, and the file of a worktree that names one', () => {
    make('repo', '.git');
    expect(denied({ extraWritePaths: [at('repo', '.git')] }), 'the hooks and the configuration of the git directory').toEqual([...patterns(at('repo', '.git')), at('repo', '.git', 'hooks'), at('repo', '.git', 'config')]);
    make('worktree');
    writeFileSync(at('worktree', '.git'), `gitdir: ${at('repo', '.git', 'worktrees', 'worktree')}\n`);
    expect(denied({ extraWritePaths: [at('worktree')] }), 'the file').toEqual([...patterns(at('worktree')), at('worktree', '.git')]);
  });

  it('names nothing below an entry that does not exist or is a file, since the patterns would keep the agent from making it', () => {
    writeFileSync(at('state.json'), '{}');
    expect(denied({ extraWritePaths: [at('later'), at('state.json')] }), 'the denials').toEqual([]);
    expect(denied({ extraWritePaths: [at('later'), at('state.json')], suspectLink: () => at('link') }), 'the denials behind a link that an agent could have made').toEqual([]);
  });

  it('turns each wildcard character of a directory into a set that holds it alone, and marks its paths as literal', () => {
    const odd = make('[WIP] x?*');
    make('[WIP] x?*', '.git');
    expect(denied({ extraWritePaths: [], writeDirs: [at('project'), odd] }), 'a second directory of the session').toEqual([
      ...patterns(at('[[]WIP] x[?][*]')),
      { path: join(odd, '.git', 'hooks'), literal: true },
      { path: join(odd, '.git', 'config'), literal: true },
    ]);
  });

  it('leaves out the working directory of srt, the Claude directory and what lies in them, which have a protection of their own, and the inbox and the temporary directory of the CLI', () => {
    make('project', 'sub', '.git');
    make('claude', 'projects', '.git');
    make('inbox', '.git');
    const inbox = at('inbox');
    const uid = 1_000_000_000 + (process.pid % 1_000_000);
    const temp = claudeTempDir(uid, process.platform);
    mkdirSync(temp);
    mkdirSync(join(temp, '.git'));
    try {
      expect(denied({ inbox, uid, platform: process.platform, extraWritePaths: [at('project', 'sub'), at('claude', 'projects')] }), 'the denials').toEqual([]);
    } finally {
      rmdirSync(join(temp, '.git'));
      rmdirSync(temp);
    }
    expect(denied({ inbox, extraWritePaths: [dir] }), 'an entry above them').toEqual([]);
  });

  it('counts the login file of the CLI only when it leads to a directory', () => {
    make('home', '.claude');
    writeFileSync(at('home', '.claude.json'), '{}');
    expect(denied({ claudeConfigDir: undefined }), 'a file').toEqual([]);
    rmSync(at('home', '.claude.json'));
    symlinkSync(make('repo'), at('home', '.claude.json'));
    expect(denied({ claudeConfigDir: undefined, suspectLink: () => at('home', '.claude.json') }), 'a link to a directory').toEqual(patterns(at('repo')));
  });

  it('protects existing git hooks and configuration in a Claude repository without naming missing files', () => {
    expect(denied(), 'a Claude directory without git').toEqual([]);
    make('claude', '.git', 'hooks');
    writeFileSync(at('claude', '.git', 'config'), '');
    expect(denied(), 'the repository paths').toEqual([at('claude', '.git', 'hooks'), at('claude', '.git', 'config')]);
  });

  it('gives a check none of it: a check writes its checkout and its temporary directory only', () => {
    make('project', '.git');
    expect(buildToolSrtSettings({ appState, directories: checkDirectories([at('project'), at('claude')]), network: 'none', loopback: false }).filesystem.denyWrite, 'the denials').toEqual([]);
  });
});

describe('srtAllowedDomains', () => {
  it('always allows the Anthropic hosts and loopback and adds the policy hosts with their ports', () => {
    const domains = srtAllowedDomains({ mode: 'allowlist', allow: [{ host: 'example.com' }, { host: 'api.example.org', port: 8443 }] });
    expect(domains, 'Anthropic hosts').toEqual(expect.arrayContaining([...ANTHROPIC_HOSTS, '127.0.0.1']));
    expect(domains, 'policy hosts').toEqual(expect.arrayContaining(['example.com', 'api.example.org:8443']));
    expect(domains, 'no development hosts outside an unrestricted policy').not.toContain('github.com');
  });

  it('uses the development hosts for an unrestricted policy, because srt has no allow-everything entry', () => {
    expect(srtAllowedDomains({ mode: 'unrestricted' }), 'development hosts').toEqual(expect.arrayContaining([...DEVELOPMENT_HOSTS]));
  });
});

describe('buildToolSrtSettings', () => {
  it('denies reads for each path in both spellings, since Seatbelt matches resolved paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-deny-'));
    try {
      mkdirSync(join(dir, 'data'));
      const link = join(dir, 'link');
      symlinkSync(dir, link);
      const settings = buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: false, extraDenyRead: [join(link, 'data'), '/does/not/exist'] });
      expect(new Set(settings.filesystem.denyRead), 'the link spelling, the resolved spelling and a path that does not exist').toEqual(new Set([join(link, 'data'), join(realpathSync(dir), 'data'), '/does/not/exist']));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies nothing without entries and allows no host for network none', () => {
    const settings = buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: false });
    expect([settings.filesystem.denyRead, settings.network.allowedDomains], 'no deny entries and no hosts').toEqual([[], []]);
  });

  it('allows loopback binding, which srt pairs with connections to every loopback port, only when the program needs it', () => {
    expect(buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: false }).network.allowLocalBinding, 'a program without loopback binding').toBe(false);
    expect(buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'development', loopback: false }).network.allowLocalBinding, 'the development hosts do not open loopback').toBe(false);
    expect(buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: true }).network.allowLocalBinding, 'a program that binds a loopback port').toBe(true);
  });
});

it('covers missing session directories in both spellings of a linked ancestor', () => {
  const root = mkdtempSync(join(tmpdir(), 'srt-session-names-'));
  try {
    const actual = join(realpathSync(root), 'actual');
    const alias = join(root, 'alias');
    mkdirSync(actual);
    symlinkSync(actual, alias);
    const sessionDirectory = join(alias, 'sessions', 'own');
    const fs = settingsFor({ ...base, sessionDirectory }).filesystem;
    expect(fs.denyRead).toEqual(expect.arrayContaining([join(alias, 'session[s]'), join(actual, 'session[s]')]));
    expect(fs.allowRead).toEqual(expect.arrayContaining([sessionDirectory, join(actual, 'sessions/own')]));
    expect(settingsFor({ ...base, sessionDirectory, extraDenyRead: [actual] }).filesystem.allowRead).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('emits supported saved denials and preserves rejected allowances for runtime validation', () => {
  const settings = settingsFor({ ...base, network: { mode: 'allowlist', allow: [{ host: 'internal' }, { host: '*.com' }, { host: 'EXAMPLE.COM.' }], deny: ['internal', '*.com', 'PRIVATE.EXAMPLE.COM.', 'invalid.example.com..'] } });
  expect(settings.network.deniedDomains).toEqual(['private.example.com']);
  expect(settings.network.allowedDomains).toEqual(expect.arrayContaining(['internal', '*.com', 'example.com']));
});

it('denies a directory whose own name holds a bracket, and keeps the entry as a pattern too', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bracket-denial-')));
  try {
    const named = join(dir, '[WIP] secrets');
    mkdirSync(named);
    expect(settingsFor({ ...base, extraDenyRead: [named] }).filesystem.denyRead).toEqual([named, join(dir, '[[]WIP] secrets')]);
    expect(settingsFor({ ...base, extraDenyRead: [`${named}/**`] }).filesystem.denyRead, 'the same directory with a trailing /**').toEqual([`${named}/**`, join(dir, '[[]WIP] secrets')]);
    const check = buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: false, extraDenyRead: [`${named}/**`] });
    expect(check.filesystem.denyRead, 'the same for a check').toEqual([`${named}/**`, join(dir, '[[]WIP] secrets')]);
    for (const pattern of [`${dir}/**`, join(dir, '[b] none', '**')]) expect(settingsFor({ ...base, extraDenyRead: [pattern] }).filesystem.denyRead, pattern).toEqual([pattern]);
    const link = join(dir, 'link');
    symlinkSync(named, link);
    expect(settingsFor({ ...base, extraDenyRead: [`${link}/**`] }).filesystem.denyRead, 'a link to it with a trailing /**').toEqual([`${link}/**`, join(dir, '[WIP] secrets', '**'), link, join(dir, '[[]WIP] secrets')]);
    const absent = join(dir, '[a]*.pem');
    expect(settingsFor({ ...base, extraDenyRead: [absent] }).filesystem.denyRead, 'a pattern that names no existing place').toEqual([absent]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('denies a literal link target whose name contains wildcard characters for sessions and checks', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'literal-denial-')));
  try {
    const target = join(dir, 'vault*[?]');
    const link = join(dir, 'link');
    mkdirSync(target);
    symlinkSync(target, link);
    const escaped = join(dir, 'vault[*][[][?]]');
    const ownProfile = settingsFor({ ...base, extraDenyRead: [link], profilesDirectory: dir, profileDirectory: target });
    expect(ownProfile.filesystem.allowRead).toEqual([]);
    const beside = join(dir, 'vault-beside');
    expect(settingsFor({ ...base, extraDenyRead: [link], profilesDirectory: dir, profileDirectory: beside }).filesystem.allowRead, 'a profile that only the pattern reading of the name covers').toEqual([beside]);
    const session = settingsFor({ ...base, extraDenyRead: [link] });
    const check = buildToolSrtSettings({ appState, directories: checkDirectories(['/work']), network: 'none', loopback: false, extraDenyRead: [link] });
    for (const settings of [session, check]) {
      expect(settings.filesystem.denyRead).toEqual([link, escaped]);
      expect(settings.filesystem.denyRead).not.toContain(target);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
