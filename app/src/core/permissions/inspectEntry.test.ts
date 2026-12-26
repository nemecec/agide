import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTION_CLASSES } from './classTable';

const stdin = vi.hoisted(() => ({ text: '' }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readFileSync: (path: unknown, ...rest: unknown[]) => (path === 0 ? stdin.text : (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)) };
});

let dir: string;
let gatePath: string;
let printed: string[];
const argv = process.argv;

beforeEach(() => {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), 'agide-inspect-entry-'));
  mkdirSync(join(dir, 'inbox'));
  gatePath = join(dir, 'gate.json');
  writeFileSync(gatePath, JSON.stringify({ schema: 1, sessionId: 's1', table: ACTION_CLASSES, outward: {}, allowedHosts: [], inboxDir: join(dir, 'inbox') }));
  printed = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    printed.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  process.argv = argv;
  process.exitCode = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function run(gate: string | undefined, text: string): Promise<void> {
  process.argv = ['node', 'inspect.js', ...(gate === undefined ? [] : [gate])];
  stdin.text = text;
  await import('./inspectEntry');
}
const push = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', permission_mode: 'auto', tool_name: 'Bash', tool_input: { command: 'git push' } });

describe('the entry of the PreToolUse hook command', () => {
  it('prints the decision on the payload from standard input and records it', async () => {
    await run(gatePath, push);
    expect(JSON.parse(printed.join('')), 'the hook output').toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
    expect(readdirSync(join(dir, 'inbox')), 'one record').toHaveLength(1);
  });

  it('prints the decision when the inbox directory is gone', async () => {
    rmSync(join(dir, 'inbox'), { recursive: true });
    await run(gatePath, push);
    expect(JSON.parse(printed.join('')), 'the hook output').toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
  });

  it('prints nothing for a call the mode decides', async () => {
    await run(gatePath, JSON.stringify({ ...JSON.parse(push), tool_name: 'Read', tool_input: {} }));
    expect(printed, 'no output').toEqual([]);
  });

  it.each([
    ['without a gate path', undefined, push],
    ['with a gate file that is missing', '/nonexistent/gate.json', push],
    ['with a payload that is not JSON', 'gate', '{"hook_event_name"'],
    ['with an empty payload', 'gate', ''],
  ])('%s leaves the call to the mode and the ask rules, and exits with 0', async (_name, gate, text) => {
    process.exitCode = undefined;
    await run(gate === 'gate' ? gatePath : gate, text);
    expect(printed, 'no output').toEqual([]);
    expect(process.exitCode ?? 0, 'the exit code').toBe(0);
  });
});
