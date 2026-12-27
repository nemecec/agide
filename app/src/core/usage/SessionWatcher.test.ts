import { appendFileSync, mkdirSync, writeFileSync, utimesSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { tempDir, removeTempDirs } from '../fixtures/tempTrees';
import type { AgentFact } from '../agents/types';
import { SessionWatcher } from './SessionWatcher';
import * as reader from './readAppended';
afterEach(removeTempDirs);
function setup(before?: (transcript: string, eventsDir: string) => void) {
  const root = tempDir('usage-watcher');
  const transcript = join(root, 's.jsonl');
  const eventsDir = join(root, 'events');
  mkdirSync(eventsDir);
  before?.(transcript, eventsDir);
  const facts: AgentFact[] = [];
  const now = Date.now();
  const watcher = new SessionWatcher({ initialTranscripts: before ? [transcript] : [], sessionId: 's', eventsDir, now: () => now, onFacts: f => facts.push(...f) });
  return { watcher, transcript, eventsDir, facts, now };
}
it('does not reuse an exit cost of an earlier process', () => {
  const { watcher, transcript, facts } = setup(path => writeFileSync(path, '{"type":"cost-state","totalCostUSD":2}\n'));
  watcher.setTranscript(transcript);
  watcher.finish();
  expect(facts.filter(f => f.kind === 'session-cost'), 'old exit cost ignored').toEqual([]);
  appendFileSync(transcript, '{"type":"cost-state","totalCostUSD":5}\n');
  watcher.finish();
  expect(facts.filter(f => f.kind === 'session-cost'), 'new process exit cost accepted').toMatchObject([{ costUsd: 5 }]);
});
const line = (id: string, timestamp?: string, pad = '') => JSON.stringify({ type: 'assistant', timestamp, pad, message: { id, usage: { input_tokens: 1 } } }) + '\n';
it('uses the startup byte boundary for history across clock changes', () => {
  const { watcher, transcript, now, facts } = setup(path => writeFileSync(path, line('old')));
  watcher.setTranscript(transcript);
  appendFileSync(transcript, line('live', new Date(now - 1000).toISOString()));
  watcher.poll();
  expect(facts.filter(f => f.kind === 'usage').map(f => f.history), 'only bytes present at startup are history').toEqual([true, undefined]);
});
it('ignores stale snapshots and idle plan redraws, and caps future timestamps', () => {
  const { watcher, eventsDir, now, facts } = setup((_path, dir) => writeFileSync(join(dir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 1 } })));
  const path = join(eventsDir, 'status.snapshot');
  const snapshot = (cost: number, percent: number, time: number) => {
    writeFileSync(path, JSON.stringify({ cost: { total_cost_usd: cost }, rate_limits: { five_hour: { used_percentage: percent, resets_at: (now + 3600000) / 1000 } } }));
    utimesSync(path, time / 1000, time / 1000); watcher.poll();
  };
  watcher.poll();
  expect(facts, 'earlier process snapshot ignored').toEqual([]);
  snapshot(2, 55, now + 100000);
  snapshot(2, 10, now + 1);
  snapshot(3, 60, now + 2);
  expect(facts.filter(f => f.kind === 'plan').map(f => f.usedPercentage), 'idle plan suppressed; later request accepted').toEqual([55, 60]);
  expect(facts.every(f => !('at' in f) || Date.parse(f.at) <= now), 'future mtime capped').toBe(true);
});
it('finishes more than one poll budget and rereads growth and same-size replacement', () => {
  const { watcher, transcript, facts } = setup();
  watcher.setTranscript(transcript);
  writeFileSync(transcript, Array.from({ length: 40 }, (_, i) => line(String(i), undefined, 'x'.repeat(500000))).join(''));
  watcher.poll();
  expect(facts.length, 'poll has a shared byte budget').toBeLessThan(40);
  watcher.finish();
  expect(facts.length, 'finish drains remaining bytes').toBe(40);
  watcher.poll();
  expect(facts.length, 'unchanged file contributes nothing').toBe(40);
  writeFileSync(transcript, line('replacement'));
  watcher.poll();
  appendFileSync(transcript, line('growth'));
  watcher.poll();
  expect(facts.filter(f => f.kind === 'usage').slice(-2).map(f => f.messageId), 'replacement and growth read').toEqual(['replacement', 'growth']);
});

it('does not open unchanged transcripts and reads equal-length rewrites', () => {
  const { watcher, transcript, facts, now } = setup();
  writeFileSync(transcript, line('a')); watcher.setTranscript(transcript); watcher.poll();
  const read = vi.spyOn(reader, 'readAppendedFrom');
  watcher.poll();
  expect(read, 'unchanged transcript not reopened').not.toHaveBeenCalled();
  writeFileSync(transcript, line('b'));
  utimesSync(transcript, now / 1000 + 2, now / 1000 + 2);
  watcher.poll();
  expect(facts.filter(f => f.kind === 'usage').map(f => f.messageId), 'same-length rewrite read from start').toEqual(['a', 'b']);
  read.mockRestore();
});
it('shares the poll budget across main and subagent files', () => {
  const { watcher, transcript, facts } = setup();
  const subagents = join(transcript.slice(0, -6), 'subagents');
  mkdirSync(subagents, { recursive: true });
  const content = Array.from({ length: 12 }, (_, i) => line(String(i), undefined, 'x'.repeat(500000))).join('');
  writeFileSync(transcript, content);
  writeFileSync(join(subagents, 'agent-a.jsonl'), content);
  watcher.setTranscript(transcript); watcher.poll();
  expect(facts.length, 'all files share the byte limit').toBeLessThan(24);
  watcher.finish();
  expect(facts.length, 'final read drains both files').toBe(24);
});

it('accepts a fresh snapshot with a coarse past mtime and an atomic replacement with the same time and size', () => {
  const { watcher, eventsDir, now, facts } = setup();
  const path = join(eventsDir, 'status.snapshot');
  const write = (target: string, cost: number) => {
    writeFileSync(target, JSON.stringify({ cost: { total_cost_usd: cost } }));
    utimesSync(target, Math.floor(now / 1000), Math.floor(now / 1000));
  };
  write(path, 1); watcher.poll(); watcher.poll();
  write(join(eventsDir, 'next'), 2); renameSync(join(eventsDir, 'next'), path); watcher.poll();
  expect(facts.filter(f => f.kind === 'session-cost').map(f => f.costUsd), 'each new version is accepted once despite a shared past mtime').toEqual([1, 2]);
});

it.each(['new session', 'late path', 'changed path'])( 'accepts exit cost for %s without a startup boundary', kind => {
  const { watcher, transcript, facts } = setup();
  if (kind === 'changed path') watcher.setTranscript(transcript + '.old');
  if (kind === 'new session') watcher.setTranscript(transcript);
  writeFileSync(transcript, '{"type":"cost-state","totalCostUSD":5}\n');
  watcher.setTranscript(transcript); watcher.finish();
  expect(facts.filter(f => f.kind === 'session-cost'), 'cost written before the hook belongs to this process').toMatchObject([{ costUsd: 5 }]);
});

it('keeps the startup boundary without an earlier final read', () => {
  const { watcher, transcript, facts } = setup(path => writeFileSync(path, '{"type":"cost-state","totalCostUSD":2}\n'));
  watcher.setTranscript(transcript); watcher.finish();
  expect(facts, 'prelaunch cost is excluded without relying on an earlier final read').toEqual([]);
  appendFileSync(transcript, '{"type":"cost-state","totalCostUSD":5}\n');
  watcher.finish();
  expect(facts.filter(f => f.kind === 'session-cost'), 'appended cost belongs to this process').toMatchObject([{ costUsd: 5 }]);
});

it('keeps plan readings when a fresh snapshot omits cost', () => {
  const { watcher, eventsDir, now, facts } = setup();
  writeFileSync(join(eventsDir, 'status.snapshot'), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 97, resets_at: (now + 3600000) / 1000 } } }));
  watcher.poll();
  expect(facts.filter(f => f.kind === 'plan'), 'costless snapshot retains plan').toMatchObject([{ usedPercentage: 97 }]);
});

const costLine = (cost: number) => JSON.stringify({ type: 'cost-state', totalCostUSD: cost }) + '\n';

it.each(['total_cost_usd', 'five_hour.used_percentage', 'five_hour.resets_at', 'five_hour.resets_at (negative)', 'model'])('keeps the rest of a status snapshot when %s is out of range', bad => {
  const { watcher, eventsDir, now, facts } = setup();
  const resets_at = (now + 3600000) / 1000;
  writeFileSync(join(eventsDir, 'status.snapshot'), JSON.stringify({
    model: bad === 'model' ? 7 : { id: 'claude-haiku-5-5' },
    cost: { total_cost_usd: bad === 'total_cost_usd' ? -1 : 2.5 },
    rate_limits: {
      five_hour: { used_percentage: bad === 'five_hour.used_percentage' ? -0.01 : 40, resets_at: bad === 'five_hour.resets_at' ? 1e15 : bad === 'five_hour.resets_at (negative)' ? -1e15 : resets_at },
      seven_day: { used_percentage: 70, resets_at },
    },
  }));
  watcher.poll();
  expect(facts.filter(f => f.kind === 'session-cost').map(f => f.costUsd), 'the cost counts unless it is the bad field').toEqual(bad === 'total_cost_usd' ? [] : [2.5]);
  expect(facts.filter(f => f.kind === 'plan').map(f => f.usedPercentage), 'the other plan window counts').toEqual(bad.startsWith('five_hour') ? [70] : [40, 70]);
});

function fork(parentText: string) {
  const root = tempDir('usage-fork');
  const parent = join(root, 'parent.jsonl');
  const transcript = join(root, 's.jsonl');
  const eventsDir = join(root, 'events');
  mkdirSync(eventsDir);
  writeFileSync(parent, parentText);
  const facts: AgentFact[] = [];
  const now = Date.now();
  const watcher = new SessionWatcher({ initialTranscripts: [transcript], forkOf: parent, sessionId: 's', eventsDir, now: () => now, onFacts: f => facts.push(...f) });
  watcher.setTranscript(transcript);
  const history = () => facts.flatMap(f => f.kind === 'usage' ? [[f.messageId, f.history === true]] : []);
  return { watcher, parent, transcript, eventsDir, facts, now, history };
}

it('takes the turns that a fork copies from its parent as history, whatever their time', () => {
  const now = Date.now();
  const copied = [line('week', new Date(now - 7 * 86400000).toISOString()), line('no-time'), line('clock-ahead', new Date(now + 3600000).toISOString())];
  const { watcher, parent, transcript, history } = fork(copied.join(''));
  watcher.poll();
  expect(history(), 'no transcript before the first prompt').toEqual([]);
  // The parent runs on until the CLI copies it.
  const late = line('late');
  appendFileSync(parent, late);
  writeFileSync(transcript, [...copied, late, line('own-clock-back', new Date(now - 3600000).toISOString()), line('own-no-time')].join(''));
  watcher.poll();
  expect(history(), 'only the turns of the fork are live').toEqual([['week', true], ['no-time', true], ['clock-ahead', true], ['late', true], ['own-clock-back', false], ['own-no-time', false]]);
});

it('reads a large parent before the first line of the fork', () => {
  const turns = Array.from({ length: 24 }, (_, i) => line(String(i), undefined, 'x'.repeat(500000)));
  const { watcher, transcript, history } = fork(turns.join(''));
  writeFileSync(transcript, turns[23]! + line('own'));
  watcher.poll();
  expect(history(), 'the fork waits while the parent is read').toEqual([]);
  watcher.poll();
  expect(history(), 'the last turn of the parent is known as a copy').toEqual([['23', true], ['own', false]]);
});

it('counts a fork whose parent cannot be read', () => {
  const { watcher, parent, transcript, history } = fork('');
  unlinkSync(parent);
  writeFileSync(transcript, line('own'));
  watcher.poll();
  expect(history(), 'the turns are not lost').toEqual([['own', false]]);
});

it('takes a cost that a fork copies from its parent as no cost of the fork', () => {
  const { watcher, transcript, eventsDir, facts } = fork(line('old') + costLine(40));
  const costs = () => facts.flatMap(f => f.kind === 'session-cost' ? [[f.basis, f.costUsd]] : []);
  expect(watcher.savedCost, 'the count that the CLI can go on with').toBe(40);
  writeFileSync(join(eventsDir, 'status.snapshot'), JSON.stringify({ cost: { total_cost_usd: 40 } }));
  watcher.poll();
  expect(costs(), 'the status line comes before the transcript').toEqual([['status-line', 40]]);
  writeFileSync(transcript, line('old') + costLine(40) + line('own'));
  watcher.finish();
  expect(costs(), 'a killed fork has no cost at exit').toEqual([['status-line', 40]]);
  appendFileSync(transcript, costLine(41.5));
  watcher.finish();
  expect(costs().at(-1), 'its own exit counts').toEqual(['cost-state', 41.5]);
});

it('reads a replaced transcript in the last reads when the look at the old position takes a whole pass', () => {
  const { watcher, transcript, facts } = setup();
  watcher.setTranscript(transcript);
  writeFileSync(transcript, line('old', undefined, 'x'.repeat(500)));
  watcher.poll();
  writeFileSync(transcript, line('new', undefined, 'y'.repeat(600_000)) + line('newer', undefined, 'z'.repeat(600_000)));
  watcher.finish(performance.now() + 60_000);
  expect(facts.map((fact) => ('messageId' in fact ? fact.messageId : fact.kind)), 'every message').toEqual(['old', 'new', 'newer']);
});

it('reads the longest line in the last reads before a deadline', () => {
  const { watcher, transcript, facts } = setup();
  watcher.setTranscript(transcript);
  const longest = 1024 * 1024;
  writeFileSync(transcript, line('first', undefined, 'x'.repeat(400)) + line('longest', undefined, 'x'.repeat(longest - line('longest', undefined, '').length + 1)) + line('last'));
  watcher.finish(performance.now() + 60_000);
  expect(facts.map((fact) => ('messageId' in fact ? fact.messageId : fact.kind)), 'every message').toEqual(['first', 'longest', 'last']);
});

it('takes no cost at exit from a fork before its parent is read', () => {
  const { watcher, transcript, facts } = fork(line('old') + costLine(40));
  writeFileSync(transcript, line('old') + costLine(40));
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(1).mockReturnValue(0);
  watcher.finish(0.5);
  clock.mockRestore();
  expect(facts, 'the cost can be the one of the parent').toEqual([]);
});

it.each([
  ['at the end', 0],
  ['cut by a block of the search', 1024 * 1024 - 30],
  ['several blocks back', 3 * 1024 * 1024],
])('finds the saved cost of the transcript that a process opens: %s', (_name, after) => {
  const { watcher } = setup(path => writeFileSync(path, costLine(2) + line('a') + costLine(6) + (after ? 'x'.repeat(after - 1) + '\n' : '')));
  expect(watcher.savedCost, 'the last cost in the file').toBe(6);
});

it('knows no saved cost of a transcript without one', () => {
  const { watcher } = setup(path => writeFileSync(path, line('a')));
  expect(watcher.savedCost, 'nothing saved').toBeUndefined();
  expect(setup().watcher.savedCost, 'no transcript').toBeUndefined();
});

it.each([false, true])('reads a transcript truncated and regrown beyond its previous length between polls (resumed: %s)', resumed => {
  const { watcher, transcript, facts } = resumed ? setup(path => writeFileSync(path, line('old', undefined, 'x'.repeat(100)))) : setup();
  watcher.setTranscript(transcript);
  writeFileSync(transcript, line('old', undefined, 'x'.repeat(100)));
  watcher.poll();
  writeFileSync(transcript, line('new-first') + line('new-last', undefined, 'x'.repeat(200)));
  watcher.poll();
  expect(facts.filter(f => f.kind === 'usage').map(f => f.messageId), 'replacement begins at its first message even when it grew').toEqual(['old', 'new-first', 'new-last']);
  watcher.poll();
  expect(facts.filter(f => f.kind === 'usage'), 'unchanged replacement is not replayed').toHaveLength(3);
  expect(facts.filter(f => f.kind === 'usage').slice(1).map(f => f.history), 'replacement messages are live').toEqual([undefined, undefined]);
});

it('takes the exit cost from a rewritten transcript before its previous startup boundary', () => {
  const { watcher, transcript, facts } = setup(path => writeFileSync(path, line('history', undefined, 'x'.repeat(500)) + costLine(2)));
  watcher.setTranscript(transcript);
  watcher.poll();
  writeFileSync(transcript, costLine(5) + line('live', undefined, 'x'.repeat(1000)));
  watcher.finish();
  expect(facts.filter(f => f.kind === 'session-cost'), 'replacement exit cost belongs to this process').toMatchObject([{ costUsd: 5, basis: 'cost-state' }]);
});
