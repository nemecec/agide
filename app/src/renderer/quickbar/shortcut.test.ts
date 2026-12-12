// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { installFakeApi } from '../testing/fakeApi';
import { render, type Rendered } from '../testing/render';
import { Dialog } from '../ui/Dialog';
import { Popover } from '../ui/Popover';
import { isQuickbarChord, modalDialogShowing, shouldOpen } from './shortcut';

const key = (init: Partial<Parameters<typeof isQuickbarChord>[0]> = {}): Parameters<typeof isQuickbarChord>[0] => ({ type: 'keydown', key: 't', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, ...init });

describe('isQuickbarChord', () => {
  it('is true for Cmd+T in either letter case', () => {
    expect(isQuickbarChord(key()), 't').toBe(true);
    expect(isQuickbarChord(key({ key: 'T' })), 'T').toBe(true);
  });

  it.each([
    ['without Cmd', { metaKey: false }],
    ['with Control', { ctrlKey: true }],
    ['with Alt', { altKey: true }],
    ['with Shift', { shiftKey: true }],
    ['with another letter', { key: 'y' }],
    ['as a key release', { type: 'keyup' }],
  ])('is false %s', (_name, init) => {
    expect(isQuickbarChord(key(init)), JSON.stringify(init)).toBe(false);
  });
});

describe('shouldOpen', () => {
  const free = { open: false, modalDialog: false };

  it('opens when the bar and every dialog are closed and the key is not a repeat', () => {
    expect(shouldOpen({}, free), 'an event without a key').toBe(true);
    expect(shouldOpen({ repeat: false }, free), 'a first press').toBe(true);
  });

  it('does not open while the bar shows, over a modal dialog or for a key repeat', () => {
    expect(shouldOpen({}, { ...free, open: true }), 'the bar shows').toBe(false);
    expect(shouldOpen({}, { ...free, modalDialog: true }), 'a modal dialog shows').toBe(false);
    expect(shouldOpen({ repeat: true }, free), 'a held key').toBe(false);
  });
});

describe('modalDialogShowing', () => {
  const root = document.createElement('div');
  afterEach(() => root.replaceChildren());

  const add = (attributes: Record<string, string>): void => {
    const element = document.createElement('div');
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    root.append(element);
  };

  it('finds a dialog marked aria-modal, and no popover', () => {
    expect(modalDialogShowing(root), 'nothing shows').toBe(false);
    add({ role: 'dialog' });
    expect(modalDialogShowing(root), 'a popover has the role and nothing else').toBe(false);
    root.replaceChildren();
    add({ role: 'dialog', 'aria-modal': 'true' });
    expect(modalDialogShowing(root), 'aria-modal').toBe(true);
    root.replaceChildren();
    add({ role: 'dialog', 'aria-modal': 'false', class: 'ui-popover' });
    expect(modalDialogShowing(root), 'aria-modal false').toBe(false);
    root.replaceChildren();
    add({ 'aria-modal': 'true' });
    expect(modalDialogShowing(root), 'aria-modal on an element that is no dialog').toBe(false);
  });
});

describe('modalDialogShowing over the components of the app', () => {
  let rendered: Rendered | undefined;
  afterEach(async () => {
    await rendered?.unmount();
    rendered = undefined;
  });

  it('counts a Dialog of the app, and does not count a Popover that is open', async () => {
    installFakeApi({ browser_views_suspend: { stills: [] }, browser_views_resume: {} });
    const popover = createElement(Popover, { trigger: createElement('button', null, 'More'), open: true, title: 'More', children: 'Details' });
    rendered = await render(popover);
    expect(document.querySelector('.ui-popover[role="dialog"]'), 'the popover is open with the dialog role').not.toBeNull();
    expect(modalDialogShowing(), 'an open Popover does not block the bar').toBe(false);
    await rendered.unmount();
    rendered = await render(createElement(Dialog, { open: true, onOpenChange: () => undefined, title: 'Confirm', children: 'Sure?' }));
    expect(document.querySelector('.ui-dialog[role="dialog"]'), 'the Dialog is open').not.toBeNull();
    expect(modalDialogShowing(), 'a Dialog blocks the bar').toBe(true);
  });
});
