import { expect, it } from 'vitest';
import { openStore, migrate } from '../store';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import { PROPOSALS_MODULE, proposalMigrations } from './proposalMigrations';
import { payloadSchemas, previewSchemas, resultSchemas, previewFits, proposalRevision } from './schemas';
import type { CleanupPayload, CleanupPreview } from './types';
const line = { line: 'Card', facts: [{ label: 'Folder', value: 'Work' }], quotes: [{ label: 'Reader', text: 'Title' }] };
const cleanup: CleanupPayload = { ruleId: 'rule', subject: 'ended-session', folderId: null, afterDays: 7, matches: [{ nodeId: 'one', removes: ['one'], since: 'date', worktree: { identity: '1:2', path: '/work', branch: 'task', deletesBranch: true, mergedAt: 'date', ignored: ['file'], listedAt: 'date' }, directoryStays: '/work' }] };
const preview: CleanupPreview = { ...line, matches: [{ ...line, nodeId: 'one' }] };
const suggestion = { runId: 'run', readFrom: 'tab', parentId: 'folder', newFolderTitle: 'Title', launch: { source: 'APP-2', site: 'team.atlassian.net' }, taskTitle: 'Task' };
it('parses every whole payload, preview and result and refuses extra keys', () => {
  const payloads = { cleanup, suggestion, rule: { subject: 'agent-tab', folderId: null, afterDays: 7 } };
  const results = { cleanup: { outcomes: [{ nodeId: 'one', outcome: 'skipped', check: 'clean', worktree: 'removed', branch: 'stays', reason: 'Reason' }] }, suggestion: { outcomes: [{ action: 'launch', outcome: 'done', code: 'code', nodeId: 'node', sessionId: 'session' }] }, rule: { outcomes: [{ outcome: 'done', ruleId: 'rule' }] } };
  for (const kind of ['cleanup', 'suggestion', 'rule'] as const) {
    for (const [schema, value] of [[payloadSchemas[kind], payloads[kind]], [previewSchemas[kind], kind === 'cleanup' ? preview : line], [resultSchemas[kind], results[kind]]] as const) {
      expect(schema.safeParse(value).success, `${kind} whole value`).toBe(true);
      expect(schema.safeParse({ ...value, extra: true }).success, `${kind} extra key`).toBe(false);
    }
  }
});
it('restricts suggestion sources, titles and dependencies', () => {
  for (const launch of [{ source: 'write tests' }, { source: 'https://github.com/sample/repo/pull/1' }, { source: 'APP-2', site: 'other.example' }]) expect(payloadSchemas.suggestion.safeParse({ ...suggestion, launch }).success, 'unsafe source').toBe(false);
  expect(payloadSchemas.suggestion.safeParse({ ...suggestion, newFolderTitle: '😀'.repeat(60) }).success, 'sixty code points').toBe(true);
  expect(payloadSchemas.suggestion.safeParse({ ...suggestion, newFolderTitle: '😀'.repeat(61) }).success, 'title limit').toBe(false);
  for (const value of [{ ...suggestion, launch: undefined }, { ...suggestion, parentId: null, newFolderTitle: undefined }, { runId: 'run', readFrom: 'tab', parentId: null }]) expect(payloadSchemas.suggestion.safeParse(value).success, 'incomplete suggestion').toBe(false);
});
it('binds revisions to facts, quotes, payload and cleanup matches through JSON', () => {
  const revision = proposalRevision(preview, cleanup);
  for (const changed of [{ ...preview, facts: [{ label: 'Folder', value: 'Other' }] }, { ...preview, quotes: [{ label: 'Reader', text: 'Other' }] }, { ...preview, matches: [{ ...line, nodeId: 'two' }] }]) expect(proposalRevision(changed, cleanup), 'changed card').not.toBe(revision);
  expect(proposalRevision(preview, { ...cleanup, afterDays: 8 }), 'changed payload').not.toBe(revision);
  expect(proposalRevision(preview, { ...cleanup, absent: undefined }), 'JSON removes undefined').toBe(revision);
});
it('requires the cleanup lines to name exactly the matches in order', () => {
  const payload = { ...cleanup, matches: [...cleanup.matches, { nodeId: 'two', removes: [], since: 'date' }] };
  const lines = [...preview.matches, { ...line, nodeId: 'two' }];
  expect(previewFits('cleanup', { ...preview, matches: lines }, payload), 'same nodes and order').toBe(true);
  for (const matches of [[...lines].reverse(), lines.slice(1), [...lines, lines[0]!]]) expect(previewFits('cleanup', { ...preview, matches }, payload), 'different nodes or order').toBe(false);
  expect(previewFits('rule', line, { subject: 'agent-tab', folderId: null, afterDays: 1 }), 'ordinary card').toBe(true);
});
it('bounds every preview field without cutting it', () => {
  for (const [key, good, bad] of [
    ['line', 'a'.repeat(20_000), 'a'.repeat(20_001)],
    ['facts', [{ label: 'a'.repeat(200), value: 'a'.repeat(20_000) }], [{ label: 'a'.repeat(201), value: '' }]],
    ['facts', [{ label: 'a', value: '' }], [{ label: 'a', value: 'a'.repeat(20_001) }]],
    ['quotes', [{ label: 'a'.repeat(200), text: 'a'.repeat(20_000) }], [{ label: 'a'.repeat(201), text: '' }]],
    ['quotes', [{ label: 'a', text: '' }], [{ label: 'a', text: 'a'.repeat(20_001) }]],
    ['facts', Array(200).fill({ label: 'a', value: '' }), Array(201).fill({ label: 'a', value: '' })],
    ['quotes', Array(200).fill({ label: 'a', text: '' }), Array(201).fill({ label: 'a', text: '' })],
  ] as const) {
    expect(previewSchemas.rule.safeParse({ ...line, [key]: good }).success, `${key} bound`).toBe(true);
    expect(previewSchemas.rule.safeParse({ ...line, [key]: bad }).success, `${key} over bound`).toBe(false);
  }
  for (const value of [{ ...line, line: '' }, { ...line, facts: [{ label: '', value: '' }] }, { ...line, quotes: [{ label: '', text: '' }] }]) expect(previewSchemas.rule.safeParse(value).success, 'empty required text').toBe(false);
  for (const n of [0, 21]) expect(previewSchemas.cleanup.safeParse({ ...preview, matches: Array(n).fill(preview.matches[0]) }).success, 'match bounds').toBe(false);
  expect(previewSchemas.cleanup.safeParse({ ...preview, matches: Array(20).fill(preview.matches[0]) }).success, 'maximum matches').toBe(true);
});
it('migrates an existing inbox database twice', () => {
  const db = openStore(':memory:');
  try { new SqliteTreeService(db); migrate(db, INBOX_MODULE, inboxMigrations); migrate(db, PROPOSALS_MODULE, proposalMigrations); migrate(db, PROPOSALS_MODULE, proposalMigrations); expect(db.prepare('SELECT * FROM proposals').all(), 'empty proposals table').toEqual([]); } finally { db.close(); }
});
