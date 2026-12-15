import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ANTHROPIC_HOSTS, buildSrtSettings, buildToolSrtSettings, claudeTempDir, DEVELOPMENT_HOSTS, srtAllowedDomains } from './srtSettings';

const base = { writeDirs: ['/work/project'], claudeConfigDir: '/data/claude', network: { mode: 'unrestricted' } as const, home: '/home/u', uid: 501, platform: 'darwin' as const };

describe('buildSrtSettings', () => {
  it('sets the keys the TUI and the loopback MCP server need', () => {
    const settings = buildSrtSettings(base);
    expect(settings.allowPty, 'pseudo-terminal ioctls allowed').toBe(true);
    expect(settings.network.allowLocalBinding, 'loopback allowed for the app MCP server').toBe(true);
  });

  it('allows writes to the workspace, the Claude directory and the CLI temp directory of the platform', () => {
    const { allowWrite } = buildSrtSettings(base).filesystem;
    expect(allowWrite, 'write paths').toEqual(expect.arrayContaining(['/work/project', '/data/claude', '/private/tmp/claude-501']));
    expect(buildSrtSettings({ ...base, platform: 'linux' }).filesystem.allowWrite, 'Linux temp directory').toContain('/tmp/claude-501');
    expect(claudeTempDir(7, 'darwin'), 'macOS temp directory').toBe('/private/tmp/claude-7');
  });

  it('writes the profile Claude directory only, and the default login files only when the profile has none', () => {
    expect(buildSrtSettings(base).filesystem.allowWrite, 'profile directory excludes the user files').not.toContain('/home/u/.claude.json');
    const cliDefault = buildSrtSettings({ ...base, claudeConfigDir: undefined }).filesystem.allowWrite;
    expect(cliDefault, 'CLI default login files').toEqual(expect.arrayContaining(['/home/u/.claude', '/home/u/.claude.json']));
  });

  it('denies writes to the settings, instructions, commands, agents, skills and plugins of the Claude directory', () => {
    const { denyWrite, allowWrite } = buildSrtSettings(base).filesystem;
    expect(denyWrite, 'protected entries of the profile directory').toEqual(
      expect.arrayContaining(['/data/claude/settings.json', '/data/claude/settings.local.json', '/data/claude/CLAUDE.md', '/data/claude/commands', '/data/claude/agents', '/data/claude/skills', '/data/claude/plugins', '/data/claude/hooks']),
    );
    expect(allowWrite, 'the directory itself stays writable for transcripts').toContain('/data/claude');
    expect(denyWrite, 'transcripts are not denied').not.toContain('/data/claude/projects');
    expect(buildSrtSettings({ ...base, claudeConfigDir: undefined }).filesystem.denyWrite, 'default directory of the user').toEqual(expect.arrayContaining(['/home/u/.claude/settings.json', '/home/u/.claude/CLAUDE.md']));
  });

  it('adds extra write and deny-read paths and leaves reads open otherwise', () => {
    const { filesystem } = buildSrtSettings({ ...base, extraWritePaths: ['/cache'], extraDenyRead: ['/secrets'] });
    expect(filesystem.allowWrite, 'extra write path').toContain('/cache');
    expect(filesystem.denyRead, 'extra deny-read path').toEqual(['/secrets']);
    expect(buildSrtSettings(base).filesystem.denyRead, 'no deny-read by default').toEqual([]);
  });

  it('denies reading the profile database and its journal files, in both spellings of their directory, and nothing else of the data directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-database-'));
    try {
      const { denyRead } = buildSrtSettings({ ...base, profileDatabase: join(dir, 'app.db') }).filesystem;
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
      const { denyRead } = buildSrtSettings({ ...base, profileDatabase: join(dir, 'profiles', 'p1', 'data', 'app.db'), profilesDirectory: join(dir, 'profiles') }).filesystem;
      const patterns = (root: string): string[] => ['app.db', 'app.db-wal', 'app.db-shm', 'app.db-journal'].map((name) => join(root, 'profiles', '*', 'data', name));
      expect(denyRead, 'a pattern for each file of a database of any profile, under the spelling given and under the real directory').toEqual(expect.arrayContaining([...patterns(dir), ...patterns(realpathSync(dir))]));
      expect(buildSrtSettings({ ...base, profilesDirectory: join(dir, 'profiles') }).filesystem.denyRead, 'imports are protected without a database name').toEqual(expect.arrayContaining([join(dir, 'imports')]));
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
      const { denyRead, allowRead } = buildSrtSettings({ ...base, profileDatabase: join(own, 'data', 'app.db'), profilesDirectory: profiles, profileDirectory: own }).filesystem;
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
      return { own, profiles, filesystem: buildSrtSettings({ ...base, extraDenyRead, profileDatabase: join(own, 'data', 'app.db'), profilesDirectory: profiles, profileDirectory: own }).filesystem };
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
          const direct = buildSrtSettings({ ...base, extraDenyRead: [alias], profilesDirectory: join(dir, 'profiles'), profileDirectory: own }).filesystem.allowRead;
          const reversed = buildSrtSettings({ ...base, extraDenyRead: [dir], profilesDirectory: join(alias, 'profiles'), profileDirectory: aliasedOwn }).filesystem.allowRead;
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
          const direct = buildSrtSettings({ ...base, extraDenyRead: [`${alias}/profiles/*`], profilesDirectory: join(dir, 'profiles'), profileDirectory: join(dir, 'profiles', 'work') }).filesystem.allowRead;
          const reversed = buildSrtSettings({ ...base, extraDenyRead: [`${dir}/profiles/*`], profilesDirectory: join(alias, 'profiles'), profileDirectory: join(alias, 'profiles', 'work') }).filesystem.allowRead;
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
        const filesystem = buildSrtSettings({ ...input, extraDenyRead: [hostile] }).filesystem;
        expect(Date.now() - started, `${hostile} is not matched: it takes no time`).toBeLessThan(500);
        expect(filesystem.allowRead, `a doubt about what ${hostile} covers drops the allowance`).toEqual([]);
      }
      const three = buildSrtSettings({ ...input, extraDenyRead: [`${above}/*a*a*q`] }).filesystem;
      expect(three.allowRead, 'a pattern with three runs is matched, and this one does not reach the own directory').toEqual([deep]);
    });

    describe('with an own directory whose names hold bracket spans that spell no set', () => {
      const own = '/data/Li[z-a]b/ag[b-a*]ide/profiles/w[z-a*]k';
      const allowRead = (entry: string): readonly string[] => buildSrtSettings({ ...base, extraDenyRead: [entry], profilesDirectory: dirname(own), profileDirectory: own }).filesystem.allowRead;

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
    expect([buildSrtSettings({ ...base, profilesDirectory: profiles }).filesystem.denyRead.includes(profiles), buildSrtSettings({ ...base, profilesDirectory: profiles }).filesystem.allowRead], 'without the own directory: nothing denied, nothing allowed').toEqual([false, []]);
    expect([buildSrtSettings({ ...base, profileDirectory: join(profiles, 'a') }).filesystem.denyRead, buildSrtSettings({ ...base, profileDirectory: join(profiles, 'a') }).filesystem.allowRead], 'without the profiles directory: nothing').toEqual([[], []]);
  });

  it('denies reading the lock directory of the machine, in both spellings, for a session of any profile, and not the paths beside it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'srt-coord-'));
    const root = join(dir, 'root');
    mkdirSync(join(root, 'coord'), { recursive: true });
    try {
      const lockDirectory = join(root, 'coord');
      const sessionOf = (profileId: string): readonly string[] =>
        buildSrtSettings({ ...base, profileDatabase: join(root, 'profiles', profileId, 'data', 'app.db'), profilesDirectory: join(root, 'profiles'), machineLockDirectory: lockDirectory }).filesystem.denyRead;
      for (const profileId of ['default', 'work']) {
        expect(sessionOf(profileId), `the lock directory for a session of profile ${profileId}`).toEqual(expect.arrayContaining([lockDirectory, join(realpathSync(root), 'coord')]));
      }
      const beside = [join(root, 'coord-notes'), join(root, 'registry'), root];
      expect(beside.filter((path) => sessionOf('default').includes(path)), 'no path beside the lock directory and not the app root').toEqual([]);
      expect(buildSrtSettings(base).filesystem.denyRead, 'nothing without the directory').toEqual([]);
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
      const { denyRead } = buildSrtSettings({ ...base, machineLockDirectory: join(linked, 'coord') }).filesystem;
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
      const fs = buildSrtSettings({ ...base, profilesDirectory: join(alias, 'profiles'), extraWritePaths: [root] }).filesystem;
      const paths = [join(alias, 'imports'), join(realpathSync(root), 'imports')];
      expect(fs.denyRead, 'import history is private').toEqual(expect.arrayContaining(paths));
      expect(fs.denyWrite, 'jobs and places are protected').toEqual(expect.arrayContaining(paths));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('allows the resolved form of a workspace that is a link, because Seatbelt matches resolved paths', () => {
    const { allowWrite } = buildSrtSettings({ ...base, writeDirs: ['/tmp'] }).filesystem;
    expect(allowWrite, 'tmp and its target').toEqual(expect.arrayContaining(['/tmp', '/private/tmp']));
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
      const settings = buildToolSrtSettings({ writeDirs: ['/work'], network: 'none', loopback: false, extraDenyRead: [join(link, 'data'), '/does/not/exist'] });
      expect(new Set(settings.filesystem.denyRead), 'the link spelling, the resolved spelling and a path that does not exist').toEqual(new Set([join(link, 'data'), join(realpathSync(dir), 'data'), '/does/not/exist']));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('denies nothing without entries and allows no host for network none', () => {
    const settings = buildToolSrtSettings({ writeDirs: ['/work'], network: 'none', loopback: false });
    expect([settings.filesystem.denyRead, settings.network.allowedDomains], 'no deny entries and no hosts').toEqual([[], []]);
  });

  it('allows loopback binding, which srt pairs with connections to every loopback port, only when the program needs it', () => {
    expect(buildToolSrtSettings({ writeDirs: ['/work'], network: 'none', loopback: false }).network.allowLocalBinding, 'a program without loopback binding').toBe(false);
    expect(buildToolSrtSettings({ writeDirs: ['/work'], network: 'development', loopback: false }).network.allowLocalBinding, 'the development hosts do not open loopback').toBe(false);
    expect(buildToolSrtSettings({ writeDirs: ['/work'], network: 'none', loopback: true }).network.allowLocalBinding, 'a program that binds a loopback port').toBe(true);
  });
});
