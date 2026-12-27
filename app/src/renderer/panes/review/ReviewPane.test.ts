import { requestPaneOpen } from '../paneOpenRequests';
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EditorHostState } from '../../editor/editorHost';
import { fakeMonacoRig } from '../../editor/fakeMonaco.setup';
import { click, setValue } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { PANE_COMPONENTS } from '../paneComponents';
import { CHANGESET, detailFixture, summaryRecord } from './reviewFixtures';
import { installReviewApi } from './reviewTestApi.setup';

const hostState = vi.hoisted(() => ({ current: { host: undefined, error: undefined } as { host: unknown; error: string | undefined } }));
vi.mock('../../editor/editorHost', () => ({ useEditorHost: (): EditorHostState => hostState.current as EditorHostState }));

const { ReviewPane } = await import('./ReviewPane');

let rendered: Rendered | undefined;
beforeEach(() => {
  hostState.current = { host: fakeMonacoRig().host, error: undefined };
});
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const pane = (config: Record<string, unknown>) => createElement(ReviewPane, { instanceId: 'p1', config, inputs: {} });

describe('ReviewPane', () => {
  it('is the component of agide/review', () => {
    expect(PANE_COMPONENTS['agide/review'], 'registered pane component').toBe(ReviewPane);
  });

  it('asks for a swarm when none is set', async () => {
    installReviewApi({ detail: detailFixture() });
    rendered = await render(pane({}));
    expect(rendered.container.textContent, 'without a swarm').toContain('No swarm selected');
  });

  it('shows the list for a swarm, opens a changeset from it and returns to the list', async () => {
    installReviewApi({ detail: detailFixture(), list: [summaryRecord()] });
    rendered = await render(pane({ swarmId: 'sw1' }));
    await flush();
    expect(byId('review-list')?.getAttribute('data-swarm'), 'the list of the swarm').toBe('sw1');
    await click(byId('review-open')!);
    expect(byId('review-changeset')?.getAttribute('data-changeset'), 'the changeset view').toBe(CHANGESET);
    await click(byId('review-back')!);
    expect(byId('review-list'), 'back on the list').not.toBeNull();
  });

  it('drops the selected changeset when the pane is configured for another swarm', async () => {
    installReviewApi({ detail: detailFixture(), list: [summaryRecord()] });
    rendered = await render(pane({ swarmId: 'sw1' }));
    await click(byId('review-open')!);
    expect(byId('review-changeset')).not.toBeNull();
    await rendered.rerender(pane({ swarmId: 'sw2' }));
    expect(byId('review-changeset')).toBeNull();
    expect(byId('review-list')?.getAttribute('data-swarm')).toBe('sw2');
  });

  it('leaves the merge dialog of a swarm behind when it is configured for another one', async () => {
    installReviewApi({ detail: detailFixture(), list: [summaryRecord()] });
    rendered = await render(pane({ swarmId: 'sw1' }));
    await click(byId('review-merge')!);
    expect(byId('review-merge-dialog')).not.toBeNull();
    await rendered.rerender(pane({ swarmId: 'sw2' }));
    expect(byId('review-list')).not.toBeNull();
    expect(byId('review-merge-dialog'), 'nobody asked to merge the other swarm').toBeNull();
  });

  it('shows a comment that could not be stored after the user left the changeset, until it is dismissed', async () => {
    installReviewApi({ detail: detailFixture(), list: [summaryRecord()] }, { review_thread: { ok: false, error: { code: 'refused', message: 'the changeset was superseded; comment on the newer one' } } });
    rendered = await render(pane({ swarmId: 'sw1' }));
    await click(byId('review-open')!);
    await click(byId('review-comment-changeset')!);
    await setValue(byId('review-thread-text') as HTMLTextAreaElement, 'Two lines\nof thought');
    await click(byId('review-back')!);
    await flush();
    const notice = byId('review-unstored-comment')!;
    expect(byId('review-list'), 'the user is on the list').not.toBeNull();
    expect(notice.querySelector('pre')!.textContent, 'the whole text').toBe('Two lines\nof thought');
    expect(notice.textContent, 'the place and the reason').toMatch(/on the changeset in the work of worker was not stored.*comment on the newer one/);
    await click(byId('review-unstored-dismiss')!);
    expect(byId('review-unstored-comment')).toBeNull();
  });

  it('opens on the changeset of the config and follows a new one', async () => {
    installReviewApi({ detail: detailFixture() });
    rendered = await render(pane({ swarmId: 'sw1', changesetId: CHANGESET }));
    await flush();
    expect(byId('review-changeset'), 'opens on the changeset').not.toBeNull();
    await rendered.rerender(pane({ swarmId: 'sw1' }));
    await flush();
    expect(byId('review-list') ?? byId('review-list-empty'), 'a config without a changeset shows the list').not.toBeNull();
  });
});

it('returns to the requested changeset after navigating back to the list', async () => {
  installReviewApi({ detail: detailFixture(), list: [summaryRecord()] });
  rendered = await render(pane({ swarmId: 'sw1', changesetId: CHANGESET }));
  await click(byId('review-back')!);
  await act(async () => requestPaneOpen('p1', { swarmId: 'sw1', changesetId: CHANGESET }));
  expect(byId('review-changeset')?.getAttribute('data-changeset'), 'the repeated request reaches the pane').toBe(CHANGESET);
});
