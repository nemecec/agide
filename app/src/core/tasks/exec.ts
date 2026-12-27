import { hostGit, type GitOutput } from '../isolation/hostGit';
import { hostTools } from '../isolation/hostTools';

export interface ExecOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBuffer?: number;
  /** How stdout is decoded; `latin1` keeps every byte, for output that is written back unchanged. Default `utf8`. */
  readonly encoding?: 'utf8' | 'latin1';
}

export interface ExecResult {
  readonly stdout: string;
  /** What the call left out of the repository; the fields are those of `hostGit`. */
  readonly git?: Pick<GitOutput, 'ignored' | 'misplaced' | 'leftOutHooks' | 'runsHooks'>;
}

/** Runs a program without a shell. Every caller passes values as separate arguments and a program name, which `hostTools` finds outside the directories an agent may write. */
export type Exec = (file: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;

export class ExecError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'ExecError';
  }

  /** The first line of stderr that is not a warning or a hint, else its first non-empty line, or the message. */
  get firstLine(): string {
    const lines = this.stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    return lines.find((line) => !/^(?:warning|hint):/i.test(line)) ?? lines[0] ?? this.message;
  }
}

export const execFileNoShell: Exec = (file, args, { env, timeoutMs, encoding = 'utf8', maxBuffer = 8 * 1024 * 1024 }) =>
  file === 'git' ? hostGit(args, { env, timeout: timeoutMs, maxBuffer }).then((git) => ({ stdout: git.stdout.toString(encoding), git }), (error: Error & { stderr?: Buffer }) => { throw new ExecError(error.message, error.stderr?.toString() ?? error.message); }) : new Promise((resolve, reject) => {
    hostTools().execFile(file, args, { env, timeout: timeoutMs, maxBuffer, encoding }, (error, stdout, stderr) => {
      if (error) reject(new ExecError(error.message, String(stderr)));
      else resolve({ stdout: String(stdout) });
    });
  });
