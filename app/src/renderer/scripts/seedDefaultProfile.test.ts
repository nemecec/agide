import { describe, expect, it } from 'vitest';
import { defaultSettings, profileDefinitionSchema, profileSettingsSchema } from '../../core/profile/schemas';

/**
 * The helper that the scripts use to write the default profile of a root before they start the app. The script is plain
 * JavaScript that the command line runs; the test loads it by URL, and reaches the file system by a module name held in a
 * variable, so the typecheck of the renderer needs no node types.
 */
interface Seed {
  DEFAULT_PROFILE_SETTINGS: unknown;
  defaultProfileDefinition(): unknown;
  seedDefaultProfile(root: string): boolean;
}
interface Fs {
  mkdtempSync(prefix: string): string;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, text: string): void;
  statSync(path: string): { mode: number };
  existsSync(path: string): boolean;
  rmSync(path: string, options: { recursive: boolean; force: boolean }): void;
}
const seed = (await import(/* @vite-ignore */ new URL('../../../scripts/lib/seedDefaultProfile.mjs', import.meta.url).href)) as Seed;
const moduleNames = { fs: 'node:fs', os: 'node:os' };
const fs = (await import(/* @vite-ignore */ moduleNames.fs)) as Fs;
const os = (await import(/* @vite-ignore */ moduleNames.os)) as { tmpdir(): string };

const withRoot = (run: (root: string) => void): void => {
  const root = fs.mkdtempSync(`${os.tmpdir()}/agide-seed-test-`);
  try {
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};
const read = (root: string, name: string): unknown => JSON.parse(fs.readFileSync(`${root}/profiles/default/${name}`, 'utf8'));

describe('the default profile that the scripts write', () => {
  it('parses with the real settings schema and equals the default settings of a profile that shares the CLI login', () => {
    const parsed = profileSettingsSchema.safeParse(seed.DEFAULT_PROFILE_SETTINGS);
    expect(parsed.success, 'the settings schema accepts the literal').toBe(true);
    expect(parsed.data, 'the default settings of the shared-login profile').toEqual(defaultSettings({ isDefaultProfile: true, claudeConfigDir: '' }));
    expect(profileDefinitionSchema.safeParse(seed.defaultProfileDefinition()).success, 'the definition schema accepts the literal').toBe(true);
  });

  it('writes the settings and the definition under profiles/default, and both parse with the real schemas', () =>
    withRoot((root) => {
      expect(seed.seedDefaultProfile(root), 'written').toBe(true);
      expect(profileSettingsSchema.safeParse(read(root, 'settings.json')).data, 'the file holds the shared-login settings').toEqual(defaultSettings({ isDefaultProfile: true, claudeConfigDir: '' }));
      expect(profileDefinitionSchema.safeParse(read(root, 'profile.json')).success, 'the definition file parses').toBe(true);
      expect(fs.existsSync(`${root}/profiles/default/data`), 'the data folder is there').toBe(true);
    }));

  it('writes private files and keeps a profile that is already there', () =>
    withRoot((root) => {
      seed.seedDefaultProfile(root);
      const settingsFile = `${root}/profiles/default/settings.json`;
      expect((fs.statSync(settingsFile).mode & 0o777).toString(8), 'the settings file is private').toBe('600');
      fs.writeFileSync(settingsFile, '{"kept":true}');
      expect(seed.seedDefaultProfile(root), 'nothing written the second time').toBe(false);
      expect(fs.readFileSync(settingsFile, 'utf8'), 'the file stays as it was').toBe('{"kept":true}');
    }));
});
