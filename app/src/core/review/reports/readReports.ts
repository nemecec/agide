import type { FileHandle } from 'node:fs/promises';
import { CaseSet, countCases } from './caseSet';
import { readJunit } from './junitReader';
import { reportLimits, type ReportLimits } from './limits';
import { readLibtest } from './libtestReader';
import { ReadStopped, ReportRefused } from './refusal';
import { findReportFiles, nodeReportFs, openReportFile, readChunks, removeReportFiles, resolveRoots, type RemovedReports, type ReportFs, type ReportRoots } from './reportFiles';
import type { ParsedRun, ReportReader, ReportSource, ReportStatus, TestCase } from './types';

export interface ReportReaderOptions {
  /** Smaller limits for a test; the defaults are `REPORT_LIMITS`. */
  readonly limits?: Partial<ReportLimits>;
  /** Milliseconds from any starting point, for the time limit; a test passes a fake clock. */
  readonly now?: () => number;
  /** The file system calls of the walk and the checked open. */
  readonly fs?: ReportFs;
}

const TEXT = {
  stopped: 'the read ended at the request of the caller',
  time: 'the read reached its time limit',
  removalStopped: 'the removal of report files ended at the request of the caller',
  removalTime: 'the removal of report files reached its time limit',
  total: 'the report files together are over the size limit',
  noFile: 'no file matched the junit globs of check.reports',
  noBlock: 'the output of the check holds no libtest block',
  cutOutput: 'the output of the check lost its middle, so its libtest text is incomplete',
} as const;

interface Outcome {
  readonly status: Exclude<ReportStatus, 'not_configured'>;
  /** App text for each rule or limit that refused or cut something. */
  readonly notes: readonly string[];
}

/** A reason to end a walk at this point, or null: an abort, or the time limit counted from the call. */
function stopper(limits: ReportLimits, now: () => number, signal: AbortSignal, texts: { readonly stopped: string; readonly time: string }): () => string | null {
  const deadline = now() + limits.milliseconds;
  return () => (signal.aborted ? texts.stopped : now() > deadline ? texts.time : null);
}

/** What one read has used up to a point, and the reasons to end it. */
class Run {
  readonly cases = new CaseSet();
  entries = 0;
  files = 0;
  /** The bytes of the parsed files. */
  bytes = 0;
  /** The bytes read from all files, parsed or not, counted against the total limit. */
  consumed = 0;
  readonly stop: () => string | null;

  constructor(
    readonly limits: ReportLimits,
    now: () => number,
    signal: AbortSignal,
  ) {
    this.stop = stopper(limits, now, signal, { stopped: TEXT.stopped, time: TEXT.time });
  }

  /** The cases that the run may take. */
  room(): number {
    return this.limits.cases - this.entries;
  }

  take(cases: readonly TestCase[]): void {
    for (const test of cases) this.cases.add(test);
    this.entries += cases.length;
  }

  /**
   * The chunks of an opened file, counted as they are read. A file may deliver the file limit and no more than what the
   * total has left, so that a file that outgrew its size is held to the room of the run: a file whose size does not fit
   * the rest of the total, or that outgrows it, ends the read and names the total as the limit.
   */
  chunks(handle: FileHandle, size: number): AsyncGenerator<Uint8Array> {
    const room = this.limits.totalBytes - this.consumed;
    if (size > room) throw new ReadStopped(TEXT.total);
    const totalBinds = room < this.limits.fileBytes;
    return this.counted(readChunks(handle, totalBinds ? room : this.limits.fileBytes, this.stop, totalBinds ? () => new ReadStopped(TEXT.total) : undefined));
  }

  private async *counted(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks) {
      this.consumed += chunk.length;
      yield chunk;
    }
  }
}

async function readJunitSource(run: Run, fs: ReportFs, roots: ReportRoots, globs: readonly string[]): Promise<Outcome> {
  const found = await findReportFiles(fs, roots, globs, run.limits, run.stop);
  const notes = new Set<string>();
  let parsed = 0;
  let refused = 0;
  let stopped = found.cut !== null;
  if (found.cut !== null) notes.add(found.cut);
  for (const file of found.files) {
    const reason = run.stop();
    if (reason !== null) {
      stopped = true;
      notes.add(reason);
      break;
    }
    try {
      const opened = await openReportFile(fs, file, run.limits);
      try {
        const before = run.consumed;
        const result = await readJunit(run.chunks(opened.handle, opened.size), { limits: run.limits, maxCases: run.room() });
        if (result.ok) {
          run.take(result.cases);
          run.files += 1;
          run.bytes += run.consumed - before;
          parsed += 1;
        } else {
          refused += 1;
          notes.add(result.rule);
        }
      } finally {
        await opened.handle.close();
      }
    } catch (error) {
      if (error instanceof ReportRefused) {
        refused += 1;
        notes.add(error.rule);
      } else if (error instanceof ReadStopped) {
        stopped = true;
        notes.add(error.limit);
        break;
      } else {
        throw error;
      }
    }
  }
  if (parsed === 0 && refused === 0 && !stopped) notes.add(TEXT.noFile);
  const status = stopped || (parsed > 0 && refused > 0) ? 'partial' : parsed > 0 ? 'parsed' : refused > 0 ? 'refused' : 'missing';
  return { status, notes: [...notes] };
}

function readLibtestSource(run: Run, output: Uint8Array, truncated: boolean): Outcome {
  const reason = run.stop();
  if (reason !== null) return { status: 'partial', notes: [reason] };
  const result = readLibtest(output, { limits: run.limits, maxCases: run.room() });
  run.take(result.cases);
  run.bytes += output.length;
  if (result.stopped !== null) return { status: 'partial', notes: [result.stopped] };
  if (truncated) return { status: 'partial', notes: [...result.refused, TEXT.cutOutput] };
  if (result.refused.length > 0) return { status: result.blocks > 0 ? 'partial' : 'refused', notes: result.refused };
  return result.blocks > 0 ? { status: 'parsed', notes: [] } : { status: 'missing', notes: [TEXT.noBlock] };
}

/** One status for the sources of a run: a source that read nothing beside one that read something makes the run partial. */
function combine(outcomes: readonly Outcome[]): ReportStatus {
  const states = outcomes.map((outcome) => outcome.status);
  if (states.includes('partial')) return 'partial';
  if (states.every((state) => state === 'parsed')) return 'parsed';
  if (states.every((state) => state === 'missing')) return 'missing';
  return states.includes('parsed') ? 'partial' : 'refused';
}

/** The input of the removal of committed reports: the junit globs of `check.reports`, the directories they start in and the caller's signal. */
export interface ReportRemoval {
  readonly checkout: string;
  readonly tempDirectory: string;
  readonly junit: readonly string[];
  readonly signal: AbortSignal;
}

/**
 * Removes the files that the junit globs match right after a checkout is made, so that a committed report is not
 * read as a report of the run. The walk is the one of the reader; when the result is not `complete` a file may be left in
 * place, and the reports of the run must not be read.
 */
export async function removeCommittedReports(input: ReportRemoval, options: ReportReaderOptions = {}): Promise<RemovedReports> {
  const limits = reportLimits(options.limits);
  const fs = options.fs ?? nodeReportFs;
  const stop = stopper(limits, options.now ?? (() => performance.now()), input.signal, { stopped: TEXT.removalStopped, time: TEXT.removalTime });
  return removeReportFiles(fs, await resolveRoots(fs, input.checkout, input.tempDirectory), input.junit, limits, stop);
}

const emptyRun = (source: ReportSource | null, status: ReportStatus, refusal: string | null): ParsedRun => ({ source, status, refusal, files: 0, bytes: 0, executed: 0, passed: 0, failed: 0, skipped: 0, cases: [] });

/**
 * Reads the test reports of one check run: JUnit XML files below the checkout or the run's temporary directory, and the
 * libtest text of the check's own output. Everything a report says is untrusted; the result holds counts, the cleaned and
 * bounded names, and app text for each refusal. A file that breaks a rule counts as no report and the run is then partial
 * or refused; a limit of the whole read ends it and leaves the run partial. It throws only for a failure of the app.
 */
export function createReportReader(options: ReportReaderOptions = {}): ReportReader {
  const limits = reportLimits(options.limits);
  const now = options.now ?? (() => performance.now());
  const fs = options.fs ?? nodeReportFs;
  return {
    async read(input) {
      const { junit: globs, libtest } = input.reports;
      if (globs.length === 0 && !libtest) return emptyRun(null, 'not_configured', null);
      const run = new Run(limits, now, input.signal);
      const outcomes: Outcome[] = [];
      if (globs.length > 0) outcomes.push(await readJunitSource(run, fs, await resolveRoots(fs, input.checkout, input.tempDirectory), globs));
      if (libtest) outcomes.push(readLibtestSource(run, input.output, input.outputTruncated));
      const status = combine(outcomes);
      const notes = [...new Set(outcomes.flatMap((outcome) => outcome.notes))];
      const cases = run.cases.cases();
      return { source: globs.length > 0 ? 'junit' : 'libtest', status, refusal: status === 'parsed' ? null : notes.join('; ').slice(0, 300), files: run.files, bytes: run.bytes, ...countCases(cases), cases };
    },
  };
}
