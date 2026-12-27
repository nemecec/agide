import { describe, expect, it } from 'vitest';
import { cleanLine, cleanText, cutAtCharacter, tailAtCharacter } from './text';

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
