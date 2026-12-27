import { expect, it } from 'vitest';
import { entersOf, isUserInput, promptInput } from './terminalInput';
it.each(['', '\x1b[I', '\x1b[O', '\x1b[<0;10;20M', '\x1b[M !!', '\x1b[12;40R', '\x1b[?1;2c', '\x1b[>0;100;0c', '\x1b[0n', '\x1b[I\x1b[O', '\x1b[?2026;2$y', '\x1b[4;2$y', '\x1b[8;24;80t', '\x1b]11;rgb:1c1c/1c1c/1c1c\x1b\\', '\x1b]4;255;rgb:FFFF/0000/00ff\x07', '\x1bP1$r0m\x1b\\', '\x1bP0$r\x1b\\', '\x1b]10;rgb:0/0/0\x1b\\\x1b[?1;2c\x1bP1$r2 q\x1b\\'])('ignores terminal reports %j', (input) => expect(isUserInput(input), 'terminal reports and user input are distinguished').toBe(false));
it.each(['a', '\x1b', '\r', '\x7f', '\x1b[A', '\x1b[Ia', '\x1b[200~text\x1b[201~', '\x1b]', '\x1bP', '\x1b]11;text\x1b\\', '\x1b]11;rgb:1c/1c/1c', '\x1b]11;rgb:1c/1c/1c\x1b\\a', 'a\x1bP1$r0m\x1b\\', '\x1b[1;2$z'])('recognises user input %j', (input) => expect(isUserInput(input), 'terminal reports and user input are distinguished').toBe(true));

it.each(['', '\x1b[I', '\x1b[O', '\x1b[<0;10;20M', '\x1b[M !!', '\x1b[12;40R', '\x1b[?1;2c', '\x1b[>0;100;0c', '\x1b[0n', '\x1b[I\x1b[O', '\x1b[?2026;2$y', '\x1b[4;2$y', '\x1b[8;24;80t', '\x1b]11;rgb:1c1c/1c1c/1c1c\x1b\\', '\x1b]4;255;rgb:FFFF/0000/00ff\x07', '\x1bP1$r0m\x1b\\', '\x1bP0$r\x1b\\', '\x1b]10;rgb:0/0/0\x1b\\\x1b[?1;2c\x1bP1$r2 q\x1b\\'])('keeps only clicks from reports %j', (input) => {
  const click = input.startsWith('\x1b[<0;') || input.startsWith('\x1b[M');
  expect(promptInput(input), 'only clicks affect the prompt').toBe(click ? input : '');
});

it.each(['\x1b[<31;1;1M', '\x1b[M?!!', '\x1bP', '\x1b[Ia', '\x1b[A', '\x1b[200~a\r\x1b[201~'])('retains prompt input %j', (input) => {
  expect(promptInput(input), 'input can change the prompt').not.toBe('');
});
it.each([32, 35, 64, 65])('ignores mouse movement and wheel code %s', (code) => {
  expect(promptInput(`\x1b[<${code};1;1M`), 'SGR report').toBe('');
  expect(promptInput(`\x1b[M${String.fromCharCode(code + 32)}!!`), 'legacy report').toBe('');
});
it.each([
  ['', 'a\r', 1, true], ['', '\r\r', 2, true], ['', 'a\rb', 1, false],
  ['', '\\\r', 0, false], ['', '\x1b\r', 0, false], ['\\', '\r', 0, false], ['\x1b', '\r', 0, false],
  ['', '\x1b[200~a\rb\r\x1b[201~', 0, false], ['', '\x1b[200~a\r\x1b[201~\r', 1, true], ['\r', 'a', 0, false],
] as const)('counts submitting Enters %j %j', (before, input, count, atEnd) => {
  expect(entersOf(before, input), 'count and final Enter').toMatchObject({ count, atEnd });
});
