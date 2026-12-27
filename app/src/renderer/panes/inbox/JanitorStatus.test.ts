// @vitest-environment jsdom
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { render } from '../../testing/render';
import { JanitorStatus } from './JanitorStatus';
import type { AutomaticStatus } from '../../../core/janitor/automaticStatus';
const status: AutomaticStatus = { kind: 'janitor-run', version: 1, runId: 'janrun_00000000-0000-0000-0000-000000000001', interrupted: true,
 payload: { ruleId: 'r', subject: 'agent-tab', folderId: null, afterDays: 1, matches: ['a', 'b'].map(nodeId => ({ nodeId, removes: [nodeId], since: '2026-01-01' })) },
 preview: { line: 'Cleanup', facts: [], quotes: [], matches: ['a', 'b'].map(nodeId => ({ nodeId, line: `Saved ${nodeId}`, facts: [], quotes: [{ label: 'Title', text: '<script>hostile</script>' }] })) },
 result: { outcomes: [{ nodeId: 'a', outcome: 'skipped', worktree: 'removed', branch: 'deleted', reason: '<b>error</b>' }] } };
it('renders every snapshot, partial result and uncertainty as quoted inert data', async () => {
 const rendered = await render(createElement(JanitorStatus, { status }));
 try {
  const text = document.body.textContent!;
  for (const word of ['Saved a', 'Saved b', 'Working folder removed', 'Branch deleted', 'Automatic cleanup was interrupted', 'unknown']) expect(text, `shows ${word}`).toContain(word);
  expect(document.querySelector('script'), 'hostile title inert').toBeNull();
  expect(document.querySelector('button'), 'status grants nothing').toBeNull();
 } finally { await rendered.unmount(); }
});
it.each([
 ['failed', false, 'Cleanup failed; the failure was recorded'],
 ['skipped', false, 'Branch operation did not start'],
 ['failed', true, 'Branch operation: unknown end'],
] as const)('distinguishes %s with interruption=%s', async (outcome, interrupted, sentence) => {
 const value: AutomaticStatus = { ...status, interrupted, payload: { ...status.payload, matches: [{ ...status.payload.matches[0]!, worktree: { identity: 'i', path: '/work', branch: 'task', ignored: [], listedAt: '2026-01-01', deletesBranch: true } }] }, preview: { ...status.preview, matches: [status.preview.matches[0]!] }, result: { outcomes: [{ nodeId: 'a', outcome, ...(interrupted ? { worktree: 'removed' as const } : {}) }] } };
 const rendered = await render(createElement(JanitorStatus, { status: value }));
 try { expect(document.body.textContent, 'exact operation status').toContain(sentence); if (!interrupted) expect(document.body.textContent, 'recorded failure or skip is not unknown').not.toContain('unknown end'); }
 finally { await rendered.unmount(); }
});
import { cleanupPreview } from '../../../core/janitor/preview';
it('renders real preview paths with visible hidden characters and an intact truncation boundary', async () => {
 const path = '/work/a\u200Bb\u202Ec' + 'x'.repeat(370) + '\u200Btail';
 const payload = { ...status.payload, matches: [{ ...status.payload.matches[0]!, worktree: { identity: 'i', path, branch: 'task', ignored: [], listedAt: '2026-01-01', deletesBranch: false } }] };
 const preview = cleanupPreview(payload, { get: () => undefined });
 const quote = preview.matches[0]!.quotes.find(q => q.label === 'Working folder')!.text;
 expect(quote, 'zero width escaped before capture').toContain('\\u{200B}');
 expect(quote, 'bidi escaped before capture').toContain('\\u{202E}');
 expect(quote, 'visible truncation').toMatch(/…$/);
 expect(quote, 'cut never splits escape').not.toMatch(/\\u\{[^}]*…$/);
 const rendered = await render(createElement(JanitorStatus, { status: { ...status, payload, preview } }));
 try { expect(document.body.textContent, 'stored preview escapes reach status').toContain(quote); }
 finally { await rendered.unmount(); }
});
