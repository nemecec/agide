import { describe, expect, it } from 'vitest';
import { parseJsonc, stripJsonComments } from './jsonc';

describe('parseJsonc', () => {
  it('reads comments, trailing commas and a byte order mark', () => {
    const text = '﻿{\n  // line comment\n  "a": 1, /* block */\n  "b": [1, 2,],\n}\n';
    expect(parseJsonc(text), 'parsed value').toEqual({ a: 1, b: [1, 2] });
  });

  it('keeps comment markers and commas inside strings', () => {
    expect(parseJsonc('{"url": "http://example.test/*x*/", "list": "a,]"}'), 'strings are untouched').toEqual({ url: 'http://example.test/*x*/', list: 'a,]' });
  });

  it('keeps an escaped quote inside a string', () => {
    expect(stripJsonComments('{"q": "say \\"hi\\" // not a comment"}'), 'escaped quote does not end the string').toBe('{"q": "say \\"hi\\" // not a comment"}');
  });

  it('ends a line comment at each line ending, also at a carriage return alone', () => {
    for (const end of ['\n', '\r\n', '\r']) expect(parseJsonc(`{${end}// comment${end}"a": 1${end}}`), JSON.stringify(end)).toEqual({ a: 1 });
  });

  it('keeps the two sides of a block comment apart', () => {
    expect(() => parseJsonc('{"a": 1/* x */2}'), 'two numbers, not 12').toThrow();
  });

  it('reads a complete document with an unfinished comment after it', () => {
    expect(parseJsonc('{"a": 1} /* the end'), 'parsed value').toEqual({ a: 1 });
  });

  it('throws on text that is not JSON', () => {
    expect(() => parseJsonc('{not json'), 'invalid input').toThrow();
  });
});
