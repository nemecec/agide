import { cleanText } from '../../inbox/text';
import type { ReportLimits } from './limits';
import { makeCase } from './testKey';
import type { TestCase } from './types';

export interface LibtestOptions {
  readonly limits: ReportLimits;
  /** The cases that the run may take; output with more ends the read. */
  readonly maxCases: number;
}

export interface LibtestResult {
  readonly cases: TestCase[];
  /** Blocks that matched their announced count and their result line. */
  readonly blocks: number;
  /** The rules that refused a block, each named once. */
  readonly refused: readonly string[];
  /** Set when the run had no room for more cases: the limit as app text, and the read ended there. */
  readonly stopped: string | null;
}

const RUNNING = /^running (\d+) tests?$/;
const CASE = /^test (.+) \.\.\. (ok|FAILED|ignored(?:, .*)?|bench: .*)$/;
const RESULT = /^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; \d+ filtered out/;
/** The mode that libtest prints after the name of a test in the list, and not in the closing names of the failures. */
const MODE = / - (?:should panic|compile fail|compile)$/;
const HEX16 = /^[0-9a-f]{16}$/;
const BUILD_HASH = /-[0-9a-f]{16}$/;
/** What libtest prints in the list for a test that has run for over a minute; the test has its case line when it ends. */
const SLOW_NOTE = / has been running for over \d{1,9} seconds$/;
/** The header of a section that follows the list: the output of the tests, then the names. */
const SECTION = /^(?:failures|successes):$/;
/** The start of the captured output of one test in a section. */
const CAPTURE = /^---- .+ stdout ----$/;
const NAME = /^ {4}\S/;

const RULES = {
  line: 'a libtest block has a line that is not a test line',
  count: 'a libtest block lists a different number of tests than it announces',
  twice: 'a libtest block lists a test twice',
  result: 'a libtest block does not match its result line',
  open: 'a libtest block has no result line',
} as const;

interface Entry {
  readonly name: string;
  readonly status: 'passed' | 'failed' | 'skipped' | 'measured';
}

/** The file name of a binary without the hash that cargo appends, which differs between builds. */
const binaryOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(BUILD_HASH, '');

/**
 * The package named by the path of a binary in the layout `<package>/<16 hex>/out/<binary>` of current cargo; undefined
 * for the older `deps/<binary>` layout, which names none.
 */
function packageOf(path: string): string | undefined {
  const parts = path.split('/');
  return parts.at(-2) === 'out' && HEX16.test(parts.at(-3)!) ? parts.at(-4) : undefined;
}

/**
 * The suite named by a `Running` or `Doc-tests` line: the package (when the path names one), the binary and the target of
 * a `Running` line, without the other directories of the binary, which differ between checkouts and builds. The package
 * and the binary keep the crates of a workspace apart, since the target of their unit tests is the same `src/lib.rs` and
 * the binary of an integration test is named after its file. Where the path names no package, integration files of one
 * name in two crates are not told apart.
 */
function suiteOf(line: string): string | undefined {
  const text = line.trim();
  if (text.startsWith('Doc-tests ')) return text;
  if (!text.startsWith('Running ')) return undefined;
  const target = text.slice('Running '.length);
  const path = target.endsWith(')') ? target.indexOf(' (') : -1;
  if (path > 0) {
    const binary = target.slice(path + 2, -1);
    const crate = packageOf(binary);
    return `${crate === undefined ? '' : `${crate} `}${binaryOf(binary)} ${target.slice(0, path)}`;
  }
  return binaryOf(target);
}

function entryOf(line: string): Entry | undefined {
  const match = CASE.exec(line);
  if (match === null) return undefined;
  const outcome = match[2]!;
  const status = outcome === 'ok' ? 'passed' : outcome === 'FAILED' ? 'failed' : outcome.startsWith('ignored') ? 'skipped' : 'measured';
  return { name: match[1]!.replace(MODE, ''), status };
}

/**
 * Reads the plain text of `cargo test`: the case lines of each `running N tests` block up to its first empty line, checked
 * against N and against the counts of the block's `test result:` line. What a failing test prints after the list (its
 * captured output may hold forged lines of any kind) is never read as a case or as the start of a block: the sections
 * that follow the list are skipped up to the `test result:` line that comes after an empty line and the names of the
 * failed tests. A block whose lines disagree with its counts, or that lists a test twice, is refused whole.
 */
export function readLibtest(output: Uint8Array, options: LibtestOptions): LibtestResult {
  const { limits, maxCases } = options;
  const lines = cleanText(new TextDecoder('utf-8').decode(output)).split('\n');
  const cases: TestCase[] = [];
  const refused = new Set<string>();
  let blocks = 0;
  let suite = '';
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    index += 1;
    const running = RUNNING.exec(line);
    if (running === null) {
      suite = suiteOf(line) ?? suite;
      continue;
    }
    let end = index;
    while (end < lines.length && lines[end] !== '') end += 1;
    const listed = listOf(lines.slice(index, end));
    const failed = new Set(listed.entries.filter((entry) => entry.status === 'failed').map((entry) => entry.name));
    const tail = tailOf(lines, end, failed, suite);
    const block = judge(Number(running[1]), listed, tail.result < 0 ? undefined : lines[tail.result]!);
    index = tail.next;
    if (typeof block === 'string') {
      refused.add(block);
      suite = tail.suite;
      continue;
    }
    blocks += 1;
    for (const entry of block) {
      if (cases.length >= maxCases) return { cases, blocks, refused: [...refused], stopped: `the reports hold more than ${limits.cases} test cases` };
      cases.push(makeCase({ tool: 'libtest', suite, name: entry.name, status: entry.status === 'measured' ? 'passed' : entry.status, message: null }, limits));
    }
  }
  return { cases, blocks, refused: [...refused], stopped: null };
}

interface Tail {
  /** The index of the `test result:` line of the block, or -1. */
  readonly result: number;
  /** Where the read goes on: after the result line, or at the line that ended the search. */
  readonly next: number;
  /** The suite in force at `next`. */
  readonly suite: string;
}

/**
 * What follows the list of the block that ends at `end`. Without a section the result line is the first one. A section
 * (`failures:` or `successes:`) holds the captured output of tests, which can print any line: the text after a line
 * `---- name stdout ----` is skipped up to the next section header, and the result line must then follow an empty line and
 * the closing names. A line `running N tests` outside captured output starts the next block and ends the search; it is a
 * single pass, so that no line is looked at twice.
 */
function tailOf(lines: readonly string[], end: number, failed: ReadonlySet<string>, suite: string): Tail {
  let sections = false;
  let captured = false;
  let named = suite;
  for (let at = end + 1; at < lines.length; at += 1) {
    const line = lines[at]!;
    if (SECTION.test(line)) {
      sections = true;
      captured = false;
    } else if (captured) {
      continue;
    } else if (sections && CAPTURE.test(line)) {
      captured = true;
    } else if (RUNNING.test(line)) {
      return { result: -1, next: at, suite: named };
    } else if (line.startsWith('test result:') && (!sections || endsSections(lines, at, failed))) {
      return { result: at, next: at + 1, suite };
    } else {
      named = suiteOf(line) ?? named;
    }
  }
  return { result: -1, next: lines.length, suite: named };
}

/** Whether the result line at `at` follows an empty line and the closing names of a section: those of the failed tests under `failures:`, any under `successes:`. */
function endsSections(lines: readonly string[], at: number, failed: ReadonlySet<string>): boolean {
  if (lines[at - 1] !== '') return false;
  let from = at - 2;
  while (from >= 0 && NAME.test(lines[from]!)) from -= 1;
  if (lines[from] === 'successes:') return true;
  if (lines[from] !== 'failures:') return false;
  const names = new Set(lines.slice(from + 1, at - 1).map((line) => line.slice(4)));
  return names.size === failed.size && [...names].every((name) => failed.has(name));
}

interface Listed {
  readonly entries: readonly Entry[];
  /** A line of the list that is neither a case nor a note about a slow test. */
  readonly stray: boolean;
}

function listOf(caseLines: readonly string[]): Listed {
  const entries: Entry[] = [];
  let stray = false;
  for (const line of caseLines) {
    if (line.startsWith('test ') && SLOW_NOTE.test(line)) continue;
    const entry = entryOf(line);
    if (entry === undefined) stray = true;
    else entries.push(entry);
  }
  return { entries, stray };
}

/** The entries of a block, or the rule that refuses it. */
function judge(announced: number, listed: Listed, resultLine: string | undefined): readonly Entry[] | string {
  const { entries } = listed;
  if (listed.stray) return RULES.line;
  if (entries.length !== announced) return RULES.count;
  if (new Set(entries.map((entry) => entry.name)).size !== entries.length) return RULES.twice;
  if (resultLine === undefined) return RULES.open;
  const result = RESULT.exec(resultLine);
  const count = (status: Entry['status']): number => entries.filter((entry) => entry.status === status).length;
  if (result === null || Number(result[1]) !== count('passed') || Number(result[2]) !== count('failed') || Number(result[3]) !== count('skipped') || Number(result[4]) !== count('measured')) return RULES.result;
  return entries;
}
