import { describe, expect, it } from 'vitest';
import { summaryTextOf } from './summaryText';
import { SUMMARY_MAX_CHARS } from './types';

const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const LRI = String.fromCodePoint(0x2066);
const PDI = String.fromCodePoint(0x2069);

describe('summaryTextOf', () => {
  it('keeps plain text as it is', () => {
    expect(summaryTextOf('Fixing the retry loop in the uploader.'), 'a plain sentence is unchanged').toBe('Fixing the retry loop in the uploader.');
  });

  it('turns line breaks and tabs into spaces, so the text is one line', () => {
    expect(summaryTextOf('First line.\n\nSecond\tline.\r\nThird.'), 'whitespace runs collapse to single spaces').toBe('First line. Second line. Third.');
  });

  it('removes escape sequences and shows the other control characters as visible escapes', () => {
    expect(summaryTextOf('\u001b[31mred\u001b[0m and \u001b]0;title\u0007done'), 'ANSI sequences are removed').toBe('red and done');
    expect(summaryTextOf('bell\u0007here'), 'a bell shows as an escape').toBe('bell\\u{0007}here');
  });

  it('shows bidirectional and zero-width characters as visible escapes', () => {
    const text = summaryTextOf(`open file${RLO}txt.exe and${ZWSP}go${LRI}x${PDI}`);
    expect(text, 'an override, a zero-width space and an isolate show as escapes').toBe('open file\\u{202E}txt.exe and\\u{200B}go\\u{2066}x\\u{2069}');
    expect([RLO, ZWSP, LRI, PDI].some((char) => text.includes(char)), 'no such character is left in the text').toBe(false);
  });

  it('shows a variation selector, a tag character and a line separator as escapes or spaces', () => {
    expect(summaryTextOf(`a${String.fromCodePoint(0xfe0f)}b`), 'a variation selector').toBe('a\\u{FE0F}b');
    expect(summaryTextOf(`a${String.fromCodePoint(0xe0041)}b`), 'a tag character').toBe('a\\u{E0041}b');
    expect(summaryTextOf(`a${String.fromCodePoint(0x2028)}b`), 'a line separator counts as white space').toBe('a b');
  });

  it('cuts to the limit in characters and never inside an escape', () => {
    const long = 'a'.repeat(SUMMARY_MAX_CHARS + 50);
    expect([...summaryTextOf(long)].length, 'plain text is cut to the limit').toBe(SUMMARY_MAX_CHARS);
    const cut = summaryTextOf(RLO.repeat(200));
    expect([...cut].length, 'escapes count as the characters they show').toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(cut.endsWith('}'), 'the cut text ends with a whole escape').toBe(true);
    expect(cut.length % '\\u{202E}'.length, 'only whole escapes are kept').toBe(0);
  });

  it('counts a character outside the basic plane as one', () => {
    expect([...summaryTextOf(String.fromCodePoint(0x1f600).repeat(SUMMARY_MAX_CHARS + 5))].length, 'emoji count once each').toBe(SUMMARY_MAX_CHARS);
  });

  it('returns an empty text for an empty or blank answer', () => {
    expect(summaryTextOf('  \n\t '), 'blank text').toBe('');
  });

  it('leaves Markdown and links as the characters they are', () => {
    expect(summaryTextOf('See **this** [link](https://example.com)'), 'no rendering, only text').toBe('See **this** [link](https://example.com)');
  });
});
