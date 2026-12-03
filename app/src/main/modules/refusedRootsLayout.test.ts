import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { refusedFileNoteTarget, refusedMountRoot } from '../../core/mounts/index';
import { defaultSettings, profilePaths, type ProfileDefinition } from '../../core/profile/index';
import { buildRefusedRootsLayout, otherProfilesClaudeDirs, realPathOf } from './refusedRootsLayout';

let base: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'layout-')));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function sources() {
  const home = join(base, 'home');
  const appRoot = join(home, 'Library', 'Application Support', 'Agide');
  const dataDir = join(appRoot, 'profiles', 'work', 'data');
  const logs = join(home, 'Library', 'Logs', 'Agide');
  for (const dir of [appRoot, dataDir, logs, join(home, '.ssh'), join(home, '.claude'), join(home, 'vault')]) mkdirSync(dir, { recursive: true });
  return { home, appRoot, dataDir, protectedReadDirs: [logs], claudeConfigDirs: [] as string[] };
}

describe('realPathOf', () => {
  it('resolves links in the existing part and keeps the rest of a path that does not exist yet', () => {
    mkdirSync(join(base, 'real'));
    symlinkSync(join(base, 'real'), join(base, 'alias'));
    expect(realPathOf(join(base, 'alias')), 'a link to a directory').toBe(join(base, 'real'));
    expect(realPathOf(join(base, 'alias', 'notes')), 'a path below a link that is not there yet').toBe(join(base, 'real', 'notes'));
    expect(realPathOf('/'), 'the root of the disk').toBe('/');
  });
});

describe('buildRefusedRootsLayout', () => {
  it('lists the app root, the logs, the Claude configuration and the credential places as real paths, with the home directory and the notes directory', () => {
    const s = sources();
    const layout = buildRefusedRootsLayout(s);
    expect(layout.home, 'the home directory').toBe(s.home);
    expect(layout.protectedPaths, 'app data, logs, the default Claude configuration and credentials').toEqual(
      expect.arrayContaining([s.appRoot, s.protectedReadDirs[0], join(s.home, '.claude'), join(s.home, '.claude.json'), join(s.home, '.ssh'), join(s.home, '.aws')]),
    );
    expect(layout.fileNoteDirs, 'the notes directory of the profile').toEqual([join(s.dataDir, 'notes')]);
  });

  it('refuses the Claude directories of the profiles that have their own, and the default login\'s configuration as well', () => {
    const s = sources();
    mkdirSync(join(base, 'other-claude'));
    mkdirSync(join(base, 'third-claude'));
    writeFileSync(join(s.home, '.claude.json'), '{}');
    const layout = buildRefusedRootsLayout({ ...s, claudeConfigDirs: [join(base, 'other-claude'), join(base, 'third-claude')] });
    expect(layout.protectedPaths, 'every profile\'s directory').toEqual(expect.arrayContaining([join(base, 'other-claude'), join(base, 'third-claude')]));
    expect(refusedMountRoot(join(s.home, '.claude'), layout)?.reason, 'the default login\'s directory').toBe('protected');
    expect(refusedMountRoot(join(s.home, '.claude.json'), layout)?.reason, 'the default login\'s configuration file').toBe('protected');
  });

  it('refuses mounts of those places through a link and allows a vault and the notes directory for file notes', () => {
    const s = sources();
    symlinkSync(s.appRoot, join(base, 'app-alias'));
    const layout = buildRefusedRootsLayout(s);
    expect(refusedMountRoot(realPathOf(join(base, 'app-alias')), layout)?.reason, 'the app root through a link').toBe('protected');
    expect(refusedMountRoot(join(s.home, 'vault'), layout), 'a vault in the home directory').toBeUndefined();
    expect(refusedMountRoot(s.home, layout)?.reason, 'the home directory itself').toBe('home');
    expect(refusedFileNoteTarget(join(s.dataDir, 'notes', 'a.md'), layout), 'a file note in the notes directory').toBeUndefined();
    expect(refusedFileNoteTarget(join(s.dataDir, 'settings.json'), layout)?.reason, 'another file of the profile').toBe('protected');
  });
});

describe('otherProfilesClaudeDirs', () => {
  it('reads the Claude directory of every other profile from its settings and skips the own profile, the default login and a broken file', () => {
    const appRoot = join(base, 'root');
    const write = (id: string, text: string): void => {
      const path = profilePaths(appRoot, id).settings;
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, text);
    };
    write('own', JSON.stringify(defaultSettings({ isDefaultProfile: false, claudeConfigDir: join(base, 'own-claude') })));
    write('work', JSON.stringify(defaultSettings({ isDefaultProfile: false, claudeConfigDir: join(base, 'work-claude') })));
    write('default', JSON.stringify(defaultSettings({ isDefaultProfile: true, claudeConfigDir: join(base, 'unused') })));
    write('broken', '{ not json');
    const store = { list: (): ProfileDefinition[] => ['own', 'work', 'default', 'broken', 'gone'].map((id) => ({ schema: 1, id, name: id, colour: '#000000', createdAt: '' })) };
    expect(otherProfilesClaudeDirs(appRoot, store, 'own'), 'the other profile with its own directory').toEqual([join(base, 'work-claude')]);
  });
});
