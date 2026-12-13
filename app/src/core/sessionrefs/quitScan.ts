import { Worker } from 'node:worker_threads';
import type { Label, RefChanges, RefScanEvidence, SessionRefOffset, SessionRefsStore } from '../import/types';
import type { ScanTranscriptDeps } from './scanTranscriptForRefs';
import workerPath from './quitScanWorker?modulePath';

export const QUIT_SCAN_MS = 750;
export type QuitScan = Pick<ScanTranscriptDeps, 'sessionId' | 'firstSeenAt' | 'taskStart' | 'projectKeys'> & {
  anchor: string;
  path: string | undefined;
  hint?: string | undefined;
};
export interface QuitSnapshot { labels: Label[]; offset?: SessionRefOffset | undefined; evidence?: RefScanEvidence | undefined }
export interface QuitRequest {
  database: string | undefined;
  scans: QuitScan[];
  snapshots?: QuitSnapshot[];
  cancelled: SharedArrayBuffer;
}
export interface QuitCommit { id: string; changes: RefChanges; offset: SessionRefOffset }

export function drainOnQuit(database: string | undefined, store: SessionRefsStore, scans: QuitScan[]): Promise<void> {
  if (!scans.length) return Promise.resolve();
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const cancelled = new Int32Array(buffer);
  const request: QuitRequest = { database, scans, cancelled: buffer };
  // Only an in-memory profile needs to transfer its rows to the reader.
  if (!database) request.snapshots = scans.map(({ sessionId }) => ({
    labels: store.labelsOf(sessionId), offset: store.offsetOf(sessionId), evidence: store.evidenceOf(sessionId),
  }));
  return new Promise(resolve => {
    let worker: Worker;
    try { worker = new Worker(workerPath, { workerData: request }); }
    catch {
      console.warn('Could not start the final session reference scan.');
      resolve();
      return;
    }
    function stop() {
      Atomics.store(cancelled, 0, 1);
      worker.unref();
      void worker.terminate();
      resolve();
    }
    const timer = setTimeout(stop, QUIT_SCAN_MS);
    worker.on('message', (commit: QuitCommit) => {
      if (database || Atomics.load(cancelled, 0)) return;
      try { store.commitScan(commit.id, commit.changes, commit.offset); }
      catch { stop(); }
    });
    worker.on('error', () => console.warn('Could not finish scanning session references.'));
    worker.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
