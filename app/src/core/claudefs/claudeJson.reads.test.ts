import { CommandRegistry } from '../commands/CommandRegistry';
import { registerThemeCommands } from '../theme/commands';
import type { ThemeService } from '../theme/service';
import { readProjectFacts } from '../review/capture/cacheTools';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { readOwnJsonObject } from './claudeJson';
import { isFolderTrusted } from '../tasks/claudeTrust';

vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), openSync: vi.fn((await original<typeof import('node:fs')>()).openSync), fstatSync: vi.fn((await original<typeof import('node:fs')>()).fstatSync) }));
afterEach(() => { vi.restoreAllMocks(); vi.mocked(fs.openSync).mockReset(); vi.mocked(fs.fstatSync).mockReset(); removeTempDirs(); });

it('opens a simulated special file without waiting and refuses its descriptor', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = fs.realpathSync(tempDir('own-json-special'));
  const path = join(root, '.claude.json');
  fs.writeFileSync(path, '{}');
  let special = -1;
  vi.mocked(fs.openSync).mockImplementation((name, flags, mode) => {
    if ((Number(flags) & fs.constants.O_DIRECTORY) === 0) {
      expect(Number(flags) & fs.constants.O_NONBLOCK).not.toBe(0);
      expect(Number(flags) & fs.constants.O_NOFOLLOW).not.toBe(0);
      special = actual.openSync(name, flags, mode);
      return special;
    }
    return actual.openSync(name, flags, mode);
  });
  vi.mocked(fs.fstatSync).mockImplementation(((fd: number, options?: { bigint?: boolean }) => {
    const info = actual.fstatSync(fd, options as { bigint: false });
    return fd === special ? { ...info, isFile: () => false } : info;
  }) as typeof fs.fstatSync);
  expect(readOwnJsonObject(path, 1024)).toEqual({ kind: 'unreadable' });
  expect(isFolderTrusted(root, path)).toBe(false);
  const registry = new CommandRegistry();
  registerThemeCommands(registry, {} as ThemeService);
  expect(await registry.invoke('theme_import', { path }, { kind: 'ui' })).toMatchObject({ ok: false, error: { message: 'the theme file cannot be read' } });
  fs.mkdirSync(join(root, 'gradle', 'wrapper'), { recursive: true });
  fs.writeFileSync(join(root, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'distributionUrl=https://example.test/gradle-8.0-bin.zip');
  expect((await readProjectFacts(root, [])).gradleDistribution).toBeUndefined();
});

it('refuses its own file with a malformed byte unless the caller accepts a replacement', () => {
  const path = join(fs.realpathSync(tempDir('own-json-malformed')), '.claude.json');
  fs.writeFileSync(path, Buffer.from('{"a":"\xff"}', 'latin1'));
  expect(readOwnJsonObject(path, 1024), 'a file that is written back').toEqual({ kind: 'unreadable' });
  expect(readOwnJsonObject(path, 1024, { replaceMalformed: true }), 'a file that is only read').toEqual({ kind: 'ok', value: { a: '\uFFFD' } });
});

it.each(['profile', 'Library/Mobile Documents/profile', 'network/profile'])('reads owned profile JSON in %s with hard links', (folder) => {
  const root = fs.realpathSync(tempDir('own-json-location'));
  const directory = join(root, folder);
  fs.mkdirSync(directory, { recursive: true });
  const file = join(directory, '.claude.json');
  fs.writeFileSync(file, '{"projects":{}}');
  fs.linkSync(file, join(root, 'backup'));
  expect(readOwnJsonObject(file, 1024)).toEqual({ kind: 'ok', value: { projects: {} } });
  const alias = join(root, 'alias');
  fs.symlinkSync(directory, alias);
  expect(readOwnJsonObject(join(alias, '.claude.json'), 1024)).toEqual({ kind: 'ok', value: { projects: {} } });
});
