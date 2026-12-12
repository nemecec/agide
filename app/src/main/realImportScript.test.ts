import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

const launch = vi.hoisted(() => vi.fn());
vi.mock('@playwright/test', () => ({ _electron: { launch } }));

it.each(['firstWindow', 'evaluate'])('closes the app and removes user data when %s fails', async stage => {
  const close = vi.fn();
  const reject = () => { throw new Error('page unavailable'); };
  launch.mockResolvedValue({ close, firstWindow: stage === 'firstWindow' ? reject : () => ({ evaluate: reject }) });
  const helper = '../../scripts/lib/realClaude.mjs';
  const { launchApp } = await import(helper);
  await expect(launchApp({ cwd: tmpdir() })).rejects.toThrow('page unavailable');
  const userData = launch.mock.lastCall![0].env.AGIDE_USER_DATA;
  try {
    expect(close).toHaveBeenCalledOnce();
    expect(existsSync(userData)).toBe(false);
  } finally { rmSync(userData, { recursive: true, force: true }); }
});

it('reports only the fixed instruction when a disposable folder cannot be resolved', async () => {
  const root = mkdtempSync(join(tmpdir(), 'import-script-'));
  const arg = process.argv[2];
  const exitCode = process.exitCode;
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    process.argv[2] = join(root, 'missing-' + '@' + 'example.invalid');
    const script = '../../scripts/e2e-real-import.mjs';
    await import(script);
    expect(stderr.mock.calls).toEqual([['Supply a signed-in disposable configuration directory in the system temporary directory.']]);
    expect(process.exitCode).toBe(1);
  } finally {
    if (arg === undefined) process.argv.splice(2, 1);
    else process.argv[2] = arg;
    process.exitCode = exitCode;
    stderr.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
