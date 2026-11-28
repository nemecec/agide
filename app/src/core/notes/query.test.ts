import { describe, expect, it } from 'vitest';
import { ftsQuery } from './query';

describe('ftsQuery', () => {
  it('quotes each word and joins them with AND', () => {
    expect(ftsQuery('release plan'), 'two words').toBe('"release" AND "plan"');
    expect(ftsQuery('  spaced \t out\n'), 'any white space separates').toBe('"spaced" AND "out"');
  });

  it('gives no query for empty text', () => {
    expect(ftsQuery(''), 'empty').toBe('');
    expect(ftsQuery(' \n\t '), 'white space only').toBe('');
  });

  it('doubles inner quotes, so an unbalanced quote is no syntax error', () => {
    expect(ftsQuery('say "hi'), 'an open quote').toBe('"say" AND """hi"');
    expect(ftsQuery('a"b'), 'a quote inside a word').toBe('"a""b"');
  });

  it('keeps the operators of the query language as plain words', () => {
    expect(ftsQuery('cats OR dogs NOT fish NEAR(a b)'), 'operators are words').toBe('"cats" AND "OR" AND "dogs" AND "NOT" AND "fish" AND "NEAR(a" AND "b)"');
    expect(ftsQuery('title:secret -x'), 'column filters and minus are words').toBe('"title:secret" AND "-x"');
  });

  it('keeps a trailing star of a word with two letters or more as a prefix query', () => {
    expect(ftsQuery('rele*'), 'a prefix').toBe('"rele"*');
    expect(ftsQuery('ab*'), 'two letters').toBe('"ab"*');
    expect(ftsQuery('a*'), 'one letter stays inside the quotes').toBe('"a*"');
    expect(ftsQuery('*'), 'a lone star').toBe('"*"');
    expect(ftsQuery('1*'), 'a digit is no letter').toBe('"1*"');
    expect(ftsQuery('päev*'), 'Unicode letters count').toBe('"päev"*');
  });

  it('passes Unicode text through', () => {
    expect(ftsQuery('Jääkarud 日本語'), 'words in other scripts').toBe('"Jääkarud" AND "日本語"');
  });
});
