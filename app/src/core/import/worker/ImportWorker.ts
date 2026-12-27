import { TreeError, type TitleSource } from '../../tree/types';
import type { RefScanContext } from '../../sessionrefs/tailer';
import { SessionDirectoryError } from '../../session/sessionDirectoryRule';
import type { SessionAdoptInput } from '../../session/types';
import { directoryRefusal, REFUSAL_CODES, type ImportTarget } from '../directoryRule';
import { IMPORT_BATCH_MAX, IMPORT_POLL_MS, type ImportEvent, type ImportLog, type ImportRow } from '../types';
import { JobError, prepareTranscript, readCandidate, realWorkingDirectory, validSessionId, type ImportSources, type PreparedTranscript } from './transcript';

export interface ImportWorkerDeps extends ImportSources {
  log: ImportLog & { dataVersion(): number };
  profileId: string;
  now(): number;
  target(id: string): ImportTarget;
  projectFolderOf(realCwd: string): string;
  storedSessions(): (id: string) => { importId?: string; leafId?: string } | undefined;
  selectFolder(row: ImportRow): string;
  createSessionWithLeaf(input: SessionAdoptInput & { kind: 'adopt'; titleSource: TitleSource }): Promise<{ sessionId: string; leafId: string }>;
  scanRefs(sessionId: string, path: string, context: RefScanContext & { anchor: string }): Promise<void>;
  projectKeys(): readonly string[];
  publish(event: ImportEvent): void;
  every(ms: number, work: () => void): () => void;
  /** True for a session of the assistant, which is not imported as a fork. */
  isAssistantSession?(id: string): boolean;
}

export class ImportWorker {
  private readonly controller = new AbortController();
  private stopTimer?: () => void;
  private running: Promise<void> | undefined;
  private requested = false;
  private recover = true;
  private version: number | undefined;
  constructor(private readonly deps: ImportWorkerDeps) { }

  start() {
    if (this.stopTimer || this.controller.signal.aborted) return this.idle();
    this.version = this.deps.log.dataVersion();
    this.stopTimer = this.deps.every(IMPORT_POLL_MS, () => {
      try {
        const version = this.deps.log.dataVersion();
        if (version === this.version) return;
        this.version = version;
        this.changed([]);
        this.requestWork();
      } catch { this.version = undefined; }
    });
    return this.requestWork();
  }
  requestWork() {
    return this.wake().catch(() => {
      this.recover = true;
      this.version = undefined;
    });
  }
  changed(ids: readonly string[]) {
    const valid = ids.filter(id => /^[A-Za-z0-9_:-]{1,128}$/.test(id));
    if (!valid.length) this.deps.publish({ type: 'import.jobs_changed', importIds: [] });
    for (let i = 0; i < valid.length; i += IMPORT_BATCH_MAX) {
      this.deps.publish({ type: 'import.jobs_changed', importIds: valid.slice(i, i + IMPORT_BATCH_MAX) });
    }
  }
  private wake(): Promise<void> {
    this.requested = true;
    if (!this.running) {
      this.running = Promise.resolve().then(async () => {
        try {
          while (this.requested && !this.controller.signal.aborted) {
            this.requested = false;
            await this.drain();
          }
        } finally { this.running = undefined; }
      });
    }
    return this.running;
  }
  idle() { return this.running ?? Promise.resolve(); }
  async dispose() {
    this.stopTimer?.();
    this.controller.abort();
    await this.idle();
  }
  private async drain() {
    const { log, profileId } = this.deps;
    if (this.recover) {
      log.resetRunning(profileId);
      this.recover = false;
    }
    const jobs = log.claim(profileId);
    if (jobs.length) this.changed(jobs.map(r => r.importId));
    let finished: string[] = [];
    let lastPublished = this.deps.now();
    let settled = 0;
    for (const row of jobs) {
      if (this.controller.signal.aborted) break;
      let outcome: Parameters<ImportLog['finish']>[1];
      try {
        const result = await this.adopt(row);
        if (this.controller.signal.aborted) break;
        outcome = { state: 'imported', resultSessionId: result.sessionId, resultLeafId: result.leafId };
      } catch (error) {
        if (this.controller.signal.aborted) break;
        outcome = { state: 'failed', error: error instanceof JobError ? error.code : 'copy_failed' };
      }
      log.finish(row.importId, outcome);
      settled++;
      finished.push(row.importId);
      if (finished.length === IMPORT_BATCH_MAX || this.deps.now() - lastPublished >= IMPORT_POLL_MS) {
        this.changed(finished);
        finished = [];
        lastPublished = this.deps.now();
      }
    }
    if (settled < jobs.length) {
      // Return the interrupted job and unstarted claims to the queue for the next launch.
      log.resetRunning(profileId);
      for (const row of jobs.slice(settled)) finished.push(row.importId);
    }
    if (finished.length) this.changed(finished);
  }
  private async adopt(row: ImportRow) {
    const d = this.deps;
    if (!validSessionId(row.sourceSessionId) || !validSessionId(row.newSessionId)) throw new JobError('invalid_id');
    const sameId = row.sourceSessionId.toLowerCase() === row.newSessionId.toLowerCase();
    if (row.mode === 'fork' ? sameId : row.newSessionId !== row.sourceSessionId) throw new JobError('invalid_id');
    if (row.mode === 'fork' && d.isAssistantSession?.(row.sourceSessionId)) throw new JobError('invalid_id');
    const storedSession = d.storedSessions();
    const existing = storedSession(row.newSessionId);
    const signal = this.controller.signal;
    if (existing?.importId === row.importId && existing.leafId) {
      return { sessionId: row.newSessionId, leafId: existing.leafId };
    }
    const { candidate, file } = await readCandidate(d, row, signal);
    if (row.mode === 'in-place' && candidate.maybeRunning) throw new JobError('source_changed');
    const cwd = realWorkingDirectory(d.fs, candidate);
    const target = d.target(row.targetProfile);
    if (!target.folder || target.unavailable) throw new JobError('unavailable_target');
    const refusal = directoryRefusal(target.refusesDirectory, candidate.recordedCwd ?? candidate.cwd, cwd);
    if (refusal) throw new JobError(refusal);
    signal.throwIfAborted();
    // A chosen folder can refuse before the copy. A new one is made after it, so an import that copies nothing leaves no folder.
    if (row.targetFolderId !== undefined) d.selectFolder(row);
    const prepared = await prepareTranscript(d.fs, row, file, target.folder, d.projectFolderOf(cwd), () => !!storedSession(row.sourceSessionId), !!existing);
    signal.throwIfAborted();
    const folderId = d.selectFolder(row);
    const result = await d.createSessionWithLeaf({
      kind: 'adopt', id: row.newSessionId, importId: row.importId, folderId,
      cwd, title: candidate.title, titleSource: 'external', ...(row.mode === 'fork' ? { forkFrom: row.sourceSessionId } : {}),
    }).catch((error: unknown) => {
      // The provider of the profile or the directory can change after the question above.
      if (error instanceof TreeError && error.code === 'depth_limit') throw new JobError('folder_depth_limit');
      throw error instanceof SessionDirectoryError ? new JobError(REFUSAL_CODES[error.refusal.kind]) : error;
    });
    await this.scan(row, prepared);
    return result;
  }

  private async scan(row: ImportRow, { path, anchor }: PreparedTranscript): Promise<void> {
    try {
      if (!this.controller.signal.aborted) {
        await this.deps.scanRefs(row.newSessionId, path, { anchor, startedByTask: false, jiraProjectKeys: this.deps.projectKeys() });
      }
    } catch {
      console.warn('Could not scan references for the imported session.');
    }
  }
}
