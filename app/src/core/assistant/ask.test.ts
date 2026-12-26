import { expect, it, vi } from 'vitest';
import { askAssistant, type AskDeps } from './ask';
import { typingRefusal } from '../session/agentText';
import type { SessionStatus } from '../session/types';
function rig() {
  let current: ReturnType<AskDeps['current']> = { sessionId: 's', leafId: 'leaf' };
  let status: SessionStatus = 'idle'; let dialog = false; let subagent = false; let missing = false;
  const writes: string[] = []; let between = () => {};
  const focus = vi.fn();
  const sendText = vi.fn<AskDeps['sessions']['sendText']>(async (_id, text, guard) => {
    const first = guard?.(); if (first) return { sent: false, typed: false, reason: first };
    writes.push(text); await Promise.resolve(); between();
    const second = guard?.(); if (second) return { sent: false, typed: true, reason: second };
    writes.push('\r'); return { sent: true };
  });
  const deps: AskDeps = { offered: true, current: () => current, sessions: { sendText }, focus, typingRefusal: () => missing ? 'the session is gone' : typingRefusal({ status }, { dialogOpen: dialog, subagentRunning: subagent }) };
  return { deps, writes, focus, sendText, off: () => { current = undefined; }, noLeaf: () => { current = { sessionId: 's' }; }, gone: () => { missing = true; }, status: (s: SessionStatus) => { status = s; }, dialog: () => { dialog = true; }, subagent: () => { subagent = true; }, between: (fn: () => void) => { between = fn; } };
}
it('types trimmed text and submits after the pause, focusing once', async () => {
  const r = rig(); r.between(() => expect(r.writes, 'text precedes Enter').toEqual(['hello']));
  expect(await askAssistant(r.deps, '  hello  '), 'submitted').toEqual({ sent: true });
  expect(r.writes, 'separate text and Enter').toEqual(['hello', '\r']); expect(r.focus, 'focus once').toHaveBeenCalledExactlyOnceWith('leaf');
});
it.each(['', ' ', '/help', '!ls', '#memory', 'look @file', 'a\nb', 'a\tb', 'a\u001bb', 'a\u202eb', 'x'.repeat(2001)])('refuses unsafe text before focus: %j', async text => {
  const r = rig(); expect(await askAssistant(r.deps, text), 'refused').toMatchObject({ sent: false }); expect(r.writes, 'nothing typed').toEqual([]); expect(r.focus, 'no focus').not.toHaveBeenCalled();
});
it.each(['busy', 'starting', 'waiting', 'exited'] as const)('refuses %s', async status => { const r = rig(); r.status(status); expect(await askAssistant(r.deps, 'hello'), 'state refuses').toMatchObject({ sent: false }); expect(r.writes, 'no text').toEqual([]); });
it.each(['off', 'gone', 'dialog', 'subagent'] as const)('refuses %s', async state => { const r = rig(); r[state](); expect(await askAssistant(r.deps, 'hello'), 'state refuses').toMatchObject({ sent: false }); expect(r.writes, 'no text').toEqual([]); });
it.each(['off', 'dialog', 'subagent'] as const)('guards Enter after %s changes', async state => { const r = rig(); r.between(r[state]); expect(await askAssistant(r.deps, 'hello'), 'typed without Enter').toMatchObject({ sent: false, reason: expect.stringContaining('typed but not submitted') }); expect(r.writes, 'Enter withheld').toEqual(['hello']); });
it('works without a leaf and hides exceptions', async () => { const r = rig(); r.noLeaf(); expect(await askAssistant(r.deps, 'hello'), 'sent without leaf').toEqual({ sent: true }); expect(r.focus, 'no focus').not.toHaveBeenCalled(); r.sendText.mockRejectedValue(new Error('private')); expect(await askAssistant(r.deps, 'hello'), 'fixed error').toEqual({ sent: false, reason: 'The text was not sent: the session of the assistant is not running' }); });
it('reports an earlier delivery without typing', async () => { const r = rig(); r.sendText.mockResolvedValue({ sent: false, typed: false, reason: 'text on its way' }); expect(await askAssistant(r.deps, 'hello'), 'delivery refusal').toEqual({ sent: false, reason: 'The text was not sent: text on its way' }); expect(r.writes, 'no write').toEqual([]); });

it('reports recovery for the next ask after text was typed without Enter', async () => {
  const r = rig();
  r.sendText.mockResolvedValueOnce({ sent: false, typed: true, reason: 'guard refused' });
  expect(await askAssistant(r.deps, 'first'), 'first ask reports withheld Enter').toMatchObject({ sent: false, reason: expect.stringContaining('typed but not submitted') });
  r.sendText.mockResolvedValueOnce({ sent: false, typed: false, reason: 'an earlier text lies in the prompt of the session without its Enter; submit that line in the terminal, or clear it and submit another prompt, before sending another text' });
  expect(await askAssistant(r.deps, 'second'), 'next ask tells the user how to recover').toEqual({ sent: false, reason: 'The text was not sent: an earlier text lies in the prompt of the session without its Enter; submit that line in the terminal, or clear it and submit another prompt, before sending another text' });
  expect(r.writes, 'second ask types nothing').toEqual([]);
});

it('checks text before availability and availability before any session work', async () => {
  const r = rig();
  const current = vi.fn(() => { throw new Error('must not read the session'); });
  const deps = { ...r.deps, offered: false, current };
  expect(await askAssistant(deps, ''), 'invalid text wins').toEqual({ sent: false, reason: 'There is no text for the assistant' });
  expect(await askAssistant(deps, 'hello'), 'unavailable assistant explained').toEqual({ sent: false, reason: 'Not offered yet: checks of Claude in a terminal are open.' });
  expect(current, 'no session read').not.toHaveBeenCalled();
  expect(r.focus, 'no focus').not.toHaveBeenCalled();
  expect(r.sendText, 'no typing').not.toHaveBeenCalled();
  r.off();
  expect(await askAssistant(r.deps, 'hello'), 'offered assistant can be enabled').toEqual({ sent: false, reason: 'The assistant is off. Turn it on in the settings' });
});
