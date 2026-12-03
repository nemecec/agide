// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { STORE_DELAY_MS, ThreadComposer } from './ThreadComposer';

let rendered: Rendered | undefined;
const onChange = vi.fn();
const onSave = vi.fn();
const onCancel = vi.fn();
const onLeave = vi.fn();

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  onChange.mockReset();
  onSave.mockReset();
  onCancel.mockReset();
  onLeave.mockReset();
});

const mount = async (initialText = '') => {
  rendered = await render(createElement(ThreadComposer, { label: 'Your message', initialText, onChange, onSave, onCancel, onLeave }));
};
const box = () => document.querySelector<HTMLTextAreaElement>('[data-testid="review-thread-text"]')!;
const save = () => document.querySelector<HTMLButtonElement>('[data-testid="review-thread-save"]')!;
const key = (init: KeyboardEventInit) => act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })));
const tick = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

describe('ThreadComposer', () => {
  it('stores the text a second after the last keystroke, and the last text only', async () => {
    await mount();
    await setValue(box(), 'Why');
    await tick(600);
    await setValue(box(), 'Why this value?');
    await tick(STORE_DELAY_MS - 100);
    expect(onChange, 'the second keystroke restarted the count').not.toHaveBeenCalled();
    await tick(200);
    expect(onChange.mock.calls, 'one store with the whole text').toEqual([['Why this value?']]);
    await tick(5_000);
    expect(onChange, 'the same text is not stored again').toHaveBeenCalledTimes(1);
  });

  it('stores nothing for blanks and nothing for the text it started with', async () => {
    await mount('Started with this');
    await setValue(box(), '   ');
    await tick(2_000);
    await setValue(box(), 'Started with this');
    await tick(2_000);
    expect(onChange, 'blanks and an unchanged text are not stored').not.toHaveBeenCalled();
  });

  it('saves at once with Cmd+Enter and with the button, and the button waits for text', async () => {
    await mount();
    expect(save().disabled, 'no text, no save').toBe(true);
    await setValue(box(), 'Ready');
    await key({ key: 'Enter', metaKey: true });
    expect(onSave.mock.calls, 'Cmd+Enter saves the text now').toEqual([['Ready']]);
    await tick(2_000);
    expect(onChange, 'the timer was stopped by the save').not.toHaveBeenCalled();
    await click(save());
    expect(onSave.mock.calls, 'the button saves it again').toEqual([['Ready'], ['Ready']]);
  });

  it('does not save on a plain Enter, which is a new line, or on Ctrl+Enter', async () => {
    await mount();
    await setValue(box(), 'Text');
    await key({ key: 'Enter' });
    await key({ key: 'Enter', ctrlKey: true });
    expect(onSave, 'only Cmd+Enter saves').not.toHaveBeenCalled();
  });

  it('stores the pending text on Escape, before it hands the focus back, and keeps showing what it stored', async () => {
    await mount();
    await setValue(box(), 'Typed just before Escape');
    await tick(STORE_DELAY_MS / 2);
    await key({ key: 'Escape' });
    expect(onChange.mock.calls, 'the text typed within the delay is stored by Escape').toEqual([['Typed just before Escape']]);
    expect(onLeave, 'Escape leaves for the diff').toHaveBeenCalledTimes(1);
    expect(onCancel, 'Escape is not a discard').not.toHaveBeenCalled();
    expect(box().value, 'the text area still shows the stored text').toBe('Typed just before Escape');
    await tick(5_000);
    await rendered!.unmount();
    rendered = undefined;
    expect(onChange, 'neither the timer nor the unmount stores it a second time').toHaveBeenCalledTimes(1);
  });

  it('stores nothing on Escape for blanks or for the text that is stored already, and still leaves', async () => {
    await mount('Stored text');
    await key({ key: 'Escape' });
    await setValue(box(), '   ');
    await key({ key: 'Escape' });
    expect(onChange, 'nothing new to store').not.toHaveBeenCalled();
    expect(onLeave, 'both Escapes leave').toHaveBeenCalledTimes(2);
  });

  it('shows the stored text again when Escape leaves a composer whose text was cleared, since a blank text is not stored', async () => {
    await mount('Stored text');
    await setValue(box(), '   ');
    await key({ key: 'Escape' });
    expect(box().value, 'the text area shows what is stored, as the send-back will send it').toBe('Stored text');
    expect(onChange, 'a blank text is not stored').not.toHaveBeenCalled();
  });

  it('drops the text typed since the last store on Cancel and shows the stored text again', async () => {
    await mount('Stored text');
    await setValue(box(), 'Typed and then dropped');
    await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
    expect(onCancel, 'the button cancels').toHaveBeenCalledTimes(1);
    expect(onLeave, 'Cancel is not Escape').not.toHaveBeenCalled();
    expect(box().value, 'the text area shows the stored text').toBe('Stored text');
    await tick(2_000);
    await rendered!.unmount();
    rendered = undefined;
    expect(onChange, 'the dropped text is stored neither by the timer nor on the way out').not.toHaveBeenCalled();
  });

  it('stores nothing on a later Escape for text that Cancel dropped', async () => {
    await mount('Stored text');
    await setValue(box(), 'Typed and then dropped');
    await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
    await key({ key: 'Escape' });
    expect(onChange, 'the dropped text is not stored by a later Escape').not.toHaveBeenCalled();
    expect(onLeave, 'Escape still leaves').toHaveBeenCalledTimes(1);
  });

  it('shows the last stored text after Cancel, not the text it started with', async () => {
    await mount('First');
    await setValue(box(), 'Second');
    await tick(STORE_DELAY_MS + 100);
    await setValue(box(), 'Third');
    await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
    expect(onChange.mock.calls, 'the second text was stored').toEqual([['Second']]);
    expect(box().value, 'Cancel goes back to the second text').toBe('Second');
  });

  it('stores text typed in the last second when it goes away without being cancelled', async () => {
    await mount();
    await setValue(box(), 'Typed just now');
    await rendered!.unmount();
    rendered = undefined;
    expect(onChange.mock.calls, 'the text is stored on the way out').toEqual([['Typed just now']]);
  });

  it('shows the failure of the last store under the text', async () => {
    rendered = await render(createElement(ThreadComposer, { label: 'Your message', initialText: '', error: 'The thread was refused', onChange, onSave, onCancel, onLeave }));
    expect(rendered.container.textContent, 'the error text').toContain('The thread was refused');
  });

  it('takes the focus when it asks for it, also when its node joins the page later, as the node of a view zone does', async () => {
    const node = document.createElement('div');
    const root = createRoot(node);
    await act(async () => root.render(createElement(ThreadComposer, { label: 'Your message', initialText: '', autoFocus: true, onChange, onSave, onCancel, onLeave })));
    const area = node.querySelector('textarea')!;
    expect(document.activeElement, 'a node outside the page cannot take the focus').not.toBe(area);
    document.body.append(node);
    await tick(100);
    expect(document.activeElement, 'the focus arrives once the node is in the page').toBe(area);
    await act(async () => root.unmount());
    node.remove();
  });

  it('leaves the focus alone when it is not asked to take it', async () => {
    await mount();
    expect(document.activeElement, 'nothing took the focus').toBe(document.body);
  });
});
