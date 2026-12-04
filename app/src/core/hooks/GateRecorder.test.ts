import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACTION_CLASSES } from '../permissions/classTable';
import { inspectCommand } from '../permissions/inspectCommand';
import type { ActionClassId, OutwardMode } from '../permissions/types';
import { SessionGateRecorder, type SessionGate } from './GateRecorder';

const gate = (outward: Partial<Record<ActionClassId, OutwardMode>> = {}, sessionId = 's1'): SessionGate => ({ schema: 1, sessionId, table: ACTION_CLASSES, outward, allowedHosts: ['github.com'] });
const preToolUse = (tool_name: string, tool_input: unknown, extra: Record<string, unknown> = {}) => ({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode: 'default', tool_name, tool_input, ...extra });

/** Calls of the inspector table (0028 section 2) with the decision each one gets. */
const CALLS: readonly { readonly call: ReturnType<typeof preToolUse>; readonly outward?: Partial<Record<ActionClassId, OutwardMode>>; readonly decision: string; readonly classId?: string }[] = [
  { call: preToolUse('Bash', { command: 'git push origin main' }), decision: 'ask', classId: 'git.push' },
  { call: preToolUse('Bash', { command: 'cd repo && git push' }), decision: 'ask', classId: 'git.push' },
  { call: preToolUse('Bash', { command: 'git push origin main' }), outward: { 'git.push': 'deny' }, decision: 'deny', classId: 'git.push' },
  { call: preToolUse('Read', { file_path: 'a.txt' }), decision: 'none' },
  { call: preToolUse('Bash', { command: 'ls -la' }), decision: 'none' },
];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agide-gate-recorder-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The record the command inspector writes under the `inbox-dir` transport for the same call and gate. */
function fileRecord(call: object, outward: Partial<Record<ActionClassId, OutwardMode>>): unknown {
  const inbox = join(dir, `inbox-${readdirSync(dir).length}`);
  mkdirSync(inbox);
  const gatePath = join(dir, `gate-${readdirSync(dir).length}.json`);
  writeFileSync(gatePath, JSON.stringify({ ...gate(outward), inboxDir: inbox }));
  inspectCommand(gatePath, () => JSON.stringify(call));
  const [file] = readdirSync(inbox);
  return JSON.parse(readFileSync(join(inbox, file!), 'utf8'));
}

describe('SessionGateRecorder', () => {
  it('records each call of the inspector table as the command inspector records it in a file', () => {
    for (const { call, outward = {}, decision, classId } of CALLS) {
      const recorder = new SessionGateRecorder();
      recorder.set('s1', gate(outward));
      const record = recorder.record('s1', call);
      const label = `${call.tool_name} ${JSON.stringify(call.tool_input)} ${JSON.stringify(outward)}`;
      expect(record?.['agide_gate'], `${label}: the decision`).toMatchObject({ decision, ...(classId === undefined ? {} : { classId }) });
      expect(record, `${label}: the same record as the inbox-dir path`).toEqual(fileRecord(call, outward));
    }
  });

  it('replaces an agide_gate field that the payload brings with the app\'s own decision', () => {
    const recorder = new SessionGateRecorder();
    recorder.set('s1', gate());
    const forged = preToolUse('Bash', { command: 'git push origin main' }, { agide_gate: { decision: 'none', classId: 'read' } });
    expect(recorder.record('s1', forged)?.['agide_gate'], 'the forged label is gone').toMatchObject({ decision: 'ask', classId: 'git.push' });
  });

  it('records nothing for another event, a session without a gate and a forgotten session', () => {
    const recorder = new SessionGateRecorder();
    recorder.set('s1', gate());
    expect(recorder.record('s1', { ...preToolUse('Bash', { command: 'git push' }), hook_event_name: 'PostToolUse' }), 'another event').toBeUndefined();
    expect(recorder.record('s2', preToolUse('Bash', { command: 'git push' })), 'no gate for the session').toBeUndefined();
    recorder.forget('s1');
    expect(recorder.record('s1', preToolUse('Bash', { command: 'git push' })), 'forgotten at the end of the session').toBeUndefined();
  });

  it('keeps only a gate written for the same session, and drops the old gate when a launch writes content that is not one', () => {
    const recorder = new SessionGateRecorder();
    recorder.set('s1', gate({}, 's2'));
    expect(recorder.record('s1', preToolUse('Bash', { command: 'git push' })), 'a gate of another session is not taken').toBeUndefined();
    recorder.set('s1', gate({ 'git.push': 'deny' }));
    recorder.set('s1', { schema: 2 });
    expect(recorder.record('s1', preToolUse('Bash', { command: 'git push' })), 'unknown content leaves no stale gate').toBeUndefined();
  });

  it('uses the gate of the latest launch', () => {
    const recorder = new SessionGateRecorder();
    recorder.set('s1', gate());
    recorder.set('s1', gate({ 'git.push': 'deny' }));
    expect(recorder.record('s1', preToolUse('Bash', { command: 'git push' }))?.['agide_gate'], 'the newer outward mode').toMatchObject({ decision: 'deny' });
  });
});
