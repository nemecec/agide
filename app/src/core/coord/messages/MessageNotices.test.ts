import { expect, it, vi } from 'vitest';
import type { Notice, NoticeDelivery } from '../../inbox/delivery/types';
import { FakeClock } from '../fakes';
import { MessageNotices } from './MessageNotices';

function setup() {
  const clock = new FakeClock();
  const queued = new Map<string, Notice>();
  const enqueue = vi.fn((notice: Notice) => { queued.set(notice.recordId, notice); });
  const delivery: NoticeDelivery = { enqueue, cancel: id => { queued.delete(id); }, takeContext: () => [], flush() {}, retry() {} };
  const notices = new MessageNotices({ clock, delivery, unreadCount: () => 1 });
  return { clock, queued, enqueue, notices };
}

it('disposal cancels queued notices as well as retry timers', () => {
  const h = setup();
  h.notices.notify('queued');
  h.notices.notify('failed');
  [...h.queued.values()].find(notice => notice.sessionId === 'failed')!.onDelivered('failed');
  expect(h.clock.pending, 'a failed delivery schedules a retry').toBe(1);
  h.notices.dispose();
  expect(h.queued.size, 'no notice survives disposal').toBe(0);
  expect(h.clock.pending, 'no retry survives disposal').toBe(0);
});

it('a new message replaces a failed delivery retry without leaving a timer', async () => {
  const h = setup();
  h.notices.notify('session');
  [...h.queued.values()][0]!.onDelivered('failed');
  h.notices.notify('session');
  expect(h.clock.pending, 'the fresh notice cancels the old retry').toBe(0);
  await h.clock.advance(60 * 60_000);
  expect(h.enqueue, 'only the original and the fresh notice are queued').toHaveBeenCalledTimes(2);
  h.notices.dispose();
});
