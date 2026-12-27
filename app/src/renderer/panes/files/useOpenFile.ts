import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { FileRootRef } from '../../../core/files/types';
import { api } from '../../api';
import { readFile, unwatchFile, watchFile, writeFile } from './fileApi';
import { dirtyOf, initialSession, readOnlyOf, reduceSession, type FileSession } from './fileBuffer';

const sameRoot = (a: FileRootRef, b: FileRootRef): boolean => JSON.stringify(a) === JSON.stringify(b);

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
  const [session, dispatch] = useReducer(reduceSession, { ...initialSession, status: 'loading' });
  const latest = useRef(session);
  latest.current = session;
  const rootKey = JSON.stringify(root);
  /** The number of the newest read, and of the newest read or save whose result the session has. */
  const order = useRef({ asked: 0, taken: 0 });

  /** The file as it is on disk: a read that was overtaken goes again. */
  const readNewest = useCallback(async (): ReturnType<typeof readFile> => {
    for (;;) {
      const mine = ++order.current.asked;
      const result = await readFile(root, path);
      if (mine > order.current.taken) {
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
      dispatch(first.ok ? { type: 'loaded', file: first.value } : { type: 'failed', code: first.failure.code, message: first.failure.message, ...(first.failure.reason === undefined ? {} : { reason: first.failure.reason }) });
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
    if (current.status !== 'ready' || current.saving || readOnlyOf(current) !== undefined || !dirtyOf(current)) return;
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
