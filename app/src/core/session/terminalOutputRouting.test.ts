import { beforeEach, expect, it, vi } from 'vitest';
import { FakePty, launchRig, SESSION_ID } from './launchTestKit';
import { TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS } from './TerminalOutputFilter';

class OutputPty extends FakePty {
  receive = (_data: string): void => {};
  override onData(listener?: (data: string) => void): void { if (listener) this.receive = listener; }
}
const terminals: OutputPty[] = [];
vi.mock('node-pty', () => ({ spawn: () => { const terminal = new OutputPty(); terminals.push(terminal); return terminal; } }));
vi.mock('../isolation/safeSignal', () => ({ signalProcess: () => { throw new Error('unexpected signal'); } }));
beforeEach(() => { terminals.splice(0); });

it('filters live output and the shared replay before either consumer receives it and flushes on exit', async () => {
  const rig = launchRig(terminals);
  try {
    await rig.service.resume(SESSION_ID);
    const terminal = terminals[0]!;
    terminal.receive('before\x1b[2147');
    expect(rig.service.readOutput(SESSION_ID)).toBe('before');
    terminal.receive('483647Safter\x1b[12');
    const expected = `before\x1b[${TERMINAL_MAX_ROWS}Safter`;
    expect(rig.service.readOutput(SESSION_ID)).toBe(expected);
    terminal.exit();
    const output = rig.events.filter((event) => event.type === 'session.output').map((event) => event.data).join('');
    expect(output).toBe(expected + '\x1b[12\x18');
    expect(rig.service.readOutput(SESSION_ID)).toBe(output);
    await rig.service.resume(SESSION_ID);
    terminals[1]!.receive('S');
    expect(rig.service.readOutput(SESSION_ID)).toBe(output + 'S');
    terminals[1]!.exit();
  } finally { await rig.service.shutdown(); }
});

it('bounds the dimensions passed to the process', async () => {
  const rig = launchRig(terminals);

  try {
    await rig.service.resume(SESSION_ID);
    const resize = vi.spyOn(terminals[0]!, 'resize');
    rig.service.resize(SESSION_ID, 10000, 10000);
    expect(resize).toHaveBeenCalledWith(TERMINAL_MAX_COLS, TERMINAL_MAX_ROWS);
    terminals[0]!.exit();
  } finally { await rig.service.shutdown(); }
});
