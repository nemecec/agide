import { expect, it } from 'vitest';
import { isUserInput } from './terminalInput';
it.each(['', '\x1b[I', '\x1b[O', '\x1b[<0;10;20M', '\x1b[M !!', '\x1b[12;40R', '\x1b[?1;2c', '\x1b[>0;100;0c', '\x1b[0n', '\x1b[I\x1b[O'])('ignores terminal reports %j', (input) => expect(isUserInput(input)).toBe(false));
it.each(['a', '\x1b', '\r', '\x7f', '\x1b[A', '\x1b[Ia', '\x1b[200~text\x1b[201~'])('recognises user input %j', (input) => expect(isUserInput(input)).toBe(true));
