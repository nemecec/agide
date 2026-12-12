import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectFolderOf } from '../session/projectFolder';
import { hostToolsProcess, type SummaryProcess } from './summaryProcess';

/** One headless print run of the CLI: the prompt, the arguments and environment, and the limits of the call. */
export interface PrintRunInput {
  readonly prompt: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly timeoutMs: number;
  /** Bytes of standard output; above it the process is killed and the run fails. Default: the limit of `hostToolsProcess`. */
  readonly outputLimit?: number;
  readonly signal?: AbortSignal;
  readonly run?: SummaryProcess;
  /** Where the directory of the run is made. Default: the system's temporary directory. */
  readonly tempRoot?: string;
  /** The name prefix of the directory of the run, such as `agide-summary-`. */
  readonly prefix: string;
}

/**
 * The CLI makes a directory for the working directory of a run under `projects/` of its configuration directory, with an
 * empty `memory` directory in it, even without a session file. The directory of a run has a random name, so no other
 * session shares it, and `rmdir` removes a directory only when it is empty: a file that the CLI did write stays.
 */
function removeProjectDirectory(env: Record<string, string>, cwd: string): void {
  try {
    const configDir = env['CLAUDE_CONFIG_DIR'] ?? join(env['HOME'] ?? homedir(), '.claude');
    const directory = join(configDir, 'projects', projectFolderOf(realpathSync(cwd)));
    for (const path of [join(directory, 'memory'), directory]) rmdirSync(path);
  } catch {
    // The CLI made no such directory, or it holds a file.
  }
}

/**
 * Runs the CLI once in a directory of its own: the prompt file (0600) is its standard input, and an empty working directory
 * (0700) is its working directory. Both go when the run ends, as does the empty project directory the CLI makes. Resolves
 * with the standard output; rejects with the error of the process.
 */
export async function runPrint(input: PrintRunInput): Promise<string> {
  const directory = mkdtempSync(join(input.tempRoot ?? tmpdir(), input.prefix));
  try {
    const cwd = join(directory, 'work');
    mkdirSync(cwd, { mode: 0o700 });
    const inputFile = join(directory, 'prompt.txt');
    writeFileSync(inputFile, input.prompt, { mode: 0o600 });
    try {
      return await (input.run ?? hostToolsProcess())({
        args: input.args,
        inputFile,
        env: input.env,
        cwd,
        timeoutMs: input.timeoutMs,
        ...(input.outputLimit === undefined ? {} : { outputLimit: input.outputLimit }),
        signal: input.signal,
      });
    } finally {
      removeProjectDirectory(input.env, cwd);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
