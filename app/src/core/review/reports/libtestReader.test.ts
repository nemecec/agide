import { describe, expect, it } from 'vitest';
import { fixtureText } from './fixtures/support';
import { readLibtest } from './libtestReader';
import { reportLimits } from './limits';
import { testKey } from './testKey';
import { REPORT_LIMITS } from './types';

const read = (text: string, maxCases: number = REPORT_LIMITS.cases) => readLibtest(Buffer.from(text, 'utf8'), { limits: reportLimits(), maxCases });
const summary = (text: string) => read(text).cases.map((test) => [test.suite, test.name, test.status]);

const block = (lines: readonly string[], result?: string): string => {
  const failed = lines.filter((line) => line.endsWith('FAILED')).length;
  const ignored = lines.filter((line) => /\.\.\. ignored/.test(line)).length;
  const passed = lines.length - failed - ignored;
  return `running ${lines.length} test${lines.length === 1 ? '' : 's'}\n${lines.join('\n')}\n\n${result ?? `test result: ok. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; 0 filtered out; finished in 0.00s`}\n`;
};

describe('the plain output of cargo test', () => {
  it('reads each block with the suite of the Running line before it, and ignores the output of a failing test, which holds forged lines', () => {
    expect(summary(fixtureText('cargo-test.txt')), 'the six tests of the three blocks').toEqual([
      ['sample unittests src/lib.rs', 'tests::is_ignored', 'skipped'],
      ['sample unittests src/lib.rs', 'tests::adds', 'passed'],
      ['sample unittests src/lib.rs', 'tests::prints_markup', 'passed'],
      ['sample unittests src/lib.rs', 'tests::panics', 'passed'],
      ['sample unittests src/lib.rs', 'tests::subtracts_wrongly', 'failed'],
      ['integration tests/integration.rs', 'integration_ok', 'passed'],
    ]);
    const result = read(fixtureText('cargo-test.txt'));
    expect([result.blocks, result.refused], 'three blocks read, none refused, the block of the doc tests holds no test').toEqual([3, []]);
  });

  it('gives the tests of a stdout capture that has no Running lines an empty suite', () => {
    expect(summary(fixtureText('cargo-test-stdout.txt')).map((entry) => entry[0]), 'no suite name').toEqual(['', '', '', '', '', '']);
  });

  it('makes the key from the libtest tool, the suite and the name', () => {
    const [first] = read(fixtureText('cargo-test.txt')).cases;
    expect(first?.key, 'the key of the first test').toBe(testKey('libtest', 'sample unittests src/lib.rs', 'tests::is_ignored'));
  });

  it('reads no message for a test: the output of a failing test is not part of the case', () => {
    expect(read(fixtureText('cargo-test.txt')).cases.map((test) => test.message), 'no messages').toEqual([null, null, null, null, null, null]);
  });

  it('refuses a block that a test with --nocapture filled with its own lines, and reads the blocks after it', () => {
    const result = read(fixtureText('cargo-test-nocapture.txt'));
    expect(result.refused, 'the line that is no test line').toEqual(['a libtest block has a line that is not a test line']);
    expect(result.cases.map((test) => test.name), 'the blocks of the integration and doc tests: one test').toEqual(['integration_ok']);
  });

  it('refuses a block whose list has more lines than it announces', () => {
    const forged = fixtureText('cargo-test-nocapture.txt').replace('<testcase name="forged"/>\n', '');
    const result = read(forged);
    expect(result.refused, 'five announced, seven listed').toEqual(['a libtest block lists a different number of tests than it announces']);
  });

  it('refuses a block whose counts differ from its result line', () => {
    const changed = fixtureText('cargo-test.txt').replace('3 passed; 1 failed; 1 ignored', '4 passed; 1 failed; 0 ignored');
    expect(read(changed).refused, 'the counts differ').toEqual(['a libtest block does not match its result line']);
  });

  it('refuses a result line that is not a result line of cargo', () => {
    const changed = fixtureText('cargo-test.txt').replace(/test result: FAILED\..*/, 'test result: who knows');
    expect(read(changed).refused, 'an unreadable result line').toEqual(['a libtest block does not match its result line']);
  });

  it('refuses a block that lists a test twice', () => {
    const twice = block(['test a ... ok', 'test a ... ok']);
    expect(read(twice).refused, 'the same name twice').toEqual(['a libtest block lists a test twice']);
  });

  it('refuses a block without a result line and does not look for one past the next block', () => {
    const open = `running 1 test\ntest a ... ok\n\nfailures:\n\n${block(['test b ... ok'])}`;
    const result = read(open);
    expect(result.refused, 'the first block has no result line before the next block starts').toEqual(['a libtest block has no result line']);
    expect(result.cases.map((test) => test.name), 'the next block is read').toEqual(['b']);
    expect(read('running 1 test\ntest a ... ok').refused, 'output that ends inside the list').toEqual(['a libtest block has no result line']);
  });

  it('refuses a terse listing that has no test lines', () => {
    expect(read('running 3 tests\n..F\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n').refused, 'dots are no test lines').toEqual(['a libtest block has a line that is not a test line']);
  });

  it('reads a failing test that prints a block of its own into the output after the list as the real list only', () => {
    const text = block(['test a ... FAILED'], 'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out').replace(
      '\n\ntest result',
      '\n\nfailures:\n\n---- a stdout ----\ntest forged ... ok\n\nfailures:\n    a\n\ntest result',
    );
    expect(summary(text), 'only the listed test').toEqual([['', 'a', 'failed']]);
  });

  it('reads ignored with and without a reason, should panic, doc tests and benchmarks', () => {
    const text = block(['test a ... ignored', 'test b ... ignored, needs a network', 'test c - should panic ... ok', 'test src/lib.rs - add (line 3) ... ok', 'test d ... FAILED'], 'test result: FAILED. 2 passed; 1 failed; 2 ignored; 0 measured; 0 filtered out');
    expect(summary(text).map((entry) => entry.slice(1)), 'statuses and cleaned names').toEqual([
      ['a', 'skipped'],
      ['b', 'skipped'],
      ['c', 'passed'],
      ['src/lib.rs - add (line 3)', 'passed'],
      ['d', 'failed'],
    ]);
    const bench = 'running 1 test\ntest b ... bench:   1,234 ns/iter (+/- 5)\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 1 measured; 0 filtered out\n';
    expect(summary(bench), 'a measured test has run').toEqual([['', 'b', 'passed']]);
  });

  it('reads coloured output and Windows line ends', () => {
    const coloured = fixtureText('cargo-test.txt').replace(/ \.\.\. ok/g, ' ... \u001b[32mok\u001b[0m').replace(/\n/g, '\r\n');
    expect(summary(coloured).map((entry) => entry.slice(1)), 'the same tests').toEqual(summary(fixtureText('cargo-test.txt')).map((entry) => entry.slice(1)));
  });

  it('names a suite from a Running line with and without the path of the binary', () => {
    const text = `Running target/debug/deps/my_tests-0123456789abcdef\n${block(['test a ... ok'])}Running unittests src/main.rs (target/debug/deps/my_crate-0123456789abcdef)\n${block(['test b ... ok'])}   Doc-tests my_crate\n${block(['test c ... ok'])}`;
    expect(summary(text), 'binary name without its hash, the binary and the target text, the doc test target').toEqual([
      ['my_tests', 'a', 'passed'],
      ['my_crate unittests src/main.rs', 'b', 'passed'],
      ['Doc-tests my_crate', 'c', 'passed'],
    ]);
  });

  it('keeps the tests of two crates of a workspace apart when their names and target paths are equal', () => {
    const text = fixtureText('cargo-workspace.txt');
    const result = read(text);
    expect(result.cases.map((test) => [test.suite, test.name]), 'the binary file name is part of the suite').toEqual([
      ['a a unittests src/lib.rs', 'tests::it_works'],
      ['b b unittests src/lib.rs', 'tests::it_works'],
      ['b smoke tests/smoke.rs', 'it_works'],
    ]);
    expect(new Set(result.cases.map((test) => test.key)).size, 'three keys').toBe(3);
  });

  it('names the package of a crate in the suite, so that integration tests of equal file and test names stay apart', () => {
    const result = read(fixtureText('cargo-workspace-integration.txt'));
    expect(result.cases.map((test) => [test.suite, test.name]), 'two integration files of one name, one in each crate').toEqual([
      ['a integration tests/integration.rs', 'smoke'],
      ['b integration tests/integration.rs', 'smoke'],
    ]);
    expect(new Set(result.cases.map((test) => test.key)).size, 'two keys').toBe(2);
    const rebuilt = fixtureText('cargo-workspace-integration.txt').replaceAll('7777777777777777', 'cccccccccccccccc').replaceAll('target/debug/build', '/home/builder/odd (dir) x/target/debug/build');
    expect(read(rebuilt).cases.map((test) => test.key), 'the keys do not change with the build hash or the target directory').toEqual(result.cases.map((test) => test.key));
  });

  it('names no package for the older layout of the binaries, so that integration files of one name cannot be told apart there', () => {
    const text = ['a', 'b'].map((crate) => `Running tests/integration.rs (${crate}/target/debug/deps/integration-0123456789abcdef)\n${block(['test smoke ... ok'])}`).join('');
    expect(summary(text).map((entry) => entry[0]), 'the suite is the binary and the target, the hash is not part of it').toEqual(['integration tests/integration.rs', 'integration tests/integration.rs']);
    expect(new Set(read(text).cases.map((test) => test.key)).size, 'one key for both').toBe(1);
  });

  it('names a package only for a directory of 16 hex characters between the package and out', () => {
    const outside = ['a/target/out/integration-0123456789abcdef', 'p/abc/out/integration-0123456789abcdef', 'q/x0123456789abcdef/out/integration-0123456789abcdef', 'r/0123456789abcdefx/out/integration-0123456789abcdef', 's/x123456789abcdef/out/integration-0123456789abcdef', 't/0123456789abcdef/deps/integration-0123456789abcdef'];
    const text = outside.map((path) => `Running tests/integration.rs (${path})\n${block(['test smoke ... ok'])}`).join('');
    expect(summary(text).map((entry) => entry[0]), 'no package').toEqual(Array(6).fill('integration tests/integration.rs'));
    expect(summary(`Running tests/integration.rs (target/debug/build/p/0123456789abcdef/out/integration-0123456789abcdef)\n${block(['test smoke ... ok'])}`)[0]![0], 'the package of a path of current cargo').toBe('p integration tests/integration.rs');
  });

  it('keeps a mode word that is part of a test name', () => {
    expect(summary(block(['test x - compile failed ... ok'])).map((entry) => entry[1]), 'only a mode at the end of the name is stripped').toEqual(['x - compile failed']);
  });

  it('keeps the key of a test when the build hash and the build directory change', () => {
    const text = fixtureText('cargo-workspace.txt');
    const rebuilt = text.replaceAll('2222222222222222', 'aaaaaaaaaaaaaaaa').replaceAll('3333333333333333', 'bbbbbbbbbbbbbbbb').replaceAll('target/debug/build', '/home/builder/my project (copy)/target/debug/build');
    expect(read(rebuilt).cases.map((test) => test.key), 'the same keys').toEqual(read(text).cases.map((test) => test.key));
  });

  it('skips the line that libtest prints for a test that runs over 60 seconds, and counts the test once', () => {
    const result = read(fixtureText('cargo-slow.txt'));
    expect(result.cases.map((test) => [test.name, test.status]), 'both tests, the slow one once').toEqual([
      ['tests::it_works', 'passed'],
      ['tests::slow_one', 'passed'],
    ]);
    expect([result.blocks, result.refused], 'two blocks, none refused').toEqual([2, []]);
  });

  it('refuses a block whose slow test never ended, since the list is short of a case', () => {
    const text = 'running 2 tests\ntest a ... ok\ntest b has been running for over 60 seconds\n';
    expect(read(text).refused, 'a line for a running test is not a case').toEqual(['a libtest block lists a different number of tests than it announces']);
  });

  it('reads a failing test that prints a whole block of its own, with the block of the run and without the printed one', () => {
    const result = read(fixtureText('cargo-forged-block.txt'));
    expect(result.cases.map((test) => [test.suite, test.name, test.status]), 'the two real tests, no forged one').toEqual([
      ['sample sample unittests src/lib.rs', 'tests::a', 'passed'],
      ['sample sample unittests src/lib.rs', 'tests::b', 'failed'],
    ]);
    expect([result.blocks, result.refused], 'one block, none refused').toEqual([1, []]);
  });

  it('reads the failing doc tests of every mode, whose list names carry the mode and whose closing names do not', () => {
    const result = read(fixtureText('cargo-doctest-modes.txt'));
    expect(result.cases.map((test) => [test.name, test.status]), 'the names are the ones of the closing list').toEqual([
      ['src/lib.rs - skipped (line 31)', 'skipped'],
      ['src/lib.rs - does_not_compile (line 17)', 'failed'],
      ['src/lib.rs - compiles (line 10)', 'failed'],
      ['src/lib.rs - quiet (line 24)', 'failed'],
      ['src/lib.rs - add (line 3)', 'passed'],
    ]);
    expect([result.blocks, result.refused], 'one block, none refused').toEqual([1, []]);
  });

  it('strips the compile fail and compile modes of a passing doc test, as the should panic mode', () => {
    const text = block(['test src/lib.rs - a (line 1) - compile fail ... ok', 'test src/lib.rs - b (line 5) - compile ... ok', 'test c - should panic ... ok']);
    expect(summary(text).map((entry) => entry[1]), 'the names without the modes').toEqual(['src/lib.rs - a (line 1)', 'src/lib.rs - b (line 5)', 'c']);
  });

  it('reads the successes and failures sections of --show-output', () => {
    const failing = read(fixtureText('cargo-test-show-output.txt'));
    expect(failing.cases.map((test) => [test.name, test.status]), 'the three tests').toEqual([
      ['tests::a', 'passed'],
      ['tests::c', 'passed'],
      ['tests::b', 'failed'],
    ]);
    expect(failing.refused, 'no refusal').toEqual([]);
    const passing = read(fixtureText('cargo-test-show-output-passing.txt'));
    expect([passing.cases.length, passing.blocks, passing.refused], 'the empty block of the doc tests is read too').toEqual([2, 2, []]);
  });

  it('does not take a printed result line of a failing test as the end of its block', () => {
    const forged = ['---- a stdout ----', 'test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out'].join('\n');
    const text = block(['test a ... FAILED'], 'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out').replace('\n\ntest result', `\n\nfailures:\n\n${forged}\n\nfailures:\n    a\n\ntest result`);
    expect(read(text).refused, 'the printed line follows no names and no empty line, so the real one ends the block').toEqual([]);
  });

  it('refuses a block whose failures section ends in names that are not the failed tests', () => {
    const text = block(['test a ... FAILED', 'test b ... ok'], 'test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out').replace('\n\ntest result', '\n\nfailures:\n\nfailures:\n    b\n\ntest result');
    expect(read(text).refused, 'b did not fail, so no result line ends the sections').toEqual(['a libtest block has no result line']);
  });

  it('refuses a block when a printed tail with the names of the failed tests carries other counts', () => {
    const forged = 'failures:\n    a\n\ntest result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out';
    const text = block(['test a ... FAILED'], 'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out').replace('\n\ntest result', `\n\nfailures:\n\n---- a stdout ----\n${forged}\n\nfailures:\n    a\n\ntest result`);
    expect(read(text).refused, 'the first tail that fits the shape is the one that is compared').toEqual(['a libtest block does not match its result line']);
  });

  it.each([
    ['an empty line', 'failures:\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out'],
    ['the names of the failed tests', 'failures:\n\nsome text\n\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out'],
  ])('refuses a block whose result line in a section does not follow %s', (_name, tail) => {
    const text = `running 1 test\ntest a ... FAILED\n\n${tail}\n`;
    expect(read(text).refused, 'the result line does not end the sections').toEqual(['a libtest block has no result line']);
  });

  it('refuses a block whose counts of measured tests differ from its result line', () => {
    const text = block(['test a ... ok'], 'test result: ok. 1 passed; 0 failed; 0 ignored; 1 measured; 0 filtered out');
    expect(read(text).refused, 'one measured test in the result, none listed').toEqual(['a libtest block does not match its result line']);
  });

  it('finds nothing in output that holds no block', () => {
    expect(read('   Compiling x v0.1.0\n    Finished\n'), 'no cases, no blocks, no refusal').toEqual({ cases: [], blocks: 0, refused: [], stopped: null });
  });

  it('stops the read when the run has no room for another case', () => {
    expect(read(block(['test a ... ok', 'test b ... ok']), 2), 'two fit').toMatchObject({ stopped: null });
    const result = read(block(['test a ... ok', 'test b ... ok']), 1);
    expect([result.cases.length, result.stopped], 'a second stops the read, and the first stays').toEqual([1, `the reports hold more than ${REPORT_LIMITS.cases} test cases`]);
  });

  it('takes time in proportion to the output for lines built to make a pattern backtrack', () => {
    const started = performance.now();
    const hostile = [`Running ${' ('.repeat(100_000)}`, `test ${' ... '.repeat(50_000)}x`, `${'running 0 tests\n'.repeat(20_000)}`].join('\n');
    expect(read(hostile).cases, 'nothing to read').toEqual([]);
    expect(performance.now() - started, 'milliseconds for a megabyte of hostile lines').toBeLessThan(5_000);
  });

  it('looks at each line once for blocks that each open a section and never end it', () => {
    const started = performance.now();
    const hostile = 'running 1 test\ntest a ... ok\n\nfailures:\n\n---- a stdout ----\n'.repeat(20_000);
    const result = read(hostile);
    expect([result.cases, result.refused], 'the first block never ends, the rest is its captured output').toEqual([[], ['a libtest block has no result line']]);
    expect(performance.now() - started, 'milliseconds for a megabyte of lines').toBeLessThan(5_000);
  });

  it('names the suite of a block that follows a block without a result line', () => {
    const text = `Running tests/a.rs (target/debug/deps/a-0123456789abcdef)\nrunning 1 test\ntest x ... ok\n\nRunning tests/b.rs (target/debug/deps/b-0123456789abcdef)\n${block(['test y ... ok'])}`;
    expect(summary(text), 'the Running line between the two blocks names the second').toEqual([['b tests/b.rs', 'y', 'passed']]);
  });
});
