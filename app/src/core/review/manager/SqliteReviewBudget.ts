import type { Database } from '../../store/Store';
import { MIN_RESERVATION_USD } from '../../swarm/budget';
import type { SwarmId } from '../../swarm/types';
import { RUN_FAILURES, RUN_STATES } from '../schemas';
import { nameUnreadable } from '../store/storedData';
import type { ReviewBudget, ReviewQuote } from '../types';

export interface SqliteReviewBudgetOptions {
  readonly db: Database;
  /** The review pot of the swarm in USD: its total budget times its `reviewShare`. */
  readonly potUsd: (swarmId: SwarmId) => number;
  /** The daily limit that applies to the swarm: the profile's, lowered by the swarm's policy. */
  readonly dailyUsd: (swarmId: SwarmId) => number;
  /** The profile's local date as `YYYY-MM-DD`. */
  readonly dayOf: (at: Date) => string;
  readonly now?: () => Date;
}

interface DayRow {
  reserved_usd: number;
  reported_usd: number;
}

/**
 * The review budget (0040 section 16): the swarm's review pot and the day's allowance. The pot is read from the
 * reviewer runs the store holds, so it survives a restart: a run counts its reservation until it settles, also after
 * its report, and its reported cost from then on. A run that ended with the app, or that reported and has no cost,
 * keeps its reservation. The day's totals are in `review_spend`, with the reservation of every run that has not settled.
 */
export class SqliteReviewBudget implements ReviewBudget {
  private readonly open = new Map<string, { readonly day: string; readonly usd: number; readonly swarmId: string }>();
  /** What each amount that cannot be read counts as, by run and day. */
  private readonly damaged = new Map<string, number>();
  /** The totals of a day whose row cannot be read: the row keeps its values. */
  private readonly dayChanges = new Map<string, DayRow>();
  private readonly now: () => Date;

  constructor(private readonly options: SqliteReviewBudgetOptions) {
    this.now = options.now ?? (() => new Date());
  }

  reserve(swarmId: SwarmId, runId: string, usdPerRun: number): ReviewQuote {
    const usd = Math.min(usdPerRun, this.options.potUsd(swarmId) - this.potSpent(swarmId));
    if (!Number.isFinite(usd) || usd < MIN_RESERVATION_USD) return { ok: false, why: 'pot' };
    const day = this.options.dayOf(this.now());
    const row = this.day(day, this.options.dailyUsd(swarmId));
    if (row.reserved_usd + row.reported_usd + usd > this.options.dailyUsd(swarmId) + 1e-9) return { ok: false, why: 'daily' };
    this.addToDay(day, usd, 0);
    this.open.set(runId, { day, usd, swarmId });
    return { ok: true, usd };
  }

  settle(runId: string, reportedUsd: number): void {
    const held = this.open.get(runId) ?? this.fromRun(runId);
    this.open.delete(runId);
    if (held === undefined) return;
    this.addToDay(held.day, -held.usd, reportedUsd, this.options.dailyUsd(held.swarmId));
  }

  /** What the swarm's runs hold of its pot. */
  potSpent(swarmId: SwarmId): number {
    const rows = this.options.db
      .prepare(
        `SELECT r.id, r.state, r.failure, r.reserved_usd AS reserved, r.reported_usd AS reported, CASE WHEN r.state IN ('queued', 'running') OR (r.reported_usd = 0 AND (r.failure = 'app-exit' OR r.state = 'reported')) THEN r.reserved_usd ELSE r.reported_usd END AS spent
         FROM review_runs r JOIN review_changesets c ON c.id = r.changeset_id WHERE c.swarm_id = ?`,
      )
      .all(swarmId) as unknown as readonly { readonly id: string; readonly state: string; readonly failure: string | null; readonly reserved: number; readonly reported: number; readonly spent: number }[];
    return rows.reduce((sum, row) => {
      const readable = STATES.includes(row.state) && (row.failure === null || FAILURES.includes(row.failure)) && money(row.reserved) && money(row.reported);
      if (!readable) return sum + this.charge(`run:${row.id}`, this.options.potUsd(swarmId), row.id);
      return sum + (this.open.has(row.id) ? row.reserved : row.spent);
    }, 0);
  }

  /** The day's reserved and reported amounts. */
  spentOn(day: string): { readonly reservedUsd: number; readonly reportedUsd: number } {
    const row = this.day(day);
    return { reservedUsd: row.reserved_usd, reportedUsd: row.reported_usd };
  }

  /** A reservation made before a restart: the run row has its amount and the day it was queued. */
  private fromRun(runId: string): { readonly day: string; readonly usd: number; readonly swarmId: string } | undefined {
    const row = this.options.db.prepare("SELECT r.reserved_usd, r.queued_at, c.swarm_id FROM review_runs r JOIN review_changesets c ON c.id = r.changeset_id WHERE r.id = ?").get(runId) as { reserved_usd: number; queued_at: string; swarm_id: string } | undefined;
    if (row === undefined) return undefined;
    if (!money(row.reserved_usd) || !Number.isFinite(Date.parse(row.queued_at))) {
      nameUnreadable(runId);
      return undefined;
    }
    return { day: this.options.dayOf(new Date(row.queued_at)), usd: row.reserved_usd, swarmId: row.swarm_id };
  }

  /** An amount that cannot be read counts as the whole limit of the first question about it, so the user can raise the limit above it. */
  private charge(key: string, limit: number, id: string): number {
    const held = this.damaged.get(key);
    if (held !== undefined) return held;
    nameUnreadable(id);
    const charge = Number.isFinite(limit) && limit >= 0 ? limit : Number.MAX_VALUE;
    this.damaged.set(key, charge);
    return charge;
  }

  private day(day: string, limit?: number): DayRow {
    const changed = this.dayChanges.get(day);
    if (changed !== undefined) return changed;
    const row = this.options.db.prepare('SELECT reserved_usd, reported_usd FROM review_spend WHERE day = ?').get(day) as DayRow | undefined;
    if (row === undefined) return { reserved_usd: 0, reported_usd: 0 };
    if (money(row.reserved_usd) && money(row.reported_usd)) return row;
    const charge = limit === undefined ? (this.damaged.get(`day:${day}`) ?? Number.MAX_VALUE) : this.charge(`day:${day}`, limit, day);
    return { reserved_usd: money(row.reserved_usd) ? row.reserved_usd : charge, reported_usd: money(row.reported_usd) ? row.reported_usd : charge };
  }

  private addToDay(day: string, reservedDelta: number, reportedDelta: number, limit?: number): void {
    const current = this.day(day, limit);
    const raw = this.options.db.prepare('SELECT reserved_usd, reported_usd FROM review_spend WHERE day = ?').get(day) as DayRow | undefined;
    if (raw !== undefined && (!money(raw.reserved_usd) || !money(raw.reported_usd))) {
      const floor = this.damaged.get(`day:${day}`) ?? Number.MAX_VALUE;
      this.dayChanges.set(day, { reserved_usd: Math.max(money(raw.reserved_usd) ? 0 : floor, current.reserved_usd + reservedDelta), reported_usd: Math.max(money(raw.reported_usd) ? 0 : floor, current.reported_usd + reportedDelta) });
      return;
    }
    this.options.db
      .prepare(
        `INSERT INTO review_spend (day, reserved_usd, reported_usd) VALUES (?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET reserved_usd = excluded.reserved_usd, reported_usd = excluded.reported_usd`,
      )
      .run(day, Math.max(0, current.reserved_usd + reservedDelta), Math.max(0, current.reported_usd + reportedDelta));
  }
}

const STATES: readonly string[] = RUN_STATES;
const FAILURES: readonly string[] = RUN_FAILURES;

function money(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
