import { describe, expect, it } from 'vitest';
import { TerminalOutputFilter, TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_REPEAT_MAX, TERMINAL_SEQUENCE_MAX } from './TerminalOutputFilter';

function filtered(parts: string[]): string {
  const filter = new TerminalOutputFilter();
  return parts.map((part) => filter.write(part)).join('') + filter.end();
}

describe('terminal output limits', () => {
  it('bounds the count of each expensive operation', () => {
    for (const final of ['I', 'Z', 'L', 'M', 'S', 'T', 'b']) {
      const limit = final === 'b' ? TERMINAL_REPEAT_MAX : 'IZ'.includes(final) ? TERMINAL_MAX_COLS : TERMINAL_MAX_ROWS;
      expect(filtered([`x\x1b[2147483647${final}after`])).toBe(`x\x1b[${limit}${final}after`);
    }
  });

  it('preserves ordinary output and handles every split including a surrogate pair', () => {
    const source = '🙂\x1b[31mred\x1b[0m\r\n\x1b]0;title\x07\x1b[2147483647Sdone';
    const expected = source.replace('2147483647', String(TERMINAL_MAX_ROWS));
    for (let split = 0; split <= source.length; split++) expect(filtered([source.slice(0, split), source.slice(split)])).toBe(expected);
    expect(filtered(source.split(''))).toBe(expected);
  });

  it('honors controls within parameters, C1 introducers and cancellation', () => {
    expect(filtered(['\x9b2147\x073647S'])).toBe(`\x9b${TERMINAL_MAX_ROWS}\x07S`);
    expect(filtered(['\x1b[99999999\x18S'])).toBe('\x1b[99999999\x18S');
    expect(filtered(['\x1b[99999999\x1b[2S'])).toBe('\x1b[99999999\x1b[2S');
    expect(filtered(['\x1b[?99999999S\x1b[99999999 S'])).toBe('\x1b[?99999999S\x1b[99999999 S');
  });

  it('preserves ordinary repeats across a complete screen', () => {
    expect(filtered(['x\x1b[1000b'])).toBe('x\x1b[1000b');
  });

  it('passes string payloads unchanged and recognizes their termination', () => {
    for (const start of ['\x1b]', '\x1bP', '\x1b_', '\x1b^', '\x1bX']) {
      const source = `${start}99999999S\x1b\\\x1b[99999999S`;
      expect(filtered(source.split(''))).toBe(`${start}99999999S\x1b\\\x1b[${TERMINAL_MAX_ROWS}S`);
    }
  });

  it('flushes an incomplete sequence at the end and limits held text', () => {
    const filter = new TerminalOutputFilter();
    expect(filter.write('hello\x1b[12')).toBe('hello');
    expect(filter.end()).toBe('\x1b[12\x18');
    expect(filter.end()).toBe('');
    const long = '\x1b[' + '9'.repeat(TERMINAL_SEQUENCE_MAX * 10);
    const output = filter.write(long);
    expect(output, 'the held text ends with a cancel').toBe(`${long.slice(0, TERMINAL_SEQUENCE_MAX)}\x18`);
    expect(filtered([long, 'S'])).toContain('\x18');
    const escape = new TerminalOutputFilter();
    expect(escape.write('\x1b' + '\x07'.repeat(TERMINAL_SEQUENCE_MAX))).toContain('\x18');
  });
});

it('bounds sequences with ignored byte order marks at every split', () => {
  for (const source of ['\x1b[\uFEFF2147483647S', '\x1b\uFEFF[2147483647S', '\x9b2\uFEFF147483647S']) {
    for (let split = 0; split <= source.length; split++) expect(filtered([source.slice(0, split), source.slice(split)])).toBe(source.replaceAll('\uFEFF', '').replace('2147483647', String(TERMINAL_MAX_ROWS)));
  }
});

it('holds a trailing high surrogate until its next character', () => {
  const filter = new TerminalOutputFilter();
  expect(filter.write('\x1b[\ud800')).toBe('');
  expect(filter.write('\udc00')).toBe('\x1b[\ud800\udc00');
});

it('leaves the lines that programs draw as they are', () => {
  for (const text of ['\u2500\x1b[79b', '\u2500'.repeat(1000) + '\x1b[79b', '\u{1f600}\x1b[39b', 'x\u0301\x1b[1000b']) expect(filtered([text]), 'the output is unchanged').toBe(text);
});

describe('an oversized sequence', () => {
  const held = `\x1b[${'0'.repeat(TERMINAL_SEQUENCE_MAX - 2)}`;

  it('shows none of its parameters as text', () => {
    for (const [rest, shown] of [['31mOK', 'OK'], ['0;0\x7f 31mOK', 'OK'], ['0\u00e9OK', 'OK'], ['0\x18OK', '\x18OK'], ['0\x1b[2SOK', '\x1b[2SOK'], ['0\x9b2SOK', '\x9b2SOK'], ['0\x07mOK', '\x07OK']] as const) {
      const source = held + rest;
      for (const split of [1, 2, held.length - 1, held.length, held.length + 1, source.length - 1]) {
        expect(filtered([source.slice(0, split), source.slice(split)]), `${JSON.stringify(rest)} split at ${split}`).toBe(`${held}\x18${shown}`);
      }
    }
  });
});

it('fits tall windows while bounding excessive geometry', async () => {
  const { terminalSize } = await import('./TerminalOutputFilter');
  expect(terminalSize(200, 2400)).toEqual({ cols: 200, rows: 2400 });
  expect(terminalSize(1000000, 1000000)).toEqual({ cols: 512, rows: 4096 });
});
