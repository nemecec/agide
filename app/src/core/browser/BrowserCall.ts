import { CommandError } from '../commands/index';
import type { Caller } from '../commands/types';

/**
 * One call of an entry point of the browser tools, from its checks to its last action; a batch is one call. Its signal
 * aborts with the signal of the caller, or when the app ends the call.
 */
export class BrowserCall {
  /** The tabs the call works on. */
  readonly leaves = new Set<string>();
  /** The tabs the call acts on, from its first acting action there to the end of the call. */
  readonly acting = new Set<string>();
  /** The checks of the running action, which run again when the tree, a session or an observation changes. */
  readonly checks = new Map<string, () => void>();
  /** True while an acting action works on a page. */
  running = false;
  private readonly controller = new AbortController();
  private readonly onOuterAbort = (): void => this.end(new CommandError('failed', 'the call was cancelled'));

  constructor(
    private readonly from: Caller,
    private readonly folderOf: (sessionId: string) => string | undefined,
    private readonly outer: AbortSignal | undefined,
  ) {
    if (outer?.aborted === true) this.onOuterAbort();
    else outer?.addEventListener('abort', this.onOuterAbort, { once: true });
  }

  /** The caller with the present folder of its session, which can move while the call runs. */
  get caller(): Caller {
    if (this.from.kind !== 'mcp') return this.from;
    const folderId = this.folderOf(this.from.sessionId);
    if (folderId === undefined) throw new CommandError('out_of_scope', 'the session has no folder');
    return { ...this.from, folderId };
  }

  /** The session of the caller, also when it has no folder; `undefined` for the user. */
  get sessionId(): string | undefined {
    return this.from.kind === 'mcp' ? this.from.sessionId : undefined;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Ends the call with the error the agent reads. The page keeps what a running action already did, and the error says so. */
  end({ code, message }: CommandError): void {
    this.controller.abort(new CommandError(code, this.running ? `${message}; a part of the action may have run` : message));
  }

  /** Waits for `ms`; the timer goes with the call. */
  async wait(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await this.step(() => new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))));
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs one step of the call. The answer ends with the call, also while the work hangs on the page, such as on a dialog
   * that the action opened; the work itself reads the signal before it does more.
   */
  async step<T>(work: () => Promise<T>): Promise<T> {
    const { signal } = this;
    signal.throwIfAborted();
    let onAbort = (): void => undefined;
    const ended = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason as CommandError);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([work(), ended]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  dispose(): void {
    this.outer?.removeEventListener('abort', this.onOuterAbort);
  }
}
