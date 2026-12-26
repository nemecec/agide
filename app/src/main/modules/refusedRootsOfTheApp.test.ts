import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { refusedMountRoot } from '../../core/mounts/index';
import { defaultSettings, profilePaths, type ProfileDefinition, type ProfileService } from '../../core/profile/index';
import type { ModuleContext } from '../context';
import { layoutOf } from './refusedRootsLayout';

let base: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'app-roots-')));
  vi.stubEnv('HOME', join(base, 'home'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

const dir = (...parts: string[]): string => {
  const path = join(base, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};

it('refuses mounts of the places the running profile, the other profiles and the app use, and follows a Claude directory that changes', () => {
  const appRoot = dir('app');
  const dataDir = dir('app', 'profiles', 'own', 'data');
  const logs = dir('logs');
  const vault = dir('home', 'vault');
  const [ownClaude, laterClaude, workClaude] = [dir('own-claude'), dir('later-claude'), dir('work-claude')];
  const workSettings = profilePaths(appRoot, 'work').settings;
  mkdirSync(join(workSettings, '..'), { recursive: true });
  writeFileSync(workSettings, JSON.stringify(defaultSettings({ isDefaultProfile: false, claudeConfigDir: workClaude })));
  let settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: ownClaude });
  const store = { list: (): ProfileDefinition[] => ['own', 'work'].map((id) => ({ schema: 1, id, name: id, colour: '#000000', createdAt: '' })) };
  const profile = { id: 'own', store, settings: () => settings } as unknown as ProfileService;
  const layout = layoutOf({ dataDir, protectedReadDirs: [logs], profile: { root: appRoot } } as unknown as ModuleContext, profile);
  const reason = (path: string): string | undefined => refusedMountRoot(path, layout())?.reason;

  expect(reason(dir('app', 'registry')), 'a directory of the app beside the data of the profile').toBe('protected');
  expect(reason(logs), 'the logs').toBe('protected');
  expect(reason(ownClaude), 'the Claude directory of the running profile').toBe('protected');
  expect(reason(workClaude), 'the Claude directory of another profile').toBe('protected');
  expect(reason(join(base, 'home')), 'the home directory').toBe('home');
  expect(reason(vault), 'a folder of the user').toBeUndefined();
  expect(reason(laterClaude), 'a directory no profile uses').toBeUndefined();
  settings = defaultSettings({ isDefaultProfile: false, claudeConfigDir: laterClaude });
  expect(reason(laterClaude), 'the directory the profile was changed to').toBe('protected');
  expect(layout().fileNoteDirs, 'the notes directory of the profile').toEqual([join(dataDir, 'notes')]);
});
