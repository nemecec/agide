import { expect, it } from 'vitest';
import { taintRig, TAINT, leaksOf } from '../assistant/testing/taint';
import { migrate } from '../store';
import { PROPOSALS_MODULE, proposalMigrations } from './proposalMigrations';
import { ProposalStore } from './ProposalStore';
import { createSuggestionPerformer } from './performSuggestion';
import type { AssistantHandle } from '../assistant/types';

it('keeps reader titles out of app text, audit summaries and handover', async () => {
  const r = await taintRig();
  migrate(r.db, PROPOSALS_MODULE, proposalMigrations);
  const handle = { present: () => ({ caller: r.assistantCaller, mode: 'default' }), organise: r.organiser.apply, launch: r.launcher.launch,
    folderPath: () => 'Top level', takesFolder: () => true } as unknown as AssistantHandle;
  const store = new ProposalStore({ db: r.db, inbox: r.sqlInbox, emit: () => {}, now: () => new Date(), timers: { setTimeout: () => 0, clearTimeout: () => {} }, log: () => {} });
  store.register('suggestion', createSuggestionPerformer(handle));
  try {
    const { proposalId } = await store.create('suggestion', 'assistant', { runId: 'run', readFrom: 'tab', parentId: null, newFolderTitle: TAINT, launch: { source: 'ABC-12' }, taskTitle: TAINT }, r.assistantFolder.id);
    const record = store.list()[0]!;
    expect(leaksOf({ line: record.preview.line, facts: record.preview.facts, items: r.sqlInbox.list().filter(item => item.origin === 'assistant:suggestion').map(item => item.message) }), 'card app text excludes reader words').toEqual([]);
    expect(record.preview.quotes.map(quote => quote.text), 'card quotes retain reader words').toContain(TAINT);
    store.decide(proposalId, { kind: 'approve', revision: record.revision });
    const ended = await store.waitForEnd(proposalId, 30, undefined);
    expect(ended?.state, 'approved tainted titles perform').toBe('performed');
    const audit = r.audit.list({ limit: 100 });
    expect(leaksOf(audit.map(row => row.summary)), 'activity summaries exclude reader text').toEqual([]);
    expect(leaksOf(r.audit.handoverRows()), 'handover audit excludes reader text').toEqual([]);
    expect(leaksOf(r.handover()), 'handover excludes reader text').toEqual([]);
    const undo = audit.filter(row => row.command === 'assistant_organise').map(row => row.undo);
    expect(undo.some(value => value?.after.title === TAINT && value.after.titleSource === 'external'), 'undo retains externally sourced title').toBe(true);
    const view = await r.call('assistant_tree', {}, r.assistantCaller);
    expect(leaksOf(view), 'assistant tree excludes external titles').toEqual([]);
  } finally { store.dispose(); r.dispose(); }
});

import { folderPath } from '../assistant/launch';
import { parseTaskSource } from '../tasks/parseSource';
import { createProposalHandlers, registerProposalCommands } from './commands';
it('keeps a tab reference and external parent title out of proposal text and handover', async () => {
  const r = await taintRig(); migrate(r.db, PROPOSALS_MODULE, proposalMigrations);
  const parent = r.tree.createFolder({ title: TAINT, titleSource: 'external' });
  const address = new URL(`https://${TAINT.toLowerCase()}.atlassian.net/browse/TAINTKEY-42`);
  const source = parseTaskSource(address.href);
  if (source.kind !== 'jira' || source.site === undefined) throw new Error('Expected the tab to name a Jira issue');
  const tabLeaks = (value: unknown) => [...leaksOf(value), ...((JSON.stringify(value) ?? '').includes(source.key) ? [source.key] : [])];
  const handle = { present: () => ({ caller: r.assistantCaller, mode: 'default' }), organise: r.organiser.apply, launch: r.launcher.launch,
    folderPath: (id: string | null) => folderPath(r.tree, r.facts, id), takesFolder: (id: string) => r.tree.get(id)?.kind === 'folder' } as unknown as AssistantHandle;
  const store = new ProposalStore({ db: r.db, inbox: r.sqlInbox, emit: () => {}, now: () => new Date(), timers: { setTimeout: () => 0, clearTimeout: () => {} }, log: () => {} });
  store.register('suggestion', createSuggestionPerformer(handle));
  const off = registerProposalCommands(r.commands, createProposalHandlers({ store, registry: r.registry, handle }));
  try {
    const { proposalId } = await store.create('suggestion', 'assistant', { runId: 'run', readFrom: 'tab', parentId: parent.id, launch: { source: source.key, site: address.hostname }, taskTitle: TAINT }, r.assistantFolder.id);
    const record = store.list()[0]!;
    expect(tabLeaks(record.preview.line), 'card line excludes tab and parent words').toEqual([]);
    expect(tabLeaks(record.preview.facts.filter(fact => fact.label !== 'Source')), 'only Source may name the tab reference').toEqual([]);
    expect(record.preview.facts.find(fact => fact.label === 'Source')?.value, 'Source identifies the tab site').toContain(address.hostname);
    expect(tabLeaks(r.sqlInbox.list().map(item => item.message)), 'inbox messages exclude tab and parent words').toEqual([]);
    store.decide(proposalId, { kind: 'approve', revision: record.revision });
    const ended = await store.waitForEnd(proposalId, 30, undefined);
    expect(ended?.state, 'tab reference can launch').toBe('performed');
    expect(tabLeaks(ended?.result), 'outcome codes exclude source words').toEqual([]);
    expect(tabLeaks(await r.call('proposal_result', { proposalId, waitSeconds: 0 }, r.assistantCaller)), 'assistant proposal result excludes source words').toEqual([]);
    expect(tabLeaks(r.audit.handoverRows()), 'handover audit excludes source words').toEqual([]);
    expect(tabLeaks(r.handover()), 'handover excludes source words').toEqual([]);
  } finally { off(); store.dispose(); r.dispose(); }
});
