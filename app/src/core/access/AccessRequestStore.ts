import type { SessionId } from '../session/types';
import { migrate, type Database } from '../store/index';
import { ACCESS_MODULE, accessMigrations } from './accessMigrations';
import {
  accessPathOf,
  ACCESS_MESSAGE_MAX_CHARS,
  type AccessAction,
  type AccessCallState,
  type AccessDelivery,
  type AccessDenyReason,
  type AccessRequestRecord,
  type AccessScope,
  type AccessState,
  type AccessTargetKind,
} from './types';

interface Row {
  item_id: string;
  session_id: string;
  action: AccessAction;
  target_kind: AccessTargetKind;
  target_id: string;
  target_path: string;
  target_node_id: string;
  input: string;
  offered: string;
  call_state: AccessCallState;
  state: AccessState;
  scope: AccessScope | null;
  reason: AccessDenyReason | null;
  message: string | null;
  performed: number;
  delivery: AccessDelivery;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
}

function toRecord(row: Row): AccessRequestRecord {
  return {
    requestId: row.item_id,
    sessionId: row.session_id,
    action: row.action,
    target: { kind: row.target_kind, id: row.target_id, nodeId: row.target_node_id, ...(row.target_kind === 'mount' ? { path: row.target_path } : {}) },
    input: JSON.parse(row.input) as Record<string, unknown>,
    offered: JSON.parse(row.offered) as AccessScope[],
    state: row.state,
    ...(row.scope === null ? {} : { scope: row.scope }),
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(row.message === null ? {} : { message: row.message }),
    performed: row.performed === 1,
    callState: row.call_state,
    delivery: row.delivery,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
  };
}

/** The end of a request: its state and the decision fields that go with it. */
export interface Outcome {
  readonly state: Exclude<AccessState, 'pending'>;
  readonly scope?: AccessScope;
  /** Whether the action ran; without it the row keeps what it holds. */
  readonly performed?: boolean;
  readonly reason?: AccessDenyReason;
  readonly message?: string;
  readonly decidedAt: string;
}

/** The `access_requests` table of module `access`: one row per request, keyed by its inbox item. */
export class AccessRequestStore {
  constructor(private readonly db: Database) {
    migrate(db, ACCESS_MODULE, accessMigrations);
  }

  insert(record: AccessRequestRecord): void {
    this.db
      .prepare(
        `INSERT INTO access_requests (item_id, session_id, action, target_kind, target_id, target_path, target_node_id, input, offered,
           call_state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.requestId,
        record.sessionId,
        record.action,
        record.target.kind,
        record.target.id,
        accessPathOf(record.target),
        record.target.nodeId,
        JSON.stringify(record.input),
        JSON.stringify(record.offered),
        record.callState,
        record.createdAt,
        record.expiresAt,
      );
  }

  get(requestId: string): AccessRequestRecord | undefined {
    const row = this.db.prepare('SELECT * FROM access_requests WHERE item_id = ?').get(requestId) as Row | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  /** The open request of the session for the action, the target and the path, which a new call joins. */
  findOpen(sessionId: SessionId, action: AccessAction, targetId: string, path: string, canJoin?: (record: AccessRequestRecord) => boolean): AccessRequestRecord | undefined {
    const rows = this.db
      .prepare("SELECT * FROM access_requests WHERE session_id = ? AND action = ? AND target_id = ? AND target_path = ? AND state = 'pending' ORDER BY created_at")
      .all(sessionId, action, targetId, path) as unknown as Row[];
    return rows.map(toRecord).find((record) => canJoin?.(record) ?? true);
  }

  countOpen(sessionId: SessionId): number {
    return (this.db.prepare("SELECT count(*) AS n FROM access_requests WHERE session_id = ? AND state = 'pending'").get(sessionId) as { n: number }).n;
  }

  /** Requests of the session created after the time, whatever their state. */
  countSince(sessionId: SessionId, since: string): number {
    return (this.db.prepare('SELECT count(*) AS n FROM access_requests WHERE session_id = ? AND created_at > ?').get(sessionId, since) as { n: number }).n;
  }

  /** Open requests in order of age; a target id matches the requests of every path of a mount. */
  pending(filter: { readonly sessionId?: SessionId; readonly targetId?: string; readonly action?: AccessAction } = {}): AccessRequestRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM access_requests WHERE state = 'pending' AND (?1 IS NULL OR session_id = ?1) AND (?2 IS NULL OR target_id = ?2) AND (?3 IS NULL OR action = ?3) ORDER BY created_at")
      .all(filter.sessionId ?? null, filter.targetId ?? null, filter.action ?? null) as unknown as Row[];
    return rows.map(toRecord);
  }

  /** Allowed reads whose content has not been fetched. */
  unread(): AccessRequestRecord[] {
    return (this.db.prepare("SELECT * FROM access_requests WHERE state = 'allowed' AND performed = 0 AND action IN ('note.read', 'mount.read')").all() as unknown as Row[]).map(toRecord);
  }

  /** Ended requests, of one session or of all, that no session has heard of: their notices wait in the planner, or their session ended them itself. */
  undelivered(sessionId?: SessionId): AccessRequestRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM access_requests WHERE state <> 'pending' AND delivery = 'none' AND (?1 IS NULL OR session_id = ?1) ORDER BY decided_at")
      .all(sessionId ?? null) as unknown as Row[];
    return rows.map(toRecord);
  }

  /**
   * Ends a request that is in the state `from`: a pending one, or an allowed read whose run refused. Returns false when the
   * request had left that state, so two ends of one request never both apply.
   */
  finish(requestId: string, outcome: Outcome, from: 'pending' | 'allowed' = 'pending'): boolean {
    const message = outcome.message === undefined ? null : [...outcome.message].slice(0, ACCESS_MESSAGE_MAX_CHARS).join('');
    const result = this.db
      .prepare("UPDATE access_requests SET state = ?, scope = ?, performed = ifnull(?, performed), reason = ?, message = ?, decided_at = ? WHERE item_id = ? AND state = ? AND (state = 'pending' OR performed = 0)")
      .run(outcome.state, outcome.scope ?? null, outcome.performed === undefined ? null : Number(outcome.performed), outcome.reason ?? null, message, outcome.decidedAt, requestId, from);
    return Number(result.changes) > 0;
  }

  setCallState(requestId: string, callState: AccessCallState): void {
    this.db.prepare('UPDATE access_requests SET call_state = ? WHERE item_id = ?').run(callState, requestId);
  }

  setDelivery(requestId: string, delivery: AccessDelivery): void {
    this.db.prepare('UPDATE access_requests SET delivery = ? WHERE item_id = ?').run(delivery, requestId);
  }

  setPerformed(requestId: string, performed: boolean): void {
    this.db.prepare('UPDATE access_requests SET performed = ? WHERE item_id = ?').run(performed ? 1 : 0, requestId);
  }
}
