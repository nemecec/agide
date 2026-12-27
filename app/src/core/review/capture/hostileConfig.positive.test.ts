import { describe, expect, it, vi } from 'vitest';
import { PLANTS, reads, runCalls } from './fixtures/hostilePlants';

/** The rule under test is off in this file: every call gets the arguments and the environment that the caller gave. */
vi.mock('../../isolation/gitSettings', async (load) => ({
  ...(await load<typeof import('../../isolation/gitSettings')>()),
  buildHostGit: (args: readonly string[], env: NodeJS.ProcessEnv) => ({ args: [...args], env, ignored: [] }),
}));

describe('without the settings of hostGit', () => {
  it.for(Object.entries(PLANTS))('a call of the app runs the program of %s', async ([, plant], { skip }) => {
    skip(!reads(plant), 'this Git does not read the setting');
    const outcome = await runCalls(plant);
    const calls = Object.keys(outcome.ran);
    if (plant.direct === undefined) expect(calls, `the calls that ran the program; failed: ${JSON.stringify(outcome.failed)}`).not.toEqual([]);
    else expect(calls, 'the call of the plant ran the program').toContain('direct');
  });

  it('no program runs in a repository that names none', async () => {
    expect(await runCalls({ arm: () => undefined }), 'every call works and leaves no mark').toEqual({ ran: {}, failed: {}, warnings: [] });
  });
});
