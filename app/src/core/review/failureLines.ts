import { quotedValue } from '../coord/untrusted';
import { cleanLine } from '../inbox/text';
import type { TestRef } from './reports/types';

/** The failing tests that one message to an agent or one reviewer prompt lists for one set; the rest is named by count. */
export const LISTED_FAILURES = 30;
/** The characters of a failure message that a text keeps. */
export const LISTED_MESSAGE_CHARS = 300;

/**
 * Failing tests as the lines of a data block: suite, name and message as quoted values, so that no value can start a new line of
 * the document or look like an entry of the list, with the message cut to one line below its test. The suite, the name and the
 * message come from the code under test, so the block that holds these lines is marked as untrusted data by the caller.
 */
export function failureLines(refs: readonly TestRef[]): { readonly text: string; readonly shown: number } {
  const shown = refs.slice(0, LISTED_FAILURES);
  const text = shown
    .map((ref) => {
      const name = ref.suite === '' ? quotedValue(ref.name) : `${quotedValue(ref.suite)} ${quotedValue(ref.name)}`;
      const message = ref.message === null || cleanLine(ref.message) === '' ? undefined : quotedValue(ref.message, LISTED_MESSAGE_CHARS);
      return message === undefined ? `- ${name}` : `- ${name}\n  ${message}`;
    })
    .join('\n');
  return { text, shown: shown.length };
}
