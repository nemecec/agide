// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../../testing/fakeApi';
import { currentSummaryRun, resetSummaryRuns, startSummary } from './summaryRuns';

afterEach(() => resetSummaryRuns());

describe('startSummary', () => {
  it('marks the run as going on until the command answers, then clears it', async () => {
    let finish: (value: unknown) => void = () => undefined;
    installFakeApi({ session_summarize: () => new Promise((resolve) => (finish = resolve)) });
    const done = startSummary('s1');
    expect(currentSummaryRun('s1'), 'running at once').toEqual({ running: true });
    finish({ sessionId: 's1' });
    await done;
    expect(currentSummaryRun('s1'), 'idle after the answer').toEqual({ running: false });
  });

  it('keeps the reason of a refused run, as plain text, until the next run starts', async () => {
    installFakeApi({ session_summarize: { ok: false, error: { code: 'limit_reached', message: `The limit of 50 summaries a day is reached.${String.fromCodePoint(0x202e)}` } } });
    await startSummary('s1');
    expect(currentSummaryRun('s1'), 'the reason with the override shown as an escape').toEqual({ running: false, reason: 'The limit of 50 summaries a day is reached.\\u{202E}' });
    installFakeApi({ session_summarize: { sessionId: 's1' } });
    await startSummary('s1');
    expect(currentSummaryRun('s1').reason, 'a successful run clears it').toBeUndefined();
  });

  it('starts no second run of a session that runs', async () => {
    const fake = installFakeApi({ session_summarize: () => new Promise(() => undefined) });
    void startSummary('s1');
    await startSummary('s1');
    expect(fake.invoke.mock.calls.filter(([id]) => id === 'session_summarize').length, 'one command call').toBe(1);
  });

  it('gives a fixed reason when the call itself fails', async () => {
    installFakeApi({ session_summarize: () => Promise.reject(new Error('ipc down')) });
    await startSummary('s1');
    expect(currentSummaryRun('s1'), 'a reason that holds no error text').toEqual({ running: false, reason: 'The summary could not be started.' });
  });
});
