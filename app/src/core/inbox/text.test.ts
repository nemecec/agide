import { describe, expect, it } from 'vitest';
import { cleanLine, cleanText, cutAtCharacter, escapeUnseen, tailAtCharacter } from './text';

describe('untrusted item text', () => {
  it('removes escape sequences, control characters and every Unicode format character', () => {
    const hidden = 'a‎b‏c؜d​e‍f﻿g‮h⁦i';
    expect(cleanText(`\u001b[31m${hidden}\u0007`), 'marks, zero-width characters and overrides are gone').toBe('abcdefghi');
  });

  it('turns line and paragraph separators into line feeds and keeps tabs', () => {
    expect(cleanText('a b c\td'), 'separators become line feeds').toBe('a\nb\nc\td');
    expect(cleanLine('a b c'), 'a line has single spaces').toBe('a b c');
  });
});

describe('characters that a reader does not see', () => {
  it.each([
    ['a Hangul filler', 0x3164], ['a half-width Hangul filler', 0xffa0], ['a Hangul initial filler', 0x115f], ['the grapheme joiner', 0x034f], ['a Khmer inherent vowel', 0x17b4],
    ['a variation selector', 0xfe0f], ['a supplementary variation selector', 0xe0101], ['a Mongolian variation selector', 0x180b], ['a fourth Mongolian selector', 0x180f],
    ['a tag character', 0xe0041], ['a reserved code point', 0xfff0], ['a blank braille cell', 0x2800], ['a null notehead', 0x1d159], ['a zero-width joiner', 0x200d], ['a lone surrogate', 0xd800],
  ])('removes %s from cleaned text and shows it as an escape in other text', (label, code) => {
    const char = String.fromCodePoint(code);
    expect(cleanText(`a${char}${char}b`), `${label} removed`).toBe('ab');
    expect(escapeUnseen(`a${char}b`), `${label} escaped`).toBe(`a\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}b`);
  });

  it('removes two of them that follow each other, whichever they are', () => {
    const codes = [0x061c, 0x180b, 0x180e, 0x180f, 0x200b, 0x200c, 0x200d, 0x202e, 0x3164, 0xfe0f, 0x2800, 0xe0041];
    for (const first of codes) for (const second of codes) {
      expect(cleanText(`in${String.fromCodePoint(first, second)}voice`), `U+${first.toString(16)} and U+${second.toString(16)}`).toBe('invoice');
    }
  });

  it('removes both halves of a character that stand around another hidden character', () => {
    expect(cleanText('a\uDB40\u200B\uDD01b'), 'no variation selector comes together').toBe('ab');
  });

  it.each([
    ['emoji with a variation selector', '❤\uFE0F ☎\uFE0E 1\uFE0F\u20E3'],
    ['joined emoji, with a selector and with a skin tone', '\u{1F469}\u200D\u{1F4BB} \u{1F3F3}\uFE0F\u200D\u{1F308} \u{1F469}\u{1F3FD}\u200D\u{1F680}'],
    ['the non-joiner of Persian, also behind a vowel mark and a number', 'می\u200Cخواهم مَ\u200Cن ۲۰\u200Cساله'],
    ['the joiners of Hindi, Bengali, Malayalam and Sinhala', 'क्\u200Dष क्\u200Cष ৰ\u200D্য ന്\u200D ක්\u200Dෂ'],
    ['a Mongolian letter with its variant', '\u1820\u180B\u1824\u180F'],
    ['Arabic signs', '\u0600\u0661 \u06DD\u0662'],
    ['braille with its blank cell', '\u2813\u2811\u2800\u283A\u2815'],
  ])('keeps %s', (label, text) => {
    expect(cleanText(text), `${label} in cleaned text`).toBe(text);
    expect(escapeUnseen(text), `${label} in other text`).toBe(text);
  });

  it.each([
    ['a second selector behind an emoji', '❤\uFE0F\uFE0F', '❤\uFE0F'],
    ['a selector behind a digit that is no key', '1\uFE0F2', '12'],
    ['a joiner between an emoji and a letter', '\u{1F469}\u200Da', '\u{1F469}a'],
    ['a second joiner behind a letter of Persian', 'ی\u200C\u200Cخ', 'ی\u200Cخ'],
    ['a joiner behind a space or a stop that a joining script shares with others', 'two\u202F\u200Dwords\u3002\u200C', 'two\u202Fwords\u3002'],
    ['a second selector behind a Mongolian letter', '\u1820\u180B\u180B', '\u1820\u180B'],
    ['blank cells behind the one beside a braille letter', '\u2813\u2800\u2800\u2800a', '\u2813\u2800a'],
  ])('removes %s', (label, text, left) => {
    expect(cleanText(text), label).toBe(left);
  });
});

describe('text cut at a number of UTF-16 units', () => {
  it('keeps the start of the text and leaves out a character that the cut would split', () => {
    expect(cutAtCharacter('abcdef', 4), 'a plain cut').toBe('abcd');
    expect(cutAtCharacter('abc', 4), 'short text stays whole').toBe('abc');
    expect(cutAtCharacter('ab🚀c', 3), 'the cut would end inside the pair, so it ends before it').toBe('ab');
    expect(cutAtCharacter('ab🚀c', 4), 'the cut after a whole pair keeps it').toBe('ab🚀');
    expect(cutAtCharacter('🚀🚀', 2), 'the cut between two pairs keeps the first').toBe('🚀');
    expect(cutAtCharacter('🚀', 0), 'no room').toBe('');
  });

  it('keeps the end of the text and leaves out a character that the cut would split', () => {
    expect(tailAtCharacter('abcdef', 4), 'a plain cut').toBe('cdef');
    expect(tailAtCharacter('abc', 4), 'short text stays whole').toBe('abc');
    expect(tailAtCharacter('a🚀bc', 3), 'the text would start inside the pair, so it starts after it').toBe('bc');
    expect(tailAtCharacter('a🚀bc', 4), 'the text starts with the whole pair').toBe('🚀bc');
    expect(tailAtCharacter('🚀🚀', 2), 'the cut between two pairs keeps the last').toBe('🚀');
    expect(tailAtCharacter('🚀', 0), 'no room').toBe('');
  });
});
