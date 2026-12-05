import { describe, expect, it } from 'vitest';
import { cleanText, plainText } from './cleanText';

describe('plain text of an extension', () => {
  it('drops control and format characters, trims and cuts at a character', () => {
    expect(cleanText('  Vault\u0000‮  ', 80), 'control and bidirectional characters go').toBe('Vault');
    expect(cleanText('a'.repeat(100), 80), 'long text is cut').toHaveLength(80);
    expect(cleanText('\u{1F600}'.repeat(5), 3), 'a character outside the basic plane is not split').toBe('\u{1F600}'.repeat(3));
    expect(cleanText(undefined, 80), 'a missing text is empty').toBe('');
  });

  it('drops line and paragraph separators inside the text, which trimming reaches only at the ends', () => {
    expect(cleanText('a b c', 80), 'separators in the middle').toBe('abc');
  });

  it('trims before it cuts, so leading space does not use up the limit', () => {
    expect(cleanText('  abc', 3), 'the limit counts the letters').toBe('abc');
  });
});

describe('plain text for display', () => {
  it('drops control and format characters and trims, and cuts nothing', () => {
    expect(plainText('  Vault\u0000‮  '), 'control and bidirectional characters go').toBe('Vault');
    expect(plainText('a'.repeat(500)), 'long text stays whole').toHaveLength(500);
    expect(plainText('https://a.test/\u200B*'), 'a zero width space in a pattern').toBe('https://a.test/*');
    expect(plainText('\u{1F600}'.repeat(5)), 'characters outside the basic plane stay').toBe('\u{1F600}'.repeat(5));
  });
});
