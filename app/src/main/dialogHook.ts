import type { DialogMethods } from '../core/mounts/desktopDialogs';

/** Hidden end-to-end runs queue dialog answers and inspect calls through this key. */
export const QUIET_DIALOGS_KEY = '__agideDialogs';

export type DialogKind = 'save' | 'mount' | 'open' | 'directory';

export interface QuietDialogsState {
  /** The paths the next dialogs answer with, in the order the dialogs open; a dialog with no answer left is cancelled. */
  readonly answers: (string | undefined)[];
  /** Every dialog that opened, in order, with the arguments of the save dialog. */
  readonly calls: { readonly dialog: DialogKind; readonly defaultDir?: string; readonly defaultName?: string }[];
  /** Every path `revealInFinder` was asked to show. */
  readonly reveals: string[];
}

export type QuietDialogMethods = DialogMethods;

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
      chooseDirectory: () => {
        state.calls.push({ dialog: 'directory' });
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
