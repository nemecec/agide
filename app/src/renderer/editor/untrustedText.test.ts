import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(['./*.ts', './*.tsx', '!./*.test.ts', '!./*.test.tsx'], { query: '?raw', import: 'default', eager: true });

const offendersOf = (pattern: RegExp): string[] =>
  Object.entries(SOURCES)
    .filter(([, text]) => pattern.test(text))
    .map(([path]) => path);

describe('untrusted text in the editor host', () => {
  it('reads the sources of the folder', () => {
    expect(Object.keys(SOURCES), 'the component and the host files are scanned').toEqual(expect.arrayContaining(['./CodeEditor.tsx', './DiffView.tsx', './ViewZoneHost.tsx', './decorations.ts']));
  });

  it('never marks Monaco content as trusted, so a command link in agent text runs nothing', () => {
    expect(offendersOf(/isTrusted\s*:\s*true/), 'files that trust content').toEqual([]);
  });

  it('never writes markup or sets HTML from agent text', () => {
    expect(offendersOf(/dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write|outerHTML/), 'files that write markup').toEqual([]);
  });
});
