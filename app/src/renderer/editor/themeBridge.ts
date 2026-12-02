import { cssName } from '../../core/theme/tokens';
import { subscribeTheme, themeSnapshot } from '../theme/themeContext';
import type { ThemeSnapshot } from '../theme/themeStore';
import { mixMonacoColours, parseCssColour, toMonacoColour } from './cssColour';
import { monacoBase, monacoColours, monacoThemeId } from './theme';
import type { Monaco } from './monacoLoader';
import type { editor } from 'monaco-editor/editor/editor.api.js';

/** Reads the computed CSS colour of a token, or undefined when the page has no such variable. */
export type TokenReader = (token: string) => string | undefined;

/** The theme definition of a scheme: the colour table of `theme.ts` resolved through `read`, `#rrggbbaa` values only. Tokens the page lacks leave their colour to the base theme. */
export function buildMonacoTheme(scheme: 'light' | 'dark', read: TokenReader): editor.IStandaloneThemeData {
  const resolved = (token: string): string => {
    const css = read(token);
    const colour = css === undefined ? undefined : parseCssColour(css);
    return colour === undefined ? '' : toMonacoColour(colour);
  };
  const colours = monacoColours(resolved, mixMonacoColours);
  return { base: monacoBase(scheme), inherit: true, rules: [], colors: Object.fromEntries(Object.entries(colours).filter(([, value]) => value !== '')) };
}

/**
 * A reader over the page: one hidden element takes `color: var(--agide-...)` and the computed colour is what the page draws,
 * `color-mix` tokens included. The element stays in the document so later reads cost no layout of their own.
 */
export function createTokenReader(doc: Document): { read: TokenReader; dispose(): void } {
  const probe = doc.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.position = 'fixed';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  doc.body.append(probe);
  const view = doc.defaultView;
  return {
    read: (token) => {
      const name = cssName(token);
      if (view === null || view.getComputedStyle(doc.documentElement).getPropertyValue(name).trim() === '') return undefined;
      probe.style.color = '';
      probe.style.color = `var(${name})`;
      return view.getComputedStyle(probe).color;
    },
    dispose: () => probe.remove(),
  };
}

export interface ThemeBridgeDeps {
  readonly document: Document;
  readonly snapshot: () => ThemeSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
}

const pageDeps = (): ThemeBridgeDeps => ({ document, snapshot: themeSnapshot, subscribe: subscribeTheme });

/**
 * Defines the Monaco theme of the current snapshot and follows the theme store: each change builds the theme again from the
 * resolved tokens and sets it, which restyles every editor of the page. Returns the function that stops following.
 */
export function installMonacoTheme(monaco: { readonly editor: Pick<Monaco['editor'], 'defineTheme' | 'setTheme'> }, deps: ThemeBridgeDeps = pageDeps()): () => void {
  const reader = createTokenReader(deps.document);
  const apply = (): void => {
    const { resolved } = deps.snapshot();
    const name = monacoThemeId(resolved.id, resolved.scheme);
    monaco.editor.defineTheme(name, buildMonacoTheme(resolved.scheme, reader.read));
    monaco.editor.setTheme(name);
  };
  apply();
  const stop = deps.subscribe(apply);
  return () => {
    stop();
    reader.dispose();
  };
}
