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
