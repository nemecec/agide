import { removeTempDirs } from '../fixtures/tempTrees';
afterEach(removeTempDirs);
import { afterEach, expect, it, vi } from 'vitest';
import { openSync, readFileSync } from 'node:fs';
import { profilePaths } from './paths';
import { defaultSettings } from './schemas';
import { writeToolFiles } from './toolFiles';
import { tempDir } from '../setup/copy/copyFixtures';
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, openSync: vi.fn(fs.openSync) };
});
it('retries a transient Git lock', () => {
  const paths = profilePaths(tempDir('retry'), 'default');
  const real = vi.mocked(openSync).getMockImplementation()!;
  let busy = true;
  vi.mocked(openSync).mockImplementation((...args) => {
    if (args[0] === paths.tools.gitconfig + '.lock' && busy) { busy = false; throw Object.assign(new Error('busy'), { code: 'EEXIST' }); }
    return real(...args);
  });
  try {
    writeToolFiles(defaultSettings({ isDefaultProfile: false, claudeConfigDir: '/profile/claude' }), paths);
    expect(readFileSync(paths.tools.gitconfig, 'utf8')).toContain('# END AGIDE');
  } finally { vi.mocked(openSync).mockImplementation(real); }
});
