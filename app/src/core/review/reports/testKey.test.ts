import { describe, expect, it } from 'vitest';
import { reportLimits } from './limits';
import { cut, makeCase, plainMessage, plainName, testKey } from './testKey';
import { REPORT_LIMITS } from './types';

const limits = reportLimits();
const raw = { tool: 'junit', suite: 'suite', name: 'name', status: 'passed', message: null } as const;

describe('the key of a test', () => {
  it('is 64 hexadecimal characters and is the same for the same tool, suite and name', () => {
    expect(testKey('junit', 'suite', 'name'), 'a SHA-256 in hexadecimal').toMatch(/^[0-9a-f]{64}$/);
    expect(testKey('junit', 'suite', 'name'), 'the same input twice').toBe(testKey('junit', 'suite', 'name'));
  });

  it('differs when the tool, the suite or the name differs, also when the same text moves from one to the next', () => {
    const keys = [testKey('junit', 'a b', 'c'), testKey('junit', 'a', 'b c'), testKey('libtest', 'a b', 'c'), testKey('junit', 'a b', 'd'), testKey('junit', 'e', 'c')];
    expect(new Set(keys).size, 'five different inputs give five keys').toBe(5);
  });

  it('ignores control characters, bidi marks and the layout of white space, and treats canonically equal text as equal', () => {
    const plain = testKey('junit', 'suite one', 'caf\u00e9 works');
    expect(testKey('junit', 'suite\u0007  one', 'cafe\u0301\t works'), 'a control character, spaces, a tab and a decomposed letter').toBe(plain);
    expect(testKey('junit', 'suite \u202eone', 'caf\u00e9 works\n'), 'a bidi override and a line break').toBe(plain);
  });
});

describe('the cleaned text of a test', () => {
  it('is one line in normal form C', () => {
    expect(plainName('a\n\tb \u200b c'), 'line breaks, tabs and format characters become single spaces or vanish').toBe('a b c');
    expect(plainName('e\u0301'), 'a decomposed letter is composed').toBe('\u00e9');
  });

  it('cuts text at the limit and never inside a surrogate pair', () => {
    expect(cut('abcdef', 4), 'a plain cut').toBe('abcd');
    expect(cut('abc', 4), 'short text stays whole').toBe('abc');
    expect(cut('ab\u{1f600}c', 3), 'the cut would end inside the pair, so it ends before it').toBe('ab');
    expect(cut('ab\u{1f600}c', 4), 'the cut after a whole pair keeps it').toBe('ab\u{1f600}');
  });

  it('keeps the line feeds of a message, removes control and format characters and cuts it', () => {
    expect(plainMessage('first\nsecond\u0007 \u202eend', 100), 'control and bidi characters are gone, the line feed stays').toBe('first\nsecond end');
    expect(plainMessage('x'.repeat(50), 10), 'cut at the limit').toBe('x'.repeat(10));
    expect(plainMessage(' \n\u0007 ', 10), 'nothing left reads as no message').toBeNull();
  });
});

describe('a test case', () => {
  it('holds the cleaned suite and name, the status and the cleaned message', () => {
    const made = makeCase({ ...raw, suite: ' s\ts ', name: 'n\u0007n', status: 'failed', message: 'boom\u0007!' }, limits);
    expect(made, 'the case').toEqual({ key: testKey('junit', 's s', 'nn'), suite: 's s', name: 'nn', status: 'failed', message: 'boom!' });
  });

  it('has no message when it has none', () => {
    expect(makeCase(raw, limits).message, 'a null message stays null').toBeNull();
  });

  it('cuts a long name to the limit but makes the key from the whole name', () => {
    const shared = 'x'.repeat(REPORT_LIMITS.nameChars);
    const one = makeCase({ ...raw, name: `${shared}one` }, limits);
    const two = makeCase({ ...raw, name: `${shared}two` }, limits);
    expect(one.name, 'the name is cut at the limit').toBe(shared);
    expect(makeCase({ ...raw, name: 'y'.repeat(10_000) }, limits).name.length, 'a name of ten thousand characters is cut').toBe(REPORT_LIMITS.nameChars);
    expect(makeCase({ ...raw, suite: 'z'.repeat(10_000) }, limits).suite.length, 'a suite of ten thousand characters is cut').toBe(REPORT_LIMITS.nameChars);
    expect(one.key, 'two names that share their first characters are two tests').not.toBe(two.key);
  });

  it('cuts a long message to the limit', () => {
    expect(makeCase({ ...raw, status: 'failed', message: 'm'.repeat(5_000) }, limits).message?.length, 'a message of five thousand characters is cut').toBe(REPORT_LIMITS.messageChars);
  });
});
