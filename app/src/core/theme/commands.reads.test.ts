import { mkdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import { removeTempDirs, tempDir } from '../fixtures/tempTrees';
import { registerThemeCommands } from './commands';
import type { ThemeService } from './service';

afterEach(removeTempDirs);

it('gives the same error for missing, linked, oversized and nonregular imports', async () => {
  const root = realpathSync(tempDir('theme-reads'));
  const registry = new CommandRegistry();
  registerThemeCommands(registry, {} as ThemeService);
  writeFileSync(join(root, 'regular.json'), '{}');
  symlinkSync(join(root, 'regular.json'), join(root, 'linked.json'));
  mkdirSync(join(root, 'directory.json'));
  writeFileSync(join(root, 'large.json'), '');
  truncateSync(join(root, 'large.json'), 16 * 1024 * 1024 + 1);
  const results = await Promise.all(['missing.json', 'linked.json', 'directory.json', 'large.json'].map((name) => registry.invoke('theme_import', { path: join(root, name) }, { kind: 'ui' })));
  for (const result of results) expect(result).toEqual(results[0]);
  expect(results[0]).toMatchObject({ ok: false, error: { code: 'invalid_input', message: 'the theme file cannot be read' } });
});

it.each(['folder', 'linked folder'])('passes bytes from a regular import in a %s to the service', async (folder) => {
  const root = realpathSync(tempDir('theme-regular'));
  mkdirSync(join(root, 'folder'));
  symlinkSync(join(root, 'folder'), join(root, 'linked folder'));
  const path = join(root, folder, 'theme.json');
  writeFileSync(path, '{}');
  const importTheme = vi.fn((_input: unknown) => ({ ok: false, issues: [] }));
  const registry = new CommandRegistry();
  registerThemeCommands(registry, { importTheme } as unknown as ThemeService);
  await registry.invoke('theme_import', { path }, { kind: 'ui' });
  expect(importTheme.mock.calls[0]?.[0]).toMatchObject({ bytes: Buffer.from('{}') });
});
