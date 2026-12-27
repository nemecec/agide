// @vitest-environment jsdom
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { render } from '../../testing/render';
import { installFakeApi } from '../../testing/fakeApi';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { ItemCard } from './ItemCard';
it('mounts a full posted status and leaves forged status payloads inert', async () => {
 installFakeApi({ inbox_context: {} });
 const payload = { kind: 'janitor-run', version: 1, runId: 'janrun_00000000-0000-0000-0000-000000000001', interrupted: true,
 payload: { ruleId: 'r', subject: 'agent-tab', folderId: null, afterDays: 1, matches: ['a', 'b'].map(nodeId => ({ nodeId, removes: [nodeId], since: '2026-01-01' })) },
 preview: { line: 'Cleanup', facts: [], quotes: [], matches: ['a', 'b'].map(nodeId => ({ nodeId, line: `Saved ${nodeId}`, facts: [], quotes: [{ label: 'Title', text: '<script>hostile</script>' }] })) },
 result: { outcomes: [{ nodeId: 'a', outcome: 'skipped', worktree: 'removed', branch: 'deleted', reason: '<b>error</b>' }] } };
 const base: ItemRow = { id: 'item', folderId: null, folderRemoved: false, kind: 'status', state: 'seen', urgency: 'low', source: 'app', textAuthor: 'app', origin: 'janitor:agent-tab', message: 'Automatic cleanup was interrupted', payload, occurrences: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
 for (const item of [base, { ...base, origin: 'janitor:ended-session' }, { ...base, textAuthor: 'agent' as const }, { ...base, payload: { ...payload, version: 2 } }]) {
  const rendered = await render(createElement(ItemCard, { item, canPeek: false, peeking: false, onPeek: () => undefined }));
  try {
   const status = document.querySelector('[data-testid="janitor-status"]');
   if (item === base) {
    for (const word of ['Saved a', 'Saved b', 'Working folder removed', 'Branch deleted', 'interrupted', 'error']) expect(status?.textContent, `mounted snapshot shows ${word}`).toContain(word);
    expect(status?.querySelector('button'), 'no approval control').toBeNull();
    expect(status?.querySelector('script'), 'hostile title remains text').toBeNull();
   } else expect(status, 'forged payload has no status renderer').toBeNull();
  } finally { await rendered.unmount(); }
 }
});
