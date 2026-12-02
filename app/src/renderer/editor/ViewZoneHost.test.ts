// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, type Rendered } from '../testing/render';
import type { ZoneSpec } from './types';
import { isTextEntry, ViewZoneHost, type ZoneAccessor, type ZoneDefinition, type ZoneTarget } from './ViewZoneHost';

interface FakeTarget extends ZoneTarget {
  readonly zones: Map<string, ZoneDefinition>;
  readonly calls: string[];
}

function fakeTarget(): FakeTarget {
  const zones = new Map<string, ZoneDefinition>();
  const calls: string[] = [];
  let next = 1;
  const accessor: ZoneAccessor = {
    addZone: (zone) => {
      const id = `z${String(next++)}`;
      zones.set(id, zone);
      calls.push(`add:${id}`);
      return id;
    },
    removeZone: (id) => {
      zones.delete(id);
      calls.push(`remove:${id}`);
    },
    layoutZone: (id) => void calls.push(`layout:${id}`),
  };
  return { zones, calls, changeViewZones: (callback) => callback(accessor) };
}

const spec = (extra: Partial<ZoneSpec> & { id: string }): ZoneSpec => ({ afterLine: 3, children: createElement('span', null, extra.id), ...extra });

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.unstubAllGlobals();
});

const mount = async (zones: readonly ZoneSpec[], targets: { modified: ZoneTarget; original?: ZoneTarget; generation?: number } | undefined) => {
  rendered = await render(createElement(ViewZoneHost, { zones, targets }));
};
const rerender = async (zones: readonly ZoneSpec[], targets: { modified: ZoneTarget; original?: ZoneTarget; generation?: number } | undefined) => {
  await rendered!.rerender(createElement(ViewZoneHost, { zones, targets }));
};
const only = (target: FakeTarget): ZoneDefinition => [...target.zones.values()][0] as ZoneDefinition;

describe('ViewZoneHost', () => {
  it('adds a zone for each spec below its line, with the height hint, and draws the children inside the zone node', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a', afterLine: 7, heightHint: 55 })], { modified: target });
    const zone = only(target);
    expect(zone.afterLineNumber, 'the line').toBe(7);
    expect(zone.heightInPx, 'the hint').toBe(55);
    expect(zone.domNode.textContent, 'the children are in the zone node').toBe('a');
  });

  it('uses a default height when the spec gives none', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' })], { modified: target });
    expect(only(target).heightInPx, 'a default').toBe(24);
  });

  it('puts a zone above the first line when the spec says line zero', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a', afterLine: 0 })], { modified: target });
    expect(only(target).afterLineNumber, 'above line one').toBe(0);
  });

  it('never asks Monaco to suppress the mouse down, so a text area in a zone takes the focus', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' })], { modified: target });
    expect(Object.keys(only(target)).sort(), 'no suppressMouseDown on the zone').toEqual(['afterLineNumber', 'domNode', 'heightInPx']);
  });

  it('removes the zone of a spec that leaves the list and keeps the others', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' }), spec({ id: 'b' })], { modified: target });
    await rerender([spec({ id: 'b' })], { modified: target });
    expect([...target.zones.values()].map((zone) => zone.domNode.textContent), 'only b is left').toEqual(['b']);
    await rerender([], { modified: target });
    expect(target.zones.size, 'none is left').toBe(0);
  });

  it('keeps the node of a zone that moves to another line and lays it out again', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a', afterLine: 3 })], { modified: target });
    const node = only(target).domNode;
    await rerender([spec({ id: 'a', afterLine: 9 })], { modified: target });
    expect(only(target).afterLineNumber, 'the new line').toBe(9);
    expect(only(target).domNode, 'the same node, so the focus and the text stay').toBe(node);
    expect(target.calls.filter((call) => call.startsWith('layout:')), 'laid out once').toEqual(['layout:z1']);
    expect(target.calls.filter((call) => call.startsWith('add:')), 'not added again').toEqual(['add:z1']);
  });

  it('draws a zone of the original side in the original editor and every other zone in the modified editor', async () => {
    const original = fakeTarget();
    const modified = fakeTarget();
    await mount([spec({ id: 'o', side: 'original' }), spec({ id: 'm', side: 'modified' }), spec({ id: 'd' })], { original, modified });
    expect([...original.zones.values()].map((zone) => zone.domNode.textContent), 'original').toEqual(['o']);
    expect([...modified.zones.values()].map((zone) => zone.domNode.textContent), 'modified').toEqual(['m', 'd']);
  });

  it('draws an original-side zone in the modified editor when the view has no original editor', async () => {
    const modified = fakeTarget();
    await mount([spec({ id: 'o', side: 'original' })], { modified });
    expect(modified.zones.size, 'the single editor takes it').toBe(1);
  });

  it('draws the children before an editor exists and adds the zones when it does', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' })], undefined);
    expect(target.zones.size, 'no editor, no zone').toBe(0);
    await rerender([spec({ id: 'a' })], { modified: target });
    expect(target.zones.size, 'the zone is added').toBe(1);
  });

  it('adds the zones again when the targets go away and come back, since the editor dropped its zones with its model', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' })], { modified: target });
    await rerender([spec({ id: 'a' })], undefined);
    expect(target.zones.size, 'removed while there are no targets').toBe(0);
    await rerender([spec({ id: 'a' })], { modified: target });
    expect(target.zones.size, 'added again').toBe(1);
    expect(target.calls.filter((call) => call.startsWith('add:')), 'two adds in all').toHaveLength(2);
  });

  it('adds the zones again when the generation of the targets changes, since Monaco dropped them with a model', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' })], { modified: target, generation: 1 });
    target.zones.clear();
    await rerender([spec({ id: 'a' })], { modified: target, generation: 1 });
    expect(target.zones.size, 'the same generation adds nothing').toBe(0);
    await rerender([spec({ id: 'a' })], { modified: target, generation: 2 });
    expect(target.zones.size, 'a new generation adds the zone again').toBe(1);
  });

  it('takes the zones out of the editor on unmount', async () => {
    const target = fakeTarget();
    await mount([spec({ id: 'a' }), spec({ id: 'b' })], { modified: target });
    await rendered!.unmount();
    rendered = undefined;
    expect(target.zones.size, 'every zone is removed').toBe(0);
  });

  it('follows the height of its content: a new height is laid out and an unchanged one is not', async () => {
    let notify: () => void = () => undefined;
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) {
        notify = callback;
      }
      observe() {}
      disconnect = disconnect;
    });
    const target = fakeTarget();
    await mount([spec({ id: 'a', heightHint: 40 })], { modified: target });
    const content = only(target).domNode.querySelector('.agide-zone-content') as HTMLElement;
    Object.defineProperty(content, 'offsetHeight', { configurable: true, value: 120 });
    notify();
    expect(only(target).heightInPx, 'the measured height').toBe(120);
    expect(target.calls.filter((call) => call.startsWith('layout:')), 'laid out').toEqual(['layout:z1']);
    notify();
    expect(target.calls.filter((call) => call.startsWith('layout:')), 'the same height is not laid out again').toEqual(['layout:z1']);
    await rendered!.unmount();
    rendered = undefined;
    expect(disconnect, 'the observer is disconnected').toHaveBeenCalled();
  });

  it('stops keys typed in a text field of a zone before they reach the editor, and lets other keys through', async () => {
    const target = fakeTarget();
    const editorDom = document.createElement('div');
    const atEditor = vi.fn();
    editorDom.addEventListener('keydown', atEditor);
    document.body.append(editorDom);
    const reachesReact = vi.fn();
    await mount([spec({ id: 'a', children: createElement('div', null, createElement('textarea', { onKeyDown: reachesReact }), createElement('button', { type: 'button' }, 'Reply'), createElement('input')) })], { modified: target });
    const zoneNode = only(target).domNode;
    editorDom.append(zoneNode);
    const key = (element: Element, init: KeyboardEventInit = { key: 'j' }) => act(async () => void element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));
    await key(zoneNode.querySelector('textarea')!);
    await key(zoneNode.querySelector('textarea')!, { key: 'Backspace' });
    await key(zoneNode.querySelector('input')!);
    expect(atEditor, 'keys from a text area and an input stay in the zone').not.toHaveBeenCalled();
    expect(reachesReact, 'the handler of the component itself still runs').toHaveBeenCalledTimes(2);
    await key(zoneNode.querySelector('button')!);
    expect(atEditor, 'a key from a button is not text entry').toHaveBeenCalledTimes(1);
    editorDom.remove();
  });

  it('keeps a key typed in a text field from the React handlers around the editor, and lets the key of a button through', async () => {
    const target = fakeTarget();
    const above = vi.fn();
    const field = vi.fn();
    const zones = [spec({ id: 'a', children: createElement('div', null, createElement('textarea', { onKeyDown: field }), createElement('button', { type: 'button' }, 'Reply')) })];
    rendered = await render(createElement('div', { onKeyDown: above }, createElement(ViewZoneHost, { zones, targets: { modified: target } })));
    const zoneNode = only(target).domNode;
    const key = (element: Element, init: KeyboardEventInit = { key: 'j' }) => act(async () => void element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));
    await key(zoneNode.querySelector('textarea')!);
    expect(field, 'the handler of the field itself runs').toHaveBeenCalledTimes(1);
    expect(above, 'a React handler above the editor does not see the key of a text area').not.toHaveBeenCalled();
    await key(zoneNode.querySelector('button')!);
    expect(above, 'a React handler above the editor sees the key of a button').toHaveBeenCalledTimes(1);
  });
});

describe('isTextEntry', () => {
  it('is true for the elements a user types into', () => {
    expect(isTextEntry(document.createElement('input')), 'input').toBe(true);
    expect(isTextEntry(document.createElement('textarea')), 'textarea').toBe(true);
    expect(isTextEntry(document.createElement('select')), 'select').toBe(true);
    const editable = document.createElement('div');
    Object.defineProperty(editable, 'isContentEditable', { value: true });
    expect(isTextEntry(editable), 'an editable region').toBe(true);
  });

  it('is false for buttons, plain elements, other targets and nothing', () => {
    expect(isTextEntry(document.createElement('button')), 'button').toBe(false);
    expect(isTextEntry(document.createElement('div')), 'div').toBe(false);
    expect(isTextEntry(document), 'a document').toBe(false);
    expect(isTextEntry(null), 'no target').toBe(false);
  });
});
