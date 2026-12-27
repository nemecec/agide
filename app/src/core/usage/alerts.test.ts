import { expect, it } from 'vitest';
import { AlertEvaluator } from './alerts';
import { UsageEngine } from './UsageEngine';
const thresholds = () => ({ alertUsdPerMinute: 0.5, windowMinutes: 1, planThresholds: [80, 95] });
const plan = (resetsAt: number, usedPercentage = 96) => ({ window: 'five_hour' as const, usedPercentage, resetsAt: new Date(resetsAt).toISOString(), observedAt: new Date(0).toISOString(), source: 'status-line' as const });
it('seeds dismissed and snoozed conditions, resists changing resets, clears expired windows and retries failed posts', () => {
  const first = new AlertEvaluator(thresholds);
  const raised = first.evaluate({ now: 0, ranked: [], plan: [plan(3600000)] }).raise;
  const second = new AlertEvaluator(thresholds);
  second.seed(raised.map(s => s.dedupeKey));
  expect(second.evaluate({ now: 1, ranked: [], plan: [plan(3600001)] }).raise, 'restart and jitter do not repost').toEqual([]);
  expect(second.evaluate({ now: 3600001, ranked: [], plan: [plan(3600000)] }).clear, 'expired alerts close').toHaveLength(2);
  const next = second.evaluate({ now: 3600002, ranked: [], plan: [plan(7200000)] }).raise;
  expect(next, 'next window alerts').toHaveLength(2);
  second.retry(next[0]!);
  expect(second.evaluate({ now: 3600003, ranked: [], plan: [plan(7200000)] }).raise, 'failed post retried independently').toHaveLength(1);
});
it('clears a plan condition after a full quiet window', () => {
  const evaluator = new AlertEvaluator(thresholds);
  evaluator.evaluate({ now: 0, ranked: [], plan: [plan(3600000)] });
  expect(evaluator.evaluate({ now: 1, ranked: [], plan: [plan(3600000, 0)] }).clear, 'not clear immediately').toEqual([]);
  expect(evaluator.evaluate({ now: 60001, ranked: [], plan: [plan(3600000, 0)] }).clear, 'clear after quiet window').toHaveLength(2);
});
it('never alerts for one burst across timer phases, and alerts for sustained usage', () => {
  for (let phase = 0; phase < 10000; phase += 500) {
    let now = phase;
    const usage = new UsageEngine({ now: () => now, windowMinutes: () => 1 });
    const evaluator = new AlertEvaluator(thresholds);
    usage.apply({ kind: 'usage', ref: { sessionId: 's', agentKey: 'main' }, at: 't', messageId: 'm', model: 'claude-haiku-5-5', usage: { input: 10000000, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 } });
    for (; now < 150000; now += 5000) expect(evaluator.evaluate({ now, ranked: usage.rankedSubjects(), plan: [] }).raise, `burst phase ${phase}`).toEqual([]);
  }
  const evaluator = new AlertEvaluator(thresholds);
  const ranked = [{ subject: { kind: 'session' as const, sessionId: 's' }, costUsdPerMinute: 1, weightedTokensPerMinute: 1, share: 1, lastActivityAt: 0 }];
  evaluator.evaluate({ now: 0, ranked, plan: [] });
  expect(evaluator.evaluate({ now: 70001, ranked, plan: [] }).raise, 'sustained usage alerts').toHaveLength(1);
});
it('keeps a rate alert through a short pause below the limit, and clears it once after a whole quiet window', () => {
  const evaluator = new AlertEvaluator(thresholds);
  const at = (now: number, costUsdPerMinute: number) =>
    evaluator.evaluate({ now, ranked: [{ subject: { kind: 'session' as const, sessionId: 's' }, costUsdPerMinute, weightedTokensPerMinute: 1, share: 1, lastActivityAt: 0 }], plan: [] });
  at(0, 1);
  const [raised] = at(70_001, 1).raise;
  expect(at(80_000, 0.1), 'a pause starts').toEqual({ raise: [], clear: [] });
  expect(at(90_000, 1), 'it goes on').toEqual({ raise: [], clear: [] });
  expect(at(145_000, 1), 'a window after the pause began').toEqual({ raise: [], clear: [] });
  expect(at(150_000, 0.1).clear, 'below again').toEqual([]);
  expect(at(210_000, 0.1).clear, 'a quiet window').toEqual([raised?.dedupeKey]);
});
it('says nothing about a window past its reset, however full its last report was', () => {
  const evaluator = new AlertEvaluator(thresholds);
  const full = { ...plan(1000), runsOutInMinutes: 1, runsOutBeforeReset: true };
  expect(evaluator.evaluate({ now: 1000, ranked: [], plan: [full] })).toEqual({ raise: [], clear: [] });
  expect(evaluator.evaluate({ now: 6000, ranked: [], plan: [full] })).toEqual({ raise: [], clear: [] });
});
it('seeds the latest window even when older inbox items follow it', () => {
  const evaluator = new AlertEvaluator(thresholds);
  evaluator.seed([`usage:plan:five_hour:80:${new Date(7200000).toISOString()}`, `usage:plan:five_hour:80:${new Date(1000).toISOString()}`]);
  expect(evaluator.evaluate({ now: 2000, ranked: [], plan: [plan(7200000, 85)] }).raise, 'older inbox window cannot replace current dismissed condition').toEqual([]);
});

it.each(['dismissed', 'snoozed'])('keeps a seeded %s forecast while restart samples accumulate', () => {
  const evaluator = new AlertEvaluator(() => ({ ...thresholds(), windowMinutes: 5 }));
  const key = `usage:forecast:five_hour:${new Date(3600000).toISOString()}`;
  evaluator.seed([key]);
  for (const now of [0, 180000, 300000]) {
    expect(evaluator.evaluate({ now, ranked: [], plan: [plan(3600000, 50)] }).clear, 'missing startup forecast is unknown').toEqual([]);
  }
  expect(evaluator.evaluate({ now: 360000, ranked: [], plan: [{ ...plan(3600000, 60), runsOutInMinutes: 20, runsOutBeforeReset: true }] }).raise, 'same forecast is already told').toEqual([]);
});

it('raises sustained usage after a clock rollback and keeps the alert deduplicated', () => {
  const evaluator = new AlertEvaluator(thresholds);
  const ranked = [{ subject: { kind: 'session' as const, sessionId: 's' }, costUsdPerMinute: 1, weightedTokensPerMinute: 1, share: 1, lastActivityAt: 0 }];
  const at = (now: number) => evaluator.evaluate({ now, ranked, plan: [] });
  at(3_600_000);
  expect(at(0).raise, 'clock rollback alone does not raise an alert').toEqual([]);
  expect(at(70_001).raise, 'a whole sustained window on the adjusted clock alerts').toHaveLength(1);
  expect(at(80_000).raise, 'the same sustained condition is told once').toEqual([]);
});

it('clears a rate alert after a quiet window following a clock rollback', () => {
  const evaluator = new AlertEvaluator(thresholds);
  const ranked = [{ subject: { kind: 'session' as const, sessionId: 's' }, costUsdPerMinute: 1, weightedTokensPerMinute: 1, share: 1, lastActivityAt: 0 }];
  evaluator.evaluate({ now: 3_600_000, ranked, plan: [] });
  const raised = evaluator.evaluate({ now: 3_670_001, ranked, plan: [] }).raise[0]!;
  evaluator.evaluate({ now: 3_680_000, ranked: [], plan: [] });
  expect(evaluator.evaluate({ now: 0, ranked: [], plan: [] }).clear, 'rollback alone does not clear an alert').toEqual([]);
  expect(evaluator.evaluate({ now: 60_000, ranked: [], plan: [] }).clear, 'a quiet window clears the original alert').toEqual([raised.dedupeKey]);
});

it('clears a plan condition after a quiet window on a clock that moves back', () => {
  const evaluator = new AlertEvaluator(thresholds);
  const raised = evaluator.evaluate({ now: 3_600_000, ranked: [], plan: [plan(7_200_000)] }).raise;
  evaluator.evaluate({ now: 3_610_000, ranked: [], plan: [plan(7_200_000, 0)] });
  expect(evaluator.evaluate({ now: 0, ranked: [], plan: [plan(7_200_000, 0)] }).clear, 'rollback alone keeps plan alerts').toEqual([]);
  expect(evaluator.evaluate({ now: 60_000, ranked: [], plan: [plan(7_200_000, 0)] }).clear, 'quiet window clears the original plan alerts').toEqual(raised.map(spec => spec.dedupeKey));
});
