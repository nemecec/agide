import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { taintRig, TAINT, leaksOf } from '../core/assistant/testing/taint';
import { knownRef } from '../core/assistant/projection';
import type { AssistantHandle } from '../core/assistant/types';
import { ReaderService } from '../core/readers/ReaderService';
import { createFetchMaterial } from '../core/readers/material';
import { createReaderHandlers, registerReaderCommands } from '../core/readers/commands';
import { init as initProposals } from './modules/proposals';
import { createAppEventBus } from '../core/events';
import type { ReaderStartInput } from '../core/readers/types';
import type { PullRequestInfo } from '../core/tasks/types';
it.each([false, true])('contains source and answer strings with a known user start %s', async known => {
  const r = await taintRig(); const dir = mkdtempSync(join(tmpdir(), 'reader-taint-')); const events: unknown[] = [];
  if (known) r.starts.insert({ folderId: r.folder.id, sourceKind: 'jira', sourceRef: 'AB-1', sessionId: r.agent.sessionId, permissionMode: 'default', createdAt: new Date().toISOString() }, { kind: 'user' });
  const handle: AssistantHandle = { present: () => ({ caller: r.assistantCaller, mode: 'default' }), organise: r.organiser.apply, launch: r.launcher.launch, folderPath: () => 'Top level', takesFolder: () => true, knownRef: ref => knownRef(ref, r.starts.userReferences()), readerSettings: () => ({ model: 'haiku', dailyUsd: 10 }), overBudget: () => false, launchDenied: () => false };
  const tab = r.tree.createLeaf({ parentId: r.folder.id, surfaceType: 'browser-tab', surfaceId: 'reader-tab', title: TAINT, titleSource: 'external' });
  let pageError = false; let cliError = false; let prError = false;
  const fetch = createFetchMaterial({ pullRequests: () => ({ read: async () => { if (prError) throw new Error(TAINT); return { number: 1, url: 'https://github.com/sample/repo/pull/1', author: TAINT, isCrossRepository: false, title: TAINT, body: TAINT, files: [TAINT], state: 'OPEN', headRefName: TAINT, baseRefName: TAINT } as PullRequestInfo; } }), readerText: async () => { if (pageError) throw new Error(TAINT); return { ok: true, service: 'jira', url: `https://${TAINT.toLowerCase()}.atlassian.net/browse/AB-12`, text: TAINT }; }, claudeDir: () => dir, forkOf: () => undefined, log: () => {} });
  const service = new ReaderService({ db: r.db, tree: r.tree, registry: r.registry, handle, sessions: r.sessions, fetch, env: () => ({ HOME: dir, CLAUDE_CONFIG_DIR: dir }), tempRoot: dir, emit: event => events.push(event), run: async call => {
    if (cliError) throw new Error(TAINT);
    const text = (await import('node:fs')).readFileSync(call.inputFile, 'utf8');
    expect(text, 'untrusted source or candidate text reaches only the reader prompt').toContain(TAINT);
    const answer = text.includes('Classify the session.') ? { state: 'working', next: 'none', confidence: 'high' } : text.includes('Find task references') ? { refs: known ? ['AB-12'] : [`sample/${TAINT}#1`] } : { work: 'fix', urgency: 'normal', placement: null, newFolderTitle: TAINT, taskTitle: TAINT, launch: 'task', confidence: 'high' };
    return JSON.stringify({ result: JSON.stringify(answer) });
  } });
  registerReaderCommands(r.commands, createReaderHandlers({ service, registry: r.registry }));
  const bus = createAppEventBus(); bus.onAny(event => events.push(event));
  const proposals = initProposals({ db: r.db, commands: r.commands, events: bus, dataDir: dir }, { tree: r.tree, registry: r.registry, assistant: handle, inbox: r.sqlInbox });
  const store = proposals.service; store.connectReaders(id => service.suggestion(id));
  const read = async (input: ReaderStartInput) => { const start = await r.call<{ runId: string }>('reader_start', input, r.assistantCaller); expect(leaksOf(start), 'start contains no source text').toEqual([]); const result = await r.call('reader_result', { runId: start.runId, waitSeconds: 2 }, r.assistantCaller); expect(leaksOf(result), 'result contains no source or answer text').toEqual([]); return start.runId; };
  try {
    mkdirSync(join(dir, 'projects', 'sample'), { recursive: true });
    writeFileSync(join(dir, 'projects', 'sample', `${r.agent.sessionId}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: TAINT } }) + '\n');
    await read({ question: 'session_state', source: { kind: 'session', sessionId: r.agent.sessionId } });
    await read({ question: 'triage', source: { kind: 'pull-request', ref: 'sample/repo#1' } });
    const refsRun = await read({ question: 'page_refs', source: { kind: 'tab', leafId: tab.id } });
    expect(await service.result(refsRun, 0, undefined), 'user starts control both page and answer reference projections').toMatchObject({ answer: { refs: known ? [{ ref: 'AB-12' }] : [{ refHash: expect.stringMatching(/^ref_[0-9a-f]{8}$/) }] }, page: { ref: known ? { ref: 'AB-12' } : { refHash: expect.stringMatching(/^ref_[0-9a-f]{8}$/) } } });
    const runId = await read({ question: 'triage', source: { kind: 'tab', leafId: tab.id } });
    const proposed = await r.call<{ proposalId: string }>('assistant_suggestion_apply', { runId, use: ['newFolderTitle'] }, r.assistantCaller);
    expect(leaksOf(proposed), 'suggestion command contains no title').toEqual([]);
    const record = store.list()[0]!;
    expect(leaksOf({ line: record.preview.line, facts: record.preview.facts }), 'card app text excludes taint').toEqual([]);
    expect(record.preview.quotes.some(quote => quote.text.includes(TAINT)), 'quoted reader title visible to user').toBe(true);
    for (const before of [true, false]) {
      if (!before) { await r.call('proposal_decide', { proposalId: proposed.proposalId, decision: 'approve', revision: record.revision }); await r.call('proposal_result', { proposalId: proposed.proposalId, waitSeconds: 2 }, r.assistantCaller); }
      for (const command of ['assistant_tree', 'assistant_inbox']) expect(leaksOf(await r.call(command, {}, r.assistantCaller)), 'assistant projection excludes reader text').toEqual([]);
      expect(leaksOf(await r.call('proposal_result', { proposalId: proposed.proposalId }, r.assistantCaller)), 'proposal result excludes reader text').toEqual([]);
    }
    pageError = true; await read({ question: 'page_refs', source: { kind: 'tab', leafId: tab.id } }); pageError = false;
    prError = true; await read({ question: 'triage', source: { kind: 'pull-request', ref: 'sample/repo#1' } }); prError = false;
    cliError = true; await read({ question: 'triage', source: { kind: 'tab', leafId: tab.id } });
    expect(leaksOf(events), 'events contain ids and state only').toEqual([]);
    expect(leaksOf(r.audit.list({ limit: 100 }).map(row => row.summary)), 'activity summaries contain no reader text').toEqual([]);
    expect(leaksOf(r.audit.handoverRows()), 'handover rows contain no reader text').toEqual([]);
    expect(leaksOf(r.handover()), 'handover contains no reader text').toEqual([]);
  } finally { await service.dispose(); await proposals.dispose?.(); r.dispose(); rmSync(dir, { recursive: true }); }
});
