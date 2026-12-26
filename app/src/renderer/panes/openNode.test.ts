// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest';
import { installFakeApi, type FakeApi } from '../testing/fakeApi';
import { keyboardAtClick, keyboardAtOpening, openNode, takeKeyboard, watchKeyboard } from './openNode';

let fake: FakeApi;
let stop: () => void;
/** Lets the app answer the requests to open a node, the oldest first. */
let answers: (() => void)[];

beforeEach(() => {
  answers = [];
  fake = installFakeApi({ ui_focus_node: () => new Promise<void>((resolve) => answers.push(resolve)) });
  stop = watchKeyboard();
});
afterEach(async () => {
  for (const answer of answers) answer();
  await new Promise((resolve) => setTimeout(resolve));
  stop();
  document.body.replaceChildren();
});

function add(tag: string, parent: HTMLElement = document.body): HTMLElement {
  const element = document.createElement(tag);
  parent.append(element);
  return element;
}
function overlay(): HTMLElement {
  const element = add('div');
  element.setAttribute('aria-modal', 'true');
  return element;
}
const focusEvent = (nodeId: string): void => fake.emit({ type: 'ui.focus_node', nodeId });
/** Opens the pane of a node with a text area of its own; the returned function brings its snapshot. */
function open(nodeId?: string): { readonly area: HTMLElement; readonly ready: () => void } {
  const before = keyboardAtOpening(nodeId);
  const area = add('textarea');
  return { area, ready: () => takeKeyboard(before, () => area.focus()) };
}
const row = (): HTMLElement => {
  const element = add('button');
  element.focus();
  return element;
};

it('moves the keyboard from the terminal of one session to the session that opens beside it', () => {
  const first = open();
  first.ready();
  focusEvent('b');
  const second = open('b');
  second.ready();
  expect(document.activeElement, 'the session that opened last has the keyboard').toBe(second.area);
});

it('gives the keyboard to the last of two sessions that open before the first one is ready', () => {
  row();
  const first = open();
  const second = open();
  first.ready();
  second.ready();
  expect(document.activeElement, 'the session that opened last has the keyboard').toBe(second.area);
});

it('leaves the keyboard in a terminal that the user went back to while another session loads', () => {
  row();
  const first = open();
  const second = open();
  first.ready();
  row();
  first.area.focus();
  second.ready();
  expect(document.activeElement, 'the user chose the first session').toBe(first.area);
});

it.each(['before', 'after'] as const)('opens a session from an overlay that gives the keyboard back %s the pane shows', (order) => {
  const terminal = add('textarea');
  terminal.focus();
  const bar = overlay();
  add('input', bar).focus();
  focusEvent('b');
  bar.remove();
  if (order === 'before') terminal.focus();
  const opened = open('b');
  terminal.focus();
  opened.ready();
  expect(document.activeElement, 'the session has the keyboard').toBe(opened.area);
});

it('leaves the keyboard in a dialog that opened while the session loads', () => {
  row();
  const opened = open();
  const field = add('input', overlay());
  field.focus();
  opened.ready();
  expect(document.activeElement, 'the field of the dialog has the keyboard').toBe(field);
});

it('leaves the keyboard in a field that got it before the app answered the request', () => {
  row();
  void openNode('b');
  void openNode('b');
  const field = add('input');
  field.focus();
  focusEvent('b');
  answers[0]!();
  focusEvent('b');
  open('b').ready();
  expect(document.activeElement, 'the field has the keyboard').toBe(field);
});

it('leaves the keyboard in a field that got it while a command found the node of the click', () => {
  row();
  const keyboard = keyboardAtClick();
  const field = add('input');
  field.focus();
  void openNode('b', keyboard);
  focusEvent('b');
  open('b').ready();
  expect(document.activeElement, 'the field has the keyboard').toBe(field);
});

it('forgets a request that is answered', async () => {
  row();
  const request = openNode('b');
  focusEvent('b');
  answers[0]!();
  await request;
  const field = add('input');
  field.focus();
  focusEvent('b');
  const opened = open('b');
  opened.ready();
  expect(document.activeElement, 'the session that opens from the field has the keyboard').toBe(opened.area);
});

it('moves the keyboard from the terminal of a session to a second pane that shows the same session', () => {
  row();
  focusEvent('b');
  const first = open('b');
  first.ready();
  row();
  first.area.focus();
  fake.emit({ type: 'context.changed', windowId: 'main', key: 'node.secondary' });
  const beside = open('b');
  beside.ready();
  expect(document.activeElement, 'the pane beside has the keyboard').toBe(beside.area);
});

it('takes the keyboard for a pane whose node was not the one asked for', () => {
  row();
  focusEvent('b');
  const field = add('input');
  field.focus();
  const beside = open('c');
  beside.ready();
  expect(document.activeElement, 'the pane beside has the keyboard').toBe(beside.area);
});

it.each(['input', 'textarea', 'button', 'none', 'removed'])('preserves the keyboard of %s for assistant openings', tag => {
  const previous = tag === 'none' ? null : add(tag === 'removed' ? 'input' : tag);
  previous?.focus();
  fake.emit({ type: 'ui.focus_node', nodeId: 'b', keepKeyboard: true });
  const pane = open('b');
  if (tag === 'removed') previous?.remove();
  pane.ready();
  expect(document.activeElement, 'assistant opening takes no keyboard').toBe(previous?.isConnected ? previous : document.body);
  focusEvent('b');
  const userPane = open('b');
  userPane.ready();
  expect(document.activeElement, 'user opening of the same node takes keyboard').toBe(userPane.area);
  pane.ready();
  expect(document.activeElement, 'late assistant readiness takes no keyboard').toBe(userPane.area);
});
