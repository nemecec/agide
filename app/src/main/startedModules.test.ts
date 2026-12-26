import { describe, expect, it } from 'vitest';
import type { ModuleHandle } from './context';
import { startModules } from './startedModules';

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
