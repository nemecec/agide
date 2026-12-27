import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as summary from '../summary/summaryPrompt';
import { readerArgs, readerEnv, runReader } from './readerRun';
const directory = mkdtempSync(join(tmpdir(), 'reader-test-'));
afterEach(() => vi.restoreAllMocks());
import { afterAll } from 'vitest';
afterAll(() => rmSync(directory, { recursive: true }));
it('replaces values once and keeps the tool barrier', () => {
  const args = readerArgs('opus');
  const expected = summary.summaryArgs(); expected[expected.indexOf('--model') + 1] = 'opus'; expected[expected.indexOf('--max-budget-usd') + 1] = '0.10';
  expect(args, 'summary barriers preserved with reader values and restrictions').toEqual([...expected, '--restricted', '--disable-slash-commands']);
  expect(args.filter(x => x === '--model'), 'model flag once').toHaveLength(1);
  expect(args[args.indexOf('--model') + 1], 'reader model').toBe('opus');
  expect(args[args.indexOf('--max-budget-usd') + 1], 'reader budget').toBe('0.10');
  expect(args[args.indexOf('--tools') + 1], 'no tools').toBe('');
  expect(args, 'restricted mode').toContain('--restricted');
  expect(args, 'slash commands disabled').toContain('--disable-slash-commands');
  const original = summary.summaryArgs();
  for (const flag of ['--model', '--max-budget-usd']) {
    vi.spyOn(summary, 'summaryArgs').mockReturnValue(original.filter(x => x !== flag));
    expect(() => readerArgs('opus'), 'missing required flag refuses').toThrow();
    vi.spyOn(summary, 'summaryArgs').mockReturnValue([...original, flag, 'value']);
    expect(() => readerArgs('opus'), 'duplicate required flag refuses').toThrow();
  }
});
it('builds the allowed environment and both mention switches', () => {
  expect(readerEnv({ HOME: directory, APP_PRIVATE: 'private', CLAUDE_CODE_DISABLE_ATTACHMENTS: '0', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '0' }, directory), 'only allowlisted values and explicit switches').toEqual({ HOME: directory, CLAUDE_CONFIG_DIR: directory, CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1' });
});
it('maps envelopes, costs and errors through the print seam', async () => {
  for (const [raw, wanted] of [[{ result: '{}', total_cost_usd: 0.02 }, { text: '{}', costUsd: 0.02 }], [{ subtype: 'error_max_budget_usd', total_cost_usd: 0.12 }, { code: 'budget', costUsd: 0.12 }], [{ is_error: true }, { code: 'failed' }]] as const) {
    expect(await runReader({ model: 'sonnet', prompt: 'data', env: { HOME: directory, CLAUDE_CONFIG_DIR: directory }, timeoutMs: 100, tempRoot: directory, run: async call => { expect(call.args, 'print receives reader arguments').toEqual(readerArgs('sonnet')); expect(call.outputLimit, 'output bounded').toBe(65536); return JSON.stringify(raw); } }), 'envelope mapped').toEqual(wanted);
  }
  for (const [error, code] of [[{ code: 'ABORT_ERR' }, 'cancelled'], [{ killed: true }, 'timeout'], [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'bad_output'], [{ stdout: JSON.stringify({ subtype: 'error_max_budget_usd' }) }, 'budget'], [new Error('private'), 'failed']] as const) expect(await runReader({ model: 'haiku', prompt: '', env: { HOME: directory }, timeoutMs: 1, tempRoot: directory, run: async () => { throw error; } }), 'failure classified without message').toEqual({ code });
});
it('keeps logged errors separate from their output and prefers CLI error over timeout', async () => {
  const log = vi.fn();
  const error = Object.assign(new Error('process error'), { killed: true, stdout: JSON.stringify({ is_error: true, result: 'private output', total_cost_usd: 0.03 }) });
  const result = await runReader({ model: 'haiku', prompt: '', env: { HOME: directory }, timeoutMs: 1, tempRoot: directory, log, run: async () => { throw error; } });
  expect(result, 'CLI error and cost survive process ending').toEqual({ code: 'failed', costUsd: 0.03 });
  expect(log.mock.calls, 'CLI failure logs a fixed sign-in hint without output').toEqual([['Reader CLI error (unknown); check the sign-in.']]);
});

it('logs the CLI subtype and sign-in hint without its answer', async () => {
  const log = vi.fn();
  await runReader({ model: 'haiku', prompt: '', env: { HOME: directory }, timeoutMs: 100, tempRoot: directory, log, run: async () => JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'private answer' }) });
  expect(log.mock.calls, 'one fixed line identifies the envelope subtype and recovery hint').toEqual([['Reader CLI error (error_during_execution); check the sign-in.']]);
});
