import { describe, expect, it } from 'vitest';
import { PERMISSION_REQUEST_CLOSED, statusAfterHook, subagentsAfterHook } from './status';

describe('status from hook events', () => {
  it.each([
    ['starting', 'SessionStart', 'idle'],
    ['idle', 'SessionStart', undefined],
    ['busy', 'SessionStart', undefined],
    ['idle', 'UserPromptSubmit', 'busy'],
    ['busy', 'PermissionRequest', 'waiting'],
    ['waiting', 'PostToolUse', 'busy'],
    ['busy', 'PostToolUse', undefined],
    ['busy', 'Stop', 'idle'],
    ['waiting', 'Stop', 'idle'],
    ['busy', 'SubagentStop', undefined],
    ['exited', 'Stop', undefined],
  ] as const)('%s after %s is %s', (current, hook, expected) => {
    expect(statusAfterHook(current, hook), `status after ${hook} in ${current}`).toBe(expected);
  });

  it('returns a waiting session to idle on the close signal of its held request', () => {
    expect(statusAfterHook('waiting', PERMISSION_REQUEST_CLOSED), 'a refusal in the terminal ends the wait').toBe('idle');
  });

  it.each(['busy', 'idle', 'starting', 'exited'] as const)('leaves a %s session as it is on the close signal', (current) => {
    expect(statusAfterHook(current, PERMISSION_REQUEST_CLOSED), `the close signal changes only waiting, not ${current}`).toBeUndefined();
  });

  it('names the close signal outside the hook names of the CLI', () => {
    expect(PERMISSION_REQUEST_CLOSED, 'an app-made name that no CLI hook carries').toMatch(/^agide:/);
  });
});

describe('running subagents from hook events', () => {
  const none: ReadonlySet<string> = new Set();
  const after = (running: ReadonlySet<string>, hook: string, payload: Record<string, unknown>, status: 'idle' | 'busy' | 'exited' = 'busy') => [...subagentsAfterHook(running, status, hook, payload)].sort();

  it('counts a subagent from its SubagentStart to its SubagentStop, by agent id', () => {
    const both = new Set(['a1', 'a2']);
    expect(after(none, 'SubagentStart', { agent_id: 'a1' }), 'after the start').toEqual(['a1']);
    expect(after(new Set(['a1']), 'SubagentStart', { agent_id: 'a2' }), 'a second agent').toEqual(['a1', 'a2']);
    expect(after(both, 'SubagentStop', { agent_id: 'a1' }), 'the other agent still runs').toEqual(['a2']);
    expect(after(both, 'SubagentStop', { agent_id: 'internal' }), 'the stop of an agent that never started, such as an internal agent of the CLI').toEqual(['a1', 'a2']);
    expect(after(none, 'SubagentStart', {}), 'a start without an agent id').toEqual([]);
  });

  it('keeps at the main loop\'s Stop only the subagents that its background_tasks list', () => {
    const running = new Set(['background', 'foreground']);
    const listed = { background_tasks: [{ id: 'background', type: 'subagent', status: 'running' }] };
    expect(after(running, 'Stop', listed), 'the listed background agent stays').toEqual(['background']);
    expect(after(running, 'Stop', { background_tasks: [] }), 'an empty list ends every agent').toEqual([]);
    expect(after(running, 'Stop', {}), 'a Stop without the list keeps every agent').toEqual(['background', 'foreground']);
  });

  it('keeps every subagent at a Stop whose background_tasks hold an entry that is not a subagent by id, such as a workflow', () => {
    const running = new Set(['background', 'workflow-agent']);
    const subagent = { id: 'background', type: 'subagent', status: 'running' };
    const keeps = (entry: unknown, what: string) => expect(after(running, 'Stop', { background_tasks: [subagent, entry] }), what).toEqual(['background', 'workflow-agent']);
    keeps({ id: 'w37cg5cbs', type: 'local_workflow', status: 'running' }, 'a workflow entry with an id');
    keeps({ task_id: 'w37cg5cbs', task_type: 'local_workflow' }, 'a workflow entry in the shape of the stream-json probe');
    keeps({ id: 'k97fea5m7', type: 'MCP task', status: 'running' }, 'an MCP task');
    keeps({ id: 'untyped', status: 'running' }, 'an entry without a type');
    keeps({ type: 'subagent', status: 'running' }, 'a subagent entry without an id');
    keeps('w37cg5cbs', 'an entry that is no object');
    keeps(null, 'a null entry');
    expect(after(running, 'Stop', { background_tasks: [subagent, { ...subagent, id: 'other' }] }), 'a list of subagent entries only still ends the agents it leaves out').toEqual(['background']);
  });

  it('ignores a late hook of an exited session and the other events', () => {
    expect(after(none, 'SubagentStart', { agent_id: 'late' }, 'exited'), 'a start after the exit').toEqual([]);
    expect(after(new Set(['a1']), 'PostToolUse', { agent_id: 'a1' }), 'a tool call of the agent').toEqual(['a1']);
  });
});

it('a shell keeps no stale subagent and unknown task types keep the state', () => {
  const running = new Set(['a']);
  expect(subagentsAfterHook(running, 'idle', 'Stop', { background_tasks: [{ type: 'shell', id: 'sh' }] })).toEqual(new Set());
  expect(subagentsAfterHook(running, 'idle', 'Stop', { background_tasks: [{ type: 'unknown', id: 'x' }] })).toEqual(running);
});
