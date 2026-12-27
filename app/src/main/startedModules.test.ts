import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModuleHandle } from './context';
import { FAILED_START_DISPOSAL_MS, startModules, startOrExit } from './startedModules';

/** Stand-in modules that write down when their disposal starts and ends. */
function standIns() {
  const log: string[] = [];
  const module = (name: string, failure?: Error): ModuleHandle<string> => ({
    service: name,
    dispose: async () => {
      log.push(`${name} begins`);
      await Promise.resolve();
      if (failure) throw failure;
      log.push(`${name} ends`);
    },
  });
  return { log, module };
}

const caught = (work: Promise<unknown>): Promise<unknown> => work.then(() => undefined, (error: unknown) => error);

describe('the modules of the app', () => {
  it('gives the services, and disposes one module after the other from the last to the first', async () => {
    const { log, module } = standIns();
    const app = await startModules(async (started) => {
      const first = started.keep(module('first'));
      started.keep({ service: undefined });
      return { first, last: started.keep(module('last')) };
    });
    expect(app.services, 'the services of the modules').toEqual({ first: 'first', last: 'last' });
    expect(log, 'nothing is disposed while the app runs').toEqual([]);
    await app.dispose();
    expect(log, 'the last one ends before the first one begins').toEqual(['last begins', 'last ends', 'first begins', 'first ends']);
  });

  it('disposes the other modules when some fail, and reports every failure', async () => {
    const { log, module } = standIns();
    const failures = [new Error('at once'), new Error('later')];
    const app = await startModules(async (started) => {
      started.keep(module('first'));
      started.keep(module('second', failures[1]));
      started.keep({
        service: undefined,
        dispose: () => {
          throw failures[0];
        },
      });
    });
    const error = await caught(app.dispose());
    expect(error, 'one error for all').toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors, 'the failures in the order of the disposal').toEqual(failures);
    expect(log, 'the first module is disposed').toContain('first ends');
  });

  it('disposes every module once when the disposal is asked for again', async () => {
    const { log, module } = standIns();
    const failure = new Error('stuck');
    const app = await startModules(async (started) => {
      started.keep(module('first'));
      started.keep(module('last', failure));
    });
    const during = [app.dispose(), app.dispose()];
    const outcomes = await Promise.all(during.map(caught));
    expect(log, 'one disposal').toEqual(['last begins', 'first begins', 'first ends']);
    expect(outcomes, 'both callers wait for it and hear of the failure').toEqual([expect.objectContaining({ errors: [failure] }), expect.objectContaining({ errors: [failure] })]);
    await caught(app.dispose());
    expect(log, 'a call after the end disposes nothing').toHaveLength(3);
  });

  it('disposes what has started when a later module fails to start', async () => {
    const { log, module } = standIns();
    const failure = new Error('no database');
    const starting = startModules(async (started) => {
      started.keep(module('first'));
      started.keep(module('second'));
      await Promise.reject(failure);
      started.keep(module('never'));
    });
    expect(await caught(starting), 'the reason of the failed start').toBe(failure);
    expect(log, 'the modules are disposed before the caller hears of it').toEqual(['second begins', 'second ends', 'first begins', 'first ends']);
  });

  it('names the failed start first when the disposal after it fails too', async () => {
    const { module } = standIns();
    const [failure, left] = [new Error('no database'), new Error('stuck')];
    const error = await caught(
      startModules(async (started) => {
        started.keep(module('first', left));
        throw failure;
      }),
    );
    expect((error as AggregateError).errors, 'both failures').toEqual([failure, left]);
  });
});

describe('a disposal that hangs after a failed start', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const hangs = (): Promise<void> => new Promise(() => undefined);
  const late = { message: `what had started did not stop within ${FAILED_START_DISPOSAL_MS / 1000} s` };

  it('holds the reason of the modules back for a few seconds at most', async () => {
    const failure = new Error('no database');
    let error: unknown;
    void startModules(async (started) => {
      started.keep({ service: undefined, dispose: hangs });
      throw failure;
    }).catch((caughtError: unknown) => (error = caughtError));
    await vi.advanceTimersByTimeAsync(FAILED_START_DISPOSAL_MS - 1);
    expect(error, 'the disposal has its time').toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect((error as AggregateError).errors, 'the reason, and that the disposal did not end').toEqual([failure, expect.objectContaining(late)]);
  });

  it('gives a module the time of its limit, names it when that runs out, and disposes the one before it', async () => {
    const { log, module } = standIns();
    const app = await startModules(async (started) => {
      started.keep(module('first'));
      started.keep({ service: undefined, dispose: hangs }, { name: 'slow', timeoutMs: 20_000 });
    });
    const ended = caught(app.dispose());
    await vi.advanceTimersByTimeAsync(19_999);
    expect(log, 'the slow module has its time').toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(((await ended) as AggregateError).errors, 'the module that took too long').toEqual([expect.objectContaining({ message: 'disposal deadline reached: slow' })]);
    expect(log, 'the module before it').toEqual(['first begins', 'first ends']);
  });

  it('does not keep the app from ending', async () => {
    const failure = new Error('no window');
    const said: unknown[] = [];
    void startOrExit({ start: () => Promise.reject(failure), dispose: hangs, failed: (error) => said.push(error), report: (error) => said.push(error), exit: (code) => said.push(code) });
    await vi.advanceTimersByTimeAsync(FAILED_START_DISPOSAL_MS - 1);
    expect(said, 'the reason is there at once').toEqual([failure]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said, 'then the app exits').toEqual([failure, expect.objectContaining(late), 1]);
  });
});

describe('the start of the app', () => {
  /** An app whose calls are written down; `disposal` is what its disposal ends with. */
  const app = (start: () => Promise<void>, disposal: Promise<void> = Promise.resolve()) => {
    const log: unknown[] = [];
    const dispose = async (): Promise<void> => {
      log.push('dispose');
      await disposal;
      log.push('disposed');
    };
    return { log, run: () => startOrExit({ start, dispose, failed: (error) => log.push(['failed', error]), report: (error) => log.push(error), exit: (code) => log.push(`exit ${code}`) }) };
  };

  it('leaves an app alone that has started', async () => {
    const { log, run } = app(() => Promise.resolve());
    await run();
    expect(log, 'nothing is disposed').toEqual([]);
  });

  it('gives the reason of a failed start, disposes what has started and exits', async () => {
    const failure = new Error('no window');
    const { log, run } = app(() => Promise.reject(failure));
    await run();
    expect(log, 'the reason comes first and the exit last').toEqual([['failed', failure], 'dispose', 'disposed', 'exit 1']);
  });

  it('exits when the disposal fails too, and gives each of its failures', async () => {
    const [failure, one, other] = [new Error('no window'), new Error('one'), new Error('other')];
    const { log, run } = app(() => Promise.reject(failure), Promise.reject(new AggregateError([one, other])));
    await run();
    expect(log, 'every failure').toEqual([['failed', failure], 'dispose', one, other, 'exit 1']);
  });
});
