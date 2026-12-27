import { describe, expect, it } from 'vitest';
import { summaryTextOf } from '../../../core/summary/summaryText';
import { hasHiddenCharacters, plainText, shorten } from './plainText';

describe('plainText', () => {
  it('shows a bidirectional override as a visible escape, so a path cannot reorder what follows', () => {
    expect(plainText('src/‮gnp.exe'), 'right-to-left override escaped').toBe('src/\\u{202E}gnp.exe');
    expect(plainText('a⁦b⁩'), 'isolates escaped').toBe('a\\u{2066}b\\u{2069}');
  });

  it('shows control characters, zero-width characters and a carriage return as escapes', () => {
    expect(plainText('a\u0000b\u001Bc​d\re'), 'control and zero-width characters').toBe('a\\u{0000}b\\u{001B}c\\u{200B}d\\u{000D}e');
  });

  it('shows tag characters, the soft hyphen, line and paragraph separators and variation selectors as escapes', () => {
    expect(plainText('a\u{E0041}b'), 'a Unicode tag character').toBe('a\\u{E0041}b');
    expect(plainText('a\u00ADb'), 'the soft hyphen').toBe('a\\u{00AD}b');
    expect(plainText('a\u2028b\u2029c', { multiline: true }), 'line and paragraph separators').toBe('a\\u{2028}b\\u{2029}c');
    expect(plainText('a\uFE01b'), 'a variation selector').toBe('a\\u{FE01}b');
  });

  it.each([
    ['a deprecated format character', 0x206a],
    ['an interlinear annotation anchor', 0xfff9],
    ['a musical format character', 0x1d173],
  ])('shows %s as an escape, as the summary does', (label, code) => {
    const text = `a${String.fromCodePoint(code)}b`;
    expect(plainText(text), label).toBe(`a\\u{${code.toString(16).toUpperCase()}}b`);
    expect(plainText(text), `${label} as in a summary`).toBe(summaryTextOf(text));
  });

  it.each([
    ['a reserved code point among the direction controls', 0x2065],
    ['a reserved code point in front of the tag characters', 0xe0002],
    ['a reserved code point behind the tag characters', 0xe0080],
    ['a Hangul filler', 0x3164],
  ])('shows %s as an escape', (label, code) => {
    expect(plainText(`a${String.fromCodePoint(code)}b`), label).toBe(`a\\u{${code.toString(16).toUpperCase()}}b`);
  });

  it('keeps line feeds and tabs only for multiline text', () => {
    expect(plainText('a\n\tb'), 'single line escapes them').toBe('a\\u{000A}\\u{0009}b');
    expect(plainText('a\n\tb', { multiline: true }), 'multiline keeps them').toBe('a\n\tb');
    expect(plainText('a\r\nb', { multiline: true }), 'a carriage return is still escaped').toBe('a\\u{000D}\nb');
  });

  it('leaves ordinary text, including accents and emoji, unchanged', () => {
    const text = 'Tõnis ärkas — 日本語 🙂 ❤\uFE0F \u{1F469}\u200D\u{1F4BB} می\u200Cخواهم';
    expect(plainText(text), 'readable text is not altered').toBe(text);
    expect(hasHiddenCharacters(text), 'nothing hidden').toBe(false);
    expect(hasHiddenCharacters('x‮y'), 'a hidden character is reported').toBe(true);
  });

  it('cuts at a number of characters and says so in the text', () => {
    expect(shorten('abcdef', 3), 'cut text').toEqual({ text: 'abc…', cut: true });
    expect(shorten('abc', 3), 'short text').toEqual({ text: 'abc', cut: false });
  });
});

it('preserves visible Arabic signs and the Mongolian selectors behind their letters', () => {
  const text = '\u0600\u0601\u0602\u0603\u0604\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}\u1820\u180B\u1820\u180C\u1820\u180D\u1820\u180F';
  expect(plainText(text), 'visible signs retain their rendering').toBe(text);
});