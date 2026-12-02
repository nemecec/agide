import { describe, expect, it } from 'vitest';
import editorMain from '../../../node_modules/monaco-editor/esm/vs/editor/editor.main.js?raw';
import modulesSource from './monacoModules.ts?raw';
import { MONACO_EXCLUSIONS, MONACO_STYLESHEETS } from './monacoExclusions';

const IMPORT_LINE = /^import (?:[^']*from )?'([^']+)';/gmu;
const specifiers = (source: string): string[] => [...source.matchAll(IMPORT_LINE)].map((match) => match[1] ?? '');

/** A path of `editor.main.js`, which lives in `vs/editor`, as the package's export map names it. */
function packagePath(specifier: string): string {
  const parts = ['editor'];
  for (const part of specifier.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.') parts.push(part);
  }
  return `monaco-editor/${parts.join('/')}`;
}

const mainImports = specifiers(editorMain);
const ours = specifiers(modulesSource);
const isStylesheet = (specifier: string): boolean => specifier.endsWith('.css');
const isExcluded = (specifier: string): boolean => MONACO_EXCLUSIONS.some((exclusion) => specifier.includes(exclusion.match));

describe('the curated imports of Monaco', () => {
  it('keep every contribution of editor.main.js that is not on the table of exclusions', () => {
    const wanted = mainImports.filter((specifier) => !isStylesheet(specifier) && !isExcluded(specifier)).map(packagePath);
    const missing = wanted.filter((specifier) => !ours.includes(specifier));
    expect(missing, 'contributions of editor.main.js that monacoModules.ts does not import (an upgrade added or moved them)').toEqual([]);
  });

  it('import nothing that editor.main.js does not have, and keep the JSON mode', () => {
    const known = new Set(mainImports.map(packagePath));
    const extra = ours.filter((specifier) => !isStylesheet(specifier) && !known.has(specifier));
    expect(extra, 'imports that editor.main.js does not name').toEqual([]);
    expect(ours, 'the JSON mode with its worker').toContain('monaco-editor/languages/features/json/register.js');
  });

  it('leave out the language services, the command palette and the language server client', () => {
    for (const exclusion of MONACO_EXCLUSIONS) {
      expect(mainImports.concat(editorMain.split('\n')).some((line) => line.includes(exclusion.match)), `${exclusion.match} is still part of editor.main.js (${exclusion.reason})`).toBe(true);
      expect(ours.filter((specifier) => specifier.includes(exclusion.match)), `monacoModules.ts imports ${exclusion.match}`).toEqual([]);
    }
    expect(modulesSource.replace(/\/\*[\s\S]*?\*\//gu, ''), 'the lsp export is not re-exported').not.toMatch(/\blsp\b/u);
  });

  it('register the Monarch definition of every language that editor.main.js registers', () => {
    const definitions = mainImports.filter((specifier) => specifier.includes('languages/definitions/')).map(packagePath);
    expect(definitions.length, 'definitions found in editor.main.js').toBeGreaterThan(0);
    expect(definitions.filter((specifier) => !ours.includes(specifier)), 'definitions not registered').toEqual([]);
  });

  it('load the codicon stylesheets the way editor.main.js orders them, by a path into the package', () => {
    const sheets = ours.filter(isStylesheet);
    expect(sheets.map((sheet) => sheet.split('/').slice(-3).join('/')), 'the two stylesheets').toEqual(MONACO_STYLESHEETS);
    expect(ours.findIndex(isStylesheet), 'the font comes before the contributions that use it').toBe(0);
    expect(ours.at(-1), 'the modifiers come last').toBe(sheets.at(-1));
  });

  it('export the editor API', () => {
    expect(modulesSource, 'the namespace of the editor API').toContain("export * from 'monaco-editor/editor/editor.api.js';");
  });
});
