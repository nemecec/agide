import { parentPort, workerData } from 'node:worker_threads';
import { maskValues, valueMarks } from './redaction.ts';

/** Work on the texts of a page whose time depends on what an agent or the page wrote. */
export type TextJob =
  | { readonly kind: 'match'; readonly texts: readonly string[]; readonly pattern: string }
  | ({ readonly kind: 'mask'; readonly texts: readonly string[] } & PageSecrets);

/** The values that agents do not get. */
export interface PageSecrets {
  /** The cookies of the tab's session. */
  readonly cookies: readonly { readonly value: string }[];
  /** What the sensitive fields hold, as the page gave it: a JSON array. */
  readonly fields: string;
  /** What the accessibility tree shows of sensitive fields. */
  readonly shown: readonly string[];
}

/** The pattern as a regular expression that ignores case; one that does not compile matches as plain text. */
function toRegExp(pattern: string): RegExp {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

function run(job: TextJob): readonly boolean[] | readonly string[] {
  if (job.kind === 'match') {
    const expression = toRegExp(job.pattern);
    return job.texts.map((text) => expression.test(text));
  }
  const marks = valueMarks(job.cookies, [...(JSON.parse(job.fields) as string[]), ...job.shown]);
  return job.texts.map((text) => maskValues(text, marks));
}

if (parentPort !== null && workerData !== null) parentPort.postMessage(run(workerData as TextJob));
