import type { QuickbarResolveResult } from '../../core/quickbar/types';
import type { RendererApi } from '../../shared/ipc';
import type { DialogRequest } from '../dialogs/dialogStore';
import { CLOSED, LOCAL_DELAY_MS, reduce, type QuickbarAction, type QuickbarEffect, type QuickbarState } from './quickbarModel';
import { runProposal } from './runProposal';

export interface QuickbarControllerDeps {
  readonly api: () => RendererApi;
  readonly openDialog: (request: DialogRequest) => void;
  /** The browser tab that had the keyboard when the bar opened; undefined for an open by the chord. */
  readonly leafId: () => string | undefined;
  /** Milliseconds, from one clock: the Enter guard compares two readings. */
  readonly now: () => number;
  /** Called when the bar starts an action, before the action moves the keyboard. */
  readonly onRun: () => void;
}

const UNREACHABLE = 'The quick bar could not reach the app.';

const failedResult = (requestId: string, message: string): QuickbarResolveResult => ({ status: 'error', requestId, code: 'failed', message });

const isResolveResult = (value: unknown): value is QuickbarResolveResult => typeof value === 'object' && value !== null && typeof (value as { status?: unknown }).status === 'string';

/** Holds the state of the bar and does what each step of `reduce` asks for: the timer, the calls to the app and the run. */
export class QuickbarController {
  private state: QuickbarState = CLOSED;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: QuickbarControllerDeps) {}

  getState = (): QuickbarState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  dispatch(action: QuickbarAction): void {
    const step = reduce(this.state, action);
    const changed = step.state !== this.state;
    this.state = step.state;
    if (!(step.state.open && step.state.phase === 'idle')) this.stopTimer();
    if (changed) for (const listener of this.listeners) listener();
    for (const effect of step.effects) this.perform(effect);
  }

  dispose(): void {
    this.stopTimer();
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private perform(effect: QuickbarEffect): void {
    switch (effect.kind) {
      case 'local_timer':
        this.stopTimer();
        this.timer = setTimeout(() => this.dispatch({ type: 'local_due' }), LOCAL_DELAY_MS);
        return;
      case 'resolve':
        this.resolve(effect);
        return;
      case 'cancel':
        void this.deps.api().invoke('quickbar_cancel', { requestId: effect.requestId });
        return;
      case 'run':
        this.deps.onRun();
        void runProposal(effect.proposal, { api: this.deps.api, openDialog: this.deps.openDialog }).then((failure) =>
          this.dispatch({ type: 'finished', proposalId: effect.proposal.proposalId, ...(failure === undefined ? {} : { failure: { message: failure } }) }),
        );
        return;
    }
  }

  private resolve({ requestId, mode, text }: Extract<QuickbarEffect, { kind: 'resolve' }>): void {
    const leafId = this.deps.leafId();
    const answer = (result: QuickbarResolveResult): void => this.dispatch({ type: 'answered', requestId, result, at: this.deps.now() });
    this.deps
      .api()
      .invoke<QuickbarResolveResult>('quickbar_resolve', { text, requestId, mode, ...(leafId === undefined ? {} : { leafId }) })
      .then(
        (result) => answer(result.ok ? (isResolveResult(result.value) ? result.value : failedResult(requestId, UNREACHABLE)) : failedResult(requestId, result.error.message)),
        () => answer(failedResult(requestId, UNREACHABLE)),
      );
  }
}
