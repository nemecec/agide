import { SaxesParser } from 'saxes';
import type { ReportLimits } from './limits';
import { ReadStopped, ReportRefused } from './refusal';
import { makeCase } from './testKey';
import type { TestCase, TestStatus } from './types';

export interface JunitOptions {
  readonly limits: ReportLimits;
  /** The cases that the run may take; a report with more stops the whole read. */
  readonly maxCases: number;
}

export type JunitResult = { readonly ok: true; readonly cases: TestCase[] } | { readonly ok: false; readonly rule: string };

const ROOTS = new Set(['testsuites', 'testsuite']);
/** Elements whose content is never read: output of the tests and the properties of the JVM or the host. */
const SKIPPED = new Set(['system-out', 'system-err', 'properties']);

interface Draft {
  readonly suite: string;
  readonly name: string;
  status: TestStatus;
  message: string | null;
}

interface Failure {
  readonly draft: Draft;
  readonly attributeMessage: string;
  readonly type: string;
  text: string;
}

/**
 * Reads the testcases of one JUnit XML report from its chunks. The parser is a streaming one that expands no entity and
 * reads no file; the reader refuses a doctype, a processing instruction, an XML error and every limit of the report
 * (depth, attributes, attribute length), and ends the whole read when the run has no room for more cases. Only the
 * names, the classname, the status and the first characters of a failure are kept.
 */
export async function readJunit(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>, options: JunitOptions): Promise<JunitResult> {
  const { limits, maxCases } = options;
  const cases: TestCase[] = [];
  const stack: { readonly name: string; readonly suite: string }[] = [];
  const textCap = limits.messageChars * 2;
  let skippedFrom = -1;
  let attributes = 0;
  let current: Draft | null = null;
  let failure: Failure | null = null;

  const parser = new SaxesParser({ xmlns: false, position: false });
  parser.on('error', () => {
    throw new ReportRefused('the XML is not well-formed or uses an entity that is not defined');
  });
  parser.on('doctype', () => {
    throw new ReportRefused('the XML has a doctype');
  });
  parser.on('processinginstruction', () => {
    throw new ReportRefused('the XML has a processing instruction');
  });
  parser.on('opentagstart', () => {
    attributes = 0;
    if (stack.length >= limits.xmlDepth) throw new ReportRefused('the XML is nested too deep');
  });
  parser.on('attribute', (attribute) => {
    attributes += 1;
    if (attributes > limits.attributesPerElement) throw new ReportRefused('an XML element has too many attributes');
    if (attribute.value.length > limits.attributeChars) throw new ReportRefused('an XML attribute is too long');
  });
  parser.on('opentag', (tag) => {
    const parent = stack.at(-1);
    if (parent === undefined && !ROOTS.has(tag.name)) throw new ReportRefused('the XML is not a JUnit report');
    const suite = tag.name === 'testsuite' ? (tag.attributes['name'] ?? '') : (parent?.suite ?? '');
    if (skippedFrom < 0) {
      if (SKIPPED.has(tag.name)) skippedFrom = stack.length;
      else open(tag.name, parent?.name, tag.attributes, suite);
    }
    stack.push({ name: tag.name, suite });
  });
  parser.on('closetag', (tag) => {
    stack.pop();
    if (skippedFrom >= 0) {
      if (stack.length === skippedFrom) skippedFrom = -1;
      return;
    }
    if (tag.name === 'testcase') {
      if (stack.at(-1)?.name === 'testsuite') finishCase();
    } else if (failure !== null && (tag.name === 'failure' || tag.name === 'error') && stack.at(-1)?.name === 'testcase') finishFailure(failure);
  });
  parser.on('text', collect);
  parser.on('cdata', collect);

  function collect(text: string): void {
    if (skippedFrom < 0 && failure !== null) failure.text += text.slice(0, textCap - failure.text.length);
  }

  function open(name: string, parent: string | undefined, attributesOf: Record<string, string>, suite: string): void {
    if (name === 'testcase' && parent === 'testsuite') {
      current = { suite: attributesOf['classname'] || suite, name: attributesOf['name'] ?? '', status: 'passed', message: null };
    } else if (current !== null && parent === 'testcase') {
      if ((name === 'failure' || name === 'error') && (current.status === 'passed' || current.status === 'skipped')) {
        current.status = name === 'failure' ? 'failed' : 'error';
        failure = { draft: current, attributeMessage: attributesOf['message'] ?? '', type: attributesOf['type'] ?? '', text: '' };
      } else if (name === 'skipped' && current.status === 'passed') {
        current.status = 'skipped';
      }
    }
  }

  function finishFailure(done: Failure): void {
    done.draft.message = done.attributeMessage.trim() || done.text.trim() || done.type;
    failure = null;
  }

  function finishCase(): void {
    const draft = current!;
    if (cases.length >= maxCases) throw new ReadStopped(`the reports hold more than ${limits.cases} test cases`);
    const failed = draft.status === 'failed' || draft.status === 'error';
    cases.push(makeCase({ tool: 'junit', suite: draft.suite, name: draft.name, status: draft.status, message: failed ? draft.message : null }, limits));
    current = null;
  }

  const decoder = new TextDecoder('utf-8');
  try {
    for await (const chunk of chunks) parser.write(decoder.decode(chunk, { stream: true }));
    parser.write(decoder.decode());
    parser.close();
  } catch (error) {
    if (error instanceof ReportRefused) return { ok: false, rule: error.rule };
    throw error;
  }
  return { ok: true, cases };
}
