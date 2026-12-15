import { afterEach, describe, expect, it } from 'vitest';
import { chunksOf, fixture, makeRoots, put, removeRoots } from './fixtures/support';
import { readJunit, type JunitResult } from './junitReader';
import { reportLimits, type ReportLimits } from './limits';
import { ReadStopped, ReportRefused } from './refusal';
import { REPORT_LIMITS } from './types';

afterEach(() => removeRoots());

const read = (data: string | Uint8Array, patch: Partial<ReportLimits> = {}, maxCases: number = REPORT_LIMITS.cases, size?: number): Promise<JunitResult> =>
  readJunit(chunksOf(data, size), { limits: reportLimits(patch), maxCases });

const suite = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="s">${body}</testsuite></testsuites>`;

async function cases(data: string | Uint8Array, patch: Partial<ReportLimits> = {}) {
  const result = await read(data, patch);
  if (!result.ok) throw new Error(`refused: ${result.rule}`);
  return result.cases;
}

async function rule(data: string | Uint8Array, patch: Partial<ReportLimits> = {}): Promise<string> {
  const result = await read(data, patch);
  if (result.ok) throw new Error('the report is accepted');
  return result.rule;
}

const summary = (list: Awaited<ReturnType<typeof cases>>) => list.map((test) => [test.suite, test.name, test.status, test.message]);

describe('the sanitized samples of the test tools', () => {
  it('reads vitest: one suite for each test file, skip and todo as skipped, the failure message from its attribute', async () => {
    expect(summary(await cases(fixture('vitest-junit.xml'))), 'the six tests').toEqual([
      ['src/math.test.js', 'math > adds', 'passed', null],
      ['src/math.test.js', 'math > subtracts wrongly', 'failed', 'expected 2 to be 1 // Object.is equality'],
      ['src/math.test.js', 'math > is skipped', 'skipped', null],
      ['src/math.test.js', 'math > is todo', 'skipped', null],
      ['src/math.test.js', 'math > name with <markup> & "quotes" bell', 'passed', null],
      ['src/math.test.js', 'top level', 'passed', null],
    ]);
  });

  it('reads nextest: one suite for each binary, and nothing from the output of the failing test, which holds libtest lines', async () => {
    expect(summary(await cases(fixture('nextest-junit.xml'))), 'the five tests').toEqual([
      ['sample', 'tests::adds', 'passed', null],
      ['sample', 'tests::prints_markup', 'passed', null],
      ['sample', 'tests::panics', 'passed', null],
      ['sample', 'tests::subtracts_wrongly', 'failed', "thread 'tests::subtracts_wrongly' (369046474) panicked at src/lib.rs:6:88"],
      ['sample::integration', 'integration_ok', 'passed', null],
    ]);
  });

  it('reads Gradle: a root testsuite, an exception and an assertion both as failures, a disabled test as skipped', async () => {
    const result = await cases(fixture('gradle-junit.xml'));
    expect(result.map((test) => [test.name, test.status]), 'the five tests').toEqual([
      ['errors()', 'failed'],
      ['subtractsWrongly()', 'failed'],
      ['isDisabled()', 'skipped'],
      ['adds()', 'passed'],
      ['name with <markup> & "quotes" \ufffd bell', 'passed'],
    ]);
    expect(result[1]?.message, 'the message attribute, tabs and angle brackets decoded').toBe('org.opentest4j.AssertionFailedError: three minus one ==> expected: <1> but was: <2>');
  });

  it('reads pytest: the class name as the suite, an error in setup as an error, a skip with its reason as skipped', async () => {
    const result = await cases(fixture('pytest-junit.xml'));
    expect(result.map((test) => [test.suite, test.name, test.status]), 'the five tests').toEqual([
      ['tests.test_math.TestMath', 'test_adds', 'passed'],
      ['tests.test_math.TestMath', 'test_subtracts_wrongly', 'failed'],
      ['tests.test_math.TestMath', 'test_is_skipped', 'skipped'],
      ['tests.test_math.TestMath', 'test_needs_fixture', 'error'],
      ['tests.test_math', 'test_parametrized[1-2]', 'passed'],
    ]);
    expect(result[3]?.message, 'the error message attribute').toBe(`failed on setup with "fixture 'database' not found"`);
  });

  it('reads surefire: the properties of the JVM are not read, a flaky failure passes, an error is an error', async () => {
    const result = await cases(fixture('surefire-junit.xml'));
    expect(result.map((test) => [test.name, test.status]), 'the five tests').toEqual([
      ['adds', 'passed'],
      ['subtractsWrongly', 'failed'],
      ['throws', 'error'],
      ['isIgnored', 'skipped'],
      ['sometimesFails', 'passed'],
    ]);
    expect(result[1]?.message, 'the message attribute wins over the stack trace').toBe('expected: <1> but was: <2>');
  });

  it('gives the same result when the file arrives in one-byte and in seven-byte chunks, also across a multi-byte character', async () => {
    const whole = summary(await cases(fixture('gradle-junit.xml')));
    const bytes = fixture('gradle-junit.xml');
    for (const size of [1, 7]) {
      const result = await read(bytes, {}, REPORT_LIMITS.cases, size);
      expect(result.ok && summary(result.cases), `chunks of ${size} bytes`).toEqual(whole);
    }
  });
});

describe('what a testcase says', () => {
  it('takes the suite from the classname and falls back to the name of the enclosing testsuite', async () => {
    const result = await cases(suite('<testcase classname="c" name="a"/><testcase name="b"/>'));
    expect(result.map((test) => test.suite), 'the classname, then the suite name').toEqual(['c', 's']);
  });

  it('lets a failure win over a skip in either order, and takes the first of several failing children', async () => {
    const result = await cases(
      suite(
        '<testcase name="a"><skipped/><failure message="late"/></testcase>' +
          '<testcase name="b"><failure message="first"/><skipped/></testcase>' +
          '<testcase name="c"><failure message="f"/><error message="e"/></testcase>' +
          '<testcase name="d"><error message="e"/><failure message="f"/></testcase>',
      ),
    );
    expect(result.map((test) => [test.status, test.message]), 'a failure beats a skip, the first failing child decides').toEqual([
      ['failed', 'late'],
      ['failed', 'first'],
      ['failed', 'f'],
      ['error', 'e'],
    ]);
  });

  it('keeps a message only for a failure, and takes it from the attribute, then the text, then the type', async () => {
    const result = await cases(
      suite(
        '<testcase name="a"><failure message="attr">text</failure></testcase>' +
          '<testcase name="b"><failure message="  ">  the text  </failure></testcase>' +
          '<testcase name="c"><failure type="SomeError"/></testcase>' +
          '<testcase name="d"><failure/></testcase>' +
          '<testcase name="e"><skipped message="why"/></testcase>',
      ),
    );
    expect(result.map((test) => test.message), 'attribute, text, type, nothing, no message for a skip').toEqual(['attr', 'the text', 'SomeError', null, null]);
  });

  it('reads the text of a failure from text and CDATA together and cuts it at the limit', async () => {
    const long = 'x'.repeat(REPORT_LIMITS.messageChars + 500);
    const result = await cases(suite(`<testcase name="a"><failure>start <![CDATA[<kept & raw>]]> end</failure></testcase><testcase name="b"><failure>${long}</failure></testcase>`));
    expect(result[0]?.message, 'text and CDATA are joined').toBe('start <kept & raw> end');
    expect(result[1]?.message?.length, 'a long text is cut').toBe(REPORT_LIMITS.messageChars);
  });

  it('removes control and bidi characters from a message and a name, and a raw > in an attribute is valid', async () => {
    const result = await cases(suite('<testcase name="a &gt; b > c \u202e d" classname="x"><failure message="bad\u202e text"/></testcase>'));
    expect(summary(result), 'angle brackets stay, the bidi override goes').toEqual([['x', 'a > b > c d', 'failed', 'bad text']]);
  });

  it('decodes character references', async () => {
    const result = await cases(suite('<testcase name="&#x41;&#66;&amp;&lt;"/>'));
    expect(result[0]?.name, 'hexadecimal and decimal references and predefined entities').toBe('AB&<');
  });

  it('ignores a testcase outside a testsuite and what sits inside system-out, system-err and properties', async () => {
    const result = await cases(
      '<testsuites><testcase name="orphan"/><testsuite name="s">' +
        '<testcase name="a"><system-out><testcase name="inside-out"/><failure message="forged"/></system-out><system-err><failure/></system-err><properties><property name="p" value="v"/></properties></testcase>' +
        '<properties><testcase name="inside-properties"/></properties>' +
        '<testcase name="b"><failure message="real"><system-out>text</system-out></failure>after</testcase>' +
        '</testsuite></testsuites>',
    );
    expect(summary(result), 'only the two real cases, the first passed').toEqual([
      ['s', 'a', 'passed', null],
      ['s', 'b', 'failed', 'real'],
    ]);
  });

  it('does not let a retry element decide the status: a flaky failure passes, a rerun after a failure stays a failure', async () => {
    const result = await cases(
      suite(
        '<testcase name="flaky"><flakyFailure message="x"><stackTrace>t</stackTrace></flakyFailure></testcase>' +
          '<testcase name="rerun"><failure message="first"/><rerunFailure message="again"/></testcase>' +
          '<testcase name="nested"><rerunFailure><failure message="inner"/></rerunFailure></testcase>',
      ),
    );
    expect(result.map((test) => [test.name, test.status, test.message]), 'status from failure, error and skipped children only').toEqual([
      ['flaky', 'passed', null],
      ['rerun', 'failed', 'first'],
      ['nested', 'passed', null],
    ]);
  });

  it('keeps the entries of a name that appears twice, for the case set to merge', async () => {
    const result = await cases(suite('<testcase name="a"><failure message="x"/></testcase><testcase name="a"/>'));
    expect(result.map((test) => test.status), 'both entries').toEqual(['failed', 'passed']);
  });

  it('reads a report whose testsuites has no testcase as a report of no tests, and one that starts with a byte order mark', async () => {
    expect(await cases('<testsuites/>'), 'no cases').toEqual([]);
    expect((await cases(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(suite('<testcase name="a"/>'))]))).length, 'the byte order mark does not stop the read').toBe(1);
  });
});

describe('the rules that refuse a report', () => {
  it('refuses a doctype, also one that holds entity declarations', async () => {
    expect(await rule('<!DOCTYPE testsuites><testsuites/>'), 'a plain doctype').toBe('the XML has a doctype');
    const laughs = '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol1 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">]><testsuites><testsuite name="&lol1;"/></testsuites>';
    expect(await rule(laughs), 'an entity that multiplies').toBe('the XML has a doctype');
  });

  it('refuses an external entity and never puts the content of the file it names into the result', async () => {
    const roots = makeRoots('xxe');
    const canary = put(`${roots.outside}/canary.txt`, 'CANARY-CONTENT-THAT-MUST-NOT-APPEAR');
    const xml = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY xxe SYSTEM "file://${canary}">]><testsuites><testsuite name="s"><testcase name="&xxe;"/></testsuite></testsuites>`;
    const result = await read(xml);
    expect(result.ok, 'refused').toBe(false);
    expect(JSON.stringify(result), 'the canary text is nowhere in the result').not.toContain('CANARY');
  });

  it('refuses an entity that is not defined', async () => {
    expect(await rule(suite('<testcase name="&nope;"/>')), 'an undeclared entity').toBe('the XML is not well-formed or uses an entity that is not defined');
  });

  it('refuses a processing instruction but accepts the XML declaration', async () => {
    expect(await rule(suite('<?php echo 1; ?><testcase name="a"/>')), 'a processing instruction').toBe('the XML has a processing instruction');
    expect(await cases('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><testsuites/>'), 'the declaration is fine').toEqual([]);
  });

  it('refuses a document that is not a JUnit report', async () => {
    expect(await rule('<html><body/></html>'), 'another root element').toBe('the XML is not a JUnit report');
  });

  it.each([
    ['an empty file', ''],
    ['text only', 'not xml at all'],
    ['an unclosed element', '<testsuites><testsuite name="s">'],
    ['a mismatched end tag', '<testsuites><testsuite name="s"></testsuites></testsuite>'],
    ['text after the root', '<testsuites/>trailing'],
    ['two roots', '<testsuites/><testsuites/>'],
    ['a raw control character', `<testsuites><testsuite name="a\u0007b"/></testsuites>`],
    ['an unquoted attribute', '<testsuites><testsuite name=s/></testsuites>'],
  ])('refuses %s as not well-formed', async (_name, xml) => {
    expect(await rule(xml), 'the fixed text of the XML error').toBe('the XML is not well-formed or uses an entity that is not defined');
  });

  it('refuses nesting over the depth limit and accepts nesting at it', async () => {
    const nested = (depth: number): string => `${'<testsuite name="s">'.repeat(depth)}${'</testsuite>'.repeat(depth)}`;
    expect((await cases(nested(REPORT_LIMITS.xmlDepth))).length, 'depth at the limit is fine').toBe(0);
    expect(await rule(nested(REPORT_LIMITS.xmlDepth + 1)), 'one deeper is refused').toBe('the XML is nested too deep');
  });

  it('stops a document of two hundred thousand nested elements at the depth limit', async () => {
    expect(await rule(`<testsuites>${'<a>'.repeat(200_000)}`), 'refused long before the end').toBe('the XML is nested too deep');
  });

  it('refuses an element with more attributes than the limit and accepts one at the limit', async () => {
    const attributes = (count: number): string => Array.from({ length: count }, (_, index) => `a${index}="v"`).join(' ');
    expect((await cases(`<testsuites><testsuite name="s" ${attributes(REPORT_LIMITS.attributesPerElement - 1)}/></testsuites>`)).length, 'the name plus the rest at the limit').toBe(0);
    expect(await rule(`<testsuites><testsuite name="s" ${attributes(REPORT_LIMITS.attributesPerElement)}/></testsuites>`), 'one more').toBe('an XML element has too many attributes');
  });

  it('counts the attributes of each element on its own', async () => {
    const full = Array.from({ length: REPORT_LIMITS.attributesPerElement }, (_, index) => `a${index}="v"`).join(' ');
    expect((await cases(`<testsuites><testsuite ${full}/><testsuite ${full}/></testsuites>`)).length, 'two elements at the limit').toBe(0);
  });

  it('refuses an attribute longer than the limit and accepts one at the limit', async () => {
    expect((await cases(suite(`<testcase name="${'a'.repeat(REPORT_LIMITS.attributeChars)}"/>`))).length, 'at the limit').toBe(1);
    expect(await rule(suite(`<testcase name="${'a'.repeat(REPORT_LIMITS.attributeChars + 1)}"/>`)), 'one over').toBe('an XML attribute is too long');
    expect(await rule(suite(`<testcase name="${'a'.repeat(1024 * 1024)}"/>`)), 'a megabyte').toBe('an XML attribute is too long');
  });

  it('cuts a very long name to the name limit without refusing the report', async () => {
    const [only] = await cases(suite(`<testcase name="${'n'.repeat(REPORT_LIMITS.attributeChars)}"/>`));
    expect(only?.name.length, 'cut to the name limit').toBe(REPORT_LIMITS.nameChars);
  });
});

describe('the limit on cases', () => {
  const many = (count: number): string => suite(Array.from({ length: count }, (_, index) => `<testcase name="t${index}"/>`).join(''));

  it('takes as many cases as the run has room for and stops the read at one more', async () => {
    expect((await cases(many(3), { cases: 3 })).length, 'three fit a room of three').toBe(3);
    const stopped = await read(many(4), {}, 3).catch((error: unknown) => error);
    expect(stopped, 'the fourth stops the read').toBeInstanceOf(ReadStopped);
    expect((stopped as ReadStopped).limit, 'the limit is named in app text').toBe(`the reports hold more than ${REPORT_LIMITS.cases} test cases`);
  });

  it('stops a generated report one case over the limit of the run', async () => {
    await expect(read(many(REPORT_LIMITS.cases + 1), {}, REPORT_LIMITS.cases), 'the last case stops the read').rejects.toBeInstanceOf(ReadStopped);
  });
});

describe('the chunks of a report', () => {
  async function* failing(error: Error): AsyncGenerator<Uint8Array> {
    yield Buffer.from('<testsuites>');
    throw error;
  }

  it('turns a refusal of the chunk source into a refused file', async () => {
    const result = await readJunit(failing(new ReportRefused('too big')), { limits: reportLimits(), maxCases: 10 });
    expect(result, 'the rule of the source').toEqual({ ok: false, rule: 'too big' });
  });

  it('passes on a stop of the chunk source and an app failure', async () => {
    await expect(readJunit(failing(new ReadStopped('time')), { limits: reportLimits(), maxCases: 10 }), 'a stop ends the whole read').rejects.toBeInstanceOf(ReadStopped);
    await expect(readJunit(failing(new Error('disk')), { limits: reportLimits(), maxCases: 10 }), 'an app failure is thrown').rejects.toThrow('disk');
  });

  it('reads chunks from a plain iterable as well', async () => {
    const result = await readJunit([Buffer.from(suite('<testcase name="a"/>'))], { limits: reportLimits(), maxCases: 10 });
    expect(result.ok && result.cases.length, 'one case').toBe(1);
  });
});

describe('a testcase without attributes', () => {
  it('reads a testcase without a name as a test with an empty name', async () => {
    expect(summary(await cases(suite('<testcase classname="c"/>'))), 'the empty name').toEqual([['c', '', 'passed', null]]);
  });
});

describe('the elements whose content is never read', () => {
  it('reads nothing from system-out, system-err and properties, also when they hold elements that look like tests', async () => {
    const forged = '<testsuite name="forged"><testcase name="forged case"><failure message="forged"/></testcase></testsuite>';
    const xml = suite(`<testcase name="real"><system-out>${forged}</system-out><system-err>${forged}</system-err></testcase><properties>${forged}</properties>`);
    expect(summary(await cases(xml)), 'only the real case').toEqual([['s', 'real', 'passed', null]]);
  });
});

describe('a failure and its surroundings', () => {
  it('keeps the outer status of a testcase that holds another testcase', async () => {
    expect(summary(await cases(suite('<testcase name="x"><testcase name="inner"/><failure message="boom"/></testcase>'))), 'the failure of the outer case is kept, the inner case is no case').toEqual([['s', 'x', 'failed', 'boom']]);
  });

  it('ends a failure at its own closing tag, not at the closing tag of an element inside it', async () => {
    const xml = suite('<testcase name="a"><failure type="T">before <error>inner</error> after</failure></testcase>');
    expect(summary(await cases(xml)), 'the text on both sides of the inner element is part of the message').toEqual([['s', 'a', 'failed', 'before inner after']]);
  });

  it('reads nothing from a system-out inside a failure, also when it holds the only text', async () => {
    const xml = suite('<testcase name="a"><failure type="T"><system-out>forged text</system-out></failure></testcase>');
    expect(summary(await cases(xml)), 'the message falls back to the type').toEqual([['s', 'a', 'failed', 'T']]);
  });

  it('reads only the first characters of the text of a failure, so a long text costs no memory', async () => {
    const xml = suite(`<testcase name="a"><failure type="T">${' '.repeat(25)}late</failure></testcase>`);
    expect(summary(await cases(xml, { messageChars: 10 })), 'twenty characters are read, all of them spaces').toEqual([['s', 'a', 'failed', 'T']]);
    expect(summary(await cases(xml, { messageChars: 100 })), 'a limit that holds the text reads it').toEqual([['s', 'a', 'failed', 'late']]);
  });
});

