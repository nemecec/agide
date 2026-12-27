import { Worker } from 'node:worker_threads';
import type { PageSecrets, TextJob } from './patternWorker';

const MATCH_LIMIT_MS = 2_000;
const MASK_LIMIT_MS = 10_000;
/** The texts of one masking, and apart from them its values: the calling thread copies them to the worker, and the masked texts back. */
const MASK_LIMIT_CHARS = 20_000_000;

export class PatternTooSlow extends Error {
  constructor(limitMs: number) {
    super(`the pattern was stopped after ${limitMs} ms without a result; use a simpler pattern, without a repeat inside a repeat, or leave it out`);
    this.name = 'PatternTooSlow';
  }
}

/** The text of a page is not given, because it was not searched to its end for the values that agents do not get. */
export class NotMasked extends Error {
  /** `tooMuch`: the same call for less text can pass. What asks for less is up to the tool, so the caller names it. */
  constructor(why: string, readonly tooMuch = false) {
    super(`the text of the page is not given, because ${why}`);
    this.name = 'NotMasked';
  }
}

/**
 * Runs a job in a worker (`patternWorker.ts`) that is terminated at the limit, since work on a text cannot be stopped from its
 * own thread. An error of the worker can quote the text, so the caller gets `failed` in its place.
 */
function inWorker<T>(workerFile: string | URL, job: TextJob, limitMs: number, late: Error, failed: Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile, { workerData: job });
    const timer = setTimeout(() => {
      reject(late);
      void worker.terminate();
    }, limitMs);
    worker.once('message', resolve);
    worker.once('error', () => reject(failed));
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(failed);
    });
  });
}

/** Which texts match a pattern of an agent: a regular expression can run without end. */
export async function matchTexts(workerFile: string | URL, pattern: string, texts: readonly string[], limitMs = MATCH_LIMIT_MS): Promise<readonly boolean[]> {
  if (texts.length === 0) return [];
  return inWorker(workerFile, { kind: 'match', texts, pattern }, limitMs, new PatternTooSlow(limitMs), new Error('the pattern could not be matched; leave it out'));
}

const sizeOf = (texts: readonly string[]): number => texts.reduce((sum, text) => sum + text.length, 0);

/**
 * The texts with the values masked. The page chooses the texts and the values, and with them how long the search takes. A
 * search that does not end, a size above a limit and a missing worker fail the call; no text comes back unmasked. The size of
 * the values has a limit of its own, since the size of a text that passes would tell how long they are.
 */
export async function maskTexts(workerFile: string | URL | undefined, texts: readonly string[], secrets: PageSecrets, limitMs = MASK_LIMIT_MS): Promise<readonly string[]> {
  const { cookies, fields, shown } = secrets;
  if (texts.length === 0 || (cookies.length === 0 && fields === '[]' && shown.length === 0)) return texts;
  if (workerFile === undefined) throw new NotMasked('the search for cookie and field values cannot run in this app; tell the user');
  if (sizeOf(texts) > MASK_LIMIT_CHARS) throw new NotMasked(`it is longer than the ${MASK_LIMIT_CHARS} characters that are searched for cookie and field values`, true);
  if (sizeOf([...cookies.map(({ value }) => value), fields, ...shown]) > MASK_LIMIT_CHARS) throw new NotMasked(`the cookies and the sensitive fields of the tab hold more than the ${MASK_LIMIT_CHARS} characters that can be searched for; tell the user`);
  const late = new NotMasked(`the search for cookie and field values in it did not end within ${limitMs} ms`, true);
  return inWorker(workerFile, { kind: 'mask', texts, ...secrets }, limitMs, late, new NotMasked('the search for cookie and field values in it failed; tell the user when this happens again'));
}
