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

const OUTPUT_LIMIT = 1024 * 1024;
/** How long the CLI has to end after the stop signal, and again after the kill. Then the run ends without it, so a process that hangs never holds the queue of its profile. */
const STOP_GRACE_MS = 2000;
/** The shell only redirects the standard input from the file named by its first argument and starts the program after it: no text of a transcript is ever part of the script. */
const REDIRECT_SCRIPT = 'exec "$@" < "$0"';

/**
 * The summary run through `HostTools`: the CLI is found outside the directories an agent may write, the program starts
 * with the explicit environment of the call and a PATH that `HostTools` sets, and its standard input is the prompt file.
 * `HostTools` offers no input of its own, so the system shell opens the file. `purpose` names the caller in the refusal text
 * of a CLI that is not found.
 */
export function hostToolsProcess(binary: () => string = () => resolveClaudeBinary(), purpose = 'the Claude CLI for session summaries'): SummaryProcess {
  return async (call) => {
    const tools = hostTools();
    const claude = tools.require(binary(), [], purpose);
    return new Promise<string>((resolve, reject) => {
      let failure: Error | undefined;
      let escalation: ReturnType<typeof setTimeout> | undefined;
      let exited = false;
      let settled = false;
      let result: { error: Error | null; stdout: string } | undefined;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        clearTimeout(escalation);
        call.signal?.removeEventListener('abort', abort);
        const error = failure ?? result?.error;
        if (error) reject(error);
        else resolve(result?.stdout ?? '');
      };
      /** The run waits for the end of its process, and without a failure for its whole output too. A child that did not start has no process. */
      const settleWhenOver = (): void => {
        const ended = exited || child?.pid === undefined;
        if (ended && (failure !== undefined || result !== undefined)) settle();
      };
      // Own the output limit so every stop gets the same escalation and waits for exit.
      const child = tools.execFile('sh', ['-c', REDIRECT_SCRIPT, call.inputFile, claude, ...call.args], { env: call.env, cwd: call.cwd, maxBuffer: Infinity }, (error, stdout) => {
        result = { error, stdout };
        settleWhenOver();
      });
      const detachOutput = (): void => {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
      };
      const kill = (): void => {
        escalation = setTimeout(settle, STOP_GRACE_MS);
        child?.kill('SIGKILL');
      };
      const stop = (error: Error): void => {
        if (failure !== undefined) return;
        failure = error;
        detachOutput();
        settleWhenOver();
        if (settled) return;
        escalation = setTimeout(kill, STOP_GRACE_MS);
        child?.kill('SIGTERM');
      };
      child?.once('exit', (code, signal) => {
        exited = true;
        if (code !== 0 || signal !== null) detachOutput();
        settleWhenOver();
      });
      child?.on('error', stop);
      for (const stream of [child?.stdout, child?.stderr]) {
        let bytes = 0;
        stream?.on('data', (chunk: string | Buffer) => {
          bytes += Buffer.byteLength(chunk);
          if (bytes > (call.outputLimit ?? OUTPUT_LIMIT)) stop(Object.assign(new Error('the output limit was exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }));
        });
        stream?.on('error', stop);
      }
      const abort = (): void => stop(Object.assign(new Error('the run was cancelled'), { code: 'ABORT_ERR' }));
      const limit = setTimeout(() => stop(Object.assign(new Error('the run took too long'), { killed: true })), call.timeoutMs);
      if (call.signal?.aborted === true) abort();
      else call.signal?.addEventListener('abort', abort, { once: true });
    });
  };
}
