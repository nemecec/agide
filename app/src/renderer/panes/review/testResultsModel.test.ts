import { describe, expect, it } from 'vitest';
import { REPORT_LIMITS } from '../../../core/review/reports/types';
import { baseEntry, failureSets, testRef, testSummary } from './reviewFixtures';
import {
  baseLineText,
  commandPrograms,
  failureLists,
  isOpenEntry,
  missingText,
  noBaselineText,
  pairOf,
  readBaseAlertPayload,
  startsKnownTestTool,
  testCountsLine,
  testLabel,
} from './testResultsModel';

describe('the programs of a check command', () => {
  it('names the program of the argv and the commands of a shell script', () => {
    expect(commandPrograms(['pnpm', 'test']), 'plain argv').toEqual(['pnpm']);
    expect(commandPrograms(['/usr/bin/env', 'CI=1', './gradlew', 'test']), 'env and assignments are skipped').toEqual(['gradlew']);
    expect(commandPrograms(['bash', '-c', 'cd app && cargo test; echo done | tee log']), 'shell script').toEqual(['bash', 'cd', 'cargo', 'echo', 'tee']);
    expect(commandPrograms(['bash', 'run.sh', 'cargo']), 'a word among the arguments is not a program').toEqual(['bash']);
    expect(commandPrograms([]), 'empty argv').toEqual([]);
  });

  it('knows the tools that write test reports', () => {
    expect(startsKnownTestTool(['cargo', 'test']), 'cargo').toBe(true);
    expect(startsKnownTestTool(['sh', '-c', 'make && pytest']), 'a tool inside a script').toBe(true);
    expect(startsKnownTestTool(['make', 'check']), 'make is not a test tool').toBe(false);
    expect(startsKnownTestTool(['echo', 'skip', 'gradle']), 'a tool named among the arguments').toBe(false);
  });
});

describe('the line of test counts', () => {
  it('gives the counts of a parsed report with its source', () => {
    expect(testCountsLine(testSummary(), ['pnpm', 'test']), 'junit counts').toEqual({ kind: 'counts', text: 'Tests: 10 ran, 2 failed, 1 skipped (JUnit report)' });
    expect(testCountsLine(testSummary({ source: 'libtest' }), ['cargo', 'test'])?.text, 'libtest source').toContain('(cargo test output)');
  });

  it('names the limit when the read stops early', () => {
    const line = testCountsLine(testSummary({ status: 'partial', refusal: 'the read hit its time limit' }), ['pnpm', 'test']);
    expect(line?.kind, 'a partial read').toBe('partial');
    expect(line?.text, 'counts and limit').toBe('Tests: 10 ran, 2 failed, 1 skipped (JUnit report). The counts may be low: the read hit its time limit.');
    expect(testCountsLine(testSummary({ status: 'partial', refusal: 'stopped at <b>a</b>‮file' }), ['pnpm', 'test'])?.text, 'the limit text is text from the run').toContain('low: stopped at <b>a</b>\\u{202E}file.');
    expect(testCountsLine(testSummary({ status: 'partial', refusal: null }), ['pnpm', 'test'])?.text, 'no reason').toContain('low: only part of the report could be read.');
  });

  it('says why a report could not be read, with a fallback when the app gave no reason', () => {
    expect(testCountsLine(testSummary({ status: 'refused', refusal: 'a file is a symbolic link' }), ['pnpm', 'test'])?.text, 'refusal text').toBe('The test report could not be read: a file is a symbolic link.');
    expect(testCountsLine(testSummary({ status: 'missing', refusal: null }), ['pnpm', 'test'])?.text, 'no reason').toBe('The test report could not be read: no report file matched.');
  });

  it('asks for a report source only for a known test tool, when no report is read', () => {
    const unknown = 'Test count unknown: this check has no report source. Set check.reports in the policy.';
    expect(testCountsLine(undefined, ['pnpm', 'test']), 'a run without a tests field').toEqual({ kind: 'unknown', text: unknown });
    expect(testCountsLine(testSummary({ status: 'not_configured', source: null }), ['cargo', 'test'])?.text, 'reports not configured').toBe(unknown);
    expect(testCountsLine(undefined, ['make', 'check']), 'an unknown program says nothing').toBeUndefined();
  });

  it('shows control and bidirectional characters of a refusal as escapes', () => {
    expect(testCountsLine(testSummary({ status: 'refused', refusal: 'bad‮name' }), ['x'])?.text, 'escaped').toContain('bad\\u{202E}name');
  });
});

describe('the failure lists', () => {
  const tests = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => testRef(`${prefix} ${index}`));

  it('lists new, known, flaky and fixed tests with their counts and leaves out an empty list', () => {
    const lists = failureLists(failureSets({ new: tests('new', 2), known: tests('known', 1), fixed: tests('fixed', 3) }));
    expect(lists.map((list) => [list.kind, list.heading]), 'headings with counts, flaky left out').toEqual([
      ['new', 'New failures (2)'],
      ['known', 'Known on the base (1)'],
      ['fixed', 'Fixed by this change (3)'],
    ]);
  });

  it('shows the first names and keeps the rest for "Show all"', () => {
    const [list] = failureLists(failureSets({ new: tests('new', 57) }));
    expect(list?.shown, 'the first names').toHaveLength(50);
    expect(list?.rest, 'the others').toHaveLength(7);
    expect(list?.total, 'the whole list').toBe(57);
    expect(list?.rest[0]?.name, 'the order is kept').toBe('new 50');
    expect(failureLists(failureSets({ new: tests('new', 50) }))[0]?.rest, 'a list of exactly the shown size has no rest').toEqual([]);
    expect(failureLists(failureSets({ new: tests('new', 51) }))[0]?.rest, 'one name over it').toHaveLength(1);
  });

  it('puts every failure in one list when no baseline is usable, each test once', () => {
    const shared = testRef('shared');
    const lists = failureLists(failureSets({ against: 'none', baselineState: null, new: [shared, testRef('a')], known: [shared], flaky: [testRef('b')] }));
    expect(lists.map((list) => [list.kind, list.heading]), 'one list').toEqual([['failures', 'Failures (3)']]);
    expect(lists[0]?.shown.map((test) => test.name), 'a test of two sets shows once').toEqual(['shared', 'a', 'b']);
  });

  it('says why the failures are not compared, by the state of the baseline', () => {
    expect(noBaselineText(failureSets()), 'against a baseline').toBeUndefined();
    expect(noBaselineText(failureSets({ against: 'none', baselineState: 'unparsed' })), 'unparsed').toContain('could not be read');
    expect(noBaselineText(failureSets({ against: 'none', baselineState: 'no_tests' })), 'no tests').toContain('ran no tests');
    expect(noBaselineText(failureSets({ against: 'none', baselineState: null })), 'none stored').toContain('No test baseline is stored');
  });

  it('counts the tests that ran on the base and not here, with the singular form', () => {
    expect(missingText(failureSets({ missing: 0 })), 'none missing').toBeUndefined();
    expect(missingText(failureSets({ missing: 1 })), 'one').toBe('1 test that ran on the base did not run here.');
    expect(missingText(failureSets({ missing: 4 })), 'several').toBe('4 tests that ran on the base did not run here.');
    expect(missingText(failureSets({ against: 'none', missing: 4 })), 'no comparison, no count').toBeUndefined();
  });
});

describe('the label of a test', () => {
  it('shows hidden characters of the suite, the name and the message as escapes', () => {
    const label = testLabel(testRef('rejects‮ an empty name\u0007', { suite: 'Form​Test', message: 'expected true\r\nbut got false' }));
    expect(label.name, 'name').toBe('rejects\\u{202E} an empty name\\u{0007}');
    expect(label.suite, 'suite').toBe('Form\\u{200B}Test');
    expect(label.message, 'a carriage return shows, the line feed stays').toBe('expected true\\u{000D}\nbut got false');
  });

  it('leaves markup as text and cuts a name and a message at their limits', () => {
    const label = testLabel(testRef('<script>alert(1)</script>'.padEnd(350, 'x'), { message: 'm'.repeat(REPORT_LIMITS.messageChars + 40) }));
    expect(label.name.startsWith('<script>'), 'markup stays as characters').toBe(true);
    expect([...label.name], 'a name of 350 characters is cut at 300 with its mark').toHaveLength(301);
    expect([...testLabel(testRef('y'.repeat(300))).name], 'a name of exactly 300 characters is not cut').toHaveLength(300);
    expect([...testLabel(testRef('y'.repeat(301))).name], 'one character over the limit is cut').toHaveLength(301);
    expect([...(label.message ?? '')], 'message cut with its mark').toHaveLength(REPORT_LIMITS.messageChars + 1);
  });

  it('has no message when the test printed none', () => {
    expect(testLabel(testRef('a', { message: null })).message, 'null').toBeNull();
    expect(testLabel(testRef('a', { message: '' })).message, 'empty').toBeNull();
  });
});

describe('the base line', () => {
  const line = (entry: Parameters<typeof baseEntry>[0], facts: { notRunReason?: string | null; flaky?: number | null; failing?: number | null } = {}) =>
    baseLineText({ entry: baseEntry(entry), notRunReason: facts.notRunReason ?? null, flaky: facts.flaky ?? null, failing: facts.failing ?? null });

  it('says green, with the flaky tests of the baseline when it has some', () => {
    expect(line({ state: 'green' }), 'green').toBe('Base check: green. Started when the swarm started.');
    expect(line({ state: 'green', baseline: 'flaky' }, { flaky: 2 }), 'two flaky').toBe('Base check: green, with 2 flaky tests. Started when the swarm started.');
    expect(line({ state: 'green', baseline: 'flaky' }, { flaky: 1 }), 'one flaky').toContain('with 1 flaky test.');
    expect(line({ state: 'green', baseline: 'flaky' }), 'flaky and no number at hand').toContain('green, with flaky tests.');
    expect(line({ state: 'green' }, { flaky: 0 }), 'a baseline with no flaky test names none').toBe('Base check: green. Started when the swarm started.');
  });

  it('says red as confirmed by a second run, with the failing tests of the baseline', () => {
    expect(line({ state: 'red' }), 'red').toBe('Base check: red, confirmed by a second run. Started when the swarm started.');
    expect(line({ state: 'red' }, { failing: 3 }), 'three failing').toContain('red, confirmed by a second run; 3 tests fail on it.');
    expect(line({ state: 'red' }, { failing: 1 }), 'one failing').toContain('red, confirmed by a second run; 1 test fails on it.');
    expect(line({ state: 'red' }, { failing: 0 }), 'a baseline with no failing test names none').toBe('Base check: red, confirmed by a second run. Started when the swarm started.');
  });

  it('says queued, running and the confirming rerun for a job that is open', () => {
    expect(line({ state: 'pending', job: { id: 'j', state: 'queued', trigger: 'merge', requestedAt: 't', endedAt: null } }), 'queued').toBe('Base check: queued. Started after a merge.');
    expect(line({ state: 'pending' }), 'running').toContain('Base check: running.');
    expect(line({ state: 'pending', job: { id: 'j', state: 'confirming', trigger: 'user', requestedAt: 't', endedAt: null } }), 'confirming').toBe('Base check: red on its first run, running again to confirm. Started at your request.');
  });

  it('says that the check did not run, with the reason the app gave', () => {
    expect(line({ state: 'not_run' }, { notRunReason: 'the sandbox refused the run' }), 'with a reason').toContain('did not run: the sandbox refused the run.');
    expect(line({ state: 'not_run' }), 'without a reason').toContain('did not run.');
    expect(line({ state: 'not_run' }, { notRunReason: 'denied\u202E by <b>the</b> sandbox' }), 'the reason is text from the run').toContain('did not run: denied\\u{202E} by <b>the</b> sandbox.');
  });

  it('says nothing for a pair no job has ended', () => {
    expect(line({ state: 'unknown' }), 'unknown').toBeUndefined();
  });

  it('names what started the job', () => {
    const trigger = (value: 'swarm_start' | 'merge' | 'capture' | 'user') => line({ state: 'green', job: { id: 'j', state: 'green', trigger: value, requestedAt: 't', endedAt: 't' } });
    expect(trigger('capture'), 'a capture').toContain('Started by a capture.');
    expect(trigger('user'), 'the user').toContain('Started at your request.');
  });
});

describe('the pairs of the base status', () => {
  const swarmUse = baseEntry({ use: 'swarm', state: 'red' });
  const changesetUse = baseEntry({ use: 'changeset', state: 'green' });
  const commit = baseEntry().commitId;
  const policy = baseEntry().policyHash;

  it('finds the pair of a commit and a policy, preferring the swarm own use', () => {
    expect(pairOf([changesetUse, swarmUse], commit, policy)?.use, 'swarm use first').toBe('swarm');
    expect(pairOf([changesetUse], commit, policy)?.use, 'the changeset use').toBe('changeset');
    expect(pairOf([changesetUse], commit, 'f'.repeat(64)), 'another policy').toBeUndefined();
    expect(pairOf(undefined, commit, policy), 'no list').toBeUndefined();
  });

  it('tells an open job from a final one', () => {
    expect(isOpenEntry(baseEntry({ state: 'pending' })), 'pending').toBe(true);
    expect(isOpenEntry(baseEntry({ state: 'red' })), 'red').toBe(false);
    expect(isOpenEntry(undefined), 'no entry').toBe(false);
  });
});

describe('the payload of a base alert', () => {
  it('reads the swarm, the commit and the policy, and offers the fix unless the payload says no', () => {
    expect(readBaseAlertPayload({ swarmId: 'sw1', baseCommit: 'c', policyHash: 'p' }), 'an alert posted before the fields existed').toEqual({ swarmId: 'sw1', baseCommit: 'c', policyHash: 'p', state: undefined, canFix: true });
    expect(readBaseAlertPayload({ swarmId: 'sw1', baseCommit: 'c', policyHash: 'p', state: 'red', canFix: false })?.canFix, 'a fix swarm cannot fix itself').toBe(false);
  });

  it('refuses a payload that misses the swarm, the commit or the policy', () => {
    expect(readBaseAlertPayload({ swarmId: 'sw1', baseCommit: 'c' }), 'no policy').toBeUndefined();
    expect(readBaseAlertPayload({ swarmId: '', baseCommit: 'c', policyHash: 'p' }), 'empty swarm').toBeUndefined();
    expect(readBaseAlertPayload(null), 'null').toBeUndefined();
    expect(readBaseAlertPayload('x'), 'text').toBeUndefined();
  });
});
