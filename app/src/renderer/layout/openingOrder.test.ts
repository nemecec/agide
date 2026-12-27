// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { ContextStore } from '../../core/context/ContextStore';
import { createAppEventBus } from '../../core/events';
import { watchFocusContext } from '../../main/modules/focusContext';
import { installFakeApi } from '../testing/fakeApi';
import { keyboardForEvent, openingForEvent, onNodeRevealed } from '../panes/openNode';
import { openSurface, revealNode } from '../panes/openSurface';
import { api } from '../api';
import { onShowSurface } from './showSurface';

it.each(['a-b', 'b-a'] as const)('checks the selected node after focus events arrive as %s', async order => {
  const events = createAppEventBus();
  const context = new ContextStore(event => events.emit(event));
  const stopContext = watchFocusContext(events, context, 'main');
  let answerA!: (value: unknown) => void;
  let answerTree!: (value: unknown) => void;
  const fake = installFakeApi({
    ui_focus_node: () => new Promise(resolve => { answerA = resolve; }),
    ui_get_context: () => context.all('main'),
    ui_list_tree: () => new Promise(resolve => { answerTree = resolve; }),
  });
  const forward = events.onAny(fake.emit);
  const reveals: Promise<void>[] = [];
  const stopEvent = fakeSubscriber();
  function fakeSubscriber() {
    return api().subscribe(event => {
      if (event.type !== 'ui.focus_node') return;
      const ticket = openingForEvent(event);
      if (event.userRequested) reveals.push(revealNode(event.nodeId, keyboardForEvent(event), ticket));
    });
  }
  const shown: unknown[] = [];
  const stopShow = onShowSurface(() => shown.push(context.get('main', 'node.current')));
  const ready = vi.fn(); const stopReady = onNodeRevealed(ready);
  try {
    const pending = openSurface('a');
    const a = () => events.emit({ type: 'ui.focus_node', nodeId: 'a' });
    const b = () => events.emit({ type: 'ui.focus_node', nodeId: 'b', userRequested: true });
    if (order === 'a-b') { a(); b(); } else { b(); a(); }
    const tree = { nodes: [{ id: 'a', kind: 'leaf' }, { id: 'b', kind: 'leaf' }] };
    answerTree(tree);
    await Promise.all(reveals);
    // The superseded command answer cannot reveal its leaf.
    answerA({});
    await vi.waitFor(() => expect(fake.invoke.mock.calls.filter(call => call[0] === 'ui_list_tree')).toHaveLength(2));
    answerTree(tree);
    await pending;
    expect(shown).toEqual(order === 'a-b' ? ['b'] : []);
    expect(ready.mock.calls.map(call => call[0])).toEqual(order === 'a-b' ? ['b'] : []);
  } finally { stopReady(); stopShow(); stopEvent(); forward(); stopContext(); }
});

it('reveals the later click after ordered command events and delayed answers', async () => {
  const events = createAppEventBus();
  const context = new ContextStore(event => events.emit(event));
  const stopContext = watchFocusContext(events, context, 'main');
  const answers: ((value: unknown) => void)[] = [];
  const fake = installFakeApi({
    ui_focus_node: () => new Promise(resolve => answers.push(resolve)),
    ui_get_context: () => context.all('main'),
    ui_list_tree: { nodes: [{ id: 'a', kind: 'leaf' }, { id: 'b', kind: 'leaf' }] },
  });
  const forward = events.onAny(fake.emit);
  const stopEvent = api().subscribe(event => { if (event.type === 'ui.focus_node') openingForEvent(event); });
  const shown: unknown[] = [];
  const stopShow = onShowSurface(() => shown.push(context.get('main', 'node.current')));
  try {
    const a = openSurface('a');
    const b = openSurface('b');
    events.emit({ type: 'ui.focus_node', nodeId: 'a' });
    events.emit({ type: 'ui.focus_node', nodeId: 'b' });
    answers[0]!({}); answers[1]!({});
    await Promise.all([a, b]);
    expect(context.get('main', 'node.current')).toBe('b');
    expect(shown).toEqual(['b']);
  } finally { stopShow(); stopEvent(); forward(); stopContext(); }
});
