import type { FileEntry, FileRootRef } from '../../../core/files/types';

export interface FileBrowserProps {
  readonly root: FileRootRef;
  /** The directory shown, relative to the root; '' is the root. */
  readonly directory: string;
  readonly entries: readonly FileEntry[];
  readonly showHidden: boolean;
  onOpenFile(path: string): void;
  onOpenDirectory(path: string): void;
  onShowHidden(show: boolean): void;
}

/** The listing of one directory of a root with the "Show hidden files" switch. Renders nothing until w-files builds it. */
export function FileBrowser(_props: FileBrowserProps) {
  return null;
}
