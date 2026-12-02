// @vitest-environment jsdom
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReadOnlyReason } from '../../../core/files/types';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { FileBanners, type FileBanner } from './FileBanners';

let rendered: Rendered | undefined;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const handlers = () => ({ onReload: vi.fn(), onKeepMine: vi.fn(), onCompare: vi.fn(), onCopy: vi.fn(), onDiscard: vi.fn() });
const show = async (banners: FileBanner[], on = handlers()) => {
  rendered = await render(createElement(FileBanners, { banners, ...on }));
  return on;
};
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="file-banner"]')];
const button = (label: string) => [...document.querySelectorAll('button')].find((candidate) => candidate.textContent === label) as HTMLElement;

describe('FileBanners', () => {
  it('says in words why the file is read-only, for every reason', async () => {
    const reasons: ReadOnlyReason[] = ['mount_read_only', 'agent_working', 'hard_link', 'too_large_to_edit', 'root_missing'];
    await show(reasons.map((reason) => ({ kind: 'read_only', reason })));
    expect(rows().map((row) => row.dataset['reason']), 'one banner per reason, in order').toEqual(reasons);
    expect(rows().map((row) => row.textContent), 'each with its own sentence').toEqual([
      'This mount is read-only.',
      'The agent is working in this worktree. You can save after it stops.',
      'This file has more than one hard link, so it is read-only here.',
      'This file is too large to edit here.',
      'The folder is gone.',
    ]);
  });

  it('offers Reload, Keep mine and Compare on a conflict and calls the matching handler', async () => {
    const on = await show([{ kind: 'conflict' }]);
    await click(button('Reload'));
    await click(button('Keep mine'));
    await click(button('Compare'));
    expect([on.onReload, on.onKeepMine, on.onCompare].map((fn) => fn.mock.calls.length), 'each button called its own handler once').toEqual([1, 1, 1]);
    expect(rows()[0]?.getAttribute('role'), 'a warning is a status message').toBe('status');
  });

  it('offers Copy and Discard when the agent starts while the buffer holds changes', async () => {
    const on = await show([{ kind: 'agent_working' }]);
    expect(rows()[0]?.textContent, 'the sentence of the record').toContain('Your changes stay in this editor; save them after it stops.');
    await click(button('Copy'));
    await click(button('Discard'));
    expect([on.onCopy.mock.calls.length, on.onDiscard.mock.calls.length], 'Copy and Discard').toEqual([1, 1]);
  });

  it('says what each notice means and has no button on one', async () => {
    await show([
      { kind: 'notice', notice: 'hard_link' },
      { kind: 'notice', notice: 'crlf' },
      { kind: 'notice', notice: 'no_final_newline' },
    ]);
    expect(rows().map((row) => row.dataset['notice']), 'the three notices').toEqual(['hard_link', 'crlf', 'no_final_newline']);
    expect(rows().map((row) => row.textContent), 'in words').toEqual(['This file has more than one hard link.', 'The file uses Windows line endings (CRLF).', 'The file has no newline at the end.']);
    expect(document.querySelectorAll('button').length, 'nothing to press').toBe(0);
  });

  it('renders nothing but its container for no banner', async () => {
    await show([]);
    expect(rows(), 'no banner').toEqual([]);
  });
});
