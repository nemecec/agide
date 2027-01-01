import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { askTextRefusal } from '../assistant/schemas';
import { resolveInput } from './schemas';
import { setHostTools, type HostTools } from '../isolation/hostTools';
import { IsolationError } from '../isolation/types';
import { summaryArgs } from '../summary/summaryPrompt';
import { KILL_GRACE_MS, type SummaryCall, type SummaryProcess } from '../summary/summaryProcess';
import { createQuickbarHandlers } from './commands';
import { QuickbarResolver, type QuickbarResolverDeps } from './QuickbarResolver';
import { derivedGithubToken, envelope, fakeCli, modelAnswer, QuickbarWorld, type FakeCli } from './quickbarTestKit';
import { MemoryQuickbarSettingsStore } from './settingsStore';
import { QUICKBAR_OUTPUT_MAX_BYTES, QUICKBAR_TIMEOUT_MS, type QuickbarEvent, type QuickbarResolveResult } from './types';

let tempRoot: string;
beforeAll(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'agide-quickbar-resolver-'));
});
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));
afterEach(() => vi.useRealTimers());

interface Rig {
  readonly world: QuickbarWorld;
  readonly resolver: QuickbarResolver;
  readonly settings: MemoryQuickbarSettingsStore;
  readonly logins: number[];
  loginAnswer: boolean;
}

function rig(run: SummaryProcess, extra: Partial<QuickbarResolverDeps> = {}): Rig {
  const world = new QuickbarWorld();
  const settings = new MemoryQuickbarSettingsStore();
  const state: Rig = {
    world,
    settings,
    logins: [],
    loginAnswer: true,
    resolver: undefined as unknown as QuickbarResolver,
  };
  const resolver = new QuickbarResolver({
    facts: world.facts,
    settings,
    env: () => ({ HOME: '/home/u', CLAUDE_CONFIG_DIR: '/profile/claude' }),
    login: async () => {
      state.logins.push(state.logins.length);
      return state.loginAnswer;
    },
    run,
    tempRoot,
    ...extra,
  });
  return Object.assign(state, { resolver });
}

const full = (r: Rig, text: string, requestId = 'r1', leafId?: string): Promise<QuickbarResolveResult> =>
  r.resolver.resolve({ text, requestId, mode: 'full', ...(leafId === undefined ? {} : { leafId }) });

const codeOf = (result: QuickbarResolveResult): string => (result.status === 'error' ? result.code : result.status);

const answering = (answer: string): FakeCli => fakeCli(() => envelope(answer));

/** A fake CLI whose runs wait until the test releases them; an abort rejects as `execFile` does, unless `ignoreAbort`. */
function heldCli(options: { ignoreAbort?: boolean } = {}) {
  const pending: { call: SummaryCall; resolve: (stdout: string) => void; reject: (error: unknown) => void }[] = [];
  const cli = fakeCli(
    (_prompt, call) =>
      new Promise<string>((resolve, reject) => {
        pending.push({ call, resolve, reject });
        if (!options.ignoreAbort) call.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })));
      }),
  );
  return { cli, pending };
}

describe('QuickbarResolver: what is sent and when', () => {
  it('answers a pull request link with a local proposal and starts no run', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    const result = await full(r, 'https://github.com/octo/repo/pull/7');
    expect(result, 'a local proposal of the New task dialog').toMatchObject({ status: 'proposal', requestId: 'r1', proposal: { commandId: 'task_start', origin: 'local', rule: 'pull-request' } });
    expect(cli.calls, 'no run for a local match').toEqual([]);
  });

  it('refuses the title of a command outside the list without a run', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    expect(await full(r, 'Remove'), 'the title of ui_remove_node').toMatchObject({ status: 'error', code: 'not_allowed', message: 'The bar does not run Remove. Use its own menu.' });
    expect(codeOf(await full(r, 'delete a task')), 'the title of task_delete').toBe('not_allowed');
    expect(cli.calls, 'nothing is sent for an excluded command').toEqual([]);
  });

  it('sends nothing with model help off', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    r.settings.set(false);
    expect(await full(r, 'switch to the pair layout'), 'model help is off').toMatchObject({ status: 'error', code: 'model_off', message: expect.stringContaining('Model help is off') });
    expect(cli.calls, 'no run').toEqual([]);
  });

  it('sends nothing for text that looks like a secret', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    expect(codeOf(await full(r, `use the token ${derivedGithubToken()} please`)), 'a GitHub token in the text').toBe('looks_secret');
    expect(cli.calls, 'no run').toEqual([]);
  });

  it('sends nothing while the user types: local mode answers none for free text and runs no process', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    expect(await r.resolver.resolve({ text: 'switch to the pair layout', requestId: 'r1', mode: 'local' }), 'no rule matched').toEqual({ status: 'none', requestId: 'r1' });
    expect(await r.resolver.resolve({ text: '   ', requestId: 'r2', mode: 'local' }), 'empty text in local mode').toEqual({ status: 'none', requestId: 'r2' });
    expect(cli.calls, 'no run').toEqual([]);
  });

  it('answers empty and too long text without a run', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    expect(codeOf(await full(r, ' \u0000 ')), 'control characters only').toBe('empty');
    expect(codeOf(await full(r, 'x'.repeat(501))), 'above 500 characters').toBe('too_long');
    expect(cli.calls, 'no run').toEqual([]);
  });

  it('runs once for free text with the summary arguments, the environment of the profile and the text inside its block', async () => {
    const cli = answering(modelAnswer('layout_switch', { layoutId: 'pair' }, 'The user asks for the pair layout.'));
    const r = rig(cli.run);
    const result = await full(r, 'switch to\u0007the pair layout');
    expect(result, 'a model proposal').toMatchObject({ status: 'proposal', proposal: { commandId: 'layout_switch', origin: 'model', preview: 'Switch to the Pair layout', reason: 'The user asks for the pair layout.' } });
    expect(cli.calls.length, 'one run').toBe(1);
    const call = cli.calls[0]!;
    expect(call.args, 'the arguments of the summary run').toEqual(summaryArgs());
    expect(call.env, 'the environment the resolver was given').toEqual({ HOME: '/home/u', CLAUDE_CONFIG_DIR: '/profile/claude' });
    expect([call.timeoutMs, call.outputLimit], 'the time limit and the output limit').toEqual([QUICKBAR_TIMEOUT_MS, QUICKBAR_OUTPUT_MAX_BYTES]);
    expect(JSON.stringify(call), 'no typed text in the arguments or the environment').not.toContain('pair layout');
    expect(cli.prompts[0], 'the cleaned text between the request markers').toMatch(/BEGIN REQUEST [0-9a-f]{24}\nswitch to the pair layout\nEND REQUEST/);
    expect(r.logins, 'no login check for a run that answers').toEqual([]);
    expect(readdirSync(tempRoot), 'the run directory is gone').toEqual([]);
  });
});

describe('QuickbarResolver: failed runs and the login check', () => {
  it('answers no_cli for a refusal of the host tools and checks no login', async () => {
    const r = rig(async () => {
      throw new IsolationError('failed', 'the Claude CLI for the quick bar (claude) was not found', '/some/path');
    });
    expect(await full(r, 'do something'), 'the fixed text of the refusal').toMatchObject({ status: 'error', code: 'no_cli', message: 'the Claude CLI for the quick bar (claude) was not found' });
    expect(r.logins, 'no login check').toEqual([]);
  });

  it('checks the login once after a failed run: not signed in when it answers false, failed when it answers true', async () => {
    const r = rig(async () => {
      throw Object.assign(new Error('exit'), { code: 1 });
    });
    r.loginAnswer = false;
    expect(await full(r, 'do something'), 'the login could not be confirmed').toMatchObject({
      status: 'error',
      code: 'not_signed_in',
      message: 'The app could not confirm a Claude login for this profile. Pull request links, Jira keys and command names work.',
    });
    expect(r.logins.length, 'one login check').toBe(1);
    r.loginAnswer = true;
    expect(codeOf(await full(r, 'do something', 'r2')), 'a signed-in profile reads failed').toBe('failed');
    expect(r.logins.length, 'one more check').toBe(2);
  });

  it('checks the login after an error envelope, and not after a stop at the budget or output it cannot read', async () => {
    const r = rig(fakeCli((prompt) => (prompt.includes('budget') ? JSON.stringify({ subtype: 'error_max_budget_usd', is_error: true }) : prompt.includes('garbage') ? 'not json' : JSON.stringify({ is_error: true, result: 'x' }))).run);
    r.loginAnswer = false;
    expect(codeOf(await full(r, 'an error please')), 'an error envelope of a signed-out profile').toBe('not_signed_in');
    expect(await full(r, 'the budget please', 'r2'), 'the budget').toMatchObject({ code: 'failed', message: 'The run stopped at its budget.' });
    expect(codeOf(await full(r, 'garbage please', 'r3')), 'output that is not JSON').toBe('bad_output');
    expect(r.logins.length, 'only the error envelope checked the login').toBe(1);
  });

  describe('a run that ends with status 1', () => {
    const budget = JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true });
    const exited = (stdout: string): Error => Object.assign(new Error('exit'), { code: 1, stdout });

    it('answers the stop at the budget without a login check', async () => {
      const r = rig(async () => {
        throw exited(budget);
      });
      r.loginAnswer = false;
      expect(await full(r, 'do something'), 'the budget').toMatchObject({ status: 'error', code: 'failed', message: 'The run stopped at its budget.' });
      expect(r.logins, 'no login check').toEqual([]);
    });

    it('checks the login for an error envelope and for output that is no envelope', async () => {
      for (const stdout of [JSON.stringify({ is_error: true, result: 'x' }), 'not json', '']) {
        const r = rig(async () => {
          throw exited(stdout);
        });
        r.loginAnswer = false;
        expect(codeOf(await full(r, 'do something')), `the login is asked for the output ${JSON.stringify(stdout)}`).toBe('not_signed_in');
      }
    });

    it('answers cancelled for a cancelled request that stopped at its budget', async () => {
      const held = heldCli({ ignoreAbort: true });
      const r = rig(held.cli.run);
      const cancelled = full(r, 'a request');
      await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
      r.resolver.cancel();
      held.pending[0]!.reject(exited(budget));
      expect(codeOf(await cancelled), 'the cancel stays the reason').toBe('cancelled');
    });

    it('reads an envelope that arrives after the exit of the program', async () => {
      const stream = () => Object.assign(new EventEmitter(), { destroy: vi.fn() });
      const child = Object.assign(new EventEmitter(), { pid: 1, stdout: stream(), stderr: stream(), kill: vi.fn() });
      let done: ((error: Error, stdout: string, stderr: string) => void) | undefined;
      const restore = setHostTools({
        require: () => '/fake/claude',
        execFile: (_program: string, _args: string[], _options: unknown, callback: typeof done) => {
          done = callback;
          return child;
        },
      } as unknown as HostTools);
      try {
        const r = rig(undefined as unknown as SummaryProcess);
        const running = full(r, 'do something');
        await vi.waitFor(() => expect(done, 'the program started').toBeDefined());
        child.emit('exit', 1, null);
        const closed = child.stdout.destroy.mock.calls.length;
        done?.(Object.assign(new Error('exit'), { code: 1 }), budget, '');
        expect(await running, 'the budget').toMatchObject({ code: 'failed', message: 'The run stopped at its budget.' });
        expect(closed, 'the output stays open after the exit').toBe(0);
      } finally {
        restore();
      }
    });
  });

  it('answers bad_output for output above the limit and checks no login', async () => {
    const r = rig(async () => {
      throw Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true });
    });
    r.loginAnswer = false;
    expect(codeOf(await full(r, 'do something')), 'output above the limit').toBe('bad_output');
    expect(r.logins, 'no login check').toEqual([]);
  });

  it('answers failed without a login check when the run could not start or ended without an exit status', async () => {
    for (const [name, error] of [
      ['the system shell did not start', Object.assign(new Error('spawn sh ENOENT'), { code: 'ENOENT' })],
      ['the prompt file could not be written', Object.assign(new Error('permission denied'), { code: 'EACCES' })],
      ['an error with no code', new Error('something broke')],
      ['the process was ended by a signal', Object.assign(new Error('signal'), { code: null, signal: 'SIGSEGV', killed: false })],
    ] as const) {
      const r = rig(async () => {
        throw error;
      });
      r.loginAnswer = false;
      expect(await full(r, 'do something'), name).toMatchObject({ status: 'error', code: 'failed', message: 'The Claude run ended with an error.' });
      expect(r.logins, `${name}: no login check`).toEqual([]);
    }
  });

  it('answers failed without a login check when the run directory cannot be made', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run, { tempRoot: join(tempRoot, 'missing', 'folder') });
    r.loginAnswer = false;
    expect(codeOf(await full(r, 'do something')), 'the temporary directory fails').toBe('failed');
    expect(r.logins, 'no login check').toEqual([]);
    expect(cli.calls, 'the CLI never started').toEqual([]);
  });

  it('stops a held run at the time limit and answers timeout without a login check', async () => {
    vi.useFakeTimers();
    const r = rig(
      fakeCli(
        (_prompt, call) =>
          new Promise<string>((_resolve, reject) => {
            setTimeout(() => reject(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null })), call.timeoutMs);
          }),
      ).run,
    );
    r.loginAnswer = false;
    const pending = full(r, 'do something');
    await vi.advanceTimersByTimeAsync(QUICKBAR_TIMEOUT_MS);
    expect(codeOf(await pending), 'the time limit').toBe('timeout');
    expect(r.logins, 'no login check').toEqual([]);
  });
});

describe('QuickbarResolver: one run at a time', () => {
  it('aborts a running run on a newer full resolve', async () => {
    const held = heldCli();
    const r = rig(held.cli.run);
    const first = full(r, 'first request', 'r1');
    await vi.waitFor(() => expect(held.pending.length, 'the first run started').toBe(1));
    const second = full(r, 'second request', 'r2');
    await vi.waitFor(() => expect(held.pending.length, 'the second run started').toBe(2));
    for (const run of held.pending) if (!run.call.signal?.aborted) run.resolve(envelope(modelAnswer(null)));
    expect(await first, 'the first run is cancelled').toMatchObject({ status: 'error', code: 'cancelled', requestId: 'r1' });
    expect(codeOf(await second), 'the second run answers').toBe('no_match');
  });

  it('aborts the run of the request that cancel names, and no other', async () => {
    const held = heldCli();
    const r = rig(held.cli.run);
    const running = full(r, 'a request', 'r1');
    await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
    expect(r.resolver.cancel('other'), 'another request id aborts nothing').toBe(false);
    expect(r.resolver.cancel('r1'), 'the run is aborted').toBe(true);
    expect(codeOf(await running), 'cancelled').toBe('cancelled');
    expect(r.resolver.cancel(), 'nothing runs after it').toBe(false);
  });

  it('checks no login for a run that fails after cancel or after a newer full resolve', async () => {
    const held = heldCli({ ignoreAbort: true });
    const r = rig(held.cli.run);
    r.loginAnswer = false;
    const cancelled = full(r, 'a request', 'r1');
    await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
    r.resolver.cancel();
    held.pending[0]!.reject(Object.assign(new Error('exit'), { code: 1 }));
    expect(codeOf(await cancelled), 'a cancelled request').toBe('cancelled');
    const superseded = full(r, 'first request', 'r2');
    await vi.waitFor(() => expect(held.pending.length, 'the next run started').toBe(2));
    const newer = full(r, 'second request', 'r3');
    await vi.waitFor(() => expect(held.pending.length, 'the newest run started').toBe(3));
    held.pending[1]!.reject(Object.assign(new Error('exit'), { code: 1 }));
    expect(codeOf(await superseded), 'a superseded request').toBe('cancelled');
    held.pending[2]!.resolve(envelope(modelAnswer(null)));
    await newer;
    expect(r.logins, 'no login check for either').toEqual([]);
  });

  it('aborts the running run on dispose and starts none after it', async () => {
    const held = heldCli();
    const r = rig(held.cli.run);
    const running = full(r, 'a request');
    await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
    r.resolver.dispose();
    expect(codeOf(await running), 'the running run').toBe('cancelled');
    expect(codeOf(await full(r, 'another request', 'r2')), 'a resolve after the dispose').toBe('cancelled');
    expect(held.pending.length, 'no second run').toBe(1);
  });
});

describe('QuickbarResolver: the promise of a dispose', () => {
  /** What `promise` came to before the next turn of the event loop. */
  const atOnce = (promise: Promise<void>): Promise<string> => Promise.race([promise.then(() => 'settled'), new Promise<string>((resolve) => setImmediate(resolve, 'waits'))]);
  const aborted = () => Object.assign(new Error('aborted'), { code: 'ABORT_ERR' });

  it('removes the prompt files at once and waits for every process that ends late, the one of a cancelled request too', async () => {
    const held = heldCli({ ignoreAbort: true });
    const r = rig(held.cli.run);
    const cancelled = full(r, 'first request', 'r1');
    await vi.waitFor(() => expect(held.pending.length, 'the first run started').toBe(1));
    r.resolver.cancel('r1');
    const running = full(r, 'second request', 'r2');
    await vi.waitFor(() => expect(held.pending.length, 'the second run started').toBe(2));
    const disposed = r.resolver.dispose();
    expect(held.pending.map((run) => run.call.signal?.aborted), 'both processes are told to stop').toEqual([true, true]);
    held.pending[1]!.reject(aborted());
    expect(codeOf(await running), 'the running request').toBe('cancelled');
    expect(await atOnce(disposed), 'the process of the cancelled request goes on').toBe('waits');
    expect(readdirSync(tempRoot), 'the prompt files are gone before the processes end').toEqual([]);
    held.pending[0]!.reject(aborted());
    await disposed;
    expect(readdirSync(tempRoot), 'nothing of the runs is left when the dispose settles').toEqual([]);
    expect(codeOf(await cancelled), 'the cancelled request').toBe('cancelled');
  });

  it('gives up a process that outlives its kill, one second after the grace of the kill', async () => {
    const held = heldCli({ ignoreAbort: true });
    const r = rig(held.cli.run);
    void full(r, 'a request');
    await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
    vi.useFakeTimers();
    try {
      let settled = false;
      void r.resolver.dispose().then(() => (settled = true));
      expect(readdirSync(tempRoot), 'the prompt file is gone at once').toEqual([]);
      await vi.advanceTimersByTimeAsync(KILL_GRACE_MS + 999);
      expect(settled, 'the dispose waits for the process').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled, 'the dispose waits no longer').toBe(true);
    } finally {
      vi.useRealTimers();
      held.pending[0]!.reject(aborted());
    }
  });

  it('settles at once when no run goes on', async () => {
    const r = rig(answering(modelAnswer(null)).run);
    expect(codeOf(await full(r, 'a request')), 'the run ended').toBe('no_match');
    expect(await atOnce(r.resolver.dispose()), 'nothing to wait for').toBe('settled');
  });
});

describe('QuickbarResolver: a request is one run from its start', () => {
  /** Facts whose current node is held until the test releases it. */
  function heldFacts() {
    const world = new QuickbarWorld();
    world.node({ id: 'f1', kind: 'folder', title: 'Work', parentId: null });
    world.current = 'f1';
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reads: number[] = [];
    const facts = {
      ...world.facts,
      currentNode: async () => {
        reads.push(reads.length);
        await gate;
        return world.facts.currentNode();
      },
    };
    return { facts, release, reads };
  }

  it('cancels a request that has not started its run yet, and starts no run for it', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    const pending = full(r, 'free text of a', 'a');
    expect(r.resolver.cancel('a'), 'the request is known before it asks for anything').toBe(true);
    expect(codeOf(await pending), 'cancelled').toBe('cancelled');
    expect(cli.calls, 'the CLI never started').toEqual([]);
    expect(readdirSync(tempRoot), 'no run directory was made').toEqual([]);
  });

  it('stops the earlier request before its run when a newer full resolve comes', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    const first = full(r, 'first free text', 'a');
    const second = full(r, 'second free text', 'b');
    expect(codeOf(await first), 'the earlier request').toBe('cancelled');
    expect(codeOf(await second), 'the newer request answers').toBe('no_match');
    expect(cli.calls.length, 'one run only').toBe(1);
    expect(cli.prompts[0], 'the run is the newer request').toContain('second free text');
  });

  it('leaves a request alone that a local resolve of the typing passes', async () => {
    const held = heldCli();
    const r = rig(held.cli.run);
    const running = full(r, 'a request', 'a');
    await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
    expect(await r.resolver.resolve({ text: 'more typing', requestId: 'local-1', mode: 'local' }), 'a local resolve').toEqual({ status: 'none', requestId: 'local-1' });
    held.pending[0]!.resolve(envelope(modelAnswer(null)));
    expect(codeOf(await running), 'the run was not aborted').toBe('no_match');
  });

  it('cancels a request while its local rule waits for the current node, and answers cancelled', async () => {
    const { facts, release, reads } = heldFacts();
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run, { facts });
    const pending = full(r, 'Start a task', 'a');
    await vi.waitFor(() => expect(reads.length, 'the rule reads the current node').toBe(1));
    expect(r.resolver.cancel('a'), 'cancel finds the request').toBe(true);
    release();
    expect(codeOf(await pending), 'the proposal of the rule is not answered').toBe('cancelled');
    expect(cli.calls, 'no run').toEqual([]);
  });

  it('cancels a request while the answer of the run waits for the current node, and answers cancelled', async () => {
    const { facts, release, reads } = heldFacts();
    const cli = answering(modelAnswer('swarm_start', {}));
    const r = rig(cli.run, { facts });
    const pending = full(r, 'free text of a', 'a');
    await vi.waitFor(() => expect(reads.length, 'the answer reads the current node').toBe(1));
    expect(r.resolver.cancel('a'), 'cancel finds the request after its run ended').toBe(true);
    release();
    expect(codeOf(await pending), 'the stale proposal is not answered').toBe('cancelled');
  });

  it('stops a request that waits for the current node when a newer full resolve comes', async () => {
    const { facts, release } = heldFacts();
    const cli = answering(modelAnswer('swarm_start', {}));
    const r = rig(cli.run, { facts });
    const first = full(r, 'free text of a', 'a');
    await vi.waitFor(() => expect(cli.calls.length, 'the first run ended and its answer waits').toBe(1));
    const second = full(r, 'free text of b', 'b');
    release();
    expect(codeOf(await first), 'the earlier request').toBe('cancelled');
    expect(codeOf(await second), 'the newer request').toBe('proposal');
  });

  it('forgets a request when it ends, so a later cancel finds nothing', async () => {
    const cli = answering(modelAnswer(null));
    const r = rig(cli.run);
    await full(r, 'free text', 'a');
    expect(r.resolver.cancel('a'), 'nothing is running').toBe(false);
  });
});

describe('QuickbarResolver: the focused page', () => {
  const pr = 'https://github.com/octo/repo/pull/12';
  const other = 'https://github.com/octo/other/pull/99';

  function pairWindow() {
    const cli = answering(modelAnswer('task_start', { source: '@focused-page' }, 'The page the user looks at.'));
    const r = rig(cli.run);
    const events: QuickbarEvent[] = [];
    const handlers = createQuickbarHandlers({ resolver: r.resolver, settings: r.settings, opener: r.world.opener, emit: (event) => events.push(event) });
    r.world.node({ id: 'f1', kind: 'folder', title: 'Reviews', parentId: null });
    r.world.node({ id: 'tabA', kind: 'leaf', title: 'PR tab', parentId: 'f1', surfaceType: 'browser-tab' });
    r.world.node({ id: 'tabB', kind: 'leaf', title: 'Other tab', parentId: 'f1', surfaceType: 'browser-tab' });
    r.world.tabs.set('tabA', pr);
    r.world.tabs.set('tabB', other);
    // Pair layout: the tree selects tabB, and tabA shows in node.secondary.
    r.world.current = 'tabB';
    return { r, handlers, events };
  }

  const sourceOf = (result: QuickbarResolveResult): unknown => (result.status === 'proposal' && result.proposal.action.kind === 'dialog' && result.proposal.action.dialog.kind === 'new-task' ? result.proposal.action.dialog.source : undefined);

  it('uses the tab the bar opened from when the resolve names it', async () => {
    const { r, handlers, events } = pairWindow();
    expect(handlers.quickbar_open({ leafId: 'tabA' }, { caller: { kind: 'ui' } }), 'the open answers').toEqual({ opened: true });
    expect(events, 'the open event names the tab').toEqual([{ type: 'quickbar.open', leafId: 'tabA' }]);
    const result = await full(r, 'start a task from this pull request', 'r1', 'tabA');
    expect(sourceOf(result), 'the opener tab, not node.current').toBe(pr);
  });

  it('uses node.current when the resolve names another tab or none', async () => {
    const { r, handlers } = pairWindow();
    handlers.quickbar_open({ leafId: 'tabA' }, { caller: { kind: 'ui' } });
    expect(sourceOf(await full(r, 'start a task from this pull request', 'r1', 'tabX')), 'a leafId that is not the opener').toBe(other);
    expect(sourceOf(await full(r, 'start a task from this pull request', 'r2')), 'no leafId').toBe(other);
  });

  it('forgets the tab of an earlier open when the bar opens without one', async () => {
    const { r, handlers, events } = pairWindow();
    handlers.quickbar_open({ leafId: 'tabA' }, { caller: { kind: 'ui' } });
    handlers.quickbar_open({}, { caller: { kind: 'ui' } });
    expect(events, 'the window chord emits no delayed reopen event').toEqual([{ type: 'quickbar.open', leafId: 'tabA' }]);
    expect(sourceOf(await full(r, 'start a task from this pull request', 'r1', 'tabA')), 'tab A of the earlier open is not used').toBe(other);
  });
});

describe('the quick bar commands', () => {
  it('cancel answers whether a run was aborted, and the settings commands read, write and announce', async () => {
    const held = heldCli();
    const r = rig(held.cli.run);
    const events: QuickbarEvent[] = [];
    const handlers = createQuickbarHandlers({ resolver: r.resolver, settings: r.settings, opener: r.world.opener, emit: (event) => events.push(event) });
    const ctx = { caller: { kind: 'ui' } } as const;
    const running = handlers.quickbar_resolve({ text: 'a request', requestId: 'r1', mode: 'full' }, ctx) as Promise<QuickbarResolveResult>;
    await vi.waitFor(() => expect(held.pending.length, 'the run started').toBe(1));
    expect(handlers.quickbar_cancel({ requestId: 'r1' }, ctx), 'the run is aborted').toEqual({ cancelled: true });
    expect(codeOf(await running), 'its answer').toBe('cancelled');
    expect(handlers.quickbar_cancel({}, ctx), 'nothing runs').toEqual({ cancelled: false });
    expect(handlers.quickbar_settings_get({}, ctx), 'on by default').toEqual({ modelHelp: true });
    expect(handlers.quickbar_settings_set({ modelHelp: false }, ctx), 'the new setting').toEqual({ modelHelp: false });
    expect(handlers.quickbar_settings_get({}, ctx), 'read back').toEqual({ modelHelp: false });
    expect(events, 'the change is announced').toEqual([{ type: 'quickbar.settings_changed' }]);
  });
});

describe('assistant resolution', () => {
  it.each(['local', 'full'] as const)('keeps assistant text out of the CLI in %s mode', async mode => {
    for (const modelHelp of [false, true]) {
      const cli = answering(modelAnswer(null));
      const r = rig(cli.run); r.settings.set(modelHelp);
      for (const prefix of ['>', '\u3164>', '\ufe0f>']) {
        for (const text of ['hello', 'a\nb', 'a\tb', 'a\u200bb', '!ls', '/clear', '#x', '@file', 'x'.repeat(2000), 'x'.repeat(2001), 'https://github.com/octo/repo/pull/7']) {
          const answer = await r.resolver.resolve({ text: prefix + text, mode, requestId: 'ask' });
          const refusal = askTextRefusal(text);
          expect(answer, `assistant result for ${JSON.stringify(text.slice(0, 20))}`).toMatchObject(refusal === undefined
            ? { status: 'proposal', proposal: { rule: 'assistant', action: { commandId: 'assistant_ask', input: { text } } } }
            : { status: 'error', code: 'invalid_input', message: refusal });
        }
      }
      expect(await r.resolver.resolve({ text: '>', mode, requestId: 'empty' }), 'bare prefix waits in local mode').toMatchObject(mode === 'local' ? { status: 'none' } : { status: 'error', code: 'needs_input' });
      for (const length of [501, 4000]) expect(await r.resolver.resolve({ text: 'x'.repeat(length), mode, requestId: 'long' }), 'ordinary text keeps its limit').toMatchObject({ status: 'error', code: 'too_long' });
      expect(cli.calls, 'assistant text never reaches CLI').toEqual([]);
      expect(r.logins, 'assistant text needs no login check').toEqual([]);
    }
  });
  it('rejects assistant_ask from a model answer', async () => {
    const cli = answering(modelAnswer('assistant_ask', { text: 'hello' }));
    expect(await full(rig(cli.run), 'ask about work'), 'model cannot propose assistant input').toMatchObject({ status: 'error', code: 'not_allowed' });
  });
  it('cancels the earlier full run when assistant text arrives', async () => {
    const { cli, pending } = heldCli(); const r = rig(cli.run);
    const earlier = full(r, 'what can I do', 'earlier');
    await vi.waitFor(() => expect(pending.length, 'earlier CLI started').toBe(1));
    expect(await full(r, '> hello', 'assistant'), 'assistant proposal').toMatchObject({ status: 'proposal' });
    expect(await earlier, 'earlier run cancelled').toMatchObject({ status: 'error', code: 'cancelled' });
  });
  it('accepts the field limit in the resolve schema', () => {
    for (const length of [4000, 4001]) expect(resolveInput.safeParse({ text: 'x'.repeat(length), mode: 'local', requestId: 'r' }).success, `schema boundary ${length}`).toBe(length === 4000);
  });
});
