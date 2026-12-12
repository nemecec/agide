import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/** A static scan of the bar's code: typed text and model text are data, never markup, and never logged (section 8). */

const SRC = join(import.meta.dirname, '..', '..');

function files(path: string): string[] {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => files(join(path, name)));
}

const sourcesOf = (roots: readonly string[]): string[] =>
  roots.flatMap((root) => files(join(SRC, root))).filter((path) => /\.(ts|tsx)$/.test(path) && !/\.test\.tsx?$/.test(path));

/** Each `file: pattern` the scan found. */
function findings(roots: readonly string[], patterns: Record<string, RegExp>): string[] {
  return sourcesOf(roots).flatMap((path) => {
    const text = readFileSync(path, 'utf8');
    return Object.entries(patterns)
      .filter(([, pattern]) => pattern.test(text))
      .map(([name]) => `${relative(SRC, path)}: ${name}`);
  });
}

describe('the quick bar code', () => {
  it('is found by the scan', () => {
    expect(sourcesOf(['core/quickbar']).length, 'the core files are scanned').toBeGreaterThan(0);
    expect(sourcesOf(['main/modules/quickbar.ts']), 'the module is scanned').toHaveLength(1);
  });

  it('writes no markup', () => {
    const found = findings(['core/quickbar', 'renderer/quickbar'], { markup: /dangerouslySetInnerHTML|\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write/ });
    expect(found, 'files and the markup pattern they hold').toEqual([]);
  });

  it('loads no process module: a resolve starts processes only through its injected dependencies', () => {
    const found = findings(['core/quickbar', 'renderer/quickbar'], { 'process module': /child_process|node-pty|execa/ });
    expect(found, 'files and the process module they load').toEqual([]);
  });

  it('logs nothing, so no typed or model text reaches a log', () => {
    const found = findings(['core/quickbar', 'main/modules/quickbar.ts', 'renderer/quickbar'], {
      'console call': /\bconsole\./,
      'logger call': /\b(?:log|logger)\.(?:debug|info|warn|error|trace|log)\(/,
    });
    expect(found, 'files and the logging pattern they hold').toEqual([]);
  });
});
