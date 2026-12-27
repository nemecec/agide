import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { activityName, callSummary, idText, titleText } from './auditText';

describe('audit text', () => {
  it('accepts only app ids, including upper case', () => {
    const id = randomUUID().toUpperCase();
    expect(idText(id), 'app id').toBe(id);
    for (const value of ['a sentence', 12, null, undefined]) expect(idText(value), 'untrusted id').toBe('an unknown id');
  });
  it('renders one visible capped line and handles empty titles', () => {
    expect(titleText('  a "quote"\nwith\u202E text '), 'plain visible line, whose quote marks end no title').toBe(`"a 'quote' with text"`);
    expect([...titleText('😀'.repeat(80))].length, 'cap includes ellipsis and quotes').toBe(62);
    expect(titleText('\u2800'), 'blank cells').toBe('a title without visible characters');
  });
  it('shows titles only from the user or assistant', () => {
    const id = randomUUID();
    for (const titleSource of ['user', 'assistant', 'app', 'agent', 'external', 'unknown'] as const) {
      const text = activityName({ id, title: 'marker', titleSource }, id);
      expect(text.includes('marker'), `source ${titleSource}`).toBe(titleSource === 'user' || titleSource === 'assistant');
    }
    expect(activityName(undefined, 'invented'), 'missing node').toBe('an unknown id');
  });
  const commands = ['assistant_focus', 'task_create', 'task_update', 'reminder_create', 'reminder_update', 'reminder_set_enabled', 'inbox_post', 'other'];
  it.each(commands)('%s keeps model text out of handover with every field or none', command => {
    for (const input of [undefined, 3, {}, { nodeId: 'marker', taskId: 'marker', reminderId: 'marker', title: 'marker', notes: 'marker', state: 'marker', dueAt: 'marker', externalUrl: 'marker', details: 'marker', dtstart: 'marker', tzid: 'marker', rrule: 'marker', catchUp: 'marker', enabled: true }]) {
      const summary = callSummary(command, input, { get: () => undefined });
      expect(summary.handover, command).not.toContain('marker');
      expect(summary.activity.length, 'activity exists').toBeGreaterThan(0);
    }
  });
  it('uses the fixed fields and state values', () => {
    const id = randomUUID();
    for (const state of ['open', 'in_progress', 'blocked', 'done', 'cancelled']) {
      const summary = callSummary('task_update', { taskId: id, title: 'Work', notes: '', state, dueAt: null, externalUrl: null, surprise: true }, { get: () => undefined });
      expect(summary.activity, 'field names and title').toBe(`Change the todo task ${id}: title, notes, state ${state}, dueAt, externalUrl "Work"`);
      expect(summary.handover, 'fixed state').toBe(`change the todo task ${id}, state ${state}`);
    }
    expect(callSummary('reminder_set_enabled', { reminderId: id, enabled: false }, { get: () => undefined }).handover, 'disabled').toBe(`turn the reminder ${id} off`);
    expect(callSummary('assistant_focus', { nodeId: id }, { get: () => { throw Error('missing'); } }).handover, 'failed lookup').toBe(`show ${id}`);
    expect(() => callSummary('task_create', new Proxy({}, { get: () => { throw Error('getter'); } }), { get: () => undefined }), 'hostile getter').not.toThrow();
  });
});

it('summarizes message addresses without carrying message text', () => {
  const marker = `private-${randomUUID()}`;
  for (const kind of ['session', 'swarm', 'replyTo'] as const) {
    const id = (kind === 'replyTo' ? 'msg_' : '') + randomUUID();
    const prefix = kind === 'replyTo' ? 'Reply to message' : `Send a message to ${kind}`;
    for (const value of [id, marker, `msg_${marker}`]) {
      const summary = callSummary('message_send', { to: { [kind]: value, agent: marker }, subject: marker, body: marker }, { get: () => undefined });
      const target = value === id ? id : 'an unknown id';
      expect(summary, 'validated address in both summaries').toEqual({ activity: `${prefix} ${target}`, handover: `${prefix[0]!.toLowerCase()}${prefix.slice(1)} ${target}` });
      expect(JSON.stringify(summary), 'message text absent').not.toContain(marker);
    }
  }
  expect(callSummary('message_send', { to: null }, { get: () => undefined }), 'malformed address fixed summary').toEqual({ activity: 'Send a message to an unknown address', handover: 'send a message to an unknown address' });
});

it('summarises reader questions and suggestions without phrases or unchecked fields', () => {
  const tree = { get: () => undefined };
  const runId = `read_${'12345678-1234-1234-1234-123456789abc'}`;
  expect(callSummary('reader_start', { question: 'triage', source: { kind: 'pull-request', ref: 'https://github.com/sample/repo/pull/1' } }, tree), 'parsed pull request').toEqual({ activity: 'Start a reader (triage) for the pull request sample/repo#1', handover: 'start a reader, triage, pull-request' });
  const located = callSummary('reader_start', { question: 'locate', phrase: 'untrusted-phrase' }, tree);
  expect(JSON.stringify(located), 'phrase withheld').not.toContain('untrusted-phrase');
  expect(callSummary('assistant_suggestion_apply', { runId, use: ['newFolderTitle', 'launch', 'untrusted-field'] }, tree), 'safe suggestion fields').toEqual({ activity: `Propose what the reader ${runId} suggests: newFolderTitle, launch`, handover: `propose what the reader ${runId} suggests: newFolderTitle, launch` });
  expect(callSummary('assistant_suggestion_apply', { runId: 'read_invented', use: [] }, tree).activity, 'invented prefixed id').toContain('an unknown id');
  expect(callSummary('janitor_rule_propose', { subject: 'ended-session', folderId: null, afterDays: 7 }, tree), 'profile cleanup rule').toEqual({ activity: 'Propose the cleanup rule ended-session for the whole profile, after 7 days', handover: 'propose the cleanup rule ended-session for the whole profile, after 7 days' });
});
