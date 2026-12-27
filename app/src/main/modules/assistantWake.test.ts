import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOOK_FILE_SUFFIX } from '../../core/session/hooks';
import { beforeEach, onTestFinished, expect, it, vi } from 'vitest';
import { AssistantEvents, WAKE_LINE } from '../../core/assistant/events';
import { AssistantSpend } from '../../core/assistant/auditStore';
import { AssistantRegistry } from '../../core/assistant/registry';
import { DEFAULT_ASSISTANT_SETTINGS } from '../../core/assistant/types';
import { FakePty, launchRig, SESSION_ID } from '../../core/session/launchTestKit';
import { typingRefusal } from '../../core/session';
import { openStore } from '../../core/store';
import { InMemoryTreeService } from '../../core/tree/InMemoryTreeService';
import { InMemoryInboxService } from '../../core/inbox/InMemoryInboxService';
import { ManualTimers } from '../../core/setup/setupRig';
import { createNoticeDelivery } from './ask';

const terminals: FakePty[] = [];
vi.mock('node-pty', () => ({ spawn: () => { const terminal = new FakePty(); terminals.push(terminal); return terminal; } }));
beforeEach(() => { terminals.splice(0); vi.useFakeTimers(); onTestFinished(() => { vi.useRealTimers(); }); });
const pause = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function rig() {
  const launch = launchRig(terminals); const sessions = launch.service;
  await sessions.resume(SESSION_ID); launch.hook('Stop');
  const db = openStore(':memory:'); const tree = new InMemoryTreeService(); const registry = new AssistantRegistry({ db, tree });
  registry.begin(SESSION_ID, 'own'); const inbox = new InMemoryInboxService(tree); const dialog = { open: false };
  const delivery = createNoticeDelivery(sessions, registry, id => {
    const session = sessions.get(id);
    return session === undefined ? 'gone' : typingRefusal(session, { dialogOpen: dialog.open, subagentRunning: sessions.subagentRunning(id) });
  });
  const timers = new ManualTimers();
  const events = new AssistantEvents({ registry, tree, sessions, inbox, delivery, spend: new AssistantSpend(db),
    settings: () => ({ ...DEFAULT_ASSISTANT_SETTINGS, wake: { facts: ['swarm_changed'], minutes: 15, perDay: 24 } }),
    totals: () => undefined, task: () => undefined, startedByAssistant: () => false, swarmOfAssistant: () => false,
    knownRef: () => ({ refHash: 'ref_hidden' }), pendingProposals: () => [], cleanupCard: () => undefined,
    inputSincePrompt: id => sessions.inputSincePrompt(id), statusChanged: () => {}, now: () => new Date(), timers, log: () => {},
  });
  events.onEvent({ type: 'session.created', session: sessions.get(SESSION_ID)! });
  timers.fire();
  const off = sessions.subscribe(event => {
    if (event.type === 'session.hook' || event.type === 'session.status_changed') events.onEvent(event);
  });
  onTestFinished(() => { off(); events.end(); inbox.dispose(); db.close(); });
  let next = 0;
  return { launch, sessions, dialog, delivery, events,
    fact: () => events.onEvent({ type: 'swarm.changed', swarmId: `swarm-${++next}`, state: 'done' }),
    written: () => terminals[0]!.writes.join(''),
  };
}
it('types one fixed line and one Enter for a due wake', async () => {
  const r = await rig(); r.fact(); r.events.check(); await pause(80);
  expect(r.written(), 'one line and one Enter').toBe(`${WAKE_LINE}\r`);
  expect(r.events.today().wakes, 'one booked wake').toBe(1);
});
it('holds input before typing and gives the next user prompt the fixed context', async () => {
  const r = await rig(); r.sessions.write(SESSION_ID, 'unfinished'); r.fact(); await pause(80);
  expect(r.written(), 'wake adds no text to user input').toBe('unfinished');
  expect(r.delivery.takeContext(SESSION_ID), 'user prompt takes context').toEqual([{ recordId: 'assistant-events', contextLine: WAKE_LINE }]);
  expect(r.events.today().wakes, 'context costs no wake').toBe(0);
});
it('holds input between text and Enter and every later check until a user prompt', async () => {
  const r = await rig(); r.fact(); await pause();
  r.sessions.write(SESSION_ID, ' extra'); await pause(80);
  expect(r.written(), 'input stops the app Enter').toBe(`${WAKE_LINE} extra`);
  expect(r.events.today().wakes, 'stopped Enter rolls back booking').toBe(0);
  await pause(60_000); r.events.check(); await pause(80);
  expect(r.written(), 'later checks append nothing').toBe(`${WAKE_LINE} extra`);
  r.sessions.write(SESSION_ID, '\r'); r.launch.hook('UserPromptSubmit', { prompt: `${WAKE_LINE} extra` });
  expect(r.events.wakeTurn(), 'user words make an ordinary turn').toBe(false);
});
it.each(['dialog', 'subagent', 'failed turn', 'menu'])('holds the line for %s', async reason => {
  const r = await rig();
  if (reason === 'dialog') r.dialog.open = true;
  if (reason === 'subagent') r.launch.hook('SubagentStart', { agent_id: 'child' });
  if (reason === 'failed turn') r.launch.hook('StopFailure');
  if (reason === 'menu') { r.sessions.write(SESSION_ID, '/model\r'); r.sessions.write(SESSION_ID, '\r'); }
  const before = r.written(); r.fact(); await pause(80); r.events.check(); await pause(80);
  expect(r.written(), 'guard types nothing').toBe(before);
  expect(r.events.today().wakes, 'guard books nothing').toBe(0);
});
it('gives an unsubmitted ask text no Enter from a wake', async () => {
  const r = await rig(); const ask = r.sessions.sendText(SESSION_ID, 'User request', () => r.dialog.open ? 'dialog' : undefined);
  await pause(); r.dialog.open = true; await pause(80); await ask; r.dialog.open = false;
  r.fact(); await pause(80);
  expect(r.written(), 'wake cannot submit ask text').toBe('User request');
  expect(r.events.today().wakes, 'ask text holds wake reservation').toBe(0);
});

it('receives clear from the file hook despite a changed CLI session id and waits for Stop', async () => {
  const r = await rig(); r.launch.hook('Stop');
  writeFileSync(join(r.launch.dir, 'events', SESSION_ID, `clear${HOOK_FILE_SUFFIX}`), JSON.stringify({ hook_event_name: 'SessionStart', source: 'clear', session_id: 'changed-cli-id' }));
  await pause(60); r.fact(); await pause(80);
  expect(r.launch.events, 'file hook is attributed to the app session').toContainEqual({ type: 'session.hook', sessionId: SESSION_ID, hookEvent: 'SessionStart', payload: { hook_event_name: 'SessionStart', source: 'clear', session_id: 'changed-cli-id' } });
  expect(r.written(), 'clear after an ordinary Stop holds the wake').toBe('');
  r.launch.hook('UserPromptSubmit', { prompt: 'continue' }); r.launch.hook('Stop'); await pause(80);
  expect(r.written(), 'the next ordinary end permits one line').toBe(`${WAKE_LINE}\r`);
});
