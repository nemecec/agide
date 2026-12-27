import { Terminal } from '@xterm/xterm';
import { expect, it, vi } from 'vitest';
import { TerminalOutputFilter, TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS, TERMINAL_REPEAT_MAX } from '../../core/session/TerminalOutputFilter';
import { boundRepeats } from './boundRepeats';

function parse(terminal: Terminal, text: string): void {
  (terminal as unknown as { _core: { _inputHandler: { parse(text: string): void } } })._core._inputHandler.parse(text);
}

it('bounds what the installed parser dispatches with controls and split input', () => {
  const terminal = new Terminal({ allowProposedApi: true });
  const calls: [string, number][] = [];
  try {
    for (const final of 'IZLMSTb') terminal.parser.registerCsiHandler({ final }, (params) => { calls.push([final, params[0] as number]); return true; });
    const filter = new TerminalOutputFilter();
    for (const final of 'IZLMSTb') {
      const source = `🙂x\x1b]title\x07\x1b[21\x0747483647${final}\x9b2147483647${final}`;
      for (const char of source.split('')) parse(terminal, filter.write(char));
    }
    parse(terminal, filter.end());
    expect(calls).toEqual([...'IZLMSTb'].flatMap((final) => {
      const limit = final === 'b' ? TERMINAL_REPEAT_MAX : 'IZ'.includes(final) ? TERMINAL_MAX_COLS : TERMINAL_MAX_ROWS;
      return [[final, limit], [final, limit]];
    }));
  } finally { terminal.dispose(); }
});

it('keeps the displayed result of saturated scrolling, editing and tab movement', () => {
  for (const final of 'IZLMST') {
    const raw = new Terminal({ cols: 80, rows: 24 });
    const bounded = new Terminal({ cols: 80, rows: 24 });
    try {
      const text = 'first\r\nsecond\r\nthird\x1b[1;1H' + `\x1b[1000${final}after`;
      const filter = new TerminalOutputFilter();
      parse(raw, text);
      parse(bounded, filter.write(text) + filter.end());
      const view = (terminal: Terminal) => Array.from({ length: 24 }, (_, i) => terminal.buffer.active.getLine(i)?.translateToString());
      expect(view(bounded)).toEqual(view(raw));
      expect(bounded.buffer.active.cursorX).toBe(raw.buffer.active.cursorX);
      expect(bounded.buffer.active.cursorY).toBe(raw.buffer.active.cursorY);
    } finally { raw.dispose(); bounded.dispose(); }
  }
});


it('bounds dispatch after decoder transformations at every chunk border', () => {
  for (const source of ['x\x1b[\uFEFF2147483647S', 'x\x1b\uFEFF[2147483647S', 'x\x9b2\uFEFF147483647b', 'x\x1b[\ud800\uFEFF2147483647S', 'x\x1b[\ud800\udc002147483647S', 'x\x1b[\ud800[2147483647S']) {
    for (let split = 0; split <= source.length; split++) {
      const terminal = new Terminal({ allowProposedApi: true });
      const calls: number[] = [];
      try {
        for (const final of 'Sb') terminal.parser.registerCsiHandler({ final }, (params) => { calls.push(params[0] as number); return true; });
        const filter = new TerminalOutputFilter();
        parse(terminal, filter.write(source.slice(0, split)));
        parse(terminal, filter.write(source.slice(split)));
        parse(terminal, filter.end());
        expect(calls.every((count) => count <= TERMINAL_REPEAT_MAX)).toBe(true);
        if (!source.includes('\ud800')) expect(calls).toHaveLength(1);
      } finally { terminal.dispose(); }
    }
  }
});

/** The number of characters that each call of the parser prints, for the text after `before`. */
function printed(before: string, after: string): number[] {
  const terminal = new Terminal({ cols: 80, rows: 24 });
  const filter = new TerminalOutputFilter();
  try {
    boundRepeats(terminal);
    parse(terminal, filter.write(before));
    const { _inputHandler } = (terminal as unknown as { _core: { _inputHandler: { print(data: Uint32Array, start: number, end: number): void } } })._core;
    const print = vi.spyOn(_inputHandler, 'print');
    parse(terminal, filter.write(after));
    return print.mock.calls.map(([, start, end]) => end - start);
  } finally { terminal.dispose(); }
}
const MARKS = '\u0301'.repeat(20);

it.each([
  ['a letter', `x${MARKS}`],
  ['a wide character', `\u5b57${MARKS}`],
  ['the last cell of a line', `${'a'.repeat(79)}x${MARKS}`],
  ['a cell before a delete character', `x${MARKS}\x7f`],
  ['a cell before a malformed sequence', `x${MARKS}\x1b[1?m`],
  ['a cell before a malformed sequence with other characters', `x${MARKS}\x1b[1?\u00e91m`],
  ['a cell before a byte order mark', `x${MARKS}\ufeff`],
])('drops a repeat of %s with many combining characters', (_name, cell) => {
  expect(printed(cell, '\x1b[65536b'), 'the prints of the repeat').toEqual([]);
  expect(printed(cell, '\x1b[2b'), 'the prints of a small repeat').toEqual([42]);
});

it.each([['a letter', 'x'], ['a combined letter', 'x\u0301'], ['a wide character', '\u5b57'], ['an emoji', '\u{1f600}'], ['many drawn lines', '\u2500'.repeat(1000)]])('shows a repeat of %s as the program wrote it', (_name, text) => {
  const views = [true, false].map((bounded) => {
    const terminal = new Terminal({ cols: 80, rows: 24 });
    try {
      if (bounded) boundRepeats(terminal);
      const source = `${text}\x1b[79b|\x1b[b\x1b[0b.`;
      parse(terminal, bounded ? new TerminalOutputFilter().write(source) : source);
      return Array.from({ length: 24 }, (_, row) => terminal.buffer.active.getLine(row)?.translateToString());
    } finally { terminal.dispose(); }
  });
  expect(views[0], 'the lines on the screen').toEqual(views[1]);
});

it('preserves decoder dispatch for surrogates and byte order marks', () => {
  for (const source of ['\x1b[\ud800\uFEFF2S', '\x1b[\ud800\ud800\uFEFF2S', '\x1b[\ud800\udc002S', '\x1b[\udc00\uFEFF2S', '\x1b[\ud800\x1b[2S', '\x1b[\uFEFF2S']) {
    for (let split = 0; split <= source.length; split++) {
      const calls: number[][] = [[], []];
      for (const filtered of [false, true]) {
        const terminal = new Terminal({ allowProposedApi: true });
        const filter = new TerminalOutputFilter();
        try {
          terminal.parser.registerCsiHandler({ final: 'S' }, (params) => { calls[Number(filtered)]!.push(params[0] as number); return true; });
          for (const part of [source.slice(0, split), source.slice(split)]) parse(terminal, filtered ? filter.write(part) : part);
          if (filtered) parse(terminal, filter.end());
        } finally { terminal.dispose(); }
      }
      expect(calls[1]).toEqual(calls[0]);
    }
  }
});
