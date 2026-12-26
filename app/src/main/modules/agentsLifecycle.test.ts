import { existsSync, appendFileSync, realpathSync, mkdirSync, writeFileSync, unlinkSync, symlinkSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { tempDir, removeTempDirs } from '../../core/fixtures/tempTrees';
import { CommandRegistry } from '../../core/commands/index';
import { createAppEventBus } from '../../core/events/index';
import { InMemoryInboxService } from '../../core/inbox/InMemoryInboxService';
import { LaunchContributors, type LaunchContext } from '../../core/session/launchContributions';
import { projectFolderOf } from '../../core/session/projectFolder';
import { FakeSessionService } from '../../core/session/FakeSessionService';
import { openStore } from '../../core/store/index';
import { SqliteTreeService } from '../../core/tree/SqliteTreeService';
import { transcriptCopyName } from '../../core/agents/transcriptFiles';
import { init } from './agents';
import { SqliteUsageStore } from '../../core/usage/SqliteUsageStore';
import * as transcriptFiles from '../../core/agents/transcriptFiles';
afterEach(() => { vi.useRealTimers(); removeTempDirs(); });
async function setup() {
  const dir = tempDir('agents-lifecycle');
  const db = openStore(':memory:');
  const tree = new SqliteTreeService(db);
  const folder = tree.createFolder({ titleSource: 'user', title: 'Folder' });
  const sessions = new FakeSessionService();
  const session = await sessions.create({ folderId: folder.id, cwd: dir });
  const inbox = new InMemoryInboxService(tree);
  const launch = new LaunchContributors();
  let commands: CommandRegistry;
  const start = () => init({ db, dataDir: dir, commands: commands = new CommandRegistry(), events: createAppEventBus() } as never, {
    tree, inbox, sessions, folderOf: () => folder.id,
    profile: { settings: () => ({ claudeConfig: { mode: 'profile' }, isolation: { provider: 'host' }, inbox: { retentionDays: 90 } }) },
    launch,
  } as never);
  return { dir, db, sessions, session, inbox, tree, folder, launch, start, commands: () => commands };
}
it('finishes open transcripts and awaits their copies during dispose', async () => {
  const { dir, db, session, start } = await setup();
  const handle = start();
  const transcript = join(dir, 'transcripts', 'source', 'session.jsonl');
  mkdirSync(join(dir, 'transcripts', 'source'), { recursive: true });
  writeFileSync(transcript, '');
  handle.service.controller.handleSession({ type: 'session.hook', sessionId: session.id, hookEvent: 'SubagentStart', payload: { agent_id: 'a', transcript_path: transcript } } as never);
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { id: 'm', usage: { input_tokens: 123 } } }) + '\n');
  handle.service.store.apply({ kind: 'linked', ref: { sessionId: session.id, agentKey: 'a' }, transcriptPath: transcript });
  await handle.dispose?.();
  expect(db.prepare('SELECT input_tokens FROM usage_totals').get(), 'last unread tokens saved').toMatchObject({ input_tokens: 123 });
  expect(existsSync(join(dir, 'transcripts', session.id, transcriptCopyName('main'))), 'main transcript copied before dispose returns').toBe(true);
  expect(existsSync(join(dir, 'transcripts', session.id, transcriptCopyName('a'))), 'running agent copied').toBe(true);
  db.close();
});
it('purges expired ended rows and copies at startup and daily, keeping running rows', async () => {
  vi.useFakeTimers();
  const { dir, db, session, start } = await setup();
  const first = start();
  const old = new Date(Date.now() - 100 * 86400000).toISOString();
  for (const agentKey of ['expired', 'recent', 'running']) {
    const ref = { sessionId: session.id, agentKey };
    first.service.store.apply({ kind: 'started', ref, at: old });
    if (agentKey !== 'running') first.service.store.apply({ kind: 'ended', ref, at: agentKey === 'expired' ? old : new Date().toISOString(), outcome: 'completed', basis: 'derived' });
  }
  const copy = join(dir, 'transcripts', session.id, transcriptCopyName('expired'));
  mkdirSync(join(dir, 'transcripts', session.id), { recursive: true });
  writeFileSync(copy, 'copy');
  await first.dispose?.();
  const second = start();
  expect(second.service.store.list().map(r => r.ref.agentKey), 'startup removes only expired ended rows').toEqual(['recent', 'running']);
  expect(existsSync(copy), 'expired copy removed').toBe(false);
  const ref = { sessionId: session.id, agentKey: 'daily' };
  second.service.store.apply({ kind: 'started', ref, at: old });
  second.service.store.apply({ kind: 'ended', ref, at: old, outcome: 'completed', basis: 'derived' });
  const live = { sessionId: session.id, agentKey: 'live-old' };
  second.service.store.apply({ kind: 'started', ref: live, at: old });
  vi.advanceTimersByTime(86400000);
  expect(second.service.store.get(ref), 'daily purge removes expired row').toBeUndefined();
  expect(second.service.store.get(live)?.state, 'old running row survives').toBe('running');
  await second.dispose?.(); db.close();
});

it.each(['new', 'snoozed', 'done'] as const)('keeps a %s plan alert across module restarts', async state => {
  vi.useFakeTimers();
  const { db, inbox, start } = await setup();
  const first = start();
  const reset = new Date(Date.now() + 3600000).toISOString();
  first.service.usage!.apply({ kind: 'plan', at: new Date().toISOString(), window: 'five_hour', usedPercentage: 99, resetsAt: reset, source: 'status-line' });
  vi.advanceTimersByTime(10000);
  const items = inbox.list({});
  expect(items.length, 'plan alerts posted').toBeGreaterThan(0);
  for (const item of items) {
    if (state === 'snoozed') inbox.snooze(item.id, new Date(Date.now() + 600000).toISOString());
    if (state === 'done') inbox.resolve(item.id, 'dismissed');
  }
  await first.dispose?.();
  const second = start();
  vi.advanceTimersByTime(10000);
  expect(inbox.list({}).map(i => [i.id, i.state]), 'saved alert identity and state retained').toEqual(items.map(i => [i.id, state]));
  await second.dispose?.(); db.close();
});
it('copies agents repaired after a crash', async () => {
  const { dir, db, session, start } = await setup();
  const first = start();
  const transcript = join(dir, 'transcripts', 'source', 'a.jsonl');
  mkdirSync(join(dir, 'transcripts', 'source'), { recursive: true });
  writeFileSync(transcript, '{}\n');
  first.service.store.apply({ kind: 'started', ref: { sessionId: session.id, agentKey: 'a' }, at: new Date().toISOString(), transcriptPath: transcript });
  await first.dispose?.();
  unlinkSync(join(dir, 'transcripts', session.id, transcriptCopyName('a')));
  const second = start();
  expect(second.service.store.get({ sessionId: session.id, agentKey: 'a' })?.outcome, 'running row repaired').toBe('lost');
  await second.dispose?.();
  expect(existsSync(join(dir, 'transcripts', session.id, transcriptCopyName('a'))), 'repaired transcript copied').toBe(true);
  db.close();
});

it('saves other sessions when one totals write fails and retries failed alerts', async () => {
  vi.useFakeTimers();
  const { db, session, sessions, inbox, start } = await setup();
  const handle = start();
  const other = await sessions.create({ folderId: session.folderId, cwd: session.cwd });
  for (const id of [session.id, other.id]) handle.service.usage!.apply({ kind: 'session-cost', sessionId: id, at: 't', costUsd: 1, basis: 'status-line' });
  const original = SqliteUsageStore.prototype.saveTotals;
  const save = vi.spyOn(SqliteUsageStore.prototype, 'saveTotals').mockImplementation(function (this: SqliteUsageStore, id, totals, at) {
    if (id === session.id) throw new Error('injected write failure');
    original.call(this, id, totals, at);
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.advanceTimersByTime(30000);
  expect(db.prepare('SELECT session_id FROM usage_totals').all(), 'later session saved').toEqual([{ session_id: other.id }]);
  save.mockRestore();
  const post = vi.spyOn(inbox, 'post').mockImplementationOnce(() => { throw new Error('injected post failure'); });
  handle.service.usage!.apply({ kind: 'plan', at: new Date().toISOString(), window: 'five_hour', usedPercentage: 99, resetsAt: new Date(Date.now() + 3600000).toISOString(), source: 'status-line' });
  vi.advanceTimersByTime(10000);
  expect(inbox.list({}), 'later alert survives failed post').toHaveLength(1);
  vi.advanceTimersByTime(10000);
  expect(inbox.list({}), 'failed alert retried').toHaveLength(2);
  post.mockRestore(); log.mockRestore(); await handle.dispose?.(); db.close();
});
it('uses a running session for pause-top and handles a removed folder', async () => {
  vi.useFakeTimers();
  const { db, session, sessions, inbox, tree, folder, start, commands } = await setup();
  const handle = start();
  const other = await sessions.create({ folderId: folder.id, cwd: session.cwd });
  for (const [id, costUsd] of [[session.id, 100], [other.id, 1]] as const) {
    handle.service.usage!.apply({ kind: 'session-cost', sessionId: id, at: 't', costUsd: 0, basis: 'status-line' });
    handle.service.usage!.apply({ kind: 'session-cost', sessionId: id, at: 't', costUsd, basis: 'status-line' });
  }
  await sessions.stop(session.id);
  tree.remove(folder.id);
  handle.service.usage!.apply({ kind: 'plan', at: new Date().toISOString(), window: 'five_hour', usedPercentage: 99, resetsAt: new Date(Date.now() + 3600000).toISOString(), source: 'status-line' });
  vi.advanceTimersByTime(10000);
  const item = inbox.list({})[0]!;
  expect(item.folderId, 'plan alert survives removed folder').toBeNull();
  const write = vi.spyOn(sessions, 'write');
  const result = await commands().invoke('usage_alert_action', { itemId: item.id, action: 'pause-top' }, { kind: 'ui' });
  expect(result.ok, 'action targets running subject').toBe(true);
  expect(write, 'running session interrupted').toHaveBeenCalledWith(other.id, '\x1b', 'app');
  vi.advanceTimersByTime(80000);
  expect(inbox.list({}).filter(i => i.dedupeKey?.startsWith('usage:rate:')).every(i => i.folderId === null && i.sessionId !== session.id), 'rate alerts use running sessions and valid folders').toBe(true);
  await sessions.close(other.id);
  expect(handle.service.usage!.sessionTotals(other.id), 'closed session forgotten').toBeUndefined();
  await handle.dispose?.(); db.close();
});
it('bounds shutdown even when a copy never completes', async () => {
  vi.useFakeTimers();
  const { dir, db, session, start } = await setup();
  const handle = start();
  const transcript = join(dir, 'transcripts', 'source', 'a.jsonl');
  mkdirSync(join(dir, 'transcripts', 'source'), { recursive: true }); writeFileSync(transcript, '{}\n');
  handle.service.store.apply({ kind: 'started', ref: { sessionId: session.id, agentKey: 'a' }, at: new Date().toISOString(), transcriptPath: transcript });
  let signal: AbortSignal | undefined;
  const archive = vi.spyOn(transcriptFiles, 'archiveTranscript').mockImplementation((source, _destination, _root, abort) => {
    if (typeof source !== 'string') closeSync(source.fd);
    signal = abort;
    return new Promise(() => {});
  });
  let done = false;
  const disposing = Promise.resolve(handle.dispose?.()).then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(2100);
  expect(done, 'dispose returns within its deadline').toBe(true);
  expect(signal?.aborted, 'unfinished copy cancelled').toBe(true);
  await disposing; archive.mockRestore(); db.close();
});

it('does not remove files through a linked archive session directory', async () => {
  const { dir, db, session, start } = await setup();
  const outside = tempDir('copies-outside');
  const name = transcriptCopyName('old'); writeFileSync(join(outside, name), 'keep');
  mkdirSync(join(dir, 'transcripts')); symlinkSync(outside, join(dir, 'transcripts', session.id));
  const first = start();
  const ref = { sessionId: session.id, agentKey: 'old' };
  const old = new Date(Date.now() - 100 * 86400000).toISOString();
  first.service.store.apply({ kind: 'started', ref, at: old, transcriptPath: join(outside, name) });
  first.service.store.apply({ kind: 'ended', ref, at: old, outcome: 'completed', basis: 'derived' });
  await first.dispose?.();
  const second = start();
  expect(second.service.store.get(ref), 'expired row purged').toBeUndefined();
  expect(existsSync(join(outside, name)), 'outside file preserved').toBe(true);
  await second.dispose?.(); db.close();
});
it('yields between retention batches', async () => {
  vi.useFakeTimers();
  const { db, session, start } = await setup();
  const first = start();
  const old = new Date(Date.now() - 100 * 86400000).toISOString();
  for (let i = 0; i < 125; i++) {
    const ref = { sessionId: session.id, agentKey: `old-${i}` };
    first.service.store.apply({ kind: 'started', ref, at: old });
    first.service.store.apply({ kind: 'ended', ref, at: old, outcome: 'completed', basis: 'derived' });
  }
  await first.dispose?.();
  const second = start();
  expect(second.service.store.list(), 'startup does only one batch').toHaveLength(25);
  vi.advanceTimersByTime(1);
  expect(second.service.store.list(), 'scheduled continuation drains remaining rows').toEqual([]);
  await second.dispose?.(); db.close();
});

it('captures the launch transcript before a late hook and reuses it on resume without a hook', async () => {
  const { dir, db, session, sessions, launch, start } = await setup();
  const handle = start();
  try {
    const config = join(dir, 'claude');
    const path = join(config, 'projects', projectFolderOf(realpathSync(session.cwd)), session.id + '.jsonl');
    const hookDir = join(dir, 'session-events', session.id);
    mkdirSync(dirname(path), { recursive: true }); mkdirSync(hookDir, { recursive: true });
    const prepare = async () => {
      const contribution = await launch.list()[0]!.contribute({ session, transcriptConfigDir: config, hookDir } as unknown as LaunchContext);
      contribution.onStarted?.();
    };
    await prepare();
    writeFileSync(path, '{"type":"cost-state","totalCostUSD":1}\n');
    handle.service.controller.handleSession({ type: 'session.hook', sessionId: session.id, hookEvent: 'SessionStart', payload: { transcript_path: path } } as never);
    await sessions.stop(session.id);
    expect(handle.service.usage?.sessionTotals(session.id), 'first cost written before the hook is final').toMatchObject({ costUsd: 1, final: true });
    await prepare();
    await sessions.resume(session.id);
    appendFileSync(path, '{"type":"cost-state","totalCostUSD":2}\n');
    await sessions.stop(session.id);
    expect(handle.service.usage?.sessionTotals(session.id), 'resume accepts the appended cumulative cost without a fresh hook').toMatchObject({ costUsd: 2, final: true });
  } finally { await handle.dispose?.(); db.close(); }
});

it('restores persisted session cost before the first resumed snapshot', async () => {
  vi.useFakeTimers();
  const { db, session, start } = await setup();
  const previous = start(); await previous.dispose?.();
  new SqliteUsageStore(db).saveTotals(session.id, { tokens: { input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 }, costUsd: 7, final: true }, new Date().toISOString());
  const handle = start();
  handle.service.controller.prepareProcess(session.id, []);
  vi.advanceTimersByTime(35000);
  expect(new SqliteUsageStore(db).loadTotals(session.id)?.costUsd, 'idle resume preserves stored cost').toBe(7);
  handle.service.usage!.apply({ kind: 'session-cost', sessionId: session.id, costUsd: 0, basis: 'status-line', at: new Date().toISOString() });
  expect(handle.service.usage!.sessionTotals(session.id), 'reset baseline preserves earlier cost').toMatchObject({ costUsd: 7, final: false });
  await handle.dispose?.(); db.close();
});
it('resolves every expired plan and forecast alert on startup', async () => {
  const { db, inbox, start } = await setup();
  for (const days of [1, 2, 3]) for (const condition of ['plan:five_hour:80', 'forecast:five_hour']) {
    inbox.post({ kind: 'alert', source: 'app', origin: 'usage', urgency: 'normal', textAuthor: 'app', folderId: null, message: 'old', dedupeKey: `usage:${condition}:${new Date(Date.now() - days * 86400000).toISOString()}` });
  }
  const handle = start();
  expect(inbox.list({}).every(i => i.state === 'done' && i.resolution === 'superseded'), 'all past windows closed').toBe(true);
  await handle.dispose?.(); db.close();
});
it('posts new plan alerts even if clearing an expired window fails', async () => {
  vi.useFakeTimers();
  const { db, inbox, start } = await setup();
  const handle = start();
  const plan = (window: 'five_hour' | 'seven_day', reset: number) => handle.service.usage!.apply({ kind: 'plan', at: new Date().toISOString(), window, usedPercentage: 97, resetsAt: new Date(reset).toISOString(), source: 'status-line' });
  plan('five_hour', Date.now() + 11000); vi.advanceTimersByTime(10000);
  const clear = vi.spyOn(inbox, 'resolveByDedupeKey').mockImplementationOnce(() => { throw new Error('busy'); });
  plan('seven_day', Date.now() + 3600000); vi.advanceTimersByTime(10000);
  expect(inbox.list({}).filter(i => i.dedupeKey?.startsWith('usage:plan:seven_day:')), 'raises survive failed clear').toHaveLength(2);
  clear.mockRestore(); await handle.dispose?.(); db.close();
});
it('purges the main copy of an expired app-started session row', async () => {
  const { dir, db, session, start } = await setup();
  const first = start(); const ref = { sessionId: session.id, agentKey: 'session' };
  const old = new Date(Date.now() - 100 * 86400000).toISOString();
  first.service.store.apply({ kind: 'started', ref, at: old });
  first.service.store.apply({ kind: 'ended', ref, at: old, outcome: 'completed', basis: 'derived' });
  await first.dispose?.();
  const copy = join(dir, 'transcripts', session.id, transcriptCopyName('main'));
  mkdirSync(dirname(copy), { recursive: true }); writeFileSync(copy, 'copy');
  const second = start();
  expect(existsSync(copy), 'session row owns main copy').toBe(false);
  await second.dispose?.(); db.close();
});
it.each([false, true])('quit skips successful exit copies and retries failed ones: failure=%s', async failed => {
  const { dir, db, session, sessions, start } = await setup();
  const handle = start();
  const path = join(dir, 'transcripts', 'source', 'main.jsonl'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '{}\n');
  const archive = vi.spyOn(transcriptFiles, 'archiveTranscript').mockImplementation(async source => {
    if (typeof source !== 'string') closeSync(source.fd);
    if (failed && archive.mock.calls.length === 1) throw new Error('disk busy');
  });
  handle.service.controller.handleSession({ type: 'session.hook', sessionId: session.id, hookEvent: 'SessionStart', payload: { transcript_path: path } } as never);
  await sessions.stop(session.id);
  await new Promise(resolve => setImmediate(resolve));
  await handle.dispose?.();
  expect(archive.mock.calls.length, 'only a failed exit copy needs a quit retry').toBe(failed ? 2 : 1);
  archive.mockRestore(); db.close();
});
it('keeps the stored totals of a session whose resume fails after a restart', async () => {
  vi.useFakeTimers();
  const { dir, db, session, sessions, launch, start } = await setup();
  const previous = start(); await previous.dispose?.();
  sessions.exit(session.id);
  const stored = { tokens: { input: 5000, output: 40, cacheWrite5m: 30, cacheWrite1h: 0, cacheRead: 20 }, costUsd: 7, basis: 'cost-state', final: true };
  new SqliteUsageStore(db).saveTotals(session.id, stored, new Date().toISOString());
  const handle = start();
  await launch.list()[0]!.contribute({ session, transcriptConfigDir: join(dir, 'claude'), hookDir: join(dir, 'session-events', session.id) } as unknown as LaunchContext);
  vi.advanceTimersByTime(35000);
  expect(new SqliteUsageStore(db).loadTotals(session.id), 'the row holds what the last process left').toEqual(stored);
  await handle.dispose?.();
  expect(new SqliteUsageStore(db).loadTotals(session.id), 'the quit leaves the row too').toEqual(stored);
  db.close();
});
it.each([
  ['completes', 1],
  ['fails', 2],
] as const)('never runs two copies of one transcript when a session exits just before the quit and its copy %s', async (result, copies) => {
  const { dir, db, session, sessions, start } = await setup();
  const handle = start();
  const path = join(dir, 'transcripts', 'source', 'main.jsonl'); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '{}\n');
  let running = 0;
  let most = 0;
  const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const archive = vi.spyOn(transcriptFiles, 'archiveTranscript').mockImplementation(async source => {
    if (typeof source !== 'string') closeSync(source.fd);
    most = Math.max(most, ++running);
    await new Promise(resolve => setTimeout(resolve, 20));
    running -= 1;
    if (result === 'fails' && archive.mock.calls.length === 1) throw new Error('disk busy');
  });
  handle.service.controller.handleSession({ type: 'session.hook', sessionId: session.id, hookEvent: 'SessionStart', payload: { transcript_path: path } } as never);
  await sessions.stop(session.id);
  await handle.dispose?.();
  expect(most, 'one copy at a time').toBe(1);
  expect(archive.mock.calls.length, 'a second copy only after a failed one').toBe(copies);
  expect(running, 'the quit waits for the copy').toBe(0);
  archive.mockRestore(); log.mockRestore(); db.close();
});
it.each(['in the folder of the fork', 'where a hook reported it'])('gives a fork neither the live use nor the cost of its parent, whose transcript is %s', async place => {
  vi.useFakeTimers();
  const { dir, db, session, sessions, folder, inbox, launch, start } = await setup();
  const handle = start();
  const config = join(dir, 'claude');
  const project = join(config, 'projects', projectFolderOf(realpathSync(session.cwd)));
  const hookDir = join(dir, 'session-events', 'fork');
  const other = join(config, 'projects', 'other');
  for (const path of [project, other, hookDir]) mkdirSync(path, { recursive: true });
  const turn = (id: string, input: number) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', usage: { input_tokens: input } } }) + '\n';
  const parent = turn('p1', 900_000_000) + turn('p2', 600_000_000) + JSON.stringify({ type: 'cost-state', totalCostUSD: 40 }) + '\n';
  const reported = place === 'where a hook reported it';
  const source = join(reported ? other : project, 'parent.jsonl');
  writeFileSync(source, parent);
  if (reported) {
    sessions.adopt({ id: 'parent', cwd: session.cwd, folderId: folder.id, title: 'Parent' });
    handle.service.controller.handleSession({ type: 'session.hook', sessionId: 'parent', hookEvent: 'SessionStart', payload: { transcript_path: source } } as never);
  }
  const status = (cost: number) => { writeFileSync(join(hookDir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: cost } })); vi.advanceTimersByTime(1000); };
  const info = sessions.adopt({ id: 'fork', forkFrom: 'parent', cwd: session.cwd, folderId: folder.id, title: 'Fork' });
  await launch.list()[0]!.contribute({ session: info, transcriptConfigDir: config, hookDir } as unknown as LaunchContext);
  await sessions.resume('fork');
  status(40);
  writeFileSync(join(project, 'fork.jsonl'), parent + turn('own', 1000));
  status(40.125);
  const { usage } = handle.service;
  expect(usage!.rate({ kind: 'session', sessionId: 'fork' })?.costUsdPerMinute, 'only the turn of the fork is live').toBeLessThan(1);
  vi.advanceTimersByTime(4 * 60000);
  status(43.125);
  vi.advanceTimersByTime(3 * 60000);
  expect(inbox.list({}).filter(item => item.dedupeKey?.startsWith('usage:rate:')), 'one costly turn is no rate alert').toEqual([]);
  sessions.exit('fork');
  expect(usage!.sessionTotals('fork'), 'a killed fork keeps its own cost').toMatchObject({ costUsd: 3.125, final: false });
  expect(usage!.sessionTotals('fork')?.tokens.input, 'the tokens are those of its transcript').toBe(1_500_001_000);
  await handle.dispose?.(); db.close();
});
