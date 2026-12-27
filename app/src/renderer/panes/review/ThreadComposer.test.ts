// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { render, renderHook, type Rendered } from '../../testing/render';
import { STORE_DELAY_MS, ThreadComposer } from './ThreadComposer';
import { dismissUnstored, useUnstoredComments, type UnstoredComment } from './unstoredComments';

let rendered: Rendered | undefined;
/** The answers of the next stores in order; a store without an entry succeeds. */
const answers: (string | undefined | Promise<string | undefined>)[] = [];
const onStore = vi.fn(async (_text: string) => answers.shift());
const onCancel = vi.fn();
const onLeave = vi.fn();
const onDone = vi.fn();

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  answers.length = 0;
  for (const mock of [onStore, onCancel, onLeave, onDone]) mock.mockClear();
});

const mount = async (initialText = '') => {
  rendered = await render(createElement(ThreadComposer, { label: 'Your message', place: 'src/form.ts:11', initialText, onStore, onCancel, onLeave, onDone }));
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
    expect(onStore, 'the second keystroke restarted the count').not.toHaveBeenCalled();
    await tick(200);
    expect(onStore.mock.calls, 'one store with the whole text').toEqual([['Why this value?']]);
    await tick(5_000);
    expect(onStore, 'the same text is not stored again').toHaveBeenCalledTimes(1);
  });

  it('stores nothing for blanks and nothing for the text it started with', async () => {
    await mount('Started with this');
    await setValue(box(), '   ');
    await tick(2_000);
    await setValue(box(), 'Started with this');
    await tick(2_000);
    expect(onStore, 'blanks and an unchanged text are not stored').not.toHaveBeenCalled();
  });

  it('saves at once with Cmd+Enter and with the button, and the button waits for text', async () => {
    await mount();
    expect(save().disabled, 'no text, no save').toBe(true);
    await setValue(box(), 'Ready');
    await key({ key: 'Enter', metaKey: true });
    expect(onStore.mock.calls, 'Cmd+Enter saves the text now').toEqual([['Ready']]);
    await tick(2_000);
    expect(onStore, 'the timer was stopped by the save').toHaveBeenCalledTimes(1);
    await click(save());
    expect(onStore.mock.calls, 'the button saves it again').toEqual([['Ready'], ['Ready']]);
  });

  it('does not save on a plain Enter, which is a new line, or on Ctrl+Enter', async () => {
    await mount();
    await setValue(box(), 'Text');
    await key({ key: 'Enter' });
    await key({ key: 'Enter', ctrlKey: true });
    expect(onStore, 'only Cmd+Enter saves').not.toHaveBeenCalled();
  });

  it('stores the pending text on Escape, before it hands the focus back, and keeps showing what it stored', async () => {
    await mount();
    await setValue(box(), 'Typed just before Escape');
    await tick(STORE_DELAY_MS / 2);
    await key({ key: 'Escape' });
    expect(onStore.mock.calls, 'the text typed within the delay is stored by Escape').toEqual([['Typed just before Escape']]);
    expect(onLeave, 'Escape leaves for the diff').toHaveBeenCalledTimes(1);
    expect(onCancel, 'Escape is not a discard').not.toHaveBeenCalled();
    expect(box().value, 'the text area still shows the stored text').toBe('Typed just before Escape');
    await tick(5_000);
    await rendered!.unmount();
    rendered = undefined;
    expect(onStore, 'neither the timer nor the unmount stores it a second time').toHaveBeenCalledTimes(1);
  });

  it('stores nothing on Escape for blanks or for the text that is stored already, and still leaves', async () => {
    await mount('Stored text');
    await key({ key: 'Escape' });
    await setValue(box(), '   ');
    await key({ key: 'Escape' });
    expect(onStore, 'nothing new to store').not.toHaveBeenCalled();
    expect(onLeave, 'both Escapes leave').toHaveBeenCalledTimes(2);
  });

  it('shows the stored text again when Escape leaves a composer whose text was cleared, since a blank text is not stored', async () => {
    await mount('Stored text');
    await setValue(box(), '   ');
    await key({ key: 'Escape' });
    expect(box().value, 'the text area shows what is stored, as the send-back will send it').toBe('Stored text');
    expect(onStore, 'a blank text is not stored').not.toHaveBeenCalled();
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
    expect(onStore, 'the dropped text is stored neither by the timer nor on the way out').not.toHaveBeenCalled();
  });

  it('stores nothing on a later Escape for text that Cancel dropped', async () => {
    await mount('Stored text');
    await setValue(box(), 'Typed and then dropped');
    await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
    await key({ key: 'Escape' });
    expect(onStore, 'the dropped text is not stored by a later Escape').not.toHaveBeenCalled();
    expect(onLeave, 'Escape still leaves').toHaveBeenCalledTimes(1);
  });

  it('shows the last stored text after Cancel, not the text it started with', async () => {
    await mount('First');
    await setValue(box(), 'Second');
    await tick(STORE_DELAY_MS + 100);
    await setValue(box(), 'Third');
    await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
    expect(onStore.mock.calls, 'the second text was stored').toEqual([['Second']]);
    expect(box().value, 'Cancel goes back to the second text').toBe('Second');
  });

  it('stores text typed in the last second when it goes away without being cancelled', async () => {
    await mount();
    await setValue(box(), 'Typed just now');
    await rendered!.unmount();
    rendered = undefined;
    expect(onStore.mock.calls, 'the text is stored on the way out').toEqual([['Typed just now']]);
  });

  it('stores text typed in the last second when its window goes away', async () => {
    await mount();
    await setValue(box(), 'Typed just before the window closed');
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    expect(onStore.mock.calls).toEqual([['Typed just before the window closed']]);
  });

  describe('a store that is slow or refused', () => {
    const typeAndLeave = async (value: string) => {
      await setValue(box(), value);
      await key({ key: 'Escape' });
    };
    const slowStore = () => {
      let answer!: (refusal: string | undefined) => void;
      answers.push(new Promise((resolve) => void (answer = resolve)));
      return (refusal: string | undefined) => act(async () => answer(refusal));
    };
    /** The texts the window keeps for the user, read as a review pane reads them; the list is emptied for the next test. */
    const takeKept = async (): Promise<UnstoredComment[]> => {
      const hook = await renderHook(useUnstoredComments);
      const kept = [...hook.current()];
      await act(async () => kept.forEach((comment) => dismissUnstored(comment.id)));
      await hook.unmount();
      return kept;
    };

    it('hands the focus back at once on Escape and is done only when the text is stored', async () => {
      const answer = slowStore();
      await mount();
      await typeAndLeave('Slow');
      expect([onLeave.mock.calls.length, onDone.mock.calls.length], 'the user is back in the diff, the text waits').toEqual([1, 0]);
      await answer(undefined);
      expect(onDone, 'the composer can go').toHaveBeenCalledTimes(1);
    });

    it('keeps a refused text and tries it again on the next Escape', async () => {
      answers.push('the store is busy');
      await mount();
      await typeAndLeave('Keep this');
      expect([box().value, onDone.mock.calls.length], 'the text stays').toEqual(['Keep this', 0]);
      await key({ key: 'Escape' });
      expect(onStore.mock.calls, 'the same text again').toEqual([['Keep this'], ['Keep this']]);
      expect(onDone, 'stored this time').toHaveBeenCalledTimes(1);
    });

    it('lets Escape out of a composer whose refused text was cleared', async () => {
      answers.push('the store is busy');
      await mount();
      await typeAndLeave('Refused');
      await typeAndLeave('');
      expect(onStore, 'nothing is left to store').toHaveBeenCalledTimes(1);
      expect(onDone).toHaveBeenCalledTimes(1);
    });

    it('stays when more was typed while the text of Escape was being stored', async () => {
      const answer = slowStore();
      await mount();
      await typeAndLeave('First');
      await setValue(box(), 'First and more');
      await answer(undefined);
      expect(onDone, 'the added words are not stored yet').not.toHaveBeenCalled();
    });

    it('shows the last text that was stored after Cancel, not the refused one', async () => {
      answers.push('the store is busy');
      await mount('Stored');
      await setValue(box(), 'Refused');
      await tick(STORE_DELAY_MS);
      await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
      expect(box().value).toBe('Stored');
    });

    it('gives a text that is refused after the composer went away to the window, with its place and the reason', async () => {
      answers.push('the store is busy', 'the changeset was superseded');
      await mount();
      await setValue(box(), 'A long thought');
      await tick(STORE_DELAY_MS);
      await rendered!.unmount();
      rendered = undefined;
      window.dispatchEvent(new Event('pagehide'));
      expect(onStore, 'one more try on the way out, and none later').toHaveBeenCalledTimes(2);
      expect(await takeKept()).toEqual([{ id: expect.any(Number), place: 'src/form.ts:11', text: 'A long thought', reason: 'the changeset was superseded' }]);
    });

    it('keeps nothing of a text that is stored, or that Cancel dropped while its store was open', async () => {
      await mount();
      await setValue(box(), 'Stored on the way out');
      await rendered!.unmount();
      const answer = slowStore();
      await mount();
      await setValue(box(), 'Dropped');
      await tick(STORE_DELAY_MS);
      await click(document.querySelector('[data-testid="review-thread-cancel"]')!);
      await rendered!.unmount();
      rendered = undefined;
      await answer('the store is busy');
      expect(await takeKept()).toEqual([]);
    });
  });

  it('shows the failure of the last store under the text', async () => {
    rendered = await render(createElement(ThreadComposer, { label: 'Your message', place: 'src/form.ts:11', initialText: '', error: 'The thread was refused', onStore, onCancel, onLeave, onDone }));
    expect(rendered.container.textContent, 'the error text').toContain('The thread was refused');
  });

  /**
   * The size observer of the browser, under the test's control: `resize` tells every observer that is still connected that the
   * box of its element changed, as the browser does when a view zone is shown.
   */
  const observers = new Set<{ fire(): void }>();
  class FakeResizeObserver {
    constructor(private readonly callback: () => void) {}
    observe(): void {
      observers.add(this);
    }
    unobserve(): void {}
    disconnect(): void {
      observers.delete(this);
    }
    fire(): void {
      this.callback();
    }
  }
  const resize = () => act(async () => [...observers].forEach((observer) => observer.fire()));
  const composer = (focus = true) => createElement(ThreadComposer, { label: 'Your message', place: 'src/form.ts:11', initialText: '', autoFocus: focus, onStore, onCancel, onLeave, onDone });

  /** Until `shown` is called a text area ignores `focus()`, as a text area in a view zone that Monaco has not shown yet does. */
  const hideUntilShown = () => {
    let hidden = true;
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (hidden && this instanceof HTMLTextAreaElement) return;
      focus.call(this, options);
    });
    return { shown: () => void (hidden = false), restore: () => spy.mockRestore() };
  };

  describe('the focus', () => {
    let editor: HTMLButtonElement;
    let zone: ReturnType<typeof hideUntilShown>;
    beforeEach(() => {
      observers.clear();
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      editor = document.createElement('button');
      document.body.append(editor);
      // The key C was pressed in the diff, so the focus is in the editor when a composer opens.
      editor.focus();
      zone = hideUntilShown();
    });
    afterEach(() => {
      zone.restore();
      editor.remove();
      vi.unstubAllGlobals();
    });

    it('takes the focus at once when the text area is shown already', async () => {
      zone.shown();
      rendered = await render(composer());
      expect(document.activeElement, 'the text area has the focus').toBe(box());
      expect(observers.size, 'nothing is left watching').toBe(0);
    });

    it('takes the focus when its node joins the page later, as the node of a view zone does', async () => {
      zone.shown();
      const node = document.createElement('div');
      const root = createRoot(node);
      await act(async () => root.render(composer()));
      const area = node.querySelector('textarea')!;
      expect(document.activeElement, 'a node outside the page cannot take the focus').not.toBe(area);
      document.body.append(node);
      await resize();
      expect(document.activeElement, 'the focus arrives once the node is in the page').toBe(area);
      await act(async () => root.unmount());
      node.remove();
    });

    it('takes the focus when the zone is shown, however late that is', async () => {
      rendered = await render(composer());
      expect(document.activeElement, 'a text area that is not shown does not take the focus').toBe(editor);
      await tick(5_000);
      await resize();
      expect(document.activeElement, 'a size change while still hidden changes nothing').toBe(editor);
      zone.shown();
      await resize();
      expect(document.activeElement, 'the focus arrives once the zone is shown').toBe(box());
    });

    it('does not take the focus once the user has put it on another element', async () => {
      const elsewhere = document.createElement('input');
      document.body.append(elsewhere);
      try {
        rendered = await render(composer());
        elsewhere.focus();
        zone.shown();
        await resize();
        expect(document.activeElement, 'the focus stays where the user put it').toBe(elsewhere);
        expect(observers.size, 'the composer stopped asking').toBe(0);
      } finally {
        elsewhere.remove();
      }
    });

    it('still takes the focus when the focus falls to the body without a press of the user', async () => {
      rendered = await render(composer());
      editor.blur();
      expect(document.activeElement, 'the focus fell to the body').toBe(document.body);
      zone.shown();
      await resize();
      expect(document.activeElement, 'the composer takes the focus').toBe(box());
    });

    it('stops asking at the next key the user presses, also one the editor stops, so a later show of the zone does not take the focus', async () => {
      // Monaco stops the keys it handles, such as the arrows, before they reach the window.
      const stopKey = (event: Event) => event.stopPropagation();
      editor.addEventListener('keydown', stopKey);
      try {
        rendered = await render(composer());
        await act(async () => void editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })));
        expect(observers.size, 'the composer stopped asking').toBe(0);
        zone.shown();
        await resize();
        expect(document.activeElement, 'the focus stays in the editor, where the key went').toBe(editor);
      } finally {
        editor.removeEventListener('keydown', stopKey);
      }
    });

    it('keeps asking after a modifier or lock key alone, and stops at the letter key that follows', async () => {
      const press = (key: string) => act(async () => void editor.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
      rendered = await render(composer());
      for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) await press(key);
      expect(observers.size, 'the composer still waits after the modifiers').toBe(1);
      await press('j');
      expect(observers.size, 'the letter key ended the wait').toBe(0);
    });

    it('takes the focus when the zone is shown after a modifier key alone', async () => {
      rendered = await render(composer());
      await act(async () => void editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true, cancelable: true })));
      zone.shown();
      await resize();
      expect(document.activeElement, 'the composer has the focus').toBe(box());
    });

    it('stops asking at the next pointer press of the user', async () => {
      rendered = await render(composer());
      await act(async () => void editor.dispatchEvent(new Event('pointerdown', { bubbles: true })));
      expect(observers.size, 'the composer stopped asking').toBe(0);
      zone.shown();
      await resize();
      expect(document.activeElement, 'the focus stays where it was').toBe(editor);
    });

    it('gives the focus to the newer of the composers that wait to be shown', async () => {
      const older = document.createElement('div');
      const newer = document.createElement('div');
      document.body.append(older, newer);
      const roots = [createRoot(older), createRoot(newer)];
      try {
        await act(async () => roots[0]!.render(composer()));
        await act(async () => roots[1]!.render(composer()));
        zone.shown();
        await resize();
        expect(document.activeElement, 'the composer of the last C press has the focus').toBe(newer.querySelector('textarea'));
      } finally {
        await act(async () => roots.forEach((root) => root.unmount()));
        older.remove();
        newer.remove();
      }
    });

    it('stops asking for the focus when it goes away', async () => {
      const added = vi.spyOn(window, 'addEventListener');
      const removed = vi.spyOn(window, 'removeEventListener');
      const presses = (spy: typeof added) => spy.mock.calls.filter(([type, , capture]) => (type === 'keydown' || type === 'pointerdown') && capture === true).map(([type, listener]) => [type, listener]);
      try {
        rendered = await render(composer());
        await rendered.unmount();
        rendered = undefined;
        expect(observers.size, 'nothing is left watching').toBe(0);
        expect(presses(added).map(([type]) => type), 'it listened for key and pointer presses while it waited').toEqual(['keydown', 'pointerdown']);
        expect(presses(removed), 'the listeners of key and pointer presses are gone').toEqual(presses(added));
      } finally {
        added.mockRestore();
        removed.mockRestore();
      }
    });
  });

  it('leaves the focus alone when it is not asked to take it', async () => {
    await mount();
    expect(document.activeElement, 'nothing took the focus').toBe(document.body);
  });
});
