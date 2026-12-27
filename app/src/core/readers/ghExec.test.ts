import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { HostTools, setHostTools } from '../isolation/hostTools';
import { GhPullRequestReader } from '../tasks/GhPullRequestReader';
import { ghExec } from './ghExec';
let root: string; let restore: () => void;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'reader-gh-')); restore = setHostTools(new HostTools({ excluded: () => [] })); });
afterAll(() => { restore(); rmSync(root, { recursive: true, force: true }); });
const source = { kind: 'pull-request' as const, host: 'github.com' as const, owner: 'acme', repo: 'repo', number: 1 };
function program(name: string, text: string) { const path = join(root, name); writeFileSync(path, `#!/bin/sh\n${text}\n`); chmodSync(path, 0o755); return path; }
it('reads the answer through GhPullRequestReader', async () => {
  const data = { number: 1, title: 'T', url: '', state: 'OPEN', headRefName: 'h', baseRefName: 'b', isCrossRepository: false };
  const executable = program('answer', `printf '%s' '${JSON.stringify(data)}'`);
  expect(await new GhPullRequestReader({ executable, env: () => ({}), exec: ghExec(new AbortController().signal) }).read(source), 'the gh answer is parsed').toMatchObject({ title: 'T' });
});
it('preserves the signed-out classification', async () => {
  const executable = program('signed-out', "echo 'gh auth login' >&2\nexit 1");
  await expect(new GhPullRequestReader({ executable, env: () => ({}), exec: ghExec(new AbortController().signal) }).read(source), 'authentication error is classified').rejects.toMatchObject({ code: 'gh_not_signed_in' });
});
it.each(['abort', 'timeout'])('waits for a gh that ignores TERM: %s', async mode => {
  const pidFile = join(root, mode);
  const executable = program(`ignore-${mode}`, `trap '' TERM\necho $$ > '${pidFile}'\nfor remaining in 1 2 3 4 5 6; do /bin/sleep 10 >/dev/null 2>&1 & wait; done`);
  const controller = new AbortController(); const exec = ghExec(controller.signal);
  const work = new GhPullRequestReader({ executable, env: () => ({}), exec: (file, args, options) => exec(file, args, { ...options, timeoutMs: mode === 'timeout' ? 200 : 20_000 }) }).read(source).catch(error => error);
  // The shell creates the file before it writes the pid.
  const readPid = () => existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
  while (readPid() === 0) await new Promise(resolve => setTimeout(resolve, 10));
  if (mode === 'abort') controller.abort();
  const pid = readPid();
  let rescued = false;
  const rescue = setTimeout(() => { rescued = true; try { process.kill(pid, 'SIGKILL'); } catch {} }, 4000);
  try {
    await work;
    expect(rescued, 'gh ends within its grace').toBe(false);
    expect(() => process.kill(pid, 0), 'gh has ended before fetch settles').toThrow();
  } finally { clearTimeout(rescue); try { process.kill(pid, 'SIGKILL'); } catch {} }

}, 10_000);
