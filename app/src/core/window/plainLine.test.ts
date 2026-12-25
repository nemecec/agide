import { describe, expect, it } from 'vitest';
import { capLine, plainLine } from './plainLine';

const ROCKET = '\u{1F680}';

describe('plainLine', () => {
  it('turns tabs, line breaks and runs of spaces into one space and trims both ends', () => {
    expect(plainLine('one\ttwo\nthree\r\nfour\u000bfive\u000csix\u0085seven'), 'tab, LF, CRLF, VT, FF and NEL').toBe('one two three four five six seven');
    expect(plainLine('  one \u00A0\u3000 two  '), 'runs of spaces, no-break and ideographic spaces among them').toBe('one two');
  });

  it.each([
    ['a bidirectional mark', '\u202E'],
    ['a zero-width character', '\u200B'],
    ['a lone surrogate', '\uD800'],
    ['a blank braille cell', '\u2800'],
    ['a control character', '\u0007'],
  ])('removes %s', (label, character) => {
    expect(plainLine(`ab${character}cd`), `${label} inside a word`).toBe('abcd');
  });

  it('keeps a surrogate pair, letters with accents and characters that look like the separator of the window title', () => {
    expect(plainLine(`Ülesanne ${ROCKET} a · b`), 'text that is plain already').toBe(`Ülesanne ${ROCKET} a · b`);
  });

  it('gives an empty text for one of invisible characters only', () => {
    expect(plainLine(' \u200B\u0007 '), 'nothing is left').toBe('');
  });
});

describe('capLine', () => {
  it('keeps a text of the limit whole and cuts a longer one to the limit with an ellipsis', () => {
    expect(capLine('abcde', 5), 'exactly the limit').toBe('abcde');
    expect(capLine('abcdef', 5), 'one character above the limit').toBe('abcd…');
    expect(Array.from(capLine('abcdef', 5)), 'the ellipsis counts towards the limit').toHaveLength(5);
  });

  it('leaves no space in front of the ellipsis', () => {
    expect(capLine('abc def', 5), 'a cut right after a space').toBe('abc…');
  });

  it('counts a character outside the basic plane as one and never cuts inside it', () => {
    expect(capLine(ROCKET.repeat(3), 3), 'the limit in whole characters').toBe(ROCKET.repeat(3));
    expect(capLine(ROCKET.repeat(4), 3), 'the character at the cut goes whole').toBe(`${ROCKET.repeat(2)}…`);
  });
});
