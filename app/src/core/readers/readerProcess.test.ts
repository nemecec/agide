import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { HostTools, setHostTools } from '../isolation/hostTools';
import { runReader } from './readerRun';

/** A reader over a real process, with stand-ins for the CLI. */
let root: string;
let restore: () => void;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'reader-process-'));
  restore = setHostTools(new HostTools({ excluded: () => [] }));
});
afterAll(() => {
  restore();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const overBudget = JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 0.12 });
function cli(name: string, script: string): void {
  const path = join(root, name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  vi.stubEnv('AGIDE_CLAUDE_BIN', path);
}
const read = (timeoutMs: number, signal?: AbortSignal) => runReader({ model: 'haiku', prompt: 'data', env: { HOME: root, CLAUDE_CONFIG_DIR: root }, timeoutMs, tempRoot: root, ...(signal === undefined ? {} : { signal }) });

it('reads the envelope that the CLI writes when it is told to stop, with its cost', async () => {
  cli('stopped', `trap 'printf "%s" '"'"'${overBudget}'"'"'; exit 0' TERM\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done`);
  expect(await read(500), 'the time limit loses neither the reason nor the cost').toEqual({ code: 'budget', costUsd: 0.12 });
});

it('reads the envelope of a CLI that is cancelled, for its cost', async () => {
  const ready = join(root, 'ready');
  cli('cancelled', `trap 'printf "%s" '"'"'${overBudget}'"'"'; exit 0' TERM\n: > '${ready}'\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done`);
  const controller = new AbortController();
  const reading = read(20_000, controller.signal);
  await vi.waitFor(() => expect(existsSync(ready), 'the CLI runs').toBe(true), { timeout: 10_000 });
  controller.abort();
  expect(await reading, 'the cancelled run says what it cost').toEqual({ code: 'cancelled', costUsd: 0.12 });
});

it('reads the envelope of a CLI that ends with an error status', async () => {
  cli('failed', `printf '%s' '${overBudget}'\nexit 1`);
  expect(await read(20_000), 'the envelope explains the exit status').toEqual({ code: 'budget', costUsd: 0.12 });
});
