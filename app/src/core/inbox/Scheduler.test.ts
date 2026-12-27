import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Database } from '../store/index';
import { SqliteTreeService } from '../tree/SqliteTreeService';
import { CATCH_UP_AFTER_MS, Scheduler } from './Scheduler';
import { SqliteInboxService } from './SqliteInboxService';
import { SqliteTaskStore } from './SqliteTaskStore';
import { TaskError } from './taskService';
import type { InboxItem } from './types';
import type { Timers } from './ViewTracker';

const TZ = 'Europe/Tallinn';
let time: number;
let db: Database;
let tree: SqliteTreeService;
let inbox: SqliteInboxService;
let store: SqliteTaskStore;
let scheduler: Scheduler;
let timers: { handle: number; ms: number; work: () => void }[];
let woken: InboxItem[];
let errors: unknown[];

const at = (iso: string): number => Date.parse(iso);
const now = (): Date => new Date(time);
const fakeTimers: Timers = {
  setTimeout: (work, ms) => {
    const handle = timers.length + 1;
    timers.push({ handle, ms, work });
    return handle;
  },
  clearTimeout: (handle) => {
    timers = timers.filter((timer) => timer.handle !== handle);
  },
};
const runs = () => db.prepare('SELECT due_at, outcome, item_id FROM schedule_runs ORDER BY due_at').all() as { due_at: string; outcome: string; item_id: string | null }[];
const items = () => inbox.list({ kinds: ['reminder'] });

function build(start: string): void {
  time = at(start);
  timers = [];
  woken = [];
  errors = [];
  db = openStore(':memory:');
  tree = new SqliteTreeService(db);
  inbox = new SqliteInboxService(db, tree, { now });
  store = new SqliteTaskStore(db, tree, { now, defaultZone: TZ });
  scheduler = new Scheduler({ db, store, inbox, tree, now, timers: fakeTimers, onWake: (i) => woken.push(...i), onError: (e) => errors.push(e) });
}

beforeEach(() => build('2026-11-17T06:00:00Z'));

describe('reminders', () => {
  it.each([['x', 7938], ['x', 7939], ['x', 8000], ['😀', 8000]] as const)('catches up long reminder details (%s %i)', (character, length) => {
    store.createReminder({ folderId: null, title: 'Long', details: character.repeat(length), dtstart: '2026-11-17T09:00', tzid: TZ, rrule: 'FREQ=DAILY' });
    time = at('2026-11-17T08:00:00Z');
    scheduler.start();
    expect(errors, 'catch-up succeeds').toEqual([]);
    expect(runs().map((r) => r.outcome), 'the missed run is recorded').toEqual(['caught_up']);
    expect(items()[0]!.details?.length, 'the item fits its schema').toBeLessThanOrEqual(8000);
    expect(store.listSchedules()[0]?.nextDueAt, 'the daily schedule advances').toBe('2026-11-18T07:00:00.000Z');
  });

  it('discards held events when SQLite has already rolled back a failed firing', () => {
    const existing = inbox.post({ kind: 'reminder', source: 'app', message: 'Existing', folderId: null, origin: 'test', textAuthor: 'app' }).item;
    store.createReminder({ folderId: null, title: 'Due', dtstart: '2026-11-17T09:00', tzid: TZ });
    const post = inbox.post.bind(inbox);
    inbox.post = () => { db.exec('ROLLBACK'); throw new Error('database or disk is full'); };
    time = at('2026-11-17T08:00:00Z');
    scheduler.start();
    inbox.post = post;
    const events: unknown[] = [];
    inbox.subscribe((event) => events.push(event));
    inbox.resolve(existing.id, 'dismissed');
    expect(String(errors[0]), 'the original storage error survives').toContain('database or disk is full');
    expect(events.length, 'later inbox events leave the service').toBeGreaterThan(0);
  });

  it('keeps inbox events working after real SQLITE_FULL rolls back a firing', () => {
    store.createReminder({ folderId: null, title: 'Large', details: 'x'.repeat(7000), dtstart: '2026-11-17T09:00', tzid: TZ });
    const existing = inbox.post({ kind: 'alert', source: 'app', message: 'Existing', folderId: null, origin: 'test', textAuthor: 'app' }).item;
    const pages = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
    db.exec(`PRAGMA max_page_count = ${pages}`);
    time = at('2026-11-17T07:00:01Z');
    scheduler.start();
    expect(String(errors[0]), 'SQLite reports its storage limit').toContain('database or disk is full');
    const events: unknown[] = [];
    inbox.subscribe((event) => events.push(event));
    inbox.resolve(existing.id, 'dismissed');
    expect(events.length, 'the failed transaction releases its event hold').toBeGreaterThan(0);
    db.exec('PRAGMA max_page_count = 1000000');
    scheduler.tick();
    expect(runs().map((run) => run.outcome), 'the reminder retries after recovery').toEqual(['fired']);
  });

  it('fires a one-off reminder as an inbox item when its time comes and records the run', () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    store.createReminder({ folderId: folder.id, title: 'Call the vendor', details: 'ask about the invoice', dtstart: '2026-11-17T09:00', tzid: TZ });
    scheduler.start();
    expect(items(), 'nothing before the time').toEqual([]);
    time = at('2026-11-17T07:00:30Z');
    scheduler.tick();
    const [item] = items();
    expect([item?.message, item?.source, item?.folderId, item?.textAuthor], 'item fields').toEqual(['Call the vendor', 'scheduler', folder.id, 'user']);
    expect(item?.details, 'on-time reminder has no missed note').toBe('ask about the invoice');
    expect(runs().map((r) => r.outcome), 'run recorded').toEqual(['fired']);
    expect(store.listSchedules()[0]?.nextDueAt, 'one-off has no next time').toBeUndefined();
    time += 3_600_000;
    scheduler.tick();
    expect(items(), 'does not fire twice').toHaveLength(1);
  });

  it('fires a daily reminder at 09:00 local on both sides of the autumn change', () => {
    build('2026-10-24T05:00:00Z');
    store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-10-24T09:00', tzid: TZ, rrule: 'FREQ=DAILY' });
    scheduler.start();
    for (const iso of ['2026-10-24T06:00:00Z', '2026-10-25T07:00:00Z', '2026-10-26T07:00:00Z']) {
      time = at(iso);
      scheduler.tick();
    }
    expect(runs().map((r) => r.due_at), 'the offset changes on 25 October').toEqual(['2026-10-24T06:00:00.000Z', '2026-10-25T07:00:00.000Z', '2026-10-26T07:00:00.000Z']);
    expect(items(), 'one item per day').toHaveLength(3);
  });

  it('fires a 03:30 daily reminder at 04:00 on the spring change day', () => {
    build('2026-03-28T00:00:00Z');
    store.createReminder({ folderId: null, title: 'Night', dtstart: '2026-03-28T03:30', tzid: TZ, rrule: 'FREQ=DAILY' });
    scheduler.start();
    for (const iso of ['2026-03-28T01:30:00Z', '2026-03-29T01:00:00Z', '2026-03-30T00:30:00Z']) {
      time = at(iso);
      scheduler.tick();
    }
    expect(runs().map((r) => r.due_at), 'second run at the first minute after the gap').toEqual(['2026-03-28T01:30:00.000Z', '2026-03-29T01:00:00.000Z', '2026-03-30T00:30:00.000Z']);
  });

  it('refuses a one-off in the past, an unknown zone and an unsupported rule', () => {
    const code = (work: () => unknown) => {
      try {
        work();
      } catch (error) {
        return error instanceof TaskError ? error.code : 'other';
      }
      return 'none';
    };
    expect(code(() => store.createReminder({ folderId: null, title: 't', dtstart: '2026-11-17T05:00', tzid: TZ })), 'past one-off').toBe('invalid');
    expect(code(() => store.createReminder({ folderId: null, title: 't', dtstart: '2026-11-18T05:00', tzid: 'Mars/Base' })), 'zone').toBe('invalid');
    expect(code(() => store.createReminder({ folderId: null, title: 't', dtstart: '2026-11-18T05:00', tzid: TZ, rrule: 'FREQ=HOURLY' })), 'rule').toBe('invalid');
    expect(store.listSchedules(), 'nothing stored').toEqual([]);
  });
});

describe('catch-up after the app was closed', () => {
  it('fires the current occurrence when earlier missed occurrences are skipped', () => {
    store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-18T09:00', tzid: TZ, rrule: 'FREQ=DAILY', catchUp: 'none' });
    time = at('2026-11-19T07:00:00Z');
    scheduler.start();
    expect(errors).toEqual([]);
    expect(runs().map((run) => [run.due_at, run.outcome])).toEqual([
      ['2026-11-18T07:00:00.000Z', 'skipped'],
      ['2026-11-19T07:00:00.000Z', 'fired'],
    ]);
    expect(items()).toHaveLength(1);
    scheduler.tick();
    expect(items()).toHaveLength(1);
  });

  it.each([
    ['latest', ['folded', 'caught_up', 'fired']],
    ['each', ['caught_up', 'caught_up', 'fired']],
  ] as const)('%s: the occurrence that is on time fires beside the missed ones, without the missed note', (catchUp, outcomes) => {
    daily(catchUp);
    time = at('2026-11-20T07:00:30Z');
    scheduler.start();
    expect(runs().map((run) => run.outcome), 'the policy holds for the missed days only').toEqual(outcomes);
    const today = items().find((item) => (item.payload as { dueAt: string }).dueAt === '2026-11-20T07:00:00.000Z');
    expect(today?.payload, 'on time').toMatchObject({ missed: false });
    expect(today?.details, 'no missed note').toBeUndefined();
  });

  it('catches up the latest occurrence after a long absence with frequent reminders', () => {
    build('2025-12-31T23:00:00Z');
    store.createReminder({
      folderId: null, title: 'Frequent', dtstart: '2026-01-01T00:00', tzid: 'UTC', catchUp: 'latest',
      rrule: `FREQ=DAILY;BYHOUR=${Array.from({ length: 24 }, (_, hour) => hour).join(',')};BYMINUTE=0,30`,
    });
    time = at('2026-05-01T00:10:00Z');
    scheduler.start();
    timers[0]?.work();
    expect(errors).toEqual([]);
    expect(items()).toHaveLength(1);
    expect(items()[0]?.payload).toMatchObject({ dueAt: '2026-05-01T00:00:00.000Z', missed: true });
    expect(store.listSchedules()[0]?.nextDueAt).toBe('2026-05-01T00:30:00.000Z');
    scheduler.tick();
    expect(items()).toHaveLength(1);
  });

  const daily = (catchUp: 'latest' | 'each' | 'none', count?: number) =>
    store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-18T09:00', tzid: TZ, rrule: count ? `FREQ=DAILY;COUNT=${count}` : 'FREQ=DAILY', catchUp });
  const afterOutage = () => {
    time = at('2026-11-23T10:00:00Z');
    scheduler.start();
  };

  it('latest: one item for the most recent missed occurrence, marked as missed, the rest folded', () => {
    daily('latest');
    afterOutage();
    expect(runs().map((r) => r.outcome), 'one caught up, others folded').toEqual(['folded', 'folded', 'folded', 'folded', 'folded', 'caught_up']);
    const [item] = items();
    expect(item?.details, 'missed note').toContain('Missed while Agide was closed');
    expect(item?.details, 'names the occurrence').toContain('2026-11-23T07:00:00.000Z');
    expect(store.listSchedules()[0]?.nextDueAt, 'next occurrence after now').toBe('2026-11-24T07:00:00.000Z');
  });

  it('each: an item per missed occurrence up to the limit, earlier ones folded', () => {
    build('2026-11-01T06:00:00Z');
    store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-02T09:00', tzid: TZ, rrule: 'FREQ=DAILY', catchUp: 'each' });
    time = at('2026-11-20T10:00:00Z');
    scheduler.start();
    const outcomes = runs().map((r) => r.outcome);
    expect(outcomes.filter((o) => o === 'caught_up'), 'ten items').toHaveLength(10);
    expect(outcomes.filter((o) => o === 'folded'), 'nine earlier folded').toHaveLength(9);
    expect(items(), 'items match caught up runs').toHaveLength(10);
  });

  it('none: records skipped runs and makes no item', () => {
    daily('none');
    afterOutage();
    expect(items(), 'no item').toEqual([]);
    expect(new Set(runs().map((r) => r.outcome)), 'all skipped').toEqual(new Set(['skipped']));
  });

  it('a one-off always catches up once, even with policy none', () => {
    store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-18T09:00', tzid: TZ, catchUp: 'none' });
    afterOutage();
    expect(items().map((i) => i.message), 'one caught-up item').toEqual(['Once']);
  });

  it('treats a small delay as on time, not as missed', () => {
    store.createReminder({ folderId: null, title: 'Soon', dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T07:00:00Z') + CATCH_UP_AFTER_MS - 1000;
    scheduler.start();
    expect(runs()[0]?.outcome, 'fired').toBe('fired');
    expect(items()[0]?.details, 'no missed note').toBeUndefined();
  });

  it('catches up again on wake from sleep', () => {
    store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-17T09:00', tzid: TZ, rrule: 'FREQ=DAILY', catchUp: 'latest' });
    scheduler.start();
    time = at('2026-11-19T12:00:00Z');
    scheduler.tick();
    expect(runs().map((r) => r.outcome), 'two missed, one item').toEqual(['folded', 'folded', 'caught_up']);
  });
});

describe('rules that an older version stored', () => {
  it.each([
    ['FREQ=DAILY;COUNT=2,5', ['2026-11-17T07:00:00.000Z', '2026-11-18T07:00:00.000Z']],
    ['FREQ=DAILY;INTERVAL=2,5', ['2026-11-17T07:00:00.000Z', '2026-11-19T07:00:00.000Z', '2026-11-21T07:00:00.000Z']],
    ['FREQ=DAILY;UNTIL=20261118T240000Z', ['2026-11-17T07:00:00.000Z', '2026-11-18T07:00:00.000Z']],
  ])('fires %s and keeps it in the list', (rrule, due) => {
    const { id } = store.createReminder({ folderId: null, title: 'Old', dtstart: '2026-11-17T09:00', tzid: TZ, rrule: 'FREQ=DAILY' });
    db.prepare('UPDATE schedules SET rrule = ? WHERE id = ?').run(rrule, id);
    scheduler.start();
    for (let day = 17; day <= 21; day++) {
      time = at(`2026-11-${day}T07:00:10Z`);
      scheduler.tick();
    }
    expect(errors, 'no error').toEqual([]);
    expect(runs().map((run) => run.due_at), 'the days of the rule').toEqual(due);
    expect(store.listSchedules().map((schedule) => schedule.rrule), 'the reminder stays in the list').toEqual([rrule]);
  });
});

describe('a missed reminder with details of the full length', () => {
  it('fires, with the note first and the end cut', () => {
    store.createReminder({ folderId: null, title: 'Long', details: 'd'.repeat(8000), dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T09:00:00Z');
    scheduler.start();
    expect(errors, 'no failure').toEqual([]);
    const details = items()[0]?.details ?? '';
    expect([details.length, details.startsWith('Missed while Agide was closed'), details.endsWith('d…')], 'the text of the item').toEqual([8000, true, true]);
  });
});

describe('persistence and crashes', () => {
  it('keeps the next due time across a restart of the scheduler', () => {
    store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-17T09:00', tzid: TZ, rrule: 'FREQ=DAILY' });
    scheduler.start();
    scheduler.stop();
    const again = new SqliteTaskStore(db, tree, { now, defaultZone: TZ });
    expect(again.listSchedules()[0]?.nextDueAt, 'stored').toBe('2026-11-17T07:00:00.000Z');
  });

  it('leaves no run and no item when the firing fails midway, and fires once after recovery', () => {
    store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-17T09:00', tzid: TZ });
    scheduler.start();
    time = at('2026-11-17T07:00:10Z');
    const real = inbox.post.bind(inbox);
    inbox.post = () => {
      throw new Error('disk full');
    };
    scheduler.tick();
    expect(runs(), 'run rolled back with the failed item').toEqual([]);
    expect(errors, 'error reported').toHaveLength(1);
    inbox.post = real;
    scheduler.tick();
    expect(runs().map((r) => r.outcome), 'fired after recovery').toEqual(['fired']);
    expect(items(), 'one item').toHaveLength(1);
  });

  it('fires the other reminders and goes on when the firing of one fails', () => {
    store.createReminder({ folderId: null, title: 'Broken', dtstart: '2026-11-17T09:00', tzid: TZ });
    store.createReminder({ folderId: null, title: 'Healthy', dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T07:00:10Z');
    const real = inbox.post.bind(inbox);
    inbox.post = (item) => {
      if (item.message === 'Broken') throw new Error('refused');
      return real(item);
    };
    scheduler.start();
    expect(errors.map(String), 'the failure is reported').toEqual(['Error: refused']);
    expect(items().map((item) => item.message), 'the other one fired').toEqual(['Healthy']);
  });

  it('keeps time after a tick that failed as a whole', () => {
    const real = inbox.wakeDue.bind(inbox);
    inbox.wakeDue = () => {
      throw new Error('disk I/O error');
    };
    scheduler.start();
    inbox.wakeDue = real;
    expect(errors, 'the failure is reported').toHaveLength(1);
    store.createReminder({ folderId: null, title: 'Later', dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T07:00:10Z');
    expect(timers, 'a timer waits for the next tick').toHaveLength(1);
    timers[0]?.work();
    expect(items().map((item) => item.message), 'the next tick fires').toEqual(['Later']);
  });

  it('tells about the item of a firing after its commit', () => {
    store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T07:00:10Z');
    const seen: [string, boolean][] = [];
    inbox.subscribe((event) => seen.push([event.type, db.isTransaction]));
    scheduler.start();
    expect(seen, 'no event while the transaction runs').toEqual([['inbox.item_changed', false], ['inbox.unread_changed', false]]);
  });

  it('goes on reporting inbox changes after SQLite ended the transaction of a failed firing itself', () => {
    store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T07:00:10Z');
    const real = inbox.post.bind(inbox);
    inbox.post = () => {
      db.exec('ROLLBACK');
      throw new Error('database or disk is full');
    };
    scheduler.start();
    inbox.post = real;
    expect(errors.map(String), 'the cause is reported').toEqual(['Error: database or disk is full']);
    const seen: string[] = [];
    inbox.subscribe((event) => seen.push(event.type));
    inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    expect(seen, 'the next item reaches the listeners').toEqual(['inbox.item_changed', 'inbox.unread_changed']);
  });

  it('goes on reporting inbox changes after a firing that could not begin', () => {
    store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-17T09:00', tzid: TZ });
    time = at('2026-11-17T07:00:10Z');
    db.exec('BEGIN');
    scheduler.start();
    db.exec('ROLLBACK');
    expect(errors, 'the failure is reported').toHaveLength(1);
    const seen: string[] = [];
    inbox.subscribe((event) => seen.push(event.type));
    inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    expect(seen, 'the next item reaches the listeners').toEqual(['inbox.item_changed', 'inbox.unread_changed']);
    scheduler.tick();
    expect(items().map((item) => item.message), 'the next tick fires').toEqual(['Once']);
  });

  it('tries a firing that failed again after a pause that grows to a minute, and keeps the time of the others', () => {
    store.createReminder({ folderId: null, title: 'Broken', dtstart: '2026-11-17T09:00', tzid: TZ });
    store.createReminder({ folderId: null, title: 'Healthy', dtstart: '2026-11-17T09:03', tzid: TZ });
    const { item } = inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    inbox.snooze(item.id, '2026-11-17T07:03:20.000Z');
    time = at('2026-11-17T07:00:00Z');
    const real = inbox.post.bind(inbox);
    inbox.post = (next) => {
      if (next.message === 'Broken') throw new Error('database or disk is full');
      return real(next);
    };
    const next = (): number => {
      const [timer] = timers;
      time += timer?.ms ?? 0;
      timer?.work();
      return timers[0]?.ms ?? 0;
    };
    scheduler.start();
    expect([timers[0]?.ms, next(), next(), next(), next(), next(), next(), next()], 'the pauses').toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 57_000]);
    expect(errors, 'one report for each try').toHaveLength(8);
    expect([next(), items().map((i) => i.message)], 'the other one fires at its time').toEqual([20_000, ['Healthy']]);
    expect([next(), inbox.get(item.id)?.state], 'the snooze ends at its time').toEqual([60_000, 'new']);
    inbox.post = real;
    expect([next(), items().map((i) => i.message).sort()], 'it fires after recovery').toEqual([60_000, ['Broken', 'Healthy']]);
    store.createReminder({ folderId: null, title: 'Broken', dtstart: '2026-11-17T09:10', tzid: TZ });
    time = at('2026-11-17T07:10:00Z');
    inbox.post = () => {
      throw new Error('database or disk is full');
    };
    scheduler.tick();
    expect(timers.map((timer) => timer.ms), 'a success ends the pause').toEqual([1000]);
  });

  it('tries a snooze that could not end again after a growing pause', () => {
    const { item } = inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    inbox.snooze(item.id, new Date(time).toISOString());
    const real = inbox.wakeDue.bind(inbox);
    inbox.wakeDue = () => {
      throw new Error('database or disk is full');
    };
    scheduler.start();
    const first = timers[0]?.ms;
    timers[0]?.work();
    expect([first, timers[0]?.ms], 'the pauses').toEqual([1000, 2000]);
    inbox.wakeDue = real;
    timers[0]?.work();
    expect([timers[0]?.ms, inbox.get(item.id)?.state], 'it ends after recovery').toEqual([60_000, 'new']);
  });

  it('looks again after a minute when the next due time cannot be read', () => {
    const real = store.earliestDue.bind(store);
    store.earliestDue = () => {
      throw new Error('disk I/O error');
    };
    scheduler.start();
    store.earliestDue = real;
    expect(errors.map(String), 'the failure is reported').toEqual(['Error: disk I/O error']);
    expect(timers.map((timer) => timer.ms), 'a timer waits').toEqual([60_000]);
  });

  it('ignores an occurrence whose run already exists, as after a crash between insert and commit', () => {
    const schedule = store.createReminder({ folderId: null, title: 'Once', dtstart: '2026-11-17T09:00', tzid: TZ });
    db.prepare("INSERT INTO schedule_runs (schedule_id, due_at, fired_at, outcome) VALUES (?, '2026-11-17T07:00:00.000Z', 't', 'fired')").run(schedule.id);
    time = at('2026-11-17T07:00:10Z');
    scheduler.start();
    expect(items(), 'no second item').toEqual([]);
    expect(store.getSchedule(schedule.id)?.nextDueAt, 'schedule advanced').toBeUndefined();
  });

  it('does not fire a disabled schedule and fires again when it is enabled with a later occurrence', () => {
    const schedule = store.createReminder({ folderId: null, title: 'Daily', dtstart: '2026-11-17T09:00', tzid: TZ, rrule: 'FREQ=DAILY' });
    store.setScheduleEnabled(schedule.id, false);
    time = at('2026-11-17T08:00:00Z');
    scheduler.start();
    expect(items(), 'disabled does not fire').toEqual([]);
    time = at('2026-11-20T08:00:00Z');
    store.setScheduleEnabled(schedule.id, true);
    expect(store.getSchedule(schedule.id)?.nextDueAt, 'resumes at the next occurrence, not the paused one').toBe('2026-11-21T07:00:00.000Z');
    scheduler.tick();
    time = at('2026-11-21T07:00:30Z');
    scheduler.tick();
    expect(runs().map((r) => r.outcome), 'no catch-up for the pause').toEqual(['fired']);
    expect(items().map((i) => i.details), 'no missed note').toEqual([undefined]);
  });
});

describe('cost of a tick', () => {
  it('refuses a rule that fires more often than the daily limit', () => {
    const create = () =>
      store.createReminder({ folderId: null, title: 'Dense', dtstart: '2026-10-17T00:00', tzid: TZ, rrule: 'FREQ=DAILY;BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23;BYMINUTE=0,10,20,30,40,50' });
    expect(create, 'denser than the limit').toThrow(TaskError);
  });

  it('ticks an old dense rule within a small time budget', () => {
    build('2026-11-17T06:00:00Z');
    const hours = Array.from({ length: 24 }, (_, i) => i).join(',');
    db.prepare("INSERT INTO schedules (id, kind, title, dtstart, tzid, rrule, catch_up, next_due_at, created_at, updated_at) VALUES ('old', 'reminder', 'Old', '2016-01-01T00:00', ?, ?, 'latest', ?, ?, ?)").run(
      TZ,
      `FREQ=DAILY;BYHOUR=${hours};BYMINUTE=0,30`,
      '2026-11-17T05:30:00.000Z',
      '2016-01-01T00:00:00.000Z',
      '2016-01-01T00:00:00.000Z',
    );
    const started = performance.now();
    scheduler.start();
    scheduler.tick();
    expect(performance.now() - started, 'start plus tick take less than 300 ms').toBeLessThan(300);
    expect(runs().length, 'the due occurrences fired').toBeGreaterThan(0);
  });
});

describe('timer and snooze', () => {
  it('arms one timer to the next due time, at most 60 seconds ahead, and replaces it on each tick', () => {
    store.createReminder({ folderId: null, title: 'Soon', dtstart: '2026-11-17T08:00', tzid: TZ });
    scheduler.start();
    expect(timers.map((t) => t.ms), 'capped at 60 s').toEqual([60_000]);
    scheduler.tick();
    expect(timers, 'old timer cleared').toHaveLength(1);
    time = at('2026-11-17T05:59:55Z');
    scheduler.tick();
    expect(timers, 'still one timer').toHaveLength(1);
  });

  it('caps the timer at 60 seconds when the next reminder is far ahead', () => {
    store.createReminder({ folderId: null, title: 'Later', dtstart: '2026-11-17T09:00', tzid: TZ });
    scheduler.start();
    expect(timers.map((t) => t.ms), 'one hour ahead still waits 60 s').toEqual([60_000]);
  });

  it('wakes at a snooze that ends before the 60 second cap', () => {
    const { item } = inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    inbox.snooze(item.id, new Date(time + 20_000).toISOString());
    scheduler.start();
    expect(timers.map((t) => t.ms), 'timer set to the snooze end').toEqual([20_000]);
  });

  it('stops arming after stop', () => {
    scheduler.start();
    scheduler.stop();
    expect(timers, 'timer cleared').toEqual([]);
    scheduler.tick();
    expect(timers, 'a late wake of the Mac arms nothing').toEqual([]);
  });

  it('wakes a snoozed item on the tick and reports it', () => {
    const { item } = inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    inbox.snooze(item.id, new Date(time + 600_000).toISOString());
    scheduler.start();
    expect(inbox.get(item.id)?.state, 'still snoozed').toBe('snoozed');
    time += 601_000;
    scheduler.tick();
    expect(inbox.get(item.id)?.state, 'back to new').toBe('new');
    expect(woken.map((i) => i.id), 'reported for notification').toEqual([item.id]);
  });
});

describe('tasks', () => {
  it('gives a task with a due time a reminder, moves it with the due time and drops it when the task is done', () => {
    const task = store.createTask({ folderId: null, title: 'Write report', dueAt: '2026-11-17T09:00:00Z' });
    expect(store.listSchedules().map((s) => [s.taskId, s.nextDueAt]), 'reminder for the due time').toEqual([[task.id, '2026-11-17T09:00:00.000Z']]);
    store.updateTask(task.id, { dueAt: '2026-11-17T10:00:00Z' });
    expect(store.listSchedules().map((s) => s.nextDueAt), 'one reminder, moved').toEqual(['2026-11-17T10:00:00.000Z']);
    const done = store.updateTask(task.id, { state: 'done' });
    expect(done.completedAt, 'completion time set').toBeDefined();
    expect(store.listSchedules(), 'reminder removed').toEqual([]);
  });

  it('fires the task reminder as an item linked to the task node', () => {
    const folder = tree.createFolder({ titleSource: 'user', title: 'P' });
    const leaf = tree.createLeaf({ titleSource: 'user', title: 'Doc', parentId: folder.id, surfaceType: 'browser-tab', surfaceId: 'b1' });
    store.createTask({ folderId: folder.id, title: 'Review doc', linkNodeId: leaf.id, dueAt: '2026-11-17T06:30:00Z' });
    scheduler.start();
    time = at('2026-11-17T06:30:30Z');
    scheduler.tick();
    expect(items().map((i) => [i.message, i.linkNodeId, i.origin]), 'reminder item').toEqual([['Review doc', leaf.id, 'schedule']]);
  });

  it('keeps the reminder when a task is edited after its due time and before the tick', () => {
    const task = store.createTask({ folderId: null, title: 'Write report', dueAt: '2026-11-17T07:00:00Z' });
    scheduler.start();
    time = at('2026-11-17T07:00:20Z');
    store.updateTask(task.id, { notes: 'more', title: 'Write the report' });
    expect(store.listSchedules().map((s) => s.title), 'reminder kept with the new title').toEqual(['Write the report']);
    scheduler.tick();
    expect(items().map((i) => i.message), 'fired').toEqual(['Write the report']);
  });

  it('fires a task due in the repeated autumn hour at the task instant', () => {
    build('2026-10-25T00:00:00Z');
    store.createTask({ folderId: null, title: 'Second 03:30', dueAt: '2026-10-25T01:30:00Z' });
    expect(store.listSchedules().map((s) => s.nextDueAt), 'the instant of the task').toEqual(['2026-10-25T01:30:00.000Z']);
  });

  it('keeps events back until the firing commits and drops them when it rolls back', () => {
    store.createReminder({ folderId: null, title: 'R', dtstart: '2026-11-17T09:00', tzid: TZ });
    const events: string[] = [];
    inbox.subscribe((e) => events.push(e.type));
    const hold = inbox.holdEvents();
    inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'm', textAuthor: 'agent' });
    expect(events, 'nothing reported while held').toEqual([]);
    hold.discard();
    expect(events, 'discard reports nothing').toEqual([]);
    const second = inbox.holdEvents();
    inbox.post({ folderId: null, kind: 'status', source: 'agent', origin: 'o', message: 'n', textAuthor: 'agent' });
    second.release();
    expect(events, 'release reports the item and the unread count').toEqual(['inbox.item_changed', 'inbox.unread_changed']);
  });

  it('lists tasks by folder subtree and state in position order, and refuses an unknown task', () => {
    const project = tree.createFolder({ titleSource: 'user', title: 'P' });
    const sub = tree.createFolder({ titleSource: 'user', title: 'S', parentId: project.id });
    const other = tree.createFolder({ titleSource: 'user', title: 'O' });
    const a = store.createTask({ folderId: project.id, title: 'a' });
    const b = store.createTask({ folderId: sub.id, title: 'b' });
    store.createTask({ folderId: other.id, title: 'c' });
    store.updateTask(b.id, { state: 'blocked' });
    expect(store.listTasks({ folderId: project.id }).map((t) => t.title), 'subtree').toEqual(['a', 'b']);
    expect(store.listTasks({ folderId: project.id, states: ['open'] }).map((t) => t.id), 'state filter').toEqual([a.id]);
    expect(() => store.updateTask('missing', {}), 'unknown task').toThrow(TaskError);
  });
});

it.each([['latest', false], ['each', false], ['none', false], ['latest', true], ['each', true], ['none', true]] as const)('drains a long outage in bounded batches for %s across restarts (counted: %s)', (catchUp, counted) => {
  build('2026-01-01T00:00:00Z');
  store.createReminder({ folderId: null, title: 'Often', dtstart: '2026-01-01T00:00', tzid: 'UTC', rrule: 'FREQ=DAILY;BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23;BYMINUTE=0,30' + (counted ? ';COUNT=5761' : ''), catchUp });
  time = at('2026-05-01T00:05:00Z');
  scheduler.tick();
  expect(runs().length, 'one tick bounds stored work').toBeLessThanOrEqual(5000);
  expect(items(), 'intermediate batches do not notify stale times').toEqual([]);
  const restarted = new Scheduler({ db, store: new SqliteTaskStore(db, tree, { now }), inbox, tree, now, timers: fakeTimers });
  restarted.tick();
  expect(items(), 'only the final tail notifies').toHaveLength(catchUp === 'each' ? 10 : catchUp === 'latest' ? 1 : 0);
  if (catchUp !== 'none') expect(items().map(i => (i.payload as { dueAt: string }).dueAt), 'latest missed time is included').toContain('2026-05-01T00:00:00.000Z');
  expect(runs(), 'every occurrence is recorded').toHaveLength(5761);
  if (counted) expect(store.listSchedules()[0]?.nextDueAt, 'counted catch-up exhausts at the final occurrence').toBeUndefined();
  restarted.tick();
  expect(runs(), 'restart and repeat tick do not duplicate runs').toHaveLength(5761);
});

it('takes the parts of a long outage one second apart, and waits longer again after a failure', () => {
  build('2026-01-01T00:00:00Z');
  store.createReminder({ folderId: null, title: 'Often', dtstart: '2026-01-01T00:00', tzid: 'UTC', rrule: 'FREQ=DAILY;BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23;BYMINUTE=0,30' });
  time = at('2026-12-01T00:05:00Z');
  const next = (): number => {
    timers[0]?.work();
    return timers[0]?.ms ?? 0;
  };
  scheduler.start();
  expect([timers[0]?.ms, next(), next()], 'the pauses while missed times are left').toEqual([1000, 1000, 1000]);
  expect(items(), 'the parts before the last one post nothing').toEqual([]);
  const real = inbox.post.bind(inbox);
  inbox.post = () => {
    throw new Error('database or disk is full');
  };
  expect([next(), next()], 'the pauses after failures').toEqual([2000, 4000]);
  inbox.post = real;
  expect([next(), items().length], 'the last part posts the newest time').toEqual([60_000, 1]);
});

it.each(['INSERT ON schedule_runs', 'INSERT ON inbox_items', 'UPDATE ON schedule_runs', 'UPDATE ON schedules', 'COMMIT'])('retries catch-up after failure at %s and a restart', (write) => {
  const schedule = store.createReminder({ folderId: null, title: 'Retry', dtstart: '2026-11-17T09:00', tzid: TZ });
  time = at('2026-11-17T08:00:00Z');
  const exec = db.exec.bind(db);
  const fault = write === 'COMMIT' ? vi.spyOn(db, 'exec').mockImplementation((sql) => {
    if (sql === 'COMMIT') throw new Error('injected commit');
    return exec(sql);
  }) : undefined;
  if (write !== 'COMMIT') db.exec(`CREATE TRIGGER reject_write BEFORE ${write} BEGIN SELECT RAISE(FAIL, 'injected'); END`);
  scheduler.tick();
  expect(String(errors[0]), 'the write failed').toContain('injected');
  expect(runs(), 'no partial run survives').toEqual([]);
  expect(items(), 'no partial item survives').toEqual([]);
  expect(store.getSchedule(schedule.id)?.nextDueAt, 'the due time rolls back').toBe(schedule.nextDueAt);
  fault?.mockRestore();
  if (write !== 'COMMIT') db.exec('DROP TRIGGER reject_write');
  const restarted = new Scheduler({ db, store: new SqliteTaskStore(db, tree, { now }), inbox, tree, now, timers: fakeTimers });
  restarted.tick();
  restarted.tick();
  expect(items(), 'retry posts exactly one reminder').toHaveLength(1);
  expect(runs(), 'retry records exactly one run').toHaveLength(1);
});

it('persists counted continuations across restart and resets them after rule changes', () => {
  build('2026-01-01T00:00:00Z');
  const schedule = store.createReminder({ folderId: null, title: 'Counted', dtstart: '2026-01-01T00:00', tzid: 'UTC', rrule: 'FREQ=DAILY;COUNT=4' });
  time = at('2026-01-03T00:10:00Z');
  scheduler.tick();
  expect(runs(), 'catch-up records the first three occurrences').toHaveLength(3);
  store = new SqliteTaskStore(db, tree, { now });
  scheduler = new Scheduler({ db, store, inbox, tree, now, timers: fakeTimers, onError: e => errors.push(e) });
  time = at('2026-01-04T00:00:00Z');
  scheduler.tick();
  expect(store.getSchedule(schedule.id)?.nextDueAt, 'restart preserves exhaustion at COUNT').toBeUndefined();
  expect(runs(), 'exactly four scheduled runs').toHaveLength(4);
  store.updateReminder(schedule.id, { rrule: 'FREQ=DAILY;COUNT=6' });
  time = at('2026-01-06T00:10:00Z');
  scheduler.tick();
  expect(runs(), 'changed rule gets its own occurrence count').toHaveLength(6);
  expect(store.getSchedule(schedule.id)?.nextDueAt, 'changed rule also exhausts').toBeUndefined();
  expect(errors, 'no checkpoint or transaction errors').toEqual([]);
});

it('uses a persisted count instead of replaying old dense history at a tick', () => {
  build('2021-01-01T00:00:00Z');
  const hours = Array.from({length: 24}, (_, i) => i).join(',');
  const schedule = store.createReminder({ folderId: null, title: 'Old count', dtstart: '2021-01-01T00:00', tzid: 'UTC', rrule: `FREQ=DAILY;BYHOUR=${hours};BYMINUTE=0,30;COUNT=100000` });
  const next = at('2026-09-01T00:00:00Z');
  const consumed = (next - at('2021-01-01T00:00:00Z')) / 1800000;
  db.prepare('UPDATE schedules SET next_due_at = ? WHERE id = ?').run(new Date(next).toISOString(), schedule.id);
  store.checkpoint(schedule, next, consumed);
  store = new SqliteTaskStore(db, tree, { now });
  scheduler = new Scheduler({ db, store, inbox, tree, now, timers: fakeTimers, onError: e => errors.push(e) });
  time = next;
  const start = performance.now();
  scheduler.tick();
  expect(performance.now() - start, 'one due occurrence does not replay years of counted history').toBeLessThan(300);
  expect(runs(), 'the one due occurrence fires').toHaveLength(1);
  expect(errors, 'checkpoint resumed successfully').toEqual([]);
});
