import type { Unsubscribe } from '../events/EventBus';
import type { SessionId } from '../session/types';
import type { AccessAction, AccessGrant } from './types';

/**
 * The session grants of access requests (0043 section 4.10), in memory as the site grants of the browser: an allow of
 * "for this session" or the quiet deny after a denied read or removal. A grant is keyed by session, action and target;
 * it ends at the exit of its session, at "Revoke", when its target is removed and when the app quits.
 */
export class AccessGrants {
  private readonly list: AccessGrant[] = [];
  private readonly listeners = new Set<(sessionId: SessionId) => void>();

  find(sessionId: SessionId, action: AccessAction, targetId: string): AccessGrant | undefined {
    return this.list.find((grant) => grant.sessionId === sessionId && grant.action === action && grant.target.id === targetId);
  }

  /** Replaces a grant of the same key, so a key holds one effect. */
  add(grant: AccessGrant): void {
    const index = this.indexOf(grant.sessionId, grant.action, grant.target.id);
    if (index >= 0) this.list.splice(index, 1);
    this.list.push(grant);
    this.notify(grant.sessionId);
  }

  all(sessionId?: SessionId): readonly AccessGrant[] {
    return this.list.filter((grant) => sessionId === undefined || grant.sessionId === sessionId);
  }

  /** Returns whether a grant ended. */
  revoke(sessionId: SessionId, action: AccessAction, targetId: string): boolean {
    const index = this.indexOf(sessionId, action, targetId);
    if (index < 0) return false;
    this.list.splice(index, 1);
    this.notify(sessionId);
    return true;
  }

  endSession(sessionId: SessionId): void {
    this.removeWhere((grant) => grant.sessionId === sessionId);
  }

  endTarget(targetId: string): void {
    this.removeWhere((grant) => grant.target.id === targetId);
  }

  subscribe(listener: (sessionId: SessionId) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private removeWhere(predicate: (grant: AccessGrant) => boolean): void {
    const sessions = new Set<SessionId>();
    for (let index = this.list.length - 1; index >= 0; index -= 1) {
      const grant = this.list[index];
      if (grant !== undefined && predicate(grant)) {
        this.list.splice(index, 1);
        sessions.add(grant.sessionId);
      }
    }
    for (const sessionId of sessions) this.notify(sessionId);
  }

  private indexOf(sessionId: SessionId, action: AccessAction, targetId: string): number {
    return this.list.findIndex((grant) => grant.sessionId === sessionId && grant.action === action && grant.target.id === targetId);
  }

  private notify(sessionId: SessionId): void {
    for (const listener of [...this.listeners]) listener(sessionId);
  }
}
