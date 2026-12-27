import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK_FILE_SUFFIX } from './hooks';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { FakePty, launchRig, SESSION_ID } from './launchTestKit';

const terminals: FakePty[] = [];
vi.mock('node-pty', () => ({ spawn: () => { const terminal = new FakePty(); terminals.push(terminal); return terminal; } }));
beforeEach(() => { terminals.splice(0); vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); }); });
async function idle() {
  const rig = launchRig(terminals);
  await rig.service.resume(SESSION_ID);
  rig.hook('Stop');
  return { ...rig, input: () => rig.service.inputSincePrompt(SESSION_ID), write: (text: string) => rig.service.write(SESSION_ID, text), prompt: (prompt = 'text') => rig.hook('UserPromptSubmit', { prompt }) };
}

it.each(['a', '\x1b[<0;1;1M', '\x1b[M !!', '\x1b[A', '\x1b', '\x1b[200~a\r\x1b[201~'])('marks user input %j', async (text) => {
  const m = await idle();
  expect(m.input(), 'fresh process has no input').toBe(false);
  m.write(text);
  expect(m.input(), 'user input holds the prompt').toBe(true);
});
it.each(['', '\x1b[I', '\x1b[O', '\x1b[<32;1;1M', '\x1b[<35;1;1M', '\x1b[<64;1;1M', '\x1b[<65;1;1M', '\x1b[12;40R', '\x1b[?1;2c', '\x1b[>0;100;0c', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[4;2$y', '\x1b[8;24;80t', '\x1b]11;rgb:1c/1c/1c\x1b\\', '\x1b]4;255;rgb:FFFF/0000/00ff\x07', '\x1bP1$r0m\x1b\\', '\x1bP0$r\x1b\\'])('reports leave input unchanged %j', async (report) => {
  const m = await idle();
  m.write(report);
  m.service.write(SESSION_ID, 'app', 'app');
  expect(m.input(), 'reports and app writes set no mark').toBe(false);
  m.write('text\r');
  m.write(report);
  m.prompt();
  expect(m.input(), 'reports preserve the final Enter').toBe(false);
});
it.each([['text\r'], ['text', '\r'], ['text\r', '\x1b[I']])('one final Enter frees the prompt %j', async (...writes) => {
  const m = await idle();
  writes.forEach(m.write);
  m.prompt();
  expect(m.input(), 'one submitted prompt frees input').toBe(false);
});
it.each(['text\ry', 'text\\\r', 'text\x1b\r', '\x1b[200~text\r\x1b[201~'])('keeps unsent input %j', async (text) => {
  const m = await idle(); m.write(text); m.prompt();
  expect(m.input(), 'input is not a single submitted prompt').toBe(true);
});
it('keeps input submitted during a turn and task notification prompts', async () => {
  const m = await idle(); m.prompt('earlier'); m.write('text\r'); m.prompt();
  expect(m.input(), 'busy Enter cannot clear input').toBe(true);
  m.hook('Stop'); m.write('text\r'); m.prompt('<task-notification>done</task-notification>');
  expect(m.input(), 'task result takes no prompt input').toBe(true);
});
it.each([
  ['earlier\r', '@fi', '\r'], ['a\r', 'b\r'], ['@fi', '\r', ' go\r'], ['/model\r', '\r', 'ordinary\r'],
])('holds late hooks and menu Enters %j', async (...writes) => {
  const m = await idle(); writes.forEach(m.write); m.prompt('earlier');
  expect(m.input(), 'multiple Enters preserve the hold').toBe(true);
  m.prompt('later');
  expect(m.input(), 'another hook without input keeps the hold').toBe(true);
  m.hook('Stop'); m.write('ordinary\r'); m.prompt('ordinary');
  expect(m.input(), 'one later idle prompt clears the hold').toBe(false);
});
it('counts the Enter of an app line before a late hook', async () => {
  const m = await idle(); const sent = m.service.sendText(SESSION_ID, 'app line', () => undefined);
  await vi.advanceTimersByTimeAsync(80); await sent;
  m.write('@fi\r'); m.prompt('app line');
  expect(m.input(), 'app Enter and menu Enter cannot clear input').toBe(true);
});
it('counts the app Enter that submits an earlier stopped line', async () => {
  const m = await idle(); let refused = false;
  const first = m.service.sendText(SESSION_ID, 'app line', () => refused ? 'hold' : undefined);
  await vi.advanceTimersByTimeAsync(0); refused = true; await vi.advanceTimersByTimeAsync(80); await first;
  const second = m.service.sendText(SESSION_ID, 'app line', () => undefined);
  await vi.advanceTimersByTimeAsync(80); await second;
  m.write('@fi\r'); m.prompt('app line');
  expect(m.input(), 'resubmitted app Enter counts before the late hook').toBe(true);
});
it('clears only the SessionStart of a submitted clear command', async () => {
  const m = await idle(); m.write('/clear\r');
  writeFileSync(join(m.dir, 'events', SESSION_ID, `startup${HOOK_FILE_SUFFIX}`), JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }));
  await vi.advanceTimersByTimeAsync(50);
  expect(m.input(), 'startup does not clear input').toBe(true);
  writeFileSync(join(m.dir, 'events', SESSION_ID, `clear${HOOK_FILE_SUFFIX}`), JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear' }));
  await vi.advanceTimersByTimeAsync(50);
  expect(m.input(), 'clear takes the submitted command').toBe(false);
});
it('marks a stopped Enter and clears the mark when its text is submitted', async () => {
  const m = await idle(); let refused = false;
  const sent = m.service.sendText(SESSION_ID, 'app line', () => refused ? 'hold' : undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(m.input(), 'text awaiting its own Enter does not refuse itself').toBe(false);
  refused = true; await vi.advanceTimersByTimeAsync(80); await sent;
  expect(m.input(), 'stopped Enter marks the prompt').toBe(true);
  m.write('\r'); m.prompt('app line');
  expect(m.input(), 'submission clears the stopped text').toBe(false);
});
it('clears input at exit and resume', async () => {
  const m = await idle(); m.write('text'); terminals[0]!.exit();
  expect(m.input(), 'exit clears input').toBe(false);
  await m.service.resume(SESSION_ID);
  expect(m.input(), 'new process begins empty').toBe(false);
});
