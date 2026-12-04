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
}

/** Starts the CLI and resolves with what it wrote to standard output; rejects when it cannot start or fails. */
export type SummaryProcess = (call: SummaryCall) => Promise<string>;

const OUTPUT_LIMIT = 1024 * 1024;
/** The shell only redirects the standard input from the file named by its first argument and starts the program after it: no text of a transcript is ever part of the script. */
const REDIRECT_SCRIPT = 'exec "$@" < "$0"';

/**
 * The summary run through `HostTools`: the CLI is found outside the directories an agent may write, the program starts
 * with the explicit environment of the call and a PATH that `HostTools` sets, and its standard input is the prompt file.
 * `HostTools` offers no input of its own, so the system shell opens the file.
 */
export function hostToolsProcess(binary: () => string = () => resolveClaudeBinary()): SummaryProcess {
  return async (call) => {
    const tools = hostTools();
    const claude = tools.require(binary(), [], 'the Claude CLI for session summaries');
    const { stdout } = await tools.run('sh', ['-c', REDIRECT_SCRIPT, call.inputFile, claude, ...call.args], {
      env: call.env,
      cwd: call.cwd,
      timeout: call.timeoutMs,
      maxBuffer: OUTPUT_LIMIT,
      ...(call.signal === undefined ? {} : { signal: call.signal }),
    });
    return stdout;
  };
}
