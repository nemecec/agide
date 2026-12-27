// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo } from '../../core/session/types';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { flush, render, type Rendered } from '../testing/render';

const terminals = vi.hoisted(() => [] as FakeTerminal[]);

interface FakeTerminal {
  cols: number;
  rows: number;
  written: string[];
  sequences: unknown[];
  focused: number;
  focus: () => void;
  disposed: boolean;
  emitData: (data: string) => void;
  emitResize: () => void;
}

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    sequences: unknown[] = [];
    parser = { registerCsiHandler: (id: unknown) => void this.sequences.push(id) };
    written: string[] = [];
    focused = 0;
    disposed = false;
    private dataListener: (data: string) => void = () => {};
    private resizeListener: () => void = () => {};
    constructor() {
      terminals.push(this as unknown as FakeTerminal);
    }
    loadAddon() {}
    open() {}
    write(data: string) {
      this.written.push(data);
    }
    focus() {
      this.focused += 1;
    }
    dispose() {
      this.disposed = true;
    }
    onData(listener: (data: string) => void) {
      this.dataListener = listener;
      return { dispose() {} };
    }
    onResize(listener: () => void) {
      this.resizeListener = listener;
      return { dispose() {} };
    }
    emitData(data: string) {
      this.dataListener(data);
    }
    emitResize() {
      this.resizeListener();
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));

const { TerminalPane } = await import('./TerminalPane');
const { watchKeyboard } = await import('./openNode');

const session = (status: SessionInfo['status']) => ({ id: 's1', status }) as SessionInfo;
let rendered: Rendered | undefined;
let fake: FakeApi;

beforeEach(() => {
  terminals.length = 0;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.unstubAllGlobals();
});

async function mount(sessionId: string | undefined, snapshot: unknown) {
  fake = installFakeApi({ session_read_output: snapshot, session_resize: {}, session_write: {}, session_resume: {} });
  rendered = await render(createElement(TerminalPane, { sessionId }));
}
const status = () => rendered?.container.querySelector('[data-testid="terminal-status"]');
const calls = (id: string) => fake.invoke.mock.calls.filter((c) => c[0] === id).map((c) => c[1]);

describe('TerminalPane', () => {
  it('shows a placeholder and starts no terminal without a session', async () => {
    await mount(undefined, undefined);
    expect(rendered?.container.textContent, 'placeholder').toContain('No session selected');
    expect(terminals, 'no terminal').toHaveLength(0);
  });

  it('writes the snapshot, shows the status, sends its size and takes focus', async () => {
    await mount('s1', { session: session('idle'), data: 'history' });
    expect(terminals[0]?.written, 'snapshot written').toEqual(['history']);
    expect(terminals[0]?.sequences, 'the sequences that the pane bounds').toEqual([{ final: 'b' }]);
    expect(status()?.textContent, 'status label').toBe('idle');
    expect(calls('session_resize'), 'size announced').toEqual([{ sessionId: 's1', cols: 80, rows: 24 }]);
    expect(terminals[0]?.focused, 'terminal focused').toBe(1);
  });

  describe('when another element has the keyboard as the snapshot comes', () => {
    let stop: () => void = () => {};
    afterEach(() => stop());

    /** Shows a terminal whose snapshot comes while `element` has the keyboard, which it got before or after the pane opened. */
    async function openWhileFocused(element: HTMLElement, got: 'before' | 'after' = 'after'): Promise<void> {
      let release: (value: unknown) => void = () => {};
      fake = installFakeApi({ session_read_output: () => new Promise((resolve) => (release = resolve)), session_resize: {} });
      stop = watchKeyboard();
      document.body.append(element);
      if (got === 'before') element.focus();
      rendered = await render(createElement(TerminalPane, { sessionId: 's1' }));
      element.focus();
      expect(document.activeElement, 'the element has the keyboard').toBe(element);
      release({ session: session('idle'), data: '' });
      await flush();
      expect(status()?.textContent, 'the snapshot is in').toBe('idle');
      element.remove();
    }
    const element = (tag: string, attributes: Record<string, string> = {}): HTMLElement => {
      const made = document.createElement(tag);
      for (const [name, value] of Object.entries(attributes)) made.setAttribute(name, value);
      return made;
    };

    it.each([
      ['an input', () => element('input')],
      ['a text area', () => element('textarea')],
      ['a select', () => element('select')],
      ['an editable element', () => element('div', { contenteditable: 'true', tabindex: '0' })],
      ['the text box of a code editor', () => element('div', { role: 'textbox', tabindex: '0' })],
    ])('leaves it to %s that got it after the pane opened', async (_name, make) => {
      await openWhileFocused(make());
      expect(terminals[0]?.focused, 'the terminal does not ask for it').toBe(0);
    });

    it('takes it from a text field that had it before the pane opened', async () => {
      await openWhileFocused(element('textarea'), 'before');
      expect(terminals[0]?.focused, 'the terminal asks for it once').toBe(1);
    });

    it.each([
      ['a tree row', () => element('div', { role: 'treeitem', tabindex: '0' })],
      ['a button', () => element('button')],
    ])('takes it from %s', async (_name, make) => {
      await openWhileFocused(make());
      expect(terminals[0]?.focused, 'the terminal asks for it once').toBe(1);
    });
  });

  it('does not send a size for an exited session and offers Resume', async () => {
    await mount('s1', { session: session('exited'), data: '' });
    expect(calls('session_resize'), 'no size for an exited session').toEqual([]);
    const resume = rendered?.container.querySelector('button');
    expect(resume?.textContent, 'resume button').toBe('Resume');
    await act(async () => resume?.click());
    expect(calls('session_resume'), 'resume command').toEqual([{ sessionId: 's1' }]);
    expect(terminals[0]?.written.at(-1), 'new line before the resumed process prints').toBe('\r\n');
  });

  it('shows why a resume failed until the session changes its status', async () => {
    const reason = 'The session directory lies in the data of the app.';
    const alert = () => rendered?.container.querySelector('[role="alert"]')?.textContent;
    const change = (next: string, previous: string) => fake.emit({ type: 'session.status_changed', session: { id: 's1', status: next }, previous } as never);
    await mount('s1', { session: session('exited'), data: '' });
    expect(alert(), 'no reason before a resume').toBeUndefined();
    // The session service announces both steps of a failed launch before it replies.
    fake.respond('session_resume', () => {
      change('starting', 'exited');
      change('exited', 'starting');
      return { ok: false, error: { code: 'failed', message: reason } };
    });
    await act(async () => rendered?.container.querySelector('button')?.click());
    expect(alert(), 'the reason of the failed resume').toBe(reason);
    expect(status()?.textContent, 'the session stays exited').toBe('exited');
    await act(async () => change('starting', 'exited'));
    expect(alert(), 'no reason beside a session that starts').toBeUndefined();
  });

  it('takes the reason of a failed resume away when Resume is clicked again', async () => {
    await mount('s1', { session: session('exited'), data: '' });
    const resume = () => act(async () => rendered?.container.querySelector('button')?.click());
    fake.respond('session_resume', { ok: false, error: { code: 'failed', message: 'The provider is unavailable.' } });
    await resume();
    expect(rendered?.container.textContent, 'the reason of the failed resume').toContain('The provider is unavailable.');
    fake.respond('session_resume', () => new Promise(() => {}));
    await resume();
    expect(rendered?.container.textContent, 'the reason during the next attempt').not.toContain('The provider is unavailable.');
  });

  it('reports a session that does not exist', async () => {
    await mount('s1', { session: undefined, data: '' });
    expect(status()?.textContent, 'status label').toBe('session not found');
  });

  it('shows output that arrives after the snapshot and drops output that arrived before it', async () => {
    let release: (value: unknown) => void = () => {};
    fake = installFakeApi({ session_read_output: () => new Promise((resolve) => (release = resolve)), session_resize: {} });
    rendered = await render(createElement(TerminalPane, { sessionId: 's1' }));
    fake.emit({ type: 'session.output', sessionId: 's1', data: 'early' });
    release({ session: session('idle'), data: 'snapshot-with-early' });
    await flush();
    fake.emit({ type: 'session.output', sessionId: 's1', data: 'late' });
    fake.emit({ type: 'session.output', sessionId: 'other', data: 'foreign' });
    expect(terminals[0]?.written, 'snapshot then later output only').toEqual(['snapshot-with-early', 'late']);
  });

  it('follows the status of its own session and ignores others', async () => {
    await mount('s1', { session: session('idle'), data: '' });
    await act(async () => fake.emit({ type: 'session.status_changed', session: { id: 'other', status: 'busy' }, previous: 'idle' } as never));
    expect(status()?.textContent, 'other session ignored').toBe('idle');
    await act(async () => fake.emit({ type: 'session.status_changed', session: { id: 's1', status: 'busy' }, previous: 'idle' } as never));
    expect(status()?.textContent, 'own status').toBe('busy');
  });

  it('announces its size again when an exited session restarts, and shows missing when closed', async () => {
    await mount('s1', { session: session('exited'), data: '' });
    await act(async () => fake.emit({ type: 'session.status_changed', session: { id: 's1', status: 'starting' }, previous: 'exited' } as never));
    expect(calls('session_resize'), 'size after restart').toHaveLength(1);
    await act(async () => fake.emit({ type: 'session.closed', sessionId: 's1' }));
    expect(status()?.textContent, 'closed session').toBe('session not found');
  });

  it('sends typed input and size changes to the session', async () => {
    await mount('s1', { session: session('idle'), data: '' });
    fake.invoke.mockClear();
    terminals[0]?.emitData('ls\r');
    terminals[0]!.cols = 100;
    terminals[0]?.emitResize();
    expect(calls('session_write'), 'typed data').toEqual([{ sessionId: 's1', data: 'ls\r' }]);
    expect(calls('session_resize'), 'new size').toEqual([{ sessionId: 's1', cols: 100, rows: 24 }]);
  });

  it('disposes the terminal and unsubscribes on unmount', async () => {
    await mount('s1', { session: session('idle'), data: '' });
    await rendered?.unmount();
    rendered = undefined;
    expect(terminals[0]?.disposed, 'terminal disposed').toBe(true);
    expect(fake.subscriberCount(), 'unsubscribed').toBe(0);
  });

  it('starts a new terminal when the session changes', async () => {
    await mount('s1', { session: session('idle'), data: '' });
    await rendered?.rerender(createElement(TerminalPane, { sessionId: 's2' }));
    expect(terminals, 'one terminal per session').toHaveLength(2);
    expect(terminals[0]?.disposed, 'first terminal disposed').toBe(true);
  });
});

it('shows a Resume refusal and clears it on the next attempt', async () => {
  await mount('s1', { session: session('exited'), data: '' });
  fake.respond('session_resume', { ok: false, error: { code: 'refused', message: 'Assistant is off' } });
  await act(async () => rendered!.container.querySelector('button')!.click());
  expect(rendered!.container.querySelector('[data-testid="terminal-resume-problem"]')?.textContent, 'resume refusal visible').toBe('Assistant is off');
  fake.respond('session_resume', {});
  await act(async () => rendered!.container.querySelector('button')!.click());
  expect(rendered!.container.querySelector('[data-testid="terminal-resume-problem"]'), 'next resume clears refusal').toBeNull();
  expect(calls('ui_focus_node'), 'plain resume leaves focus alone').toEqual([]);
});
it('focuses the leaf returned by Resume', async () => {
  await mount('s1', { session: session('exited'), data: '' });
  fake.respond('session_resume', { leafId: 'fresh' });
  await act(async () => rendered!.container.querySelector('button')!.click());
  expect(calls('ui_focus_node'), 'fresh leaf focused').toEqual([{ nodeId: 'fresh' }]);
});
it('leaves the keyboard in a field that got it before Resume was answered', async () => {
  let answer: (value: unknown) => void = () => {};
  fake = installFakeApi({
    session_read_output: { session: session('exited'), data: '' },
    session_resize: {},
    session_resume: () => new Promise((resolve) => (answer = resolve)),
    ui_focus_node: () => fake.emit({ type: 'ui.focus_node', nodeId: 'fresh' }),
  });
  const stop = watchKeyboard();
  const field = document.createElement('input');
  document.body.append(field);
  try {
    rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'old' }));
    const button = rendered.container.querySelector('button')!;
    button.focus();
    await act(async () => button.click());
    field.focus();
    await act(async () => answer({ leafId: 'fresh' }));
    await rendered.rerender(createElement(TerminalPane, { sessionId: 's2', nodeId: 'fresh' }));
    await flush();
    expect([terminals.length, terminals[1]?.focused], 'the terminal of the fresh leaf does not ask for the keyboard').toEqual([2, 0]);
  } finally {
    stop();
    field.remove();
  }
});
it('shows the paste instruction only for the assistant session', async () => {
  const { DEFAULT_ASSISTANT_SETTINGS } = await import('../../core/assistant/types');
  fake = installFakeApi({ session_read_output: { session: session('idle'), data: '' }, assistant_state: { offered: true, status: 'ready', unreadable: false, unretired: [], state: { enabled: true, settings: DEFAULT_ASSISTANT_SETTINGS, sessionId: 's1' } } });
  rendered = await render(createElement(TerminalPane, { sessionId: 's1' }));
  expect(rendered.container.textContent, 'assistant paste instruction').toContain('Paste nothing you did not write');
  await rendered.rerender(createElement(TerminalPane, { sessionId: 'other' }));
  expect(rendered.container.textContent, 'ordinary session has no paste instruction').not.toContain('Paste nothing you did not write');
});

it('shows a resume refusal and sets the profile default before retrying', async () => {
  await mount('s1', { session: session('exited'), data: '' });
  fake.respond('session_resume', { ok: false, error: { code: 'failed', message: 'Mode refused. Use profile default and resume' } });
  await act(async () => rendered?.container.querySelector('button')?.click());
  expect(rendered?.container.querySelector('[role="alert"]')?.textContent).toContain('Mode refused');
  fake.respond('permissions_options', { settings: { defaultMode: 'plan' } });
  fake.respond('session_set_mode', {});
  fake.respond('session_resume', {});
  await act(async () => Array.from(rendered!.container.querySelectorAll('button')).find((button) => button.textContent === 'Use profile default and resume')?.click());
  expect(calls('session_set_mode')).toEqual([{ sessionId: 's1', mode: 'plan' }]);
  expect(calls('session_resume')).toHaveLength(2);
  expect(rendered?.container.querySelector('[role="alert"]')).toBeNull();
});

it('shows a first prompt delivery failure', async () => {
  await mount('s1', { session: session('idle'), data: '' });
  await act(async () => fake.emit({ type: 'session.text_failed', sessionId: 's1', text: 'do it', reason: 'The first prompt was not sent: input closed' }));
  expect(rendered?.container.querySelector('[role="alert"]')?.textContent).toContain('input closed');
});

it('takes the failure of the first prompt away once that prompt was submitted, and at a resume', async () => {
  await mount('s1', { session: session('exited'), data: '' });
  const alert = () => rendered?.container.querySelector('[role="alert"]')?.textContent;
  const fail = () => act(async () => fake.emit({ type: 'session.text_failed', sessionId: 's1', text: 'do it', reason: 'The first prompt was not sent: other input' }));
  await fail();
  await act(async () => fake.emit({ type: 'session.text_submitted', sessionId: 's1', text: 'another line' }));
  await act(async () => fake.emit({ type: 'session.text_submitted', sessionId: 'other', text: 'do it' }));
  expect(alert(), 'another text, and another session').toContain('other input');
  await act(async () => fake.emit({ type: 'session.text_submitted', sessionId: 's1', text: 'do it' }));
  expect(alert(), 'the prompt was submitted').toBeUndefined();
  await fail();
  await act(async () => rendered?.container.querySelector('button')?.click());
  expect(alert(), 'a resume').toBeUndefined();
});

it.each([false, true])('keeps the keyboard until a user opens the same terminal, ready=%s', async ready => {
  let release!: (value: unknown) => void;
  fake = installFakeApi({ session_read_output: () => new Promise(resolve => { release = resolve; }), session_resize: {} });
  const stop = watchKeyboard();
  const field = document.createElement('button'); document.body.append(field); field.focus();
  try {
    fake.emit({ type: 'ui.focus_node', nodeId: 'leaf', keepKeyboard: true });
    rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'leaf' }));
    field.remove();
    if (ready) { release({ session: session('idle'), data: '' }); await flush(); }
    expect(terminals[0]?.focused, 'assistant never takes the keyboard, even after its prior owner disappears').toBe(0);
    await act(async () => fake.emit({ type: 'ui.focus_node', nodeId: 'leaf' }));
    if (!ready) { release({ session: session('idle'), data: '' }); await flush(); }
    expect(terminals[0]?.focused, 'user opening takes the keyboard when ready').toBe(1);
    await act(async () => fake.emit({ type: 'ui.focus_node', nodeId: 'leaf', keepKeyboard: true }));
    expect(terminals[0]?.focused, 'assistant event on a mounted pane does not focus').toBe(1);
  } finally { stop(); field.remove(); }
});

it('honours keepKeyboard when the terminal subscribes before the keyboard watcher', async () => {
  await mount('s1', { session: session('idle'), data: '' });
  await rendered!.unmount();
  let stop = watchKeyboard();
  try {
    fake.emit({ type: 'ui.focus_node', nodeId: 'leaf', keepKeyboard: true });
    rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'leaf' }));
    const term = terminals.at(-1)!;
    expect(term.focused, 'the assistant opening takes no keyboard').toBe(0);
    stop();
    stop = watchKeyboard();
    await act(async () => fake.emit({ type: 'ui.focus_node', nodeId: 'leaf' }));
    expect(term.focused, 'the opening by the user takes the keyboard although the pane listens first').toBe(1);
  } finally { stop(); }
});

it('leaves the keyboard alone when the node of an open terminal is opened again', async () => {
  const stop = watchKeyboard();
  try {
    await mount('s1', { session: session('idle'), data: '' });
    await rendered!.unmount();
    fake.emit({ type: 'ui.focus_node', nodeId: 'leaf' });
    rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'leaf' }));
    const term = terminals.at(-1)!;
    expect(term.focused, 'the first opening takes the keyboard').toBe(1);
    await act(async () => fake.emit({ type: 'ui.focus_node', nodeId: 'leaf' }));
    expect(term.focused, 'a second opening of the same node moves no keyboard').toBe(1);
  } finally { stop(); }
});

it('focuses an existing terminal after a user opens its surface', async () => {
  const { openSurface } = await import('./openSurface');
  const { onShowSurface } = await import('../layout/showSurface');
  fake = installFakeApi({ session_read_output: { session: session('idle'), data: '' }, ui_get_context: { 'node.current': 'node' }, ui_focus_node: {} });
  const stop = watchKeyboard();
  fake.respond('ui_list_tree', { nodes: [{ id: 'node', kind: 'leaf' }] });
  rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'node' }));
  Object.defineProperties(rendered.container.querySelector('[data-testid=terminal-host]')!, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  const order: string[] = [];
  const shown = onShowSurface(() => order.push('shown'));
  const focused = vi.spyOn(terminals[0]!, 'focus').mockImplementation(() => { order.push('focused'); });
  await act(async () => { await openSurface('node'); await new Promise((resolve) => requestAnimationFrame(resolve)); });
  expect(order, 'the visible terminal receives the keyboard').toEqual(['shown', 'focused']);
  focused.mockRestore(); shown(); stop();
});

it('keeps a field focused during a repeated user opening', async () => {
  const { openSurface } = await import('./openSurface');
  let finish!: (value: unknown) => void;
  fake = installFakeApi({ session_read_output: { session: session('idle'), data: '' }, ui_get_context: { 'node.current': 'node' }, ui_focus_node: () => new Promise(resolve => { finish = resolve; }) });
  const stop = watchKeyboard();
  fake.respond('ui_list_tree', { nodes: [{ id: 'node', kind: 'leaf' }] });
  rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'node' }));
  const field = document.createElement('input'); document.body.append(field);
  try {
    const before = terminals[0]!.focused;
    await act(async () => {
      const opening = openSurface('node');
      field.focus(); finish({}); await opening;
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(terminals[0]!.focused, 'the terminal does not take the field keyboard').toBe(before);
    expect(document.activeElement, 'the field keeps focus').toBe(field);
    await act(async () => {
      fake.emit({ type: 'ui.focus_node', nodeId: 'node' });
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(terminals[0]!.focused, 'an agent selection does not take focus').toBe(before);
  } finally { field.remove(); stop(); }
});

it.each(['missing', 'closed', 'hidden'])('keeps row focus for a terminal that is %s', async state => {
  const { openSurface } = await import('./openSurface');
  fake = installFakeApi({ session_read_output: { session: state === 'missing' ? undefined : session('idle'), data: '' }, ui_get_context: { 'node.current': 'node' }, ui_focus_node: {} });
  fake.respond('ui_list_tree', { nodes: [{ id: 'node', kind: 'leaf' }] });
  rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'node' }));
  if (state !== 'hidden') Object.defineProperties(rendered.container.querySelector('[data-testid=terminal-host]')!, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  if (state === 'closed') await act(async () => fake.emit({ type: 'session.closed', sessionId: 's1' }));
  const before = terminals[0]!.focused;
  await act(async () => { await openSurface('node'); await new Promise(resolve => requestAnimationFrame(resolve)); });
  expect(terminals[0]!.focused).toBe(before);
});

it.each([false, true])('focuses a terminal after a delayed reveal with a field move of %s', async moved => {
  const { revealNode } = await import('./openSurface');
  const { currentOpening, keyboardAtClick, openNode } = await import('./openNode');
  const { onShowSurface } = await import('../layout/showSurface');
  fake = installFakeApi({ session_read_output: { session: session('idle'), data: '' }, ui_get_context: { 'node.current': 'node' }, ui_focus_node: {} });
  const stop = watchKeyboard();
  rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'node' }));
  let visible = false;
  Object.defineProperties(rendered.container.querySelector('[data-testid=terminal-host]')!, { clientWidth: { get: () => visible ? 800 : 0 }, clientHeight: { get: () => visible ? 600 : 0 } });
  const shown = onShowSurface(() => { visible = true; });
  const field = document.createElement('input'); document.body.append(field);
  let finish!: (value: unknown) => void;
  fake.respond('ui_list_tree', () => new Promise(resolve => { finish = resolve; }));
  const before = terminals[0]!.focused;
  try {
    await openNode('node');
    const pending = revealNode('node', keyboardAtClick(), currentOpening());
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
    expect(terminals[0]!.focused).toBe(before);
    if (moved) field.focus();
    await act(async () => { finish({ nodes: [{ id: 'node', kind: 'leaf' }] }); await pending; await new Promise(resolve => requestAnimationFrame(resolve)); });
    expect(visible).toBe(true);
    expect(terminals[0]!.focused).toBe(before + (moved ? 0 : 1));
    if (moved) expect(document.activeElement).toBe(field);
  } finally { field.remove(); shown(); stop(); }
});

it.each(['same', 'other', 'none'])('checks the queued focus against a later opening of %s', async next => {
  const { nodeRevealed, openingForEvent } = await import('./openNode');
  fake = installFakeApi({ session_read_output: { session: session('idle'), data: '' } });
  const stop = watchKeyboard();
  const stopEvents = (await import('../api')).api().subscribe(event => {
    if (event.type === 'ui.focus_node') openingForEvent(event);
  });
  const field = document.createElement('input'); document.body.append(field); field.focus();
  let frame!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  try {
    rendered = await render(createElement(TerminalPane, { sessionId: 's1', nodeId: 'node' }));
    Object.defineProperties(rendered.container.querySelector('[data-testid=terminal-host]')!, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    const before = terminals[0]!.focused;
    nodeRevealed('node', field);
    if (next !== 'none') fake.emit({ type: 'ui.focus_node', nodeId: next === 'same' ? 'node' : 'other', keepKeyboard: true });
    await act(async () => frame(0));
    expect(terminals[0]!.focused).toBe(before + (next === 'none' ? 1 : 0));
    expect(document.activeElement).toBe(field);
  } finally { field.remove(); stopEvents(); stop(); }
});
