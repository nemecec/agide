import { hostTools } from '../isolation/hostTools';
import { resolveClaudeBinary } from '../session/env';

/** What one run of the CLI needs. `inputFile` becomes its standard input; the arguments and the environment hold no transcript text. */
export interface SummaryCall {
  readonly args: readonly string[];
  readonly inputFile: string;
  readonly env: Record<string, string>;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
  /** Bytes of standard output; above it the process is killed. Default 1 MiB. */
  readonly outputLimit?: number;
}

/** Starts the CLI and resolves with what it wrote to standard output; rejects when it cannot start or fails. */
export type SummaryProcess = (call: SummaryCall) => Promise<string>;

/**
 * What a program writes after the signal that stops it, and what is still in its pipes when it fails. `drop` closes the pipes
 * at once, so the run ends with its process. `keep` waits for the end of the output too, for `KILL_GRACE_MS` at most: a child
 * of the program can hold the pipes open.
 */
export type LateOutput = 'keep' | 'drop';

export interface RunOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly timeout?: number;
  /** Bytes of standard output, and of standard error; above it the program is stopped. */
  readonly maxBuffer: number;
  readonly signal?: AbortSignal | undefined;
  /** Default `keep`. */
  readonly lateOutput?: LateOutput;
}

export interface RunOutput {
  readonly stdout: string;
  readonly stderr: string;
}

const OUTPUT_LIMIT = 1024 * 1024;
/** How long a program has to end after the stop signal, and again after the kill. Then the run ends without it, so a process that hangs never holds the queue of its profile. */
export const KILL_GRACE_MS = 2_000;
/** How long a dispose waits for the runs that it stopped: a program that outlives the kill does not hold the quit of the app. */
export const STOPPED_RUNS_WAIT_MS = KILL_GRACE_MS + 1_000;
/** The shell only redirects the standard input from the file named by its first argument and starts the program after it: no text of a transcript is ever part of the script. */
const REDIRECT_SCRIPT = 'exec "$@" < "$0"';

const cancelled = (): Error => Object.assign(new Error('the run was cancelled'), { code: 'ABORT_ERR' });

/**
 * The summary run through `HostTools`: the CLI is found outside the directories an agent may write, the program starts
 * with the explicit environment of the call and a PATH that `HostTools` sets, and its standard input is the prompt file.
 * `HostTools` offers no input of its own, so the system shell opens the file. `purpose` names the caller in the refusal text
 * of a CLI that is not found. A caller that reads the answer of a run that failed, such as its cost, passes `keep`.
 */
export function hostToolsProcess(binary: () => string = () => resolveClaudeBinary(), purpose = 'the Claude CLI for session summaries', lateOutput: LateOutput = 'drop'): SummaryProcess {
  return async (call) => {
    const claude = hostTools().require(binary(), [], purpose);
    const { stdout } = await superviseRun('sh', ['-c', REDIRECT_SCRIPT, call.inputFile, claude, ...call.args], {
      env: call.env,
      cwd: call.cwd,
      timeout: call.timeoutMs,
      maxBuffer: call.outputLimit ?? OUTPUT_LIMIT,
      signal: call.signal,
      lateOutput,
    });
    return stdout;
  };
}

/** Runs a program and settles when it has ended; `superviseRun` names the limits. An aborted signal starts nothing. */
export async function runUntilEnded(program: string, args: readonly string[], options: RunOptions): Promise<RunOutput> {
  if (options.signal?.aborted === true) throw Object.assign(cancelled(), { stdout: '', stderr: '' });
  return superviseRun(program, args, options);
}

/**
 * The one ending of every headless run. The time limit, an abort, too much output and a broken pipe stop the program:
 * SIGTERM, after the grace SIGKILL, and after a second grace the run ends without it. The run settles once, with the reason
 * of the stop when there is one; an error carries the output that was read.
 */
function superviseRun(program: string, args: readonly string[], options: RunOptions): Promise<RunOutput> {
  return new Promise((resolve, reject) => {
    const keep = options.lateOutput !== 'drop';
    let failure: Error | undefined;
    let result: (RunOutput & { readonly error: Error | null }) | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let exited = false;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(grace);
      options.signal?.removeEventListener('abort', abort);
      const output = { stdout: result?.stdout ?? '', stderr: result?.stderr ?? '' };
      const error = failure ?? result?.error;
      if (error) reject(Object.assign(error, output));
      else resolve(output);
    };
    /** A program that did not start has no process. */
    const ended = (): boolean => exited || child?.pid === undefined;
    const settleWhenOver = (): void => {
      if (ended() && (result !== undefined || (failure !== undefined && !keep))) settle();
    };
    // The output limit is counted here, so that every stop has the same escalation and waits for the exit.
    const child = hostTools().execFile(program, args, { env: options.env, ...(options.cwd === undefined ? {} : { cwd: options.cwd }), maxBuffer: Infinity }, (error, stdout, stderr) => {
      result = { error, stdout, stderr };
      settleWhenOver();
    });
    const closeOutput = (): void => {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const afterGrace = (act: () => void): void => {
      clearTimeout(grace);
      grace = setTimeout(act, KILL_GRACE_MS);
    };
    const kill = (): void => {
      closeOutput();
      afterGrace(settle);
      if (!ended()) child?.kill('SIGKILL');
    };
    const stop = (error: Error): void => {
      if (settled || failure !== undefined) return;
      failure = error;
      if (!keep) closeOutput();
      settleWhenOver();
      if (settled) return;
      afterGrace(kill);
      if (!ended()) child?.kill('SIGTERM');
    };
    child?.once('exit', (code, signal) => {
      exited = true;
      if (code !== 0 || signal !== null) {
        if (!keep) closeOutput();
        else if (failure === undefined) afterGrace(closeOutput);
      }
      settleWhenOver();
    });
    child?.on('error', stop);
    for (const stream of [child?.stdout, child?.stderr]) {
      let bytes = 0;
      stream?.on('data', (chunk: string | Buffer) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes <= options.maxBuffer) return;
        closeOutput();
        stop(Object.assign(new Error('the output limit was exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }));
      });
      stream?.on('error', stop);
    }
    const abort = (): void => stop(cancelled());
    if (options.timeout !== undefined) limit = setTimeout(() => stop(Object.assign(new Error('the run took too long'), { killed: true })), options.timeout);
    if (options.signal?.aborted === true) abort();
    else options.signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Waits until the runs that a dispose stopped have ended, for `STOPPED_RUNS_WAIT_MS` at most. Never rejects. */
export async function untilStopped(runs: Iterable<Promise<unknown>>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOPPED_RUNS_WAIT_MS)));
  await Promise.race([Promise.allSettled(runs), limit]);
  clearTimeout(timer);
}
