import type { Unsubscribe } from '../events/EventBus';
import { createFakeAccessAction, type FakeAccessAction, type FakeAccessLog, type FakeAccessOptions } from './fakeAccessAction';
import type { AccessAction, AccessActionHandler, AccessBroker, AccessTarget } from './types';

/** The global under which hidden end-to-end runs reach the hook through `app.evaluate`. */
export const ACCESS_TEST_HOOK_KEY = '__agideAccess';

export interface RaiseInput {
  readonly sessionId: string;
  readonly folderId: string;
  readonly action: AccessAction;
  readonly target: AccessTarget;
  readonly input?: Record<string, unknown>;
  /** The call is cancelled at once: it returns `pending` and the request stays open with its call `closed`. */
  readonly cancelled?: boolean;
}

/**
 * A seam for the end-to-end tests of hidden runs: a fake action takes the place of the owner of an action (notes, mounts),
 * and a test raises a request as an agent's tool call would. Every call goes through the broker's own rules.
 */
export interface AccessTestHook {
  fake(action: AccessAction, options?: FakeAccessOptions): void;
  set(action: AccessAction, options: FakeAccessOptions): void;
  /** Gives the action back to its owner. */
  restore(action: AccessAction): void;
  log(action: AccessAction): FakeAccessLog | undefined;
  /** Starts a call; returns its index for `call`. */
  raise(input: RaiseInput): number;
  call(index: number): { readonly done: boolean; readonly value?: unknown; readonly error?: string };
}

/**
 * Wraps the broker so that the hook can take an action over from its owner and give it back. The returned broker is what
 * the owners register on; everything else passes through.
 */
export function createAccessTestHook(broker: AccessBroker): { readonly broker: AccessBroker; readonly hook: AccessTestHook } {
  const owners = new Map<AccessAction, { handler: AccessActionHandler; off: Unsubscribe }>();
  const fakes = new Map<AccessAction, { fake: FakeAccessAction; off: Unsubscribe }>();
  const calls: { done: boolean; value?: unknown; error?: string }[] = [];

  const wrapped: AccessBroker = {
    register(handler) {
      const entry = { handler, off: fakes.has(handler.action) ? () => undefined : broker.register(handler) };
      owners.set(handler.action, entry);
      return () => {
        if (owners.get(handler.action) !== entry) return;
        owners.delete(handler.action);
        entry.off();
      };
    },
    check: (...args) => broker.check(...args),
    request: (...args) => broker.request(...args),
    decide: (...args) => broker.decide(...args),
    settle: requestId => broker.settle(requestId),
    result: (...args) => broker.result(...args),
    detail: (requestId) => broker.detail(requestId),
    grants: (sessionId) => broker.grants(sessionId),
    revoke: (grant) => broker.revoke(grant),
    refresh: (requestId) => broker.refresh(requestId),
    invalidateReads: (targetId) => broker.invalidateReads(targetId),
    withdrawTarget: (targetId) => broker.withdrawTarget(targetId),
    withdrawAction: (action) => broker.withdrawAction(action),
    get: (requestId) => broker.get(requestId),
    openRequestId: (...args) => broker.openRequestId(...args),
    subscribe: (listener) => broker.subscribe(listener),
    subscribeGrants: (listener) => broker.subscribeGrants(listener),
  };

  const hook: AccessTestHook = {
    fake(action, options = {}) {
      hook.restore(action);
      const owner = owners.get(action);
      if (owner) {
        owner.off();
        owner.off = () => undefined;
      }
      const fake = createFakeAccessAction(action, options);
      fakes.set(action, { fake, off: broker.register(fake.handler) });
    },
    set(action, options) {
      fakes.get(action)?.fake.set(options);
    },
    restore(action) {
      const entry = fakes.get(action);
      if (!entry) return;
      entry.off();
      fakes.delete(action);
      const owner = owners.get(action);
      if (owner) owner.off = broker.register(owner.handler);
    },
    log: (action) => fakes.get(action)?.fake.log,
    raise(input) {
      const index = calls.length;
      const box: { done: boolean; value?: unknown; error?: string } = { done: false };
      calls.push(box);
      const controller = new AbortController();
      if (input.cancelled === true) controller.abort();
      broker
        .request({ kind: 'mcp', sessionId: input.sessionId, folderId: input.folderId }, input.action, input.target, input.input ?? {}, controller.signal)
        .then(
          (value) => Object.assign(box, { done: true, value }),
          (error: unknown) => Object.assign(box, { done: true, error: error instanceof Error ? error.message : String(error) }),
        );
      return index;
    },
    call: (index) => ({ ...(calls[index] ?? { done: false, error: `no call ${index}` }) }),
  };
  return { broker: wrapped, hook };
}
