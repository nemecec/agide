import { isAbsolute } from 'node:path';

/**
 * The dialogs and Finder of notes and mounts over the parts of Electron they use (0044 section 4.4), so `main/desktop.ts`
 * is a few lines of wiring and the options of each dialog are tested without Electron. The path a dialog answers stays in
 * main; the renderer never sends a path to a command.
 */

export interface SaveDialogOptions {
  readonly title: string;
  readonly defaultPath: string;
  readonly buttonLabel: string;
  readonly properties: readonly ('createDirectory' | 'showOverwriteConfirmation')[];
}

export interface OpenDialogOptions {
  readonly title: string;
  readonly buttonLabel: string;
  readonly properties: readonly ('openFile' | 'openDirectory')[];
}

export interface DialogApi<Window> {
  showSaveDialog(window: Window | undefined, options: SaveDialogOptions): Promise<{ readonly canceled: boolean; readonly filePath?: string }>;
  showOpenDialog(window: Window | undefined, options: OpenDialogOptions): Promise<{ readonly canceled: boolean; readonly filePaths: readonly string[] }>;
}

export interface DialogMethods {
  chooseSavePath(defaultDir: string, defaultName: string): Promise<string | undefined>;
  chooseDirectory(): Promise<string | undefined>;
  chooseMountPath(): Promise<string | undefined>;
  chooseOpenFile(): Promise<string | undefined>;
  revealInFinder(path: string): void;
}

/** `showItemInFolder` shows the entry in Finder and starts no program; it is the only way a mounted path reaches the system. */
export function createDialogMethods<Window>(dialog: DialogApi<Window>, finder: { showItemInFolder(path: string): void }, window: () => Window | undefined): DialogMethods {
  const open = async (options: OpenDialogOptions): Promise<string | undefined> => {
    const answer = await dialog.showOpenDialog(window(), options);
    return answer.canceled ? undefined : answer.filePaths[0];
  };
  return {
    chooseSavePath: async (defaultDir, defaultName) => {
      const answer = await dialog.showSaveDialog(window(), {
        title: 'Save note to a file',
        defaultPath: `${defaultDir.replace(/\/+$/u, '')}/${defaultName}`,
        buttonLabel: 'Save',
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      return answer.canceled ? undefined : answer.filePath;
    },
    // One dialog for a file or a directory: macOS lets the user pick either when both are allowed.
    chooseDirectory: () => open({ title: 'Choose a folder for session import', buttonLabel: 'Choose folder', properties: ['openDirectory'] }),
    chooseMountPath: () => open({ title: 'Mount a file or a folder', buttonLabel: 'Mount', properties: ['openFile', 'openDirectory'] }),
    chooseOpenFile: () => open({ title: 'Locate the file', buttonLabel: 'Locate', properties: ['openFile'] }),
    revealInFinder: (path) => {
      if (isAbsolute(path)) finder.showItemInFolder(path);
    },
  };
}
