import { HIDDEN } from '../summary/summaryText';
import { describe, expect, it } from 'vitest';
import { askTextRefusal } from '../assistant/schemas';
import { assistantPart, ONE_LINE_ONLY, pastesLines } from './askPrefix';

describe('assistant prefix', () => {
  it.each(['', ' ', '\t', '\x01', '\u200b', '\u3164', '\ufe0f', '\u{e0041}', ' \u3164 \ufe0f '])('recognises the visible prefix after %j', prefix => {
    expect(assistantPart(`${prefix}> x`), 'the part stays as typed').toBe(' x');
    expect(assistantPart(`${prefix}>x`), 'no space is needed').toBe('x');
  });
  it.each(['x > y', '-> x', ''])('leaves other text %j to other rules', text => {
    expect(assistantPart(text), 'not assistant text').toBeUndefined();
  });
  it.each([
    ['> first', '\nsecond', '', true], ['> first', 'second\n', 'third', true],
    ['> first', 'second\n', '', false], ['', '\n> first', '', false],
    ['', '> a\nb', '', true], ['> ', 'a\nb', '', true], ['> ', 'a\n', '', false],
    ['> ', 'a\u2028b', '', true], ['', 'a\nb', '', false], ['', '> a\nb', ' tail', true],
  ] as const)('checks paste %j %j %j', (before, pasted, after, refused) => {
    expect(pastesLines(before, pasted, after), 'internal assistant line breaks are refused').toBe(refused);
  });
  it('uses the core refusal text', () => {
    expect(ONE_LINE_ONLY, 'same sentence as the command').toBe(askTextRefusal('a\nb'));
  });
});


it.each(['\t', '\n', '\r\n', '\ufeff', '\u2028'])('bounds the time for long leading %j', prefix => {
  const start = performance.now();
  // Increase one unit at a time so an ambiguous expression fails before a long input can block the runner.
  for (const length of [...Array.from({ length: 32 }, (_, n) => n + 1), 4000]) {
    for (const tail of ['hello', '> hello']) {
      expect(assistantPart(prefix.repeat(length) + tail), 'long and short prefixes agree').toBe(assistantPart(prefix + tail));
    }
    expect(performance.now() - start, 'prefix checks finish within a second').toBeLessThan(1000);
  }
});


it('each hidden match consumes exactly one Unicode character', () => {
  const all = Array.from({ length: 0x110000 }, (_, n) => String.fromCodePoint(n)).join('');
  const matches = [...all.matchAll(new RegExp(HIDDEN.source, 'gu'))];
  expect(matches.length, 'the probe exercises hidden characters').toBeGreaterThan(0);
  expect(matches.every(match => [...match[0]].length === 1), 'no hidden match is empty or consumes adjacent characters').toBe(true);
});
