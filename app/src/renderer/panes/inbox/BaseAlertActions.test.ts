// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ItemRow } from '../../../core/inbox/viewTypes';
import { BASE_ALERT_ORIGIN, BASE_NO_TESTS_ALERT_ORIGIN } from '../../../core/review/types';
import { closeDialog, currentDialog, openDialog } from '../../dialogs/dialogStore';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { baseEntry, baseJob, baseVerdict, checkRecord, detailFixture, hex, summaryRecord } from '../review/reviewFixtures';
import { ReviewCardActions } from './ReviewCardActions';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  closeDialog();
  vi.useRealTimers();
});
beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const COMMIT = hex(1, 40);
const POLICY = hex(6);
/** Lets the status query reload after an event. */
const reloadDelay = () => act(async () => void (await vi.advanceTimersByTimeAsync(60)));
const DEFINITION = { version: 1, goal: 'Make the project check pass on this commit: pnpm test. Do not delete, skip or weaken tests.', agents: [{ name: 'fixer', prompt: 'Fix it.' }] };

const alert = (patch: Partial<ItemRow> = {}): ItemRow => ({
  id: 'i1',
  folderId: null,
  folderRemoved: false,
  kind: 'alert',
  state: 'new',
  urgency: 'high',
  source: 'app',
  origin: BASE_ALERT_ORIGIN,
  message: 'The check fails on the base commit: pnpm test',
  textAuthor: 'app',
  payload: { swarmId: 'sw1', baseCommit: COMMIT, policyHash: POLICY, jobId: 'bjob_0000000000000001', state: 'red', failing: 2, canFix: true },
  occurrences: 1,
  createdAt: '2026-11-21T10:00:00.000Z',
  updatedAt: '2026-11-21T10:00:00.000Z',
  ...patch,
});

async function mount(row: ItemRow, responders: Record<string, unknown> = {}): Promise<void> {
  fake = installFakeApi({ review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'red' })] }, review_base_rerun: {}, review_base_fix_draft: { definition: DEFINITION }, ...responders });
  rendered = await render(createElement(ReviewCardActions, { item: row }));
  await flush();
}

describe('the actions of the red base alert', () => {
  it('offers both actions and queues a new job for the pair of the alert', async () => {
    await mount(alert());
    expect(byId('review-base-rerun'), 'run again').not.toBeNull();
    expect(byId('review-base-fix'), 'fix with an agent').not.toBeNull();
    await click(byId('review-base-rerun')!);
    expect(fake.invoke, 'the swarm, the base commit and the policy of the alert').toHaveBeenCalledWith('review_base_rerun', { swarmId: 'sw1', commitId: COMMIT, policyHash: POLICY });
    expect(byId('review-base-error'), 'no error after a queued job').toBeNull();
  });

  it('shows the refusal of the app and keeps the button', async () => {
    await mount(alert(), { review_base_rerun: { ok: false, error: { code: 'refused', message: 'a base check of this commit and policy is already queued or running' } } });
    await click(byId('review-base-rerun')!);
    expect(byId('review-base-error')?.textContent, 'the refusal').toContain('already queued or running');
    expect((byId('review-base-rerun') as HTMLButtonElement).disabled, 'the button works again').toBe(false);
  });

  it('turns the rerun off while a job of the pair is open and on again when it ends', async () => {
    await mount(alert(), { review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'pending' })] } });
    expect((byId('review-base-rerun') as HTMLButtonElement).disabled, 'off while a job runs').toBe(true);
    expect(byId('review-base-running')?.textContent, 'the card says why').toContain('queued or running');
    fake.respond('review_base_status', { swarmId: 'sw1', pairs: [baseEntry({ state: 'red' })] });
    fake.emit({ type: 'review.base_changed', swarmId: 'sw1', commitId: COMMIT, policyHash: POLICY, jobId: 'bjob_0000000000000001', state: 'red' });
    await reloadDelay();
    expect((byId('review-base-rerun') as HTMLButtonElement).disabled, 'on again').toBe(false);
    expect(byId('review-base-running'), 'no running note').toBeNull();
  });

  it('uses the state of the alert when the status cannot be read', async () => {
    await mount(alert({ payload: { swarmId: 'sw1', baseCommit: COMMIT, policyHash: POLICY, state: 'running' } }), { review_base_status: { ok: false, error: { code: 'failed', message: 'not built yet' } } });
    expect((byId('review-base-rerun') as HTMLButtonElement).disabled, 'a posted running state is open').toBe(true);
  });

  it('opens the start dialog with the draft of the fix', async () => {
    await mount(alert());
    await click(byId('review-base-fix')!);
    expect(fake.invoke, 'the draft of the pair').toHaveBeenCalledWith('review_base_fix_draft', { swarmId: 'sw1', commitId: COMMIT, policyHash: POLICY });
    expect(currentDialog(), 'the start dialog opens on the definition of the draft').toEqual({ kind: 'new-swarm', parentFolderId: null, draft: DEFINITION });
  });

  it('leaves a dialog alone that the user opened while the draft was made, and offers the draft again', async () => {
    let answer!: (value: unknown) => void;
    await mount(alert(), { review_base_fix_draft: () => new Promise((resolve) => { answer = resolve; }) });
    await click(byId('review-base-fix')!);
    const task = { kind: 'new-task', parentFolderId: null } as const;
    await act(async () => openDialog(task));
    await act(async () => answer({ definition: DEFINITION }));
    expect(currentDialog(), 'the form that the user types in').toBe(task);
    expect(byId('review-base-error')?.textContent, 'why no draft opened').toContain('Another dialog is open');
    await act(async () => closeDialog());
    fake.respond('review_base_fix_draft', { definition: DEFINITION });
    await click(byId('review-base-fix')!);
    expect(currentDialog(), 'the draft at the next press').toEqual({ kind: 'new-swarm', parentFolderId: null, draft: DEFINITION });
    expect(byId('review-base-error'), 'no message').toBeNull();
  });

  it('opens no dialog and shows the message when the draft cannot be made', async () => {
    await mount(alert(), { review_base_fix_draft: { ok: false, error: { code: 'failed', message: 'review_base_fix_draft is not built yet' } } });
    await click(byId('review-base-fix')!);
    expect(byId('review-base-error')?.textContent, 'the message').toContain('not built yet');
    expect(currentDialog(), 'no dialog').toBeNull();
  });

  it('shows an error when the draft has no definition', async () => {
    await mount(alert(), { review_base_fix_draft: {} });
    await click(byId('review-base-fix')!);
    expect(byId('review-base-error')?.textContent, 'the message').toContain('no draft');
    expect(currentDialog(), 'no dialog').toBeNull();
  });

  it('offers no fix for a swarm that is itself a fix, and neither a fix nor a log on the alert about a base without tests', async () => {
    await mount(alert({ payload: { swarmId: 'sw1', baseCommit: COMMIT, policyHash: POLICY, canFix: false } }));
    expect([byId('review-base-rerun'), byId('review-base-fix'), byId('review-base-log-toggle')].map((button) => button !== null), 'the rerun and the log on a fix swarm').toEqual([true, false, true]);
    await rendered!.unmount();
    await mount(alert({ origin: BASE_NO_TESTS_ALERT_ORIGIN }));
    expect([byId('review-base-rerun'), byId('review-base-fix'), byId('review-base-log-toggle')].map((button) => button !== null), 'only the rerun without tests').toEqual([true, false, false]);
  });

  it('offers the fix on an alert posted before canFix existed', async () => {
    await mount(alert({ payload: { swarmId: 'sw1', baseCommit: COMMIT, policyHash: POLICY } }));
    expect(byId('review-base-fix'), 'the fix').not.toBeNull();
  });

  it('renders nothing for a payload without a pair', async () => {
    await mount(alert({ payload: { swarmId: 'sw1', baseCommit: COMMIT } }));
    expect(rendered!.container.childElementCount, 'no actions').toBe(0);
  });
});

describe('the log of the base check', () => {
  const OTHER_POLICY = hex(7);
  const verdicts = [
    baseVerdict({ state: 'red', policyHash: OTHER_POLICY, check: checkRecord({ target: 'base', outcome: 'failed', outputTail: 'output of the other policy' }) }),
    baseVerdict({ state: 'red', policyHash: POLICY, check: checkRecord({ target: 'base', outcome: 'failed', outputTail: 'FAIL <b>rejects</b> an empty name\u202E' }) }),
  ];
  const answers = (extra: Record<string, unknown> = {}) => ({ review_list: { changesets: [summaryRecord({ id: 'c1' })] }, review_get: detailFixture(), review_base_verdict: verdicts, ...extra });

  it('shows the end of the output of the run of the alert policy as plain text, and hides it again', async () => {
    await mount(alert(), answers());
    expect(byId('review-base-log'), 'closed to begin with').toBeNull();
    await click(byId('review-base-log-toggle')!);
    expect(fake.invoke, 'the changesets of the swarm').toHaveBeenCalledWith('review_list', { swarmId: 'sw1', limit: 200 });
    expect(fake.invoke, 'the repository comes from the changeset').toHaveBeenCalledWith('review_base_verdict', { repository: 'repo', base: COMMIT });
    expect(byId('review-base-log')?.textContent, 'the output of the pair, with the markup as text and the hidden character as an escape').toBe('FAIL <b>rejects</b> an empty name\\u{202E}');
    expect(byId('review-base-log')?.querySelector('b'), 'no element from the output').toBeNull();
    expect(byId('review-base-log-toggle')?.textContent, 'the button closes it').toBe('Close log');
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log'), 'closed again').toBeNull();
    expect(byId('review-base-log-toggle')?.textContent, 'the button opens it').toBe('Open log');
  });

  it('says when the run is cut short', async () => {
    await mount(alert(), answers({ review_base_verdict: [baseVerdict({ state: 'red', policyHash: POLICY, check: checkRecord({ outcome: 'failed', outputTail: 'x', truncated: true }) })] }));
    await click(byId('review-base-log-toggle')!);
    expect(rendered!.container.textContent, 'the note').toContain('cut short');
  });

  it('says that no run has a stored output, and that a run left none', async () => {
    await mount(alert(), answers({ review_base_verdict: [baseVerdict({ state: 'red', policyHash: OTHER_POLICY, check: checkRecord({ outputTail: 'other' }) })] }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-empty')?.textContent, 'no run of the alert policy').toContain('No run of this base has a stored output');
    await rendered!.unmount();
    await mount(alert(), answers({ review_base_verdict: [baseVerdict({ state: 'red', policyHash: POLICY, check: checkRecord({ outputTail: '' }) })] }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-empty')?.textContent, 'an empty tail').toContain('left no output');
  });

  it('shows the message of the app when the repository or the result cannot be read', async () => {
    await mount(alert(), answers({ review_list: { changesets: [] } }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-error')?.textContent, 'a swarm without a changeset').toContain('no changeset');
    await rendered!.unmount();
    await mount(alert(), answers({ review_get: { ok: false, error: { code: 'not_found', message: 'no such changeset' } } }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-error')?.textContent, 'a changeset that cannot be read').toContain('no such changeset');
    await rendered!.unmount();
    await mount(alert(), answers({ review_base_verdict: { ok: false, error: { code: 'not_built', message: 'review_base_verdict is not built yet' } } }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-error')?.textContent, 'a command that is not built').toContain('not built yet');
  });

  it('names a newest job that did not run, with its reason, and gives no output of the red run', async () => {
    const newest = baseVerdict({ state: 'not_run', policyHash: POLICY, job: baseJob({ state: 'not_run' }), check: checkRecord({ target: 'base', outcome: 'not_run', notRunReason: 'a process remains<b> after the run\u202E', outputTail: 'output of the run that did not run' }) });
    await mount(alert(), answers({ review_base_verdict: [newest] }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-empty')?.textContent, 'what the newest job did, with the reason as text, and what is missing').toBe(
      'The newest job of this base did not run: a process remains<b> after the run\\u{202E}. The output of the red run is not available here.',
    );
    expect(byId('review-base-log'), 'the output of a run that did not run is not shown as the output of the base').toBeNull();
  });

  it('says that the newest job of the base passed when the alert has not ended yet', async () => {
    await mount(alert(), answers({ review_base_verdict: [baseVerdict({ state: 'green', policyHash: POLICY, check: checkRecord({ target: 'base', outputTail: 'all green' }) })] }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-empty')?.textContent, 'passed, and no red output').toBe('The newest job of this base passed. The output of the red run is not available here.');
    expect(byId('review-base-log'), 'no output').toBeNull();
  });

  it('names a newest job that did not run without a reason', async () => {
    await mount(alert(), answers({ review_base_verdict: [baseVerdict({ state: 'not_run', policyHash: POLICY, check: undefined })] }));
    await click(byId('review-base-log-toggle')!);
    expect(byId('review-base-log-empty')?.textContent, 'no reason').toBe('The newest job of this base did not run. The output of the red run is not available here.');
  });
});

