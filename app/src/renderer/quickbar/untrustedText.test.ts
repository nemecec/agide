import { describe, expect, it } from 'vitest';

/** The scan of `core/quickbar/untrustedText.test.ts` reads this folder too; this one checks that it finds the files and what they hold. */
const SOURCES = import.meta.glob<string>(['./*.ts', './*.tsx', '!./*.test.ts', '!./*.test.tsx'], { query: '?raw', import: 'default', eager: true });

const PATTERNS: Record<string, RegExp> = {
  markup: /dangerouslySetInnerHTML|\.innerHTML|\.outerHTML|insertAdjacentHTML|document\.write/,
  'process module': /child_process|node-pty|execa/,
  'console call': /\bconsole\./,
  'logger call': /\b(?:log|logger)\.(?:debug|info|warn|error|trace|log)\(/,
};

describe('the quick bar renderer code', () => {
  it('is found by the scan', () => {
    expect(Object.keys(SOURCES).sort(), 'the sources of the folder that the scan reads').toEqual(expect.arrayContaining(['./QuickBar.tsx', './QuickBarHost.tsx', './quickbarController.ts', './quickbarModel.ts', './runProposal.ts', './shortcut.ts']));
  });

  it('writes no markup, loads no process module and logs nothing', () => {
    const found = Object.entries(SOURCES).flatMap(([path, text]) =>
      Object.entries(PATTERNS)
        .filter(([, pattern]) => pattern.test(text))
        .map(([name]) => `${path}: ${name}`),
    );
    expect(found, 'files and the pattern they hold').toEqual([]);
  });
});
