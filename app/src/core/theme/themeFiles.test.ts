import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { builtinTheme } from './builtin/index';
import { ThemeService } from './service';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agide-theme-files-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const create = () => new ThemeService({ dataDir: dir, now: () => 123 });

it.each(['null', '[]', '{broken', JSON.stringify({ schema: 2, themeId: 'agide-dark' }), JSON.stringify({ schema: 1, themeId: 'absent-theme' })])(
  'shows System for the choice %s and leaves the file as it is',
  (text) => {
    writeFileSync(join(dir, 'appearance.json'), text);
    const service = create();
    expect([service.state().themeId, service.get().theme.id], 'the choice and its document').toEqual(['system', 'system']);
    expect(readFileSync(join(dir, 'appearance.json'), 'utf8'), 'the file').toBe(text);
  },
);

it('undoes to the preceding revision when the stored history is unordered', () => {
  const history = [
    { revision: 2, themeId: 'agide-dark', source: 'ui', at: 2 },
    { revision: 1, themeId: 'system', source: 'default', at: 1 },
    { revision: 3, themeId: 'agide-light', source: 'ui', at: 3 },
  ];
  writeFileSync(join(dir, 'appearance.json'), JSON.stringify({ schema: 1, themeId: 'agide-light', revision: 3, history }));
  expect(create().undo(), 'revision 2 comes before revision 3').toMatchObject({ themeId: 'agide-dark', revision: 4, restoredRevision: 2 });
});

it('reports a theme file with a bad value, another name or the id of a built-in theme, and offers none of them', () => {
  mkdirSync(join(dir, 'themes'));
  const write = (name: string, theme: unknown) => writeFileSync(join(dir, 'themes', name), JSON.stringify(theme));
  const mine = { schema: 1, id: 'my-theme', name: 'Mine', kind: 'dark', extends: 'agide-dark', tokens: { accent: '#123456' } };
  write('different-name.json', mine);
  write('invalid-theme.json', { ...mine, id: 'invalid-theme', tokens: { accent: 'invalid' } });
  write('agide-dark.json', { ...builtinTheme('agide-dark'), name: 'Override' });
  const service = create();
  expect(service.userThemeProblems().map((problem) => problem.file), 'every file is reported').toEqual(['agide-dark.json', 'different-name.json', 'invalid-theme.json']);
  expect(service.list().map((theme) => theme.name), 'none is offered').not.toEqual(expect.arrayContaining([expect.stringMatching(/Override|Mine/)]));
  expect(service.get('agide-dark').theme.name, 'the built-in theme stands').toBe('Agide Dark');
});
