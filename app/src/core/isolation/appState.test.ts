import { mkdirSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { refuseAppState, refusedSessionDirectory, touchesDirectory } from './appState';
import { caseInsensitiveVolume } from './caseProbe';
import { GUARDED, launchDirectories, type GuardedKind } from './launchDirectories';
import { IsolationError } from './types';

let base: string;
let appRoot: string;
let profile: string;
let inbox: string;

beforeEach(() => {
  base = tempDir('app-state');
  appRoot = join(base, 'support', 'app');
  profile = join(appRoot, 'profiles', 'p1');
  inbox = join(profile, 'data', 'session-events', 's1');
  for (const directory of [inbox, join(profile, 'claude'), join(base, 'work', 'sub')]) mkdirSync(directory, { recursive: true });
});
afterEach(removeTempDirs);

const refusal = (path: string, own: readonly string[] = [], what: GuardedKind = GUARDED.work, suspectLink?: () => string | undefined): IsolationError | undefined => {
  try {
    refuseAppState({ appRoot, directories: launchDirectories([{ path, what }]), own, suspectLink });
    return undefined;
  } catch (error) {
    if (error instanceof IsolationError) return error;
    throw error;
  }
};

describe('touchesDirectory', () => {
  it('is true at, above and below the directory', () => {
    expect(touchesDirectory(appRoot, appRoot), 'the directory itself').toBe(true);
    expect(touchesDirectory(join(base, 'support'), appRoot), 'its parent').toBe(true);
    expect(touchesDirectory('/', appRoot), 'the root of the volume').toBe(true);
    expect(touchesDirectory(join(profile, 'data'), appRoot), 'a directory below it').toBe(true);
    expect(touchesDirectory(join(appRoot, 'not', 'there'), appRoot), 'a missing directory below it').toBe(true);
  });

  it('is true for the mount of the data volume, the directories above it and the same place below it', () => {
    for (const path of ['/System/Volumes/Data', '/System/Volumes', '/System']) expect(touchesDirectory(path, appRoot), path).toBe(true);
    expect(touchesDirectory(join('/System/Volumes/Data', profile), appRoot), 'a directory below the app data, named on the data volume').toBe(true);
    expect(touchesDirectory(join('/System/Volumes/Data', base, 'work'), appRoot), 'a sibling tree, named on the data volume').toBe(false);
    expect(touchesDirectory('/System/Library', appRoot), 'a directory of the system beside the mount').toBe(false);
  });

  it('is false beside the directory, also when the name starts the same', () => {
    expect(touchesDirectory(join(base, 'work'), appRoot), 'a sibling tree').toBe(false);
    expect(touchesDirectory(`${appRoot}-other`, appRoot), 'a name that starts with the name of the directory').toBe(false);
    expect(touchesDirectory(join(base, 'support', 'ap'), appRoot), 'a name that the name of the directory starts with').toBe(false);
  });

  it('follows links in the path and in the directory', () => {
    symlinkSync(profile, join(base, 'work', 'link'));
    symlinkSync(appRoot, join(base, 'alias'));
    expect(touchesDirectory(join(base, 'work', 'link'), appRoot), 'a link into the directory').toBe(true);
    expect(touchesDirectory(join(base, 'work', 'link', 'data'), appRoot), 'a path through that link').toBe(true);
    expect(touchesDirectory(join(realpathSync(base), 'support'), join(base, 'alias')), 'the real parent of a directory given as a link').toBe(true);
  });

  it('is true for a link inside the directory that leads out of it', () => {
    symlinkSync(join(base, 'work'), join(appRoot, 'out'));
    expect(touchesDirectory(join(appRoot, 'out'), appRoot), 'the link by its name').toBe(true);
  });

  it('follows a link that a path names after a `..`, read as text', () => {
    mkdirSync(join(base, 'elsewhere', 'deep'), { recursive: true });
    symlinkSync(join(base, 'elsewhere', 'deep'), join(base, 'work', 'out'));
    symlinkSync(profile, join(base, 'work', 'in'));
    expect(touchesDirectory(`${join(base, 'work', 'out')}/../in`, appRoot), 'the link beside the first one').toBe(true);
  });

  it('reads a `..` after a link both as text and through the link', () => {
    symlinkSync(join(profile, 'data'), join(base, 'work', 'link'));
    expect(touchesDirectory(`${join(base, 'work', 'link')}/..`, appRoot), 'the parent of the link target').toBe(true);
    symlinkSync(join(base, 'work', 'sub'), join(appRoot, 'out'));
    expect(touchesDirectory(`${join(appRoot, 'out')}/..`, appRoot), 'the parent of the link as text').toBe(true);
  });

  it.runIf(caseInsensitiveVolume())('ignores the letter case where the volume does', () => {
    expect(touchesDirectory(join(base, 'SUPPORT'), appRoot), 'the parent in capitals').toBe(true);
    expect(touchesDirectory(join(base, 'support', 'APP', 'Profiles'), appRoot), 'a directory below it in capitals').toBe(true);
  });
});

describe('refusedSessionDirectory', () => {
  it('refuses a directory in the app data without asking for the provider', () => {
    const confined = vi.fn(() => true);
    expect(refusedSessionDirectory(appRoot, appRoot, confined), 'the app data').toBe('inside');
    expect(refusedSessionDirectory(join(profile, 'data'), appRoot, confined), 'a directory below it').toBe('inside');
    symlinkSync(profile, join(base, 'work', 'link'));
    expect(refusedSessionDirectory(join(base, 'work', 'link'), appRoot, confined), 'a link that leads there').toBe('inside');
    expect(confined, 'questions about the provider').not.toHaveBeenCalled();
  });

  it('refuses a directory above the app data only for a provider that confines writes', () => {
    for (const cwd of [base, '/', '/System/Volumes/Data', '/System/Volumes', '/System']) {
      expect(refusedSessionDirectory(cwd, appRoot, () => true), `${cwd} with a sandbox`).toBe('holds');
      expect(refusedSessionDirectory(cwd, appRoot, () => false), `${cwd} without a sandbox`).toBeUndefined();
    }
  });

  it('takes a directory beside the app data under every provider', () => {
    const confined = vi.fn(() => true);
    expect(refusedSessionDirectory(join(base, 'work'), appRoot, confined), 'a sibling tree').toBeUndefined();
    expect(confined, 'questions about the provider').not.toHaveBeenCalled();
  });
});

describe('refuseAppState', () => {
  it('refuses a directory that touches the app data and names its kind, with the path as the detail', () => {
    const error = refusal(join(base, 'support'));
    expect(error, 'a parent of the app data').toMatchObject({ code: 'failed', detail: join(base, 'support') });
    expect(error?.message, 'the kind of the directory').toMatch(/^the working directory /);
    expect(error?.message, 'no path in the reason').not.toContain(base);
  });

  it('says what to do about each kind of directory', () => {
    const wayOut = (what: GuardedKind, path = profile): string | undefined => refusal(path, [], what)?.message.split('; ')[1];
    expect(wayOut(GUARDED.work), 'a working directory').toBe('start the session in another directory');
    expect(wayOut(GUARDED.inbox), 'an inbox').toBe('start a new session');
    expect(wayOut(GUARDED.extra), 'an entry of extraWritePaths').toBe('remove the entry from extraWritePaths, or name a directory that does not hold that data');
    expect(wayOut(GUARDED.temp), 'the temporary directory of the CLI').toBe('move the data of the app out of it');
    expect(wayOut(GUARDED.check), 'a directory of a check').toBe('move the task base, where the checks work, out of the data of the app');
    expect(wayOut(GUARDED.claude), 'a Claude directory').toBe('name another directory as the Claude directory of the profile');
  });

  it('tells the user of a Claude directory that is a link to name the directory that it leads to, also one that lies beside the app data', () => {
    const claude = join(profile, 'claude');
    renameSync(claude, join(base, 'volume'));
    symlinkSync(join(base, 'volume'), claude);
    const error = refusal(claude, [claude], GUARDED.claude, () => join(realpathSync(profile), 'claude'));
    expect(error, 'the link in the app data').toMatchObject({ detail: claude, message: expect.stringMatching(/^the Claude directory of the profile holds the data of the app, .*; remove the link, or name the directory that it leads to as the Claude directory of the profile$/) });
  });

  it('names the link when an agent could have made it, and says to remove it', () => {
    const link = join(base, 'work', 'link');
    symlinkSync(profile, link);
    for (const what of [GUARDED.work, GUARDED.extra, GUARDED.claude]) {
      const error = refusal(join(link, 'data'), [], what, () => link);
      expect(error?.message, what).toBe(`${what} goes through a link that an agent could have made, and the link leads to the data of the app, which a sandboxed agent could change, so the launch was refused; remove the link`);
      expect(error?.detail, 'the path, the link and its end').toBe(`${join(link, 'data')} goes through the link ${link} to ${join(realpathSync(profile), 'data')}`);
    }
  });

  it('accepts a directory beside the app data', () => {
    expect(refusal(join(base, 'work')), 'a workspace elsewhere').toBeUndefined();
  });

  it('checks every directory of the launch', () => {
    expect(() => refuseAppState({ appRoot, directories: launchDirectories([{ path: join(base, 'work'), what: GUARDED.work }, { path: profile, what: GUARDED.extra }]), own: [] }), 'the second of two directories').toThrow(/^an entry of extraWritePaths /);
  });

  it('accepts exactly the directories the app makes for the agent', () => {
    expect(refusal(inbox, [inbox]), 'the inbox of the launch').toBeUndefined();
    expect(refusal(join(realpathSync(base), 'support', 'app', 'profiles', 'p1', 'claude'), [join(profile, 'claude')]), 'the Claude directory in its real spelling').toBeUndefined();
    expect(refusal(join(profile, 'data', 'session-events', 'later'), [join(profile, 'data', 'session-events', 'later')]), 'an inbox that does not exist yet').toBeUndefined();
    expect(refusal(join(inbox, 'deeper'), [inbox]), 'a directory below the inbox').toBeInstanceOf(IsolationError);
    expect(refusal(join(profile, 'data', 'session-events'), [inbox]), 'the directory of all inboxes').toBeInstanceOf(IsolationError);
    expect(refusal(join(profile, 'data', 'session-events', 's2'), [inbox]), 'the inbox of another session').toBeInstanceOf(IsolationError);
  });

  it('recognises an own directory whose parent is spelled through a link, on either side', () => {
    symlinkSync(join(base, 'support'), join(base, 'alias'));
    const alias = join(base, 'alias', 'app', 'profiles', 'p1', 'claude');
    expect(refusal(alias, [join(profile, 'claude')]), 'the directory through the link').toBeUndefined();
    expect(refusal(join(profile, 'claude'), [alias]), 'the own directory through the link').toBeUndefined();
  });

  it('refuses an own directory that an agent replaced with a link', () => {
    renameSync(inbox, join(base, 'work', 'moved'));
    symlinkSync(profile, inbox);
    expect(refusal(inbox, [inbox]), 'the inbox as a link to the profile').toBeInstanceOf(IsolationError);
    symlinkSync(join(profile, 'claude'), join(base, 'work', 'link'));
    expect(refusal(join(base, 'work', 'link'), [join(profile, 'claude')]), 'a link that leads to an own directory').toBeInstanceOf(IsolationError);
  });
});
