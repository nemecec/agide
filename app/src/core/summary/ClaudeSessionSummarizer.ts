import { IsolationError } from '../isolation/types';
import { cliResultOf, stoppedAtBudget, type CliResult } from './cliResult';
import { runPrint } from './printRun';
import { hostToolsProcess, untilStopped, type SummaryProcess } from './summaryProcess';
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

/** What a run produced. `transcriptBytes` is the size of the transcript it read, the counter that tells a stale summary. */
export interface SummaryOutcome {
  readonly summary: string;
  readonly model: string;
  readonly generatedAt: string;
  readonly transcriptBytes: number;
  /** The turns counted when the transcript was read: a turn that ends later is not in the summary. */
  readonly turns: number;
}

export interface SummarizerOptions {
  /** The finished turns of a session, read together with its transcript. */
  readonly turns?: (sessionId: string) => number;
  /** Default: `hostToolsProcess` that keeps the late output, which holds the envelope of a run that failed. */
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

/** The app's text for an envelope that holds no summary. */
const RESULT_REASONS: Record<Exclude<CliResult['kind'], 'text'>, string> = {
  unreadable: 'The summary run returned output the app could not read.',
  budget: 'The summary run stopped at its budget.',
  error: 'The summary run ended with an error.',
};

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

  /** Stops the run that goes on (the app quits or the module stops); its directory, with the prompt file, goes at once. Settles when its process has ended, or after the limit of `untilStopped`. */
  async dispose(): Promise<void> {
    this.stopped.abort();
    await untilStopped([this.queue]);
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
    if (this.stopped.signal.aborted || request.signal?.aborted) throw new SummaryError('failed', CANCELLED);
    const turns = this.options.turns?.(request.sessionId) ?? 0;
    const input = this.input(request);
    if (input.text === '') throw new SummaryError('no_input', 'The session has no text to summarize yet.');
    this.countRun();
    let stdout: string;
    try {
      stdout = await runPrint({
        prompt: summaryPrompt(input.text),
        args: summaryArgs(),
        env: this.options.env(),
        timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: this.stopped.signal,
        prefix: 'agide-summary-',
        run: this.options.run ?? hostToolsProcess(undefined, undefined, 'keep'),
        ...(this.options.tempRoot === undefined ? {} : { tempRoot: this.options.tempRoot }),
      });
    } catch (error) {
      throw new SummaryError('failed', failureReason(error));
    }
    const result = cliResultOf(stdout);
    const summary = result.kind === 'text' ? summaryTextOf(result.text) : '';
    if (summary === '') throw new SummaryError('failed', result.kind === 'text' ? 'The model returned no text.' : RESULT_REASONS[result.kind]);
    return { summary, model: SUMMARY_MODEL, generatedAt: this.now().toISOString(), transcriptBytes: input.transcriptBytes, turns };
  }

  private input(request: SummaryRequest) {
    try {
      return readSummaryInput(request.transcriptPath, request.transcriptRoot);
    } catch {
      throw new SummaryError('no_input', 'The transcript of this session cannot be read yet.');
    }
  }
}

/** The app's text for a run that could not finish: a refusal of `HostTools` carries its own fixed text, a stop at the budget has the text of its envelope, anything else the exit status. */
function failureReason(error: unknown): string {
  if (error instanceof IsolationError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ABORT_ERR') return CANCELLED;
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'The summary run wrote more output than the app reads and was stopped.';
  if ((error as { killed?: unknown } | null)?.killed === true) return 'The summary run took too long and was stopped.';
  if (stoppedAtBudget(error)) return RESULT_REASONS.budget;
  return typeof code === 'number' ? `The summary run ended with an error (exit status ${code}).` : 'The summary run could not start.';
}
