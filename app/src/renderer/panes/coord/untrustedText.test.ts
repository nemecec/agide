import { describe, expect, it } from 'vitest';

const SOURCES = import.meta.glob<string>(['./*.ts', './*.tsx', '!./untrustedText.test.ts', '../tree/LeaseChip.tsx', '../settings/ResourcesSection.tsx', '../settings/resources/*.ts', '../settings/resources/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('untrusted text in the coordination views', () => {
  it('never writes markup or sets HTML from agent text', () => {
    expect(Object.keys(SOURCES).length, 'the scan reads the coordination sources').toBeGreaterThan(10);
    const offenders = Object.entries(SOURCES)
      .filter(([, text]) => /dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write|outerHTML/.test(text))
      .map(([path]) => path);
    expect(offenders, 'files that write markup').toEqual([]);
  });
});
