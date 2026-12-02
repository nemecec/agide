import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileEntry, FileRootRef } from '../../../core/files/types';
import { listDirectory } from './fileApi';

export type DirectoryState =
  | { readonly status: 'loading'; readonly entries: readonly FileEntry[]; readonly truncated: false }
  | { readonly status: 'ready'; readonly entries: readonly FileEntry[]; readonly truncated: boolean }
  | { readonly status: 'error'; readonly entries: readonly FileEntry[]; readonly truncated: false; readonly message: string };

const LOADING: DirectoryState = { status: 'loading', entries: [], truncated: false };

/** The listing of one directory of a root. It loads again when the directory or the switch changes and when `reload` is called; an older answer never replaces a newer one. */
export function useDirectory(root: FileRootRef | undefined, directory: string, showHidden: boolean): DirectoryState & { readonly reload: () => void } {
  const [state, setState] = useState<DirectoryState>(LOADING);
  const [tick, setTick] = useState(0);
  const latest = useRef(0);
  const rootKey = root === undefined ? '' : JSON.stringify(root);

  useEffect(() => {
    if (root === undefined) return undefined;
    const mine = ++latest.current;
    setState(LOADING);
    void listDirectory(root, directory, showHidden).then((result) => {
      if (mine !== latest.current) return;
      setState(result.ok ? { status: 'ready', entries: result.value.entries, truncated: result.value.truncated } : { status: 'error', entries: [], truncated: false, message: result.failure.message });
    });
    return () => {
      latest.current += 1;
    };
    // The root is compared by value through its key; the object itself changes with every render of the pane.
  }, [rootKey, directory, showHidden, tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { ...state, reload };
}
