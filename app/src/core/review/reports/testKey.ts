import { createHash } from 'node:crypto';
import { cleanLine, cleanText } from '../../inbox/text';
import type { ReportLimits } from './limits';
import type { ReportSource, TestCase, TestStatus } from './types';

/** A test as a reader found it, before the text is cleaned and the key is made. */
export interface RawCase {
  readonly tool: ReportSource;
  readonly suite: string;
  readonly name: string;
  readonly status: TestStatus;
  readonly message: string | null;
}

/** One line of plain text in Unicode normal form C, so that canonically equal names have one key. */
export const plainName = (text: string): string => cleanLine(text).normalize('NFC');

/** The first `max` characters, never ending inside a surrogate pair. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max;
  return text.slice(0, end);
}

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/** The key of a test: the SHA-256 of the tool, the suite and the name as a JSON array, so no choice of text makes two tests collide. */
export function testKey(tool: ReportSource, suite: string, name: string): string {
  return createHash('sha256').update(JSON.stringify([tool, plainName(suite), plainName(name)])).digest('hex');
}

/** Message text without control and format characters, cut to the limit; null when nothing is left. */
export function plainMessage(text: string, max: number): string | null {
  const cleaned = cut(cleanText(text).trim(), max);
  return cleaned === '' ? null : cleaned;
}

export function makeCase(raw: RawCase, limits: Pick<ReportLimits, 'nameChars' | 'messageChars'>): TestCase {
  const suite = plainName(raw.suite);
  const name = plainName(raw.name);
  return {
    key: testKey(raw.tool, suite, name),
    suite: cut(suite, limits.nameChars),
    name: cut(name, limits.nameChars),
    status: raw.status,
    message: raw.message === null ? null : plainMessage(raw.message, limits.messageChars),
  };
}
