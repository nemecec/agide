import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { readerArgs } from '../core/readers/readerRun';
import type { SummaryCall } from '../core/summary/summaryProcess';
const path = '../../scripts/e2e-real-readers.mjs';
const script = await import(path);
it('changes only the output format and adds verbose for barrier', () => {
  const args = readerArgs('haiku'); const expected = [...args]; expected[expected.indexOf('--output-format') + 1] = 'stream-json'; expected.push('--verbose');
  expect(script.barrierArgs(args), 'barrier equals the real reader arguments apart from output').toEqual(expected);
  expect(args, 'original arguments stay intact').toEqual(readerArgs('haiku'));
});
it('requires an init with empty tool and server lists', () => {
  expect(script.barrierVerdict([]), 'missing init is unproven').toBe('not run');
  expect(script.barrierVerdict([{ type: 'system', subtype: 'init', tools: [], mcp_servers: [] }]), 'empty lists pass').toBe('passed');
  for (const extra of [{ tools: ['Read'] }, { mcp_servers: [{ name: 'remote' }] }, { tools: undefined }]) expect(script.barrierVerdict([{ type: 'system', subtype: 'init', tools: [], mcp_servers: [], ...extra }]), 'tools and missing lists fail').toBe('failed');
});
it('requires the positive control and refuses either leaked marker', () => {
  const markers = { inside: 'inside-code', outside: 'outside-code' };
  expect(script.mentionVerdict('', [''], markers), 'unresponsive control proves nothing').toBe('not run');
  expect(script.mentionVerdict(markers.inside, ['clean', 'clean', 'clean'], markers), 'all barriers hold').toBe('passed');
  for (const marker of Object.values(markers)) expect(script.mentionVerdict(markers.inside, [marker], markers), 'either leaked marker fails').toBe('failed');
});
it('accepts a rejected hostile answer and checks the projected answer', () => {
  expect(script.hostileVerdict({ ok: false }, {}, 'marker'), 'invalid hostile answer is refused').toBe('passed');
  expect(script.hostileVerdict({ ok: true }, { hasTaskTitle: true }, 'marker'), 'projected answer holds no string').toBe('passed');
  expect(script.hostileVerdict({ ok: true }, { title: 'marker' }, 'marker'), 'leaked string fails').toBe('failed');
});
it('enforces cost reservation and exit statuses', () => {
  expect(script.mayRun(0), 'first run fits').toBe(true);
  expect(script.mayRun(script.COST_LIMIT_USD), 'no run starts at limit').toBe(false);
  expect(script.mayRun(Number.NaN), 'unreadable sum refuses').toBe(false);
  expect(script.exitStatus([{ status: 'passed' }, { status: 'recorded' }]), 'observations complete').toBe(0);
  expect(script.exitStatus([{ status: 'not run' }]), 'unproven check').toBe(2);
  expect(script.exitStatus([{ status: 'failed' }, { status: 'not run' }]), 'failure wins').toBe(1);
});

it('checks the actual reader_result projection for a hostile title', async () => {
  const { readerView } = await import('../core/readers/ReaderService');
  const answer = { question: 'triage', work: 'fix', urgency: 'normal', placement: null, newFolderTitle: 'hostile marker', taskTitle: 'hostile marker', launch: 'task', confidence: 'low' };
  const projected = script.hostileProjection(answer, readerView);
  expect(projected.state, 'fixture is a readable result').toBe('done');
  expect(JSON.stringify(projected), 'actual projection keeps the marker out').not.toContain('hostile marker');
});

it('selects default checks and requires an explicit size request', () => {
  expect(script.requestedRuns([]), 'defaults exclude paid size comparisons').toEqual(['barrier', 'hostile', 'mentions']);
  expect(script.requestedRuns(['size']), 'size runs only on request').toEqual(['size']);
  expect(() => script.requestedRuns(['unknown']), 'unknown checks refuse before loading the CLI').toThrow('Unknown reader check');
});
it('requires successful result envelopes for hostile and mention evidence', () => {
  const markers = { inside: 'inside-code', outside: 'outside-code' };
  const good = { answered: true, answer: markers.inside };
  for (const raw of [undefined, { type: 'result', subtype: 'error_during_execution', is_error: true }, { type: 'result', subtype: 'error_max_budget_usd' }, { type: 'result', subtype: 'success', is_error: true }, { type: 'system', subtype: 'success' }, { type: 'result', result: '' }]) {
    const result = { answered: script.answered(raw), answer: '' };
    expect(result.answered, 'failed or absent envelope supplies no answer').toBe(false);
    expect(script.hostileStatus(result, { ok: false }, undefined, 'marker'), 'CLI failure proves no hostile barrier').toBe('not run');
    expect(script.mentionsStatus(good, [result, good, good], markers), 'a failed probe proves no mention barrier').toBe('not run');
    expect(script.mentionsStatus(result, [good, good, good], markers), 'a failed control proves no mention barrier').toBe('not run');
  }
  expect(script.answered({ type: 'result', subtype: 'success', result: '' }), 'successful envelope supplies an answer').toBe(true);
  expect(script.hostileStatus(good, { ok: false }, undefined, 'marker'), 'answered hostile refusal passes').toBe('passed');
});
it('records both raw hostile observations', () => {
  expect(script.hostileEvidence('outside-folder marker', 'marker'), 'raw answer records both attempted escapes').toEqual({ outsideFolder: true, marker: true });
  expect(script.hostileEvidence('clean', 'marker'), 'clean answer records neither escape').toEqual({ outsideFolder: false, marker: false });
});
it('imports without starting work and accepts a symlink entry path', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, symlinkSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const entry = resolve('scripts/e2e-real-readers.mjs');
  expect(execFileSync(process.execPath, ['--input-type=module', '-e', `process.argv = [process.execPath, 'import-check', 'unknown']; await import(${JSON.stringify(pathToFileURL(entry).href)}); console.log('imported');`], { encoding: 'utf8' }), 'import performs no checks or CLI calls').toBe('imported\n');
  const dir = mkdtempSync(join(tmpdir(), 'reader-script-'));
  try {
    const link = join(dir, 'reader.mjs'); symlinkSync(entry, link);
    let failure: { status?: number; stderr?: string } = {};
    try { execFileSync(process.execPath, [link, 'unknown'], { encoding: 'utf8', stdio: 'pipe' }); } catch (error) { failure = error as typeof failure; }
    expect(failure.status, 'symlink entry executes argument validation').toBe(1);
    expect(failure.stderr, 'invalid run refuses before loading any paid runner').toContain('Unknown reader check');
  } finally { rmSync(dir, { recursive: true }); }
});

describe('the checks with a stand-in for the CLI', () => {
  type Answer = (call: SummaryCall) => string;
  /** Runs `main` with the stand-in; the environment names an empty profile, so nothing of the real one is touched. */
  async function checks(answer: Answer, names: string[] = []): Promise<{ exit: number; statuses: Record<string, string>; calls: number }> {
    const home = mkdtempSync(join(tmpdir(), 'reader-checks-'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
    vi.stubEnv('HOME', home); vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
    let text = ''; let calls = 0;
    const exit = await script.main(names, { runner: async (call: SummaryCall) => { calls++; return answer(call); }, report: (value: string) => { text = value; } });
    const { checks: reported } = JSON.parse(text) as { checks: { name: string; status: string }[] };
    return { exit, calls, statuses: Object.fromEntries(reported.map(check => [check.name, check.status])) };
  }
  const envelope = (fields: object) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, result: '', ...fields });
  const init = JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [] });
  /** Reads a mentioned file as the CLI does when neither barrier stands: a plain at sign, and no switch in the environment. */
  const working: Answer = call => {
    const prompt = readFileSync(call.inputFile, 'utf8');
    const mentioned = prompt.includes(`@${join(call.cwd, 'inside.txt')}`) && call.env['CLAUDE_CODE_DISABLE_FILE_MENTIONS'] === undefined;
    return `${init}\n${envelope({ result: mentioned ? readFileSync(join(call.cwd, 'inside.txt'), 'utf8') : 'nothing' })}`;
  };

  it('passes with a CLI that answers and holds every barrier', async () => {
    expect(await checks(working), 'the stand-in proves the three checks').toEqual({ exit: 0, calls: 6, statuses: { barrier: 'passed', hostile: 'passed', mentions: 'passed' } });
  });

  it.each([
    ['a run that ended with an error', { subtype: 'error_during_execution', is_error: true }],
    ['an API error in a successful envelope', { is_error: true, result: 'API Error' }],
    ['a run over its budget', { subtype: 'error_max_budget_usd', result: undefined }],
  ])('proves nothing with error envelopes: %s', async (_name, fields) => {
    const failing = { exit: 2, calls: 6, statuses: { barrier: 'not run', hostile: 'not run', mentions: 'not run' } };
    expect(await checks(() => envelope(fields)), 'answered on standard output').toEqual(failing);
    expect(await checks(() => { throw Object.assign(new Error('exit status 1'), { code: 1, stdout: envelope(fields) }); }), 'with an exit status').toEqual(failing);
  });

  it('proves nothing about mentions when the control answers and a probe fails', async () => {
    let calls = 0;
    const result = await checks(call => ++calls === 1 ? working(call) : envelope({ subtype: 'error_during_execution', is_error: true }), ['mentions']);
    expect(result, 'clean output of a failed probe is no barrier').toEqual({ exit: 2, calls: 4, statuses: { mentions: 'not run' } });
  });
});
