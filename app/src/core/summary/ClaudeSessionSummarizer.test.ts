import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IsolationError } from '../isolation/types';
import { ClaudeSessionSummarizer, SummaryError, capReason } from './ClaudeSessionSummarizer';
import { KILL_GRACE_MS, type SummaryCall, type SummaryProcess } from './summaryProcess';
import { SUMMARY_DAILY_CAP, SUMMARY_MAX_CHARS } from './types';

let root: string;
let transcript: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'agide-summarizer-'));
  transcript = join(root, 'session.jsonl');
  writeFileSync(
    transcript,
    [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the flaky upload test' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The retry loop never backs off. I changed it.' }] } }),
    ].join('\n') + '\n',
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const success = (result: string): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result });
const request = (sessionId = 's1') => ({ sessionId, transcriptPath: transcript });

interface Recorder {
  readonly calls: SummaryCall[];
  readonly seen: { prompt: string; cwdEntries: string[]; directory: string }[];
  readonly run: SummaryProcess;
}

function recorder(answer: (call: SummaryCall, index: number) => Promise<string> | string = () => success('Fixing the upload retry loop.')): Recorder {
  const calls: SummaryCall[] = [];
  const seen: Recorder['seen'] = [];
  return {
    calls,
    seen,
    run: async (call) => {
      calls.push(call);
      seen.push({ prompt: readFileSync(call.inputFile, 'utf8'), cwdEntries: readdirSync(call.cwd), directory: join(call.cwd, '..') });
      return answer(call, calls.length - 1);
    },
  };
}

const make = (run: SummaryProcess, extra: { now?: () => Date; dailyCap?: number; timeoutMs?: number; turns?: (sessionId: string) => number } = {}) =>
  new ClaudeSessionSummarizer({ run, env: () => ({ HOME: '/home/u' }), tempRoot: root, ...extra });

describe('ClaudeSessionSummarizer', () => {
  it('runs the small model on the conversation text and returns plain text with the model and the time', async () => {
    const rec = recorder();
    const now = new Date('2026-12-04T10:00:00.000Z');
    const outcome = await make(rec.run, { now: () => now }).summarize(request());
    expect(outcome.summary, 'the text of the answer').toBe('Fixing the upload retry loop.');
    expect(outcome.model, 'the author mark').toBe('haiku');
    expect(outcome.generatedAt, 'the time of the run').toBe(now.toISOString());
    expect(outcome.transcriptBytes, 'the size of the transcript it read').toBe(statSync(transcript).size);
    expect(rec.seen[0]?.prompt, 'the prompt holds the conversation').toContain('[user]\nFix the flaky upload test');
    expect(rec.seen[0]?.prompt, 'the prompt holds the answer').toContain('[assistant]\nThe retry loop never backs off.');
  });

  it('starts the run with the explicit environment and the arguments of the record, and no transcript text in either', async () => {
    const rec = recorder();
    await make(rec.run).summarize(request());
    const call = rec.calls[0]!;
    expect(call.env, 'the environment is the one the summarizer was given').toEqual({ HOME: '/home/u' });
    expect(call.args.slice(0, 5), 'print mode and the small model').toEqual(['-p', '--model', 'haiku', '--max-budget-usd', '0.05']);
    expect(call.args, 'no tools').toEqual(expect.arrayContaining(['--tools', '']));
    expect(JSON.stringify(call), 'no transcript text on the command line or in the environment').not.toContain('flaky upload');
  });

  it('runs in an empty directory of its own and removes it, with the prompt file, when the run ends', async () => {
    const rec = recorder();
    await make(rec.run).summarize(request());
    expect(rec.seen[0]?.cwdEntries, 'the working directory is empty').toEqual([]);
    expect(existsSync(rec.seen[0]!.directory), 'the directory is gone after the run').toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith('agide-summary-')), 'nothing is left in the temporary root').toEqual([]);
  });

  it('removes the directory when the run fails', async () => {
    const rec = recorder(() => {
      throw new Error('spawn failed');
    });
    await expect(make(rec.run).summarize(request()), 'the failure is reported').rejects.toBeInstanceOf(SummaryError);
    expect(existsSync(rec.seen[0]!.directory), 'the directory is gone after a failure').toBe(false);
  });

  describe('the project directory the CLI makes for the working directory', () => {
    const projectDirectory = (config: string, cwd: string): string => join(config, 'projects', realpathSync(cwd).replace(/[^A-Za-z0-9]/g, '-'));
    const withConfig = (config: string, run: SummaryProcess) => new ClaudeSessionSummarizer({ run, env: () => ({ HOME: '/home/u', CLAUDE_CONFIG_DIR: config }), tempRoot: root });

    it('is removed after the run when it holds only the empty memory directory', async () => {
      const config = mkdtempSync(join(root, 'config-'));
      let made = '';
      await withConfig(config, async (call) => {
        made = projectDirectory(config, call.cwd);
        mkdirSync(join(made, 'memory'), { recursive: true });
        return success('Fine.');
      }).summarize(request());
      expect(existsSync(made), 'the empty directory of the run is gone').toBe(false);
      expect(existsSync(join(config, 'projects')), 'the projects directory itself stays').toBe(true);
    });

    it('is removed after a failed run too, and a file the CLI wrote keeps its directory', async () => {
      const config = mkdtempSync(join(root, 'config-'));
      let made = '';
      await withConfig(config, async (call) => {
        made = projectDirectory(config, call.cwd);
        mkdirSync(join(made, 'memory'), { recursive: true });
        throw new Error('failed');
      })
        .summarize(request())
        .catch(() => undefined);
      expect(existsSync(made), 'removed after a failure').toBe(false);
      let kept = '';
      await withConfig(config, async (call) => {
        kept = projectDirectory(config, call.cwd);
        mkdirSync(join(kept, 'memory'), { recursive: true });
        writeFileSync(join(kept, 'session.jsonl'), '{}\n');
        return success('Fine.');
      }).summarize(request());
      expect(existsSync(join(kept, 'session.jsonl')), 'a directory with a file is not touched').toBe(true);
    });

    it('does not touch other project directories of the configuration', async () => {
      const config = mkdtempSync(join(root, 'config-'));
      const other = join(config, 'projects', '-some-other-project');
      mkdirSync(other, { recursive: true });
      await withConfig(config, async () => success('Fine.')).summarize(request());
      expect(existsSync(other), 'an empty directory of another project stays').toBe(true);
    });
  });

  it('cuts the model text to the limit and escapes control and bidirectional characters', async () => {
    const rec = recorder(() => success(`${'word '.repeat(200)}\u001b[31mred${String.fromCodePoint(0x202e)}`));
    const { summary } = await make(rec.run).summarize(request());
    expect([...summary].length, 'at most the limit').toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    const bidi = await make(recorder(() => success(`ok${String.fromCodePoint(0x202e)}gnp`)).run).summarize(request('s2'));
    expect(bidi.summary, 'the override is a visible escape').toBe('ok\\u{202E}gnp');
  });

  it('refuses with a reason above the daily cap, counts each run once, and starts again the next day', async () => {
    const rec = recorder();
    let now = new Date(2026, 11, 4, 23, 0, 0);
    const summarizer = make(rec.run, { now: () => now, dailyCap: 2 });
    await summarizer.summarize(request('a'));
    await summarizer.summarize(request('b'));
    const refused = await summarizer.summarize(request('c')).catch((error: unknown) => error);
    expect(refused, 'the third run of the day is refused').toBeInstanceOf(SummaryError);
    expect((refused as SummaryError).code, 'the refusal is a cap').toBe('cap');
    expect((refused as SummaryError).message, 'the reason names the limit').toBe(capReason(2));
    expect(rec.calls.length, 'no process started for the refused run').toBe(2);
    now = new Date(2026, 11, 5, 0, 1, 0);
    await summarizer.summarize(request('c'));
    expect(rec.calls.length, 'the next day allows runs again').toBe(3);
  });

  it('counts a failed run, since the model call was made', async () => {
    const rec = recorder(() => '{"is_error":true}');
    const summarizer = make(rec.run, { dailyCap: 1 });
    await expect(summarizer.summarize(request('a')), 'the run fails').rejects.toMatchObject({ code: 'failed' });
    await expect(summarizer.summarize(request('b')), 'the failed run used the cap').rejects.toMatchObject({ code: 'cap' });
  });

  it('refuses without a count when the transcript cannot be read or holds no text', async () => {
    const rec = recorder();
    const summarizer = make(rec.run, { dailyCap: 1 });
    await expect(summarizer.summarize({ sessionId: 's', transcriptPath: join(root, 'missing.jsonl') }), 'a missing transcript').rejects.toMatchObject({ code: 'no_input' });
    const empty = join(root, 'empty.jsonl');
    writeFileSync(empty, JSON.stringify({ type: 'system' }) + '\n');
    await expect(summarizer.summarize({ sessionId: 's', transcriptPath: empty }), 'a transcript without text').rejects.toMatchObject({ code: 'no_input' });
    expect(rec.calls.length, 'no process started').toBe(0);
    await summarizer.summarize(request());
    expect(rec.calls.length, 'the cap was not used by the refusals').toBe(1);
  });

  it('joins a second request of a session that runs and runs only one process', async () => {
    let release: (text: string) => void = () => undefined;
    const rec = recorder((_call, index) => (index === 0 ? new Promise<string>((resolve) => (release = resolve)) : success('Later.')));
    const summarizer = make(rec.run);
    const first = summarizer.summarize(request('same'));
    const second = summarizer.summarize(request('same'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    release(success('Joined.'));
    expect((await first).summary, 'the first caller gets the text').toBe('Joined.');
    expect((await second).summary, 'the second caller gets the same run').toBe('Joined.');
    expect(rec.calls.length, 'one process for both').toBe(1);
    await summarizer.summarize(request('same'));
    expect(rec.calls.length, 'a request after the run starts a new one').toBe(2);
  });

  it('runs one process at a time for the profile: a run of another session waits for the one before it', async () => {
    const releases: ((text: string) => void)[] = [];
    let active = 0;
    let peak = 0;
    const rec = recorder(
      () =>
        new Promise<string>((resolve) => {
          active += 1;
          peak = Math.max(peak, active);
          releases.push((text) => {
            active -= 1;
            resolve(text);
          });
        }),
    );
    const summarizer = make(rec.run);
    const a = summarizer.summarize(request('a'));
    const b = summarizer.summarize(request('b'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(releases.length, 'only the first run started').toBe(1);
    releases[0]?.(success('A.'));
    await a;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(releases.length, 'the second run started after the first ended').toBe(2);
    releases[1]?.(success('B.'));
    expect((await b).summary, 'the second run finishes').toBe('B.');
    expect(peak, 'never two processes at once').toBe(1);
  });

  it('keeps the queue going after a failed run', async () => {
    const rec = recorder((_call, index) => (index === 0 ? '{"is_error":true}' : success('Second.')));
    const summarizer = make(rec.run);
    const first = summarizer.summarize(request('a')).catch((error: unknown) => error);
    const second = summarizer.summarize(request('b'));
    expect(await first, 'the first run fails').toBeInstanceOf(SummaryError);
    expect((await second).summary, 'the second run is not lost').toBe('Second.');
  });

  describe('failures', () => {
    const failing = (answer: string | Error) =>
      recorder(() => {
        if (answer instanceof Error) throw answer;
        return answer;
      });
    const reasonOf = async (answer: string | Error): Promise<SummaryError> => (await make(failing(answer).run).summarize(request()).catch((error: unknown) => error)) as SummaryError;

    it('says that the run stopped at its budget', async () => {
      expect((await reasonOf(JSON.stringify({ subtype: 'error_max_budget_usd', is_error: true }))).message, 'the budget reason').toBe('The summary run stopped at its budget.');
    });

    it('says that the run stopped at its budget also when the program ends with status 1, and the exit status for any other output', async () => {
      const exited = (stdout: string): Error => Object.assign(new Error('exit'), { code: 1, stdout });
      expect((await reasonOf(exited(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true })))).message, 'the budget envelope').toBe('The summary run stopped at its budget.');
      for (const stdout of ['', 'not json SECRET', JSON.stringify({ is_error: true, result: 'API error SECRET' })]) {
        expect((await reasonOf(exited(stdout))).message, `the exit status for the output ${JSON.stringify(stdout)}`).toBe('The summary run ended with an error (exit status 1).');
      }
    });

    it('says that the output could not be read, without echoing it', async () => {
      const error = await reasonOf('not json SECRET');
      expect(error.message, 'a fixed text').toBe('The summary run returned output the app could not read.');
    });

    it('says that the run ended with an error', async () => {
      expect((await reasonOf(JSON.stringify({ is_error: true, result: 'API error SECRET' }))).message, 'a fixed text without the model text').toBe('The summary run ended with an error.');
    });

    it('says that the model returned no text', async () => {
      expect((await reasonOf(success('   '))).message, 'an empty answer').toBe('The model returned no text.');
    });

    it('passes on the fixed text of a refusal of the host tools and nothing from the error of the process', async () => {
      expect((await reasonOf(new IsolationError('failed', 'the Claude CLI (claude) was not found', '/secret/path'))).message, 'the text of the refusal, not its detail').toBe('the Claude CLI (claude) was not found');
      expect((await reasonOf(Object.assign(new Error('boom /home/u/secret'), { code: 2 }))).message, 'the exit status only').toBe('The summary run ended with an error (exit status 2).');
      expect((await reasonOf(Object.assign(new Error('x'), { killed: true }))).message, 'a run that took too long').toBe('The summary run took too long and was stopped.');
      expect((await reasonOf(Object.assign(new Error('x'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }))).message, 'a run that wrote too much, which is killed too').toBe('The summary run wrote more output than the app reads and was stopped.');
      expect((await reasonOf(Object.assign(new Error('x'), { code: 'ABORT_ERR' }))).message, 'a cancelled run').toBe('The summary run was cancelled.');
      expect((await reasonOf(new Error('boom'))).message, 'any other failure').toBe('The summary run could not start.');
    });
  });

  it('allows the daily cap of the record by default', async () => {
    const rec = recorder();
    const summarizer = make(rec.run);
    for (let index = 0; index < SUMMARY_DAILY_CAP; index += 1) await summarizer.summarize(request(`s${index}`));
    await expect(summarizer.summarize(request('over')), 'the run above the default cap').rejects.toMatchObject({ code: 'cap' });
  });

  it('keeps the prompt file, which holds transcript text, and the directory of the run to the user', async () => {
    const modes: { file: number; directory: number; work: number }[] = [];
    const rec = recorder((call) => {
      modes.push({ file: statSync(call.inputFile).mode, directory: statSync(join(call.cwd, '..')).mode, work: statSync(call.cwd).mode });
      return success('ok');
    });
    await make(rec.run).summarize(request());
    expect((modes[0]?.file ?? 0o777) & 0o077, 'the prompt file has no group or other bits (0600)').toBe(0);
    expect((modes[0]?.directory ?? 0o777) & 0o077, 'the directory of the run has no group or other bits (0700)').toBe(0);
    expect((modes[0]?.work ?? 0o777) & 0o077, 'the working directory has no group or other bits (0700)').toBe(0);
  });

  it('cancels a run that goes on when it is disposed, and starts no later run', async () => {
    let started: SummaryCall | undefined;
    const rec = recorder(
      (call) =>
        new Promise((_resolve, reject) => {
          started = call;
          call.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })));
        }),
    );
    const summarizer = make(rec.run);
    const running = summarizer.summarize(request());
    await vi.waitFor(() => expect(started, 'the run started').toBeDefined());
    summarizer.dispose();
    await expect(running, 'the run is cancelled').rejects.toMatchObject({ code: 'failed', message: 'The summary run was cancelled.' });
    await expect(summarizer.summarize(request('s2')), 'no run starts after the dispose').rejects.toMatchObject({ code: 'failed' });
    expect(rec.calls, 'only the first run reached the process').toHaveLength(1);
  });

  describe('the promise of a dispose', () => {
    /** What `promise` came to before the next turn of the event loop. */
    const atOnce = (promise: Promise<void>): Promise<string> => Promise.race([promise.then(() => 'settled'), new Promise<string>((resolve) => setImmediate(resolve, 'waits'))]);

    it('removes the prompt file at once and waits for a process that ends late, and a run that waits its turn never starts', async () => {
      let end: () => void = () => undefined;
      const rec = recorder((call) => new Promise((_resolve, reject) => (end = () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR', aborted: call.signal?.aborted })))));
      const summarizer = make(rec.run);
      const running = summarizer.summarize(request('a')).catch((error: unknown) => error);
      const waiting = summarizer.summarize(request('b')).catch((error: unknown) => error);
      await vi.waitFor(() => expect(rec.seen, 'the first run started').toHaveLength(1));
      const disposed = summarizer.dispose();
      expect(rec.calls[0]?.signal?.aborted, 'the process is told to stop at once').toBe(true);
      expect(await atOnce(disposed), 'the process goes on, so the dispose does').toBe('waits');
      expect(existsSync(rec.calls[0]!.inputFile), 'the prompt file is gone before the process ends').toBe(false);
      end();
      await disposed;
      expect(existsSync(rec.seen[0]!.directory), 'nothing of the run is left when the dispose settles').toBe(false);
      expect(await Promise.all([running, waiting]), 'both requests are cancelled').toMatchObject([{ code: 'failed', message: 'The summary run was cancelled.' }, { code: 'failed', message: 'The summary run was cancelled.' }]);
      expect(rec.calls, 'the second run reached no process').toHaveLength(1);
    });

    it('gives up a process that outlives its kill, one second after the grace of the kill', async () => {
      const rec = recorder(() => new Promise(() => undefined));
      const summarizer = make(rec.run);
      void summarizer.summarize(request()).catch(() => undefined);
      await vi.waitFor(() => expect(rec.seen, 'the run started').toHaveLength(1));
      vi.useFakeTimers();
      try {
        let settled = false;
        void summarizer.dispose().then(() => (settled = true));
        expect(existsSync(rec.seen[0]!.directory), 'the prompt file is gone at once').toBe(false);
        await vi.advanceTimersByTimeAsync(KILL_GRACE_MS + 999);
        expect(settled, 'the dispose waits for the process').toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled, 'the dispose waits no longer').toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('settles at once when no run goes on', async () => {
      expect(await atOnce(make(recorder().run).dispose()), 'no run ever started').toBe('settled');
      const summarizer = make(recorder().run);
      await summarizer.summarize(request());
      expect(await atOnce(summarizer.dispose()), 'the last run has ended').toBe('settled');
    });
  });

  it('passes the timeout of the run on', async () => {
    const rec = recorder();
    await make(rec.run, { timeoutMs: 1234 }).summarize(request());
    expect(rec.calls[0]?.timeoutMs, 'the timeout of the call').toBe(1234);
  });
});


it.each(['projects', 'project'])('opens a queued transcript below its trusted root after a %s replacement', async (part) => {
  const config = join(root, `queued-config-${part}`);
  const projects = join(config, 'projects');
  mkdirSync(join(projects, 'p'), { recursive: true });
  const path = join(projects, 'p', 'queued.jsonl');
  writeFileSync(path, JSON.stringify({ type: 'user', message: { content: 'intended' } }));
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const rec = recorder(async () => { started(); await blocked; return success('Summary text.'); });
  const summarizer = make(rec.run);
  const first = summarizer.summarize(request('first'));
  await ready;
  const queued = summarizer.summarize({ sessionId: 'queued', transcriptPath: path, transcriptRoot: projects });
  const refusal = expect(queued).rejects.toMatchObject({ code: 'no_input' });
  const replaced = part === 'projects' ? projects : join(projects, 'p');
  renameSync(replaced, join(config, 'moved'));
  symlinkSync(join(config, 'moved'), replaced);
  release();
  await first;
  await refusal;
  expect(rec.calls).toHaveLength(1);
});

it('samples turns when a queued transcript is read', async () => {
  let turns = 1;
  let release!: () => void;
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const rec = recorder(async (_call, index) => { if (index === 0) { started(); await gate; } return success('Done.'); });
  const summarizer = make(rec.run, { turns: () => turns });
  const first = summarizer.summarize(request('a'));
  await ready;
  const queued = summarizer.summarize(request('b'));
  turns = 4;
  release();
  expect((await first).turns, 'active run retains the counter of its input').toBe(1);
  expect((await queued).turns, 'waiting run samples after the earlier run ends').toBe(4);
});

it('skips a cancelled queued session without spending its daily allowance', async () => {
  let finish!: (value: string) => void;
  const rec = recorder((_call, index) => index === 0 ? new Promise(resolve => { finish = resolve; }) : success('Done.'));
  const summarizer = make(rec.run, { dailyCap: 2 });
  const active = summarizer.summarize(request('a'));
  await vi.waitFor(() => expect(rec.calls).toHaveLength(1));
  const controller = new AbortController();
  const queued = summarizer.summarize({ ...request('b'), signal: controller.signal }).catch((error: unknown) => error);
  controller.abort();
  finish(success('Done.'));
  await active;
  expect(await queued).toBeInstanceOf(SummaryError);
  expect(rec.calls).toHaveLength(1);
  await expect(summarizer.summarize(request('c'))).resolves.toMatchObject({ summary: 'Done.' });
});
