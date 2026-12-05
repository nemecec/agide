import type { StartChecks } from '../../../core/browser/extensions/types';

export interface StartCheckDeps {
  /** The installer's checks of the approved copies and the offers. */
  run(): Promise<StartChecks>;
  passed(checks: StartChecks): void;
  /** The first failure after start or after a success; a failure that follows a failure is only logged. */
  failed(): void;
  log(error: unknown): void;
}

/**
 * The host loads an approved version only after the checks have compared its files with the record. Until a check succeeds the
 * host loads no extension; after a failed check, the next command that changes what the sessions load checks again first.
 */
export class StartCheckGate {
  private passedOnce = false;
  private failureNoticed = false;
  private closed = false;
  private current: Promise<void>;

  constructor(private readonly deps: StartCheckDeps) {
    this.current = this.check();
  }

  /** After close, a check that settles hands nothing on: no notice, no offers. */
  close(): void {
    this.closed = true;
  }

  /** Settles when the current check is done; it never rejects. */
  ready(): Promise<void> {
    return this.current;
  }

  /** What `load` gives when a check has passed; nothing before. */
  entries<T>(load: () => readonly T[]): readonly T[] {
    return this.passedOnce ? load() : [];
  }

  /** After a failed check, checks again; settles when the gate has its answer. */
  retry(): Promise<void> {
    this.current = this.current.then(() => (this.passedOnce ? undefined : this.check()));
    return this.current;
  }

  private async check(): Promise<void> {
    let checks: StartChecks;
    try {
      checks = await this.deps.run();
    } catch (error) {
      if (this.closed) return;
      this.deps.log(error);
      if (this.failureNoticed) return;
      this.failureNoticed = true;
      this.deps.failed();
      return;
    }
    if (this.closed) return;
    this.passedOnce = true;
    this.failureNoticed = false;
    try {
      this.deps.passed(checks);
    } catch (error) {
      this.deps.log(error);
    }
  }
}

/** Settles when the promise settles or after `ms`, whichever comes first; the timer is cleared either way. */
export function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise.then(() => undefined), limit]).finally(() => clearTimeout(timer));
}
