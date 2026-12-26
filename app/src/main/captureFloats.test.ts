// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { maskScript } from './windowCapture';

/** The part of the jsdom window these tests use; the node compile has no DOM types. */
const dom = globalThis as unknown as {
  document: { head: { innerHTML: string }; body: { innerHTML: string }; documentElement: { removeAttribute(name: string): void }; querySelector(selector: string): object | null };
  getComputedStyle(element: object): { opacity: string };
};
const css = readFileSync(join(import.meta.dirname, '../renderer/layout/layout.css'), 'utf8');
const opacityOf = (id: string): string => dom.getComputedStyle(dom.document.querySelector(`#${id}`)!).opacity;
const evaluate = (script: string): unknown => (0, eval)(script);

describe('what floats above the panes in a window capture', () => {
  beforeEach(() => {
    dom.document.documentElement.removeAttribute('data-capture-scoped-mask');
    dom.document.head.innerHTML = `<style>${css}</style>`;
    dom.document.body.innerHTML = '<div id="pane"></div><div id="overlays" data-capture-float=""><div role="dialog">Billing</div></div>';
  });

  it('is not drawn for an agent, whose folder says nothing about a dialog or a menu', async () => {
    await evaluate(maskScript([], true));
    expect(opacityOf('overlays'), 'the overlays are transparent').toBe('0');
    expect(opacityOf('pane'), 'a pane that the mask does not name stays').not.toBe('0');
  });

  it('is drawn for the user', async () => {
    await evaluate(maskScript(['main']));
    expect(opacityOf('overlays'), 'the overlays are visible').not.toBe('0');
  });
});
