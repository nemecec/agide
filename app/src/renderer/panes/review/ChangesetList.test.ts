// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, setValue } from '../../testing/dom';
import { flush, render, type Rendered } from '../../testing/render';
import { ChangesetList } from './ChangesetList';
import type { ChangesetSummary } from '../../../core/review/types';
import { baseEntry, detailFixture, hex, summaryRecord } from './reviewFixtures';
import { installReviewApi, type ReviewServer } from './reviewTestApi.setup';

let rendered: Rendered | undefined;
let server: ReviewServer;
const onOpen = vi.fn();

afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
  onOpen.mockClear();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];

async function mount(list: ReturnType<typeof summaryRecord>[], responders: Record<string, unknown> = {}): Promise<void> {
  server = installReviewApi({ detail: detailFixture(), list }, responders);
  rendered = await render(createElement(ChangesetList, { swarmId: 'sw1', onOpen }));
  await flush();
}

describe('ChangesetList', () => {
  it('shows the latest changeset of each agent with state, rung, reasons, check, verdict and counts', async () => {
    await mount([
      summaryRecord({ id: 'c2', agent: 'impl', seq: 2, state: 'awaiting_human', rung: 'D', reasonCount: 3, verdict: 'revise', added: 40, removed: 5, updatedAt: '2026-11-21T11:00:00.000Z' }),
      summaryRecord({ id: 'c1', agent: 'impl', seq: 1, state: 'superseded', updatedAt: '2026-11-21T10:00:00.000Z' }),
      summaryRecord({ id: 'c3', agent: 'tests', seq: 1, state: 'accepted', rung: 'A', checkOutcome: 'passed', updatedAt: '2026-11-21T09:00:00.000Z' }),
    ]);
    const [latest, earlier] = all('review-changesets');
    const rows = [...latest!.querySelectorAll<HTMLElement>('[data-testid="review-changeset-row"]')];
    expect(rows.map((row) => row.getAttribute('data-changeset')), 'the latest of each agent in the main table').toEqual(['c2', 'c3']);
    expect([...earlier!.querySelectorAll('[data-testid="review-changeset-row"]')].map((row) => row.getAttribute('data-changeset')), 'the superseded one under earlier changesets').toEqual(['c1']);
    expect(rows[0]!.textContent, 'state, rung, reasons, verdict and counts of the first row').toMatch(/Needs you.*Rung D.*3.*Check passed.*revise.*2 files, \+40 -5/);
    expect(server.calls('review_list'), 'one request for the swarm').toEqual([{ swarmId: 'sw1', limit: 200 }]);
  });

  it('keeps the earlier changesets in a closed disclosure and opens a changeset from its row', async () => {
    await mount([summaryRecord({ id: 'c2', seq: 2 }), summaryRecord({ id: 'c1', seq: 1, state: 'superseded' })]);
    const earlier = byId('review-earlier')!;
    expect(earlier.textContent, 'the count of earlier changesets').toContain('Earlier changesets (1)');
    await click(all('review-open')[0]!);
    expect(onOpen, 'the changeset of the row').toHaveBeenCalledWith('c2');
  });

  it('shows an empty state, a loading state and an error with a retry', async () => {
    await mount([]);
    expect(byId('review-list-empty')?.textContent, 'empty').toContain('Nothing to review yet');
    await rendered!.unmount();
    let attempts = 0;
    await mount([], {
      review_list: () => {
        attempts += 1;
        return attempts === 1 ? { ok: false, error: { code: 'failed', message: 'no database' } } : { changesets: [summaryRecord()] };
      },
    });
    expect(byId('review-list-error')?.textContent, 'failure').toContain('no database');
    await click([...document.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!);
    expect(all('review-changeset-row'), 'the retry shows the list').toHaveLength(1);
  });

  it('keeps the list and the target typed in the merge dialog when a reload fails, and reads again on demand', async () => {
    let failing = false;
    const refused = { ok: false, error: { code: 'failed', message: 'the database is busy' } };
    await mount([], {
      review_list: () => (failing ? refused : { changesets: server.list }),
      swarm_merge: { target: 'release', from: hex(2, 40), to: hex(3, 40), merged: [] },
    });
    server.list = [summaryRecord({ state: 'accepted' })];
    const changed = async (): Promise<void> => {
      server.fake.emit({ type: 'review.changed', changesetId: 'c1', swarmId: 'sw1', agent: 'worker', state: 'accepted', rung: 'C' });
      await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    };
    failing = true;
    await changed();
    expect(byId('review-list-error')?.textContent, 'an empty list is not shown as the truth').toContain('the database is busy');
    failing = false;
    await changed();
    await click(byId('review-merge')!);
    await setValue(byId('review-merge-target') as HTMLInputElement, 'release');
    failing = true;
    await changed();
    expect((byId('review-merge-target') as HTMLInputElement | null)?.value, 'the target stays').toBe('release');
    expect(byId('review-stale')?.textContent).toContain('the database is busy');
    failing = false;
    await click(byId('review-read-again')!);
    expect(byId('review-stale'), 'up to date again').toBeNull();
  });

  it('reloads when a review event arrives', async () => {
    await mount([summaryRecord()]);
    server.list = [summaryRecord(), summaryRecord({ id: 'c9', agent: 'other' })];
    await act(async () => server.fake.emit({ type: 'review.changed', changesetId: 'c9', swarmId: 'sw1', agent: 'other', state: 'awaiting_human', rung: 'C' }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(all('review-changeset-row'), 'the new changeset appears').toHaveLength(2);
  });

  it('counts the accepted changesets that wait for a merge', async () => {
    await mount([summaryRecord({ id: 'c1', agent: 'a', state: 'accepted' }), summaryRecord({ id: 'c2', agent: 'b', state: 'accepted', merged: true }), summaryRecord({ id: 'c3', agent: 'c' })]);
    expect(byId('review-list-summary')?.textContent, 'one accepted changeset waits').toContain('1 accepted changeset waiting to be merged');
  });
});

/** A changeset whose check has not produced a result. */
function unchecked(extra: Parameters<typeof summaryRecord>[0]): ChangesetSummary {
  const record: Record<string, unknown> = { ...summaryRecord(extra) };
  Reflect.deleteProperty(record, 'checkOutcome');
  return record as unknown as ChangesetSummary;
}

describe('the check cell while the base check is open', () => {
  const pending = { review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'pending' })] } };
  const cell = (id: string): string => document.querySelector(`[data-changeset="${id}"]`)?.textContent ?? '';

  it('says that a changeset without a check result waits for the base check while a base job is open', async () => {
    await mount([unchecked({ id: 'c1', agent: 'a', state: 'checking' }), unchecked({ id: 'c2', agent: 'b', state: 'captured' }), summaryRecord({ id: 'c3', agent: 'c', checkOutcome: 'passed' }), unchecked({ id: 'c4', agent: 'd', state: 'awaiting_human' })], pending);
    expect(all('review-waiting-base').map((waiting) => waiting.textContent), 'two changesets wait').toEqual(['Waiting for the base check', 'Waiting for the base check']);
    expect(cell('c1'), 'a changeset that is checking').toContain('Waiting for the base check');
    expect(cell('c2'), 'a captured changeset').toContain('Waiting for the base check');
    expect(cell('c3'), 'a result is shown as a result').toContain('Check passed');
    expect(cell('c3'), 'and does not wait').not.toContain('Waiting');
    expect(cell('c4'), 'a changeset past the check does not wait').toContain('None');
  });

  it('shows None when no base job is open, when the base status cannot be read, or when it lists no pair', async () => {
    await mount([unchecked({ id: 'c1', state: 'checking' })], { review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'green' }), baseEntry({ state: 'red' }), baseEntry({ state: 'not_run' })] } });
    expect(cell('c1'), 'every base job has ended').toContain('None');
    await rendered!.unmount();
    await mount([unchecked({ id: 'c1', state: 'checking' })], { review_base_status: { ok: false, error: { code: 'not_built', message: 'review_base_status is not built yet' } } });
    expect(cell('c1'), 'a command that is not built').toContain('None');
    await rendered!.unmount();
    await mount([unchecked({ id: 'c1', state: 'checking' })], { review_base_status: { swarmId: 'sw1', pairs: [] } });
    expect(cell('c1'), 'no pair').toContain('None');
  });

  it('follows the base job to its end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await mount([unchecked({ id: 'c1', state: 'checking' })], pending);
    expect(byId('review-waiting-base'), 'waiting').not.toBeNull();
    server.fake.respond('review_base_status', { swarmId: 'sw1', pairs: [baseEntry({ state: 'green' })] });
    server.fake.emit({ type: 'review.base_changed', swarmId: 'sw1', commitId: hex(1, 40), policyHash: hex(6), jobId: 'bjob_0000000000000001', state: 'green' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60)));
    expect(byId('review-waiting-base'), 'the job ended').toBeNull();
  });
});

describe('merge control', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));

  const dry = (merged = [{ agent: 'impl', changesetId: 'c1', commit: hex(1, 40) }]) => ({ target: 'main', from: hex(2, 40), to: hex(3, 40), merged });
  const settle = async (): Promise<void> => {
    await act(async () => void vi.advanceTimersByTime(300));
    await flush();
  };

  it('asks for a dry run, shows what would merge and merges only after Confirm', async () => {
    await mount([summaryRecord({ id: 'c1', agent: 'impl', state: 'accepted' })], { swarm_merge: (input: unknown) => ((input as { dryRun: boolean }).dryRun ? dry() : { ...dry(), merged: [{ agent: 'impl', changesetId: 'c1', commit: hex(9, 40) }] }) });
    await click(byId('review-merge')!);
    await settle();
    expect(server.calls('swarm_merge'), 'a dry run first').toEqual([{ swarmId: 'sw1', exclude: [], dryRun: true }]);
    expect(byId('review-merge-preview')?.textContent, 'the agent whose commit would be made').toContain('impl');
    expect((byId('review-merge-confirm') as HTMLButtonElement).disabled, 'confirm is open').toBe(false);
    await click(byId('review-merge-confirm')!);
    expect(server.calls('swarm_merge').at(-1), 'the real merge').toEqual({ swarmId: 'sw1', exclude: [], dryRun: false });
    expect(byId('review-merge-done')?.textContent, 'result').toContain('Merged into main');
    expect(byId('review-merge-done')?.textContent, 'says nothing was pushed').toContain('Nothing was pushed');
  });

  it('shows the gate per agent when the merge is not open and keeps Merge disabled', async () => {
    await mount([summaryRecord({ state: 'awaiting_human' })], {
      swarm_merge: { ok: false, error: { code: 'refused', message: 'the merge gate is closed', details: { refused: [{ agent: 'impl', why: 'the latest changeset is awaiting_human' }] } } },
    });
    await click(byId('review-merge')!);
    await settle();
    expect(byId('review-merge-blocked')?.textContent, 'the gate message').toContain('the merge gate is closed');
    expect(all('review-merge-refusal').map((item) => item.textContent), 'the reason per agent').toEqual(['impl: the latest changeset is awaiting_human']);
    expect((byId('review-merge-confirm') as HTMLButtonElement).disabled, 'no merge while the gate is closed').toBe(true);
  });

  it('offers an agent whose first capture failed and retains its exclusion', async () => {
    await mount([summaryRecord({ agent: 'impl', state: 'accepted' })], {
      swarm_merge: (input: unknown) => (input as { exclude: string[] }).exclude.includes('missing') ? dry() : { ok: false, error: { code: 'refused', message: 'the merge gate is closed', details: { refused: [{ agent: 'missing', why: 'capture failed' }] } } },
    });
    await click(byId('review-merge')!); await settle();
    expect(all('review-merge-exclude'), 'the failed first capture has an exclusion control').toHaveLength(2);
    await click(all('review-merge-exclude')[1]!); await settle();
    expect(server.calls('swarm_merge').at(-1), 'the retry names the excluded agent').toEqual({ swarmId: 'sw1', exclude: ['missing'], dryRun: true });
    expect(all('review-merge-exclude'), 'the selected agent remains available after the gate opens').toHaveLength(2);
    expect((byId('review-merge-confirm') as HTMLButtonElement).disabled, 'other accepted work can merge').toBe(false);
  });

  it('shows conflicts and keeps Merge disabled', async () => {
    await mount([summaryRecord({ state: 'accepted' })], { swarm_merge: { ...dry(), merged: [], refused: [{ why: 'conflict' }], conflicts: [{ agents: ['a', 'b'], files: ['src/a.ts'] }] } });
    await click(byId('review-merge')!);
    await settle();
    expect(byId('review-merge-conflict')?.textContent, 'agents and files named').toContain('Conflict between a and b in src/a.ts');
    expect((byId('review-merge-confirm') as HTMLButtonElement).disabled, 'conflicts block the merge').toBe(true);
  });

  it('runs the dry run again for another target and for a left-out agent', async () => {
    await mount([summaryRecord({ agent: 'impl', state: 'accepted' })], { swarm_merge: dry() });
    await click(byId('review-merge')!);
    await settle();
    await setValue(byId('review-merge-target') as HTMLInputElement, 'release');
    await settle();
    await click(byId('review-merge-exclude')!);
    await settle();
    expect(server.calls('swarm_merge').map((input) => input), 'each change asks again').toEqual([
      { swarmId: 'sw1', exclude: [], dryRun: true },
      { swarmId: 'sw1', exclude: [], dryRun: true, target: 'release' },
      { swarmId: 'sw1', exclude: ['impl'], dryRun: true, target: 'release' },
    ]);
  });

  it('shows the failure of the real merge and leaves the dialog open', async () => {
    let real = 0;
    await mount([summaryRecord({ state: 'accepted' })], {
      swarm_merge: (input: unknown) => {
        if ((input as { dryRun: boolean }).dryRun) return dry();
        real += 1;
        return { ok: false, error: { code: 'failed', message: 'the branch moved' } };
      },
    });
    await click(byId('review-merge')!);
    await settle();
    await click(byId('review-merge-confirm')!);
    expect(real, 'the real merge ran').toBe(1);
    expect(byId('review-merge-error')?.textContent, 'the failure shows').toContain('the branch moved');
  });
});
