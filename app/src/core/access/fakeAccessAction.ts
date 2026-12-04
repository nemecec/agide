import { AccessRefusal, type AccessAction, type AccessActionHandler, type AccessDetail, type AccessDenyReason, type AccessScope } from './types';

/** What a test sets on a fake action. Plain data, so an end-to-end test can pass it into the main process. */
export interface FakeAccessOptions {
  readonly detail?: AccessDetail;
  readonly offered?: readonly AccessScope[];
  /** `perform` throws this refusal. */
  readonly refuse?: { readonly reason: Exclude<AccessDenyReason, 'user'>; readonly message: string };
}

/** What the broker asked of a fake action, by request id and target id. */
export interface FakeAccessLog {
  readonly performed: string[];
  readonly always: string[];
  readonly ended: string[];
}

export interface FakeAccessAction {
  readonly handler: AccessActionHandler<{ readonly fake: AccessAction; readonly requestId: string }>;
  readonly log: FakeAccessLog;
  /** Changes the detail, the offered scopes or the refusal for the next calls. */
  set(options: FakeAccessOptions): void;
}

/** A stand-in owner of an access action for tests: it answers a fixed detail and records each perform, "always" and end. */
export function createFakeAccessAction(action: AccessAction, initial: FakeAccessOptions = {}): FakeAccessAction {
  let options: FakeAccessOptions = initial;
  const log: FakeAccessLog = { performed: [], always: [], ended: [] };
  return {
    log,
    set: (next) => {
      options = { ...options, ...next };
    },
    handler: {
      action,
      offered: () => options.offered ?? ['once', 'session', 'always'],
      detail: () => Promise.resolve(options.detail ?? { targetTitle: 'Fake target' }),
      perform: (request) => {
        log.performed.push(request.requestId);
        if (options.refuse !== undefined) return Promise.reject(new AccessRefusal(options.refuse.reason, options.refuse.message));
        return Promise.resolve({ fake: action, requestId: request.requestId });
      },
      applyAlways: (target) => void log.always.push(target.id),
      ended: (request) => void log.ended.push(request.requestId),
    },
  };
}
