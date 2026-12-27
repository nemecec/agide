import { expect, it } from 'vitest';
import { buildHandover } from './handover';
import { ASSISTANT_INSTRUCTIONS } from './instructions';
it('puts instructions before the folder and trusted preferences', () => {
  const text = buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, proposals: [], rules: [], activity: [], folderId: 'assistant-folder', preferences: { revision: 7, text: 'My preferences', truncated: false, changedOutside: false } });
  expect(text.startsWith(ASSISTANT_INSTRUCTIONS), 'instructions first').toBe(true);
  expect(text.indexOf('Assistant folder: assistant-folder'), 'folder before preferences').toBeLessThan(text.indexOf('Preferences revision: 7'));
  expect(text, 'trusted text').toContain('My preferences');
  expect(text, 'no outside warning').not.toContain('The note has changes the user has not confirmed.');
});
it('explains empty, cut and unconfirmed preferences', () => {
  const text = buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, proposals: [], rules: [], activity: [], folderId: 'folder', preferences: { revision: 0, text: '', truncated: true, changedOutside: true } });
  for (const phrase of ['trusted preferences are empty', 'cut at the character limit', 'not confirmed']) expect(text, phrase).toContain(phrase);
});

it('adds activity in supplied order with codes and omits the empty block', () => {
  const input = { folderId: 'f', preferences: { revision: 1, text: '', truncated: false, changedOutside: false } };
  expect(buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, proposals: [], rules: [], ...input, activity: [] }), 'empty activity omitted').not.toContain('What the assistant did last');
  const text = buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, proposals: [], rules: [], ...input, activity: [
    { at: 'later', command: 'assistant_focus', summary: 'show an unknown id', outcome: 'refused', code: 'not_found' },
    { at: 'earlier', command: 'task_create', summary: 'make a todo task', outcome: 'ok' },
  ] });
  expect(text, 'ordered rows with code').toContain('What the assistant did last, the latest first:\n- later assistant_focus: show an unknown id, refused (not_found)\n- earlier task_create: make a todo task, ok');
});

import { openStore } from '../store';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { AssistantRegistry } from './registry';
import { SqliteAuditStore } from './auditStore';
import { createOrganiser } from './organise';
it('hands over both a created folder and its rename without either title', () => {
  const db = openStore(':memory:'); const tree = new InMemoryTreeService();
  const registry = new AssistantRegistry({ db, tree }); registry.begin('session', 'own');
  const audit = new SqliteAuditStore(db);
  const organiser = createOrganiser({ registry, tree, audit, folders: { setup: () => undefined, task: () => false, swarm: () => undefined }, reach: () => ({ sessions: [], grantFolders: [] }), inUse: () => false, log: () => {} });
  try {
    const result = organiser.apply([{ op: 'create_folder', parentId: null, title: 'Private first title' }, { op: 'rename', nodeId: '$0', title: 'Private second title' }], { kind: 'mcp', sessionId: 'session', folderId: 'own', toolSet: 'assistant' });
    expect(result.status, 'both operations run').toBe('done');
    const activity = audit.handoverRows(); expect(activity, 'both operations recorded').toHaveLength(2);
    const text = buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, proposals: [], rules: [], folderId: 'own', activity, preferences: { revision: 1, text: '', truncated: false, changedOutside: false } });
    expect(text, 'first title withheld').not.toContain('Private first title'); expect(text, 'second title withheld').not.toContain('Private second title');
    for (const row of activity) expect(text, 'safe activity included').toContain(row.summary);
  } finally { db.close(); }
});

it('lists open proposals and enabled rules after activity', () => {
  const text = buildHandover({ digest: { sessions: {}, openItems: {}, pendingProposals: { cleanup: 0, rule: 0, suggestion: 0 } }, folderId: 'folder', activity: [], preferences: { revision: 1, text: '', truncated: false, changedOutside: false },
    proposals: [{ proposalId: 'prop_one', kind: 'suggestion', state: 'pending' }, { proposalId: 'prop_two', kind: 'rule', state: 'approved' }],
    rules: [{ id: 'jan_one', subject: 'ended-session', folderId: null, afterDays: 7, approval: 'ask', enabled: true, createdBy: 'user', createdAt: '', rank: 0 }],
  });
  expect(text, 'open proposals').toContain('- prop_one suggestion: pending\n- prop_two rule: approved');
  expect(text, 'profile rule').toContain('- jan_one ended-session in the whole profile after 7 days, ask');
});

it('includes nonzero digest counts without titles', () => {
  const text = buildHandover({ digest: { sessions: { busy: 2, idle: 1 }, openItems: { approval: 1, input: 0 }, pendingProposals: { suggestion: 1, cleanup: 0, rule: 0 } }, proposals: [], rules: [], activity: [], folderId: 'own', preferences: { revision: 1, text: '', truncated: false, changedOutside: false } });
  expect(text, 'count summary in handover').toContain('At the start: sessions busy 2, idle 1; open inbox items approval 1; pending proposals suggestion 1.');
});
