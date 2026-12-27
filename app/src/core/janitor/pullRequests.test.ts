import { describe, expect, it, vi } from 'vitest';
import type { PullRequestState } from '../tasks/GhPullRequestReader';
import { TaskStartError } from '../tasks/types';
import { PullRequests, READ_LIFE_MS, READS_PER_SWEEP } from './pullRequests';

const answer: PullRequestState = { state: 'MERGED', headRefOid: 'a'.repeat(40), mergedAt: '2026-01-01T00:00:00Z' };
const refs = Array.from({ length: 45 }, (_, i) => `acme/app#${i + 1}`);
function rig() {
  let time = Date.parse('2026-01-03T00:00:00Z');
  const readState = vi.fn(async () => answer);
  return { readState, service: new PullRequests({ reader: { readState }, now: () => new Date(time) }), advance: (ms: number) => { time += ms; } };
}

describe('pull request turns', () => {
  it('gives every reference a turn across rounds and deduplicates references', async () => {
    const r = rig();
    for (let i = 0; i < 3; i++) {
      const before = r.readState.mock.calls.length;
      const round = r.service.round([...refs, ...refs]);
      await Promise.all(refs.map((ref) => round.read(ref)));
      expect(r.readState.mock.calls.length - before, 'a round makes at most its read allowance').toBeLessThanOrEqual(READS_PER_SWEEP);
    }
    expect(r.readState.mock.calls.length, 'all references receive a read over the rounds').toBe(45);
  });

  it('advances turns even when earlier checks skip a reserved reference', async () => {
    const r = rig();
    r.service.round(refs);
    const second = r.service.round(refs);
    expect(await second.read(refs[0]!), 'a skipped turn moves behind untouched references').toBe('later');
    expect(await second.read(refs[20]!), 'the next group gets a turn').toEqual(answer);
    const third = r.service.round(refs);
    expect(await third.read(refs[44]!), 'the final untouched reference gets a turn').toEqual(answer);
  });

  it('uses answers before the age limit and refreshes at the boundary', async () => {
    const r = rig();
    await r.service.round(refs).read(refs[0]!);
    r.advance(READ_LIFE_MS - 1);
    expect(await r.service.round([]).read(refs[0]!), 'a recent answer is available without a reserved turn').toEqual(answer);
    r.advance(1);
    expect(await r.service.round([]).read(refs[0]!), 'an expired answer needs a turn').toBe('later');
    await r.service.round([refs[0]!]).read(refs[0]!);
    expect(r.readState, 'the boundary triggers a fresh read').toHaveBeenCalledTimes(2);
  });

  it('shares in-flight and failed reads within one round', async () => {
    const r = rig();
    let fulfill!: (state: PullRequestState) => void;
    r.readState.mockImplementationOnce(() => new Promise((resolve) => { fulfill = resolve; }));
    const round = r.service.round(refs);
    const first = round.read(refs[0]!);
    const second = round.read(refs[0]!);
    expect(first, 'concurrent reads of one reference share a promise').toBe(second);
    fulfill(answer);
    await first;
    r.readState.mockRejectedValueOnce(new Error('unavailable'));
    expect(await round.read(refs[1]!), 'a failed read has no answer').toBeUndefined();
    expect(await round.read(refs[1]!), 'a second request shares the failure').toBeUndefined();
    await r.service.round([refs[1]!]).read(refs[1]!);
    expect(r.readState, 'failures are not cached across rounds').toHaveBeenCalledTimes(3);
  });

  it('stops reads after sign-out in a round and retries in another round', async () => {
    const r = rig();
    r.readState.mockRejectedValueOnce(new TaskStartError('gh_not_signed_in', 'Sign in'));
    const round = r.service.round(refs);
    expect(await round.read(refs[0]!), 'sign-out is a failed read').toBeUndefined();
    expect(await round.read(refs[1]!), 'later reserved reads fail without gh').toBeUndefined();
    expect(await round.read(refs[44]!), 'a reference outside the allowance remains deferred').toBe('later');
    expect(r.readState, 'sign-out suppresses further calls in this round').toHaveBeenCalledTimes(1);
    expect(await r.service.round([refs[0]!]).read(refs[0]!), 'a later round can retry sign-in').toEqual(answer);
  });

  it('fresh reads bypass stored answers and the turn allowance', async () => {
    const r = rig();
    await r.service.round(refs).read(refs[0]!);
    const changed = { ...answer, state: 'OPEN' };
    r.readState.mockResolvedValue(changed);
    const fresh = r.service.fresh();
    for (const ref of refs) expect(await fresh.read(ref), 'approval receives a fresh answer for every reference').toEqual(changed);
    expect(r.readState, 'fresh reads cover every reference beyond the round limit').toHaveBeenCalledTimes(46);
    expect(await r.service.round([]).read(refs[0]!), 'approval reads do not replace the round cache').toEqual(answer);
  });

  it('does not send non-pull-request references to gh', async () => {
    const r = rig();
    for (const ref of ['prompt text', 'ACME-1']) expect(await r.service.fresh().read(ref), 'other source kinds have no pull request state').toBeUndefined();
    expect(r.readState, 'invalid references do not start a read').not.toHaveBeenCalled();
  });
});
