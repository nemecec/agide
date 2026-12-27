import { describe, expect, it } from 'vitest';
import { readVsix } from './vsix';
import { ZipError } from './zip';
import { buildZip } from './zipFixture';

const manifest = (themes: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ name: 'sample', publisher: 'acme', version: '1.2.3', license: 'MIT', contributes: { themes }, ...extra });

describe('readVsix', () => {
  it('reads the manifest, the listed theme files and the license file', () => {
    const bytes = buildZip([
      { name: 'extension/package.json', data: manifest([{ label: 'Sample Dark', uiTheme: 'vs-dark', path: './themes/dark.json' }]) },
      { name: 'extension/themes/dark.json', data: '{"colors": {}}' },
      { name: 'extension/LICENSE.txt', data: 'MIT License\n\nCopyright (c) 2024 Acme\n' },
    ]);
    const pkg = readVsix(bytes);
    expect(pkg.extension, 'publisher.name').toBe('acme.sample');
    expect(pkg.version, 'version').toBe('1.2.3');
    expect(pkg.themes, 'one theme with its label and uiTheme').toEqual([{ label: 'Sample Dark', uiTheme: 'vs-dark', text: '{"colors": {}}' }]);
    expect(pkg.license?.file, 'license file name').toBe('LICENSE.txt');
  });

  it('opens no entry that the manifest does not name, and none outside extension/', () => {
    const bytes = buildZip([
      { name: 'extension/package.json', data: manifest([{ label: 'Escape', path: '../../etc/theme.json' }, { label: 'Absolute', path: '/etc/theme.json' }, { label: 'Missing', path: './nothing.json' }]) },
      { name: 'extension/dist/extension.js', data: 'throw new Error("code must not run")' },
      { name: 'extension/themes/unlisted.json', data: '{"colors": {}}' },
    ]);
    expect(readVsix(bytes).themes, 'no theme is read').toEqual([]);
  });

  it('skips a listed file that is not a JSON file', () => {
    const bytes = buildZip([{ name: 'extension/package.json', data: manifest([{ label: 'Script', path: './dist/extension.js' }]) }, { name: 'extension/dist/extension.js', data: 'x' }]);
    expect(readVsix(bytes).themes, 'a script is not a theme').toEqual([]);
  });

  it('refuses a package without a manifest', () => {
    expect(() => readVsix(buildZip([{ name: 'extension/readme.md', data: 'x' }])), 'missing manifest').toThrow(ZipError);
  });
});

it('offers no theme whose path leaves the extension, even when the archive holds an entry with that name', () => {
  const bytes = buildZip([
    { name: 'extension/package.json', data: manifest([{ label: 'Outside', path: '../outside.json' }]) },
    { name: 'extension/../outside.json', data: '{"colors":{}}' },
  ]);
  expect(() => readVsix(bytes), 'the package with an escaping entry is refused').toThrow(ZipError);
});

it('opens at most forty of the themes that a package lists', () => {
  const themes = Array.from({ length: 41 }, (_, index) => ({ label: `Theme ${String(index)}`, path: `themes/${String(index)}.json` }));
  const bytes = buildZip([
    { name: 'extension/package.json', data: manifest(themes) },
    ...themes.map((theme, index) => ({ name: `extension/${theme.path}`, data: '{}', badCrc: index === 40 })),
  ]);
  const pkg = readVsix(bytes);
  expect(pkg.themes.map((theme) => theme.label), 'the damaged entry after them is not opened').toEqual(themes.slice(0, 40).map((theme) => theme.label));
  expect(pkg.listed, 'the number that the package lists').toBe(41);
});

it('leaves out a license file above its size limit', () => {
  const pack = (data: string): Buffer => buildZip([{ name: 'extension/package.json', data: manifest([]) }, { name: 'extension/LICENSE', data }]);
  expect(readVsix(pack('x'.repeat(64 * 1024))).license?.file, 'at the limit').toBe('LICENSE');
  expect(readVsix(pack('x'.repeat(64 * 1024 + 1))).license, 'above the limit').toBeUndefined();
});

it.each(['themes/dark.json', '/themes/dark.json', './/themes/./dark.json', '\\themes\\dark.json'])('takes the path %s from the folder of the extension, as VS Code does', (path) => {
  const bytes = buildZip([
    { name: 'extension/package.json', data: manifest([{ label: 'Dark', path }]) },
    { name: 'extension/themes/dark.json', data: '{}' },
  ]);
  expect(readVsix(bytes).themes.map((theme) => theme.label), 'the theme is offered').toEqual(['Dark']);
});
