import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { IMPORT_RESULTS, importHistoryPage } from '../../core/import/schemas';
import { projectFolderOf } from '../../core/session/projectFolder';
import { SqliteSessionRefsStore } from '../../core/sessionrefs';
import { openStore } from '../../core/store';
import { startAppModules } from '../appForTests';

async function graph() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'reference-graph-')));
  const cwd = join(home, 'work');
  const dataDir = join(home, 'data');
  const config = join(home, 'config');
  mkdirSync(cwd);
  mkdirSync(dataDir);
  const binary = join(home, 'test-cli');
  writeFileSync(binary, '#!/bin/sh\nwhile read -r line; do :; done\n', { mode: 0o700 });
  vi.stubEnv('HOME', home);
  vi.stubEnv('AGIDE_CLAUDE_BIN', binary);
  vi.stubEnv('AGIDE_SESSION_CWD', cwd);
  vi.stubEnv('CLAUDE_CONFIG_DIR', config);
  vi.useFakeTimers({ now: new Date('2026-03-01T10:00:00Z'), toFake: ['Date', 'setInterval', 'clearInterval'] });
  onTestFinished(() => { vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const dbPath = join(dataDir, 'app.db');
  const app = await startAppModules({ dataDir, dbPath, setup: {
    home, accountHome: home, runners: { claude: async () => ({ ok: false }), gh: async () => ({ ok: false }) },
  } });
  const db = openStore(dbPath);
  let closed = false;
  async function close() { if (!closed) { closed = true; await app.close(); } }
  onTestFinished(async () => { try { await close(); } finally { db.close(); } });
  const refs = new SqliteSessionRefsStore(db);
  async function invoke(id: string, input: unknown) {
    const result = await app.commands.invoke(id, input, { kind: 'ui' });
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }
  const turn = (content: string) => JSON.stringify({ type: 'user', cwd, message: { content } }) + '\n';
  return { app, config, cwd, db, home, refs, invoke, turn, close };
}

it('indexes a growing session transcript and forgets its labels when the leaf is removed', async () => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId, leafId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string; leafId: string };
  const dir = join(f.config, 'projects', projectFolderOf(f.cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sessionId + '.jsonl');
  writeFileSync(path, f.turn('First turn'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.hasScanned(sessionId)).toBe(true);
  appendFileSync(path, f.turn('DEMO-2'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.labelsOf(sessionId)).toMatchObject([{ refKey: 'DEMO-2', inUserMessage: true }]);
  const closed = Promise.withResolvers<void>();
  const off = f.app.services.sessions.subscribe(event => { if (event.type === 'session.closed' && event.sessionId === sessionId) closed.resolve(); });
  try {
    await f.invoke('ui_remove_node', { nodeId: leafId });
    await closed.promise;
    expect(f.refs.labelsOf(sessionId)).toEqual([]);
    expect(f.refs.hasScanned(sessionId)).toBe(false);
  } finally { off(); }
});

it('indexes the transcript of a fork imported through the registered command', async () => {
  const f = await graph();
  const id = randomUUID();
  const project = join(f.home, '.claude', 'projects', projectFolderOf(f.cwd));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, id + '.jsonl'), f.turn('DEMO-3'));
  const { sources } = IMPORT_RESULTS.import_sources.parse(await f.invoke('import_sources', {}));
  const finished = Promise.withResolvers<void>();
  const off = f.app.events.on('import.jobs_changed', () => {
    void f.invoke('import_log', {}).then(value => {
      const row = importHistoryPage.parse(value).rows[0];
      if (row?.state === 'imported') finished.resolve();
      if (row?.state === 'failed') finished.reject(new Error(row.error));
    }, finished.reject);
  });
  try {
    await f.invoke('import_run', { targetProfileId: f.app.services.profile.id, mode: 'fork',
      items: [{ sourceId: sources[0]!.sourceId, sessionId: id }] });
    await finished.promise;
    const job = importHistoryPage.parse(await f.invoke('import_log', {})).rows[0]!;
    expect(f.refs.labelsOf(job.newSessionId)).toMatchObject([{ refKey: 'DEMO-3', relation: 'mentioned' }]);
    expect(f.refs.hasScanned(id)).toBe(false);
    await f.app.services.sessions.resume(job.newSessionId);
    const childProject = join(f.config, 'projects', projectFolderOf(f.cwd));
    writeFileSync(join(childProject, job.newSessionId + '.jsonl'), f.turn('DEMO-' + 4));
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.refs.labelsOf(job.newSessionId).map(row => row.refKey)).toEqual(['DEMO-' + 4]);
  } finally { off(); }
});

it('records the reference of a task started through the command registry', async () => {
  const f = await graph();
  f.app.services.profile.store.updateSettings(f.app.services.profile.id, { sessionrefs: { jiraProjectKeys: ['APP'] } });
  const source = 'RFC-' + 42;
  const { sessionId } = await f.invoke('task_start', { source }) as { sessionId: string };
  expect(f.refs.labelsOf(sessionId)).toMatchObject([{ refKind: 'jira', refKey: source, relation: 'mentioned', addedBy: 'scan' }]);
  const { cwd } = f.app.services.sessions.get(sessionId)!;
  const project = join(f.config, 'projects', projectFolderOf(realpathSync(cwd)));
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, sessionId + '.jsonl'), f.turn('First turn') + f.turn('APP-' + 18));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.find({ ref: 'APP-' + 18 })).toEqual([sessionId]);
});

it('indexes the final append before the profile database closes', async () => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  const project = join(f.config, 'projects', projectFolderOf(f.cwd));
  mkdirSync(project, { recursive: true });
  const path = join(project, sessionId + '.jsonl');
  writeFileSync(path, f.turn('DEMO-1'));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.find({ ref: 'DEMO-1' })).toEqual([sessionId]);
  appendFileSync(path, f.turn('DEMO-2'));
  f.app.services.sessions.subscribe(event => {
    if (event.type === 'session.exited') appendFileSync(path, f.turn('DEMO-3'));
  });
  await f.close();
  expect(f.refs.find({ ref: 'DEMO-3' })).toEqual([sessionId]);
  expect(f.refs.find({ ref: 'DEMO-2' })).toEqual([sessionId]);
});

it('uses the resumed root for the first poll and quit before a fresh hook', async () => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  function transcript(config: string, n: number) {
    const project = join(config, 'projects', projectFolderOf(f.cwd));
    mkdirSync(project, { recursive: true });
    const path = join(project, sessionId + '.jsonl');
    writeFileSync(path, f.turn('APP-' + n));
    return path;
  }
  const oldPath = transcript(f.config, 11);
  const inbox = join(f.home, 'data', 'session-events', sessionId);
  writeFileSync(join(inbox, 'first.json'), JSON.stringify({ hook_event_name: 'SessionStart', transcript_path: oldPath }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.app.services.sessions.get(sessionId)?.status).toBe('idle');
  expect(f.refs.find({ ref: 'APP-' + 11 })).toEqual([sessionId]);
  await f.app.services.sessions.stop(sessionId);
  const next = join(f.home, 'next-config');
  mkdirSync(next);
  f.app.services.profile.store.updateSettings(f.app.services.profile.id, { claudeConfig: { mode: 'directory', path: next } });
  await f.app.services.sessions.resume(sessionId);
  const resumed = transcript(next, 22);
  await vi.advanceTimersByTimeAsync(2000);
  const afterPoll = f.refs.labelsOf(sessionId).map(row => row.refKey);
  appendFileSync(resumed, f.turn('APP-' + 33));
  await f.close();
  expect(afterPoll).toEqual(['APP-' + 22]);
  expect(f.refs.labelsOf(sessionId).map(row => row.refKey)).toEqual(['APP-' + 22, 'APP-' + 33]);
});

it('uses a transcript hint delivered while the session shuts down', async () => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  const dir = join(f.config, 'projects', 'reported');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sessionId + '.jsonl');
  writeFileSync(path, f.turn('APP-' + 88));
  const inbox = join(f.home, 'data', 'session-events', sessionId);
  writeFileSync(join(inbox, 'last.json'), JSON.stringify({ hook_event_name: 'SessionEnd', transcript_path: path }));
  await f.close();
  expect(f.refs.find({ ref: 'APP-' + 88 })).toEqual([sessionId]);
});

it('saves final PTY usage and indexes the append on a same-directory resume before a fresh hook', async () => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  const dir = join(f.config, 'projects', projectFolderOf(f.cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, sessionId + '.jsonl');
  const usage = (id: string, input: number, cost: number) =>
    JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: input } } }) + '\n' +
    JSON.stringify({ type: 'cost-state', totalCostUSD: cost }) + '\n';
  const totals = () => f.db.prepare('SELECT input_tokens, cost_usd, final FROM usage_totals WHERE session_id=?').get(sessionId);
  writeFileSync(path, usage('first', 10, 1));
  writeFileSync(join(f.home, 'data', 'session-events', sessionId, 'first.json'),
    JSON.stringify({ hook_event_name: 'SessionStart', transcript_path: path }));
  await vi.advanceTimersByTimeAsync(2000);
  await f.app.services.sessions.stop(sessionId);
  expect(totals()).toEqual({ input_tokens: 10, cost_usd: 1, final: 1 });
  await f.app.services.sessions.resume(sessionId);
  appendFileSync(path, usage('second', 20, 2) + f.turn('APP-' + 44));
  await vi.advanceTimersByTimeAsync(2000);
  await f.app.services.sessions.stop(sessionId);
  expect(f.refs.find({ ref: 'APP-' + 44 })).toEqual([sessionId]);
  expect(totals()).toEqual({ input_tokens: 30, cost_usd: 2, final: 1 });
});

it.each(['outside', 'different file', 'different session', 'directory', 'linked file'] as const)(
  'retains a validated hook path through polling and quit after a late hook for %s', async invalid => {
    const f = await graph();
    const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
    const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
    const dir = join(f.config, 'projects', 'reported');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, sessionId + '.jsonl');
    const key = (n: number) => 'APP-' + n;
    writeFileSync(file, f.turn(key(1)));
    const hook = (path: string, id: string) => writeFileSync(join(f.home, 'data', 'session-events', sessionId, 'hook.json'),
      JSON.stringify({ session_id: id, hook_event_name: 'SessionStart', transcript_path: path }));
    hook(file, sessionId);
    await vi.advanceTimersByTimeAsync(2000);
    expect(f.refs.find({ ref: key(1) })).toEqual([sessionId]);
    const otherId = randomUUID();
    const other = invalid === 'outside' || invalid === 'linked file' ? join(f.home, 'projects', 'other') : join(f.config, 'projects', 'other');
    mkdirSync(other, { recursive: true });
    const candidate = join(other, (invalid === 'different file' ? otherId : sessionId) + '.jsonl');
    if (invalid === 'directory') mkdirSync(candidate);
    else if (invalid === 'linked file') {
      const target = join(f.config, 'projects', 'other');
      mkdirSync(target);
      const path = join(target, sessionId + '.jsonl');
      writeFileSync(path, f.turn(key(99)));
      symlinkSync(path, candidate);
    } else writeFileSync(candidate, f.turn(key(99)));
    hook(candidate, invalid === 'different session' ? otherId : sessionId);
    appendFileSync(file, f.turn(key(2)));
    await vi.advanceTimersByTimeAsync(2000);
    expect.soft(f.refs.labelsOf(sessionId).map(row => row.refKey)).toEqual([key(1), key(2)]);
    appendFileSync(file, f.turn(key(3)));
    await f.close();
    expect(f.refs.labelsOf(sessionId).map(row => row.refKey)).toEqual([key(1), key(2), key(3)]);
  },
);

const aliases = process.platform === 'darwin' && /^\/private\/(?:var|tmp)\//.test(realpathSync(tmpdir()))
  ? ['directory link', 'host alias', 'data volume'] : ['directory link'];

it.each(aliases)('accepts a hook through a %s for polling and graceful quit', async aliasKind => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  const project = join(f.config, 'projects', 'reported');
  mkdirSync(project, { recursive: true });
  const path = join(project, sessionId + '.jsonl');
  const alias = join(f.home, 'linked-root');
  symlinkSync(f.config, alias);
  writeFileSync(path, f.turn('ALIAS-' + 1));
  const hint = aliasKind === 'directory link' ? join(alias, 'projects', 'reported', sessionId + '.jsonl') : aliasKind === 'data volume'
    ? join('/System/Volumes/Data', path) : path.slice('/private'.length);
  expect(hint).not.toBe(path);
  const { dev, ino } = statSync(path, { bigint: true });
  expect(statSync(hint, { bigint: true })).toMatchObject({ dev, ino });
  writeFileSync(join(f.home, 'data', 'session-events', sessionId, 'start.json'),
    JSON.stringify({ session_id: sessionId, hook_event_name: 'SessionStart', transcript_path: hint }));
  appendFileSync(path, f.turn('ALIAS-' + 2));
  await vi.advanceTimersByTimeAsync(2000);
  expect.soft(f.refs.find({ ref: 'ALIAS-' + 2 })).toEqual([sessionId]);
  appendFileSync(path, f.turn('ALIAS-' + 3));
  await f.close();
  expect(f.refs.find({ ref: 'ALIAS-' + 3 })).toEqual([sessionId]);
});

it('uses the working directory after resume when the only fresh hint is rejected', async () => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  const path = (project: string) => {
    const dir = join(f.config, 'projects', project);
    mkdirSync(dir, { recursive: true });
    return join(dir, sessionId + '.jsonl');
  };
  const inbox = join(f.home, 'data', 'session-events', sessionId);
  const hook = (file: string) => writeFileSync(join(inbox, 'start.json'),
    JSON.stringify({ hook_event_name: 'SessionStart', transcript_path: file }));
  const old = path('reported');
  writeFileSync(old, f.turn('OLD-' + 1));
  hook(old);
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.find({ ref: 'OLD-' + 1 })).toEqual([sessionId]);
  await f.app.services.sessions.stop(sessionId);
  await f.app.services.sessions.resume(sessionId);
  const current = path(projectFolderOf(f.cwd));
  writeFileSync(current, f.turn('NEW-' + 1));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.find({ ref: 'NEW-' + 1 })).toEqual([sessionId]);
  hook(join(f.home, sessionId + '.jsonl'));
  appendFileSync(current, f.turn('NEW-' + 2));
  await f.close();
  expect(f.refs.labelsOf(sessionId).map(row => row.refKey)).toEqual(['NEW-' + 1, 'NEW-' + 2]);
});

it.each(['reported', 'moved'] as const)('reads appends from the %s transcript after an early start hook', async location => {
  const f = await graph();
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id }) as { sessionId: string };
  const dir = join(f.config, 'projects', 'reported');
  const file = join(dir, sessionId + '.jsonl');
  const fallbackDir = join(f.config, 'projects', projectFolderOf(f.cwd));
  const fallback = join(fallbackDir, sessionId + '.jsonl');
  const hook = (event: string) => writeFileSync(join(f.home, 'data', 'session-events', sessionId, 'event.json'),
    JSON.stringify({ hook_event_name: event, transcript_path: file }));
  hook('SessionStart');
  await vi.advanceTimersByTimeAsync(2000);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, f.turn('APP-' + 41));
  appendFileSync(file, f.turn('APP-' + 42));
  await vi.advanceTimersByTimeAsync(2000);
  expect(f.refs.labelsOf(sessionId).map(row => row.refKey)).toEqual(['APP-' + 41, 'APP-' + 42]);
  if (location === 'moved') {
    mkdirSync(fallbackDir, { recursive: true });
    renameSync(file, fallback);
    hook('SessionEnd');
  }
  appendFileSync(location === 'moved' ? fallback : file, f.turn('APP-' + 43));
  await f.close();
  expect(f.refs.find({ ref: 'APP-' + 43 })).toEqual([sessionId]);
});

async function proposed(f: Awaited<ReturnType<typeof graph>>, title?: string) {
  const folder = f.app.services.tree.createFolder({ titleSource: 'user', title: 'Work' });
  const { sessionId } = await f.invoke('session_create', { folderId: folder.id, ...(title && { title }) }) as { sessionId: string };
  const agent = { kind: 'mcp' as const, sessionId, folderId: folder.id };
  const call = f.app.commands.invoke('session_label_add', { ref: 'acme/web#42', relation: 'review' }, agent);
  await vi.waitFor(() => expect(f.app.services.inbox.list({ kinds: ['approval'] }), 'the proposal is a card for the user').toHaveLength(1));
  return { sessionId, agent, call, requestId: f.app.services.inbox.list({ kinds: ['approval'] })[0]!.id };
}

it('proposes a review label as an agent, and the user allows it through the registered access commands', async () => {
  const f = await graph();
  const { sessionId, agent, call, requestId } = await proposed(f, 'Garden shed');
  expect(await f.invoke('session_labels_get', { sessionId }), 'nothing is labelled while the card is open').toEqual({ labels: [] });
  await f.invoke('access_decide', { requestId, decision: 'once' });
  expect(await call, 'the waiting call returns the labels').toMatchObject({ ok: true, value: { applied: true, labels: [{ refKey: 'acme/web#42', relation: 'review', addedBy: 'user' }] } });
  expect(await f.invoke('session_labels_get', { sessionId }), 'the label is the user\'s').toMatchObject({ labels: [{ refKey: 'acme/web#42', relation: 'review', addedBy: 'user', suppressed: false }] });
  expect(await f.app.commands.invoke('access_request_result', { requestId }, agent), 'the request id reads the decision').toMatchObject({ ok: true, value: { requestId, state: 'allowed' } });
});

it('lets the user deny a proposed label, and the label stays out', async () => {
  const f = await graph();
  const { sessionId, agent, call, requestId } = await proposed(f);
  await f.invoke('access_decide', { requestId, decision: 'deny', message: 'not this one' });
  expect(await call, 'the waiting call is refused with the text of the user').toEqual({ ok: false, error: { code: 'refused', message: 'The user declined the label: not this one.' } });
  expect(await f.invoke('session_labels_get', { sessionId }), 'no label after a deny').toEqual({ labels: [] });
  expect(await f.app.commands.invoke('access_request_result', { requestId }, agent), 'the request id reads the denial').toMatchObject({ ok: true, value: { state: 'denied' } });
});
