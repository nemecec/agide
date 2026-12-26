import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { projectFolderOf } from '../session/projectFolder';
import { runPrint, type PrintRunInput } from './printRun';
import type { SummaryCall, SummaryProcess } from './summaryProcess';

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agide-print-run-'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Seen {
  readonly call: SummaryCall;
  readonly prompt: string;
  readonly cwdEntries: string[];
  readonly modes: { readonly file: number; readonly directory: number; readonly work: number };
}

function recording(answer: (call: SummaryCall) => Promise<string> | string = () => 'out'): { readonly seen: Seen[]; readonly run: SummaryProcess } {
  const seen: Seen[] = [];
  return {
    seen,
    run: async (call) => {
      seen.push({
        call,
        prompt: readFileSync(call.inputFile, 'utf8'),
        cwdEntries: readdirSync(call.cwd),
        modes: { file: statSync(call.inputFile).mode, directory: statSync(dirname(call.cwd)).mode, work: statSync(call.cwd).mode },
      });
      return answer(call);
    },
  };
}

const input = (run: SummaryProcess, extra: Partial<PrintRunInput> = {}): PrintRunInput => ({
  prompt: 'THE PROMPT',
  args: ['-p', '--tools', ''],
  env: { HOME: join(root, 'home') },
  timeoutMs: 1234,
  run,
  tempRoot: root,
  prefix: 'agide-test-',
  ...extra,
});

describe('runPrint', () => {
  it('writes the prompt to a file beside an empty working directory, passes the call on and answers the standard output', async () => {
    const rec = recording();
    const controller = new AbortController();
    const stdout = await runPrint(input(rec.run, { outputLimit: 4096, signal: controller.signal }));
    expect(stdout, 'the output of the process').toBe('out');
    const seen = rec.seen[0]!;
    expect(seen.prompt, 'the prompt file holds the prompt').toBe('THE PROMPT');
    expect(dirname(seen.call.inputFile), 'the prompt file is outside the working directory').toBe(dirname(seen.call.cwd));
    expect(seen.cwdEntries, 'the working directory is empty').toEqual([]);
    expect(basename(dirname(seen.call.cwd)).startsWith('agide-test-'), 'the directory of the run carries the prefix').toBe(true);
    expect(seen.call.args, 'the arguments of the input').toEqual(['-p', '--tools', '']);
    expect(seen.call.env, 'the environment of the input').toEqual({ HOME: join(root, 'home') });
    expect([seen.call.timeoutMs, seen.call.outputLimit], 'the time limit and the output limit').toEqual([1234, 4096]);
    expect(seen.call.signal, 'the signal of the input').toBe(controller.signal);
  });

  it('leaves the output limit to the process when the input names none', async () => {
    const rec = recording();
    await runPrint(input(rec.run));
    expect('outputLimit' in rec.seen[0]!.call, 'no output limit in the call').toBe(false);
  });

  it('keeps the prompt file (0600) and the directories (0700) to the user', async () => {
    const rec = recording();
    await runPrint(input(rec.run));
    const { modes } = rec.seen[0]!;
    expect(modes.file & 0o077, 'the prompt file has no group or other bits').toBe(0);
    expect(modes.directory & 0o077, 'the directory of the run has no group or other bits').toBe(0);
    expect(modes.work & 0o077, 'the working directory has no group or other bits').toBe(0);
  });

  it('removes the directory of the run after a run and after a failure', async () => {
    const rec = recording();
    await runPrint(input(rec.run));
    expect(existsSync(dirname(rec.seen[0]!.call.cwd)), 'gone after a run').toBe(false);
    const failing = recording(() => {
      throw Object.assign(new Error('failed'), { code: 3 });
    });
    await expect(runPrint(input(failing.run)), 'the error of the process').rejects.toMatchObject({ code: 3 });
    expect(existsSync(dirname(failing.seen[0]!.call.cwd)), 'gone after a failure').toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('agide-test-')), 'nothing left in the temporary root').toEqual([]);
  });

  it('removes the empty project directory the CLI makes, and keeps one that holds a file', async () => {
    const config = mkdtempSync(join(root, 'config-'));
    const project = (cwd: string): string => join(config, 'projects', projectFolderOf(realpathSync(cwd)));
    let made = '';
    await runPrint(
      input(
        async (call) => {
          made = project(call.cwd);
          mkdirSync(join(made, 'memory'), { recursive: true });
          return 'ok';
        },
        { env: { CLAUDE_CONFIG_DIR: config }, prefix: 's'.repeat(200) },
      ),
    );
    expect(existsSync(made), 'the empty project directory is gone').toBe(false);
    let kept = '';
    await runPrint(
      input(
        async (call) => {
          kept = project(call.cwd);
          mkdirSync(join(kept, 'memory'), { recursive: true });
          writeFileSync(join(kept, 'session.jsonl'), '{}\n');
          return 'ok';
        },
        { env: { CLAUDE_CONFIG_DIR: config }, prefix: 's'.repeat(200) },
      ),
    );
    expect(existsSync(join(kept, 'session.jsonl')), 'a project directory with a file stays').toBe(true);
  });
});

describe('the project directory of a cancelled run', () => {
  const cancelled = async (make: (project: string) => void, when: 'before' | 'after'): Promise<{ atAbort: boolean; atEnd: boolean; project: string }> => {
    const config = mkdtempSync(join(root, 'config-'));
    const controller = new AbortController();
    let project = '';
    let atAbort = false;
    const running = runPrint(
      input(
        async (call) => {
          project = join(config, 'projects', projectFolderOf(realpathSync(call.cwd)));
          if (when === 'before') make(project);
          controller.abort();
          atAbort = existsSync(project);
          if (when === 'after') make(project);
          throw Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
        },
        { env: { CLAUDE_CONFIG_DIR: config }, signal: controller.signal },
      ),
    );
    await expect(running, 'the cancelled run rejects').rejects.toMatchObject({ code: 'ABORT_ERR' });
    return { atAbort, atEnd: existsSync(project), project };
  };

  it.each(['memory', ''])('goes at the abort, before the process ends (inner directory "%s")', async (inner) => {
    const seen = await cancelled((project) => mkdirSync(join(project, inner), { recursive: true }), 'before');
    expect(seen.atAbort, 'a quit right after the abort leaves no project directory').toBe(false);
    expect(seen.atEnd, 'gone after the run').toBe(false);
  });

  it('goes at the end when the CLI makes it after the abort', async () => {
    const seen = await cancelled((project) => mkdirSync(join(project, 'memory'), { recursive: true }), 'after');
    expect(seen.atEnd, 'gone after the run').toBe(false);
  });

  it('stays when it holds a file', async () => {
    const seen = await cancelled((project) => {
      mkdirSync(join(project, 'memory'), { recursive: true });
      writeFileSync(join(project, 'memory', 'note.md'), 'x');
    }, 'before');
    expect(existsSync(join(seen.project, 'memory', 'note.md')), 'a file of the CLI is kept').toBe(true);
  });
});

it('removes the prompt synchronously on abort while the child is pending', async () => {
  const controller = new AbortController();
  let finish!: (value: string) => void;
  const rec = recording(() => new Promise(resolve => { finish = resolve; }));
  const running = runPrint(input(rec.run, { signal: controller.signal }));
  controller.abort();
  expect(existsSync(dirname(rec.seen[0]!.call.inputFile)), 'quit removes the transcript before process completion').toBe(false);
  finish('');
  await running;
});
