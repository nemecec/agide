import { existsSync, mkdirSync, symlinkSync, truncateSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { fixture, fixtureText, junitOf, makeRoots, put, removeRoots, type Roots } from './fixtures/support';
import { reportLimits, type ReportLimits } from './limits';
import { createReportReader, removeCommittedReports, type ReportReaderOptions } from './readReports';
import { nodeReportFs, type ReportFs } from './reportFiles';
import { REPORT_LIMITS, type CheckReports, type ParsedRun } from './types';

afterEach(() => removeRoots());

interface Extra {
  readonly output?: string;
  readonly truncated?: boolean;
  readonly options?: ReportReaderOptions;
  readonly signal?: AbortSignal;
}

const read = (roots: Roots, reports: Partial<CheckReports>, extra: Extra = {}): Promise<ParsedRun> =>
  createReportReader(extra.options).read({
    checkout: roots.checkout,
    tempDirectory: roots.temp,
    reports: { junit: [], libtest: false, ...reports },
    output: Buffer.from(extra.output ?? '', 'utf8'),
    outputTruncated: extra.truncated ?? false,
    signal: extra.signal ?? new AbortController().signal,
  });

const counts = (run: ParsedRun) => ({ executed: run.executed, passed: run.passed, failed: run.failed, skipped: run.skipped });
const limited = (patch: Partial<ReportLimits>): Extra => ({ options: { limits: patch } });

describe('a read without a report source', () => {
  it('reads nothing and says that no source is configured, also for an entry that names none', async () => {
    const roots = makeRoots('none');
    const fs: ReportFs = { ...nodeReportFs, lstat: () => Promise.reject(new Error('the file system must not be touched')) };
    const run = await read(roots, {}, { options: { fs } });
    expect(run, 'an empty run').toEqual({ source: null, status: 'not_configured', refusal: null, files: 0, bytes: 0, executed: 0, passed: 0, failed: 0, skipped: 0, cases: [] });
  });
});

describe('reading JUnit reports', () => {
  it('counts the cases of one file and names the source, the file and its bytes', async () => {
    const roots = makeRoots('one');
    const xml = junitOf({ passed: ['a', 'b'], failed: ['c'], skipped: ['d'] });
    put(`${roots.checkout}/reports/junit.xml`, xml);
    const run = await read(roots, { junit: ['reports/*.xml'] });
    expect([run.source, run.status, run.refusal, run.files, run.bytes], 'a parsed run of one file').toEqual(['junit', 'parsed', null, 1, Buffer.byteLength(xml)]);
    expect(counts(run), 'three executed, one skipped').toEqual({ executed: 3, passed: 2, failed: 1, skipped: 1 });
    expect(run.cases.map((test) => test.name), 'the cases in report order').toEqual(['a', 'b', 'c', 'd']);
  });

  it('reads the samples of the test tools from the places the tools write them', async () => {
    const roots = makeRoots('tools');
    put(`${roots.checkout}/reports/junit.xml`, fixture('vitest-junit.xml'));
    put(`${roots.checkout}/target/nextest/ci/junit.xml`, fixture('nextest-junit.xml'));
    put(`${roots.checkout}/build/test-results/test/TEST-sample.MathTest.xml`, fixture('gradle-junit.xml'));
    const run = await read(roots, { junit: ['reports/junit.xml', 'target/nextest/ci/junit.xml', 'build/test-results/**/TEST-*.xml'] });
    expect([run.status, run.files], 'three files parsed').toEqual(['parsed', 3]);
    expect(counts(run), 'the three reports together').toEqual({ executed: 13, passed: 9, failed: 4, skipped: 3 });
  });

  it('reads a report in the temporary directory of the run', async () => {
    const roots = makeRoots('temp');
    put(`${roots.temp}/out/junit.xml`, junitOf({ passed: ['a'] }));
    const run = await read(roots, { junit: ['$TMPDIR/out/*.xml'] });
    expect([run.status, run.passed], 'read from the temporary directory').toEqual(['parsed', 1]);
  });

  it('says missing, with the reason, when no file matches', async () => {
    const roots = makeRoots('missing');
    put(`${roots.checkout}/other/junit.xml`, junitOf({ passed: ['a'] }));
    const run = await read(roots, { junit: ['reports/*.xml'] });
    expect([run.status, run.refusal, run.files, run.cases], 'nothing matched').toEqual(['missing', 'no file matched the junit globs of check.reports', 0, []]);
  });

  it('keeps a test failed when another file of the run names it as passed, whichever file comes first', async () => {
    const roots = makeRoots('twice');
    put(`${roots.checkout}/r/a.xml`, junitOf({ failed: ['t'], message: 'real failure' }));
    put(`${roots.checkout}/r/b.xml`, junitOf({ passed: ['t'] }));
    const run = await read(roots, { junit: ['r/*.xml'] });
    expect(run.cases.map((test) => [test.name, test.status, test.message]), 'one case, failed').toEqual([['t', 'failed', 'real failure']]);
    const reverse = makeRoots('twice-reverse');
    put(`${reverse.checkout}/r/a.xml`, junitOf({ passed: ['t'] }));
    put(`${reverse.checkout}/r/b.xml`, junitOf({ failed: ['t'], message: 'real failure' }));
    expect((await read(reverse, { junit: ['r/*.xml'] })).cases.map((test) => test.status), 'the later failure wins').toEqual(['failed']);
  });

  it('keeps a test failed when the same file lists it twice', async () => {
    const roots = makeRoots('samefile');
    put(`${roots.checkout}/r.xml`, '<testsuites><testsuite name="s"><testcase classname="c" name="t"><failure message="x"/></testcase><testcase classname="c" name="t"/></testsuite></testsuites>');
    const run = await read(roots, { junit: ['r.xml'] });
    expect([run.cases.length, run.failed, run.passed], 'one failed case').toEqual([1, 1, 0]);
  });

  it('refuses a file that is a link and names the rule, and leaves the run refused when nothing else is read', async () => {
    const roots = makeRoots('link');
    put(`${roots.outside}/real.xml`, junitOf({ passed: ['a'] }));
    mkdirSync(`${roots.checkout}/r`);
    symlinkSync(`${roots.outside}/real.xml`, `${roots.checkout}/r/junit.xml`);
    const run = await read(roots, { junit: ['r/*.xml'] });
    expect([run.status, run.refusal, run.cases], 'refused, no case read through the link').toEqual(['refused', 'a report file is a link', []]);
  });

  it('is partial when one file is read and another is refused, and keeps the cases of the file that is read', async () => {
    const roots = makeRoots('mixed');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a'] }));
    put(`${roots.checkout}/r/b.xml`, 'not xml');
    const run = await read(roots, { junit: ['r/*.xml'] });
    expect([run.status, run.refusal, run.files, run.passed], 'one read, one refused').toEqual(['partial', 'the XML is not well-formed or uses an entity that is not defined', 1, 1]);
  });

  it('refuses an external entity without reading the file it names, and the refusal holds no report text', async () => {
    const roots = makeRoots('xxe');
    const canary = put(`${roots.outside}/canary.txt`, 'CANARY-CONTENT-THAT-MUST-NOT-APPEAR');
    put(`${roots.checkout}/r.xml`, `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY xxe SYSTEM "file://${canary}">]><testsuites><testsuite name="REPORT-TEXT-MARKER"><testcase name="&xxe;"/></testsuite></testsuites>`);
    const run = await read(roots, { junit: ['r.xml'] });
    expect([run.status, run.cases], 'refused with no case').toEqual(['refused', []]);
    expect(JSON.stringify(run), 'neither the canary nor the report text is in the result').not.toMatch(/CANARY|REPORT-TEXT-MARKER/);
  });

  it.each([
    ['a billion laughs document', '<!DOCTYPE l [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]><testsuites><testsuite name="&b;"/></testsuites>'],
    ['an undeclared entity', '<testsuites><testsuite name="&nope;"/></testsuites>'],
    ['deep nesting', `<testsuites>${'<a>'.repeat(100_000)}`],
    ['one huge attribute', `<testsuites><testsuite name="${'x'.repeat(2 * 1024 * 1024)}"/></testsuites>`],
    ['an empty file', ''],
  ])('returns a refused run for %s and does not throw', async (_name, xml) => {
    const roots = makeRoots('hostile');
    put(`${roots.checkout}/r.xml`, xml);
    const run = await read(roots, { junit: ['r.xml'] });
    expect([run.status, run.cases.length], 'refused').toEqual(['refused', 0]);
  });

  it('refuses a sparse file one byte over the default size limit', async () => {
    const roots = makeRoots('sparse');
    put(`${roots.checkout}/r.xml`);
    truncateSync(`${roots.checkout}/r.xml`, REPORT_LIMITS.fileBytes + 1);
    const run = await read(roots, { junit: ['r.xml'] });
    expect([run.status, run.refusal], 'over the size limit').toEqual(['refused', 'a report file is over the size limit']);
  });

  it('refuses a file that grows past the size limit while it is read', async () => {
    const roots = makeRoots('grow');
    const xml = junitOf({ passed: ['a'] });
    put(`${roots.checkout}/r.xml`, xml);
    const fs: ReportFs = {
      ...nodeReportFs,
      open: async (path, flags) => {
        const handle = await nodeReportFs.open(path, flags);
        const original = handle.stat.bind(handle);
        handle.stat = ((options: { bigint: true }) => original(options).then((info) => Object.create(info, { size: { value: 1n } }))) as typeof handle.stat;
        return handle;
      },
    };
    const run = await read(roots, { junit: ['r.xml'] }, { options: { fs, limits: { fileBytes: 10 } } });
    expect([run.status, run.refusal], 'the descriptor said small, the bytes were not').toEqual(['refused', 'a report file is over the size limit']);
  });

  /** A file system whose descriptors answer a size of one byte, whatever the file holds. */
  const understating: ReportFs = {
    ...nodeReportFs,
    open: async (path, flags) => {
      const handle = await nodeReportFs.open(path, flags);
      const original = handle.stat.bind(handle);
      handle.stat = ((options: { bigint: true }) => original(options).then((info) => Object.create(info, { size: { value: 1n } }))) as typeof handle.stat;
      return handle;
    },
  };

  it('counts the bytes that it read against the total, not the sizes that the descriptors gave', async () => {
    const roots = makeRoots('totalread');
    const xml = junitOf({ passed: ['a'] }).replace('<testsuites>', `<testsuites>${' '.repeat(100)}`);
    const size = Buffer.byteLength(xml);
    for (const name of ['a', 'b', 'c']) put(`${roots.checkout}/r/${name}.xml`, xml);
    const run = await read(roots, { junit: ['r/*.xml'] }, { options: { fs: understating, limits: { totalBytes: 2 * size } } });
    expect([run.status, run.refusal, run.files, run.bytes], 'two files fit, the third finds the total used up, and the bytes are the ones read').toEqual(['partial', 'the report files together are over the size limit', 2, 2 * size]);
  });

  it('lets a file that grows read no more than what is left of the total, and names the total as the limit', async () => {
    const roots = makeRoots('growtotal');
    const xml = junitOf({ passed: ['a'] }).replace('<testsuites>', `<testsuites>${' '.repeat(300)}`);
    put(`${roots.checkout}/r.xml`, xml);
    const run = await read(roots, { junit: ['r.xml'] }, { options: { fs: understating, limits: { totalBytes: 200 } } });
    expect([run.status, run.refusal, run.bytes], 'the read ends at the room left of the total, and the total is the limit named').toEqual(['partial', 'the report files together are over the size limit', 0]);
  });

  it('fails with the error of the app when a read fails for a reason other than the report', async () => {
    const roots = makeRoots('eio');
    put(`${roots.checkout}/r.xml`, junitOf({ passed: ['a'] }));
    const fs: ReportFs = {
      ...nodeReportFs,
      open: async (path, flags) => {
        const handle = await nodeReportFs.open(path, flags);
        handle.read = (() => Promise.reject(new Error('EIO'))) as typeof handle.read;
        return handle;
      },
    };
    await expect(read(roots, { junit: ['r.xml'] }, { options: { fs } }), 'the app failure is thrown').rejects.toThrow('EIO');
  });
});

describe('the limits of one read', () => {
  it('stops at the total of the bytes, keeps what it read before, and is partial', async () => {
    const roots = makeRoots('total');
    const xml = junitOf({ passed: ['a'] });
    put(`${roots.checkout}/r/a.xml`, xml);
    put(`${roots.checkout}/r/b.xml`, xml.replace('"a"', '"b"'));
    const size = Buffer.byteLength(xml);
    const run = await read(roots, { junit: ['r/*.xml'] }, limited({ totalBytes: size + 1 }));
    expect([run.status, run.refusal, run.files, run.cases.map((test) => test.name)], 'the second file does not fit').toEqual(['partial', 'the report files together are over the size limit', 1, ['a']]);
    expect((await read(roots, { junit: ['r/*.xml'] }, limited({ totalBytes: 2 * size }))).status, 'two files fit a total of twice the size').toBe('parsed');
  });

  it('does not read a file whose size does not fit what the total has left', async () => {
    const roots = makeRoots('totalfit');
    const xml = junitOf({ passed: ['a'] });
    put(`${roots.checkout}/r/a.xml`, xml);
    put(`${roots.checkout}/r/b.xml`, xml.replace('"a"', '"b"'));
    const reads: string[] = [];
    const fs: ReportFs = {
      ...nodeReportFs,
      open: async (path, flags) => {
        const handle = await nodeReportFs.open(path, flags);
        const original = handle.read.bind(handle);
        handle.read = ((...args: unknown[]) => (reads.push(path), (original as (...rest: unknown[]) => unknown)(...args))) as typeof handle.read;
        return handle;
      },
    };
    await read(roots, { junit: ['r/*.xml'] }, { options: { fs, limits: { totalBytes: Buffer.byteLength(xml) + 1 } } });
    expect(new Set(reads).size, 'the first file is read, the second is not').toBe(1);
  });

  it('stops at the number of cases of the run and takes none of the file that went over', async () => {
    const roots = makeRoots('cases');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a1', 'a2'] }));
    put(`${roots.checkout}/r/b.xml`, junitOf({ passed: ['b1', 'b2'] }));
    const run = await read(roots, { junit: ['r/*.xml'] }, limited({ cases: 3 }));
    expect([run.status, run.refusal, run.files, run.cases.map((test) => test.name)], 'the second file would pass the limit').toEqual(['partial', 'the reports hold more than 3 test cases', 1, ['a1', 'a2']]);
  });

  it('counts the entries of the cases, so that a repeated name does not give room back', async () => {
    const roots = makeRoots('casesrepeat');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['t', 't'] }));
    put(`${roots.checkout}/r/b.xml`, junitOf({ passed: ['t', 't'] }));
    const run = await read(roots, { junit: ['r/*.xml'] }, limited({ cases: 3 }));
    expect([run.status, run.cases.length], 'four entries against a limit of three').toEqual(['partial', 1]);
  });

  it('is partial and names the limit when the search for files ran out', async () => {
    const roots = makeRoots('walk');
    for (const name of ['a', 'b', 'c']) put(`${roots.checkout}/r/${name}.xml`, junitOf({ passed: [name] }));
    const run = await read(roots, { junit: ['r/*.xml'] }, limited({ files: 2 }));
    expect([run.status, run.refusal, run.files], 'two files read, the limit named').toEqual(['partial', 'more report files matched than the limit allows', 2]);
  });

  it('ends the read at the time limit, with the fake clock moved by the first open', async () => {
    const roots = makeRoots('time');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a'] }));
    put(`${roots.checkout}/r/b.xml`, junitOf({ passed: ['b'] }));
    let time = 0;
    const fs: ReportFs = { ...nodeReportFs, open: (path, flags) => ((time += REPORT_LIMITS.milliseconds + 1), nodeReportFs.open(path, flags)) };
    const run = await read(roots, { junit: ['r/*.xml'] }, { options: { fs, now: () => time } });
    expect([run.status, run.refusal, run.files], 'the first file is opened and the clock then passes the limit').toEqual(['partial', 'the read reached its time limit', 0]);
  });

  it('ends the read at the time limit when the clock passes it during the check of a file', async () => {
    const roots = makeRoots('timebetween');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a'] }));
    put(`${roots.checkout}/r/b.xml`, junitOf({ passed: ['b'] }));
    let time = 0;
    const fs: ReportFs = { ...nodeReportFs, realpath: (path) => ((time += path.endsWith('a.xml') ? REPORT_LIMITS.milliseconds + 1 : 0), nodeReportFs.realpath(path)) };
    const run = await read(roots, { junit: ['r/*.xml'] }, { options: { fs, now: () => time, limits: { milliseconds: REPORT_LIMITS.milliseconds } } });
    expect([run.status, run.refusal, run.files], 'the clock passes the limit during the check of the first file').toEqual(['partial', 'the read reached its time limit', 0]);
  });

  it('ends the read between two files when the caller aborts after the first, and keeps the first', async () => {
    const roots = makeRoots('betweenfiles');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a'] }));
    put(`${roots.checkout}/r/b.xml`, junitOf({ passed: ['b'] }));
    const controller = new AbortController();
    const fs: ReportFs = {
      ...nodeReportFs,
      open: async (path, flags) => {
        const handle = await nodeReportFs.open(path, flags);
        const close = handle.close.bind(handle);
        handle.close = (() => (controller.abort(), close())) as typeof handle.close;
        return handle;
      },
    };
    const run = await read(roots, { junit: ['r/*.xml'] }, { options: { fs }, signal: controller.signal });
    expect([run.status, run.refusal, run.files, run.cases.map((test) => test.name)], 'the first file is kept and the second is not opened').toEqual(['partial', 'the read ended at the request of the caller', 1, ['a']]);
  });

  it('ends the search for files at the time limit', async () => {
    const roots = makeRoots('timewalk');
    put(`${roots.checkout}/a/x.xml`, junitOf({ passed: ['a'] }));
    let time = 0;
    const fs: ReportFs = { ...nodeReportFs, opendir: (path) => ((time += REPORT_LIMITS.milliseconds + 1), nodeReportFs.opendir(path)) };
    const run = await read(roots, { junit: ['*/x.xml'] }, { options: { fs, now: () => time } });
    expect([run.status, run.refusal, run.files], 'the walk stopped after its first directory').toEqual(['partial', 'the read reached its time limit', 0]);
  });

  it('ends the read when the caller aborts it', async () => {
    const roots = makeRoots('abort');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a'] }));
    const run = await read(roots, { junit: ['r/*.xml'], libtest: true }, { signal: AbortSignal.abort(), output: fixtureText('cargo-test.txt') });
    expect([run.status, run.refusal, run.cases], 'partial, nothing read').toEqual(['partial', 'the read ended at the request of the caller', []]);
  });
});

describe('reading the libtest text of the output', () => {
  it('reads the blocks of cargo test and names the source, with the bytes of the output', async () => {
    const roots = makeRoots('libtest');
    const output = fixtureText('cargo-test.txt');
    const run = await read(roots, { libtest: true }, { output });
    expect([run.source, run.status, run.refusal, run.files, run.bytes], 'a parsed libtest run').toEqual(['libtest', 'parsed', null, 0, Buffer.byteLength(output)]);
    expect(counts(run), 'four passed, one failed, one ignored').toEqual({ executed: 5, passed: 4, failed: 1, skipped: 1 });
  });

  it('keeps the tests of two workspace crates apart, so that both count as executed', async () => {
    const roots = makeRoots('workspace');
    const run = await read(roots, { libtest: true }, { output: fixtureText('cargo-workspace.txt') });
    expect([run.status, counts(run)], 'three tests, two of them named alike').toEqual(['parsed', { executed: 3, passed: 3, failed: 0, skipped: 0 }]);
  });

  it('is parsed when a test ran over 60 seconds', async () => {
    const roots = makeRoots('slow');
    const run = await read(roots, { libtest: true }, { output: fixtureText('cargo-slow.txt') });
    expect([run.status, run.refusal, run.executed], 'the note of libtest does not refuse the block').toEqual(['parsed', null, 2]);
  });

  it('is partial when the output lost its middle, and keeps what the intact blocks say', async () => {
    const roots = makeRoots('cut');
    const run = await read(roots, { libtest: true }, { output: fixtureText('cargo-test.txt'), truncated: true });
    expect([run.status, run.refusal, run.executed], 'partial with the cut named').toEqual(['partial', 'the output of the check lost its middle, so its libtest text is incomplete', 5]);
    const empty = await read(roots, { libtest: true }, { output: 'nothing', truncated: true });
    expect([empty.status, empty.executed], 'a cut output with no block is partial too').toEqual(['partial', 0]);
  });

  it('is missing when the output has no block', async () => {
    const roots = makeRoots('noblock');
    const run = await read(roots, { libtest: true }, { output: 'Compiling x\nFinished\n' });
    expect([run.status, run.refusal], 'no libtest block').toEqual(['missing', 'the output of the check holds no libtest block']);
  });

  it('is refused when every block is refused and partial when only some are', async () => {
    const roots = makeRoots('refused');
    const bad = 'running 1 test\ngarbage\n\n';
    const refused = await read(roots, { libtest: true }, { output: bad });
    expect([refused.status, refused.refusal], 'one block, refused').toEqual(['refused', 'a libtest block has a line that is not a test line']);
    const partial = await read(roots, { libtest: true }, { output: fixtureText('cargo-test-nocapture.txt') });
    expect([partial.status, partial.executed], 'the forged block is refused, the others are read').toEqual(['partial', 1]);
  });

  it('is partial when the output holds more cases than the run has room for', async () => {
    const roots = makeRoots('libcases');
    const run = await read(roots, { libtest: true }, { output: fixtureText('cargo-test.txt'), ...limited({ cases: 2 }) });
    expect([run.status, run.refusal, run.cases.length], 'two cases taken, the limit named').toEqual(['partial', 'the reports hold more than 2 test cases', 2]);
  });

  it('does not read the output when the time is already over', async () => {
    const roots = makeRoots('libtime');
    put(`${roots.checkout}/r/a.xml`, junitOf({ passed: ['a'] }));
    let time = 0;
    const fs: ReportFs = { ...nodeReportFs, open: (path, flags) => ((time += REPORT_LIMITS.milliseconds + 1), nodeReportFs.open(path, flags)) };
    const run = await read(roots, { junit: ['r/*.xml'], libtest: true }, { output: fixtureText('cargo-test.txt'), options: { fs, now: () => time } });
    expect([run.status, run.refusal, run.cases.length], 'partial, the libtest text is not read').toEqual(['partial', 'the read reached its time limit', 0]);
  });
});

describe('both sources together', () => {
  const nextest = (roots: Roots) => put(`${roots.checkout}/target/nextest/ci/junit.xml`, fixture('nextest-junit.xml'));
  const globs = { junit: ['target/nextest/ci/*.xml'], libtest: true };

  it('merges the cases of a nextest report and the libtest text of a doc-test step, and names the report as the source', async () => {
    const roots = makeRoots('both');
    nextest(roots);
    const run = await read(roots, globs, { output: fixtureText('cargo-test.txt') });
    expect([run.source, run.status, run.refusal, run.files], 'parsed, one file').toEqual(['junit', 'parsed', null, 1]);
    expect(counts(run), 'the same names from two tools are different tests: five executed from the report, five from the text, one skipped').toEqual({ executed: 10, passed: 8, failed: 2, skipped: 1 });
  });

  it('is partial when one source is read and the other finds nothing', async () => {
    const roots = makeRoots('bothpartial');
    nextest(roots);
    const run = await read(roots, globs, { output: 'no block here' });
    expect([run.status, run.refusal], 'the report is read, the text has no block').toEqual(['partial', 'the output of the check holds no libtest block']);
    const other = makeRoots('bothpartial2');
    const second = await read(other, globs, { output: fixtureText('cargo-test.txt') });
    expect([second.status, second.refusal, second.executed], 'the text is read, no file matched').toEqual(['partial', 'no file matched the junit globs of check.reports', 5]);
  });

  it('is refused when one source is refused and the other found nothing, and missing when both found nothing', async () => {
    const roots = makeRoots('bothrefused');
    put(`${roots.checkout}/target/nextest/ci/junit.xml`, 'not xml');
    const refused = await read(roots, globs, { output: 'no block here' });
    expect([refused.status, refused.refusal], 'a refused file and no block').toEqual(['refused', 'the XML is not well-formed or uses an entity that is not defined; the output of the check holds no libtest block']);
    const none = await read(makeRoots('bothmissing'), globs, { output: 'no block here' });
    expect([none.status, none.refusal], 'nothing from either').toEqual(['missing', 'no file matched the junit globs of check.reports; the output of the check holds no libtest block']);
  });
});

describe('the reader with its default limits', () => {
  it('uses the limits of the record', () => {
    expect(reportLimits(), 'the defaults are the limits of the record').toEqual(REPORT_LIMITS);
  });
});

describe('removing the reports that a checkout holds before the run', () => {
  const remove = (roots: Roots, junit: string[], extra: Pick<Extra, 'options' | 'signal'> = {}) =>
    removeCommittedReports({ checkout: roots.checkout, tempDirectory: roots.temp, junit, signal: extra.signal ?? new AbortController().signal }, extra.options);

  it('removes the files of the globs and says that the walk is complete', async () => {
    const roots = makeRoots('removecommitted');
    put(`${roots.checkout}/r/a.xml`, junitOf({ failed: ['forged'] }));
    put(`${roots.checkout}/r/keep.txt`);
    expect(await remove(roots, ['r/*.xml']), 'one removed').toEqual({ removed: 1, complete: true, reason: null });
    expect([existsSync(`${roots.checkout}/r/a.xml`), existsSync(`${roots.checkout}/r/keep.txt`)], 'the report is gone, the other file stays').toEqual([false, true]);
    expect((await read(roots, { junit: ['r/*.xml'] })).status, 'a read after the removal finds no report').toBe('missing');
  });

  it('is incomplete at the time limit and at an abort, and names the reason', async () => {
    const roots = makeRoots('removestopped');
    put(`${roots.checkout}/a/x.xml`);
    let time = 0;
    const fs: ReportFs = { ...nodeReportFs, opendir: (path) => ((time += REPORT_LIMITS.milliseconds + 1), nodeReportFs.opendir(path)) };
    expect(await remove(roots, ['*/x.xml'], { options: { fs, now: () => time } }), 'the clock passes the limit while the root is listed').toEqual({ removed: 0, complete: false, reason: 'the removal of report files reached its time limit' });
    expect(await remove(roots, ['*/x.xml'], { signal: AbortSignal.abort() }), 'an abort before the walk').toEqual({ removed: 0, complete: false, reason: 'the removal of report files ended at the request of the caller' });
    expect(existsSync(`${roots.checkout}/a/x.xml`), 'the file is left in place').toBe(true);
  });
});
