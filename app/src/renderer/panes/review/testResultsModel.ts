import type { BaseStatusEntry, BaseTrigger } from '../../../core/review/base/types';
import { REPORT_LIMITS, type FailureSets, type ReportSource, type TestRef, type TestRunSummary } from '../../../core/review/reports/types';
import { plainText, shorten } from './plainText';

/**
 * What the card of a changeset says about test reports and the base check (0045 section 4.6). Every name and message of a test comes from
 * the code under test, so it passes through `shorten` and `plainText` before it reaches a view; the counts and the app's sentences do not.
 */

/** Names shown before the rest of a list sits behind "Show all". */
export const LIST_SHOWN = 50;

/** The longest suite or test name shown, in characters of the report text. */
export const NAME_SHOWN = 300;

/** The check command's programs that write test reports, so the card can say a count is missing and which field fixes that. */
export const TEST_TOOLS: readonly string[] = ['cargo', 'vitest', 'jest', 'pytest', 'gradle', 'gradlew', 'mvn', 'mvnw', 'npm', 'pnpm'];

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const PREFIX_WORDS = new Set(['env', 'exec', 'command', 'time', 'nohup']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

const baseName = (word: string): string => word.replace(/^['"]+|['"]+$/g, '').split('/').at(-1) ?? '';

/** The first word of a command line that is neither an assignment nor a prefix word such as `env`. */
function firstProgram(words: readonly string[]): string | undefined {
  for (const word of words) {
    const name = baseName(word);
    if (name === '' || ASSIGNMENT.test(name) || PREFIX_WORDS.has(name)) continue;
    return name;
  }
  return undefined;
}

/** The programs a check command starts: the program of the argv and, for a shell with `-c`, the first word of each command of its script. */
export function commandPrograms(command: readonly string[]): string[] {
  const main = firstProgram(command);
  if (main === undefined) return [];
  const programs = [main];
  if (!SHELLS.has(main)) return programs;
  const flag = command.findIndex((argument) => /^-[A-Za-z]*c[A-Za-z]*$/.test(argument));
  const script = flag < 0 ? undefined : command[flag + 1];
  if (script === undefined) return programs;
  for (const part of script.split(/&&|\|\||[;|&()\n]/)) {
    const name = firstProgram(part.trim().split(/\s+/));
    if (name !== undefined) programs.push(name);
  }
  return programs;
}

export const startsKnownTestTool = (command: readonly string[]): boolean => commandPrograms(command).some((program) => TEST_TOOLS.includes(program));

export const SOURCE_NAMES: Readonly<Record<ReportSource, string>> = { junit: 'JUnit report', libtest: 'cargo test output' };

const testsWord = (count: number): string => (count === 1 ? 'test' : 'tests');

export interface TestCountsLine {
  readonly kind: 'counts' | 'partial' | 'unreadable' | 'unknown';
  readonly text: string;
}

const countsText = (tests: TestRunSummary): string => `Tests: ${tests.executed} ran, ${tests.failed} failed, ${tests.skipped} skipped${tests.source === null ? '' : ` (${SOURCE_NAMES[tests.source]})`}`;

/**
 * The line of test counts of a checkpoint run: the counts of a parsed report, the counts with the limit that cut the read, why a report could
 * not be read, or the hint that a known test tool runs without a report source. A run with no report read says nothing unless its command
 * starts a known test tool.
 */
export function testCountsLine(tests: TestRunSummary | null | undefined, command: readonly string[]): TestCountsLine | undefined {
  if (tests !== null && tests !== undefined) {
    if (tests.status === 'parsed') return { kind: 'counts', text: countsText(tests) };
    if (tests.status === 'partial') return { kind: 'partial', text: `${countsText(tests)}. The counts may be low: ${plainText(tests.refusal ?? 'only part of the report could be read')}.` };
    if (tests.status === 'refused' || tests.status === 'missing') return { kind: 'unreadable', text: `The test report could not be read: ${plainText(tests.refusal ?? 'no report file matched')}.` };
  }
  if (!startsKnownTestTool(command)) return undefined;
  return { kind: 'unknown', text: 'Test count unknown: this check has no report source. Set check.reports in the policy.' };
}

export type FailureListKind = 'failures' | 'new' | 'known' | 'flaky' | 'fixed';

export interface FailureList {
  readonly kind: FailureListKind;
  readonly heading: string;
  /** Every name of the list, not only the shown ones. */
  readonly total: number;
  readonly shown: readonly TestRef[];
  /** The names after the first `LIST_SHOWN`, which sit behind "Show all". */
  readonly rest: readonly TestRef[];
}

function listOf(kind: FailureListKind, heading: string, refs: readonly TestRef[]): FailureList {
  return { kind, heading: `${heading} (${refs.length})`, total: refs.length, shown: refs.slice(0, LIST_SHOWN), rest: refs.slice(LIST_SHOWN) };
}

/** The failing tests of the checkpoint run, once for each key. */
function distinct(...groups: readonly (readonly TestRef[])[]): TestRef[] {
  const seen = new Set<string>();
  return groups.flat().filter((ref) => !seen.has(ref.key) && seen.add(ref.key));
}

/**
 * The lists of the failure sets, each with its count. Against a baseline: new failures, failures that are known or flaky on the base, and the tests
 * of the base that this change fixed. With no usable baseline every failure sits in one list. A list with no entry is left out.
 */
export function failureLists(sets: FailureSets): FailureList[] {
  const lists: FailureList[] =
    sets.against === 'none'
      ? [listOf('failures', 'Failures', distinct(sets.new, sets.known, sets.flaky))]
      : [listOf('new', 'New failures', sets.new), listOf('known', 'Known on the base', sets.known), listOf('flaky', 'Flaky on the base', sets.flaky), listOf('fixed', 'Fixed by this change', sets.fixed)];
  return lists.filter((list) => list.total > 0);
}

/** Why the failures are not compared with the base, or undefined when they are. */
export function noBaselineText(sets: FailureSets): string | undefined {
  if (sets.against === 'baseline') return undefined;
  if (sets.baselineState === 'unparsed') return 'The test report of the base could not be read, so the failures are not compared with it.';
  if (sets.baselineState === 'no_tests') return 'The base ran no tests, so the failures are not compared with it.';
  return 'No test baseline is stored for this base, so the failures are not compared with it.';
}

/** The tests of the base that did not run on the checkpoint, or undefined when none is missing. */
export function missingText(sets: FailureSets): string | undefined {
  if (sets.against === 'none' || sets.missing === 0) return undefined;
  return `${sets.missing} ${sets.missing === 1 ? 'test that ran' : 'tests that ran'} on the base did not run here.`;
}

export const truncatedText = `A list holds at most ${REPORT_LIMITS.storedFailures} names, so a list here is incomplete.`;

export interface TestLabel {
  readonly suite: string;
  readonly name: string;
  /** Text the test printed, control characters shown as escapes; null when it printed none. */
  readonly message: string | null;
}

/** A test as the card shows it: bounded and free of control, bidirectional and zero-width characters. */
export function testLabel(ref: TestRef): TestLabel {
  const message = ref.message === null || ref.message === '' ? null : plainText(shorten(ref.message, REPORT_LIMITS.messageChars).text, { multiline: true });
  return { suite: plainText(shorten(ref.suite, NAME_SHOWN).text), name: plainText(shorten(ref.name, NAME_SHOWN).text), message };
}

export const KNOWN_FAILURES_NOTE =
  'Lowered to B because the policy turns on baselineLowers: every failure also fails on the base. The test report comes from the code under test.';

const TRIGGER_WORDS: Readonly<Record<BaseTrigger, string>> = {
  swarm_start: 'Started when the swarm started.',
  merge: 'Started after a merge.',
  capture: 'Started by a capture.',
  user: 'Started at your request.',
};

export interface BaseLineFacts {
  readonly entry: BaseStatusEntry;
  /** App text of the deciding run when it did not run. */
  readonly notRunReason: string | null;
  /** Tests that failed in some runs of the job and passed in others; null when the baseline is not at hand. */
  readonly flaky: number | null;
  /** Tests that failed in every run of the job; null when the baseline is not at hand. */
  readonly failing: number | null;
}

function baseStateText({ entry, notRunReason, flaky, failing }: BaseLineFacts): string | undefined {
  switch (entry.state) {
    case 'pending':
      if (entry.job?.state === 'queued') return 'queued';
      return entry.job?.state === 'confirming' ? 'red on its first run, running again to confirm' : 'running';
    case 'green':
      if (flaky !== null && flaky > 0) return `green, with ${flaky} flaky ${testsWord(flaky)}`;
      return entry.baseline === 'flaky' ? 'green, with flaky tests' : 'green';
    case 'red':
      return `red, confirmed by a second run${failing === null || failing === 0 ? '' : `; ${failing} ${testsWord(failing)} ${failing === 1 ? 'fails' : 'fail'} on it`}`;
    case 'not_run':
      return `did not run${notRunReason === null || notRunReason === '' ? '' : `: ${plainText(notRunReason)}`}`;
    case 'unknown':
      return undefined;
  }
}

/** The base line of the card: the state of the check on the base commit and what started the job; undefined when nothing is known yet. */
export function baseLineText(facts: BaseLineFacts): string | undefined {
  const state = baseStateText(facts);
  if (state === undefined) return undefined;
  const trigger = facts.entry.job === null ? '' : ` ${TRIGGER_WORDS[facts.entry.job.trigger]}`;
  return `Base check: ${state}.${trigger}`;
}

/** The pair of the base commit and policy hash of a changeset among the pairs `review_base_status` lists; the swarm's own use comes first. */
export function pairOf(pairs: readonly BaseStatusEntry[] | undefined, commitId: string, policyHash: string): BaseStatusEntry | undefined {
  if (!Array.isArray(pairs)) return undefined;
  const matching = pairs.filter((pair) => pair.commitId === commitId && pair.policyHash === policyHash);
  return matching.find((pair) => pair.use === 'swarm') ?? matching[0];
}

/** True while a job of the pair is queued, running or confirming. */
export const isOpenEntry = (entry: BaseStatusEntry | undefined): boolean => entry?.state === 'pending';

export interface BaseAlertView {
  readonly swarmId: string;
  readonly baseCommit: string;
  readonly policyHash: string;
  readonly state: string | undefined;
  readonly canFix: boolean;
}

/** The payload of a base alert (`BaseAlertPayload`), or undefined when the swarm, the commit or the policy hash is missing. A payload without `canFix` offers the fix. */
export function readBaseAlertPayload(payload: unknown): BaseAlertView | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { swarmId, baseCommit, policyHash, state, canFix } = payload as Record<string, unknown>;
  if (typeof swarmId !== 'string' || swarmId === '' || typeof baseCommit !== 'string' || baseCommit === '' || typeof policyHash !== 'string' || policyHash === '') return undefined;
  return { swarmId, baseCommit, policyHash, state: typeof state === 'string' ? state : undefined, canFix: canFix !== false };
}
