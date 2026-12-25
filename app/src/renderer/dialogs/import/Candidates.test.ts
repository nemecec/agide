// @vitest-environment jsdom
import { act, createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { PAGE, type ImportCandidate } from '../../../core/import/types';
import { render } from '../../testing/render';
import { Candidates } from './Candidates';

it('renders history on demand and limits each history page', async () => {
  const row: ImportCandidate = {
    sessionId: 'session', sourceId: 'source', title: 'Review', titleFrom: 'custom', cwd: '/work', cwdExists: true,
    entrypoint: 'cli', lastActiveAt: '', sizeBytes: 1, accountFrom: 'folder', maybeRunning: false,
    imports: Array.from({ length: PAGE + 1 }, (_, i) => ({ at: 'date ' + i, targetProfileId: 'target', state: 'imported' })),
  };
  const view = await render(createElement(Candidates, { rows: [row], selected: [], selectionLocked: false, canSelect: () => true, refused: new Set<string>(), toggle: vi.fn(), selectShown: vi.fn(), clear: vi.fn() }));
  try {
    expect(view.container.textContent).not.toContain('date 0');
    await act(async () => view.container.querySelector('summary')!.click());
    expect(view.container.textContent).toContain('date 0');
    expect(view.container.textContent).not.toContain('date ' + PAGE);
    const next = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === 'Next imports');
    await act(async () => next!.click());
    expect(view.container.textContent).toContain('date ' + PAGE);
    expect(view.container.textContent).not.toContain('date 0');
  } finally { await view.unmount(); }
});
