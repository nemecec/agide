import { describe, expect, it } from 'vitest';
import { ACTION_CLASSES } from './classTable';
import { DefaultPolicyBuilder } from './policyBuilder';
import { ToolCallInspector } from './inspector';
import type { ActionClassId, GateFile, OutwardMode } from './types';

const gate = (outward: Partial<Record<ActionClassId, OutwardMode>> = {}): GateFile => ({ schema: 1, sessionId: 's1', table: ACTION_CLASSES, outward, allowedHosts: [], inboxDir: '/inbox' });
const call = { hook_event_name: 'PreToolUse', session_id: 's1', permission_mode: 'auto', tool_name: 'mcp__app__assistant_launch', tool_input: { swarmId: 'sw1' } } as const;

describe('assistant.launch class', () => {
  it('asks the user for every assistant_launch call from a session', () => {
    expect(new ToolCallInspector().inspect(call, gate()), 'assistant_launch is held for approval by default').toMatchObject({ decision: 'ask', classId: 'assistant.launch' });
  });

  it('defaults to approval without a hard floor', () => {
    const row = ACTION_CLASSES.find((candidate) => candidate.id === 'assistant.launch');
    expect(row?.hardFloor, 'profile may loosen the class').toBeUndefined();
    expect(row, 'the class table lists assistant.launch').toMatchObject({ defaultMode: 'approve', askRules: ['mcp__app__assistant_launch'] });
  });

  it('writes the ask rule into the launch policy', () => {
    const settings = { network: { bashSandbox: false, allow: [], deny: [] } } as never;
    const policy = new DefaultPolicyBuilder().build({ settings, table: ACTION_CLASSES, capabilities: { network: 'none' } } as never);
    expect(policy.ask, 'the ask rule of the merge tool is in the launch policy').toContain('mcp__app__assistant_launch');
  });
});

it('honours allow and deny without changing agent starts', () => {
  const inspector = new ToolCallInspector();
  expect(inspector.inspect(call, gate({ 'assistant.launch': 'allow' })), 'explicit allow').toMatchObject({ decision: 'none' });
  expect(inspector.inspect(call, gate({ 'assistant.launch': 'deny' })), 'explicit deny').toMatchObject({ decision: 'deny' });
  expect(inspector.inspect({ ...call, tool_name: 'mcp__app__task_start' }, gate({ 'assistant.launch': 'allow' })), 'task start class independent').toMatchObject({ decision: 'ask', classId: 'app.agent_start' });
});
