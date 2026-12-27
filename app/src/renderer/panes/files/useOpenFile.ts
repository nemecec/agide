import { mixedEndings } from './textEndings';
import { useCallback, useEffect, useRef } from 'react';
import type { FileRootRef, FileText } from '../../../core/files/types';
import { api } from '../../api';
import { createUnsavedTexts, useUnsavedState } from '../unsavedText';
import { readFile, unwatchFile, watchFile, writeFile } from './fileApi';
import { dirtyOf, initialSession, readOnlyOf, reduceSession, type FileSession } from './fileBuffer';

const sameRoot = (a: FileRootRef, b: FileRootRef): boolean => JSON.stringify(a) === JSON.stringify(b);

/** An unsaved text with the file, as it was on disk, that it started from. */
interface Unsaved {
  readonly file: FileText;
  readonly text: string;
}
const unsavedOf = (session: FileSession): Unsaved | undefined => (session.file !== undefined && dirtyOf(session) ? { file: session.file, text: session.buffer } : undefined);

const loading: FileSession = { ...initialSession, status: 'loading' };

/** The unsaved texts by root and path. */
const unsaved = createUnsavedTexts<Unsaved>(key => `file:${key}`);
const keyOf = (root: FileRootRef, path: string): string => `${JSON.stringify(root)}\u0000${path}`;

/** Drops the unsaved text of a file that the user gave up in one pane, unless another open pane shows it. */
export const forgetUnsavedFile = (root: FileRootRef, path: string): void => unsaved.giveUp(keyOf(root, path));

/** What a pane with unsaved text shows, and the config that it has. */
export interface LeftPane {
  readonly request: string;
  readonly root: FileRootRef;
  readonly path: string;
  /** The file or folder that the open question is about. */
  readonly pending: { readonly root?: FileRootRef; readonly path?: string } | undefined;
}

/** The panes with unsaved text, by instance; a pane that is mounted again shows the same, and asks when its config names another file. */
export const leftPanes = new Map<string, LeftPane>();

/** Forgets every unsaved text; for tests. */
export const resetUnsavedFiles = (): void => {
  unsaved.clear();
  leftPanes.clear();
};

export interface OpenFile {
  readonly session: FileSession;
  edit(text: string): void;
  save(): Promise<void>;
  reload(): Promise<void>;
  keepMine(): void;
  discard(): void;
}

/**
 * One file of a root, open in the pane: it watches the file, reads it, follows the root state of the worktree, and saves with
 * the hash it loaded. The reads answer in any order, and an answer that a later read or a save overtook changes nothing. The parent
 * keys the component by root and path, so a new file starts from a fresh session.
 */
export function useOpenFile(root: FileRootRef, path: string): OpenFile {
  const { state: session, latest, dispatch } = useUnsavedState(unsaved, keyOf(root, path), reduceSession, loading, unsavedOf, path);
  const rootKey = JSON.stringify(root);
  /** The number of the newest read, and of the newest read or save whose result the session has. */
  const order = useRef({ asked: 0, taken: 0 });

  /** The file as it is on disk: a read that was overtaken goes again. */
  const readNewest = useCallback(async (): ReturnType<typeof readFile> => {
    for (;;) {
      const mine = ++order.current.asked;
      const revision = unsaved.revision(keyOf(root, path));
      const result = await readFile(root, path);
      if (mine > order.current.taken && revision === unsaved.revision(keyOf(root, path))) {
        order.current.taken = mine;
        return result;
      }
    }
  }, [rootKey, path]);

  useEffect(() => {
    let cancelled = false;
    let token: string | undefined;
    const off = api().subscribe((event) => {
      if (event.type === 'file.changed' && token !== undefined && event.token === token) {
        void readNewest().then((result) => {
          if (!cancelled && result.ok) dispatch({ type: 'disk', file: result.value });
        });
      } else if (event.type === 'file.root_state' && sameRoot(event.root, root)) {
        dispatch({ type: 'root_state', writable: event.writable, ...(event.readOnlyReason === undefined ? {} : { reason: event.readOnlyReason }) });
      }
    });
    void (async () => {
      // The watch starts before the first read, so a change between the two is reported.
      const watched = await watchFile(root, path);
      if (cancelled) {
        if (watched.ok) void unwatchFile(watched.value.token);
        return;
      }
      if (watched.ok) token = watched.value.token;
      const first = await readNewest();
      if (cancelled) return;
      const kept = unsaved.of(keyOf(root, path));
      if (!first.ok && kept !== undefined) {
        // The file is gone or cannot be read; the text that the user typed shows with the reason.
        dispatch({ type: 'loaded', file: kept.file });
        dispatch({ type: 'edit', text: kept.text });
        dispatch({ type: 'save_failed', message: first.failure.message });
        return;
      }
      if (!first.ok) {
        dispatch({ type: 'failed', code: first.failure.code, message: first.failure.message, ...(first.failure.reason === undefined ? {} : { reason: first.failure.reason }) });
        return;
      }
      dispatch({ type: 'loaded', file: kept === undefined ? first.value : { ...first.value, text: kept.file.text, sha256: kept.file.sha256 } });
      if (kept === undefined) return;
      // The kept text is an edit of the text that it started from; the text on disk meets it like a change by another program.
      dispatch({ type: 'edit', text: kept.text });
      dispatch({ type: 'disk', file: first.value });
    })();
    return () => {
      cancelled = true;
      off();
      if (token !== undefined) void unwatchFile(token);
    };
    // The root is compared by value through its key.
  }, [rootKey, path]);

  const save = useCallback(async () => {
    const current = latest.current;
    if (unsaved.saving(keyOf(root, path))) return;
    if (mixedEndings(current.file?.text ?? '') || current.status !== 'ready' || current.saving || readOnlyOf(current) !== undefined || !dirtyOf(current)) return;
    const text = current.buffer;
    dispatch({ type: 'saving' });
    const result = await writeFile(root, path, text, current.base);
    if (!result.ok) dispatch({ type: 'save_failed', message: result.failure.message, ...(result.failure.reason === undefined ? {} : { reason: result.failure.reason }) });
    else if (result.value.status === 'conflict') {
      const disk = await readNewest();
      dispatch({ type: 'save_conflict', sha256: result.value.current.sha256, ...(disk.ok ? { disk: disk.value } : {}) });
    } else {
      order.current.taken = ++order.current.asked;
      dispatch({ type: 'saved', text, sha256: result.value.sha256, blobId: result.value.blobId });
      unsaved.stored(keyOf(root, path), text);
    }
  }, [rootKey, path]);

  const reload = useCallback(async () => {
    const givenUp = latest.current.buffer;
    const result = await readNewest();
    if (!result.ok) dispatch({ type: 'save_failed', message: result.failure.message });
    // The user gave up the text of the moment of the click; text typed since then meets the disk text like any other edit.
    else dispatch({ type: latest.current.buffer === givenUp ? 'loaded' : 'disk', file: result.value });
  }, [rootKey, path]);

  const edit = useCallback((text: string) => dispatch({ type: 'edit', text }), []);
  const keepMine = useCallback(() => dispatch({ type: 'keep_mine' }), []);
  const discard = useCallback(() => dispatch({ type: 'discard' }), []);
  return { session, edit, save, reload, keepMine, discard };
}
