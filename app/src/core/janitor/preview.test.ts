import { expect, it } from 'vitest';
import type { CleanupPayload } from '../proposals/types';
import { payloadSchemas, previewFits, previewSchemas } from '../proposals/schemas';
import type { TreeNode } from '../tree/types';
import { cleanupPreview, rulePreview } from './preview';
import { REMOVED_NODES_MAX } from './types';
const time = '2026-12-01T12:00:00Z';
const nodes = new Map<string, TreeNode>();
const tree = { get: (id: string) => nodes.get(id) };
const payload = (subject: CleanupPayload['subject']): CleanupPayload => ({ ruleId: 'rule', subject, folderId: null, afterDays: 7, matches: [{ nodeId: 'n', removes: ['n'], since: time }] });
it.each(['ended-session', 'finished-task', 'merged-worktree', 'empty-task-folder', 'agent-tab'] as const)('describes %s in payload order', subject => {
  const value = payload(subject);
  const preview = cleanupPreview(value, tree);
  expect(previewFits('cleanup', preview, value), 'one line per match in order').toBe(true);
  expect(previewSchemas.cleanup.safeParse(preview).success, 'valid preview schema').toBe(true);
  expect(preview.matches[0]?.quotes[0]?.text, 'missing node').toBe('a removed node');
  expect(preview.matches[0]?.line, 'subject action').toContain(subject === 'agent-tab' ? 'Close' : 'Remove');
});
it('keeps external text in bounded quotes and formats dates from parsed times', () => {
  const hostile = 'external\n\u202e' + 'x'.repeat(1000);
  nodes.set('n', { id: 'n', parentId: null, title: hostile, titleSource: 'agent', kind: 'folder', order: 0 });
  const value = payload('finished-task');
  const preview = cleanupPreview({ ...value, folderId: 'n', matches: [{ ...value.matches[0]!, directoryStays: hostile,
    worktree: { path: hostile, branch: hostile, identity: 'identity', deletesBranch: false, mergedAt: time, listedAt: time, ignored: Array.from({ length: 25 }, (_, i) => `${hostile}${i}`) } }] }, tree);
  const match = preview.matches[0]!;
  expect(JSON.stringify({ line: preview.line, facts: preview.facts, matchLine: match.line, factsOfMatch: match.facts, labels: match.quotes.map(quote => quote.label) }), 'external words never become app text').not.toContain('external');
  expect(match.quotes.every(quote => !quote.text.includes('\u202e')), 'hidden direction stripped').toBe(true);
  expect(match.quotes.find(quote => quote.label === 'Ignored by Git')?.text.split('\n'), 'only ignored names truncate').toHaveLength(21);
  expect(match.quotes.find(quote => quote.label === 'Ignored by Git')?.text, 'count of remaining ignored names').toContain('and 5 more');
  expect(match.facts.find(fact => fact.label === 'Checks')?.value, 'date is not raw timestamp').not.toContain('T12');
  expect(match.facts.find(fact => fact.label === 'Stays')?.value, 'branch and transcript stay').toContain('the branch');
});
it('discloses every removed title at capacity, including browser tabs beyond twenty', () => {
  const ids = Array.from({ length: REMOVED_NODES_MAX }, (_, i) => `tab-${i}`);
  ids.forEach((id, order) => nodes.set(id, { id, parentId: null, title: `Title ${id}`, titleSource: 'agent', order, kind: 'leaf', surfaceType: 'browser-tab', surfaceId: id }));
  const value: CleanupPayload = { ...payload('finished-task'), matches: Array.from({ length: 20 }, (_, i) => ({ nodeId: `match-${i}`, removes: ids, since: time,
    worktree: { path: 'p'.repeat(400), branch: 'b'.repeat(400), identity: 'identity', deletesBranch: true, listedAt: time, ignored: Array.from({ length: 10_000 }, () => 'i'.repeat(400)) } })) };
  const preview = cleanupPreview(value, tree);
  expect(previewSchemas.cleanup.safeParse(preview).success, 'largest card passes schema').toBe(true);
  for (const match of preview.matches) for (const id of ids) expect(match.quotes.some(quote => quote.label === 'Browser tabs that close' && quote.text === `Title ${id}`), `title ${id} is disclosed`).toBe(true);
  expect(() => cleanupPreview({ ...value, matches: [{ ...value.matches[0]!, removes: [...ids, 'extra'] }] }, tree), 'over capacity cannot create a partial disclosure').toThrow('cannot name every node');
});
it('binds a rule to the folder path, including ancestor changes', () => {
  nodes.set('parent', { id: 'parent', parentId: null, title: 'Projects', titleSource: 'user', kind: 'folder', order: 0 });
  nodes.set('folder', { id: 'folder', parentId: 'parent', title: 'Tasks', titleSource: 'user', kind: 'folder', order: 0 });
  const scope = { subject: 'finished-task' as const, folderId: 'folder', afterDays: 7 };
  const before = rulePreview(scope, tree);
  expect(before.quotes[0]?.text, 'whole folder path').toBe('Projects / Tasks');
  nodes.set('parent', { ...nodes.get('parent')!, title: 'Renamed' });
  expect(rulePreview(scope, tree), 'ancestor rename changes approval preview').not.toEqual(before);
  expect(rulePreview({ ...scope, folderId: null }, tree).facts, 'whole profile fact').toContainEqual({ label: 'Where', value: 'the whole profile' });
  expect(rulePreview({ ...scope, folderId: 'missing' }, tree).quotes[0]?.text, 'missing folder').toBe('a removed folder');
});
it('discloses combined exceptions and omits standing scope instead of truncating it', () => {
 nodes.set('scope', { id: 'scope', parentId: null, title: 'x'.repeat(20_001), titleSource: 'user', kind: 'folder', order: 0 });
 nodes.set('live', { id: 'live', parentId: null, title: 'Open tab', titleSource: 'user', kind: 'leaf', surfaceType: 'browser-tab', surfaceId: 'live', order: 0 });
 const value: CleanupPayload = { ...payload('agent-tab'), folderId: 'scope', matches: [{ nodeId: 'live', removes: ['live'], since: time, startupBacklog: true, liveViewNodeIds: ['live'], reviewReason: 'ignored', worktree: { identity: 'i', path: 'p', branch: 'b', deletesBranch: false, listedAt: time, ignored: ['.env'] } }] };
 const preview = cleanupPreview(value, tree);
 expect(preview.alwaysRule, 'oversize complete path cannot grant authority').toBeUndefined();
 expect(preview.matches[0]?.facts.filter(f => f.label === 'Attention'), 'all three exceptions remain visible').toHaveLength(3);
 expect(preview.matches[0]?.quotes.some(q => q.label.includes('live')), 'live tab identity disclosed').toBe(true);
 expect(previewSchemas.cleanup.safeParse(preview).success, 'ordinary card remains valid').toBe(true);
});

it('discloses stored rejection and accepts its reason in the payload', () => {
  const value: CleanupPayload = { ...payload('ended-session'), matches: [{ ...payload('ended-session').matches[0]!, reviewReason: 'rejected' }] };
  expect(payloadSchemas.cleanup.safeParse(value).success, 'rejection is a valid stored reason').toBe(true);
  expect(cleanupPreview(value, tree).matches[0]?.facts, 'rejection is visible in the preview').toContainEqual({ label: 'Attention', value: 'You rejected cleanup of this work. Read it before approving cleanup.' });
});
