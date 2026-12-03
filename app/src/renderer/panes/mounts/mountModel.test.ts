import { describe, expect, it } from 'vitest';
import { baseName, formatOf, opensFromRow, refusalText, routeOf, tierLine } from './mountModel';
import { entry } from './mountFake.setup';

describe('routeOf and formatOf', () => {
  it('sends Markdown and plain text to the note view and every file with a code language to the file pane', () => {
    expect(routeOf('notes/a.md'), 'Markdown').toBe('text');
    expect(routeOf('notes/a.markdown'), 'the long Markdown extension').toBe('text');
    expect(routeOf('a.txt'), 'plain text').toBe('text');
    expect(routeOf('README'), 'a name without extension').toBe('text');
    expect(routeOf('src/main.ts'), 'TypeScript').toBe('code');
    expect(routeOf('Dockerfile'), 'a whole file name').toBe('code');
    expect(routeOf('config.yaml'), 'YAML').toBe('code');
  });

  it('reads a file as Markdown by its name and anything else as text', () => {
    expect(formatOf('a.md'), 'Markdown').toBe('markdown');
    expect(formatOf('A.MD'), 'the case of the extension').toBe('markdown');
    expect(formatOf('a.txt'), 'text').toBe('text');
  });
});

describe('refusalText', () => {
  it('says each refusal of the guard in words and falls back to the message', () => {
    expect(refusalText('binary', 'x'), 'binary').toBe('This file is not text.');
    expect(refusalText('too_large', 'x'), 'too large').toBe('This file is larger than the editor opens.');
    expect(refusalText('hidden', 'x'), 'hidden').toContain('Show hidden files');
    expect(refusalText('unknown_reason', 'the message'), 'a reason without words').toBe('the message');
    expect(refusalText(undefined, 'the message'), 'no reason').toBe('the message');
  });
});

describe('tierLine', () => {
  it('says the count and how fast updates come for each tier', () => {
    expect(tierLine({ kind: 'directory', entryCount: 1, watchTier: 'live' }), 'one entry').toBe('1 entry, updates within a moment');
    expect(tierLine({ kind: 'directory', entryCount: 999, watchTier: 'live' }), 'live').toBe('999 entries, updates within a moment');
    expect(tierLine({ kind: 'directory', entryCount: 12_345, watchTier: 'relaxed' }), 'relaxed').toBe('12,345 entries, updates every few seconds');
    expect(tierLine({ kind: 'directory', entryCount: undefined, watchTier: 'relaxed' }), 'before the first walk').toBe('Counting entries…');
    expect(tierLine({ kind: 'file', entryCount: undefined, watchTier: 'live' }), 'a mount of one file').toBe('One file, watched through its folder.');
  });
});

describe('opensFromRow and baseName', () => {
  it('opens a file and a link inside the mount, and nothing else', () => {
    expect(opensFromRow(entry('a.md')), 'a file').toBe(true);
    expect(opensFromRow(entry('l', { type: 'link', link: 'inside' })), 'a link inside').toBe(true);
    expect(opensFromRow(entry('l', { type: 'link', link: 'outside' })), 'a link out').toBe(false);
    expect(opensFromRow(entry('l', { type: 'link', link: 'dangling' })), 'a link to nothing').toBe(false);
    expect(opensFromRow(entry('d', { type: 'directory' })), 'a directory').toBe(false);
    expect(opensFromRow(entry('o', { type: 'other' })), 'a device or fifo').toBe(false);
  });

  it('takes the last component of a path', () => {
    expect(baseName('a/b/c.md'), 'nested').toBe('c.md');
    expect(baseName('c.md'), 'bare').toBe('c.md');
  });
});
