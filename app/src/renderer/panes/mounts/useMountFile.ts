import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { bringsConflict, dirtyOf, initialDocument, reduceDocument, takeEdits, unsavedEditsOf, type DocumentState, type UnsavedEdits } from '../notes/documentBuffer';
import { createUnsavedTexts, useUnsavedState } from '../unsavedText';
import { readMounted, writeMounted } from './mountApi';

export interface MountFile {
  readonly state: DocumentState;
  /** Why the file does not open, when the read was refused: the guard's reason and the message. */
  readonly refusal: { readonly reason: string | undefined; readonly message: string } | undefined;
  edit(text: string): void;
  save(): Promise<void>;
  reload(): void;
  keepMine(): void;
  discard(): void;
}

/** The unsaved edits by mount and path. */
const unsaved = createUnsavedTexts<UnsavedEdits>(key => {
  const [mountId, path] = key.split('\u0000');
  return `file:${JSON.stringify({ kind: 'mount', mountId })}\u0000${path}`;
});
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
export function useMountFile(mountId: string, path: string, writable: boolean, name = path || 'Mounted file'): MountFile {
  const { state, latest, dispatch } = useUnsavedState(unsaved, keyOf(mountId, path), reduceDocument, initialDocument, unsavedEditsOf, name);
  const [refusal, setRefusal] = useState<MountFile['refusal']>();
  const writableNow = useRef(writable);
  writableNow.current = writable;

  const order = useRef({ asked: 0, taken: 0 });
  const readNewest = useCallback(async (): ReturnType<typeof readMounted> => {
    for (;;) {
      const mine = ++order.current.asked;
      const revision = unsaved.revision(keyOf(mountId, path));
      const result = await readMounted(mountId, path);
      if (mine > order.current.taken && revision === unsaved.revision(keyOf(mountId, path))) {
        order.current.taken = mine;
        return result;
      }
    }
  }, [mountId, path]);

  useEffect(() => {
    let live = true;
    let running = true;
    let waiting = false;
    void readNewest().then((result) => {
      if (!live) return;
      const kept = unsaved.of(keyOf(mountId, path));
      if (kept !== undefined) {
        // The kept edits meet the text on disk; when the file is gone or cannot be read, they show with the reason.
        takeEdits(kept, result.ok ? { text: result.value.text, version: result.value.sha256 } : { text: kept.base, version: kept.version }, 'disk').forEach(dispatch);
        if (!result.ok) dispatch({ type: 'save_failed', message: result.message });
      } else if (result.ok) dispatch({ type: 'loaded', text: result.value.text, version: result.value.sha256 });
      else {
        setRefusal({ reason: result.reason, message: result.message });
        dispatch({ type: 'failed', message: result.message });
      }
    }).finally(() => {
      running = false;
      if (waiting && live) { waiting = false; refresh(); }
    });
    const refresh = (): void => {
      if (running) { waiting = true; return; }
      running = true;
      void readNewest().then(result => {
        if (live && result.ok) dispatch({ type: 'remote', text: result.value.text, version: result.value.sha256, by: 'disk' });
      }).finally(() => {
        running = false;
        if (waiting && live) { waiting = false; refresh(); }
      });
    };
    const off = api().subscribe((event) => {
      if ((event.type === 'mount.file_changed' || event.type === 'mount.entries_changed' || (event.type === 'mount.state_changed' && event.state === 'ok')) && event.mountId === mountId) refresh();
    });
    window.addEventListener('focus', refresh);
    return () => {
      live = false;
      off();
      window.removeEventListener('focus', refresh);
      // The buffer is stored on the way out.
      void save();
    };
  }, [mountId, path]);

  const save = useCallback(async (): Promise<void> => {
    const current = latest.current;
    if (unsaved.saving(keyOf(mountId, path))) return;
    if (!writableNow.current || current.status !== 'ready' || current.saving || current.conflict !== undefined || !dirtyOf(current)) return;
    const text = current.buffer;
    dispatch({ type: 'saving' });
    const result = await writeMounted(mountId, path, text, current.version as string);
    if (result.ok) {
      dispatch({ type: 'saved', text, version: result.value.sha256 });
      unsaved.stored(keyOf(mountId, path), text);
      return;
    }
    if (result.code !== 'conflict' && result.code !== 'refused') {
      dispatch({ type: 'save_failed', message: result.message });
      return;
    }
    // The file changed since it was read: its text goes into the banner, or into the buffer when it is the text the user holds.
    const disk = await readNewest();
    if (!disk.ok || disk.value.sha256 === current.version) dispatch({ type: 'save_failed', message: result.message });
    else if (disk.value.text === text) dispatch({ type: 'saved', text, version: disk.value.sha256 });
    else dispatch({ type: 'conflict', theirs: disk.value.text, version: disk.value.sha256, by: 'disk' });
  }, [mountId, path]);

  const edit = useCallback((text: string): void => {
    const { base, version } = latest.current;
    const edits = unsaved.of(keyOf(mountId, path));
    if (bringsConflict(latest.current, text, edits)) takeEdits(edits, { text: base, version }, 'disk').forEach(dispatch);
    else dispatch({ type: 'edit', text });
  }, [mountId, path]);
  const reload = useCallback((): void => {
    const conflict = latest.current.conflict;
    if (conflict !== undefined) dispatch({ type: 'loaded', text: conflict.theirs, version: conflict.version });
  }, []);
  const keepMine = useCallback((): void => {
    if (latest.current.conflict === undefined) return;
    dispatch({ type: 'keep_mine' });
    void save();
  }, [save]);
  const discard = useCallback((): void => dispatch({ type: 'discard' }), []);
  return { state, refusal, edit, save, reload, keepMine, discard };
}
