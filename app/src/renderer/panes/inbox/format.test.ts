import { describe, expect, it } from 'vitest';
import { BUILTIN_VIEWS, type InboxView } from '../../../core/inbox/viewTypes';
import { ageOf, builtinView, emptyTextOf, formFromView, isStructuredText, KIND_LABEL, NAME_MAX, needsAnswer, nextViewPosition, orderItems, payloadText, tomorrowMorning, viewFromForm, visibleViews } from './format';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('ageOf', () => {
  it('says just now below a minute and for a time in the future', () => {
    expect(ageOf(ago(30_000), NOW), 'half a minute').toBe('just now');
    expect(ageOf(ago(-5 * MIN), NOW), 'future time').toBe('just now');
  });

  it('counts minutes below an hour', () => {
    expect(ageOf(ago(5 * MIN), NOW), 'five minutes').toBe('5 min ago');
    expect(ageOf(ago(59 * MIN), NOW), 'fifty-nine minutes').toBe('59 min ago');
  });

  it('counts hours up to two days and days after that', () => {
    expect(ageOf(ago(3 * HOUR), NOW), 'three hours').toBe('3 h ago');
    expect(ageOf(ago(47 * HOUR), NOW), 'forty-seven hours').toBe('47 h ago');
    expect(ageOf(ago(72 * HOUR), NOW), 'three days').toBe('3 d ago');
  });
});

describe('KIND_LABEL', () => {
  it('labels every item kind the inbox shows', () => {
    expect(Object.keys(KIND_LABEL).sort(), 'kinds').toEqual(['alert', 'approval', 'failure', 'input', 'reminder', 'review', 'status']);
  });
});

describe('tomorrowMorning', () => {
  it('is 09:00 local time on the next day', () => {
    const next = tomorrowMorning(new Date(2026, 10, 17, 22, 15, 30, 500));
    expect([next.getFullYear(), next.getMonth(), next.getDate()], 'next calendar day').toEqual([2026, 10, 18]);
    expect([next.getHours(), next.getMinutes(), next.getSeconds(), next.getMilliseconds()], 'at nine').toEqual([9, 0, 0, 0]);
  });

  it('rolls over a month end and does not change its input', () => {
    const start = new Date(2026, 10, 30, 8, 0);
    expect(tomorrowMorning(start).getDate(), 'first of December').toBe(1);
    expect(start.getDate(), 'input unchanged').toBe(30);
  });
});

describe('payloadText', () => {
  it('returns a string tool input as is and formats an object as indented JSON', () => {
    expect(payloadText({ toolInput: 'ls -la' }), 'string input').toBe('ls -la');
    expect(payloadText({ toolInput: { path: 'a' } }), 'object input').toBe('{\n  "path": "a"\n}');
  });

  it('shows characters that hide or reorder text, and escape codes, as escapes', () => {
    const text = 'rm x \u202E#\u200B\u001B[2J\n\ty';
    expect(payloadText({ toolInput: text }), 'string input keeps its lines').toBe('rm x \\u{202E}#\\u{200B}\\u{001B}[2J\n\ty');
    expect(payloadText({ toolInput: { command: text } }), 'object input').toBe('{\n  "command": "rm x \\u{202E}#\\u{200B}\\u001b[2J\\n\\ty"\n}');
  });

  it('returns nothing for a payload without tool input', () => {
    for (const payload of [undefined, null, 'text', 4, {}]) expect(payloadText(payload), `payload ${JSON.stringify(payload)}`).toBeUndefined();
  });
});

describe('orderItems', () => {
  const entry = (id: string, over: Partial<{ kind: string; state: string; urgency: string; createdAt: string }> = {}) => ({ id, kind: 'status', state: 'new', urgency: 'normal', createdAt: ago(HOUR), ...over });

  it('puts open approvals first and then orders by urgency and creation time, newest first', () => {
    const list = [
      entry('old', { createdAt: ago(3 * HOUR) }),
      entry('high', { urgency: 'high', createdAt: ago(2 * HOUR) }),
      entry('new', { createdAt: ago(MIN) }),
      entry('approval', { kind: 'approval', createdAt: ago(5 * HOUR) }),
    ];
    expect(orderItems(list).map((row) => row.id), 'order').toEqual(['approval', 'high', 'new', 'old']);
  });

  it('does not move an item when it is read, and an approval stops needing an answer once it is done or snoozed', () => {
    const unread = [entry('a', { createdAt: ago(2 * MIN) }), entry('b', { createdAt: ago(MIN) })];
    const read = [{ ...unread[0]!, state: 'seen' }, unread[1]!];
    expect(orderItems(read).map((row) => row.id), 'read item keeps its place').toEqual(orderItems(unread).map((row) => row.id));
    expect(needsAnswer(entry('x', { kind: 'approval', state: 'seen' })), 'a seen approval still needs an answer').toBe(true);
    expect(needsAnswer(entry('x', { kind: 'approval', state: 'snoozed' })), 'a snoozed approval does not').toBe(false);
    expect(needsAnswer(entry('x', { kind: 'approval', state: 'done' })), 'a done approval does not').toBe(false);
  });
});

describe('isStructuredText', () => {
  it('recognises JSON objects and arrays and nothing else', () => {
    expect(isStructuredText('{\n  "command": "npm test"\n}'), 'an object').toBe(true);
    expect(isStructuredText('[1, 2]'), 'an array').toBe(true);
    expect(isStructuredText('{not json'), 'broken braces').toBe(false);
    expect(isStructuredText('Step one done.'), 'prose').toBe(false);
    expect(isStructuredText('42'), 'a bare number').toBe(false);
  });
});

const stored = (extra: Partial<InboxView> = {}): InboxView => ({ id: 'v1', name: 'V', folderId: null, filter: {}, sort: 'time', position: 7, builtin: false, ...extra });

describe('visibleViews', () => {
  const views = [...BUILTIN_VIEWS, stored({ id: 'global' }), stored({ id: 'billing', folderId: 'f1' }), stored({ id: 'ops', folderId: 'f2' })];

  it('shows every view in a pane without a folder', () => {
    expect(visibleViews(views, undefined).map((view) => view.id), 'all views').toEqual(['all', 'needs-me', 'done', 'global', 'billing', 'ops']);
  });

  it('shows the built-in views and the saved views of the folder in a pane scoped to it', () => {
    expect(visibleViews(views, 'f1').map((view) => view.id), 'the folder\'s views only').toEqual(['all', 'needs-me', 'done', 'billing']);
  });
});

describe('nextViewPosition', () => {
  it('goes after the last view and starts after the built-in views', () => {
    expect(nextViewPosition(BUILTIN_VIEWS), 'after the built-in views').toBe(3);
    expect(nextViewPosition([...BUILTIN_VIEWS, stored({ position: 40 })]), 'after a saved view').toBe(41);
    expect(nextViewPosition([stored({ position: 1000 })]), 'stays within the limit of the command').toBe(1000);
  });
});

describe('emptyTextOf', () => {
  it('says what an empty list means for Done, the other built-in views and a saved view', () => {
    expect(emptyTextOf(builtinView('done')).title, 'Done').toBe('Nothing done yet');
    expect(emptyTextOf(builtinView('needs-me')).title, 'Needs me').toBe('Nothing waits for you');
    expect(emptyTextOf(stored()).title, 'saved view').toBe('Nothing matches this view');
  });
});

describe('the form of a saved view', () => {
  const target = { id: 'view-1', folderId: null, position: 3 };

  it('starts from the filter of the shown view and keeps what the dialog does not show', () => {
    const form = formFromView(stored({ filter: { kinds: ['failure'], states: ['new'], minUrgency: 'high', sources: ['hook'], text: 'boom' }, sort: 'project' }), '');
    expect(form, 'the form').toEqual({ name: '', kinds: ['failure'], states: ['new'], sources: ['hook'], minUrgency: 'high', text: 'boom', sort: 'project' });
    expect(formFromView(stored({ filter: { minUrgency: 'low' } }), 'n').minUrgency, 'a minimum of low is any').toBe('any');
  });

  it('turns a form into the input of inbox_view_save and leaves out what matches everything', () => {
    const empty = viewFromForm({ name: ' Mine ', kinds: [], states: [], sources: [], minUrgency: 'any', text: '  ', sort: 'urgency_then_time' }, target);
    expect(empty, 'no filter fields').toEqual({ input: { ...target, name: 'Mine', sort: 'urgency_then_time', filter: {} } });
    const full = viewFromForm({ name: 'Failures', kinds: ['failure'], states: ['new', 'seen'], sources: ['app'], minUrgency: 'normal', text: ' deploy ', sort: 'time' }, target);
    expect(full, 'all fields').toEqual({ input: { ...target, name: 'Failures', sort: 'time', filter: { kinds: ['failure'], states: ['new', 'seen'], sources: ['app'], minUrgency: 'normal', text: 'deploy' } } });
  });

  it('asks for a name within the limit and a text within its limit', () => {
    const base = { name: 'x', kinds: [], states: [], sources: [], minUrgency: 'any', text: '', sort: 'time' } as const;
    expect(viewFromForm({ ...base, name: '   ' }, target), 'blank name').toEqual({ error: 'Give the view a name.' });
    expect(viewFromForm({ ...base, name: 'x'.repeat(NAME_MAX + 1) }, target), 'long name').toEqual({ error: `A name has at most ${NAME_MAX} characters.` });
    expect('error' in viewFromForm({ ...base, text: 'x'.repeat(201) }, target), 'long text').toBe(true);
    expect('error' in viewFromForm({ ...base, name: 'x'.repeat(NAME_MAX) }, target), 'a name at the limit').toBe(false);
  });
});
