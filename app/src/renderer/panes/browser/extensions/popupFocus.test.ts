// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { focusMayReturn, noteOpener, takeOpener } from './popupFocus';

afterEach(() => {
  document.body.replaceChildren();
  takeOpener('leaf1', 'a');
});

describe('who opened the popup', () => {
  it('is given back once to the button that opened it, and not to another tab or another extension', () => {
    noteOpener('leaf1', 'a');
    expect(takeOpener('leaf2', 'a'), 'another tab did not open it').toBe(false);
    expect(takeOpener('leaf1', 'b'), 'another extension did not open it').toBe(false);
    expect(takeOpener('leaf1', 'a'), 'the opener takes it').toBe(true);
    expect(takeOpener('leaf1', 'a'), 'only once').toBe(false);
  });

  it('is replaced by the next click', () => {
    noteOpener('leaf1', 'a');
    noteOpener('leaf1', 'b');
    expect(takeOpener('leaf1', 'a'), 'the first button is forgotten').toBe(false);
    expect(takeOpener('leaf1', 'b'), 'the second button holds it').toBe(true);
  });
});

describe('when focus may return to the button', () => {
  const button = (): HTMLButtonElement => {
    const element = document.createElement('button');
    document.body.append(element);
    return element;
  };

  it('may when nothing or the page body has focus, or the button already has it', () => {
    const target = button();
    expect(focusMayReturn(null, target), 'no focus').toBe(true);
    expect(focusMayReturn(document.body, target), 'body').toBe(true);
    expect(focusMayReturn(target, target), 'the button itself').toBe(true);
  });

  it('may not take the focus from another control of the window, which the user chose', () => {
    const target = button();
    const field = document.createElement('input');
    document.body.append(field);
    expect(focusMayReturn(field, target), 'a text field').toBe(false);
    expect(focusMayReturn(button(), target), 'another button').toBe(false);
  });
});
