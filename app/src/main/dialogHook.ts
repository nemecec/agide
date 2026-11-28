import type { Desktop } from './context';

/**
 * The dialogs and Finder of a quiet desktop (hidden end-to-end runs) for notes and mounts (0044 section 4.4): nothing is
 * shown, and the test decides what each dialog answers. `main/desktop.ts` installs the state under this key when it is quiet
 * and uses `desktop` for the four methods; the end-to-end specs read and fill it through `app.evaluate`.
 */
export const QUIET_DIALOGS_KEY = '__agideDialogs';

export type DialogKind = 'save' | 'mount' | 'open';

export interface QuietDialogsState {
  /** The paths the next dialogs answer with, in the order the dialogs open; a dialog with no answer left is cancelled. */
  readonly answers: (string | undefined)[];
  /** Every dialog that opened, in order, with the arguments of the save dialog. */
  readonly calls: { readonly dialog: DialogKind; readonly defaultDir?: string; readonly defaultName?: string }[];
  /** Every path `revealInFinder` was asked to show. */
  readonly reveals: string[];
}

export type QuietDialogMethods = Required<Pick<Desktop, 'chooseSavePath' | 'chooseMountPath' | 'chooseOpenFile' | 'revealInFinder'>>;

export function createQuietDialogs(): { readonly state: QuietDialogsState; readonly desktop: QuietDialogMethods } {
  const state: QuietDialogsState = { answers: [], calls: [], reveals: [] };
  const next = (): Promise<string | undefined> => Promise.resolve(state.answers.shift());
  return {
    state,
    desktop: {
      chooseSavePath: (defaultDir, defaultName) => {
        state.calls.push({ dialog: 'save', defaultDir, defaultName });
        return next();
      },
      chooseMountPath: () => {
        state.calls.push({ dialog: 'mount' });
        return next();
      },
      chooseOpenFile: () => {
        state.calls.push({ dialog: 'open' });
        return next();
      },
      revealInFinder: (path) => {
        state.reveals.push(path);
      },
    },
  };
}
