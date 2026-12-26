import { finishNewSession } from '../dialogs/newSession';
// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuickbarAction, QuickbarProposal, QuickbarResolveResult } from '../../core/quickbar/types';
import { closeDialog, currentDialog, openDialog } from '../dialogs/dialogStore';
import { DialogHost } from '../dialogs/DialogHost';
import { setValue } from '../testing/dom';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { keyboardAtOpening, takeKeyboard, watchKeyboard } from '../panes/openNode';
import { overlayRoot } from '../ui/overlayRoot';
import { QuickBarHost } from './QuickBarHost';

let rendered: Rendered | undefined;
let fake: FakeApi;
const extras: HTMLElement[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});
afterEach(async () => {
  finishNewSession({ error: '' });
  closeDialog();
  await rendered?.unmount();
  rendered = undefined;
  for (const element of extras.splice(0)) element.remove();
  vi.useRealTimers();
});

const switchAction: QuickbarAction = { kind: 'invoke', commandId: 'layout_switch', input: { layoutId: 'pair' } };
const proposalOf = (action: QuickbarAction = switchAction, extra: Partial<QuickbarProposal> = {}): QuickbarProposal => ({
  proposalId: 'qp_1',
  commandId: action.kind === 'invoke' ? action.commandId : 'task_start',
  origin: 'local',
  preview: 'Switch to the Pair layout',
  action,
  ...extra,
});
const proposed = (requestId: string, proposal: QuickbarProposal = proposalOf()): QuickbarResolveResult => ({ status: 'proposal', requestId, proposal });

async function mount(responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi({
    quickbar_settings_get: { modelHelp: true },
    quickbar_open: { opened: true },
    quickbar_cancel: { cancelled: true },
    browser_views_suspend: { stills: [] },
    browser_views_resume: {},
    browser_view_focus: { focused: true },
    layout_switch: {},
    ...responders,
  });
  rendered = await render(createElement(QuickBarHost));
}

/** The host with the dialog host beside it, over the real dialogs of the app. */
async function mountWithDialogs(responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi({
    quickbar_settings_get: { modelHelp: true },
    quickbar_open: { opened: true },
    quickbar_cancel: { cancelled: true },
    browser_views_suspend: { stills: [] },
    browser_views_resume: {},
    browser_view_focus: { focused: true },
    layout_switch: {},
    ui_list_tree: { nodes: [] },
    task_repositories: { repositories: [] },
    permissions_options: { modes: [{ id: 'auto', label: 'Auto', sentence: 'Asks little.' }], settings: { defaultMode: 'auto' }, runsAsUser: false },
    ...responders,
  });
  rendered = await render(createElement(Fragment, null, createElement(DialogHost), createElement(QuickBarHost)));
}

const advance = (ms: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const settle = (): Promise<void> => advance(0);

function press(init: KeyboardEventInit, target: Element = document.body): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => void target.dispatchEvent(event));
  return event;
}
const chord = (extra: KeyboardEventInit = {}): KeyboardEvent => press({ key: 't', metaKey: true, ...extra });

function release(init: KeyboardEventInit = {}, target: Element = document.body): void {
  act(() => void target.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true, ...init })));
}

/** An Enter keydown that goes to the element that has the keyboard, with a spy on that element for what reaches it. */
function enterBelow(init: KeyboardEventInit = {}): { readonly event: KeyboardEvent; readonly seen: ReturnType<typeof vi.fn> } {
  const target = document.activeElement ?? document.body;
  const seen = vi.fn();
  target.addEventListener('keydown', seen);
  const event = press({ key: 'Enter', ...init }, target);
  target.removeEventListener('keydown', seen);
  return { event, seen };
}

const bar = (): HTMLElement | null => document.querySelector<HTMLElement>('[aria-label="Quick command bar"]');
const field = (): HTMLInputElement => document.querySelector<HTMLInputElement>('[aria-label="Command"]')!;
const status = (): HTMLElement => document.querySelector<HTMLElement>('[role="status"]')!;
const pressEnter = (init: KeyboardEventInit = {}): KeyboardEvent => press({ key: 'Enter', ...init }, field());
const pressEscape = async (): Promise<void> => {
  press({ key: 'Escape' }, field());
  await settle();
};
/** A press of the mouse on a terminal of the window, which takes the keyboard. */
function pressTerminal(): HTMLElement {
  const terminal = document.createElement('textarea');
  document.body.append(terminal);
  extras.push(terminal);
  act(() => {
    terminal.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    terminal.focus();
  });
  return terminal;
}
const callsOf = (id: string): unknown[] => fake.invoke.mock.calls.filter(([commandId]) => commandId === id).map(([, input]) => input);

/** Types the text and lets the local check run, as a user who stops typing. */
async function typeText(text: string): Promise<void> {
  await setValue(field(), text);
  await advance(120);
}

describe('the chord', () => {
  it('opens the bar on Cmd+T with the field focused, stops the key and tells the app with an empty open', async () => {
    await mount();
    const seen = vi.fn();
    document.body.addEventListener('keydown', seen);
    const event = chord();
    await settle();
    document.body.removeEventListener('keydown', seen);
    expect(bar(), 'the bar shows').not.toBeNull();
    expect(document.activeElement, 'the field has the keyboard').toBe(field());
    expect(event.defaultPrevented, 'the key does not reach its default action').toBe(true);
    expect(seen, 'nothing below the window sees the key').not.toHaveBeenCalled();
    expect(callsOf('quickbar_open'), 'quickbar_open with no tab').toEqual([{}]);
  });

  it('does nothing for Cmd+Shift+T, Cmd+Ctrl+T, Cmd+Alt+T, a plain T, Ctrl+T, Cmd with another key or a key repeat', async () => {
    await mount();
    for (const init of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: false }, { metaKey: false, ctrlKey: true }, { key: 'y' }, { repeat: true }]) {
      const event = chord(init);
      await settle();
      expect(bar(), `no bar for ${JSON.stringify(init)}`).toBeNull();
      expect(event.defaultPrevented, `key left alone for ${JSON.stringify(init)}`).toBe(false);
    }
    expect(callsOf('quickbar_open'), 'the app was not told').toEqual([]);
  });

  it('takes the capital T of a held Shift-less caps lock as the same chord', async () => {
    await mount();
    chord({ key: 'T' });
    await settle();
    expect(bar(), 'opened').not.toBeNull();
  });

  it('does nothing inside the bar: it stays open and tells the app once', async () => {
    await mount();
    chord();
    await settle();
    const event = press({ key: 't', metaKey: true }, field());
    await settle();
    expect(event.defaultPrevented, 'the chord in the field is not taken again').toBe(false);
    expect(callsOf('quickbar_open'), 'one open').toHaveLength(1);
    expect(document.querySelectorAll('[aria-label="Quick command bar"]'), 'one bar').toHaveLength(1);
  });

  it('does not open over a modal dialog, and opens when only a popover shows', async () => {
    await mount();
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    overlayRoot().append(modal);
    extras.push(modal);
    const refused = chord();
    await settle();
    expect(bar(), 'a dialog marked aria-modal blocks the bar').toBeNull();
    expect(refused.defaultPrevented, 'the key is left to the dialog').toBe(false);
    modal.removeAttribute('aria-modal');
    chord();
    await settle();
    expect(bar(), 'a dialog role without the modal mark is a popover, which does not block').not.toBeNull();
  });

  it('opens over a terminal and an editor, where the keys would otherwise go to the pane', async () => {
    await mount();
    const terminal = document.createElement('textarea');
    document.body.append(terminal);
    extras.push(terminal);
    terminal.focus();
    const typed = vi.fn();
    terminal.addEventListener('keydown', typed);
    chord();
    await settle();
    expect(bar(), 'opened').not.toBeNull();
    expect(typed, 'the terminal\'s own key handler never sees Cmd+T').not.toHaveBeenCalled();
  });
});

describe('the open event', () => {
  it('opens the bar and keeps the tab of the event for every resolve of that opening', async () => {
    await mount({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId) });
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    expect(bar(), 'opened by the event').not.toBeNull();
    expect(document.activeElement, 'the field has the keyboard').toBe(field());
    await setValue(field(), 'what is on');
    pressEnter();
    await settle();
    expect(callsOf('quickbar_resolve'), 'the resolve names the tab').toEqual([expect.objectContaining({ mode: 'full', text: 'what is on', leafId: 'tab-a' })]);
    expect(callsOf('quickbar_open'), 'an event needs no call back').toEqual([]);
  });

  it('opens without a tab for an event that names none', async () => {
    await mount();
    await act(async () => fake.emit({ type: 'quickbar.open' }));
    expect(bar(), 'opened').not.toBeNull();
  });

  it('does nothing while the bar shows, and the event after the chord leaves one bar', async () => {
    await mount();
    chord();
    await settle();
    await setValue(field(), 'half typed');
    await act(async () => fake.emit({ type: 'quickbar.open' }));
    expect(field().value, 'the text of the open bar stays').toBe('half typed');
  });

  it('does nothing while a modal dialog shows', async () => {
    await mount();
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    overlayRoot().append(modal);
    extras.push(modal);
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    expect(bar(), 'no bar over a dialog').toBeNull();
  });
});

describe('the tab of an opening', () => {
  it('sends no tab after an open by the chord that follows an open from a browser tab', async () => {
    await mount({ quickbar_resolve: (input: { requestId: string }) => ({ status: 'none', requestId: input.requestId }) });
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    await setValue(field(), 'first request');
    pressEnter();
    await settle();
    await pressEscape();
    expect(bar(), 'closed').toBeNull();

    const terminal = document.createElement('textarea');
    document.body.append(terminal);
    extras.push(terminal);
    terminal.focus();
    chord();
    await settle();
    await setValue(field(), 'second request');
    pressEnter();
    await settle();
    const resolves = callsOf('quickbar_resolve');
    expect(resolves[0], 'the first resolve names tab A').toMatchObject({ leafId: 'tab-a' });
    expect(resolves[1], 'the second resolve has no tab').not.toHaveProperty('leafId');
    expect(callsOf('quickbar_open'), 'the chord told the app with no tab').toEqual([{}]);
  });
});

describe('typing, the preview and Enter', () => {
  const local = (input: { requestId: string; mode: string }): QuickbarResolveResult => (input.mode === 'local' ? proposed(input.requestId) : { status: 'none', requestId: input.requestId });

  it('shows the hint first, asks for the local rules after the typing stops, and shows the preview with its origin', async () => {
    await mount({ quickbar_resolve: local });
    chord();
    await settle();
    expect(status().textContent, 'the hint of an app with model help').toBe('Paste a pull request link or a Jira key, type a command name, or say what to do. Enter asks Claude Haiku.');
    await setValue(field(), 'swit');
    await advance(119);
    expect(callsOf('quickbar_resolve'), 'nothing asked while the keys keep coming').toEqual([]);
    await setValue(field(), 'switch layout pair');
    await advance(119);
    expect(callsOf('quickbar_resolve'), 'the timer restarted with the last key').toEqual([]);
    await advance(1);
    expect(callsOf('quickbar_resolve'), 'one local resolve for the final text').toEqual([expect.objectContaining({ mode: 'local', text: 'switch layout pair' })]);
    expect(status().textContent, 'the preview and its chip').toContain('Switch to the Pair layout');
    expect(document.querySelector('[data-testid="quickbar-origin"]')?.textContent, 'the origin').toBe('Local');
  });

  it('names the model and shows its reason as plain text for a proposal of the model', async () => {
    await mount({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, proposalOf(switchAction, { origin: 'model', reason: 'You asked <b>for pair</b>.' })) });
    chord();
    await settle();
    await setValue(field(), 'put me in pair');
    pressEnter();
    await settle();
    expect(document.querySelector('[data-testid="quickbar-origin"]')?.textContent, 'the origin').toBe('Haiku');
    expect(status().textContent, 'the reason is text').toContain('You asked <b>for pair</b>.');
    expect(status().querySelector('b'), 'no markup from the model').toBeNull();
  });

  it('ignores an Enter right after the preview appeared and runs the action on the next one, once', async () => {
    await mount({ quickbar_resolve: local });
    chord();
    await settle();
    await typeText('switch layout pair');
    pressEnter();
    await settle();
    expect(callsOf('layout_switch'), 'an Enter at once runs nothing').toEqual([]);
    await advance(249);
    pressEnter();
    await settle();
    expect(callsOf('layout_switch'), 'one millisecond before the guard ends').toEqual([]);
    await advance(1);
    pressEnter();
    pressEnter();
    await settle();
    expect(callsOf('layout_switch'), 'one invoke with the previewed input').toEqual([{ layoutId: 'pair' }]);
    expect(bar(), 'a successful run closes the bar').toBeNull();
  });

  it('ignores the Enter of a key repeat and of an input method that is composing', async () => {
    await mount({ quickbar_resolve: local });
    chord();
    await settle();
    await typeText('switch layout pair');
    await advance(300);
    pressEnter({ repeat: true });
    pressEnter({ isComposing: true });
    await settle();
    expect(callsOf('layout_switch'), 'neither runs the preview').toEqual([]);
    pressEnter();
    await settle();
    expect(callsOf('layout_switch'), 'a plain Enter does').toHaveLength(1);
  });

  it('keeps the bar open with the message of the command when the run fails, and runs nothing while it is pending', async () => {
    let finish: (value: unknown) => void = () => undefined;
    await mount({
      quickbar_resolve: local,
      layout_switch: () => new Promise((resolve) => (finish = resolve)),
    });
    chord();
    await settle();
    await typeText('switch layout pair');
    await advance(250);
    pressEnter();
    await settle();
    expect(status().getAttribute('aria-busy'), 'busy while the invoke is pending').toBe('true');
    expect(field().readOnly, 'the field does not change under a running action').toBe(true);
    pressEnter();
    await settle();
    expect(callsOf('layout_switch'), 'a second Enter does not run it again').toHaveLength(1);
    await act(async () => finish({ ok: false, error: { code: 'failed', message: 'There is no such layout.' } }));
    expect(bar(), 'open').not.toBeNull();
    expect(status().textContent, 'the command\'s message').toContain('There is no such layout.');
    expect(status().getAttribute('aria-busy'), 'not busy any more').toBeNull();
  });

  it('opens the dialog of a dialog action, closes the bar, and invokes no command', async () => {
    const dialogProposal = proposalOf({ kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: 'f1', source: 'acme/widgets#3' } }, { commandId: 'task_start', preview: 'Start a task from pull request acme/widgets#3 (opens New task)' });
    await mount({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, dialogProposal) });
    chord();
    await settle();
    await typeText('acme/widgets#3');
    await advance(250);
    pressEnter();
    await settle();
    expect(bar(), 'the bar is gone').toBeNull();
    expect(currentDialog(), 'the dialog of the command\'s menu entry, with the source').toEqual({ kind: 'new-task', parentFolderId: 'f1', source: 'acme/widgets#3' });
    expect(callsOf('task_start'), 'task_start is not invoked').toEqual([]);
    expect(callsOf('browser_view_focus'), 'the dialog owns the keyboard').toEqual([]);
  });

  it('shows the error of a failed resolve and asks again on Enter', async () => {
    let answers = 0;
    await mount({
      quickbar_resolve: (input: { requestId: string; mode: string }) => {
        if (input.mode === 'local') return { status: 'none', requestId: input.requestId };
        answers += 1;
        return answers === 1 ? { status: 'error', requestId: input.requestId, code: 'no_match', message: 'No matching command', reason: 'That is a question.' } : proposed(input.requestId);
      },
    });
    chord();
    await settle();
    await typeText('is it raining');
    pressEnter();
    await settle();
    expect(status().textContent, 'message and reason').toContain('No matching command');
    expect(status().textContent, 'the reason').toContain('That is a question.');
    pressEnter();
    await settle();
    expect(status().textContent, 'the second resolve shows its preview').toContain('Switch to the Pair layout');
    expect(callsOf('quickbar_resolve').filter((input) => (input as { mode: string }).mode === 'full'), 'two full resolves').toHaveLength(2);
  });

  it('shows the app text when the resolve itself fails', async () => {
    await mount({ quickbar_resolve: { ok: false, error: { code: 'failed', message: 'The resolver is down.' } } });
    chord();
    await settle();
    await setValue(field(), 'anything');
    pressEnter();
    await settle();
    expect(status().textContent, 'the message of the failed call').toContain('The resolver is down.');
  });

  it('does not run an Enter with empty text', async () => {
    await mount();
    chord();
    await settle();
    pressEnter();
    await settle();
    expect(callsOf('quickbar_resolve'), 'nothing resolved').toEqual([]);
  });
});

describe('stale answers and cancelling', () => {
  it('drops the answer that arrives after Escape and cancels the model run', async () => {
    let answer: (value: unknown) => void = () => undefined;
    await mount({ quickbar_resolve: () => new Promise((resolve) => (answer = resolve)) });
    chord();
    await settle();
    await setValue(field(), 'put me in pair');
    pressEnter();
    await settle();
    expect(status().textContent, 'the wait is named').toContain('Asking Claude Haiku…');
    expect(status().getAttribute('aria-busy'), 'busy').toBe('true');
    await pressEscape();
    const requestId = (callsOf('quickbar_resolve')[0] as { requestId: string }).requestId;
    expect(callsOf('quickbar_cancel'), 'Escape cancels the run').toEqual([{ requestId }]);
    await act(async () => answer({ ok: true, value: proposed(requestId) }));
    chord();
    await settle();
    expect(status().textContent, 'a new opening shows the hint, not the old answer').not.toContain('Switch to the Pair layout');
    expect(field().value, 'and an empty field').toBe('');
  });

  it('cancels the run when the user types while it goes on, and shows no answer of it', async () => {
    let answer: (value: unknown) => void = () => undefined;
    await mount({ quickbar_resolve: (input: { mode: string; requestId: string }) => (input.mode === 'full' ? new Promise((resolve) => (answer = resolve)) : { status: 'none', requestId: input.requestId }) });
    chord();
    await settle();
    await setValue(field(), 'put me in pair');
    pressEnter();
    await settle();
    const requestId = (callsOf('quickbar_resolve')[0] as { requestId: string }).requestId;
    await setValue(field(), 'put me in pair please');
    expect(callsOf('quickbar_cancel'), 'quickbar_cancel with the id of the run').toEqual([{ requestId }]);
    await act(async () => answer({ ok: true, value: proposed(requestId) }));
    expect(status().textContent, 'the answer of the cancelled run is not shown').not.toContain('Switch to the Pair layout');
    expect(status().getAttribute('aria-busy'), 'idle again').toBeNull();
  });

  it('shows the latest preview when an earlier local answer arrives late', async () => {
    const holds: Record<string, (value: unknown) => void> = {};
    await mount({ quickbar_resolve: (input: { requestId: string; text: string }) => new Promise((resolve) => (holds[input.text] = resolve)) });
    chord();
    await settle();
    await typeText('first');
    await typeText('second');
    const [first, second] = callsOf('quickbar_resolve') as { requestId: string }[];
    await act(async () => holds['second']?.({ ok: true, value: proposed(second!.requestId, proposalOf(switchAction, { preview: 'Second preview' })) }));
    await act(async () => holds['first']?.({ ok: true, value: proposed(first!.requestId, proposalOf(switchAction, { preview: 'First preview' })) }));
    expect(status().textContent, 'the newer preview stays').toContain('Second preview');
    expect(status().textContent, 'the older one never shows').not.toContain('First preview');
  });
});

describe('closing and the keyboard', () => {
  it('returns the keyboard to the element that had it before the bar opened', async () => {
    await mount();
    const button = document.createElement('button');
    document.body.append(button);
    extras.push(button);
    button.focus();
    chord();
    await settle();
    expect(document.activeElement, 'the bar has the keyboard').toBe(field());
    await pressEscape();
    expect(bar(), 'closed').toBeNull();
    expect(document.activeElement, 'back on the button').toBe(button);
  });

  it.each(['before', 'after'] as const)('leaves the keyboard to the session that its action opened when the pane shows %s the terminal below has it back', async (order) => {
    await mount({
      quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, proposalOf({ kind: 'invoke', commandId: 'ui_open_to_side', input: { nodeId: 'b' } })),
      ui_open_to_side: {},
    });
    const stop = watchKeyboard();
    const [below, opened] = [document.createElement('textarea'), document.createElement('textarea')];
    document.body.append(below, opened);
    extras.push(below, opened);
    below.focus();
    chord();
    await settle();
    await typeText('open b to the side');
    await advance(250);
    pressEnter();
    if (order === 'after') await settle();
    else await act(async () => {});
    expect(bar(), 'the bar is closed').toBeNull();
    expect(document.activeElement === below, 'the terminal below has the keyboard').toBe(order === 'after');
    const keyboard = keyboardAtOpening('b');
    await settle();
    takeKeyboard(keyboard, () => opened.focus());
    stop();
    expect(document.activeElement, 'the opened session has the keyboard').toBe(opened);
  });

  it('closes on a press outside the bar', async () => {
    await mount();
    chord();
    await settle();
    const backdrop = document.querySelector('.ui-dialog-backdrop');
    await act(async () => {
      backdrop?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      backdrop?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await advance(10);
    expect(bar(), 'a press on the backdrop closes it').toBeNull();
  });

  it('gives a browser view the keyboard when the bar that its chord opened closes, after the views are shown', async () => {
    await mount();
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    await pressEscape();
    await advance(10);
    const order = fake.invoke.mock.calls.map(([id]) => id).filter((id) => id === 'browser_views_resume' || id === 'browser_view_focus');
    expect(order, 'the views resume, then the view takes the keyboard').toEqual(['browser_views_resume', 'browser_view_focus']);
    expect(callsOf('browser_view_focus'), 'the tab of the opening').toEqual([{ leafId: 'tab-a' }]);
  });

  it('puts the keyboard on the element of the window when the tab is gone', async () => {
    await mount({ browser_view_focus: { ok: false, error: { code: 'not_found', message: 'gone' } } });
    const button = document.createElement('button');
    document.body.append(button);
    extras.push(button);
    button.focus();
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-gone' }));
    await pressEscape();
    await advance(10);
    expect(document.activeElement, 'back on the element that had it').toBe(button);
  });

  it('gives no view the keyboard when the chord opened the bar', async () => {
    await mount();
    chord();
    await settle();
    await pressEscape();
    await advance(10);
    expect(callsOf('browser_view_focus'), 'no tab, no view focus').toEqual([]);
  });

  it('does not give the view the keyboard when the bar opened again before the views were back', async () => {
    // The views module is shared by every test of the file, so the held answers are all released before the test ends.
    let hold = true;
    const resumes: ((value: unknown) => void)[] = [];
    await mount({ browser_views_resume: () => (hold ? new Promise((resolve) => resumes.push(resolve)) : {}) });
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    await pressEscape();
    chord();
    await settle();
    expect(bar(), 'the second opening shows').not.toBeNull();
    hold = false;
    await act(async () => resumes.splice(0).forEach((resume) => resume({})));
    await advance(10);
    expect(callsOf('browser_view_focus'), 'the view does not take the keyboard from the new opening').toEqual([]);
  });

  it('does not give the view the keyboard when the user pressed on a terminal before the views were back', async () => {
    let hold = true;
    const resumes: ((value: unknown) => void)[] = [];
    await mount({ browser_views_resume: () => (hold ? new Promise((resolve) => resumes.push(resolve)) : {}) });
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    await pressEscape();
    await advance(10);
    pressTerminal();
    hold = false;
    await act(async () => resumes.splice(0).forEach((resume) => resume({})));
    await advance(10);
    expect(callsOf('browser_view_focus'), 'the view does not take the keyboard from the terminal').toEqual([]);
  });

  it('leaves the keyboard on a terminal that the user pressed on before the answer that the tab is gone', async () => {
    let answer: (value: unknown) => void = () => undefined;
    await mount({ browser_view_focus: () => new Promise((resolve) => (answer = resolve)) });
    const button = document.createElement('button');
    document.body.append(button);
    extras.push(button);
    button.focus();
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-gone' }));
    await pressEscape();
    await advance(10);
    const terminal = pressTerminal();
    await act(async () => answer({ ok: false, error: { code: 'not_found', message: 'gone' } }));
    await advance(10);
    expect(document.activeElement, 'the element that the bar came from does not take the keyboard from the terminal').toBe(terminal);
  });
});

describe('the Enter that ran an action', () => {
  const local = (input: { requestId: string; mode: string }, proposal: QuickbarProposal): QuickbarResolveResult => (input.mode === 'local' ? proposed(input.requestId, proposal) : { status: 'none', requestId: input.requestId });
  const sessionProposal = proposalOf({ kind: 'dialog', dialog: { kind: 'new-session', folderId: 'f1' } }, { commandId: 'session_create', preview: 'New Claude session in Work (opens the dialog)' });

  /** The time that `runPreview` waits after the Enter, for the timers of the dialog and of the focus to run. */
  const SETTLED_MS = 10;

  /** Opens the bar over a button, shows the preview and presses the Enter that runs it. The key is still down. */
  async function runPreview(proposal: QuickbarProposal, withDialogs: boolean, extra: Record<string, unknown> = {}): Promise<HTMLButtonElement> {
    const responders = { quickbar_resolve: (input: { requestId: string; mode: string }) => local(input, proposal), ...extra };
    await (withDialogs ? mountWithDialogs(responders) : mount(responders));
    const button = document.createElement('button');
    document.body.append(button);
    extras.push(button);
    button.focus();
    chord();
    await settle();
    await typeText('anything');
    await advance(250);
    pressEnter();
    await settle();
    await advance(SETTLED_MS);
    return button;
  }

  it('swallows an Enter that reaches the dialog the bar opened, whether a repeat or a second press, until the key is released', async () => {
    await runPreview(sessionProposal, true);
    const dialog = document.querySelector('[data-testid="new-session-dialog"]');
    expect(dialog, 'the dialog the bar opened').not.toBeNull();
    expect(dialog?.contains(document.activeElement), 'the dialog has the keyboard').toBe(true);
    const repeat = enterBelow({ repeat: true });
    expect(repeat.event.defaultPrevented, 'the repeat does not press the primary button of the dialog').toBe(true);
    expect(repeat.seen, 'the repeat does not reach the field of the dialog').not.toHaveBeenCalled();
    const second = enterBelow();
    expect(second.event.defaultPrevented, 'a second keydown before the release is stopped too').toBe(true);
    expect(second.seen, 'nor does it reach the field').not.toHaveBeenCalled();
    release();
    const deliberate = enterBelow();
    expect(deliberate.event.defaultPrevented, 'a deliberate Enter after the release is left alone').toBe(false);
    expect(deliberate.seen, 'and reaches the field of the dialog').toHaveBeenCalledTimes(1);
  });

  it('swallows an Enter that reaches the element below after an invoke action, until the key is released', async () => {
    const button = await runPreview(proposalOf(), false);
    expect(callsOf('layout_switch'), 'the action ran').toEqual([{ layoutId: 'pair' }]);
    expect(bar(), 'the bar closed').toBeNull();
    expect(document.activeElement, 'the keyboard went back to the element the bar came from').toBe(button);
    const repeat = enterBelow({ repeat: true });
    expect(repeat.event.defaultPrevented, 'the repeat is stopped').toBe(true);
    expect(repeat.seen, 'the repeat does not reach the element below').not.toHaveBeenCalled();
    const second = enterBelow();
    expect(second.seen, 'a second keydown before the release does not reach it either').not.toHaveBeenCalled();
    release();
    const deliberate = enterBelow();
    expect(deliberate.event.defaultPrevented, 'a deliberate Enter after the release is left alone').toBe(false);
    expect(deliberate.seen, 'and reaches the element').toHaveBeenCalledTimes(1);
  });

  it('swallows an Enter in the bar after an invoke that failed, so the held key does not resolve again', async () => {
    await runPreview(proposalOf(), false, { layout_switch: { ok: false, error: { code: 'failed', message: 'There is no such layout.' } } });
    expect(status().textContent, 'the bar shows the message of the command').toContain('There is no such layout.');
    const held = enterBelow({ repeat: true });
    expect(held.event.defaultPrevented, 'the repeat is stopped').toBe(true);
    expect(held.seen, 'it does not reach the field').not.toHaveBeenCalled();
    release();
    expect(enterBelow().seen, 'an Enter after the release reaches the field').toHaveBeenCalledTimes(1);
  });

  it('swallows only Enter: other keys pass', async () => {
    await runPreview(proposalOf(), false);
    expect(enterBelow().seen, 'Enter is stopped').not.toHaveBeenCalled();
    const target = document.activeElement ?? document.body;
    const seen = vi.fn();
    target.addEventListener('keydown', seen);
    const other = press({ key: 'a' }, target);
    const tab = press({ key: 'Tab' }, target);
    target.removeEventListener('keydown', seen);
    expect([other.defaultPrevented, tab.defaultPrevented], 'other keys keep their action').toEqual([false, false]);
    expect(seen, 'and reach the element').toHaveBeenCalledTimes(2);
  });

  it('lets the keyup of another key leave the Enter swallowing as it is', async () => {
    await runPreview(proposalOf(), false);
    release({ key: 'a' });
    expect(enterBelow().seen, 'the keyup of A does not end it').not.toHaveBeenCalled();
  });

  it('stops swallowing after the time limit when the keyup never comes', async () => {
    await runPreview(proposalOf(), false);
    await advance(1000 - SETTLED_MS - 1);
    expect(enterBelow().seen, 'still swallowed one millisecond before a second has passed').not.toHaveBeenCalled();
    await advance(1);
    const late = enterBelow();
    expect(late.event.defaultPrevented, 'free at the limit').toBe(false);
    expect(late.seen, 'the Enter reaches the element').toHaveBeenCalledTimes(1);
  });

  it('stops swallowing when the window loses the keyboard, since the keyup would go elsewhere', async () => {
    await runPreview(proposalOf(), false);
    expect(enterBelow().seen, 'swallowed first').not.toHaveBeenCalled();
    act(() => void window.dispatchEvent(new Event('blur')));
    expect(enterBelow().seen, 'free after the blur').toHaveBeenCalledTimes(1);
  });

  it('holds no timer once the key is released', async () => {
    await runPreview(proposalOf(), false);
    const waiting = vi.getTimerCount();
    release();
    expect(vi.getTimerCount(), 'the release ends the wait for the limit').toBe(waiting - 1);
  });

  it('swallows nothing after an Enter that ran no action: one inside the guard time, and one that asked the model', async () => {
    await mount({ quickbar_resolve: (input: { requestId: string; mode: string }) => local(input, proposalOf()) });
    chord();
    await settle();
    await typeText('anything');
    pressEnter();
    await settle();
    expect(callsOf('layout_switch'), 'the guard ignored it').toEqual([]);
    expect(enterBelow().seen, 'an Enter that the guard ignored swallows nothing').toHaveBeenCalledTimes(1);
    await pressEscape();
    chord();
    await settle();
    await setValue(field(), 'free text');
    pressEnter();
    await settle();
    expect(enterBelow().seen, 'an Enter that asked the model swallows nothing').toHaveBeenCalledTimes(1);
  });

  it('stops swallowing when the host unmounts, so no Enter is lost for good, and holds no timer', async () => {
    await runPreview(proposalOf(), false);
    const target = document.activeElement ?? document.body;
    const waiting = vi.getTimerCount();
    await rendered?.unmount();
    rendered = undefined;
    expect(vi.getTimerCount(), 'the wait for the limit ends with the host').toBe(waiting - 1);
    const seen = vi.fn();
    target.addEventListener('keydown', seen);
    const event = press({ key: 'Enter' }, target);
    target.removeEventListener('keydown', seen);
    expect(event.defaultPrevented, 'the host listens to nothing').toBe(false);
    expect(seen, 'the key reaches the element').toHaveBeenCalledTimes(1);
  });

  describe('for the bar of a browser tab', () => {
    /** Opens the bar for a tab and presses the Enter that runs the invoke action. The key is still down. */
    async function runFromTab(extra: Record<string, unknown> = {}): Promise<void> {
      await mount({ quickbar_resolve: (input: { requestId: string; mode: string }) => local(input, proposalOf()), ...extra });
      await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
      await typeText('anything');
      await advance(250);
      pressEnter();
      await settle();
      await advance(SETTLED_MS);
    }

    it('gives the view the keyboard only after the Enter that ran the action is released', async () => {
      await runFromTab();
      expect(callsOf('layout_switch'), 'the action ran').toEqual([{ layoutId: 'pair' }]);
      expect(bar(), 'the bar closed').toBeNull();
      expect(callsOf('browser_view_focus'), 'the key is still down, so the view does not take the keyboard').toEqual([]);
      expect(enterBelow({ repeat: true }).event.defaultPrevented, 'the repeat is stopped in the window').toBe(true);
      release();
      await advance(SETTLED_MS);
      expect(callsOf('browser_view_focus'), 'the release gives the view the keyboard').toEqual([{ leafId: 'tab-a' }]);
    });

    it('gives the view the keyboard at the time limit when the keyup never comes', async () => {
      await runFromTab();
      await advance(1000 - SETTLED_MS - 1);
      expect(callsOf('browser_view_focus'), 'one millisecond before the limit').toEqual([]);
      await advance(1 + SETTLED_MS);
      expect(callsOf('browser_view_focus'), 'at the limit').toEqual([{ leafId: 'tab-a' }]);
    });

    it('does not let the blur of the window give the view the keyboard while the key is down', async () => {
      await runFromTab();
      act(() => void window.dispatchEvent(new Event('blur')));
      await advance(SETTLED_MS);
      expect(callsOf('browser_view_focus'), 'the blur is no release of the key').toEqual([]);
      expect(enterBelow().seen, 'the blur ends the swallowing, since the keyup would go elsewhere').toHaveBeenCalledTimes(1);
      release();
      await advance(SETTLED_MS);
      expect(callsOf('browser_view_focus'), 'the release gives the view the keyboard').toEqual([{ leafId: 'tab-a' }]);
    });

    it('gives the view the keyboard at once when the key was released before the action ended', async () => {
      let finish: (value: unknown) => void = () => undefined;
      await runFromTab({ layout_switch: () => new Promise((resolve) => (finish = resolve)) });
      expect(bar(), 'the bar shows while the action runs').not.toBeNull();
      release();
      await act(async () => finish({}));
      await advance(SETTLED_MS);
      expect(bar(), 'the bar closed').toBeNull();
      expect(callsOf('browser_view_focus'), 'no wait for the limit').toEqual([{ leafId: 'tab-a' }]);
    });

    it('gives the view the keyboard at once when no Enter ran an action', async () => {
      await mount();
      await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
      await pressEscape();
      await advance(SETTLED_MS);
      expect(callsOf('browser_view_focus'), 'nothing was held').toEqual([{ leafId: 'tab-a' }]);
    });

    it('does not give the view the keyboard when the user pressed on a terminal while the key was down', async () => {
      await runFromTab();
      pressTerminal();
      release();
      await advance(SETTLED_MS);
      expect(callsOf('browser_view_focus'), 'the view does not take the keyboard from the terminal').toEqual([]);
    });

    it('does not give the view the keyboard when the host unmounts while the key is down', async () => {
      await runFromTab();
      await rendered?.unmount();
      rendered = undefined;
      await advance(1000);
      expect(callsOf('browser_view_focus'), 'nothing is left waiting').toEqual([]);
    });
  });
});

describe('the keyboard after a dialog that the bar opened', () => {
  const dialogProposal = proposalOf({ kind: 'dialog', dialog: { kind: 'new-session', folderId: 'f1' } }, { commandId: 'session_create', preview: 'New Claude session in Work (opens the dialog)' });
  const local = (input: { requestId: string; mode: string }): QuickbarResolveResult => (input.mode === 'local' ? proposed(input.requestId, dialogProposal) : { status: 'none', requestId: input.requestId });

  async function openDialogFromBar(): Promise<HTMLButtonElement> {
    const button = document.createElement('button');
    document.body.append(button);
    extras.push(button);
    button.focus();
    chord();
    await settle();
    await typeText('new session');
    await advance(250);
    pressEnter();
    await settle();
    await advance(10);
    expect(document.querySelector('[data-testid="new-session-dialog"]'), 'the dialog shows').not.toBeNull();
    return button;
  }

  it('returns to the element that had the keyboard before the bar opened when the dialog closes', async () => {
    await mountWithDialogs({ quickbar_resolve: local });
    const button = await openDialogFromBar();
    expect(document.activeElement, 'the dialog took the keyboard').not.toBe(button);
    await act(async () => { finishNewSession({ error: '' }); closeDialog(); });
    await advance(10);
    expect(document.querySelector('[data-testid="new-session-dialog"]'), 'the dialog closed').toBeNull();
    expect(document.activeElement, 'back on the button, not on the page body').toBe(button);
  });

  it('gives a browser view the keyboard back, after the views are shown, when the dialog opened from a bar of a tab closes', async () => {
    await mountWithDialogs({ quickbar_resolve: local });
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    await typeText('new session');
    await advance(250);
    pressEnter();
    await settle();
    await advance(10);
    expect(document.querySelector('[data-testid="new-session-dialog"]'), 'the dialog shows').not.toBeNull();
    expect(callsOf('browser_view_focus'), 'the dialog owns the keyboard while it shows').toEqual([]);
    release();
    await advance(1000);
    expect(callsOf('browser_view_focus'), 'nor does the release of the key or the time limit give it to the view').toEqual([]);
    fake.invoke.mockClear();
    await act(async () => { finishNewSession({ error: '' }); closeDialog(); });
    await advance(10);
    const order = fake.invoke.mock.calls.map(([id]) => id).filter((id) => id === 'browser_views_resume' || id === 'browser_view_focus');
    expect(order, 'the views resume, then the view takes the keyboard').toEqual(['browser_views_resume', 'browser_view_focus']);
    expect(callsOf('browser_view_focus'), 'the tab of the opening').toEqual([{ leafId: 'tab-a' }]);
  });

  it('does not give the view the keyboard when the user pressed on a terminal after the dialog closed, before the views were back', async () => {
    let hold = false;
    const resumes: ((value: unknown) => void)[] = [];
    await mountWithDialogs({ quickbar_resolve: local, browser_views_resume: () => (hold ? new Promise((resolve) => resumes.push(resolve)) : {}) });
    await act(async () => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
    await typeText('new session');
    await advance(250);
    pressEnter();
    release();
    await settle();
    await advance(10);
    hold = true;
    await act(async () => { finishNewSession({ error: '' }); closeDialog(); });
    await advance(10);
    expect(resumes, 'the views are on their way back').toHaveLength(1);
    pressTerminal();
    hold = false;
    await act(async () => resumes.splice(0).forEach((resume) => resume({})));
    await advance(10);
    expect(callsOf('browser_view_focus'), 'the view does not take the keyboard from the terminal').toEqual([]);
  });

  it('leaves the keyboard of a dialog alone when it was opened from the tree and not from a bar of a tab', async () => {
    await mountWithDialogs({ quickbar_resolve: local });
    await openDialogFromBar();
    fake.invoke.mockClear();
    await act(async () => { finishNewSession({ error: '' }); closeDialog(); });
    await advance(10);
    expect(callsOf('browser_view_focus'), 'no tab, no view focus').toEqual([]);
  });
});

describe('the status line', () => {
  it('is a polite live region that the field points to, inside a modal dialog named for the bar', async () => {
    await mount();
    chord();
    await settle();
    expect(bar()?.getAttribute('role'), 'a dialog').toBe('dialog');
    expect(bar()?.getAttribute('aria-modal'), 'modal').toBe('true');
    expect(status().getAttribute('aria-live'), 'polite').toBe('polite');
    expect(field().getAttribute('aria-describedby'), 'the field is described by the status line').toBe(status().id);
    expect(field().maxLength, 'the field holds at most 4,000 characters').toBe(4000);
  });

  it('names the local-only hint when model help is off, and follows a change of the setting', async () => {
    await mount({ quickbar_settings_get: { modelHelp: false } });
    chord();
    await settle();
    expect(status().textContent, 'the hint without the model').toBe('Pull request links, Jira keys and command names only.');
    await pressEscape();
    fake.respond('quickbar_settings_get', { modelHelp: true });
    await act(async () => fake.emit({ type: 'quickbar.settings_changed' }));
    chord();
    await settle();
    expect(status().textContent, 'the hint with the model').toBe('Paste a pull request link or a Jira key, type a command name, or say what to do. Enter asks Claude Haiku.');
  });

  it('shows the local-only hint when the setting cannot be read', async () => {
    await mount({ quickbar_settings_get: { ok: false, error: { code: 'failed', message: 'x' } } });
    chord();
    await settle();
    expect(status().textContent, 'fails closed').toBe('Pull request links, Jira keys and command names only.');
  });
});

describe('the host', () => {
  it('holds the browser views while the bar shows, and listens to nothing after it unmounts', async () => {
    await mount();
    expect(fake.subscriberCount(), 'one subscriber').toBe(1);
    chord();
    await settle();
    expect(callsOf('browser_views_suspend'), 'views hidden behind stills').toHaveLength(1);
    await rendered?.unmount();
    rendered = undefined;
    expect(fake.subscriberCount(), 'the event subscription ends').toBe(0);
    chord();
    await settle();
    expect(bar(), 'the chord does nothing without the host').toBeNull();
  });

  it('does not open over a dialog of the app, whose markup is the real one, and opens once it is closed', async () => {
    fake = installFakeApi({
      quickbar_settings_get: { modelHelp: true },
      quickbar_open: { opened: true },
      browser_views_suspend: { stills: [] },
      browser_views_resume: {},
      ui_list_tree: { nodes: [] },
      task_repositories: { repositories: [] },
    });
    rendered = await render(createElement(Fragment, null, createElement(DialogHost), createElement(QuickBarHost)));
    await act(async () => openDialog({ kind: 'new-task', parentFolderId: null }));
    expect(document.querySelector('[data-testid="new-task-dialog"]'), 'the dialog shows').not.toBeNull();
    const event = chord();
    await settle();
    expect(bar(), 'no bar over the dialog').toBeNull();
    expect(event.defaultPrevented, 'the key is left to the dialog').toBe(false);
    await act(async () => { finishNewSession({ error: '' }); closeDialog(); });
    chord();
    await settle();
    expect(bar(), 'the bar opens when no dialog shows').not.toBeNull();
  });
});

describe('details of the bar', () => {
  const local = (input: { requestId: string; mode: string }): QuickbarResolveResult => (input.mode === 'local' ? proposed(input.requestId) : { status: 'none', requestId: input.requestId });

  it('leaves the keyboard to the dialog that the bar opened instead of returning it to the element it came from', async () => {
    const dialogProposal = proposalOf({ kind: 'dialog', dialog: { kind: 'new-task', parentFolderId: null, source: 'acme/widgets#3' } }, { commandId: 'task_start' });
    await mountWithDialogs({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, dialogProposal) });
    const button = document.createElement('button');
    document.body.append(button);
    extras.push(button);
    button.focus();
    chord();
    await settle();
    await typeText('acme/widgets#3');
    await advance(250);
    pressEnter();
    await settle();
    await advance(10);
    expect(currentDialog(), 'the dialog is open').not.toBeNull();
    expect(document.querySelector('[data-testid="new-task-dialog"]')?.contains(document.activeElement), 'the keyboard is in the dialog, not on the element the bar came from').toBe(true);
  });

  it('shows the message of the bar when the resolve cannot be called', async () => {
    await mount({
      quickbar_resolve: () => {
        throw new Error('the connection to the app closed');
      },
    });
    chord();
    await settle();
    await setValue(field(), 'put me in pair');
    pressEnter();
    await settle();
    expect(status().textContent, 'the fixed message, not the error of the transport').toContain('The quick bar could not reach the app.');
    expect(status().textContent, 'nothing of the transport error').not.toContain('connection');
  });

  it('handles the Enter of the field itself, so the key does nothing else', async () => {
    await mount({ quickbar_resolve: local });
    chord();
    await settle();
    await typeText('switch layout pair');
    expect(pressEnter().defaultPrevented, 'Enter is taken by the bar').toBe(true);
  });

  it('asks for no local check after the bar unmounted with a key waiting', async () => {
    await mount({ quickbar_resolve: local });
    chord();
    await settle();
    await setValue(field(), 'switch layout pair');
    await rendered?.unmount();
    rendered = undefined;
    await advance(500);
    expect(callsOf('quickbar_resolve'), 'the waiting check never ran').toEqual([]);
  });

  it('holds no timer while a request is out or after the bar closed', async () => {
    await mount({ quickbar_resolve: local });
    chord();
    await settle();
    const idle = vi.getTimerCount();
    await setValue(field(), 'put me in pair');
    expect(vi.getTimerCount(), 'one timer waits for the next key').toBe(idle + 1);
    pressEnter();
    await settle();
    expect(vi.getTimerCount(), 'the wait ends when Enter asks the model').toBe(idle);
    await setValue(field(), 'put me in pair now');
    await pressEscape();
    expect(vi.getTimerCount(), 'closing leaves no wait behind').toBeLessThanOrEqual(idle);
  });
});

describe('assistant input in the host', () => {
  it.each(['> ', '\u3164> '])('refuses pasted lines behind %j and preserves the field', async text => {
    await mount(); chord(); await settle();
    await setValue(field(), text);
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'a\nb' } });
    act(() => void field().dispatchEvent(event));
    expect(event.defaultPrevented, 'browser cannot drop line breaks').toBe(true);
    expect(field().value, 'original field retained').toBe(text);
    expect(status().textContent, 'core line-break reason').toBe("The text has more than one line. Type it in the assistant's terminal");
  });
  it('leaves an ordinary multiline paste to the browser', async () => {
    await mount(); chord(); await settle();
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => 'a\nb' } });
    act(() => void field().dispatchEvent(event));
    expect(event.defaultPrevented, 'ordinary paste is the browser action').toBe(false);
  });
  it.each([true, false])('keeps or closes the field after sent=%s', async sent => {
    const ask = proposalOf({ kind: 'invoke', commandId: 'assistant_ask', input: { text: 'hello' } }, { rule: 'assistant' });
    await mount({ quickbar_resolve: (_input: unknown) => proposed((_input as { requestId: string }).requestId, ask), assistant_ask: { sent, reason: 'Busy' } });
    const opener = document.createElement('button'); document.body.append(opener); extras.push(opener); opener.focus();
    chord(); await settle(); await setValue(field(), '> hello'); await advance(120); await advance(250);
    pressEnter(); release(); await settle();
    if (sent) {
      expect(bar(), 'successful send closes bar').toBeNull();
      expect(document.activeElement, 'keyboard returns to opener').toBe(opener);
    } else {
      expect(status().textContent, 'refusal shown').toBe('Busy');
      expect(field().value, 'text retained').toBe('> hello');
      pressEnter(); release(); await settle(); await advance(250); pressEnter(); release(); await settle();
      expect(callsOf('assistant_ask'), 'Enter retries the send').toHaveLength(2);
    }
  });
});

it.each([true, false])('shows the assistant hint only when offered, with model help %s', async modelHelp => {
  let answer!: (value: unknown) => void;
  await mount({ quickbar_settings_get: { modelHelp }, assistant_state: () => new Promise(resolve => { answer = resolve; }) });
  chord(); await settle();
  expect(status().textContent, 'unknown availability has no assistant hint').not.toContain('Start with >');
  await act(async () => answer({ offered: false, status: 'off' }));
  expect(status().textContent, 'unavailable assistant has no hint').not.toContain('Start with >');
  fake.respond('assistant_state', { offered: true, status: 'off' });
  await act(async () => fake.emit({ type: 'assistant.changed' } as never));
  expect(status().textContent, 'offered assistant keeps its hint while off').toContain('Start with > to ask the assistant.');
});

it.each([false, true])('focuses a new session from the bar (browser opener: %s)', async browser => {
  await mount({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, proposalOf({ kind: 'dialog', dialog: { kind: 'new-session', folderId: 'f1' } })) });
  if (browser) act(() => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' })); else chord();
  await settle();
  await typeText('new session');
  await advance(250);
  pressEnter();
  await settle();
  await act(async () => { finishNewSession({ leafId: 'new-terminal' }); closeDialog(); });
  await settle();
  expect(callsOf('ui_focus_node'), 'the created terminal is shown').toEqual([{ nodeId: 'new-terminal' }]);
  expect(callsOf('browser_view_focus'), 'the browser cannot take back the keyboard').toEqual([]);
});
it('returns to the browser on new-session cancellation', async () => {
  await mount({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, proposalOf({ kind: 'dialog', dialog: { kind: 'new-session', folderId: 'f1' } })) });
  act(() => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
  await settle(); await typeText('new session'); await advance(250); pressEnter(); await settle();
  await act(async () => { finishNewSession({ error: '' }); closeDialog(); });
  await settle();
  expect(callsOf('ui_focus_node'), 'cancel creates no terminal focus').toEqual([]);
  expect(callsOf('browser_view_focus'), 'cancel restores the browser').toEqual([{ leafId: 'tab-a' }]);
});
it('keeps the bar open when Escape ends composition', async () => {
  await mount(); chord(); await settle();
  press({ key: 'Escape', isComposing: true }, field()); await settle();
  expect(bar(), 'composition Escape does not close the bar').not.toBeNull();
});

it('returns to the browser after a replacement dialog closes', async () => {
  await mount({ quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, proposalOf({ kind: 'dialog', dialog: { kind: 'new-session', folderId: 'f1' } })) });
  act(() => fake.emit({ type: 'quickbar.open', leafId: 'tab-a' }));
  await settle(); await typeText('new session'); await advance(250); pressEnter(); release(); await settle();
  act(() => openDialog({ kind: 'new-swarm', parentFolderId: null }));
  await settle();
  act(() => closeDialog());
  await settle();
  expect(callsOf('browser_view_focus'), 'replacement closure restores its browser opener').toEqual([{ leafId: 'tab-a' }]);
  fake.invoke.mockClear();
  act(() => { openDialog({ kind: 'new-session', folderId: 'f1' }); finishNewSession({ error: '' }); });
  await settle();
  expect(callsOf('browser_view_focus'), 'late cancellation cannot steal focus from another dialog').toEqual([]);
});

it('keeps typing in a note while opening the new terminal', async () => {
  let complete!: (value: unknown) => void;
  await mount({ ui_focus_node: () => new Promise(resolve => { complete = resolve; }), quickbar_resolve: (input: { requestId: string }) => proposed(input.requestId, proposalOf({ kind: 'dialog', dialog: { kind: 'new-session', folderId: 'f1' } })) });
  const unwatch = watchKeyboard();
  try {
    chord(); await settle(); await typeText('new session'); await advance(250); pressEnter(); release(); await settle();
    await act(async () => { finishNewSession({ leafId: 'terminal' }); closeDialog(); });
    const note = pressTerminal();
    act(() => fake.emit({ type: 'ui.focus_node', nodeId: 'terminal' }));
    const focus = vi.fn();
    takeKeyboard(keyboardAtOpening('terminal'), focus);
    expect(focus, 'opening does not take the keyboard from later typing').not.toHaveBeenCalled();
    expect(document.activeElement, 'the note retains focus').toBe(note);
    await act(async () => complete({}));
  } finally { unwatch(); }
});
