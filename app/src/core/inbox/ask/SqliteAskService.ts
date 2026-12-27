import { z } from 'zod';
import { storedJson } from '../../coord/storedJson';
import type { Caller } from '../../commands/types';
import type { SessionId } from '../../session/types';
import { DamagedRows } from '../../store/DamagedRows';
import type { Database } from '../../store/index';
import {
  ASK_ITEM_ORIGIN,
  ASK_OPEN_PER_SESSION,
  ASK_RETURN_MARGIN_MS,
  askContextLine,
  askNoticeLine,
  AskError,
  type AskCallState,
  type AskDelivery,
  type AskEvent,
  type AskRecord,
  type AskService,
  type InboxAskInput,
  type InboxAskResult,
  type InboxAskResultValue,
} from '../askTypes';
import type { NoticeDelivery, NoticeDeliveryKind } from '../delivery/types';
import { cleanLine } from '../text';
import type { InboxService } from '../types';

export interface SqliteAskServiceOptions {
  /** The app database; the inbox module's migration 2 created `inbox_asks`. */
  readonly db: Database;
  readonly inbox: InboxService;
  readonly delivery: NoticeDelivery;
  readonly now?: () => Date;
}

interface Row {
  item_id: string;
  session_id: string;
  options: string;
  allow_free_text: number;
  wait: number;
  timeout_at: string;
  call_state: AskCallState;
  answer_choice: string | null;
  answer_text: string | null;
  answered_at: string | null;
  delivery: AskDelivery;
  delivered_at: string | null;
  tool_use_id: string | null;
}

interface Waiter {
  settle(result: InboxAskResult, state: AskCallState): void;
}

type Answer = { readonly choice?: string; readonly text?: string; readonly answeredAt: string };

const LATER_NOTE = 'The user has not answered yet. You will be told when they do; read the answer with inbox_ask_result.';
const QUEUED_NOTE = 'The question is in the inbox. Read the answer with inbox_ask_result.';
const ENDED_NOTE = 'The session ended.';

/**
 * `AskService` on the `inbox_asks` table (0043 section 4.4). The row keeps the question's options, the call state, the
 * answer and how it reached the session; the open call itself is a promise in this process, so a call that waited
 * when the app stopped is `closed` at the next start and its answer goes through the notice. An ask is open while its
 * item is open and unanswered; an item resolved without an answer (the user withdrew or dismissed it) ends the ask.
 * The item's payload carries a copy of the delivery (`delivery`), so the card of a done or reopened item shows how far
 * the answer got and offers no second answer. The items of a closed session carry the mark `sessionClosed`, which
 * outlives a restart: an answer to such a question fails at once, and the card says that no agent will read it.
 */
export class SqliteAskService implements AskService {
  private readonly waiters = new Map<string, Waiter>();
  private readonly listeners = new Set<(event: AskEvent) => void>();
  private readonly now: () => Date;
  private readonly off: () => void;
  private readonly damaged = new DamagedRows('Ignoring invalid inbox ask');

  constructor(private readonly options: SqliteAskServiceOptions) {
    this.now = options.now ?? (() => new Date());
    options.inbox.atomically(() => {
      // An answer stored as given to a call that was still open when the app stopped did not reach the agent.
      const waiting = options.db.prepare("SELECT * FROM inbox_asks WHERE call_state = 'waiting'").all() as unknown as Row[];
      for (const row of waiting) {
        if (!this.readable(row)) continue;
        options.db.prepare("UPDATE inbox_asks SET call_state = 'closed' WHERE item_id = ?").run(row.item_id);
        if (row.delivery !== 'in_call') continue;
        options.db.prepare("UPDATE inbox_asks SET delivery = 'queued', delivered_at = NULL WHERE item_id = ?").run(row.item_id);
        this.mirror(row.item_id, 'queued');
      }
      const orphans = options.db.prepare("SELECT id FROM inbox_items WHERE origin = ? AND state <> 'done' AND id NOT IN (SELECT item_id FROM inbox_asks)").all(ASK_ITEM_ORIGIN) as { id: string }[];
      for (const { id } of orphans) if (options.inbox.get(id) !== undefined) options.inbox.resolve(id, 'superseded');
    });
    this.off = options.inbox.subscribe((event) => {
      if (event.type !== 'inbox.item_changed' || event.change !== 'resolved' || event.item.origin !== ASK_ITEM_ORIGIN) return;
      if (event.item.resolution === 'answered') return;
      const row = this.row(event.item.id);
      if (row !== undefined && row.answered_at === null) this.withdrawn(row);
    });
  }

  dispose(): void {
    this.off();
    for (const [askId, waiter] of [...this.waiters]) waiter.settle({ status: 'timeout', askId, note: ENDED_NOTE }, 'closed');
  }

  ask(caller: Caller & { kind: 'mcp' }, input: InboxAskInput, signal: AbortSignal): Promise<InboxAskResult> {
    if (this.openCount(caller.sessionId) >= ASK_OPEN_PER_SESSION) {
      return Promise.reject(new AskError('limit_reached', `at most ${ASK_OPEN_PER_SESSION} questions of a session stay open`));
    }
    const options = input.options.map((option) => ({ id: option.id, label: cleanLine(option.label) || option.id }));
    const allowFreeText = input.allowFreeText ?? options.length === 0;
    const timeoutMs = input.timeoutSeconds * 1000;
    const askId = this.options.inbox.atomically(() => {
      const { item } = this.options.inbox.post({
        folderId: caller.folderId,
        kind: 'input',
        urgency: 'high',
        source: 'agent',
        origin: ASK_ITEM_ORIGIN,
        sessionId: caller.sessionId,
        message: input.question,
        ...(input.details === undefined ? {} : { details: input.details }),
        ...(input.link?.nodeId === undefined ? {} : { linkNodeId: input.link.nodeId }),
        ...(input.link?.url === undefined ? {} : { linkAnchor: { url: input.link.url } }),
        textAuthor: 'agent',
        payload: { options, allowFreeText },
      });
      this.options.db
        .prepare(
          `INSERT INTO inbox_asks (item_id, session_id, options, allow_free_text, wait, timeout_at, call_state, tool_use_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          item.id,
          caller.sessionId,
          JSON.stringify(options),
          allowFreeText ? 1 : 0,
          input.wait ? 1 : 0,
          new Date(this.now().getTime() + timeoutMs).toISOString(),
          input.wait ? 'waiting' : 'returned',
          input.toolUseId ?? null,
        );
      return item.id;
    });
    this.emit(askId);
    if (!input.wait) return Promise.resolve({ status: 'queued', askId, note: QUEUED_NOTE });
    return new Promise((resolve) => {
      const finish = (result: InboxAskResult, state: AskCallState): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.waiters.delete(askId);
        resolve(result);
        try {
          if (this.row(askId) !== undefined) this.options.db.prepare("UPDATE inbox_asks SET call_state = ? WHERE item_id = ? AND call_state = 'waiting'").run(state, askId);
          this.emit(askId);
        } catch (error) {
          console.warn('Could not store the question call state.', error);
        }
      };
      const onAbort = (): void => finish({ status: 'timeout', askId, note: LATER_NOTE }, 'closed');
      const timer = setTimeout(() => finish({ status: 'timeout', askId, note: LATER_NOTE }, 'timed_out'), Math.max(0, timeoutMs - ASK_RETURN_MARGIN_MS));
      this.waiters.set(askId, { settle: finish });
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  answer(askId: string, answer: { choice?: string; text?: string }): AskRecord {
    const row = this.require(askId);
    if (row.answered_at !== null || !this.itemOpen(askId)) throw new AskError('invalid_state', 'the question is already answered or withdrawn');
    if (answer.choice === undefined && answer.text === undefined) throw new AskError('invalid', 'an answer needs a choice or text');
    const options = parseOptions(row.options)!;
    if (answer.choice !== undefined && !options.some((option) => option.id === answer.choice)) throw new AskError('invalid', `${answer.choice} is not an option of this question`);
    if (answer.text !== undefined && row.allow_free_text !== 1) throw new AskError('invalid', 'this question takes no free text');
    const answeredAt = this.now().toISOString();
    const waiter = this.waiters.get(askId);
    // The answer and its delivery are one write: no delivery run in between sees an answer of an open call as
    // undelivered. The item carries the delivery before it resolves, so the card of the done item can show it.
    const delivery: AskDelivery = waiter === undefined ? 'queued' : 'in_call';
    this.options.inbox.atomically(() => {
      this.options.db
        .prepare('UPDATE inbox_asks SET answer_choice = ?, answer_text = ?, answered_at = ?, delivery = ?, delivered_at = ? WHERE item_id = ?')
        .run(answer.choice ?? null, answer.text ?? null, answeredAt, delivery, waiter === undefined ? null : answeredAt, askId);
      this.mirror(askId, delivery);
      this.options.inbox.resolve(askId, 'answered');
    });
    const stored = this.require(askId);
    if (waiter !== undefined) {
      waiter.settle({ status: 'answered', askId, ...answerOf(stored) }, 'returned');
    } else {
      this.emit(askId);
      this.announce(stored);
    }
    return this.record(this.require(askId));
  }

  withdraw(askId: string): AskRecord {
    const row = this.require(askId);
    if (row.answered_at !== null || !this.itemOpen(askId)) throw new AskError('invalid_state', 'the question is already answered or withdrawn');
    this.options.inbox.resolve(askId, 'dismissed');
    return this.record(this.require(askId));
  }

  result(caller: Caller & { kind: 'mcp' }, askId: string): InboxAskResultValue {
    const row = this.row(askId);
    if (row === undefined || row.session_id !== caller.sessionId) throw new AskError('not_found', `no question ${askId}`);
    if (row.answered_at !== null) {
      this.options.delivery.cancel(askId);
      if (row.delivery !== 'read') this.setDelivery(askId, 'read');
      return { status: 'answered', askId, ...answerOf(row) };
    }
    return this.itemOpen(askId) ? { status: 'pending', askId } : { status: 'cancelled', askId };
  }

  takeForContext(sessionId: SessionId): AskRecord[] {
    const rows = this.options.db.prepare("SELECT * FROM inbox_asks WHERE session_id = ? AND delivery = 'queued'").all(sessionId) as unknown as Row[];
    return rows.filter((row) => this.readable(row) && row.answered_at !== null).map((row) => {
      this.options.delivery.cancel(row.item_id);
      this.setDelivery(row.item_id, 'context');
      return this.record(this.require(row.item_id));
    });
  }

  deliverPending(sessionId: SessionId): void {
    const sessionRows = this.options.db.prepare('SELECT * FROM inbox_asks WHERE session_id = ?').all(sessionId) as unknown as Row[];
    for (const row of sessionRows) if (!this.readable(row)) this.options.delivery.cancel(row.item_id);
    this.options.delivery.flush(sessionId);
    const rows = this.options.db
      .prepare(
        `SELECT * FROM inbox_asks WHERE session_id = ? AND answered_at IS NOT NULL AND delivery IN ('none', 'queued')
           ORDER BY answered_at`,
      )
      .all(sessionId) as unknown as Row[];
    for (const row of rows) if (this.readable(row)) this.announce(row);
  }

  sessionEnded(sessionId: SessionId): void {
    for (const [askId, waiter] of [...this.waiters]) {
      if (this.row(askId)?.session_id === sessionId) waiter.settle({ status: 'timeout', askId, note: ENDED_NOTE }, 'closed');
    }
  }

  /**
   * The session was closed and forgotten: it never runs again. Its items get the mark `sessionClosed`, its open
   * questions are withdrawn (`superseded`), its queued answers can no longer be delivered, and an answer to one of its
   * questions that the user reopens fails at once. Each answer that the agent did not take tells its card.
   */
  sessionClosed(sessionId: SessionId): void {
    this.sessionEnded(sessionId);
    const rows = this.options.db.prepare('SELECT * FROM inbox_asks WHERE session_id = ?').all(sessionId) as unknown as Row[];
    for (const row of rows) {
      const askId = row.item_id;
      const readable = this.readable(row);
      if (!readable) this.options.delivery.cancel(askId);
      if (this.options.inbox.get(askId) === undefined) continue;
      this.options.db.prepare("UPDATE inbox_items SET payload = json_set(COALESCE(payload, '{}'), '$.sessionClosed', json('true')) WHERE id = ?").run(askId);
      if (this.itemOpen(askId)) this.options.inbox.resolve(askId, 'superseded');
      if (!readable) continue;
      if (row.answered_at !== null && (row.delivery === 'none' || row.delivery === 'queued')) {
        this.options.delivery.cancel(askId);
        this.setDelivery(askId, 'failed');
      } else if (row.answered_at !== null && !['context', 'in_call', 'read'].includes(row.delivery)) this.emit(askId);
    }
  }

  get(askId: string): AskRecord | undefined {
    const row = this.row(askId);
    return row === undefined ? undefined : this.record(row);
  }

  subscribe(listener: (event: AskEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private announce(row: Row): void {
    const askId = row.item_id;
    if (this.sessionWasClosed(askId)) {
      this.setDelivery(askId, 'failed');
      return;
    }
    if (row.delivery !== 'queued') this.setDelivery(askId, 'queued');
    this.options.delivery.enqueue({
      recordId: askId,
      source: 'ask',
      sessionId: row.session_id,
      noticeLine: askNoticeLine(askId),
      contextLine: askContextLine({ askId, answer: answerOf(row) }),
      onDelivered: (delivery: NoticeDeliveryKind) => {
        if (this.row(askId)?.delivery === 'queued') this.setDelivery(askId, delivery);
      },
    });
  }

  private withdrawn(row: Row): void {
    this.options.delivery.cancel(row.item_id);
    const waiter = this.waiters.get(row.item_id);
    if (waiter !== undefined) waiter.settle({ status: 'dismissed', askId: row.item_id }, 'returned');
    else this.emit(row.item_id);
  }

  private setDelivery(askId: string, delivery: AskDelivery): void {
    const at = delivery === 'queued' || delivery === 'failed' ? null : this.now().toISOString();
    this.options.db.prepare('UPDATE inbox_asks SET delivery = ?, delivered_at = ? WHERE item_id = ?').run(delivery, at, askId);
    this.mirror(askId, delivery);
    this.emit(askId);
  }

  /** Copies the delivery into the payload of the ask's item, which is all the card of the item reads. */
  private mirror(askId: string, delivery: AskDelivery): void {
    this.options.db.prepare("UPDATE inbox_items SET payload = json_set(COALESCE(payload, '{}'), '$.delivery', ?) WHERE id = ?").run(delivery, askId);
  }

  private sessionWasClosed(askId: string): boolean {
    return (this.options.inbox.get(askId)?.payload as { sessionClosed?: unknown } | undefined)?.sessionClosed === true;
  }

  private openCount(sessionId: SessionId): number {
    const row = this.options.db
      .prepare(
        `SELECT count(*) AS open FROM inbox_asks a JOIN inbox_items i ON i.id = a.item_id
         WHERE a.session_id = ? AND a.answered_at IS NULL AND i.state <> 'done'`,
      )
      .get(sessionId) as { open: number };
    return row.open;
  }

  private itemOpen(askId: string): boolean {
    const item = this.options.inbox.get(askId);
    return item !== undefined && item.state !== 'done';
  }

  private row(askId: string): Row | undefined {
    const row = this.options.db.prepare('SELECT * FROM inbox_asks WHERE item_id = ?').get(askId) as Row | undefined;
    return row !== undefined && this.readable(row) ? row : undefined;
  }

  private readable(row: Row): boolean {
    const options = parseOptions(row.options);
    const answerValid = row.answered_at === null
      ? row.answer_choice === null && row.answer_text === null && row.delivery === 'none'
      : (row.answer_choice !== null || row.answer_text !== null)
        && (row.answer_choice === null || options?.some((option) => option.id === row.answer_choice) === true)
        && (row.answer_text === null || row.allow_free_text === 1);
    if (options !== undefined && rowSchema.safeParse(row).success && answerValid && this.options.inbox.get(row.item_id) !== undefined) return true;
    this.damaged.name(row.item_id);
    return false;
  }

  private require(askId: string): Row {
    const row = this.row(askId);
    if (row === undefined) throw new AskError('not_found', `no question ${askId}`);
    return row;
  }

  private emit(askId: string): void {
    const row = this.row(askId);
    if (row === undefined) return;
    const event: AskEvent = { type: 'inbox.ask_changed', askId, callState: row.call_state, delivery: row.delivery };
    for (const listener of [...this.listeners]) listener(event);
  }

  private record(row: Row): AskRecord {
    const answer = row.answered_at === null ? undefined : answerOf(row);
    return {
      askId: row.item_id,
      sessionId: row.session_id,
      options: parseOptions(row.options)!,
      allowFreeText: row.allow_free_text === 1,
      wait: row.wait === 1,
      timeoutAt: row.timeout_at,
      callState: row.call_state,
      ...(answer === undefined ? {} : { answer }),
      delivery: row.delivery,
      ...(row.tool_use_id === null ? {} : { toolUseId: row.tool_use_id }),
    };
  }
}

const optionsSchema = z.array(z.object({ id: z.string(), label: z.string() }));
const instant = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const rowSchema = z.object({
  session_id: z.string(), allow_free_text: z.union([z.literal(0), z.literal(1)]), wait: z.union([z.literal(0), z.literal(1)]),
  timeout_at: instant, call_state: z.enum(['waiting', 'returned', 'timed_out', 'closed']),
  answer_choice: z.string().nullable(), answer_text: z.string().nullable(), answered_at: instant.nullable(),
  delivery: z.enum(['none', 'in_call', 'queued', 'notice', 'stdin', 'context', 'read', 'failed']),
  delivered_at: instant.nullable(), tool_use_id: z.string().nullable(),
});
function parseOptions(text: string): { id: string; label: string }[] | undefined {
  return storedJson(optionsSchema, text);
}

function answerOf(row: Pick<Row, 'answer_choice' | 'answer_text' | 'answered_at'>): Answer {
  return {
    ...(row.answer_choice === null ? {} : { choice: row.answer_choice }),
    ...(row.answer_text === null ? {} : { text: row.answer_text }),
    answeredAt: row.answered_at ?? '',
  };
}
