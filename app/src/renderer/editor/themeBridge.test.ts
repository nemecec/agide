// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { builtinTheme, DEFAULT_APPEARANCE, DEFAULT_THEME_ID, resolveTheme } from '../../core/theme/index';
import type { ThemeSnapshot } from '../theme/themeStore';
import { buildMonacoTheme, createTokenReader, installMonacoTheme } from './themeBridge';
import { MONACO_COLOUR_SOURCES } from './theme';

const read = (values: Record<string, string>) => (token: string): string | undefined => values[token];
const allTokens = (css: string): Record<string, string> => Object.fromEntries([...new Set(Object.values(MONACO_COLOUR_SOURCES).flatMap((source) => (typeof source === 'string' ? [source] : [...source.mix])))].map((token) => [token, css]));

function snapshot(dark: boolean): ThemeSnapshot {
  const theme = builtinTheme(DEFAULT_THEME_ID);
  if (!theme) throw new Error('no system theme');
  const message = { state: { ...DEFAULT_APPEARANCE, dark }, themeId: DEFAULT_THEME_ID };
  return { message, theme, reducedMotion: false, resolved: resolveTheme({ theme, appearance: message.state, reducedMotion: false }) };
}

describe('buildMonacoTheme', () => {
  it('builds the table from the colours the page draws, as eight hex digits', () => {
    const data = buildMonacoTheme('light', read({ ...allTokens('rgb(1, 2, 3)'), 'surface.content': 'rgb(255, 255, 255)', 'text.primary': 'rgb(0, 0, 0)' }));
    expect(data.colors['editor.background'], 'the content surface').toBe('#ffffffff');
    expect(data.colors['editor.foreground'], 'the primary text').toBe('#000000ff');
    expect(Object.keys(data.colors), 'every colour of the table').toEqual(Object.keys(MONACO_COLOUR_SOURCES));
    expect(Object.values(data.colors).every((value) => /^#[0-9a-f]{8}$/u.test(value)), 'no value but a resolved colour').toBe(true);
  });

  it('resolves the inserted and removed text colours as a fifth of the foreground in the background', () => {
    const data = buildMonacoTheme('light', read({ ...allTokens('rgb(0, 0, 0)'), 'success.bg': 'rgb(0, 0, 0)', 'success.fg': 'rgb(255, 255, 255)', 'danger.bg': 'rgb(255, 255, 255)', 'danger.fg': 'rgb(0, 0, 0)' }));
    expect(data.colors['diffEditor.insertedTextBackground'], 'a fifth of white in black').toBe('#333333ff');
    expect(data.colors['diffEditor.removedTextBackground'], 'a fifth of black in white').toBe('#ccccccff');
  });

  it('inherits the base theme of the scheme and brings no token rules of its own', () => {
    expect(buildMonacoTheme('light', read({})), 'light').toMatchObject({ base: 'vs', inherit: true, rules: [] });
    expect(buildMonacoTheme('dark', read({})), 'dark').toMatchObject({ base: 'vs-dark', inherit: true, rules: [] });
  });

  it('leaves a colour out when its token is missing or unreadable, so the base theme decides', () => {
    const data = buildMonacoTheme('dark', read({ ...allTokens('rgb(1, 2, 3)'), 'text.primary': 'not a colour', 'surface.content': '' }));
    expect(data.colors, 'an unreadable value').not.toHaveProperty('editor.foreground');
    expect(data.colors, 'an empty value').not.toHaveProperty('editor.background');
    expect(buildMonacoTheme('dark', read({ ...allTokens('rgb(1, 2, 3)'), 'success.fg': 'x' })).colors, 'a mix with a missing part').not.toHaveProperty('diffEditor.insertedTextBackground');
    expect(buildMonacoTheme('dark', read({})).colors, 'no tokens at all').toEqual({});
  });

  it('carries no CSS variable, which Monaco refuses', () => {
    const data = buildMonacoTheme('light', read(allTokens('rgb(1, 2, 3)')));
    expect(JSON.stringify(data), 'no var() in the theme').not.toContain('var(');
  });
});

describe('installMonacoTheme', () => {
  const api = () => ({ defineTheme: vi.fn(), setTheme: vi.fn() });

  it('defines the theme of the snapshot, sets it and defines it again at each change of the store', () => {
    const monaco = { editor: api() };
    let current = snapshot(false);
    let notify: () => void = () => undefined;
    const stop = vi.fn();
    const uninstall = installMonacoTheme(monaco, { document, snapshot: () => current, subscribe: (listener) => ((notify = listener), stop) });
    expect(monaco.editor.setTheme.mock.calls.at(-1)?.[0], 'the first theme').toBe('agide-system-light');
    current = snapshot(true);
    notify();
    expect(monaco.editor.defineTheme.mock.calls.at(-1)?.[0], 'defined again under the new scheme').toBe('agide-system-dark');
    expect(monaco.editor.defineTheme.mock.calls.at(-1)?.[1], 'a dark base').toMatchObject({ base: 'vs-dark' });
    expect(monaco.editor.setTheme.mock.calls.at(-1)?.[0], 'and set').toBe('agide-system-dark');
    uninstall();
    expect(stop, 'the subscription ends with the bridge').toHaveBeenCalled();
  });

  it('removes the probe element from the page when it is uninstalled', () => {
    const before = document.body.children.length;
    const uninstall = installMonacoTheme({ editor: api() }, { document, snapshot: () => snapshot(false), subscribe: () => () => undefined });
    expect(document.body.children.length, 'one hidden element while installed').toBe(before + 1);
    uninstall();
    expect(document.body.children.length, 'gone after').toBe(before);
  });
});

describe('createTokenReader', () => {
  it('reads the computed colour of an element that takes the token as its colour, and nothing for a variable the page lacks', () => {
    document.documentElement.style.setProperty('--agide-surface-content', '#abcdef');
    const view = document.defaultView as Window;
    const original = view.getComputedStyle.bind(view);
    const spy = vi.spyOn(view, 'getComputedStyle').mockImplementation((element: Element) => {
      const style = original(element);
      return element.tagName === 'SPAN' ? ({ color: 'rgb(171, 205, 239)' } as CSSStyleDeclaration) : style;
    });
    const reader = createTokenReader(document);
    expect(reader.read('surface.content'), 'the computed colour of the probe element').toBe('rgb(171, 205, 239)');
    expect(reader.read('surface.window'), 'a token the page has no variable for').toBeUndefined();
    const probe = document.body.lastElementChild as HTMLElement;
    expect(probe.style.color, 'the element took the variable').toBe('var(--agide-surface-content)');
    expect(probe.style.visibility, 'the element is hidden').toBe('hidden');
    reader.dispose();
    spy.mockRestore();
    document.documentElement.style.removeProperty('--agide-surface-content');
  });
});
