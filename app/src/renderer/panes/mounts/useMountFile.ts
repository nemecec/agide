import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { api } from '../../api';
import { dirtyOf, initialDocument, reduceDocument, type DocumentState } from '../notes/documentBuffer';
import { readMounted, writeMounted } from './mountApi';

export interface MountFile {
  readonly state: DocumentState;
  /** Why the file does not open, when the read was refused: the guard's reason and the message. */
  readonly refusal: { readonly reason: string | undefined; readonly message: string } | undefined;
  edit(text: string): void;
  save(): Promise<void>;
  reload(): void;
  keepMine(): void;
}

interface Unsaved {
  readonly base: string;
  readonly text: string;
  readonly version: string;
}

/** The edits of files that were left without being stored (a conflict, a read-only mount, a failed write), by mount and path. */
const unsaved = new Map<string, Unsaved>();
const keyOf = (mountId: string, path: string): string => `${mountId}\u0000${path}`;

/** Forgets the kept edits; for tests. */
export function resetUnsavedMountText(): void {
  unsaved.clear();
}

/**
 * One text file of a mount in the view: its text in a buffer, its SHA-256 as the version, reloaded when the app reports that the file
 * changed (silently while the buffer is clean, through the conflict banner when it is not) and saved on the user's request, with the
 * hash it read, and when the file is left (another file is picked, or the pane closes) as long as the mount is read-write. A file that
 * could not be stored when it was left (the hash check refused it, the mount is read-only) keeps the user's text: it comes back with
 * the file, merged with the text on disk or behind the conflict banner. The parent keys the component by mount and path.
 */
export function useMountFile(mountId: string, path: string, writable: boolean): MountFile {
  const [state, dispatch] = useReducer(reduceDocument, initialDocument);
  const [refusal, setRefusal] = useState<MountFile['refusal']>();
  const latest = useRef(state);
  latest.current = state;
  const writableNow = useRef(writable);
  writableNow.current = writable;

  useEffect(() => {
    let live = true;
    void readMounted(mountId, path).then((result) => {
      if (!live) return;
      if (result.ok) {
        const kept = unsaved.get(keyOf(mountId, path));
        unsaved.delete(keyOf(mountId, path));
        if (kept === undefined) dispatch({ type: 'loaded', text: result.value.text, version: result.value.sha256 });
        else {
          // The kept edits are the buffer over the text they started from; the text on disk now meets them as another writer's change.
          dispatch({ type: 'loaded', text: kept.base, version: kept.version });
          dispatch({ type: 'edit', text: kept.text });
          dispatch({ type: 'remote', text: result.value.text, version: result.value.sha256, by: 'disk' });
        }
      } else {
        setRefusal({ reason: result.reason, message: result.message });
        dispatch({ type: 'failed', message: result.message });
      }
    });
    let chain: Promise<void> = Promise.resolve();
    const off = api().subscribe((event) => {
      if (event.type !== 'mount.file_changed' || event.mountId !== mountId || event.path !== path) return;
      chain = chain.then(async () => {
        const result = await readMounted(mountId, path);
        if (live && result.ok) dispatch({ type: 'remote', text: result.value.text, version: result.value.sha256, by: 'disk' });
      });
    });
    /** Stores the buffer on the way out when the mount allows it, else keeps it for the next time the file opens. */
    const leave = async (current: DocumentState): Promise<void> => {
      if (!dirtyOf(current)) return;
      // Kept first, so that a file opened again before the write ends finds the text; a stored text takes the entry away again.
      const key = keyOf(mountId, path);
      const kept: Unsaved = { base: current.base, text: current.buffer, version: current.version as string };
      unsaved.set(key, kept);
      const mayWrite = writableNow.current && current.conflict === undefined && !current.saving;
      if (mayWrite && (await writeMounted(mountId, path, current.buffer, current.version as string)).ok && unsaved.get(key) === kept) unsaved.delete(key);
    };
    return () => {
      live = false;
      off();
      void leave(latest.current);
    };
  }, [mountId, path]);

  const save = useCallback(async (): Promise<void> => {
    const current = latest.current;
    if (!writableNow.current || current.status !== 'ready' || current.saving || current.conflict !== undefined || !dirtyOf(current)) return;
    const text = current.buffer;
    dispatch({ type: 'saving' });
    const result = await writeMounted(mountId, path, text, current.version as string);
    if (result.ok) {
      dispatch({ type: 'saved', text, version: result.value.sha256 });
      return;
    }
    if (result.code !== 'conflict' && result.code !== 'refused') {
      dispatch({ type: 'save_failed', message: result.message });
      return;
    }
    // The file changed since it was read: its text goes into the banner, or into the buffer when it is the text the user holds.
    const disk = await readMounted(mountId, path);
    if (!disk.ok || disk.value.sha256 === current.version) dispatch({ type: 'save_failed', message: result.message });
    else if (disk.value.text === text) dispatch({ type: 'remote', text, version: disk.value.sha256, by: 'disk' });
    else dispatch({ type: 'conflict', theirs: disk.value.text, version: disk.value.sha256, by: 'disk' });
  }, [mountId, path]);

  const edit = useCallback((text: string): void => dispatch({ type: 'edit', text }), []);
  const reload = useCallback((): void => {
    const conflict = latest.current.conflict;
    if (conflict !== undefined) dispatch({ type: 'loaded', text: conflict.theirs, version: conflict.version });
  }, []);
  const keepMine = useCallback((): void => {
    if (latest.current.conflict === undefined) return;
    const action = { type: 'keep_mine' } as const;
    dispatch(action);
    // The save reads the state of the last render; the choice must be in it already.
    latest.current = reduceDocument(latest.current, action);
    void save();
  }, [save]);
  return { state, refusal, edit, save, reload, keepMine };
}
