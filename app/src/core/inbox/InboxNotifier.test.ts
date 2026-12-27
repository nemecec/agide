import { beforeEach, describe, expect, it } from 'vitest';
import { InboxNotifier } from './InboxNotifier';
import type { InboxItem } from './types';

let time: number;
let shown: { title: string; body: string; onClick?: () => void }[];
let notifier: InboxNotifier;

const item = (extra: Partial<InboxItem> = {}): InboxItem => ({
  id: 'i',
  folderId: null,
  folderRemoved: false,
  kind: 'input',
  state: 'new',
  urgency: 'normal',
  source: 'agent',
  origin: 'mcp:inbox_post',
  message: 'Question',
  textAuthor: 'agent',
  occurrences: 1,
  createdAt: 't',
  updatedAt: 't',
  sessionId: 's1',
  ...extra,
});
const created = (i: InboxItem) => notifier.onEvent({ type: 'inbox.item_changed', item: i, change: 'created' });

beforeEach(() => {
  time = 0;
  shown = [];
  notifier = new InboxNotifier({ sink: { notify: (n) => shown.push(n) }, now: () => new Date(time), titleFor: () => 'Default - Project' });
});

describe('InboxNotifier', () => {
  it('notifies for an agent item at creation with the project title and the short message', () => {
    created(item());
    expect(shown, 'one notification').toEqual([{ title: 'Default - Project', body: 'Question' }]);
  });

  it('does not notify at creation for hook approvals and status items, but for failures', () => {
    created(item({ source: 'hook', kind: 'approval' }));
    created(item({ source: 'hook', kind: 'status', origin: 'hook:Stop', sessionId: 's2' }));
    expect(shown, 'waits for the prompt signal').toEqual([]);
    created(item({ source: 'hook', kind: 'failure', sessionId: 's3' }));
    expect(shown, 'failure notifies').toHaveLength(1);
  });

  it('notifies on request for a Stop item and a hook approval', () => {
    notifier.notifyNow(item({ source: 'hook', kind: 'status', origin: 'hook:Stop' }));
    notifier.notifyNow(item({ source: 'hook', kind: 'approval', sessionId: 's2' }));
    expect(shown, 'both notify').toHaveLength(2);
  });

  it('never notifies for low urgency, for status items below high, or for items already seen', () => {
    created(item({ urgency: 'low' }));
    created(item({ kind: 'status' }));
    created(item({ state: 'seen' }));
    expect(shown, 'nothing').toEqual([]);
    created(item({ kind: 'status', urgency: 'high' }));
    expect(shown, 'high status notifies').toHaveLength(1);
  });

  it('allows one notification per session per minute and separate sessions in parallel', () => {
    created(item());
    time += 30_000;
    created(item());
    created(item({ sessionId: 's2' }));
    expect(shown, 'second of the same session suppressed').toHaveLength(2);
    time += 31_000;
    created(item());
    expect(shown, 'after the window').toHaveLength(3);
  });

  describe('reminders, which belong to no session', () => {
    const reminder = (scheduleId: string, message: string): InboxItem => {
      const { sessionId: _none, ...rest } = item({ kind: 'reminder', source: 'scheduler', origin: 'reminder', textAuthor: 'user', message, payload: { scheduleId } });
      return rest;
    };

    it('notifies for each of two reminders that are due at the same time, also right after an alert of the app', () => {
      const { sessionId: _none, ...alert } = item({ kind: 'alert', source: 'app', origin: 'usage', message: 'Alert' });
      created(alert);
      created(reminder('a', 'Standup'));
      created(reminder('b', 'Call the vendor'));
      expect(shown.map((n) => n.body), 'none swallows another').toEqual(['Alert', 'Standup', 'Call the vendor']);
    });

    it('notifies once for the missed times of one reminder that are caught up together', () => {
      created(reminder('a', 'Standup'));
      created(reminder('a', 'Standup'));
      expect(shown, 'one notification').toHaveLength(1);
    });

    it('stops at a limit when many are due at once, and goes on in the next window', () => {
      for (let i = 0; i < 40; i++) created(reminder(`due ${i}`, `Due ${i}`));
      expect(shown.map((n) => n.body), 'the first ones').toEqual(['Due 0', 'Due 1', 'Due 2', 'Due 3', 'Due 4']);
      created(item());
      expect(shown, 'a session has its own window').toHaveLength(6);
      time += 60_000;
      created(reminder('later', 'Later'));
      expect(shown.at(-1)?.body, 'after the window').toBe('Later');
    });
  });

  it('notifies again after the clock went back', () => {
    time = 86_400_000;
    created(item());
    time = 0;
    created(item());
    expect(shown, 'both').toHaveLength(2);
  });

  it('shows only the title when the body is hidden', () => {
    notifier = new InboxNotifier({ sink: { notify: (n) => shown.push(n) }, now: () => new Date(time), titleFor: () => 'T', showBody: false });
    created(item());
    expect(shown[0]?.body, 'empty body').toBe('');
  });

  it('hands the notification a click that opens the item it was made for', () => {
    const opened: string[] = [];
    notifier = new InboxNotifier({ sink: { notify: (n) => shown.push(n) }, now: () => new Date(time), titleFor: () => 'T', onOpen: (itemId) => opened.push(itemId) });
    created(item({ id: 'first' }));
    created(item({ id: 'second', sessionId: 's2' }));
    shown[1]?.onClick?.();
    shown[0]?.onClick?.();
    expect(opened, 'each click opens its own item').toEqual(['second', 'first']);
  });

  it('gives no click when no opener is set', () => {
    created(item());
    expect(shown[0]?.onClick, 'no click').toBeUndefined();
  });

  describe('the reminder of a permission dialog that waits in a terminal', () => {
    const reminder = (extra: Partial<InboxItem> = {}): InboxItem =>
      item({ id: 'r', kind: 'input', urgency: 'high', source: 'app', origin: 'hooks:terminal_dialog', textAuthor: 'app', message: 'Session: a permission dialog waits in its terminal', ...extra });

    it('notifies although the session notified within the minute before', () => {
      created(item({ message: 'Earlier question' }));
      time += 5_000;
      created(reminder());
      expect(shown.map((n) => n.body), 'the earlier notification does not swallow the reminder').toEqual(['Earlier question', 'Session: a permission dialog waits in its terminal']);
    });

    it('notifies again for a second expiry that updates the open reminder, with no wait between them', () => {
      created(reminder());
      time += 1_000;
      notifier.onEvent({ type: 'inbox.item_changed', item: reminder(), change: 'coalesced' });
      expect(shown, 'both expiries notify').toHaveLength(2);
    });

    it('does not use up the session\'s minute for the notifications after it', () => {
      created(reminder());
      time += 1_000;
      created(item({ message: 'A question' }));
      expect(shown.map((n) => n.body), 'the next ordinary item still notifies').toEqual(['Session: a permission dialog waits in its terminal', 'A question']);
    });

    it('is the only item that skips the minute, and still stays quiet once it was seen', () => {
      created(item({ message: 'First' }));
      created(item({ message: 'Second ordinary item' }));
      created(reminder({ state: 'seen' }));
      created(item({ message: 'Lookalike', origin: 'hooks:terminal_dialog_other', source: 'app' }));
      expect(shown.map((n) => n.body), 'only the first notified').toEqual(['First']);
    });
  });
});
