import { expect, it } from 'vitest';
import { matchesText } from './matchesText';

it('matches a literal substring after trimming and folding the query', () => {
  expect(matchesText('Two Words', '  wO Wo  ')).toBe(true);
  for (const needle of [undefined, '', '   ']) expect(matchesText('abc', needle)).toBe(true);
  for (const needle of ['.', '*']) {
    expect(matchesText('abc', needle)).toBe(false);
    expect(matchesText('a.*b', needle)).toBe(true);
  }
});
