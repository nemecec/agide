import { describe, expect, it } from 'vitest';
import { lineEndingOf, withLineEnding } from './lineEndings';

describe('lineEndingOf', () => {
  it.each([
    ['', undefined],
    ['one line', undefined],
    ['a\u2028b\u2029c', undefined],
    ['a\nb', '\n'],
    ['a\n\n', '\n'],
    ['a\r\nb', '\r\n'],
    ['\r\n\r\n', '\r\n'],
    ['a\r\nb\n', 'mixed'],
    ['a\nb\r\n', 'mixed'],
    ['\na\r\n', 'mixed'],
    ['a\rb', 'mixed'],
    ['a\r\nb\r', 'mixed'],
    ['a\r\r\nb', 'mixed'],
  ])('of %j is %j', (text, ending) => {
    expect(lineEndingOf(text)).toBe(ending);
  });
});

describe('withLineEnding', () => {
  it('gives every line the same end and leaves the rest of the text alone', () => {
    expect(withLineEnding('\uFEFFa\r\nb\nc\rd\u2028e\n\n', '\r\n')).toBe('\uFEFFa\r\nb\r\nc\r\nd\u2028e\r\n\r\n');
    expect(withLineEnding('a\r\nb\nc\rd', '\n')).toBe('a\nb\nc\nd');
  });
});
