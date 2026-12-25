import { chmodSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { caseInsensitiveVolume } from './caseProbe';
import { checkDirectories, folded, followPath, formsOf, GUARDED, isLink, launchDirectories, refuseReplaced, type GuardedKind } from './launchDirectories';
import { IsolationError } from './types';

/** What happens between the last link that is read and the real path of the end. */
const race = vi.hoisted(() => ({ before: undefined as (() => void) | undefined }));
vi.mock('./hostLaunch', async (original) => {
  const actual = await original<typeof import('./hostLaunch')>();
  return {
    ...actual,
    realForms: (path: string) => {
      race.before?.();
      return actual.realForms(path);
    },
  };
});

/** The fixture as the test names it, which on macOS is behind the link `/var`, and its real path. */
let base: string;
let real: string;

beforeEach(() => {
  base = tempDir('launch-directories');
  real = realpathSync(base);
  mkdirSync(join(base, 'work', 'sub'), { recursive: true });
  mkdirSync(join(base, 'other', 'deep'), { recursive: true });
});
afterEach(() => {
  race.before = undefined;
  removeTempDirs();
});

const link = (target: string, ...name: string[]): string => {
  symlinkSync(target, join(base, ...name));
  return join(base, ...name);
};
/** The links below the fixture, without those of the system above it. */
const linksOf = (path: string): string[] => (followPath(path)?.links ?? []).map(({ place }) => place).filter((place) => place.startsWith(`${real}/`));
const endOf = (path: string): string | undefined => followPath(path)?.real.at(-1);

describe('followPath', () => {
  it('names the real path of a directory, also when it does not exist, and no link on a way without one', () => {
    expect([endOf(join(base, 'work', 'sub')), linksOf(join(base, 'work', 'sub'))], 'a directory').toEqual([join(real, 'work', 'sub'), []]);
    expect(endOf(join(base, 'work', 'not', 'there')), 'a missing directory lies where it would be made').toBe(join(real, 'work', 'not', 'there'));
    writeFileSync(join(base, 'file'), '');
    expect(endOf(join(base, 'file', 'below')), 'a path below a file').toBe(join(real, 'file', 'below'));
    expect(followPath('/'), 'the root').toEqual({ path: '/', links: [], place: '/', real: ['/'] });
    expect(endOf(relative(process.cwd(), join(real, 'work'))), 'a relative path').toBe(join(real, 'work'));
  });

  it('names every link on the way by where it lies, in the order of the way, also a link in the target of a link', () => {
    link(join(base, 'other'), 'work', 'out');
    link(join('..', 'work', 'out', 'deep'), 'other', 'hop');
    const path = join(link(join(base, 'other'), 'entry'), 'hop', 'new');
    expect(followPath(path)?.path, 'the path as it was given').toBe(path);
    expect(linksOf(path), 'the entry, the hop behind it and the link in the target of the hop').toEqual([join(real, 'entry'), join(real, 'other', 'hop'), join(real, 'work', 'out')]);
    expect(endOf(path), 'the end').toBe(join(real, 'other', 'deep', 'new'));
  });

  it('follows a link whose target does not exist', () => {
    const dangling = link(join(base, 'gone', 'far'), 'work', 'dangling');
    expect([linksOf(dangling), endOf(dangling)], 'the link and the place it names').toEqual([[join(real, 'work', 'dangling')], join(real, 'gone', 'far')]);
  });

  it('reads a `..` after a link as the parent of its target, as the system does', () => {
    link(join(base, 'other', 'deep'), 'work', 'out');
    expect(endOf(`${join(base, 'work', 'out')}/../new`), 'beside the target, not beside the link').toBe(join(real, 'other', 'new'));
  });

  it('says where each link leads, without what the path names behind it', () => {
    link(join(base, 'work'), 'near');
    link(join(base, 'near', 'sub'), 'far');
    const ends = (followPath(join(base, 'far', 'new'))?.links ?? []).filter(({ place }) => place.startsWith(`${real}/`));
    expect(ends, 'the link and the one in its target').toEqual([
      { place: join(real, 'far'), real: [join(real, 'work', 'sub')] },
      { place: join(real, 'near'), real: [join(real, 'work')] },
    ]);
  });

  it('tells a path that is a link from one behind a link', () => {
    const out = link(join(base, 'other'), 'work', 'out');
    const is = (path: string): boolean => isLink(followPath(path)!);
    expect([is(out), is(`${out}/`), is(join(out, 'deep')), is(join(base, 'work'))], 'the link, with a slash, below it, a directory').toEqual([true, true, false, false]);
    expect(followPath(out)?.place, 'where the link lies').toBe(join(real, 'work', 'out'));
  });

  it('has no end for a loop and for more links than the system follows', () => {
    link(join(base, 'b'), 'a');
    link(join(base, 'a'), 'b');
    expect(followPath(join(base, 'a')), 'a loop').toBeUndefined();
    const above = followPath(base)!.links.length;
    for (let index = 0; index < 33; index++) symlinkSync(index === 0 ? join(real, 'work') : join(real, `chain-${index - 1}`), join(real, `chain-${index}`));
    const chain = (length: number): string | undefined => followPath(join(real, `chain-${length - 1}`))?.real.at(-1);
    expect([chain(32), chain(33)], 'thirty-two links and one more').toEqual([join(real, 'work'), undefined]);
    expect(above, 'the fixture itself lies behind few links').toBeLessThan(5);
  });

  it.skipIf(process.getuid?.() === 0)('has no end behind a directory that the app may not search', () => {
    const closed = join(base, 'closed');
    mkdirSync(join(closed, 'inner'), { recursive: true });
    chmodSync(closed, 0o000);
    expect(followPath(join(closed, 'inner', 'x')), 'the links there cannot be seen').toBeUndefined();
    chmodSync(closed, 0o700);
    expect(endOf(join(closed, 'inner', 'x')), 'once the app may').toBe(join(real, 'closed', 'inner', 'x'));
  });

  it('has no end when a link takes the place of the directory after its way was read', () => {
    race.before = () => {
      race.before = undefined;
      symlinkSync(join(real, 'other'), join(real, 'work', 'later'));
    };
    expect(followPath(join(base, 'work', 'later')), 'the end is another place than the way').toBeUndefined();
    expect(endOf(join(base, 'work', 'later')), 'the next look sees the link').toBe(join(real, 'other'));
  });

  it.runIf(caseInsensitiveVolume())('names a directory as the volume spells it, which is no other place', () => {
    expect(endOf(join(base, 'WORK', 'Sub')), 'the spelling of the volume').toBe(join(real, 'work', 'sub'));
  });
});

describe('formsOf', () => {
  it('holds the path as it was given, the place of the link and its end, and no text of a path with a `..`, which names another place', () => {
    const near = link(join(base, 'other', 'deep'), 'near');
    const forms = (path: string): string[] => formsOf(followPath(path)!);
    expect(new Set(forms(near)), 'a link').toEqual(new Set([near, join(real, 'near'), join(real, 'other', 'deep')]));
    expect(new Set(forms(join(near, 'new'))), 'a directory behind a link').toEqual(new Set([join(near, 'new'), join(real, 'other', 'deep', 'new')]));
    expect(forms(`${near}/../work`), 'the parent of the end of the link').toEqual([join(real, 'other', 'work')]);
    expect(forms(relative(process.cwd(), join(base, 'work'))), 'a relative path').toContain(join(real, 'work'));
  });
});

describe('folded', () => {
  it('takes two spellings of one place for the same: letter case, Unicode form, `ß` and the data volume', () => {
    expect(folded('/Users/U/Código'.normalize('NFD')), 'case and form').toBe(folded('/users/u/código'));
    expect(folded('/x/Straße'), 'one name on a volume that ignores the case').toBe(folded('/X/STRASSE'));
    expect(folded('/system/volumes/data/Users/u'), 'the prefix of the data volume').toBe(folded('/Users/u'));
    expect(folded('/a/b'), 'two places').not.toBe(folded('/a/c'));
  });
});

describe('launchDirectories', () => {
  it('keeps the words of each directory and refuses one that has no end, with its path as the detail', () => {
    const looped = link('loop', 'loop');
    expect(launchDirectories([{ path: join(base, 'work'), what: 'the working directory' }]).map(({ what, real: end }) => [what, end.at(-1)]), 'a directory').toEqual([['the working directory', join(real, 'work')]]);
    let failure: unknown;
    try {
      launchDirectories([{ path: join(base, 'work'), what: 'the working directory' }, { path: looped, what: 'an entry of extraWritePaths' }]);
    } catch (error) {
      failure = error;
    }
    expect(failure, 'an isolation error').toBeInstanceOf(IsolationError);
    expect(failure, 'the kind, the cause and the way out').toMatchObject({ code: 'failed', message: 'an entry of extraWritePaths could not be followed to one place: its links form a loop, change or lie where the app may not read, so the launch was refused; remove the link, or let the app read the directories above it', detail: looped });
  });
});

describe('refuseReplaced', () => {
  it('refuses a link in the place of a directory that the app or the CLI makes, wherever it leads, and no other link', () => {
    link(join(base, 'work'), 'checkout');
    const inside = join(real, 'checkout');
    const outcome = (what: GuardedKind, path: string): string => {
      try {
        refuseReplaced(launchDirectories([{ path: join(base, 'other'), what }, { path, what }]));
        return 'passes';
      } catch (error) {
        return `${(error as IsolationError).message} | ${(error as IsolationError).detail}`;
      }
    };
    const detail = `${inside} is a link to ${join(real, 'work')}`;
    expect(outcome('a directory of the check', inside), 'a checkout').toBe(`a directory of the check is a link, and the app makes it as a directory, so the launch was refused; run the check again, and when it is refused again, take out of its setup command what makes the link | ${detail}`);
    expect(outcome('the hook inbox', inside), 'an inbox').toBe(`the hook inbox is a link, and the app makes it as a directory, so the launch was refused; start a new session | ${detail}`);
    expect(outcome('the temporary directory of the Claude CLI', inside), 'the temporary directory of the CLI').toBe(`the temporary directory of the Claude CLI is a link, and the CLI makes it as a directory, so the launch was refused; remove the link, and the CLI makes the directory again | ${detail}`);
    for (const what of [GUARDED.work, GUARDED.claude, GUARDED.extra]) expect(outcome(what, inside), `${what} is the choice of the user`).toBe('passes');
    expect(outcome('a directory of the check', join(inside, 'sub')), 'a directory behind a link').toBe('passes');
    expect(checkDirectories([inside]).map(({ what }) => what), 'the words for a check').toEqual(['a directory of the check']);
  });
});
