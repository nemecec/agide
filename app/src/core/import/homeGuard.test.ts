import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const readsHome = (source: string) => /\bhomedir\b|\bprocess\s*\.\s*env\b|\b(?:require\s*\(\s*|import\s+\*\s+as\s+\w+\s+from\s*)['"](?:node:)?os['"]/.test(source);

it.each([
  "import { homedir as h } from 'node:os'; h()",
  'os.homedir()',
  "import * as os from 'node:os'",
  "require('os')",
  'process.env.HOME',
  'process.env.USERPROFILE',
  "process.env['HOME']",
])('detects home access in %s', source => {
  expect(readsHome(source), source).toBe(true);
});

it('takes the home directory from the caller', () => {
  const files = readdirSync(import.meta.dirname, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.includes('.test.') && /\.[cm]?[jt]sx?$/.test(entry.name));
  const offenders = files.map(entry => join(entry.parentPath, entry.name))
    .filter(path => readsHome(readFileSync(path, 'utf8')));
  expect(offenders, 'source files that look up the home directory').toEqual([]);
});
