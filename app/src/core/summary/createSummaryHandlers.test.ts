import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../commands/CommandRegistry';
import type { CommandResult } from '../commands/types';
import { createAppEventBus, type AppEvent } from '../events/index';
import { InMemoryInboxService } from '../inbox/InMemoryInboxService';
import { INBOX_MODULE, inboxMigrations } from '../inbox/inboxMigrations';
import type { ProfileService } from '../profile/index';
import type { SessionEvent, SessionInfo, SessionService } from '../session/types';
import type { SummaryCall } from './summaryProcess';
import { migrate, openStore, type Database } from '../store/index';
import { InMemoryTreeService } from '../tree/InMemoryTreeService';
import { treeMigrations, TREE_MODULE } from '../tree/treeMigrations';
import { TranscriptDirectories } from '../session/TranscriptDirectories';
import { SummaryStore } from './SummaryStore';
import { SummaryError, type SummaryOutcome } from './ClaudeSessionSummarizer';
import { createSummaryHandlers } from './createSummaryHandlers';
import { registerSummaryCommands, type SummaryCommandHandlers } from './summaryCommands';
import { SUMMARY_STALE_TURNS, type SessionSummaryView } from './types';

const root = mkdtempSync(join(tmpdir(), 'agide-summary-handlers-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SESSION = '3f2b1c0e-0000-4000-8000-000000000001';
const ui = { kind: 'ui' } as const;

interface Rig {
  readonly registry: CommandRegistry;
  readonly db: Database;
  readonly events: AppEvent[];
  readonly summarizeCalls: { sessionId: string; transcriptPath: string; transcriptRoot?: string; signal?: AbortSignal }[];
  readonly emit: (event: SessionEvent) => void;
  readonly inbox: InMemoryInboxService;
  readonly listeners: Set<(event: SessionEvent) => void>;
  readonly transcript: string;
  readonly unregister: () => void | Promise<void>;
  readonly handlers: SummaryCommandHandlers;
  answer: (calls: number) => SummaryOutcome | Error;
  /** A run waits for this before it answers. */
  gate: Promise<void> | undefined;
  /** The session service forgets the session and tells the handlers that it was closed. */
  close(): void;
  reopen(): void;
}

function rig(options: { forkFrom?: string; sessionExists?: boolean; writeTranscript?: boolean; run?: (call: SummaryCall) => Promise<string>; profileMode?: 'directory' | 'cli-default'; provider?: 'local' | 'container' | 'ssh'; baseEnv?: NodeJS.ProcessEnv } = {}): Rig {
  const config = mkdtempSync(join(root, 'config-'));
  const { provider = 'local' } = options;
  const data = mkdtempSync(join(root, 'data-'));
  const transcript = join(provider === 'container' ? join(data, 'isolation', 'container', 'claude') : config, 'projects', '-work', `${SESSION}.jsonl`);
  if (options.writeTranscript !== false) {
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'Fix the build' } }) + '\n');
  }
  const db = openStore(join(data, 'agide.db'));
  migrate(db, TREE_MODULE, treeMigrations);
  migrate(db, INBOX_MODULE, inboxMigrations);
  const bus = createAppEventBus();
  const events: AppEvent[] = [];
  bus.onAny((event) => events.push(event));
  const listeners = new Set<(event: SessionEvent) => void>();
  let exists = options.sessionExists !== false;
  const sessions = {
    get: (id: string) => (exists && id === SESSION ? ({ id, ...(options.forkFrom === undefined ? {} : { forkFrom: options.forkFrom }) } as SessionInfo) : undefined),
    subscribe: (listener: (event: SessionEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as SessionService;
  const tree = new InMemoryTreeService();
  const inbox = new InMemoryInboxService(tree);
  const profile = { settings: () => ({ claudeConfig: options.profileMode === 'cli-default' ? { mode: 'cli-default' } : { mode: 'directory', path: config }, isolation: { provider } }) } as unknown as ProfileService;
  const summarizeCalls: Rig['summarizeCalls'] = [];
  const state: Rig = {
    registry: new CommandRegistry(),
    db,
    events,
    summarizeCalls,
    emit: (event) => listeners.forEach((listener) => listener(event)),
    inbox,
    listeners,
    transcript,
    unregister: () => undefined,
    handlers: undefined as unknown as SummaryCommandHandlers,
    answer: (calls) => ({ summary: `Summary ${calls}.`, model: 'haiku', generatedAt: '2026-12-04T10:00:00.000Z', transcriptBytes: 40, turns: new SummaryStore(db).counters(SESSION).turns }),
    gate: undefined,
    reopen: () => { exists = true; },
    close: () => {
      exists = false;
      listeners.forEach((listener) => listener({ type: 'session.closed', sessionId: SESSION }));
    },
  };
  const stub = {
    summarize: async (request: { sessionId: string; transcriptPath: string; transcriptRoot?: string; signal?: AbortSignal }): Promise<SummaryOutcome> => {
      summarizeCalls.push(request);
      const answer = state.answer(summarizeCalls.length);
      await state.gate;
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const handlers = createSummaryHandlers({ db, events: bus, inbox, tree, sessions, profile }, options.run === undefined ? { summarizer: stub } : { run: options.run, ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }) });
  return Object.assign(state, { handlers, unregister: registerSummaryCommands(state.registry, handlers) });
}

let current: Rig | undefined;
beforeEach(() => {
  current = undefined;
});
afterEach(() => current?.unregister());

const call = (rigged: Rig, id: string, input: unknown, caller: Parameters<CommandRegistry['invoke']>[2] = ui): Promise<CommandResult> => rigged.registry.invoke(id, input, caller);
const value = <T>(result: CommandResult): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value as T;
};
const stop = (sessionId: string, bytes?: string) => ({ type: 'session.hook', sessionId, hookEvent: 'Stop', payload: bytes === undefined ? {} : { transcript_path: bytes } }) as SessionEvent;

describe('session_summarize', () => {
  it('summarizes the transcript of the session, stores the view, announces it and returns it', async () => {
    const rigged = (current = rig());
    const view = value<SessionSummaryView>(await call(rigged, 'session_summarize', { sessionId: SESSION }));
    expect(view, 'the view of the new summary').toMatchObject({ sessionId: SESSION, summary: 'Summary 1.', model: 'haiku', stale: false });
    expect(rigged.summarizeCalls[0]?.transcriptPath.endsWith(`${SESSION}.jsonl`), 'the generator got the transcript file of the session').toBe(true);
    expect(rigged.events, 'the change is announced to the tree row').toContainEqual({ type: 'session.summary_changed', sessionId: SESSION });
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })), 'the stored summary reads back').toEqual(view);
  });

  it('reads the transcript of a container session from the Claude directory of the containers', async () => {
    const rigged = (current = rig({ provider: 'container' }));
    value<SessionSummaryView>(await call(rigged, 'session_summarize', { sessionId: SESSION }));
    expect(rigged.summarizeCalls[0], 'the file of the session and its root').toMatchObject({ transcriptPath: realpathSync(rigged.transcript), transcriptRoot: dirname(dirname(realpathSync(rigged.transcript))) });
  });

  it('answers not_found for a provider whose sessions keep no transcript on this machine', async () => {
    const rigged = (current = rig({ provider: 'ssh' }));
    expect(await call(rigged, 'session_summarize', { sessionId: SESSION }), 'the transcript of the default directory is not taken').toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('is never an inbox item: a summary adds nothing to the inbox', async () => {
    const rigged = (current = rig());
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(rigged.inbox.list({}), 'the inbox holds no item after a summary').toEqual([]);
    expect(rigged.events.filter((event) => event.type.startsWith('inbox.')), 'no inbox event').toEqual([]);
  });

  it('refuses a caller that is not the user, in the handler and before it in the registry, and starts no run', async () => {
    const rigged = (current = rig());
    const agent = { kind: 'mcp', sessionId: SESSION, folderId: 'f1' } as const;
    const viaRegistry = await call(rigged, 'session_summarize', { sessionId: SESSION }, agent);
    expect(viaRegistry.ok, 'the registry does not list the command for an agent').toBe(false);
    await expect(rigged.handlers.summarize({ sessionId: SESSION }, { caller: agent }), 'the handler refuses a call that is not the UI').rejects.toMatchObject({ code: 'refused' });
    expect(rigged.summarizeCalls, 'no run started').toEqual([]);
  });

  it('answers not_found for a session that does not exist, and for one without a transcript', async () => {
    const missing = (current = rig({ sessionExists: false }));
    expect((await call(missing, 'session_summarize', { sessionId: SESSION })).ok, 'no such session').toBe(false);
    const result = await call(missing, 'session_summarize', { sessionId: SESSION });
    expect(result.ok ? 'ok' : result.error.code, 'the code of the refusal').toBe('not_found');
    const bare = (current = rig({ writeTranscript: false }));
    const noFile = await call(bare, 'session_summarize', { sessionId: SESSION });
    expect(noFile.ok ? 'ok' : noFile.error.message, 'the reason is the missing transcript').toBe('The session has no transcript yet.');
    expect(bare.summarizeCalls, 'no run started without a transcript').toEqual([]);
  });

  it('turns the refusal of the daily cap into limit_reached with its reason, and a failed run into failed', async () => {
    const rigged = (current = rig());
    rigged.answer = () => new SummaryError('cap', 'The limit of 50 summaries a day is reached. It starts again tomorrow.');
    const capped = await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(capped.ok ? 'ok' : [capped.error.code, capped.error.message], 'the cap with its reason').toEqual(['limit_reached', 'The limit of 50 summaries a day is reached. It starts again tomorrow.']);
    rigged.answer = () => new SummaryError('failed', 'The summary run ended with an error.');
    const failed = await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(failed.ok ? 'ok' : failed.error.code, 'a failed run').toBe('failed');
    rigged.answer = () => new SummaryError('no_input', 'The session has no text to summarize yet.');
    const empty = await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(empty.ok ? 'ok' : empty.error.code, 'a transcript without text').toBe('not_found');
    expect(await call(rigged, 'session_summary_get', { sessionId: SESSION }), 'a refused or failed run stores nothing').toEqual({ ok: true, value: null });
    expect(rigged.events.filter((event) => event.type === 'session.summary_changed'), 'and announces nothing').toEqual([]);
  });

  it('answers an error that is not a summary error with fixed app text that names no path, and logs the error in main', async () => {
    const rigged = (current = rig());
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    rigged.answer = () => new Error(`ENOSPC: no space left on device, mkdtemp '${join(root, 'agide-summary-XXXX')}'`);
    const result = await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(result.ok ? 'ok' : [result.error.code, result.error.message], 'a failure with the app text').toEqual(['failed', 'The summary run could not finish.']);
    expect(result.ok ? '' : result.error.message, 'no path reaches the tree').not.toContain(root);
    expect(String(logged.mock.calls[0]?.[1] ?? ''), 'the original error is logged').toContain('ENOSPC');
    logged.mockRestore();
  });

  it('stores nothing for a session that was closed while its run went on', async () => {
    const rigged = (current = rig());
    let release: () => void = () => undefined;
    rigged.gate = new Promise((resolve) => (release = resolve));
    const running = call(rigged, 'session_summarize', { sessionId: SESSION });
    await vi.waitFor(() => expect(rigged.summarizeCalls, 'the run started').toHaveLength(1));
    rigged.close();
    release();
    const result = await running;
    expect(result.ok ? 'ok' : result.error.code, 'the run of the closed session answers not_found').toBe('not_found');
    expect(rigged.db.prepare('SELECT count(*) AS n FROM session_summaries').get(), 'no row is left for the closed session').toEqual({ n: 0 });
    expect(rigged.events.filter((event) => event.type === 'session.summary_changed'), 'nothing is announced').toEqual([]);
  });

  it('keeps the earlier summary when a later run fails', async () => {
    const rigged = (current = rig());
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    rigged.answer = () => new SummaryError('failed', 'The summary run ended with an error.');
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).summary, 'the old text stays').toBe('Summary 1.');
  });
});

describe('the generator the handlers build', () => {
  const answerOf = (text: string) => JSON.stringify({ result: text });

  it('starts the CLI with the configuration directory of the profile and none of the variables of the app', async () => {
    const calls: SummaryCall[] = [];
    const rigged = (current = rig({ run: async (call) => (calls.push(call), answerOf('Fixing the build.')), baseEnv: { HOME: '/home/u', ANTHROPIC_API_KEY: 'k', GITHUB_TOKEN: 't', CLAUDECODE: '1' } }));
    const view = value<SessionSummaryView>(await call(rigged, 'session_summarize', { sessionId: SESSION }));
    expect(view.summary, 'the text of the run is stored').toBe('Fixing the build.');
    expect(Object.keys(calls[0]?.env ?? {}).sort(), 'only the allowed variables and the profile directory').toEqual(['CLAUDE_CODE_DISABLE_ATTACHMENTS', 'CLAUDE_CODE_DISABLE_FILE_MENTIONS', 'CLAUDE_CONFIG_DIR', 'HOME']);
    expect(calls[0]?.env['CLAUDE_CONFIG_DIR']?.includes('config-'), 'the directory of the profile').toBe(true);
  });

  it('sets no configuration directory for a profile that uses the default one of the CLI', async () => {
    const calls: SummaryCall[] = [];
    const config = mkdtempSync(join(root, 'home-'));
    const rigged = (current = rig({ profileMode: 'cli-default', run: async (call) => (calls.push(call), answerOf('x')), baseEnv: { HOME: config } }));
    // The transcript lies under the default directory of the CLI below HOME.
    const previous = process.env['HOME'];
    process.env['HOME'] = config;
    try {
      mkdirSync(join(config, '.claude', 'projects', '-work'), { recursive: true });
      writeFileSync(join(config, '.claude', 'projects', '-work', `${SESSION}.jsonl`), JSON.stringify({ type: 'user', message: { content: 'Fix it' } }) + '\n');
      await call(rigged, 'session_summarize', { sessionId: SESSION });
    } finally {
      if (previous === undefined) delete process.env['HOME'];
      else process.env['HOME'] = previous;
    }
    expect(calls[0]?.env, 'no CLAUDE_CONFIG_DIR: the CLI uses its default').toEqual({ HOME: config, CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' });
  });
});

describe('session_summary_get', () => {
  it('returns null for a session without a summary', async () => {
    const rigged = (current = rig());
    expect(await call(rigged, 'session_summary_get', { sessionId: SESSION }), 'no summary').toEqual({ ok: true, value: null });
  });

  it('marks the summary stale after the turns of the record, counted from the Stop hooks of the session', async () => {
    const rigged = (current = rig());
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    for (let turn = 0; turn < SUMMARY_STALE_TURNS - 1; turn += 1) rigged.emit(stop(SESSION));
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).stale, 'two turns after the summary').toBe(false);
    rigged.emit(stop(SESSION));
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).stale, 'the third turn makes it stale').toBe(true);
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).stale, 'a refresh makes it current').toBe(false);
  });

  it('marks the summary stale after the transcript grew by the bytes of the record at a Stop hook', async () => {
    const rigged = (current = rig());
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    writeFileSync(rigged.transcript, 'x'.repeat(60_000));
    rigged.emit(stop(SESSION, rigged.transcript));
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).stale, 'one turn but 60 kB more transcript').toBe(true);
  });

  it('ignores the hook events that do not end a turn, and counts a Stop without a readable transcript', async () => {
    const rigged = (current = rig());
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    for (let index = 0; index < 5; index += 1) rigged.emit({ type: 'session.hook', sessionId: SESSION, hookEvent: 'PostToolUse', payload: {} });
    rigged.emit({ type: 'session.hook', sessionId: SESSION, hookEvent: 'Stop', payload: null });
    rigged.emit(stop(SESSION, join(root, 'does-not-exist.jsonl')));
    expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).stale, 'two Stop hooks only').toBe(false);
  });

  it('forgets the summary of a session that is closed', async () => {
    const rigged = (current = rig());
    await call(rigged, 'session_summarize', { sessionId: SESSION });
    rigged.emit({ type: 'session.closed', sessionId: SESSION });
    expect(await call(rigged, 'session_summary_get', { sessionId: SESSION }), 'the summary went with the session').toEqual({ ok: true, value: null });
  });

  it('cancels a run that goes on when the commands are unregistered, and says when its process has ended and its directory is gone', async () => {
    let seen: SummaryCall | undefined;
    let end: () => void = () => undefined;
    const rigged = (current = rig({
      run: (summaryCall) =>
        new Promise((_resolve, reject) => {
          seen = summaryCall;
          end = () => reject(Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' }));
        }),
    }));
    const running = call(rigged, 'session_summarize', { sessionId: SESSION });
    await vi.waitFor(() => expect(seen, 'the run started').toBeDefined());
    expect(seen?.signal?.aborted, 'the run carries a signal that is not aborted yet').toBe(false);
    let ended = false;
    const unregistered = Promise.resolve(rigged.unregister()).then(() => (ended = true));
    expect(seen?.signal?.aborted, 'the process of the run is told to stop').toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ended, 'the unregister waits for the process').toBe(false);
    end();
    await unregistered;
    expect(existsSync(join(seen!.cwd, '..')), 'the directory of the run is removed').toBe(false);
    const result = await running;
    expect(result.ok ? 'ok' : [result.error.code, result.error.message], 'the run is cancelled').toEqual(['failed', 'The summary run was cancelled.']);
  });

  it('stops listening to the sessions when the commands are unregistered', () => {
    const rigged = (current = rig());
    expect(rigged.listeners.size, 'one listener while registered').toBe(1);
    rigged.unregister();
    expect(rigged.listeners.size, 'none after the unregister').toBe(0);
  });
});

it('keeps turns completed during generation outside the saved summary', async () => {
  const rigged = (current = rig());
  let release!: () => void;
  rigged.gate = new Promise<void>(resolve => { release = resolve; });
  const running = call(rigged, 'session_summarize', { sessionId: SESSION });
  await vi.waitFor(() => expect(rigged.summarizeCalls, 'generation started').toHaveLength(1));
  for (let n = 0; n < SUMMARY_STALE_TURNS; n++) rigged.emit(stop(SESSION));
  release();
  expect(value<SessionSummaryView>(await running).stale, 'turns outside the input make the returned view stale').toBe(true);
  expect(value<SessionSummaryView>(await call(rigged, 'session_summary_get', { sessionId: SESSION })).stale, 'stored counters retain the read time').toBe(true);
});

it.each([false, true])('uses a fork source only without an own transcript (own: %s)', async own => {
  const rigged = (current = rig({ forkFrom: 'source', writeTranscript: own }));
  mkdirSync(dirname(rigged.transcript), { recursive: true });
  writeFileSync(join(dirname(rigged.transcript), 'source.jsonl'), '{}');
  await call(rigged, 'session_summarize', { sessionId: SESSION });
  expect(rigged.summarizeCalls[0]?.transcriptPath.endsWith(`${own ? SESSION : 'source'}.jsonl`), 'own transcript takes precedence over fork source').toBe(true);
});

it('wires persisted turns into the generated summary', async () => {
  const rigged = (current = rig({ run: async () => JSON.stringify({ result: 'Fresh summary' }) }));
  for (let turn = 0; turn < 3; turn++) rigged.emit(stop(SESSION));
  const result = await call(rigged, 'session_summarize', { sessionId: SESSION });
  expect(value<SessionSummaryView>(result).stale, 'generation starts from the persisted turn count').toBe(false);
});


it.each(['request', 'dispose'] as const)('stores nothing when %s cancels a pending summary', async (cancel) => {
  const rigged = (current = rig());
  let release!: () => void;
  rigged.gate = new Promise<void>((resolve) => { release = resolve; });
  const controller = new AbortController();
  const running = rigged.registry.invoke('session_summarize', { sessionId: SESSION }, ui, controller.signal);
  expect(rigged.summarizeCalls).toHaveLength(1);
  if (cancel === 'request') controller.abort();
  else rigged.handlers.dispose?.();
  release();
  expect(await running).toMatchObject({ ok: false, error: { code: 'failed' } });
  expect(new SummaryStore(rigged.db).get(SESSION)).toBeNull();
  expect(rigged.events.filter((event) => event.type === 'session.summary_changed')).toEqual([]);
});

it.each(['request', 'dispose'] as const)('starts no summary after %s cancellation', async (cancel) => {
  const rigged = (current = rig());
  const controller = new AbortController();
  if (cancel === 'request') controller.abort();
  else rigged.handlers.dispose?.();
  const result = await rigged.registry.invoke('session_summarize', { sessionId: SESSION }, ui, controller.signal);
  expect(result).toMatchObject({ ok: false, error: { code: 'failed' } });
  expect(rigged.summarizeCalls).toEqual([]);
  expect(new SummaryStore(rigged.db).get(SESSION)).toBeNull();
});


it('keeps a pending summary out of a session recreated with the same id', async () => {
  const rigged = (current = rig());
  let release!: () => void;
  rigged.gate = new Promise<void>((resolve) => { release = resolve; });
  const running = call(rigged, 'session_summarize', { sessionId: SESSION });
  expect(rigged.summarizeCalls).toHaveLength(1);
  rigged.close();
  rigged.reopen();
  const retry = call(rigged, 'session_summarize', { sessionId: SESSION });
  release();
  expect(await retry).toMatchObject({ ok: false, error: { code: 'failed' } });
  expect(rigged.summarizeCalls).toHaveLength(1);
  expect(await running).toMatchObject({ ok: false, error: { code: 'not_found' } });
  expect(new SummaryStore(rigged.db).get(SESSION)).toBeNull();
  expect(rigged.events.filter((event) => event.type === 'session.summary_changed')).toEqual([]);
  expect(await call(rigged, 'session_summarize', { sessionId: SESSION })).toMatchObject({ ok: true });
});

it('summarizes from the recorded launch directory', async () => {
  const r = (current = rig({ writeTranscript: false }));
  const launch = mkdtempSync(join(root, 'launch-'));
  const transcript = join(launch, 'projects', '-work', `${SESSION}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, '{}\n');
  new TranscriptDirectories(r.db).record(SESSION, launch);
  expect(await call(r, 'session_summarize', { sessionId: SESSION })).toMatchObject({ ok: true });
  expect(r.summarizeCalls[0]?.transcriptPath).toBe(realpathSync(transcript));
});

it('does not fall back from a recorded provider without host transcripts', async () => {
  const r = (current = rig());
  new TranscriptDirectories(r.db).record(SESSION, undefined);
  expect(await call(r, 'session_summarize', { sessionId: SESSION })).toMatchObject({ ok: false, error: { code: 'not_found' } });
});

it('cancels the queued request when its session closes', async () => {
  const r = rig();
  let release!: () => void;
  r.gate = new Promise(resolve => { release = resolve; });
  const result = call(r, 'session_summarize', { sessionId: SESSION });
  await vi.waitFor(() => expect(r.summarizeCalls).toHaveLength(1));
  r.close();
  const aborted = r.summarizeCalls[0]?.signal?.aborted;
  release();
  await result;
  await r.unregister();
  r.db.close();
  expect(aborted).toBe(true);
});
