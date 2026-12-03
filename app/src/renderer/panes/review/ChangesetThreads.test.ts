// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { ChangesetThreads } from './ChangesetThreads';
import { threadRecord } from './reviewFixtures';

let rendered: Rendered | undefined;
const onAction = vi.fn(async () => ({ ok: true as const, thread: undefined }));
const onCreate = vi.fn(async (_body: string) => ({ ok: true as const, thread: threadRecord({ level: 'changeset' }) }));

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  onAction.mockClear();
  onCreate.mockClear();
});

const mount = async (threads = [threadRecord({ level: 'changeset' })], interactive = true) => {
  rendered = await render(createElement(ChangesetThreads, { threads, interactive, agent: 'worker', onAction, onCreate }));
};
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('ChangesetThreads', () => {
  it('lists the threads and says so when there are none', async () => {
    await mount();
    expect(document.querySelectorAll('[data-testid="review-thread"]'), 'one thread').toHaveLength(1);
    await rendered!.unmount();
    await mount([]);
    expect(byId('review-changeset-threads')!.textContent, 'the empty state').toContain('No comments on the changeset as a whole');
  });

  it('opens a composer from the button, creates the thread and hides it from the list while the composer shows it', async () => {
    await mount([]);
    await click(byId('review-comment-changeset')!);
    const box = byId('review-thread-text') as HTMLTextAreaElement;
    await setValue(box, 'The tests are missing');
    await act(async () => vi.advanceTimersByTimeAsync(1_100));
    expect(onCreate.mock.calls, 'a changeset thread with the text').toEqual([['The tests are missing']]);
    await rendered!.rerender(createElement(ChangesetThreads, { threads: [threadRecord({ level: 'changeset' })], interactive: true, agent: 'worker', onAction, onCreate }));
    expect(document.querySelectorAll('[data-testid="review-thread"]'), 'the stored thread is not listed twice').toHaveLength(0);
    await click(byId('review-thread-cancel')!);
    expect(byId('review-thread'), 'once the composer closes the thread is listed').not.toBeNull();
    expect(document.querySelectorAll('[data-testid="review-thread-composer"]'), 'the draft thread has its own composer, so one composer remains').toHaveLength(1);
  });

  it('offers no way to add a comment when the changeset takes no decisions', async () => {
    await mount([], false);
    expect(byId('review-comment-changeset'), 'no button').toBeNull();
  });
});
