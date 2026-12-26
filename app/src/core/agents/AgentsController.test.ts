import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, appendFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LaunchPath, SessionEvent, SessionInfo } from '../session/types';
import { UsageEngine } from '../usage/UsageEngine';
import { transcriptMetaFinished } from './transcriptFiles';
import { repairAfterRestart } from './restore';
import { AgentsController } from './AgentsController';
import { InMemoryAgentStore } from './InMemoryAgentStore';
import type { AgentOutcome } from './types';

const session = (id: string): SessionInfo => ({ id, folderId: 'f', title: 't', cwd: '/w', launchPath: 'pty', permissionMode: 'default', status: 'idle', createdAt: '2026-11-17T10:00:00.000Z' });

let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function setup(outcomeOf?: (path: string) => AgentOutcome, maxAppStarted = 4, linked = false) {
  root = mkdtempSync(join(tmpdir(), 'agents-controller-'));
  const config = linked ? join(root, 'alias') : root;
  if (linked) symlinkSync(root, config);
  const transcript = join(config, 'projects', 'p', 's1.jsonl');
  const subagents = join(config, 'projects', 'p', 's1', 'subagents');
  mkdirSync(subagents, { recursive: true });
  writeFileSync(transcript, '');
  const clock = { now: Date.parse('2026-11-17T10:00:00.000Z') };
  const store = new InMemoryAgentStore(() => clock.now);
  const usage = new UsageEngine({ now: () => clock.now, windowMinutes: () => 5 });
  const archived: string[] = [];
  const exited: (string | undefined)[] = [];
  const launchPaths = new Map<string, LaunchPath>();
  const controller = new AgentsController({
    transcriptRoots: () => [join(config, 'projects')],
    store,
    usage,
    now: () => clock.now,
    eventsDirOf: (id) => join(root as string, 'events', id),
    maxAppStarted: () => maxAppStarted,
    launchPathOf: (id) => launchPaths.get(id),
    ...(outcomeOf === undefined ? {} : { outcomeOf }),
    onAgentEnded: (record) => archived.push(record.ref.agentKey),
    onSessionExited: (_id, path) => exited.push(path),
  });
  const hook = (hookEvent: string, payload: object): void =>
    controller.handleSession({ type: 'session.hook', sessionId: 's1', hookEvent, payload: { session_id: 's1', transcript_path: transcript, ...payload } } as SessionEvent);
  return { controller, store, usage, hook, archived, exited, transcript, subagents, clock, launchPaths };
}

const line = (id: string, input: number) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', usage: { input_tokens: input, output_tokens: 1 } } });

describe('AgentsController over session hooks', () => {
  it('shows a subagent from SubagentStart to SubagentStop and hands the ended record to the archive', () => {
    const { hook, store, archived } = setup();
    hook('SubagentStart', { agent_id: 'a1', agent_type: 'general-purpose' });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' })?.state, 'running').toBe('running');
    hook('SubagentStop', { agent_id: 'a1', last_assistant_message: 'ok', agent_transcript_path: '/nowhere/agent-a1.jsonl' });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' }), 'done, derived').toMatchObject({ state: 'done', outcome: 'completed', outcomeBasis: 'derived', summary: 'ok' });
    expect(archived, 'archive called once').toEqual(['a1']);
  });

  it('turns an interrupted agent into stopped through the transcript check', () => {
    const { hook, store } = setup(() => 'stopped');
    hook('SubagentStart', { agent_id: 'a1' });
    hook('SubagentStop', { agent_id: 'a1', agent_transcript_path: '/x/agent-a1.jsonl' });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' }), 'stopped outcome, derived').toMatchObject({ state: 'done', outcome: 'stopped', outcomeBasis: 'derived' });
  });

  it('counts the lines of the agent transcript when it stops, once per message id', () => {
    const { hook, store, usage, subagents } = setup();
    hook('SubagentStart', { agent_id: 'a1' });
    writeFileSync(join(subagents, 'agent-a1.jsonl'), `${line('m1', 100)}\n${line('m1', 100)}\n${line('m2', 50)}\n`);
    hook('SubagentStop', { agent_id: 'a1', agent_transcript_path: join(subagents, 'agent-a1.jsonl') });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' })?.tokens.input, 'agent record').toBe(150);
    expect(usage.sessionTotals('s1')?.tokens.input, 'session total').toBe(150);
  });

  it('marks the session leaf for an approval without an agent and clears it when the tool runs', () => {
    const { hook, store } = setup();
    hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(store.waitingSessions(), 'waiting').toEqual(['s1']);
    hook('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: {} });
    expect(store.waitingSessions(), 'answered').toEqual([]);
  });

  it('ends agents still open when the process exits and reports the transcript for the last copy', () => {
    const { controller, hook, store, archived, exited, transcript } = setup();
    hook('SubagentStart', { agent_id: 'a1' });
    controller.handleSession({ type: 'session.exited', session: session('s1'), exitCode: 0, signal: null });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' }), 'lost').toMatchObject({ state: 'failed', outcome: 'lost' });
    expect(archived, 'the lost agent is handed to the copy too').toEqual(['a1']);
    expect(exited, 'main transcript passed on').toEqual([transcript]);
  });

  it('copies the transcript of a background agent whose end only its task report tells, and keeps that end at the exit', () => {
    const { controller, hook, store, archived, subagents } = setup();
    hook('SubagentStart', { agent_id: 'a1' });
    writeFileSync(join(subagents, 'agent-a1.jsonl'), `${line('m1', 100)}\n`);
    hook('UserPromptSubmit', { prompt: '<task-notification><task-id>a1</task-id><status>stopped</status></task-notification>' });
    expect(archived, 'handed to the copy at the report').toEqual(['a1']);
    expect(store.get({ sessionId: 's1', agentKey: 'a1' })?.tokens.input, 'its last lines are counted').toBe(100);
    controller.handleSession({ type: 'session.exited', session: session('s1'), exitCode: 0, signal: null });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' }), 'the reported end').toMatchObject({ state: 'done', outcome: 'stopped', outcomeBasis: 'reported' });
    expect(archived, 'the exit ends nothing').toEqual(['a1']);
  });

  it('reads the transcript to its end at the exit and not after it', () => {
    const { controller, hook, usage, transcript } = setup();
    hook('SessionStart', {});
    writeFileSync(transcript, `${line('m1', 100)}\n`);
    controller.handleSession({ type: 'session.exited', session: session('s1'), exitCode: 0, signal: null });
    expect(usage.sessionTotals('s1')?.tokens.input, 'the lines before the exit').toBe(100);
    writeFileSync(transcript, `${line('m1', 100)}\n${line('m2', 50)}\n`);
    controller.tick();
    expect(usage.sessionTotals('s1')?.tokens.input, 'no poll after the exit').toBe(100);
  });

  it('reads the transcript of a resumed session before its first hook, each message once', () => {
    const { controller, hook, usage, transcript } = setup();
    hook('SessionStart', {});
    writeFileSync(transcript, `${line('m1', 100)}\n`);
    controller.handleSession({ type: 'session.exited', session: session('s1'), exitCode: 0, signal: null });
    controller.handleSession({ type: 'session.status_changed', previous: 'exited', session: session('s1') });
    writeFileSync(transcript, `${line('m1', 100)}\n${line('m2', 50)}\n`);
    controller.tick();
    expect(usage.sessionTotals('s1')?.tokens.input).toBe(150);
  });

  it('forgets the transcript and the agents of a closed session', () => {
    const { controller, hook, store, transcript } = setup();
    hook('SubagentStart', { agent_id: 'a1' });
    expect(controller.transcriptOf('s1')).toBe(transcript);
    controller.handleSession({ type: 'session.closed', sessionId: 's1' } as SessionEvent);
    expect(controller.transcriptOf('s1'), 'no path').toBeUndefined();
    hook('SubagentStop', { agent_id: 'a1' });
    expect(store.get({ sessionId: 's1', agentKey: 'a1' })?.state, 'a stop with no start is dropped').toBe('running');
  });

  it('polls an adopted session only after resume', () => {
    const { controller, usage } = setup();
    const info = session('s1');
    const dir = join(root!, 'events', info.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 0.4 } }));
    controller.handleSession({ type: 'session.created', session: { ...info, status: 'exited' } });
    writeFileSync(join(dir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 0.45 } }));
    controller.tick();
    expect(usage.sessionTotals(info.id)?.costUsd, 'a snapshot written before the resume is not read').toBeUndefined();
    controller.handleSession({ type: 'session.status_changed', previous: 'exited', session: { ...info, status: 'starting' } });
    writeFileSync(join(dir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 0.5 } }));
    controller.tick();
    expect(usage.sessionTotals(info.id)?.costUsd, 'only a fresh post-resume snapshot counts').toBe(0.5);
  });

  it('reads the status snapshot of a launched session into the session cost and plan', () => {
    const { controller, usage, clock } = setup();
    controller.handleSession({ type: 'session.created', session: session('s1') });
    const dir = join(root as string, 'events', 's1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 0.4 }, rate_limits: { five_hour: { used_percentage: 12, resets_at: Math.floor(clock.now / 1000) + 3600 } } }));
    controller.tick();
    expect(usage.sessionTotals('s1'), 'cost from the status line').toMatchObject({ costUsd: 0.4, basis: 'status-line' });
    expect(usage.plan()[0], 'plan window').toMatchObject({ window: 'five_hour', usedPercentage: 12 });
  });
});

describe('AgentsController over stream-json', () => {
  it('starts an app-started row, applies stream messages and refuses a start at the cap', () => {
    const { controller, store } = setup(undefined, 1);
    expect(controller.beginAppStarted('p1'), 'first start').toEqual({ ok: true });
    expect(store.get({ sessionId: 'p1', agentKey: 'session' })?.origin, 'app-started row').toBe('app-started');
    controller.streamMessage('p1', { type: 'system', subtype: 'task_started', task_id: 'sub1', description: 'inner', task_type: 'local_agent' });
    expect(store.get({ sessionId: 'p1', agentKey: 'sub1' })?.state, 'its subagent').toBe('running');
    expect(controller.beginAppStarted('p2'), 'cap reached').toEqual({ ok: false, reason: 'cap', running: 1, cap: 1 });
    controller.streamExited('p1');
    expect(store.get({ sessionId: 'p1', agentKey: 'session' })?.state, 'process ended').toBe('done');
    expect(controller.beginAppStarted('p2'), 'room again').toEqual({ ok: true });
  });

  it('counts an app-started agent that waits for an approval against the cap', () => {
    const { controller, store } = setup(undefined, 1);
    controller.beginAppStarted('p1');
    controller.streamMessage('p1', { type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: {} } });
    expect(store.get({ sessionId: 'p1', agentKey: 'session' })?.state).toBe('waiting');
    expect(controller.beginAppStarted('p2')).toEqual({ ok: false, reason: 'cap', running: 1, cap: 1 });
    controller.streamResponse('p1', 'r1', 'allow');
    expect(store.get({ sessionId: 'p1', agentKey: 'session' })?.state, 'answered').toBe('running');
  });

  it('takes no message of a process that exited', () => {
    const { controller, store, usage } = setup();
    controller.beginAppStarted('p1');
    controller.streamExited('p1', { stopped: true });
    controller.streamMessage('p1', { type: 'system', subtype: 'task_started', task_id: 'late', task_type: 'local_agent' });
    controller.streamMessage('p1', { type: 'result', total_cost_usd: 0.02 });
    expect(store.list().map((record) => [record.ref.agentKey, record.outcome]), 'the row of the process only').toEqual([['session', 'stopped']]);
    expect(usage.sessionTotals('p1')?.costUsd).toBeUndefined();
  });

  it('applies the session cost of a result to the usage engine', () => {
    const { controller, usage } = setup();
    controller.beginAppStarted('p1');
    controller.streamMessage('p1', { type: 'result', total_cost_usd: 0.02 });
    expect(usage.sessionTotals('p1'), 'result cost').toMatchObject({ costUsd: 0.02, basis: 'result' });
  });

  it('adds the cost of a resumed process to what the earlier process reported', () => {
    const { controller, usage } = setup();
    controller.trackAppStarted('p1');
    controller.streamMessage('p1', { type: 'result', total_cost_usd: 0.8 });
    controller.streamExited('p1');
    controller.trackAppStarted('p1');
    controller.streamMessage('p1', { type: 'result', total_cost_usd: 0.05 });
    expect(usage.sessionTotals('p1')?.costUsd, 'the cost of both processes').toBeCloseTo(0.85, 9);
  });

  it('tracks an app-started agent whose starter already holds its slot, even at the cap', () => {
    const { controller, store } = setup(undefined, 1);
    controller.beginAppStarted('p1');
    controller.trackAppStarted('p2', { description: 'swarm agent' });
    expect(store.get({ sessionId: 'p2', agentKey: 'session' }), 'a running app-started row').toMatchObject({ origin: 'app-started', state: 'running' });
  });

  it('reads a stream-json session through the stream adapter only, keeping its transcript path for the copy at exit', () => {
    const { controller, store, usage, transcript, exited, launchPaths } = setup();
    launchPaths.set('p1', 'stream-json');
    const info = { ...session('p1'), launchPath: 'stream-json' } as const;
    controller.handleSession({ type: 'session.created', session: info });
    controller.trackAppStarted('p1');
    writeFileSync(transcript, `${line('m1', 100)}\n`);
    controller.handleSession({ type: 'session.hook', sessionId: 'p1', hookEvent: 'SessionStart', payload: { session_id: 'p1', transcript_path: transcript } });
    controller.handleSession({ type: 'session.hook', sessionId: 'p1', hookEvent: 'SubagentStart', payload: { session_id: 'p1', agent_id: 'a1' } });
    controller.streamMessage('p1', JSON.parse(line('m1', 100)));
    controller.tick();
    controller.handleSession({ type: 'session.exited', session: info, exitCode: 0, signal: null });
    expect(store.get({ sessionId: 'p1', agentKey: 'a1' }), 'no agent record from a hook').toBeUndefined();
    expect(usage.sessionTotals('p1')?.tokens.input, 'the message counted once, from the stream').toBe(100);
    expect(exited, 'the transcript from the hooks is handed on for the copy').toEqual([transcript]);
  });

  it('treats a stream-json session it never saw created, such as one resumed after an app restart, the same way', () => {
    const { controller, store, usage, transcript, launchPaths } = setup();
    launchPaths.set('p1', 'stream-json');
    controller.trackAppStarted('p1', { priorCostUsd: 0.8 });
    writeFileSync(transcript, `${line('m1', 100)}\n`);
    controller.handleSession({ type: 'session.status_changed', session: { ...session('p1'), launchPath: 'stream-json' }, previous: 'exited' });
    controller.handleSession({ type: 'session.hook', sessionId: 'p1', hookEvent: 'SessionStart', payload: { session_id: 'p1', transcript_path: transcript } });
    controller.streamMessage('p1', JSON.parse(line('m1', 100)));
    controller.streamMessage('p1', { type: 'result', total_cost_usd: 0.05 });
    controller.tick();
    expect(store.get({ sessionId: 'p1', agentKey: 'main' }), 'no session-started row').toBeUndefined();
    expect(usage.sessionTotals('p1')?.tokens.input, 'counted once').toBe(100);
    expect(usage.sessionTotals('p1')?.costUsd, 'the cost the starter knew plus the new process').toBeCloseTo(0.85, 9);
  });
});

it.each(['pty', 'stream-json'] as const)('keeps the %s transcript available on resume until the next hook', launchPath => {
  const { controller, hook, transcript, launchPaths } = setup();
  const id = 's1';
  launchPaths.set(id, launchPath);
  const info = { ...session(id), launchPath };
  hook('SessionStart', {});
  controller.handleSession({ type: 'session.exited', session: { ...info, status: 'exited' }, exitCode: 0, signal: null });
  controller.handleSession({ type: 'session.status_changed', previous: 'exited', session: { ...info, status: 'starting' } });
  expect(controller.transcriptOf(id)).toBe(transcript);
  const current = join(transcript, '..', 'current.jsonl');
  hook('SessionStart', { transcript_path: current });
  expect(controller.transcriptOf(id)).toBe(current);
});


it('repairs and completes agents through a linked configuration directory', () => {
  const { controller, hook, store, subagents } = setup(undefined, 4, true);
  hook('SubagentStart', { agent_id: 'a1' });
  writeFileSync(join(subagents, 'agent-a1.meta.json'), '{"finished":true}');
  controller.handleSession({ type: 'session.exited', session: session('s1'), exitCode: 0, signal: null });
  expect(store.get({ sessionId: 's1', agentKey: 'a1' })?.outcome).toBe('completed');
  hook('SubagentStart', { agent_id: 'a2' });
  writeFileSync(join(subagents, 'agent-a2.meta.json'), '{"finished":true}');
  store.apply({ kind: 'linked', ref: { sessionId: 's1', agentKey: 'a2' }, transcriptPath: join(subagents, 'agent-a2.jsonl') });
  repairAfterRestart(store, new Date().toISOString(), record => record.transcriptPath !== undefined && transcriptMetaFinished(record.transcriptPath, [join(root!, 'alias', 'projects')]));
  expect(store.get({ sessionId: 's1', agentKey: 'a2' })?.outcome).toBe('completed');
  hook('SubagentStart', { agent_id: 'a3' });
  writeFileSync(join(subagents, 'agent-a3.jsonl'), JSON.stringify({ type: 'user', message: { content: '[Request interrupted by user]' } }) + '\n');
  hook('SubagentStop', { agent_id: 'a3', agent_transcript_path: join(subagents, 'agent-a3.jsonl') });
  expect(store.get({ sessionId: 's1', agentKey: 'a3' })?.outcome).toBe('stopped');
});
it('stops polling failed launches while preserving the explicit exit final read', () => {
  const { controller, usage, hook, transcript } = setup();
  hook('SessionStart', {});
  writeFileSync(transcript, line('final', 9) + '\n');
  controller.handleSession({ type: 'session.status_changed', session: { ...session('s1'), status: 'exited' }, previous: 'idle' } as SessionEvent);
  controller.handleSession({ type: 'session.exited', session: { ...session('s1'), status: 'exited' }, exitCode: 0 } as SessionEvent);
  expect(usage.sessionTotals('s1')?.tokens.input, 'final read occurs before watcher removal').toBe(9);
  const failed = new AgentsController({ store: new InMemoryAgentStore(), usage, now: Date.now, eventsDirOf: () => '/missing', maxAppStarted: () => 4, runs: () => false });
  failed.handleSession({ type: 'session.hook', sessionId: 'failed', hookEvent: 'SessionStart', payload: { transcript_path: transcript } } as SessionEvent);
  failed.tick();
  expect(usage.sessionTotals('failed'), 'failed launch is not polled').toBeUndefined();
});

it.each(['new', 'same folder', 'other folder', 'fork', 'late hook', 'changed path', 'crash'] as const)(
  'attributes exit cost across the %s launch order', kind => {
    const { controller, usage, transcript } = setup();
    const cost = (value: number) => JSON.stringify({ type: 'cost-state', totalCostUSD: value }) + '\n';
    const event = (id: string, path: string) => controller.handleSession({ type: 'session.hook', sessionId: id, hookEvent: 'SessionStart', payload: { transcript_path: path } } as SessionEvent);
    const resumed = ['same folder', 'other folder', 'fork', 'crash'].includes(kind);
    if (resumed) {
      controller.prepareProcess('s1', [transcript]);
      writeFileSync(transcript, cost(1)); event('s1', transcript);
      if (kind !== 'crash') controller.handleSession({ type: 'session.exited', session: { ...session('s1'), status: 'exited' }, exitCode: 0 } as SessionEvent);
    }
    let path = transcript;
    const id = kind === 'fork' ? 's2' : 's1';
    if (kind === 'other folder' || kind === 'fork') {
      const folder = join(root!, 'projects', 'next'); mkdirSync(folder);
      path = join(folder, id + '.jsonl'); copyFileSync(transcript, path);
    }
    const known = kind === 'late hook' || kind === 'changed path' ? [] : [path];
    controller.prepareProcess(id, known);
    if (resumed && kind !== 'fork') controller.handleSession({ type: 'session.status_changed', previous: 'exited', session: { ...session(id), status: 'starting' } });
    if (kind === 'changed path') event(id, transcript + '.missing');
    appendFileSync(path, cost(2));
    if (kind !== 'same folder' && kind !== 'other folder') event(id, path);
    controller.handleSession({ type: 'session.exited', session: { ...session(id), status: 'exited' }, exitCode: 0 } as SessionEvent);
    expect(usage.sessionTotals(id), 'the current cumulative cost counts once').toMatchObject({ costUsd: 2, final: true });
  },
);
