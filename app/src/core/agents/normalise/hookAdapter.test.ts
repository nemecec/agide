import { describe, expect, it } from 'vitest';
import type { AgentFact } from '../types';
import { HookNormaliser } from './hookAdapter';

const S = 'sess-1';
const T = '2026-11-17T10:00:00.000Z';
const TRANSCRIPT = '/cfg/projects/proj/sess-1.jsonl';
const base = { session_id: S, transcript_path: TRANSCRIPT };

// Payload shapes follow the P13 and P11 hook logs with ids and paths replaced.
const agentToolPre = (toolUseId: string, description: string) => ({ ...base, tool_name: 'Agent', tool_input: { description, prompt: 'p', subagent_type: 'general-purpose' }, tool_use_id: toolUseId });
const subagentStart = (agentId: string) => ({ ...base, agent_id: agentId, agent_type: 'general-purpose' });
const subagentStop = (agentId: string, message = 'ok') => ({ ...base, agent_id: agentId, agent_type: 'general-purpose', agent_transcript_path: `/cfg/projects/proj/sess-1/subagents/agent-${agentId}.jsonl`, last_assistant_message: message });

function run(normaliser: HookNormaliser, events: [string, unknown][]): AgentFact[] {
  return events.flatMap(([name, payload]) => normaliser.handle(S, name, payload, T));
}

describe('HookNormaliser: subagent lifecycle', () => {
  it('starts an agent with the description queued by the Agent tool call and the transcript path of its file', () => {
    const facts = run(new HookNormaliser(), [
      ['PreToolUse', agentToolPre('toolu_1', 'Reply with ok')],
      ['SubagentStart', subagentStart('a1')],
    ]);
    expect(facts, 'one started fact').toEqual([
      {
        kind: 'started',
        ref: { sessionId: S, agentKey: 'a1' },
        at: T,
        agentId: 'a1',
        agentType: 'general-purpose',
        description: 'Reply with ok',
        toolUseId: 'toolu_1',
        transcriptPath: '/cfg/projects/proj/sess-1/subagents/agent-a1.jsonl',
      },
    ]);
  });

  it('links a background launch from the PostToolUse response', () => {
    const facts = run(new HookNormaliser(), [
      ['PostToolUse', { ...agentToolPre('toolu_1', 'Reply with ok'), tool_response: { isAsync: true, status: 'async_launched', agentId: 'a1', description: 'Reply with ok' } }],
    ]);
    expect(facts, 'linked fact').toEqual([{ kind: 'linked', ref: { sessionId: S, agentKey: 'a1' }, agentId: 'a1', toolUseId: 'toolu_1', description: 'Reply with ok' }]);
  });

  it('ends a started agent as completed with basis derived and the closing message as summary', () => {
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStop', subagentStop('a1', 'all done')],
    ]);
    expect(facts.at(-1), 'ended fact').toMatchObject({ kind: 'ended', outcome: 'completed', basis: 'derived', summary: 'all done', transcriptPath: expect.stringContaining('agent-a1.jsonl') });
  });

  it('drops a stop for an agent id that never started (internal agents)', () => {
    expect(run(new HookNormaliser(), [['SubagentStop', subagentStop('internal')]]), 'no facts').toEqual([]);
  });

  it('uses the SubagentHandback message as the summary', () => {
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['PreToolUse', { ...base, agent_id: 'a1', tool_name: 'SubagentHandback', tool_input: { message: 'the report' } }],
      ['SubagentStop', subagentStop('a1', 'closing words')],
    ]);
    expect(facts.at(-1), 'summary from the handback').toMatchObject({ kind: 'ended', summary: 'the report' });
  });

  it('matches parallel starts to queued tool calls in order', () => {
    const facts = run(new HookNormaliser(), [
      ['PreToolUse', agentToolPre('toolu_1', 'first')],
      ['PreToolUse', agentToolPre('toolu_2', 'second')],
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStart', subagentStart('a2')],
    ]);
    expect(facts.map((fact) => (fact.kind === 'started' ? fact.description : '')), 'descriptions in start order').toEqual(['first', 'second']);
  });

  it('refines the outcome from a task-notification prompt with the reported status and token total', () => {
    const prompt = '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>failed</status>\n<summary>Agent "x" failed</summary>\n<usage><subagent_tokens>31365</subagent_tokens></usage>\n</task-notification>';
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStop', subagentStop('a1')],
      ['UserPromptSubmit', { ...base, prompt }],
    ]);
    expect(facts.at(-1), 'reported end').toMatchObject({ kind: 'ended', outcome: 'failed', basis: 'reported', totalTokens: 31365 });
  });

  it('ends agents still open when the session exits as lost, or completed when their metadata says finished', () => {
    const normaliser = new HookNormaliser();
    run(normaliser, [
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStart', subagentStart('a2')],
    ]);
    const facts = normaliser.exited(S, T, (id) => id === 'a2');
    expect(facts.map((f) => (f.kind === 'ended' ? `${f.ref.agentKey}:${f.outcome}:${f.basis}` : f.kind)), 'outcomes').toEqual(['a1:lost:derived', 'a2:completed:derived']);
  });
});

describe('HookNormaliser: approvals', () => {
  const perm = (extra: object = {}) => ({ ...base, tool_name: 'Bash', tool_input: { command: 'ls' }, ...extra });

  it('marks the session, not a guessed agent, for a request without an agent id', () => {
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['PermissionRequest', perm()],
    ]);
    expect(facts.at(-1), 'waiting on main').toMatchObject({ kind: 'waiting', ref: { agentKey: 'main' }, attribution: 'session', toolName: 'Bash' });
  });

  it('attributes a request to the running agent named by agent_id', () => {
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['PermissionRequest', perm({ agent_id: 'a1' })],
    ]);
    expect(facts.at(-1), 'waiting on the agent').toMatchObject({ kind: 'waiting', ref: { agentKey: 'a1' }, attribution: 'exact' });
  });

  it('does not attribute to an agent that is not running', () => {
    const facts = run(new HookNormaliser(), [['PermissionRequest', perm({ agent_id: 'ghost' })]]);
    expect(facts[0], 'falls back to the session').toMatchObject({ ref: { agentKey: 'main' }, attribution: 'session' });
  });

  it('answers the request when the same tool call runs', () => {
    const normaliser = new HookNormaliser();
    const [waiting] = run(normaliser, [['PermissionRequest', perm()]]);
    const answered = run(normaliser, [['PostToolUse', perm({ tool_response: {} })]]);
    expect(answered, 'answered with the request key').toEqual([{ kind: 'answered', ref: { sessionId: S, agentKey: 'main' }, at: T, requestKey: (waiting as { requestKey: string }).requestKey }]);
  });

  it('keeps a request open when another tool call runs', () => {
    const normaliser = new HookNormaliser();
    run(normaliser, [['PermissionRequest', perm()]]);
    expect(run(normaliser, [['PostToolUse', { ...base, tool_name: 'Bash', tool_input: { command: 'pwd' } }]]), 'a different input answers nothing').toEqual([]);
  });

  it('answers only the request of the agent whose call runs when two agents ask for the same call', () => {
    const normaliser = new HookNormaliser();
    const answeredBy = (hookEvent: string, extra: object = {}): string[] =>
      run(normaliser, [[hookEvent, perm(extra)]]).flatMap((fact) => (fact.kind === 'answered' ? [fact.ref.agentKey] : []));
    run(normaliser, [
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStart', subagentStart('a2')],
      ['PermissionRequest', perm({ agent_id: 'a1' })],
    ]);
    expect(answeredBy('PreToolUse', { agent_id: 'a2' }), 'the second agent starts the same call').toEqual([]);
    run(normaliser, [['PermissionRequest', perm({ agent_id: 'a2' })]]);
    expect(answeredBy('PostToolUse', { agent_id: 'a2' }), 'the call of the second agent has run').toEqual(['a2']);
    expect(answeredBy('PostToolUse', { agent_id: 'a1' }), 'the first agent waited until its own call ran').toEqual(['a1']);
  });

  it('matches by the call alone when the request or the call names no agent', () => {
    const answered = (request: object, call: object): string[] => {
      const normaliser = new HookNormaliser();
      run(normaliser, [['SubagentStart', subagentStart('a1')], ['PermissionRequest', perm(request)]]);
      return run(normaliser, [['PostToolUse', perm(call)]]).flatMap((fact) => (fact.kind === 'answered' ? [fact.ref.agentKey] : []));
    };
    expect(answered({ agent_id: 'a1' }, {}), 'a call without an agent id').toEqual(['a1']);
    expect(answered({}, { agent_id: 'a1' }), 'a request without an agent id').toEqual(['main']);
  });

  it('answers every open request on Stop and on the end of a subagent for its own requests', () => {
    const normaliser = new HookNormaliser();
    run(normaliser, [
      ['SubagentStart', subagentStart('a1')],
      ['PermissionRequest', perm({ agent_id: 'a1' })],
      ['PermissionRequest', perm({ tool_input: { command: 'other' } })],
    ]);
    const stop = run(normaliser, [['SubagentStop', subagentStop('a1')]]);
    expect(stop.filter((f) => f.kind === 'answered').map((f) => f.ref.agentKey), 'agent request answered at its stop').toEqual(['a1']);
    expect(run(normaliser, [['Stop', base]]).flatMap((f) => (f.kind === 'answered' ? [f.ref.agentKey] : [])), 'session request answered at Stop').toEqual(['main']);
  });
});

it('drops records with invalid external ids before changing state', () => {
  for (const id of ['../other', 'main', 'session', '', 'a'.repeat(129), 'a/b', 'a\\b', 42]) {
    const normaliser = new HookNormaliser();
    for (const event of ['SubagentStart', 'SubagentStop', 'PreToolUse', 'PostToolUse', 'PermissionRequest']) {
      expect(normaliser.handle(S, event, { ...base, agent_id: id, tool_name: 'Read' }, T)).toEqual([]);
    }
    expect(normaliser.handle(S, 'PostToolUse', { ...base, tool_name: 'Agent', tool_response: { agentId: id } }, T)).toEqual([]);
    expect(normaliser.exited(S, T)).toEqual([]);
  }
});

it('reads the agent id of a result only for the agent tools and treats null as no id', () => {
  const perm = { ...base, tool_name: 'mcp__files__find', tool_input: { q: 'x' } };
  const answered = (events: [string, unknown][]) => {
    const normaliser = new HookNormaliser();
    run(normaliser, [['PermissionRequest', perm]]);
    return run(normaliser, events).map((fact) => fact.kind);
  };
  expect(answered([['PostToolUse', { ...perm, tool_response: { agentId: 'agents/42' } }]]), 'a field of that name in the result of another tool').toEqual(['answered']);
  expect(answered([['PostToolUse', { ...perm, agent_id: null, tool_response: {} }]]), 'a null agent id').toEqual(['answered']);
  expect(run(new HookNormaliser(), [['PostToolUse', { ...agentToolPre('toolu_1', 'work'), tool_response: { agentId: null } }]]), 'a null id in the result of an agent tool links nothing').toEqual([]);
});

it.each(['a1', 'agent_1-A', 'a123456', 'acompact-123456', '12345678-1234-1234-1234-123456789abc'])('retains the CLI agent id %s at start and tool response', (id) => {
  const normaliser = new HookNormaliser();
  expect(run(normaliser, [['SubagentStart', subagentStart(id)]])).toContainEqual(expect.objectContaining({ kind: 'started', agentId: id }));
  expect(run(normaliser, [['PostToolUse', { ...agentToolPre('toolu_1', 'work'), tool_response: { agentId: id } }]])).toContainEqual(expect.objectContaining({ kind: 'linked', agentId: id }));
});

describe('HookNormaliser: an agent that runs again and a call that starts none', () => {
  const summaryOf = (facts: AgentFact[]) => facts.flatMap((fact) => (fact.kind === 'ended' ? [fact.summary] : []));
  const describedAs = (facts: AgentFact[]) => facts.flatMap((fact) => (fact.kind === 'started' ? [fact.description] : []));

  it('takes the summary of a resumed agent from its own run', () => {
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['PreToolUse', { ...base, agent_id: 'a1', tool_name: 'SubagentHandback', tool_input: { message: 'the first report' } }],
      ['SubagentStop', subagentStop('a1', 'closing words')],
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStop', subagentStop('a1', 'the second answer')],
    ]);
    expect(summaryOf(facts)).toEqual(['the first report', 'the second answer']);
  });

  it('gives a queued description to the agent of the call and not to one that resumes before it', () => {
    const facts = run(new HookNormaliser(), [
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStop', subagentStop('a1')],
      ['PreToolUse', agentToolPre('toolu_2', 'second')],
      ['SubagentStart', subagentStart('a1')],
      ['SubagentStart', subagentStart('a2')],
    ]);
    expect(describedAs(facts)).toEqual([undefined, undefined, 'second']);
  });

  it('names the agents after a call that started none by their own calls once one of them has its result', () => {
    const normaliser = new HookNormaliser();
    const facts = run(normaliser, [
      ['PreToolUse', agentToolPre('toolu_1', 'refused')],
      ['PreToolUse', agentToolPre('toolu_2', 'second')],
      ['SubagentStart', subagentStart('a2')],
      ['PostToolUse', { ...agentToolPre('toolu_2', 'second'), tool_response: { agentId: 'a2' } }],
      ['PreToolUse', agentToolPre('toolu_3', 'third')],
      ['SubagentStart', subagentStart('a3')],
    ]);
    expect(describedAs(facts).at(-1), 'the start after it').toBe('third');
    const report = (toolUseId: string) => ({ ...base, prompt: `<task-notification><tool-use-id>${toolUseId}</tool-use-id><status>failed</status></task-notification>` });
    expect(run(normaliser, [['UserPromptSubmit', report('toolu_1')]]), 'the refused call has no agent').toEqual([]);
    expect(run(normaliser, [['UserPromptSubmit', report('toolu_2')]]), 'the report finds the agent of the call').toEqual([expect.objectContaining({ kind: 'ended', ref: { sessionId: S, agentKey: 'a2' }, outcome: 'failed' })]);
  });
});

it('names an agent by its own call when the result of the call comes before the start', () => {
  const normaliser = new HookNormaliser();
  const facts = run(normaliser, [
    ['PreToolUse', agentToolPre('toolu_1', 'first')],
    ['PreToolUse', agentToolPre('toolu_2', 'second')],
    ['PostToolUse', { ...agentToolPre('toolu_2', 'second'), tool_response: { status: 'async_launched', agentId: 'a2' } }],
    ['SubagentStart', subagentStart('a2')],
    ['SubagentStart', subagentStart('a1')],
  ]);
  expect(facts.filter((fact) => fact.kind === 'started')).toEqual([
    expect.objectContaining({ agentId: 'a2', description: 'second', toolUseId: 'toolu_2' }),
    expect.objectContaining({ agentId: 'a1', description: 'first', toolUseId: 'toolu_1' }),
  ]);
});

describe('HookNormaliser: what a session leaves behind', () => {
  const request = { ...base, tool_name: 'Bash', tool_input: { command: 'ls' } };

  it('ends each open agent once and forgets the waiting calls at the exit, so a resumed session starts clean', () => {
    const normaliser = new HookNormaliser();
    run(normaliser, [
      ['SubagentStart', subagentStart('a1')],
      ['PreToolUse', agentToolPre('toolu_1', 'cut off by the exit')],
    ]);
    expect(normaliser.exited(S, T), 'the first process').toHaveLength(1);
    expect(normaliser.exited(S, T), 'the next one has no agents').toEqual([]);
    expect(run(normaliser, [['SubagentStart', subagentStart('a2')]])[0], 'an agent of the next process').not.toHaveProperty('description');
  });

  it.each([
    ['StopFailure', base],
    ['SessionEnd', base],
    ['UserPromptSubmit', { ...base, prompt: 'go on' }],
  ])('answers the open request of the session on %s', (event, payload) => {
    const normaliser = new HookNormaliser();
    run(normaliser, [['PermissionRequest', request]]);
    expect(run(normaliser, [[event, payload]])).toEqual([{ kind: 'answered', ref: { sessionId: S, agentKey: 'main' }, at: T }]);
    expect(run(normaliser, [[event, payload]]), 'answered once').toEqual([]);
  });

  it('changes nothing for a report of an agent it does not know or with a status it does not know', () => {
    const normaliser = new HookNormaliser();
    const report = (id: string, status: string) => ({ ...base, prompt: `<task-notification><task-id>${id}</task-id><status>${status}</status></task-notification>` });
    run(normaliser, [['SubagentStart', subagentStart('a1')], ['PermissionRequest', request]]);
    expect(run(normaliser, [['UserPromptSubmit', report('ghost', 'completed')]]), 'an unknown agent').toEqual([]);
    for (const status of ['paused', 'constructor']) expect(run(normaliser, [['UserPromptSubmit', report('a1', status)]]), `the unknown status ${status}`).toEqual([]);
    expect(normaliser.exited(S, T).map((fact) => fact.kind), 'the request and the agent are open until the exit').toEqual(['answered', 'ended']);
  });

  it('knows no agent and no file of a session after it is forgotten', () => {
    const normaliser = new HookNormaliser();
    run(normaliser, [['SubagentStart', subagentStart('a1')]]);
    normaliser.forget(S);
    expect(normaliser.agentFiles(S, 'a1')).toBeUndefined();
    expect(run(normaliser, [['SubagentStop', subagentStop('a1')]])).toEqual([]);
  });
});

describe('HookNormaliser: background completion before session exit', () => {
  it.each([['completed', 'completed'], ['failed', 'failed'], ['stopped', 'stopped'], ['killed', 'stopped'], ['cancelled', 'stopped']])('ends an agent that is reported as %s as %s and keeps that when the parent exits', (status, outcome) => {
    const normaliser = new HookNormaliser();
    normaliser.handle(S, 'SubagentStart', subagentStart('background'), T);
    const completed = normaliser.handle(S, 'UserPromptSubmit', {
      ...base,
      prompt: `<task-notification><task-id>background</task-id><status>${status}</status></task-notification>`,
    }, T);
    expect(completed).toEqual([expect.objectContaining({ kind: 'ended', outcome, basis: 'reported' })]);
    expect(normaliser.exited(S, T), 'the parent exit cannot replace the reported outcome with lost').toEqual([]);
  });

  it('clears only the completed agent permission request', () => {
    const normaliser = new HookNormaliser();
    for (const agentId of ['finished', 'running']) {
      normaliser.handle(S, 'SubagentStart', subagentStart(agentId), T);
      normaliser.handle(S, 'PermissionRequest', { ...base, agent_id: agentId, tool_name: 'Read', tool_input: { file_path: agentId } }, T);
    }
    const completed = normaliser.handle(S, 'UserPromptSubmit', {
      ...base,
      prompt: '<task-notification><task-id>finished</task-id><status>completed</status></task-notification>',
    }, T);
    expect(completed.map(fact => [fact.kind, 'ref' in fact ? fact.ref.agentKey : undefined])).toEqual([['answered', 'finished'], ['ended', 'finished']]);
    expect(normaliser.exited(S, T).map(fact => [fact.kind, 'ref' in fact ? fact.ref.agentKey : undefined])).toEqual([['answered', 'running'], ['ended', 'running']]);
  });
});

it('cleans descriptions at both hook entry points', () => {
  const normaliser = new HookNormaliser();
  const facts = run(normaliser, [
    ['PreToolUse', agentToolPre('call', 'read\u202Efile\n carefully')],
    ['SubagentStart', subagentStart('clean')],
    ['PostToolUse', { ...agentToolPre('call', 'fallback\u2067text'), tool_response: { agentId: 'clean', description: 'linked\u2067text' } }],
  ]);
  expect(facts.find(fact => fact.kind === 'started')).toMatchObject({ description: 'readfile carefully' });
  expect(facts.find(fact => fact.kind === 'linked')).toMatchObject({ description: 'linkedtext' });
});

it.each(['PreToolUse', 'PostToolUse'])('keeps unknown agents separate until their own %s', (event) => {
  const normaliser = new HookNormaliser();
  const call = { tool_name: 'Read', tool_input: { file_path: 'readme.md' } };
  const ask = (id: string) => normaliser.handle(S, 'PermissionRequest', { ...call, agent_id: id }, T)[0];
  const a = ask('unknown-a');
  const b = ask('unknown-b');
  expect(a, 'unknown agents retain session attribution').toMatchObject({ kind: 'waiting', ref: { agentKey: 'main' }, attribution: 'session' });
  if (a?.kind !== 'waiting' || b?.kind !== 'waiting') throw new Error('expected waiting facts');
  expect(a.requestKey, 'each agent has its own request').not.toBe(b.requestKey);
  for (const [id, request] of [['unknown-a', a], ['unknown-b', b]] as const) {
    expect(normaliser.handle(S, event, { ...call, agent_id: id }, T), 'a run answers only its own request').toEqual([{ kind: 'answered', ref: { sessionId: S, agentKey: 'main' }, at: T, requestKey: request.requestKey }]);
  }
});
