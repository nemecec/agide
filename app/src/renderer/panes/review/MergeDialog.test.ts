// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { render, type Rendered } from '../../testing/render';
import { MergeDialog } from './MergeDialog';
import { merge } from './reviewApi';
vi.mock('./reviewApi', () => ({ merge: vi.fn() }));
let rendered: Rendered | undefined;
afterEach(async () => { await rendered?.unmount(); vi.useRealTimers(); vi.resetAllMocks(); });

it('names excluded agents in both the preview and the completed merge', async () => {
  vi.useFakeTimers();
  vi.mocked(merge).mockResolvedValue({ ok: true, value: { target: 'main', from: 'old', to: 'new', merged: [{ agent: 'worker', changesetId: 'cs_1', commit: 'new' }], excluded: ['helper'] } });
  rendered = await render(createElement(MergeDialog, { swarmId: 'sw1', agents: ['worker', 'helper'], onClose: () => undefined, onMerged: () => undefined }));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(document.querySelector('[data-testid="review-merge-preview"]')?.textContent, 'preview names the omitted agent').toContain('Left out: helper');
  await click(document.querySelector('[data-testid="review-merge-confirm"]')!);
  expect(document.querySelector('[data-testid="review-merge-done"]')?.textContent, 'completion names the omitted agent').toContain('Left out: helper');
});
