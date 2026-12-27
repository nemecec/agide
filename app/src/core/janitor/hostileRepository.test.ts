// Container only: these fixtures start Git and marker programs.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLANTS, reads, type Target } from '../review/capture/fixtures/hostilePlants';
import { makeRepo, sh, write } from '../review/capture/gitFixtures';
import { GuardedGit } from '../review/capture/guardedGit';
import type { TaskStartRecord } from '../tasks/types';
import { Worktrees } from './checks';

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function rig() {
  const fixture = makeRepo({ 'a.txt': 'a\n' }, 'janitor-hostile');
  cleanups.push(fixture.cleanup);
  vi.stubEnv('HOME', join(fixture.root, 'home'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_NO_LAZY_FETCH', '0');
  vi.stubEnv('GIT_SSH', '/usr/bin/false');
  const main = fixture.main;
  const origin = join(fixture.root, 'origin.git');
  sh(fixture.root, ['clone', '-q', '--bare', main, origin]);
  sh(main, ['remote', 'add', 'origin', origin]);
  const agent = fixture.worktree('task');
  const marks = join(fixture.root, 'marks');
  const program = join(fixture.root, 'program');
  write(program, `#!/bin/sh\nprintf '%s ' "$1" >> '${marks}'\ncase "$1" in clean|smudge) exec cat;; esac\nexit 0\n`, 0o755);
  const target: Target = { fixture, main, common: fixture.commonDir, origin, agent, marks, program };
  const task: TaskStartRecord = {
    folderId: 'task' as TaskStartRecord['folderId'], sessionId: 'session' as TaskStartRecord['sessionId'],
    sourceKind: 'prompt', sourceRef: 'fixture', repoPath: main, worktreePath: agent,
    branch: 'agide/task', base: fixture.base, permissionMode: 'default', createdAt: new Date().toISOString(),
  };
  const worktrees = new Worktrees({ now: () => new Date() });
  const options = { reads: { read: async () => undefined } };
  const baseline = await worktrees.check(task, options);
  if (!baseline.ok) throw new Error(`Fixture kept: ${baseline.check}`);
  return { ...target, task, options, worktrees, baseline };
}

function noMark(t: Target, call: string): void {
  expect(existsSync(t.marks), `${call} runs no planted program`).toBe(false);
}
function arm(t: Target, name: string): void {
  const plant = PLANTS[name]!;
  plant.arm(t);
  plant.armTask?.(t, t.agent);
  utimesSync(join(t.agent, 'a.txt'), 1_900_000_000, 1_900_000_000);
  rmSync(t.marks, { force: true });
}

// The plant changes process.env directly in the shared fixture; restore those changes too.
const savedEnvironment = { ...process.env };
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnvironment)) delete process.env[key];
  Object.assign(process.env, savedEnvironment);
});

describe('janitor calls with repository programs', () => {
  it.for(Object.entries(PLANTS))('%s', async ([name, plant], { skip }) => {
    skip(!reads(plant), 'this Git does not read the setting');
    const r = await rig();
    arm(r, name);
    const nested = plant.fails?.includes('swarm removal') === true;
    const signed = name === 'a signed commit with log.showSignature';
    const kept = nested ? 'clean' : signed ? 'pushed' : undefined;
    const result = await r.worktrees.check(r.task, r.options);
    noMark(r, 'check');
    if (kept !== undefined) {
      expect(result, 'the match is kept with its check').toEqual({ ok: false, check: kept });
      await expect(r.worktrees.remove(r.task, r.baseline.worktree, () => true, r.baseline.head), 'removal refuses changed or nested work').rejects.toThrow();
      noMark(r, 'removal');
      expect(existsSync(r.agent), 'the refused worktree remains').toBe(true);
      expect(await r.worktrees.deleteBranch(r.task, r.task.branch!, r.baseline.head), 'the changed branch remains').toBe(false);
      noMark(r, 'branch deletion');
    } else {
      expect(result.ok, 'the match passes the check').toBe(true);
      if (!result.ok) throw new Error(`Match kept: ${result.check}`);
      await r.worktrees.remove(r.task, result.worktree, () => true, result.head);
      noMark(r, 'removal');
      expect(existsSync(r.agent), 'the worktree is removed').toBe(false);
      expect(await r.worktrees.deleteBranch(r.task, result.worktree.branch, result.head), 'the unchanged merged branch is deleted').toBe(true);
      noMark(r, 'branch deletion');
      expect(sh(r.main, ['branch', '--list', r.task.branch!]).trim(), 'the branch ref is absent').toBe('');
    }
  });

  it.each(['uploadpack', 'ssh'])('keeps a missing head tree with a promisor %s program', async (transport) => {
    const r = await rig();
    const tree = sh(r.agent, ['rev-parse', 'HEAD^{tree}']).trim();
    const object = join(r.common, 'objects', tree.slice(0, 2), tree.slice(2));
    appendFileSync(join(r.common, 'config'), transport === 'uploadpack'
      ? `\n[remote "evil"]\n url = ${r.origin}\n promisor = true\n uploadpack = ${r.program} upload-pack #\n`
      : `\n[remote "evil"]\n url = ssh://example.invalid/x.git\n promisor = true\n[core]\n sshCommand = ${r.program} ssh #\n`);
    rmSync(object);
    expect(await r.worktrees.check(r.task, r.options), 'the missing tree keeps the match at clean').toEqual({ ok: false, check: 'clean' });
    noMark(r, 'check');
    await expect(r.worktrees.remove(r.task, r.baseline.worktree, () => true, r.baseline.head), 'the missing tree prevents removal').rejects.toThrow();
    noMark(r, 'removal');
    await expect(r.worktrees.deleteBranch(r.task, r.task.branch!, r.baseline.head), 'the checked-out branch remains').rejects.toThrow();
    noMark(r, 'branch deletion');
    expect(existsSync(r.agent), 'the worktree remains').toBe(true);
    expect(existsSync(object), 'the missing tree is not fetched').toBe(false);
    expect(existsSync(join(r.common, 'FETCH_HEAD')), 'no fetch writes FETCH_HEAD').toBe(false);
  });

  it('keeps a submodule before status', async () => {
    const r = await rig();
    arm(r, 'a nested repository with a filter');
    const calls = vi.spyOn(GuardedGit.prototype, 'text');
    expect(await r.worktrees.check(r.task, r.options), 'the submodule keeps the match at clean').toEqual({ ok: false, check: 'clean' });
    expect(calls.mock.calls.some(([args]) => args[0] === 'status'), 'the gitlink check precedes status').toBe(false);
    noMark(r, 'check');
  });
});

const STATUS_PLANTS = [
  'core.fsmonitor', 'a filter that info/attributes names', 'a filter process', 'a filter with an empty name',
  'a conditional include for linked worktrees', 'a conditional include for the branches of the app', 'the settings of the worktree itself',
];
const HOOK_PLANTS = ['hook files in the common directory', 'core.hooksPath', 'hook.<name>.command'];
describe('plain Git positive controls', () => {
  it.for(STATUS_PLANTS.flatMap((name) => ['status', 'worktree remove'].map((call) => ({ name, call }))))('$name during $call', async ({ name, call }) => {
    const r = await rig();
    arm(r, name);
    spawnSync('git', ['-C', r.agent, ...(call === 'status' ? ['status', '--porcelain'] : ['worktree', 'remove', '--', r.agent])], { env: process.env, encoding: 'utf8' });
    expect(existsSync(r.marks), 'plain Git runs the planted program').toBe(true);
    expect(readFileSync(r.marks, 'utf8').trim(), 'the program records its argument').not.toBe('');
  });
  it.for(HOOK_PLANTS)('%s during branch deletion', async (name, { skip }) => {
    skip(!reads(PLANTS[name]!), 'this Git does not read the setting');
    const r = await rig();
    sh(r.main, ['worktree', 'remove', r.agent]);
    PLANTS[name]!.arm(r);
    const result = spawnSync('git', ['-C', r.main, 'branch', '-d', '--', r.task.branch!], { env: process.env, encoding: 'utf8' });
    expect(result.status, 'plain branch deletion succeeds').toBe(0);
    expect(readFileSync(r.marks, 'utf8'), 'branch deletion runs the reference transaction hook').toContain('reference-transaction');
  });
});
