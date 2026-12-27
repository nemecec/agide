import { once } from 'node:events';
import type { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { PATTERN_WORKER as WORKER } from './fakeCdp';
import { maskTexts, matchTexts, NotMasked, PatternTooSlow } from './patternMatch';

/** How often a timer of the calling thread ran while `work` was under way. */
async function ticksDuring(work: () => Promise<void>): Promise<number> {
  let ticks = 0;
  const ticking = setInterval(() => ticks++, 10);
  try {
    await work();
    return ticks;
  } finally {
    clearInterval(ticking);
  }
}

describe('matchTexts', () => {
  it('matches without regard to case, and a pattern that does not compile as plain text', async () => {
    expect(await matchTexts(WORKER, '^b+$', ['a', 'BBB', 'abb']), 'a regular expression').toEqual([false, true, false]);
    expect(await matchTexts(WORKER, 'f(', ['call F(1)', 'f']), 'a pattern that does not compile').toEqual([true, false]);
    expect(await matchTexts(WORKER, 'x', []), 'no texts').toEqual([]);
  });

  it('stops a pattern that does not end, leaves the calling thread free and says what to do', async () => {
    const ticks = await ticksDuring(async () => {
      const run = matchTexts(WORKER, '^(a+)+$', [`${'a'.repeat(60)}!`], 1_000);
      await expect(run, 'the error of a pattern without an end').rejects.toThrow(PatternTooSlow);
      await expect(run, 'the words for the agent').rejects.toThrow(/stopped after 1000 ms .* use a simpler pattern/);
    });
    expect(ticks, 'timers of the calling thread that ran in the meantime').toBeGreaterThan(20);
  });

  it('ends the thread of a pattern that it stops', async () => {
    const started: Worker[] = [];
    const note = (worker: Worker): void => void started.push(worker);
    process.on('worker', note);
    try {
      await expect(matchTexts(WORKER, '^(a+)+$', [`${'a'.repeat(60)}!`], 500), 'a pattern without an end').rejects.toThrow(PatternTooSlow);
    } finally {
      process.off('worker', note);
    }
    expect(started, 'the threads of one search').toHaveLength(1);
    const [worker] = started as [Worker];
    // A thread that has ended has the id -1.
    if (worker.threadId !== -1) await once(worker, 'exit', { signal: AbortSignal.timeout(10_000) });
    expect(worker.threadId, 'the thread after the end').toBe(-1);
  });

  it('fails for a worker that cannot run', async () => {
    await expect(matchTexts(new URL('./no-such-worker.ts', import.meta.url), 'x', ['x']), 'a missing worker file').rejects.toThrow();
  });
});

describe('maskTexts', () => {
  const secrets = (cookies: readonly string[], fields: readonly string[] = []) => ({ cookies: cookies.map((value) => ({ value })), fields: JSON.stringify(fields), shown: [] });

  it('masks cookie and field values in every text', async () => {
    expect(await maskTexts(WORKER, ['a cookie-value b', 'typed "x\\"y"', 'plain'], secrets(['cookie-value'], ['x"y'])), 'the texts in their order').toEqual(['a [cookie] b', 'typed "[sensitive field]"', 'plain']);
    expect(await maskTexts(WORKER, ['pw=secret-ABCDEFGH-tail', 'ABCDEFGHsecret'], secrets(['ABCDEFGH'], ['secret-ABCDEFGH-tail', 'Hsecret'])), 'values that overlap').toEqual(['pw=[sensitive field]', '[cookie]']);
  });

  it('masks what the accessibility tree shows of sensitive fields', async () => {
    expect(await maskTexts(WORKER, ['typed abc'], { ...secrets([]), shown: ['abc'] }), 'a value of the tree alone').toEqual(['typed [sensitive field]']);
  });

  it('needs no worker where there is nothing to search, and gives no text without one where there is', async () => {
    expect(await maskTexts(undefined, ['text'], secrets([])), 'no values').toEqual(['text']);
    expect(await maskTexts(undefined, [], secrets(['cookie-value'])), 'no texts').toEqual([]);
    await expect(maskTexts(undefined, ['text'], secrets(['cookie-value'])), 'a cookie and no worker').rejects.toThrow(NotMasked);
    await expect(maskTexts(undefined, ['text'], secrets([], ['abc'])), 'a field and no worker').rejects.toThrow(NotMasked);
    await expect(maskTexts(new URL('./no-such-worker.ts', import.meta.url), ['text'], secrets(['cookie-value'])), 'a missing worker file').rejects.toThrow(NotMasked);
  });

  it('stops a search that the page makes long, leaves the calling thread free and gives no text', async () => {
    const slow = Array.from({ length: 30 }, (_, index) => `${'a'.repeat(2_000 + index)}b${'a'.repeat(1_999)}`);
    const ticks = await ticksDuring(async () => {
      await expect(maskTexts(WORKER, ['a'.repeat(1_000_000)], secrets(slow), 1_000), 'the words for the agent').rejects.toThrow(/not given, .* did not end within 1000 ms$/);
    });
    expect(ticks, 'timers of the calling thread that ran in the meantime').toBeGreaterThan(20);
  });

  const failureOf = async (texts: readonly string[], values: Parameters<typeof maskTexts>[2], limitMs?: number): Promise<{ readonly tooMuch: boolean; readonly message: string }> => {
    const failure = await maskTexts(WORKER, texts, values, limitMs).catch((error: unknown) => error);
    if (!(failure instanceof NotMasked)) throw new Error('the texts came back');
    return { tooMuch: failure.tooMuch, message: failure.message };
  };

  it('refuses more characters than the calling thread copies in a moment, of the texts and of the values', async () => {
    const half = 'x'.repeat(10_000_001);
    expect(await failureOf([half, half], secrets(['cookie-value'])), 'the texts').toEqual({ tooMuch: true, message: expect.stringContaining('longer than the 20000000 characters') });
    for (const [values, label] of [[secrets([half, half]), 'the cookies'], [secrets([], [half, half]), 'the fields'], [{ ...secrets([]), shown: [half, half] }, 'the fields of the tree'], [secrets([half], [half]), 'both']] as const) {
      expect(await failureOf(['text'], values), label).toEqual({ tooMuch: false, message: expect.stringMatching(/hold more than the 20000000 characters .*; tell the user$/) });
    }
  });

  it('tells nothing about the length of the values by the size of the text that passes', async () => {
    const most = 'x'.repeat(20_000_000);
    const words = new Set<string>();
    for (const cookie of ['cookie-value', 'v'.repeat(4_000)]) {
      expect((await maskTexts(WORKER, [most], secrets([cookie])))[0]?.length, `the most that passes with a cookie of ${cookie.length} characters`).toBe(20_000_000);
      words.add((await failureOf([`${most}x`], secrets([cookie]))).message);
    }
    expect(words.size, 'the different words for one character more').toBe(1);
  });

  it('says for each cause whether less text helps', async () => {
    expect(await failureOf(['text'], { cookies: [], fields: 'no list', shown: [] }), 'a search that fails').toEqual({ tooMuch: false, message: expect.stringMatching(/search .* failed; tell the user when this happens again$/) });
    expect((await failureOf(['a'.repeat(1_000_000)], secrets(Array.from({ length: 30 }, (_, index) => `${'a'.repeat(2_000 + index)}b${'a'.repeat(1_999)}`)), 200)).tooMuch, 'a search that takes too long').toBe(true);
    await expect(maskTexts(undefined, ['text'], secrets(['cookie-value'])), 'no worker').rejects.toThrow(/cannot run in this app; tell the user$/);
  });

  it('fails without a word of the page when the values of the fields are no list', async () => {
    const failure = await maskTexts(WORKER, ['text'], { cookies: [], fields: 'private words', shown: [] }).catch((error: unknown) => error);
    expect(failure, 'the error').toBeInstanceOf(NotMasked);
    expect(String(failure), 'what the page gave').not.toContain('private');
  });
});
