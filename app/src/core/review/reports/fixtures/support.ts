import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Of } from '../../fakes/fixtures';
import type { ParsedRun, TestCase } from '../types';

const HERE = dirname(fileURLToPath(import.meta.url));

/** A sanitized sample next to this file. */
export const fixture = (name: string): Buffer => readFileSync(join(HERE, name));
export const fixtureText = (name: string): string => fixture(name).toString('utf8');

/** The chunks of a document, `size` bytes at a time. */
export async function* chunksOf(data: string | Uint8Array, size = 64 * 1024): AsyncGenerator<Uint8Array> {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

export interface Roots {
  /** The directory a check ran in. */
  readonly checkout: string;
  /** The run's temporary directory. */
  readonly temp: string;
  /** A directory beside both, where a file that no report may reach lives. */
  readonly outside: string;
}

const made: string[] = [];

/** A fresh checkout, temporary directory and outside directory under one real temporary path; `removeRoots` deletes them. */
export function makeRoots(label: string): Roots {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `agide-reports-${label}-`)));
  made.push(base);
  const roots = { checkout: join(base, 'checkout'), temp: join(base, 'tmp'), outside: join(base, 'outside') };
  for (const path of Object.values(roots)) mkdirSync(path);
  return roots;
}

export function removeRoots(): void {
  for (const base of made.splice(0)) rmSync(base, { recursive: true, force: true });
}

export function put(path: string, content: string | Uint8Array = ''): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

/** One JUnit report with a passing and a failing case for each name; the failing ones carry the given message. */
export function junitOf(cases: { readonly passed?: readonly string[]; readonly failed?: readonly string[]; readonly skipped?: readonly string[]; readonly message?: string }): string {
  const passed = (cases.passed ?? []).map((name) => `<testcase classname="suite" name="${name}"/>`);
  const failed = (cases.failed ?? []).map((name) => `<testcase classname="suite" name="${name}"><failure message="${cases.message ?? 'failed'}"/></testcase>`);
  const skipped = (cases.skipped ?? []).map((name) => `<testcase classname="suite" name="${name}"><skipped/></testcase>`);
  return `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="suite">${[...passed, ...failed, ...skipped].join('')}</testsuite></testsuites>`;
}

export const testCase = (name: string, status: TestCase['status'] = 'passed', message: string | null = null): TestCase => ({ key: sha256Of(name), suite: 'suite', name, status, message });

/** A parsed run over cases, with the counts the reader would give. */
export function runOf(cases: readonly TestCase[], status: ParsedRun['status'] = 'parsed'): ParsedRun {
  const passed = cases.filter((test) => test.status === 'passed').length;
  const failed = cases.filter((test) => test.status === 'failed' || test.status === 'error').length;
  return { source: 'junit', status, refusal: null, files: 1, bytes: 1, executed: passed + failed, passed, failed, skipped: cases.length - passed - failed, cases };
}
