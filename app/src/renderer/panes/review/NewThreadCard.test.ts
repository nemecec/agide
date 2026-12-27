// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { NewThreadCard } from './NewThreadCard';
import { threadRecord } from './reviewFixtures';

let rendered: Rendered | undefined;
const onCreate = vi.fn(async (_body: string) => ({ ok: true as const, thread: threadRecord() }) as { ok: true; thread: ReturnType<typeof threadRecord> } | { ok: false; message: string });
const onAction = vi.fn(async () => ({ ok: true as const, thread: undefined }));
const onStored = vi.fn();
const onClose = vi.fn();
const onLeave = vi.fn();

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  for (const mock of [onCreate, onAction, onStored, onClose, onLeave]) mock.mockClear();
});

const mount = async () => {
  rendered = await render(createElement(NewThreadCard, { label: 'Comment on lines 40 to 43', place: 'lines 40 to 43 of src/form.ts', onCreate, onAction, onStored, onClose, onLeave }));
};
const box = () => document.querySelector<HTMLTextAreaElement>('[data-testid="review-thread-text"]')!;
const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

describe('NewThreadCard', () => {
  it('names the place in the label of its text area', async () => {
    await mount();
    expect(rendered!.container.textContent, 'the label').toContain('Comment on lines 40 to 43');
    expect(onCreate, 'nothing is stored before there is text').not.toHaveBeenCalled();
  });

  it('creates the thread when the text has stayed for a second, tells the pane, and edits the first message after that', async () => {
    await mount();
    await setValue(box(), 'First');
    await tick(1_100);
    expect(onCreate.mock.calls, 'the thread is created with the text').toEqual([['First']]);
    expect(onStored.mock.calls, 'the pane learns the id').toEqual([['th_000000000001']]);
    await setValue(box(), 'First, longer');
    await tick(1_100);
    expect(onAction.mock.calls, 'a later change edits the message the thread was created with').toEqual([[{ action: 'edit', threadId: 'th_000000000001', messageId: 'tm_000000000001', body: 'First, longer' }]]);
    expect(onCreate, 'one thread only').toHaveBeenCalledTimes(1);
  });

  it('creates the thread at once on Cmd+Enter and closes', async () => {
    await mount();
    await setValue(box(), 'Now');
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await tick(0);
    expect(onCreate.mock.calls, 'created without waiting').toEqual([['Now']]);
    expect(onClose, 'closed after the store').toHaveBeenCalledTimes(1);
  });

  it('closes without a thread when cancelled before any text was stored', async () => {
    await mount();
    await setValue(box(), 'Never stored');
    await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
    await tick(2_000);
    expect([onCreate.mock.calls.length, onClose.mock.calls.length], 'no thread, closed').toEqual([0, 1]);
  });

  it('creates the thread from the text typed in the last second on Escape and closes', async () => {
    await mount();
    await setValue(box(), 'Typed just before Escape');
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await tick(0);
    expect(onCreate.mock.calls, 'Escape stored the text as a draft thread').toEqual([['Typed just before Escape']]);
    expect(onClose, 'and the card closed').toHaveBeenCalledTimes(1);
  });

  it('closes on Escape without a thread when there is no text', async () => {
    await mount();
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await tick(0);
    expect([onCreate.mock.calls.length, onClose.mock.calls.length], 'no thread, closed').toEqual([0, 1]);
  });

  it('shows why a thread could not be created, stays open, and does not close on a failed save', async () => {
    onCreate.mockResolvedValueOnce({ ok: false, message: 'A comment on the old side needs a line of a hunk' });
    await mount();
    await setValue(box(), 'Text');
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })));
    await tick(0);
    expect(rendered!.container.textContent, 'the refusal shows').toContain('A comment on the old side needs a line of a hunk');
    expect([onStored.mock.calls.length, onClose.mock.calls.length], 'nothing stored, still open').toEqual([0, 0]);
  });

  it('stays open with the text when Escape cannot store the draft, and closes when a later save stores it', async () => {
    onCreate.mockResolvedValueOnce({ ok: false, message: 'The store is unavailable' });
    await mount();
    await setValue(box(), 'Keep my comment');
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(onLeave, 'the focus goes back to the diff in any case').toHaveBeenCalled();
    expect(onClose, 'a refusal leaves the draft editable').not.toHaveBeenCalled();
    expect(box().value).toBe('Keep my comment');
    expect(rendered!.container.textContent).toContain('The store is unavailable');
    await click(document.querySelector('[data-testid="review-thread-save"]')!);
    expect(onCreate.mock.calls).toEqual([['Keep my comment'], ['Keep my comment']]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the focus where the user has put it when a slow save closes the card', async () => {
    let answer!: (result: Awaited<ReturnType<typeof onCreate>>) => void;
    onCreate.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await mount();
    const elsewhere = document.createElement('input');
    document.body.append(elsewhere);
    try {
      await setValue(box(), 'Slow to store');
      await click(document.querySelector('[data-testid="review-thread-save"]')!);
      elsewhere.focus();
      await act(async () => answer({ ok: true, thread: threadRecord() }));
      expect([onClose.mock.calls.length, onLeave.mock.calls.length], 'the card closes and moves no focus').toEqual([1, 0]);
    } finally {
      elsewhere.remove();
    }
  });

  it('edits the created message after a slow creation finishes', async () => {
    let answer!: (result: Awaited<ReturnType<typeof onCreate>>) => void;
    onCreate.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await mount();
    await setValue(box(), 'First');
    await tick(1_100);
    await setValue(box(), 'First with details');
    await tick(1_100);
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onAction).not.toHaveBeenCalled();
    await act(async () => answer({ ok: true, thread: threadRecord() }));
    expect(onAction).toHaveBeenCalledWith({ action: 'edit', threadId: 'th_000000000001', messageId: 'tm_000000000001', body: 'First with details' });
  });

  it('finishes storing after unmount without changing the owner of a later composer', async () => {
    let answer!: (result: Awaited<ReturnType<typeof onCreate>>) => void;
    onCreate.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await mount();
    await setValue(box(), 'Saved before leaving');
    await click(document.querySelector('[data-testid="review-thread-save"]')!);
    await rendered!.unmount();
    rendered = undefined;
    await act(async () => answer({ ok: true, thread: threadRecord() }));
    expect(onStored).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the failure of an edit', async () => {
    onAction.mockResolvedValueOnce({ ok: false, message: 'The message was sent' } as never);
    await mount();
    await setValue(box(), 'First');
    await tick(1_100);
    await setValue(box(), 'Second');
    await tick(1_100);
    expect(rendered!.container.textContent, 'the refusal shows').toContain('The message was sent');
  });
});
