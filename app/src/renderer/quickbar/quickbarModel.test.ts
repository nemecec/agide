import { describe, expect, it } from 'vitest';
import type { QuickbarAction as Action, QuickbarProposal, QuickbarResolveResult } from '../../core/quickbar/types';
import { CLOSED, ENTER_GUARD_MS, reduce, type QuickbarAction, type QuickbarEffect, type QuickbarState } from './quickbarModel';

const invokeAction: Action = { kind: 'invoke', commandId: 'layout_switch', input: { layoutId: 'pair' } };
const dialogAction: Action = { kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: null, source: 'acme/widgets#3' } };

const proposal = (action: Action = invokeAction, proposalId = 'qp_1'): QuickbarProposal => ({ proposalId, commandId: action.kind === 'invoke' ? action.commandId : 'task_start', origin: 'local', preview: 'Switch to the Pair layout', action });
const proposed = (requestId: string, found: QuickbarProposal = proposal()): QuickbarResolveResult => ({ status: 'proposal', requestId, proposal: found });
const failed = (requestId: string, message: string, reason?: string): QuickbarResolveResult => ({ status: 'error', requestId, code: 'no_match', message, ...(reason === undefined ? {} : { reason }) });

/** Steps the machine over the actions and keeps every effect it asked for. */
function walk(actions: readonly QuickbarAction[], from: QuickbarState = CLOSED): { state: QuickbarState; effects: QuickbarEffect[] } {
  let state = from;
  const effects: QuickbarEffect[] = [];
  for (const action of actions) {
    const step = reduce(state, action);
    state = step.state;
    effects.push(...step.effects);
  }
  return { state, effects };
}

const open: QuickbarAction = { type: 'open', session: 's1' };
const type = (text: string): QuickbarAction => ({ type: 'type', text });
const enter = (at: number, repeat = false): QuickbarAction => ({ type: 'enter', at, repeat });
const opened = (...more: QuickbarAction[]) => walk([open, ...more]);

/** The bar with a full resolve of "go" pending: request 1 of session s1. */
const resolving = () => opened(type('go'), enter(0));

/** The bar showing a preview that appeared at the given time. */
const previewing = (shownAt = 1_000, found: QuickbarProposal = proposal()) => walk([type('go'), enter(0), { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1', found), at: shownAt }], opened().state);

describe('opening and closing', () => {
  it('opens idle with an empty field, and ignores a second open', () => {
    const { state } = opened();
    expect(state, 'idle and empty').toMatchObject({ open: true, phase: 'idle', text: '', session: 's1' });
    expect(reduce(state, { type: 'open', session: 's2' }).state.session, 'the open bar keeps its session').toBe('s1');
  });

  it('closes to the empty closed state and asks for nothing when no model run goes on', () => {
    const { state, effects } = walk([open, type('go'), { type: 'close' }]);
    expect(state, 'closed and cleared').toEqual(CLOSED);
    expect(effects.filter((effect) => effect.kind === 'cancel'), 'no run to cancel').toEqual([]);
  });

  it('cancels the model run of the latest request when it closes while resolving', () => {
    const { effects } = walk([{ type: 'close' }], resolving().state);
    expect(effects, 'Escape during the run').toEqual([{ kind: 'cancel', requestId: 'qb-s1-1' }]);
  });

  it('does not cancel when it closes in the preview, in running or in the error state', () => {
    const closing = (state: QuickbarState) => reduce(state, { type: 'close' }).effects;
    expect(closing(previewing().state), 'preview').toEqual([]);
    const running = reduce(previewing(1_000).state, enter(2_000)).state;
    expect(running.phase, 'the run began').toBe('running');
    expect(closing(running), 'running: the pending invoke goes on').toEqual([]);
    const error = reduce(resolving().state, { type: 'answered', requestId: 'qb-s1-1', result: failed('qb-s1-1', 'No matching command'), at: 5 }).state;
    expect(closing(error), 'error').toEqual([]);
  });

  it('ignores every action but open while it is closed', () => {
    for (const action of [type('go'), enter(0), { type: 'local_due' } as const, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 0 } as const, { type: 'close' } as const]) {
      expect(reduce(CLOSED, action), `${action.type} while closed`).toEqual({ state: CLOSED, effects: [] });
    }
  });
});

describe('typing and the local check', () => {
  it('asks for the local timer when text is typed and for nothing when the field is empty', () => {
    expect(opened(type('abc')).effects, 'text').toEqual([{ kind: 'local_timer' }]);
    expect(opened(type('abc'), type('  ')).effects, 'the empty text restarts nothing').toEqual([{ kind: 'local_timer' }]);
    expect(opened(type('  ')).effects, 'blank text asks for no timer').toEqual([]);
  });

  it('issues a local request when the timer ends, with the text and a request id of its session', () => {
    const { state, effects } = opened(type('ABC-12'), { type: 'local_due' });
    expect(effects.at(-1), 'the local resolve').toEqual({ kind: 'resolve', requestId: 'qb-s1-1', mode: 'local', text: 'ABC-12' });
    expect(state.requestId, 'the latest request').toBe('qb-s1-1');
    expect(state.phase, 'the bar stays idle while the local rules answer').toBe('idle');
  });

  it('issues no local request for empty text, while resolving or after a request is out', () => {
    expect(opened({ type: 'local_due' }).effects, 'empty').toEqual([]);
    expect(walk([{ type: 'local_due' }], resolving().state).effects, 'resolving').toEqual([]);
    const pending = opened(type('go'), { type: 'local_due' });
    expect(walk([{ type: 'local_due' }], pending.state).effects, 'the request is out').toEqual([]);
  });

  it('shows a local proposal as the preview and stamps the time it appeared', () => {
    const { state } = opened(type('go'), { type: 'local_due' }, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 500 });
    expect(state, 'the preview').toMatchObject({ phase: 'preview', shownAt: 500, requestId: undefined });
    expect(state.proposal?.proposalId, 'the proposal').toBe('qp_1');
  });

  it('stays idle when no local rule matches and shows the message of a local error', () => {
    const none = opened(type('go'), { type: 'local_due' }, { type: 'answered', requestId: 'qb-s1-1', result: { status: 'none', requestId: 'qb-s1-1' }, at: 1 });
    expect(none.state, 'nothing to show').toMatchObject({ phase: 'idle', requestId: undefined });
    const error = opened(type('delete'), { type: 'local_due' }, { type: 'answered', requestId: 'qb-s1-1', result: failed('qb-s1-1', 'The bar does not run Delete. Use its own menu.'), at: 1 });
    expect(error.state, 'the message').toMatchObject({ phase: 'error', failure: { message: 'The bar does not run Delete. Use its own menu.' } });
  });

  it('drops a preview or an error when the text changes and returns to idle with the local check of the new text', () => {
    const afterPreview = walk([type('goo')], previewing().state);
    expect(afterPreview.state, 'preview dropped').toMatchObject({ phase: 'idle', proposal: undefined, shownAt: undefined, text: 'goo' });
    expect(afterPreview.effects, 'the local check of the new text').toEqual([{ kind: 'local_timer' }]);
    const errored = reduce(resolving().state, { type: 'answered', requestId: 'qb-s1-1', result: failed('qb-s1-1', 'x'), at: 1 }).state;
    expect(walk([type('gox')], errored).state, 'error dropped').toMatchObject({ phase: 'idle', failure: undefined });
  });

  it('ignores typing while the action runs', () => {
    const running = reduce(previewing(0).state, enter(ENTER_GUARD_MS)).state;
    expect(reduce(running, type('other')), 'the field is read-only while running').toEqual({ state: running, effects: [] });
  });
});

describe('Enter', () => {
  it('asks for a full resolve of the text and shows the resolving state', () => {
    const { state, effects } = resolving();
    expect(effects.at(-1), 'the full resolve').toEqual({ kind: 'resolve', requestId: 'qb-s1-1', mode: 'full', text: 'go' });
    expect(state.phase, 'resolving').toBe('resolving');
  });

  it('does nothing in the idle state with empty or blank text', () => {
    expect(opened(enter(0)).effects, 'empty').toEqual([]);
    expect(opened(type('   '), enter(0)).state.phase, 'blank').toBe('idle');
  });

  it('does nothing while resolving, so a second Enter starts no second run', () => {
    const { state, effects } = walk([enter(10), enter(20)], resolving().state);
    expect(effects, 'no second resolve and no run').toEqual([]);
    expect(state.requestId, 'the request stays').toBe('qb-s1-1');
  });

  it('ignores a key repeat', () => {
    expect(opened(type('go'), enter(0, true)).state.phase, 'no resolve from a repeat in idle').toBe('idle');
    const preview = previewing(0).state;
    expect(reduce(preview, enter(5_000, true)), 'no run from a repeat in the preview').toEqual({ state: preview, effects: [] });
  });

  it('asks for a full resolve again from the error state, with a new request id', () => {
    const errored = reduce(resolving().state, { type: 'answered', requestId: 'qb-s1-1', result: failed('qb-s1-1', 'Claude took too long to answer.'), at: 1 }).state;
    const again = reduce(errored, enter(2));
    expect(again.effects, 'the second full resolve').toEqual([{ kind: 'resolve', requestId: 'qb-s1-2', mode: 'full', text: 'go' }]);
    expect(again.state, 'resolving, error gone').toMatchObject({ phase: 'resolving', failure: undefined });
  });

  it('turns a full resolve over a pending local request into the latest request, so the local answer is dropped', () => {
    const local = opened(type('go'), { type: 'local_due' });
    const full = walk([enter(1), { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 2 }], local.state);
    expect(full.state, 'the local answer found no match for the latest request').toMatchObject({ phase: 'resolving', requestId: 'qb-s1-2' });
  });
});

describe('a proposal and Enter', () => {
  it('never runs an answer that has just arrived: it becomes the preview and nothing runs', () => {
    const { state, effects } = walk([{ type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 100 }], resolving().state);
    expect(state.phase, 'preview').toBe('preview');
    expect(effects, 'no run until Enter').toEqual([]);
  });

  it('ignores an Enter within the guard time after the preview appeared and runs one after it', () => {
    const shown = previewing(1_000).state;
    expect(reduce(shown, enter(1_000 + ENTER_GUARD_MS - 1)), 'one millisecond too early').toEqual({ state: shown, effects: [] });
    const run = reduce(shown, enter(1_000 + ENTER_GUARD_MS));
    expect(run.effects, 'runs the previewed proposal').toEqual([{ kind: 'run', proposal: proposal() }]);
    expect(run.state.phase, 'running while the invoke is pending').toBe('running');
  });

  it('runs an invoke action once: Enter in the running state does nothing', () => {
    const { state, effects } = walk([enter(2_000), enter(2_300), enter(9_000)], previewing(1_000).state);
    expect(effects.filter((effect) => effect.kind === 'run'), 'one run after three Enter keys').toHaveLength(1);
    expect(state.phase, 'running').toBe('running');
  });

  it('closes the bar for a dialog action and runs it, with no running state', () => {
    const shown = previewing(1_000, proposal(dialogAction, 'qp_dialog')).state;
    const run = reduce(shown, enter(2_000));
    expect(run.state, 'closed').toEqual(CLOSED);
    expect(run.effects, 'the dialog proposal runs').toEqual([{ kind: 'run', proposal: proposal(dialogAction, 'qp_dialog') }]);
  });

  it('closes when the run succeeds and shows the command message when it fails', () => {
    const running = reduce(previewing(1_000).state, enter(2_000)).state;
    expect(reduce(running, { type: 'finished', proposalId: 'qp_1' }).state, 'success closes').toEqual(CLOSED);
    const failure = reduce(running, { type: 'finished', proposalId: 'qp_1', failure: { message: 'That layout does not exist.' } }).state;
    expect(failure, 'the bar stays open with the message').toMatchObject({ open: true, phase: 'error', failure: { message: 'That layout does not exist.' } });
    expect(reduce(failure, enter(3_000)).effects[0], 'Enter from the error state resolves again').toMatchObject({ kind: 'resolve', mode: 'full' });
  });

  it('drops the answer of a run that finished after the bar closed or for another proposal', () => {
    const running = reduce(previewing(1_000).state, enter(2_000)).state;
    expect(reduce(running, { type: 'finished', proposalId: 'qp_other' }).state, 'another proposal').toBe(running);
    const closed = reduce(running, { type: 'close' }).state;
    expect(reduce(closed, { type: 'finished', proposalId: 'qp_1' }).state, 'after Escape').toEqual(CLOSED);
    const reopened = walk([open, type('go'), enter(0)], closed).state;
    expect(reduce(reopened, { type: 'finished', proposalId: 'qp_1', failure: { message: 'late' } }).state.phase, 'the new opening is not running that proposal').toBe('resolving');
  });
});

describe('answers of earlier requests', () => {
  it('drops an answer whose request is not the latest', () => {
    const second = walk([{ type: 'answered', requestId: 'qb-s1-1', result: failed('qb-s1-1', 'late'), at: 1 }, type('go2'), enter(2)], resolving().state);
    expect(second.state.requestId, 'request 2 is the latest').toBe('qb-s1-2');
    const stale = reduce(second.state, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1', proposal(invokeAction, 'qp_old')), at: 3 });
    expect(stale.state, 'the stale proposal changes nothing').toBe(second.state);
    const fresh = reduce(second.state, { type: 'answered', requestId: 'qb-s1-2', result: proposed('qb-s1-2', proposal(invokeAction, 'qp_new')), at: 4 }).state;
    expect(fresh.proposal?.proposalId, 'the latest request shows').toBe('qp_new');
    expect(reduce(fresh, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1', proposal(invokeAction, 'qp_old')), at: 5 }).state.proposal?.proposalId, 'the stale answer does not replace the newer preview').toBe('qp_new');
  });

  it('drops an answer after Escape, also in the next opening of the bar', () => {
    const closed = reduce(resolving().state, { type: 'close' }).state;
    expect(reduce(closed, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 9 }).state, 'closed: nothing opens').toEqual(CLOSED);
    const reopened = walk([{ type: 'open', session: 's2' }, type('go'), enter(0)], closed).state;
    expect(reopened.requestId, 'the new opening issues its own ids').toBe('qb-s2-1');
    expect(reduce(reopened, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 9 }).state.phase, 'an id of the earlier opening').toBe('resolving');
  });

  it('cancels the run of the latest request when the user types while it goes on, and drops its answer', () => {
    const { state, effects } = walk([type('go on')], resolving().state);
    expect(effects.filter((effect) => effect.kind === 'cancel'), 'quickbar_cancel with the run id').toEqual([{ kind: 'cancel', requestId: 'qb-s1-1' }]);
    expect(state, 'idle again').toMatchObject({ phase: 'idle', requestId: undefined, text: 'go on' });
    expect(reduce(state, { type: 'answered', requestId: 'qb-s1-1', result: proposed('qb-s1-1'), at: 5 }).state, 'the cancelled run\'s answer is dropped').toBe(state);
  });

  it('cancels nothing when typing during a local check', () => {
    const local = opened(type('go'), { type: 'local_due' });
    expect(walk([type('goo')], local.state).effects.filter((effect) => effect.kind === 'cancel'), 'a local request starts no process').toEqual([]);
  });

  it('shows the reason that no command fits with the message', () => {
    const { state } = walk([{ type: 'answered', requestId: 'qb-s1-1', result: failed('qb-s1-1', 'No matching command', 'It is a question.'), at: 1 }], resolving().state);
    expect(state.failure, 'message and reason').toEqual({ message: 'No matching command', reason: 'It is a question.' });
  });
});

it('refuses a paste while keeping text and cancelling a resolve', () => {
  const state = { ...CLOSED, open: true, phase: 'resolving' as const, text: '> hello', requestId: 'r' };
  const step = reduce(state, { type: 'refuse', message: 'One line only' });
  expect(step.state, 'text kept and reason shown').toMatchObject({ text: '> hello', phase: 'error', failure: { message: 'One line only' }, requestId: undefined });
  expect(step.effects, 'pending resolve cancelled').toEqual([{ kind: 'cancel', requestId: 'r' }]);
  for (const ignored of [CLOSED, { ...state, phase: 'running' as const }]) expect(reduce(ignored, { type: 'refuse', message: 'x' }), 'closed and running ignore refusal').toEqual({ state: ignored, effects: [] });
});
