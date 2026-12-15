// @vitest-environment jsdom
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { click } from '../../testing/dom';
import { installFakeApi, type FakeApi } from '../../testing/fakeApi';
import { flush, render, type Rendered } from '../../testing/render';
import { CheckBlock, ReasonsTable } from './ChangesetSections';
import { baseEntry, baseJob, baseVerdict, checkRecord, failureSets, hex, reasonRecord, testRef, testSummary } from './reviewFixtures';

let rendered: Rendered | undefined;
let fake: FakeApi;
afterEach(async () => {
  await rendered?.unmount();
  rendered = undefined;
  vi.useRealTimers();
});

const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const text = (id: string) => byId(id)?.textContent ?? '';
const SCOPE = { swarmId: 'sw1', repository: 'repo', commitId: hex(1, 40), policyHash: hex(6) };

interface Mounted {
  readonly check?: Parameters<typeof checkRecord>[0];
  readonly failures?: ReturnType<typeof failureSets>;
  readonly base?: boolean;
  readonly responders?: Record<string, unknown>;
}

async function mount({ check = {}, failures, base = true, responders = {} }: Mounted = {}): Promise<void> {
  fake = installFakeApi({ review_base_status: { swarmId: 'sw1', pairs: [] }, review_base_verdict: [], ...responders });
  rendered = await render(createElement(CheckBlock, { checks: [checkRecord(check)], failures, ...(base ? { base: SCOPE } : {}) }));
  await flush();
}

describe('the test results under the project check', () => {
  it('shows the counts of the report and each failing set with its count, the names as plain text and the messages as data', async () => {
    await mount({
      check: { outcome: 'failed', exitCode: 1, tests: testSummary() },
      failures: failureSets({
        new: [testRef('rejects an empty name', { message: 'expected 1 but got 2\n  at form.test.ts:12' })],
        known: [testRef('keeps the cursor', { suite: 'EditorTest' })],
        flaky: [testRef('loads the theme')],
        fixed: [testRef('trims the name')],
        missing: 2,
      }),
    });
    expect(text('review-test-counts'), 'the counts and the source').toBe('Tests: 10 ran, 2 failed, 1 skipped (JUnit report)');
    expect(all('review-test-list-heading').map((heading) => heading.textContent), 'every set with its count').toEqual(['New failures (1)', 'Known on the base (1)', 'Flaky on the base (1)', 'Fixed by this change (1)']);
    const first = all('review-test-list')[0]!;
    expect(first.getAttribute('data-kind'), 'the new failures come first').toBe('new');
    expect(first.textContent, 'suite and name').toContain('FormTest rejects an empty name');
    expect(byId('review-test-message')?.textContent, 'the message with its lines').toBe('expected 1 but got 2\n  at form.test.ts:12');
    expect(byId('review-test-message')?.getAttribute('aria-label'), 'the message says who wrote it').toBe('Message written by the code under test');
    expect(text('review-test-missing'), 'the tests that ran on the base only').toBe('2 tests that ran on the base did not run here.');
    expect(text('review-tests'), 'the card says the names are untrusted').toContain('written by the code under test');
  });

  it('shows names and messages as characters, with hidden characters as escapes', async () => {
    await mount({
      check: { outcome: 'failed', tests: testSummary() },
      failures: failureSets({ new: [testRef('<img src=x onerror=alert(1)>‮', { suite: '<b>Suite</b>', message: '<script>boom()</script>\u0007' })] }),
    });
    expect(document.querySelector('img, script, b'), 'no element came from a test name, a suite or a message').toBeNull();
    expect(text('review-test'), 'the markup is text').toContain('<b>Suite</b> <img src=x onerror=alert(1)>\\u{202E}');
    expect(text('review-test-message'), 'the message escapes a control character').toBe('<script>boom()</script>\\u{0007}');
  });

  it('shows the first fifty names of a long list and the rest behind Show all', async () => {
    const names = Array.from({ length: 55 }, (_, index) => testRef(`case ${index}`));
    await mount({ check: { outcome: 'failed', tests: testSummary({ failed: names.length, executed: names.length }) }, failures: failureSets({ new: names }) });
    const list = byId('review-test-list')!;
    const more = list.querySelector<HTMLElement>('[data-testid="review-test-list-more"]')!;
    expect(more.querySelector('button')?.textContent, 'the label names the whole list').toBe('Show all 55');
    expect(more.querySelector('button')?.getAttribute('aria-expanded'), 'closed to begin with').toBe('false');
    expect(list.querySelectorAll('[data-testid="review-test"]'), 'the shown names and the rest in the region').toHaveLength(55);
    expect(more.querySelectorAll('[data-testid="review-test"]'), 'only the rest sits in the region').toHaveLength(5);
    await click(more.querySelector('button')!);
    expect(more.querySelector('button')?.getAttribute('aria-expanded'), 'opened').toBe('true');
  });

  it('shows a list of fifty names whole and puts a fifty-first behind Show all', async () => {
    const names = (count: number) => Array.from({ length: count }, (_, index) => testRef(`case ${index}`));
    await mount({ check: { outcome: 'failed', tests: testSummary() }, failures: failureSets({ new: names(50) }) });
    expect(byId('review-test-list-more'), 'fifty fit').toBeNull();
    await rendered!.unmount();
    await mount({ check: { outcome: 'failed', tests: testSummary() }, failures: failureSets({ new: names(51) }) });
    expect(byId('review-test-list-more')?.querySelector('button')?.textContent, 'the label of fifty-one').toBe('Show all 51');
    expect(byId('review-test-list-more')?.querySelectorAll('[data-testid="review-test"]'), 'one name in the region').toHaveLength(1);
  });

  it('cuts a name of three hundred and one characters with a mark', async () => {
    await mount({ check: { outcome: 'failed', tests: testSummary() }, failures: failureSets({ new: [testRef('n'.repeat(301))] }) });
    expect(byId('review-test')?.querySelector('.review-test-name')?.textContent?.length, 'three hundred characters and the mark').toBe(301);
  });

  it('puts every failure in one list and says why when there is no usable baseline', async () => {
    await mount({ check: { outcome: 'failed', tests: testSummary() }, failures: failureSets({ against: 'none', baselineState: 'unparsed', new: [testRef('a'), testRef('b')] }) });
    expect(all('review-test-list-heading').map((heading) => heading.textContent), 'one list').toEqual(['Failures (2)']);
    expect(text('review-test-no-baseline'), 'the reason').toContain('could not be read');
  });

  it('says that a list is cut short', async () => {
    await mount({ check: { outcome: 'failed', tests: testSummary() }, failures: failureSets({ new: [testRef('a')], truncated: true }) });
    expect(text('review-test-truncated'), 'the cut').toContain('A list holds at most');
  });

  it('says that the baseline could not be read even when no checkpoint test failed', async () => {
    await mount({ check: { tests: testSummary({ failed: 0, passed: 10 }) }, failures: failureSets({ against: 'none', baselineState: 'unparsed' }) });
    expect(text('review-test-no-baseline'), 'the reason').toContain('test report of the base could not be read');
    expect(byId('review-test-list'), 'no list').toBeNull();
    await rendered!.unmount();
    await mount({ check: { command: ['make', 'check'] }, failures: failureSets({ against: 'none', baselineState: 'unparsed' }) });
    expect(text('review-test-no-baseline'), 'also with no counts at all').toContain('could not be read');
  });

  it('says nothing about a baseline with no tests or none stored when no checkpoint test failed', async () => {
    await mount({ check: { command: ['make', 'check'] }, failures: failureSets({ against: 'none', baselineState: 'no_tests' }) });
    expect(byId('review-tests'), 'no_tests').toBeNull();
    await rendered!.unmount();
    await mount({ check: { command: ['make', 'check'] }, failures: failureSets({ against: 'none', baselineState: null }) });
    expect(byId('review-tests'), 'none stored').toBeNull();
  });

  it('shows only the counts for a run without failure sets', async () => {
    await mount({ check: { tests: testSummary({ failed: 0, passed: 10 }) } });
    expect(text('review-test-counts'), 'counts').toContain('0 failed');
    expect(byId('review-test-list'), 'no list').toBeNull();
  });

  it('asks for a report source when a known test tool ran without one, and says nothing for another command', async () => {
    await mount({ check: { command: ['cargo', 'test'] } });
    expect(text('review-test-counts'), 'the hint names the field').toBe('Test count unknown: this check has no report source. Set check.reports in the policy.');
    await rendered!.unmount();
    await mount({ check: { command: ['make', 'check'] } });
    expect(byId('review-tests'), 'nothing for an unknown tool').toBeNull();
  });

  it('says why the report could not be read', async () => {
    await mount({ check: { tests: testSummary({ status: 'refused', refusal: 'a report file is a symbolic link', executed: 0, passed: 0, failed: 0, skipped: 0 }) } });
    expect(text('review-test-counts'), 'refusal').toBe('The test report could not be read: a report file is a symbolic link.');
  });
});

describe('the base line', () => {
  it('shows green with the flaky count of the baseline, and what started the job', async () => {
    await mount({
      responders: {
        review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'green', baseline: 'flaky' })] },
        review_base_verdict: [baseVerdict({ baseline: { commitId: SCOPE.commitId, policyHash: SCOPE.policyHash, jobId: 'bjob_1', state: 'flaky', known: [], flaky: [hex(1), hex(2)], executed: 10 } })],
      },
    });
    expect(text('review-base-line'), 'green with two flaky tests').toBe('Base check: green, with 2 flaky tests. Started when the swarm started.');
    expect(byId('review-base-line')?.getAttribute('data-state'), 'the state').toBe('green');
  });

  it('reads the counts from the verdict of the policy of the changeset when another policy ran on the same commit', async () => {
    const baseline = (policy: string, flaky: number) => ({ commitId: SCOPE.commitId, policyHash: policy, jobId: 'bjob_1', state: 'flaky' as const, known: [], flaky: Array.from({ length: flaky }, (_, index) => hex(index + 1)), executed: 10 });
    await mount({
      responders: {
        review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'green', baseline: 'flaky', policyHash: hex(9) }), baseEntry({ state: 'green', baseline: 'flaky' })] },
        review_base_verdict: [baseVerdict({ policyHash: hex(9), baseline: baseline(hex(9), 5) }), baseVerdict({ baseline: baseline(SCOPE.policyHash, 2) })],
      },
    });
    expect(text('review-base-line'), 'the two flaky tests of the own policy, not the five of the other').toContain('green, with 2 flaky tests');
    expect(fake.invoke, 'the repository and the commit of the changeset are asked').toHaveBeenCalledWith('review_base_verdict', { repository: 'repo', base: SCOPE.commitId });
  });

  it('shows a base that did not run with the reason of the deciding run', async () => {
    await mount({
      responders: {
        review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'not_run' })] },
        review_base_verdict: [baseVerdict({ state: 'not_run', job: baseJob({ state: 'not_run' }), check: checkRecord({ target: 'base', changesetId: null, outcome: 'not_run', notRunReason: 'a process remains after the run' }) })],
      },
    });
    expect(text('review-base-line'), 'reason').toBe('Base check: did not run: a process remains after the run. Started when the swarm started.');
  });

  it('reloads when a base job changes and follows the job from running to red', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await mount({ responders: { review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'pending' })] } } });
    expect(text('review-base-line'), 'running').toContain('Base check: running.');
    fake.respond('review_base_status', { swarmId: 'sw1', pairs: [baseEntry({ state: 'red' })] });
    fake.emit({ type: 'review.base_changed', swarmId: 'sw1', commitId: SCOPE.commitId, policyHash: SCOPE.policyHash, jobId: 'bjob_0000000000000001', state: 'red' });
    await act(async () => void (await vi.advanceTimersByTimeAsync(60)));
    expect(text('review-base-line'), 'red after the event').toContain('Base check: red, confirmed by a second run.');
  });

  it('shows no line when the base commands cannot be read or list no pair for the changeset', async () => {
    await mount({ responders: { review_base_status: { ok: false, error: { code: 'failed', message: 'review_base_status is not built yet' } } } });
    expect(byId('review-base-line'), 'a command that is not built').toBeNull();
    await rendered!.unmount();
    await mount({ responders: { review_base_status: { swarmId: 'sw1', pairs: [baseEntry({ state: 'red', policyHash: 'f'.repeat(64) })] } } });
    expect(byId('review-base-line'), 'a pair of another policy').toBeNull();
    await rendered!.unmount();
    await mount({ base: false });
    expect(byId('review-base-line'), 'no scope, no line').toBeNull();
    expect(fake.invoke, 'nothing asked without a scope').not.toHaveBeenCalledWith('review_base_status', expect.anything());
  });
});

describe('the reason of a lowered rung', () => {
  it('names the opt-in beside check.known_failures and nowhere else', async () => {
    rendered = await render(createElement(ReasonsTable, { reasons: [reasonRecord('check.known_failures', { source: 'check', minRung: 'B' }), reasonRecord('check.base_red', { source: 'check' })] }));
    const rows = all('review-reason');
    expect(rows.find((row) => row.getAttribute('data-reason') === 'check.known_failures')?.textContent, 'the note beside the reason').toContain('Lowered to B because the policy turns on baselineLowers');
    expect(rows.find((row) => row.getAttribute('data-reason') === 'check.base_red')?.textContent, 'another reason has no note').not.toContain('baselineLowers');
  });
});
