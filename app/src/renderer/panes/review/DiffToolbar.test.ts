// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { DiffToolbar, type DiffToolbarProps } from './DiffToolbar';

let rendered: Rendered | undefined;
beforeEach(() => void installFakeApi());
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  document.body.replaceChildren();
});

const handlers = () => ({ onNavigate: vi.fn(), onSideBySide: vi.fn(), onCollapse: vi.fn(), onWalk: vi.fn(), onSincePrevious: vi.fn(), onMarkFile: vi.fn(), onOpenInWorktree: vi.fn() });
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

async function mount(extra: Partial<DiffToolbarProps> = {}) {
  const fns = handlers();
  const props: DiffToolbarProps = { sideBySide: true, collapse: true, walkAvailable: false, walk: false, sincePrevious: false, hasPrevious: true, canMarkFile: true, canOpenInWorktree: true, ...fns, ...extra };
  rendered = await render(createElement(DiffToolbar, props));
  return fns;
}
const openMenu = async () => {
  byId('review-diff-menu').focus();
  await act(async () => void document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
};

describe('DiffToolbar', () => {
  it('names every control and sends the four steps', async () => {
    const fns = await mount();
    for (const [id, name] of [['review-previous-hunk', 'Previous hunk'], ['review-next-hunk', 'Next hunk'], ['review-previous-file', 'Previous file'], ['review-next-file', 'Next file'], ['review-diff-menu', 'More diff actions']] as const) {
      expect(byId(id).getAttribute('aria-label'), `${id} has a name`).toBe(name);
    }
    for (const id of ['review-previous-hunk', 'review-next-hunk', 'review-previous-file', 'review-next-file']) await click(byId(id));
    expect(fns.onNavigate.mock.calls.map(([action]) => action), 'the four steps').toEqual(['previous-hunk', 'next-hunk', 'previous-file', 'next-file']);
  });

  it('switches between side by side and inline, and shows which is on', async () => {
    const fns = await mount();
    expect(byId('review-layout-side').getAttribute('aria-checked'), 'side by side is on').toBe('true');
    await click(byId('review-layout-inline'));
    expect(fns.onSideBySide.mock.calls, 'inline').toEqual([[false]]);
  });

  it('toggles the collapse of unchanged lines, and cannot while the walk holds it on', async () => {
    const fns = await mount();
    expect(byId('review-collapse').getAttribute('aria-pressed'), 'collapsed').toBe('true');
    await click(byId('review-collapse'));
    expect(fns.onCollapse.mock.calls, 'expand').toEqual([[false]]);
    await rendered!.unmount();
    await mount({ walk: true, walkAvailable: true });
    expect((byId('review-collapse') as HTMLButtonElement).disabled, 'the walk keeps unchanged lines collapsed').toBe(true);
  });

  it('shows the walk switch at rung E only', async () => {
    expect(document.querySelector('[data-testid="review-walk-switch"]'), 'no switch yet').toBeNull();
    const fns = await mount({ walkAvailable: true, walk: true });
    expect(byId('review-walk-switch').getAttribute('aria-checked'), 'the walk is on').toBe('true');
    await click(byId('review-walk-switch'));
    expect(fns.onWalk.mock.calls, 'turned off').toEqual([[false]]);
  });

  it('puts the rarer actions in a menu and runs them', async () => {
    const fns = await mount();
    const items = await openMenu();
    expect(items.map((item) => item.textContent), 'three entries').toEqual(['Changes since the previous changeset', 'Open in worktree', 'Mark file seen']);
    await click(items[0]!);
    expect(fns.onSincePrevious.mock.calls, 'compare with the previous changeset').toEqual([[true]]);
    const again = await openMenu();
    await click(again[1]!);
    expect(fns.onOpenInWorktree).toHaveBeenCalledTimes(1);
    const third = await openMenu();
    await click(third[2]!);
    expect(fns.onMarkFile).toHaveBeenCalledTimes(1);
  });

  it('disables the comparison with the previous changeset while the walk is on, and still offers the way back when it is shown', async () => {
    const disabled = (items: HTMLElement[]) => items[0]!.getAttribute('aria-disabled') ?? items[0]!.getAttribute('data-disabled');
    await mount({ walkAvailable: true, walk: true });
    expect(disabled(await openMenu()), 'the walk marks hunks by hand, so the comparison waits').toBe('true');
    await rendered!.unmount();
    await mount({ walkAvailable: true, walk: true, sincePrevious: true });
    expect(disabled(await openMenu()), 'a comparison that is on can be left').toBeNull();
  });

  it('offers the way back to this changeset while it shows the changes since the previous one, and disables what cannot apply', async () => {
    await mount({ sincePrevious: true, hasPrevious: false, canMarkFile: false, canOpenInWorktree: false });
    const items = await openMenu();
    expect(items.map((item) => item.textContent)[0], 'the first entry turns it off again').toBe('Show the changes of this changeset');
    expect(items.map((item) => item.getAttribute('aria-disabled') ?? item.getAttribute('data-disabled')), 'every entry is disabled').toEqual(['true', 'true', 'true']);
  });
});
