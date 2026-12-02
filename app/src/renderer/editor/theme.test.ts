import { describe, expect, it } from 'vitest';
import { TOKEN_KEYS } from '../../core/theme/tokens';
import { MONACO_COLOUR_SOURCES, monacoBase, monacoColours, monacoThemeId, themeTokens } from './theme';

describe('the Monaco colour table', () => {
  it('names only tokens of 0035', () => {
    for (const token of themeTokens()) expect(TOKEN_KEYS, `${token} is a token`).toContain(token);
  });

  it('is resolved through a reader and a mixer, with no colour literal of its own', () => {
    const colours = monacoColours((token) => `<${token}>`, (a, b, percent) => `mix(${a},${b},${String(percent)})`);
    expect(colours['editor.background'], 'the content surface').toBe('<surface.content>');
    expect(colours['diffEditor.insertedTextBackground'], 'inserted text is a mix of the background and the foreground').toBe('mix(<success.bg>,<success.fg>,20)');
    expect(colours['diffEditor.removedTextBackground'], 'removed text likewise').toBe('mix(<danger.bg>,<danger.fg>,20)');
    expect(Object.keys(colours), 'every colour of the table').toEqual(Object.keys(MONACO_COLOUR_SOURCES));
    expect(JSON.stringify(MONACO_COLOUR_SOURCES), 'no hex colour in the table').not.toMatch(/#[0-9a-f]{3,8}\b/iu);
  });

  it('names the theme by id and scheme and picks the base theme by scheme', () => {
    expect(monacoThemeId('ocean', 'dark'), 'id').toBe('agide-ocean-dark');
    expect([monacoBase('light'), monacoBase('dark')], 'bases').toEqual(['vs', 'vs-dark']);
  });
});
