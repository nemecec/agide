import type { InboxService } from './types';

/** These requests have no responder after the process that posted them ends. */
export function expireProcessQuestions(inbox: Pick<InboxService, 'list' | 'resolve'>): void {
  for (const item of inbox.list({ states: ['new', 'seen', 'snoozed'] })) {
    if (item.source === 'app' && (item.origin === 'tasks:trust' || item.origin === 'browser:approval')) inbox.resolve(item.id, 'expired');
  }
}
