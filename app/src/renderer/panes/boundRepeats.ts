import type { Terminal } from '@xterm/xterm';
import { TERMINAL_REPEAT_MAX } from '../../core/session/TerminalOutputFilter';

/**
 * Drops a repeat (CSI b) that would write more characters than the limit. xterm repeats the whole text of the last cell, which can hold
 * any number of combining characters, and only the terminal knows that text. The cursor stands up to two cells after it.
 */
export function boundRepeats(terminal: Terminal): void {
  terminal.parser.registerCsiHandler({ final: 'b' }, ([count]) => {
    const { active } = terminal.buffer;
    const line = active.getLine(active.baseY + active.cursorY);
    const longest = Math.max(...[0, 1, 2].map((back) => line?.getCell(active.cursorX - back)?.getChars().length ?? 0));
    return longest * Math.max(typeof count === 'number' ? count : 1, 1) > TERMINAL_REPEAT_MAX;
  });
}
