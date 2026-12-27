import { FORECAST_SPAN_MS } from './forecast';
import { BUCKET_MS } from './RateBuffer';
import type { PlanWindowView, RankedSubject } from './types';
import { subjectKey } from './types';

export type AlertAction = 'open' | 'pause' | 'stop' | 'open-ranking' | 'pause-top' | 'pause-all-app-started';

export interface AlertSpec {
  readonly dedupeKey: string;
  readonly urgency: 'normal' | 'high';
  readonly message: string;
  readonly details: string;
  readonly actions: readonly AlertAction[];
  /** The session or agent the alert is about, when it names one. */
  readonly subject?: RankedSubject['subject'];
}

export interface AlertThresholds {
  readonly alertUsdPerMinute: number;
  readonly planThresholds: readonly number[];
  readonly windowMinutes: number;
}

export interface AlertInput {
  readonly now: number;
  readonly ranked: readonly RankedSubject[];
  readonly plan: readonly PlanWindowView[];
}

export interface AlertResult {
  readonly raise: readonly AlertSpec[];
  /** Dedupe keys whose condition has been false for a whole window. */
  readonly clear: readonly string[];
}

const FORECAST_ALERT_MINUTES = 30;

const windowLabel = (window: string): string => (window === 'five_hour' ? 'five-hour' : 'seven-day');

/**
 * Decides which usage alerts to raise (0027 section 11). It keeps when each rate condition started, so a
 * subject has to stay above the threshold for a whole window before it raises, and has to stay below for a whole
 * window before its alert clears. Plan and forecast alerts depend on the current values and the dedupe keys
 * stop repeats.
 */
export class AlertEvaluator {
  private readonly aboveSince = new Map<string, number>();
  private readonly belowSince = new Map<string, number>();
  private readonly raised = new Map<string, string>();
  /** Plan and forecast alerts by condition, with the reset of the window they are about: one alert per window, also when a session reports another reset time. */
  private readonly plans = new Map<string, { readonly dedupeKey: string; readonly resetsAt: number; falseSince?: number }>();

  private firstCheck?: number;
  private lastCheck?: number;

  constructor(private readonly thresholds: () => AlertThresholds) {}

  /** The plan and forecast alerts of an earlier run, done ones included, so that a start does not raise them again. */
  seed(dedupeKeys: readonly string[]): void {
    for (const dedupeKey of dedupeKeys) {
      const [, condition, reset] = /^usage:((?:plan:[a-z_]+:[0-9.]+)|(?:forecast:[a-z_]+)):(.+)$/.exec(dedupeKey) ?? [];
      const resetsAt = Date.parse(reset ?? '');
      if (condition !== undefined && !Number.isNaN(resetsAt) && resetsAt > (this.plans.get(condition)?.resetsAt ?? -Infinity)) this.plans.set(condition, { dedupeKey, resetsAt });
    }
  }

  /** The alert could not be posted: the next check raises it again. */
  retry(spec: AlertSpec): void {
    for (const map of [this.raised, this.plans]) for (const [key, value] of map) if ((typeof value === 'string' ? value : value.dedupeKey) === spec.dedupeKey) map.delete(key);
  }

  evaluate(input: AlertInput): AlertResult {
    if (this.lastCheck !== undefined && input.now < this.lastCheck) {
      for (const key of this.aboveSince.keys()) this.aboveSince.set(key, input.now);
      for (const key of this.belowSince.keys()) this.belowSince.set(key, input.now);
      for (const plan of this.plans.values()) if (plan.falseSince !== undefined) plan.falseSince = input.now;
      if (this.firstCheck !== undefined) this.firstCheck = input.now;
    }
    this.lastCheck = input.now;
    const raise: AlertSpec[] = [];
    const clear: string[] = [];
    this.rateAlerts(input, raise, clear);
    this.planAlerts(input, raise, clear);
    return { raise, clear };
  }

  private rateAlerts(input: AlertInput, raise: AlertSpec[], clear: string[]): void {
    const { alertUsdPerMinute, windowMinutes } = this.thresholds();
    const windowMs = windowMinutes * 60_000;
    const over = new Set<string>();
    for (const entry of input.ranked) {
      const key = subjectKey(entry.subject);
      if ((entry.costUsdPerMinute ?? 0) <= alertUsdPerMinute) continue;
      over.add(key);
      this.belowSince.delete(key);
      const since = this.aboveSince.get(key) ?? input.now;
      this.aboveSince.set(key, since);
      const dedupeKey = `usage:rate:${key}:${new Date(since).toISOString()}`;
      // One burst stays in the window for its whole length plus the bucket it fell in.
      if (input.now - since <= windowMs + BUCKET_MS || this.raised.has(key)) continue;
      this.raised.set(key, dedupeKey);
      raise.push({
        dedupeKey,
        urgency: 'normal',
        message: `${entry.subject.kind === 'session' ? 'A session' : 'An agent'} uses about ${(entry.costUsdPerMinute ?? 0).toFixed(2)} USD per minute`,
        details: `Estimated at list price over the last ${windowMinutes} minutes; above the alert threshold of ${alertUsdPerMinute.toFixed(2)} USD per minute for a whole window.`,
        actions: ['open', 'pause', 'stop'],
        subject: entry.subject,
      });
    }
    for (const key of [...this.aboveSince.keys()]) {
      if (over.has(key)) continue;
      this.aboveSince.delete(key);
      if (!this.raised.has(key)) continue;
      const since = this.belowSince.get(key) ?? input.now;
      this.belowSince.set(key, since);
    }
    for (const [key, since] of this.belowSince) {
      if (input.now - since < windowMs) continue;
      const dedupeKey = this.raised.get(key);
      this.belowSince.delete(key);
      this.raised.delete(key);
      if (dedupeKey !== undefined) clear.push(dedupeKey);
    }
  }

  private planAlerts(input: AlertInput, raise: AlertSpec[], clear: string[]): void {
    const { planThresholds, windowMinutes } = this.thresholds();
    const holds = new Set<string>();
    const sorted = [...planThresholds].sort((a, b) => a - b);
    for (const window of input.plan) {
      if (Date.parse(window.resetsAt) <= input.now) continue;
      sorted.forEach((threshold, index) => {
        if (window.usedPercentage < threshold) return;
        const condition = `plan:${window.window}:${threshold}`;
        const dedupeKey = `usage:${condition}:${window.resetsAt}`;
        holds.add(condition);
        if (this.told(condition, input.now, clear)) return;
        this.plans.set(condition, { dedupeKey, resetsAt: Date.parse(window.resetsAt) });
        raise.push({
          dedupeKey,
          urgency: index === 0 ? 'normal' : 'high',
          message: `The ${windowLabel(window.window)} plan window is at ${Math.round(window.usedPercentage)} percent`,
          details: `Reported by Claude Code as of ${window.observedAt}. The window resets at ${window.resetsAt}.`,
          actions: ['open-ranking', 'pause-top', 'pause-all-app-started'],
        });
      });
      if (window.runsOutBeforeReset === true && window.runsOutInMinutes !== undefined && window.runsOutInMinutes <= FORECAST_ALERT_MINUTES) {
        const condition = `forecast:${window.window}`;
        const dedupeKey = `usage:${condition}:${window.resetsAt}`;
        holds.add(condition);
        if (this.told(condition, input.now, clear)) continue;
        this.plans.set(condition, { dedupeKey, resetsAt: Date.parse(window.resetsAt) });
        raise.push({
          dedupeKey,
          urgency: 'normal',
          message: `The ${windowLabel(window.window)} plan window may run out in about ${Math.round(window.runsOutInMinutes)} minutes`,
          details: 'Estimate at the current rate; it moves in steps because the plan percentage is reported in whole numbers.',
          actions: ['open-ranking', 'pause-top'],
        });
      }
    }
    this.firstCheck ??= input.now;
    for (const [condition, told] of this.plans) {
      // Forecast samples accumulate after startup; a missing forecast is unknown during this interval.
      const unknown = condition.startsWith('forecast:') && told.resetsAt > input.now && input.now - this.firstCheck < FORECAST_SPAN_MS;
      if (holds.has(condition) || unknown) delete told.falseSince;
      else if (told.resetsAt <= input.now || input.now - (told.falseSince ??= input.now) >= windowMinutes * 60_000) this.end(condition, clear);
    }
  }

  /** Whether the user was told about the condition in the window that runs; an alert of a window past its reset ends. */
  private told(condition: string, now: number, clear: string[]): boolean {
    const told = this.plans.get(condition);
    if (told === undefined) return false;
    if (told.resetsAt > now) return true;
    this.end(condition, clear);
    return false;
  }

  private end(condition: string, clear: string[]): void {
    const told = this.plans.get(condition);
    this.plans.delete(condition);
    if (told !== undefined) clear.push(told.dedupeKey);
  }
}
