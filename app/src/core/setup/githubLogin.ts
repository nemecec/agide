import type { Timers } from '../inbox/ViewTracker';
import type { GithubLoginProgress } from './types';

/** `gh auth login` without prompts: the browser flow, the token in the profile's gh folder, no ssh key step. */
export const GITHUB_LOGIN_ARGS: readonly string[] = ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--insecure-storage', '--skip-ssh-key', '--clipboard=false'];

export const GITHUB_LOGIN_TIMEOUT_MS = 15 * 60_000;

/** The child process of one sign-in. Output is the text of standard output and standard error in arrival order. */
export interface GithubLoginProcess {
  onOutput(listener: (text: string) => void): void;
  onExit(listener: (exitCode: number | null) => void): void;
  /** Ends this child only. */
  kill(): void;
}

/** Starts `gh` with `args` and the environment given, with standard input closed. */
export type GithubLoginSpawn = (args: readonly string[], env: Record<string, string>) => GithubLoginProcess;

const CODE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const URL_TEXT = /https:\/\/[^\s<>"')]+/;
const BUFFER_MAX = 16 * 1024;

/** The one-time code and the verification address in the text gh writes while it waits. Both are for the user to read. */
export function parseLoginOutput(text: string): { code?: string; url?: string } {
  const code = CODE.exec(text)?.[1];
  const raw = URL_TEXT.exec(text)?.[0]?.replace(/[.,;]+$/, '');
  let url: string | undefined;
  if (raw !== undefined) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.hostname === 'github.com') url = parsed.href;
    } catch {
      url = undefined;
    }
  }
  return { ...(code === undefined ? {} : { code }), ...(url === undefined ? {} : { url }) };
}

export interface GithubLoginOptions {
  readonly spawn: GithubLoginSpawn;
  /** The environment of the profile's tools, or undefined when the profile has no folder of its own to sign in to. */
  readonly env: () => Record<string, string> | undefined;
  readonly timers: Timers;
  readonly emit: (progress: GithubLoginProgress) => void;
  /** Runs after exit code 0: the `gh auth status` check and what follows from it. True when the check says signed in. */
  readonly afterSuccess: () => Promise<boolean>;
  readonly timeoutMs?: number;
}

/**
 * One in-app GitHub sign-in at a time. The code and the address reach the user through `emit`; nothing of the
 * environment and no output other than those two is passed on.
 */
export class GithubLogin {
  private child: GithubLoginProcess | undefined;
  private timer: unknown;
  private progress: GithubLoginProgress | undefined;
  private disposed = false;

  constructor(private readonly options: GithubLoginOptions) {}

  get running(): boolean {
    return this.child !== undefined;
  }

  /** The state of the sign-in that runs, or of the latest one; undefined before the first start. */
  current(): GithubLoginProgress | undefined {
    return this.progress;
  }

  /** Starts a sign-in. While one runs, returns its state and starts nothing. */
  start(): GithubLoginProgress {
    if (this.child !== undefined && this.progress !== undefined) return this.progress;
    const env = this.options.env();
    if (env === undefined) return this.publish({ state: 'failed', message: 'This profile has no folder of its own for the GitHub sign-in.' });
    let child: GithubLoginProcess;
    try {
      child = this.options.spawn(GITHUB_LOGIN_ARGS, env);
    } catch {
      return this.publish({ state: 'failed', message: 'The gh tool could not be started. Check that it is installed.' });
    }
    this.child = child;
    let buffer = '';
    let announced = false;
    const publishNow = this.publish({ state: 'waiting' });
    child.onOutput((text) => {
      if (this.child !== child || announced) return;
      buffer = (buffer + text).slice(-BUFFER_MAX);
      const found = parseLoginOutput(buffer);
      if (found.code !== undefined && found.url !== undefined) {
        announced = true;
        this.publish({ state: 'waiting', code: found.code, url: found.url });
      }
    });
    child.onExit((exitCode) => void this.exited(child, exitCode));
    this.timer = this.options.timers.setTimeout(() => this.timeout(child), this.options.timeoutMs ?? GITHUB_LOGIN_TIMEOUT_MS);
    return publishNow;
  }

  /** Ends the running sign-in. Returns false when none runs. */
  cancel(): boolean {
    const child = this.child;
    if (child === undefined) return false;
    this.release();
    child.kill();
    this.publish({ state: 'cancelled' });
    return true;
  }

  /** Ends a running sign-in without an event, at the end of the app. */
  dispose(): void {
    this.disposed = true;
    const child = this.child;
    this.release();
    child?.kill();
  }

  private release(): void {
    if (this.timer !== undefined) this.options.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.child = undefined;
  }

  private timeout(child: GithubLoginProcess): void {
    if (this.child !== child) return;
    this.release();
    child.kill();
    this.publish({ state: 'failed', message: 'The sign-in took longer than 15 minutes and was stopped. Start it again when you are ready.' });
  }

  private async exited(child: GithubLoginProcess, exitCode: number | null): Promise<void> {
    if (this.child !== child) return;
    this.release();
    if (exitCode !== 0) {
      this.publish({ state: 'failed', message: `The gh tool stopped before the sign-in finished (exit code ${exitCode ?? 'none'}).` });
      return;
    }
    const signedIn = await this.options.afterSuccess().catch(() => false);
    if (this.disposed) return;
    this.publish(signedIn ? { state: 'done' } : { state: 'failed', message: 'The gh tool finished, but the check still says this profile is not signed in.' });
  }

  private publish(progress: GithubLoginProgress): GithubLoginProgress {
    this.progress = progress;
    this.options.emit(progress);
    return progress;
  }
}
