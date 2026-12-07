// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { CopyButton } from './CopyButton';

let rendered: Rendered | undefined;
const writeText = vi.fn(() => Promise.resolve());

beforeEach(() => {
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(async () => {
  vi.useRealTimers();
  await rendered?.unmount();
  rendered = undefined;
});

describe('the copy button', () => {
  it('puts its text on the clipboard, says Copied for two seconds and goes back to its label', async () => {
    vi.useFakeTimers();
    rendered = await render(createElement(CopyButton, { text: 'gh auth login', what: 'the command' }));
    const button = rendered.container.querySelector('button') as HTMLButtonElement;
    expect(button.getAttribute('aria-label'), 'the label names what is copied').toBe('Copy the command');
    await click(button);
    expect(writeText, 'the text went to the clipboard').toHaveBeenCalledWith('gh auth login');
    expect(button.textContent, 'the button confirms').toBe('Copied');
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(button.textContent, 'the label is back').toBe('Copy');
  });

  it('keeps its label when the clipboard refuses', async () => {
    writeText.mockImplementationOnce(() => Promise.reject(new Error('denied')));
    rendered = await render(createElement(CopyButton, { text: 'x' }));
    const button = rendered.container.querySelector('button') as HTMLButtonElement;
    await click(button);
    expect(button.textContent, 'no confirmation without a copy').toBe('Copy');
  });
});
