import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { readAppendedFrom } from '../usage/readAppended';
import { selectTranscript } from './selectTranscript';
import { inspectTranscript } from './tailerFiles';
import { labelId } from './labels';
import type { QuitCommit, QuitRequest, QuitSnapshot } from './quitScan';
import { scanTranscriptForRefs, type ScanTranscriptDeps } from './scanTranscriptForRefs';
import { SqliteSessionRefsStore } from './SqliteSessionRefsStore';
import { REF_SCAN_TURN_BYTES } from './tailerTurns';

function memoryStore(snapshot: QuitSnapshot): ScanTranscriptDeps['store'] {
  const rows = new Map(snapshot.labels.map(row => [labelId(row), row]));
  return {
    labelsOf: () => [...rows.values()],
    offsetOf: () => snapshot.offset,
    evidenceOf: () => snapshot.evidence,
    commitScan(id, changes, offset) {
      for (const row of changes.removed) rows.delete(labelId(row));
      for (const row of changes.updated) rows.set(labelId(row), row);
      snapshot.offset = offset;
      snapshot.evidence = offset.evidence;
      parentPort!.postMessage({ id, changes, offset } satisfies QuitCommit);
    },
  };
}

async function drain({ database, scans, snapshots, cancelled }: QuitRequest) {
  const flag = new Int32Array(cancelled);
  const signal = { get aborted() { return Atomics.load(flag, 0) !== 0; } };
  const db = database ? new DatabaseSync(database) : undefined;
  try {
    const store = db && new SqliteSessionRefsStore(db);
    const budget = { remaining: REF_SCAN_TURN_BYTES };
    const readSlice: typeof readAppendedFrom = (path, offset, max, anchor, fingerprint) =>
      readAppendedFrom(path, offset, max, anchor, fingerprint, budget);
    for (const [i, scan] of scans.entries()) {
      if (budget.remaining <= 0 || signal.aborted) break;
      const { selected } = selectTranscript(scan.hint, scan.path, file => inspectTranscript(file, scan.anchor));
      if (!selected) continue;
      await scanTranscriptForRefs({ ...scan, path: selected.file, store: store ?? memoryStore(snapshots![i]!), readSlice, signal });
    }
  } finally { db?.close(); }
}
void drain(workerData as QuitRequest);
