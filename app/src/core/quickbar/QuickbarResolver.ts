import { IsolationError } from '../isolation/types';
import { detectSecret } from '../review/rules/secrets';
import { cliResultOf, stoppedAtBudget } from '../summary/cliResult';
import { runPrint } from '../summary/printRun';
import { hostToolsProcess, untilStopped, type SummaryProcess } from '../summary/summaryProcess';
import { summaryArgs } from '../summary/summaryPrompt';
import type { QuickbarEntry, QuickbarFacts } from './allowList';
import { answerError, answerOf, type QuickbarAnswer } from './answer';
import { catalogueOf } from './catalogue';
import { assistantPart } from './askPrefix';
import { assistantAnswer, localProposal } from './localRules';
import { quickbarPrompt } from './prompt';
import type { QuickbarSettingsStore } from './settingsStore';
import { QUICKBAR_OUTPUT_MAX_BYTES, QUICKBAR_TEXT_MAX, QUICKBAR_TIMEOUT_MS, type QuickbarMode, type QuickbarResolveResult } from './types';

export const QUICKBAR_PURPOSE = 'the Claude CLI for the quick bar';

export interface QuickbarResolverDeps {
  readonly facts: QuickbarFacts;
  readonly settings: QuickbarSettingsStore;
  /** Whether the profile is signed in (checkClaudeLogin); called only after a run that ended with an error. */
  readonly login: () => Promise<boolean>;
  readonly env: () => Record<string, string>;
  /** Default: `hostToolsProcess` with `QUICKBAR_PURPOSE` that keeps the late output, which holds the envelope of a run that failed. */
  readonly run?: SummaryProcess;
  readonly now?: () => Date;
  readonly timeoutMs?: number;
  readonly tempRoot?: string;
  /** The list the bar proposes from. Default `QUICKBAR_ALLOW_LIST`. */
  readonly entries?: readonly QuickbarEntry[];
}

export interface QuickbarResolveInput {
  readonly text: string;
  readonly requestId: string;
  readonly mode: QuickbarMode;
  readonly leafId?: string | undefined;
}

const MESSAGES = {
  empty: 'Type a pull request link, a Jira key, a command name or what to do.',
  tooLong: `The text is longer than ${QUICKBAR_TEXT_MAX} characters.`,
  modelOff: 'Model help is off in the profile settings. Pull request links, Jira keys and command names work.',
  looksSecret: 'This text looks like it holds a secret, so it is not sent to Claude.',
  notSignedIn: 'The app could not confirm a Claude login for this profile. Pull request links, Jira keys and command names work.',
  failed: 'The Claude run ended with an error.',
  budget: 'The run stopped at its budget.',
  timeout: 'Claude took too long to answer.',
  cancelled: 'The request was cancelled.',
  badOutput: 'Claude\'s answer could not be read.',
} as const;

/** A local resolve that no rule answers: nothing is sent. */
const NONE = { status: 'none' } as const;

/** Control characters become spaces; the text is trimmed. */
const cleanText = (text: string): string => text.replace(/\p{Cc}/gu, ' ').trim();

interface Run {
  readonly requestId: string;
  readonly controller: AbortController;
}

/**
 * Assistant text is answered by its rule and never reaches the model.
 * The resolve of section 4: the local rules first, then, for a full resolve that no rule answers, one headless run of the CLI
 * when model help is on and the text does not look like a secret. One request at a time: a full resolve is registered when it
 * starts and until it ends, and a newer full resolve, `cancel` and `dispose` abort it, whatever it is doing; its answer is then
 * `cancelled`. The login check runs only after a run that failed, and never for a request that was cancelled or superseded.
 */
export class QuickbarResolver {
  private current: Run | undefined;
  private disposed = false;
  /** The runs of the CLI whose process has not ended; an aborted one stays here until it has. */
  private readonly prints = new Set<Promise<string>>();

  constructor(private readonly deps: QuickbarResolverDeps) {}

  async resolve(input: QuickbarResolveInput): Promise<QuickbarResolveResult> {
    return { requestId: input.requestId, ...(await this.answer(input)) };
  }

  /** Aborts the running full resolve, if any; with a requestId only that request. Answers whether one was aborted. */
  cancel(requestId?: string): boolean {
    const current = this.current;
    if (current === undefined || (requestId !== undefined && requestId !== current.requestId)) return false;
    current.controller.abort();
    this.current = undefined;
    return true;
  }

  /** Aborts the running full resolve; its directory, with the prompt file, goes at once. Settles when the process of every run has ended, or after the limit of `untilStopped`. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancel();
    await untilStopped(this.prints);
  }

  private begin(requestId: string): Run {
    this.cancel();
    const run: Run = { requestId, controller: new AbortController() };
    this.current = run;
    return run;
  }

  private async answer(input: QuickbarResolveInput): Promise<QuickbarAnswer | typeof NONE> {
    const run = input.mode === 'full' ? this.begin(input.requestId) : undefined;
    try {
      return await this.decide(input, run);
    } finally {
      if (run !== undefined && this.current === run) this.current = undefined;
    }
  }

  private async decide(input: QuickbarResolveInput, run: Run | undefined): Promise<QuickbarAnswer | typeof NONE> {
    const part = assistantPart(input.text);
    if (part !== undefined) {
      if (part.trim() === '' && input.mode === 'local') return NONE;
      return assistantAnswer(part);
    }
    const text = cleanText(input.text);
    if (text === '') return input.mode === 'local' ? NONE : answerError('empty', MESSAGES.empty);
    if ([...text].length > QUICKBAR_TEXT_MAX) return answerError('too_long', MESSAGES.tooLong);
    const context = { facts: this.deps.facts, leafId: input.leafId, ...(this.deps.entries === undefined ? {} : { entries: this.deps.entries }) };
    const local = await localProposal(text, context);
    if (run?.controller.signal.aborted) return answerError('cancelled', MESSAGES.cancelled);
    if (local !== undefined) return local;
    if (run === undefined) return NONE;
    if (!this.deps.settings.get().modelHelp) return answerError('model_off', MESSAGES.modelOff);
    if (detectSecret(text) !== undefined) return answerError('looks_secret', MESSAGES.looksSecret);
    if (this.disposed) return answerError('cancelled', MESSAGES.cancelled);
    return this.runModel(text, run, context);
  }

  private async runModel(text: string, run: Run, context: Parameters<typeof answerOf>[1]): Promise<QuickbarAnswer> {
    let stdout: string;
    let print: Promise<string> | undefined;
    try {
      print = runPrint({
        prompt: quickbarPrompt(catalogueOf(this.deps.facts, this.deps.entries), text),
        args: summaryArgs(),
        env: this.deps.env(),
        timeoutMs: this.deps.timeoutMs ?? QUICKBAR_TIMEOUT_MS,
        outputLimit: QUICKBAR_OUTPUT_MAX_BYTES,
        signal: run.controller.signal,
        run: this.deps.run ?? hostToolsProcess(undefined, QUICKBAR_PURPOSE, 'keep'),
        prefix: 'agide-quickbar-',
        ...(this.deps.tempRoot === undefined ? {} : { tempRoot: this.deps.tempRoot }),
      });
      this.prints.add(print);
      stdout = await print;
    } catch (error) {
      return this.failure(error, run);
    } finally {
      if (print !== undefined) this.prints.delete(print);
    }
    const result = cliResultOf(stdout);
    if (result.kind === 'unreadable') return answerError('bad_output', MESSAGES.badOutput);
    if (result.kind === 'budget') return answerError('failed', MESSAGES.budget);
    if (result.kind === 'error') return this.afterFailedRun(run);
    const answer = await answerOf(result.text, context);
    return run.controller.signal.aborted ? answerError('cancelled', MESSAGES.cancelled) : answer;
  }

  /** Step 1 of section 4.5: the error of the process, in order. */
  private failure(error: unknown, run: Run): Promise<QuickbarAnswer> | QuickbarAnswer {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 'ABORT_ERR') return answerError('cancelled', MESSAGES.cancelled);
    if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return answerError('bad_output', MESSAGES.badOutput);
    if ((error as { killed?: unknown } | null)?.killed === true) return answerError('timeout', MESSAGES.timeout);
    if (error instanceof IsolationError) return answerError('no_cli', error.message);
    // Only an exit status says that the CLI ran and failed. A directory or file that could not be made, a shell that did not start or a signal says nothing of the login.
    if (typeof code !== 'number') return answerError('failed', MESSAGES.failed);
    if (stoppedAtBudget(error) && !run.controller.signal.aborted) return answerError('failed', MESSAGES.budget);
    return this.afterFailedRun(run);
  }

  /** The login check after a failed run: skipped for a request that was aborted; its answer is dropped after an abort. */
  private async afterFailedRun(run: Run): Promise<QuickbarAnswer> {
    if (run.controller.signal.aborted) return answerError('cancelled', MESSAGES.cancelled);
    const signedIn = await this.deps.login().catch(() => false);
    if (run.controller.signal.aborted) return answerError('cancelled', MESSAGES.cancelled);
    return signedIn ? answerError('failed', MESSAGES.failed) : answerError('not_signed_in', MESSAGES.notSignedIn);
  }
}
