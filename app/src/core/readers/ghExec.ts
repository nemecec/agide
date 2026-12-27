import { runUntilEnded } from '../summary/summaryProcess';
import { ExecError, type Exec } from '../tasks/exec';

export function ghExec(signal: AbortSignal): Exec {
  return async (program, args, options) => {
    try {
      return await runUntilEnded(program, args, { env: options.env, timeout: options.timeoutMs, maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024, signal });
    } catch (error) {
      throw new ExecError(error instanceof Error ? error.message : String(error), String((error as { stderr?: unknown })?.stderr ?? ''));
    }
  };
}
