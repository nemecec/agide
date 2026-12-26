import type { QuickbarMode, QuickbarProposal, QuickbarResolveResult } from '../../core/quickbar/types';

/** An Enter that comes sooner after a preview appeared than this is ignored: the user has not read the preview yet. */
export const ENTER_GUARD_MS = 250;
/** The wait after the last key before the bar asks for the local rules. */
export const LOCAL_DELAY_MS = 120;

export type QuickbarPhase = 'idle' | 'resolving' | 'preview' | 'running' | 'error';

export interface QuickbarFailure {
  readonly message: string;
  /** The model's reason, for an answer that no command fits. */
  readonly reason?: string;
}

export interface QuickbarState {
  readonly open: boolean;
  readonly phase: QuickbarPhase;
  readonly text: string;
  /** Names the opening that issued the request ids, so an id of an earlier opening is never the latest. */
  readonly session: string;
  readonly issued: number;
  /** The request whose answer may apply. Typing, an answer and closing clear it. */
  readonly requestId: string | undefined;
  readonly proposal: QuickbarProposal | undefined;
  /** When the preview appeared, in the milliseconds of the caller's clock. */
  readonly shownAt: number | undefined;
  readonly failure: QuickbarFailure | undefined;
}

export type QuickbarAction =
  | { readonly type: 'open'; readonly session: string }
  | { readonly type: 'close' }
  | { readonly type: 'type'; readonly text: string }
  /** A paste that the field does not take. */
  | { readonly type: 'refuse'; readonly message: string }
  | { readonly type: 'local_due' }
  | { readonly type: 'enter'; readonly at: number; readonly repeat: boolean }
  | { readonly type: 'answered'; readonly requestId: string; readonly result: QuickbarResolveResult; readonly at: number }
  | { readonly type: 'finished'; readonly proposalId: string; readonly failure?: QuickbarFailure };

/** What the caller does after a step. The model itself touches nothing outside its state. */
export type QuickbarEffect =
  /** Starts, or restarts, the wait of `LOCAL_DELAY_MS` that ends with `local_due`. */
  | { readonly kind: 'local_timer' }
  | { readonly kind: 'resolve'; readonly requestId: string; readonly mode: QuickbarMode; readonly text: string }
  | { readonly kind: 'cancel'; readonly requestId: string }
  | { readonly kind: 'run'; readonly proposal: QuickbarProposal };

export interface QuickbarStep {
  readonly state: QuickbarState;
  readonly effects: readonly QuickbarEffect[];
}

export const CLOSED: QuickbarState = {
  open: false,
  phase: 'idle',
  text: '',
  session: '',
  issued: 0,
  requestId: undefined,
  proposal: undefined,
  shownAt: undefined,
  failure: undefined,
};

const stay = (state: QuickbarState): QuickbarStep => ({ state, effects: [] });

/** Back to idle with nothing shown and no request whose answer would apply. */
const cleared = (state: QuickbarState, patch: Partial<QuickbarState> = {}): QuickbarState => ({ ...state, phase: 'idle', requestId: undefined, proposal: undefined, shownAt: undefined, failure: undefined, ...patch });

/** The model run goes on in the app until it is cancelled. */
const cancelOf = (state: QuickbarState): readonly QuickbarEffect[] => (state.phase === 'resolving' && state.requestId !== undefined ? [{ kind: 'cancel', requestId: state.requestId }] : []);

function issue(state: QuickbarState): { readonly requestId: string; readonly issued: number } {
  const issued = state.issued + 1;
  return { requestId: `qb-${state.session}-${issued}`, issued };
}

/**
 * The state machine of 0053 section 2. Enter never runs anything that has not been shown as a preview: a proposal that
 * arrives only becomes the preview, and running it takes an Enter that is no key repeat and comes `ENTER_GUARD_MS` after
 * the preview appeared. An answer applies only when it belongs to the latest request, so an answer that arrives after
 * typing, after an Escape or after another request is dropped.
 */
export function reduce(state: QuickbarState, action: QuickbarAction): QuickbarStep {
  switch (action.type) {
    case 'open':
      return state.open ? stay(state) : stay({ ...CLOSED, open: true, session: action.session });

    case 'close':
      return state.open ? { state: CLOSED, effects: cancelOf(state) } : stay(state);

    case 'type': {
      if (!state.open || state.phase === 'running') return stay(state);
      const next = cleared(state, { text: action.text });
      return { state: next, effects: [...cancelOf(state), ...(action.text.trim() === '' ? [] : [{ kind: 'local_timer' } as const])] };
    }

    case 'refuse':
      if (state.phase === 'running' || !state.open) return stay(state);
      return { state: cleared(state, { phase: 'error', failure: { message: action.message } }), effects: cancelOf(state) };

    case 'local_due': {
      if (!state.open || state.phase !== 'idle' || state.requestId !== undefined || state.text.trim() === '') return stay(state);
      const { requestId, issued } = issue(state);
      return { state: { ...state, requestId, issued }, effects: [{ kind: 'resolve', requestId, mode: 'local', text: state.text }] };
    }

    case 'enter': {
      if (!state.open || action.repeat) return stay(state);
      if (state.phase === 'preview' && state.proposal !== undefined) {
        if (state.shownAt === undefined || action.at - state.shownAt < ENTER_GUARD_MS) return stay(state);
        const effects: readonly QuickbarEffect[] = [{ kind: 'run', proposal: state.proposal }];
        // A dialog action closes the bar and has no running state.
        return state.proposal.action.kind === 'dialog' ? { state: CLOSED, effects } : { state: { ...state, phase: 'running' }, effects };
      }
      if ((state.phase === 'idle' || state.phase === 'error') && state.text.trim() !== '') {
        const { requestId, issued } = issue(state);
        return { state: cleared(state, { phase: 'resolving', requestId, issued }), effects: [{ kind: 'resolve', requestId, mode: 'full', text: state.text }] };
      }
      return stay(state);
    }

    case 'answered': {
      if (!state.open || state.requestId === undefined || action.requestId !== state.requestId) return stay(state);
      const { result } = action;
      if (result.status === 'proposal') return stay(cleared(state, { phase: 'preview', proposal: result.proposal, shownAt: action.at }));
      if (result.status === 'none') return stay(cleared(state));
      return stay(cleared(state, { phase: 'error', failure: { message: result.message, ...(result.reason === undefined ? {} : { reason: result.reason }) } }));
    }

    case 'finished': {
      if (!state.open || state.phase !== 'running' || state.proposal?.proposalId !== action.proposalId) return stay(state);
      if (action.failure === undefined) return stay(CLOSED);
      return stay(cleared(state, { phase: 'error', failure: action.failure }));
    }
  }
}
