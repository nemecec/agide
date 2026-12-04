import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { IsolationError } from '../isolation/types';
import { hostToolsProcess, type SummaryProcess } from './summaryProcess';
import { SUMMARY_MODEL, summaryArgs, summaryPrompt } from './summaryPrompt';
import { summaryTextOf } from './summaryText';
import { readSummaryInput } from './transcriptInput';
import { SUMMARY_DAILY_CAP, type SessionSummarizer, type SummaryRequest } from './types';

export type SummaryErrorCode =
  /** The daily cap is reached. */
  | 'cap'
  /** The transcript is missing, unreadable or holds no text. */
  | 'no_input'
  /** The run could not start, ended with an error or returned no text. */
  | 'failed';

/** A refused or failed run. The message is the app's own text and is safe to show: it holds no path and no model or transcript text. */
export class SummaryError extends Error {
  constructor(
    readonly code: SummaryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SummaryError';
  }
}

/**
 * The CLI makes a directory for the working directory of a run under `projects/` of its configuration directory, with an
 * empty `memory` directory in it, even without a session file. The directory of a run has a random name, so no other
 * session shares it, and `rmdir` removes a directory only when it is empty: a file that the CLI did write stays.
 */
function removeProjectDirectory(env: Record<string, string>, cwd: string): void {
  try {
    const configDir = env['CLAUDE_CONFIG_DIR'] ?? join(env['HOME'] ?? homedir(), '.claude');
    const directory = join(configDir, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9]/g, '-'));
    for (const path of [join(directory, 'memory'), directory]) rmdirSync(path);
  } catch {
    // The CLI made no such directory, or it holds a file.
  }
}

/** What a run produced. `transcriptBytes` is the size of the transcript it read, the counter that tells a stale summary. */
export interface SummaryOutcome {
  readonly summary: string;
  readonly model: string;
  readonly generatedAt: string;
  readonly transcriptBytes: number;
}

export interface SummarizerOptions {
  readonly run?: SummaryProcess;
  /** The environment of a run, read at each run so a changed profile applies at once. */
  readonly env: () => Record<string, string>;
  readonly now?: () => Date;
  readonly dailyCap?: number;
  readonly timeoutMs?: number;
  /** Where the directory of a run is made. Default: the system's temporary directory. */
  readonly tempRoot?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const CANCELLED = 'The summary run was cancelled.';

const dayOf = (date: Date): string => `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;

/** The refusal text for a daily cap. */
export const capReason = (cap: number): string => `The limit of ${cap} summaries a day is reached. It starts again tomorrow.`;

/** The text a run of the CLI returns, in its JSON output: the result string of a successful run, or undefined. */
function resultOf(stdout: string): { readonly text: string | undefined; readonly reason: string | undefined } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { text: undefined, reason: 'The summary run returned output the app could not read.' };
  }
  const object = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  if (object['subtype'] === 'error_max_budget_usd') return { text: undefined, reason: 'The summary run stopped at its budget.' };
  if (object['is_error'] === true || typeof object['result'] !== 'string') return { text: undefined, reason: 'The summary run ended with an error.' };
  return { text: object['result'], reason: undefined };
}

/**
 * Runs `claude -p` for a summary (0043 section 4.7, 0021 section 5). One run at a time per profile (a later request waits
 * for the one before it) and per session (a second request of a session that runs joins the run). A run counts against the
 * daily cap when it starts; above the cap it is refused with a reason. The input is a directory of its own that holds the
 * prompt file and an empty working directory, and both go when the run ends.
 */
export class ClaudeSessionSummarizer implements SessionSummarizer {
  private readonly running = new Map<string, Promise<SummaryOutcome>>();
  private queue: Promise<unknown> = Promise.resolve();
  private day = '';
  private started = 0;
  /** Aborted by `dispose`: the process of a run that goes on is stopped, and no later run starts. */
  private readonly stopped = new AbortController();

  constructor(private readonly options: SummarizerOptions) {}

  /** Stops the runs that go on (the app quits or the module stops); their directories are removed as each run ends. */
  dispose(): void {
    this.stopped.abort();
  }

  summarize(request: SummaryRequest): Promise<SummaryOutcome> {
    const joined = this.running.get(request.sessionId);
    if (joined !== undefined) return joined;
    const result = this.queue.then(() => this.runOnce(request));
    this.queue = result.catch(() => undefined);
    const tracked = result.finally(() => this.running.delete(request.sessionId));
    this.running.set(request.sessionId, tracked);
    return tracked;
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private countRun(): void {
    const cap = this.options.dailyCap ?? SUMMARY_DAILY_CAP;
    const today = dayOf(this.now());
    if (this.day !== today) {
      this.day = today;
      this.started = 0;
    }
    if (this.started >= cap) throw new SummaryError('cap', capReason(cap));
    this.started += 1;
  }

  private async runOnce(request: SummaryRequest): Promise<SummaryOutcome> {
    if (this.stopped.signal.aborted) throw new SummaryError('failed', CANCELLED);
    const input = this.input(request);
    if (input.text === '') throw new SummaryError('no_input', 'The session has no text to summarize yet.');
    this.countRun();
    const directory = mkdtempSync(join(this.options.tempRoot ?? tmpdir(), 'agide-summary-'));
    try {
      const cwd = join(directory, 'work');
      mkdirSync(cwd, { mode: 0o700 });
      const inputFile = join(directory, 'prompt.txt');
      writeFileSync(inputFile, summaryPrompt(input.text), { mode: 0o600 });
      const env = this.options.env();
      let stdout: string;
      try {
        stdout = await (this.options.run ?? hostToolsProcess())({
          args: summaryArgs(),
          inputFile,
          env,
          cwd,
          timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          signal: this.stopped.signal,
        });
      } catch (error) {
        throw new SummaryError('failed', failureReason(error));
      } finally {
        removeProjectDirectory(env, cwd);
      }
      const { text, reason } = resultOf(stdout);
      const summary = text === undefined ? '' : summaryTextOf(text);
      if (summary === '') throw new SummaryError('failed', reason ?? 'The model returned no text.');
      return { summary, model: SUMMARY_MODEL, generatedAt: this.now().toISOString(), transcriptBytes: input.transcriptBytes };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  private input(request: SummaryRequest) {
    try {
      return readSummaryInput(request.transcriptPath);
    } catch {
      throw new SummaryError('no_input', 'The transcript of this session cannot be read yet.');
    }
  }
}

/** The app's text for a run that could not finish: a refusal of `HostTools` carries its own fixed text, anything else the exit status. */
function failureReason(error: unknown): string {
  if (error instanceof IsolationError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ABORT_ERR') return CANCELLED;
  if ((error as { killed?: unknown } | null)?.killed === true) return 'The summary run took too long and was stopped.';
  return typeof code === 'number' ? `The summary run ended with an error (exit status ${code}).` : 'The summary run could not start.';
}
