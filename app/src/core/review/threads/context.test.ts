import { describe, expect, it } from 'vitest';
import { EDITOR_LIMITS } from '../../editor/limits';
import { anchorSnapshotSchema } from '../schemas';
import { captureContext, cutLine, selectedHash, sectionHit } from './context';
import { hunkHeaderOf, hunkLines, sideLines } from './hunkLines';
import { CHANGESET, added, hunk } from './threadTestKit';

const SMALL = hunk(0, 0, 38, 38, ' a38\n b39\n-c40 old\n+c40 new\n+c41 new\n d42', 'export function parseHunk');
const input = (patch: Partial<Parameters<typeof captureContext>[0]> = {}): Parameters<typeof captureContext>[0] => ({ changeset: CHANGESET, path: 'src/parse.ts', side: 'new', startLine: 40, endLine: 41, hunks: [SMALL], ...patch });

describe('hunkLines', () => {
  it('numbers the lines of a hunk on each side and skips the no-newline marker', () => {
    const lines = hunkLines(hunk(0, 0, 10, 20, ' keep\n-gone\n+came\n\\ No newline at end of file'));
    expect(lines.map((line) => [line.mark, line.text, line.oldNo, line.newNo]), 'each side counts its own lines').toEqual([
      [' ', 'keep', 10, 20],
      ['-', 'gone', 11, null],
      ['+', 'came', null, 21],
    ]);
    expect(sideLines([hunk(0, 0, 10, 20, ' keep\n-gone\n+came')], 'old').get(11)?.text, 'the old side holds the removed line').toBe('gone');
    expect(hunkHeaderOf({ oldStart: 1, oldLines: 2, newStart: 3, newLines: 4, section: '  fn x ' }), 'the header with the trimmed section').toBe('@@ -1,2 +3,4 @@ fn x');
    expect(hunkHeaderOf({ oldStart: 1, oldLines: 2, newStart: 3, newLines: 4, section: null }), 'no section').toBe('@@ -1,2 +3,4 @@');
  });
});

describe('captureContext', () => {
  it('keeps the whole small hunk with the selected lines marked, its header and its section as the symbol', () => {
    const snapshot = captureContext(input());
    expect(anchorSnapshotSchema.safeParse(snapshot).success, 'a valid snapshot').toBe(true);
    expect(snapshot, 'the commits, the ref, the header and the whole hunk').toMatchObject({
      baseCommit: CHANGESET.baseCommit,
      checkpointCommit: CHANGESET.checkpointCommit,
      ref: `refs/agide/review/${CHANGESET.id}`,
      path: 'src/parse.ts',
      side: 'new',
      startLine: 40,
      endLine: 41,
      hunkHeader: '@@ -38,4 +38,5 @@ export function parseHunk',
      wholeHunk: true,
      elided: 0,
    });
    expect(snapshot.lines.map((line) => [line.number, line.mark, line.text, line.selected]), 'every line of the hunk, the removed line between context and selection unselected').toEqual([
      [38, ' ', 'a38', false],
      [39, ' ', 'b39', false],
      [null, '-', 'c40 old', false],
      [40, '+', 'c40 new', true],
      [41, '+', 'c41 new', true],
      [42, ' ', 'd42', false],
    ]);
    expect(snapshot.symbol, 'git\'s section when no text rule found a scope').toEqual({ name: 'export function parseHunk', kind: 'function', line: 38, how: 'hunk_section' });
    expect(snapshot.selectedSha256, 'the hash of the side and the selected text').toBe(selectedHash('new', ['c40 new', 'c41 new']));
  });

  it('marks a removed line between the first and the last selected line as selected, and numbers it on no side', () => {
    const snapshot = captureContext(input({ startLine: 39, endLine: 40 }));
    expect(snapshot.lines.filter((line) => line.selected).map((line) => [line.number, line.mark]), 'the removed line lies inside the range').toEqual([
      [39, ' '],
      [null, '-'],
      [40, '+'],
    ]);
    expect(snapshot.selectedSha256, 'only lines the side has are hashed').toBe(selectedHash('new', ['b39', 'c40 new']));
  });

  it('numbers an old-side range on the old side and leaves added lines unnumbered', () => {
    const snapshot = captureContext(input({ side: 'old', startLine: 40, endLine: 41 }));
    expect(snapshot.lines.map((line) => [line.number, line.mark, line.selected]), 'old numbers; the added lines have none and count as selected between the two').toEqual([
      [38, ' ', false],
      [39, ' ', false],
      [40, '-', true],
      [null, '+', true],
      [null, '+', true],
      [41, ' ', true],
    ]);
    expect(snapshot.hunkHeader, 'the header of the hunk that holds the first line').toBe('@@ -38,4 +38,5 @@ export function parseHunk');
  });

  it('selects the first and the last line of a hunk', () => {
    expect(captureContext(input({ startLine: 38, endLine: 38 })).lines[0], 'the first line').toEqual({ number: 38, mark: ' ', text: 'a38', selected: true });
    expect(captureContext(input({ startLine: 42, endLine: 42 })).lines.at(-1), 'the last line').toEqual({ number: 42, mark: ' ', text: 'd42', selected: true });
  });

  it('takes five lines before and after a range in a hunk over thirty lines, from the text when there is one and from the hunk when not', () => {
    const long = hunk(0, 0, 1, 1, added(50), 'class Big');
    const text = Array.from({ length: 80 }, (_, index) => `line ${String(index + 1)}`).join('\n');
    const withText = captureContext(input({ hunks: [long], startLine: 20, endLine: 22, text }));
    expect(withText.wholeHunk, 'a long hunk is not kept whole').toBe(false);
    expect(withText.lines.map((line) => line.number), 'five lines on each side of the three selected').toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27]);
    expect(withText.lines.find((line) => line.number === 15)?.mark, 'a line the hunk added is marked plus').toBe('+');
    const fromHunk = captureContext(input({ hunks: [long], startLine: 20, endLine: 22 }));
    expect(fromHunk.lines.map((line) => line.number), 'the same lines from the hunk').toEqual(withText.lines.map((line) => line.number));
    const atStart = captureContext(input({ hunks: [long], startLine: 2, endLine: 2 }));
    expect(atStart.lines.map((line) => line.number), 'the margin stops at the first line of the hunk').toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(withText.symbol, 'the section when there is no symbol rule').toMatchObject({ name: 'class Big', kind: 'class', how: 'hunk_section' });
  });

  it('uses the text of the new side for a range outside every hunk, with no header', () => {
    const text = Array.from({ length: 30 }, (_, index) => `text ${String(index + 1)}`).join('\n');
    const snapshot = captureContext(input({ hunks: [SMALL], startLine: 20, endLine: 21, text }));
    expect([snapshot.hunkHeader, snapshot.wholeHunk, snapshot.symbol], 'no hunk holds the range').toEqual([null, false, undefined]);
    expect(snapshot.lines.filter((line) => line.selected).map((line) => line.text), 'the selected lines come from the text').toEqual(['text 20', 'text 21']);
    expect(snapshot.selectedSha256, 'the hash is over the text of the lines').toBe(selectedHash('new', ['text 20', 'text 21']));
  });

  it('keeps the first and the last twenty selected lines of a long selection and counts the rest as elided', () => {
    const long = hunk(0, 0, 1, 1, added(90));
    const snapshot = captureContext(input({ hunks: [long], startLine: 10, endLine: 59 }));
    const selected = snapshot.lines.filter((line) => line.selected).map((line) => line.number);
    expect(snapshot.elided, 'fifty selected, forty kept').toBe(50 - EDITOR_LIMITS.selectedMaxLines);
    expect([selected.length, selected[0], selected[19], selected[20], selected.at(-1)], 'the first twenty and the last twenty').toEqual([40, 10, 29, 40, 59]);
    expect(snapshot.selectedSha256, 'the hash still covers every selected line').toBe(selectedHash('new', Array.from({ length: 50 }, (_, index) => `line ${String(10 + index)}`)));
  });

  it('cuts long lines at three hundred characters without splitting a character, and keeps the CR of a CRLF file', () => {
    const wide = hunk(0, 0, 1, 1, ` ${'x'.repeat(400)}\n+crlf line\r\n+${'😀'.repeat(400)}`);
    const snapshot = captureContext(input({ hunks: [wide], startLine: 1, endLine: 3 }));
    expect(snapshot.lines[0]?.text.length, 'a plain line is cut').toBe(EDITOR_LIMITS.lineMaxChars);
    expect(snapshot.lines[1]?.text, 'the line ending stays in the text').toBe('crlf line\r');
    expect(Array.from(snapshot.lines[2]!.text).length, 'a line of astral characters is cut by characters').toBeLessThanOrEqual(EDITOR_LIMITS.lineMaxChars);
    expect(snapshot.lines[2]!.text.endsWith('\ud83d'), 'no half of a surrogate pair at the end').toBe(false);
    expect(cutLine('é'.repeat(300)), 'a line of the limit is kept').toHaveLength(300);
  });

  it('halves the lines of a snapshot with a very long header and ends each on a whole character', () => {
    const wide = hunk(0, 0, 1, 1, `+${'🚀'.repeat(150)}\n+a${'🚀'.repeat(150)}`, 's'.repeat(EDITOR_LIMITS.snapshotMaxChars));
    const { lines } = captureContext(input({ hunks: [wide], startLine: 1, endLine: 2 }));
    expect(lines.every((line) => line.text.length <= 20 && line.text.includes('🚀')), 'short lines with their start').toBe(true);
    expect(lines.map((line) => line.text).join(''), 'no half character').not.toMatch(/\p{Cs}/u);
  });

  it('keeps a snapshot within six thousand characters by taking away the context first and the middle of the selection after', () => {
    const lines = Array.from({ length: 60 }, (_, index) => `+${String(index).padStart(2, '0')}${'w'.repeat(280)}`).join('\n');
    const snapshot = captureContext(input({ hunks: [hunk(0, 0, 1, 1, lines)], startLine: 5, endLine: 50 }));
    expect(JSON.stringify(snapshot).length, 'a snapshot that fits').toBeLessThanOrEqual(EDITOR_LIMITS.snapshotMaxChars);
    expect(snapshot.lines.every((line) => line.selected), 'the context went before any selected line').toBe(true);
    expect(snapshot.elided, 'selected lines went too').toBeGreaterThan(6);
    expect(snapshot.wholeHunk, 'no longer the whole hunk').toBe(false);
  });

  it('asks the symbol rule only for the new side with text, and falls back to the section when it finds nothing', () => {
    const calls: unknown[][] = [];
    const symbolOf = (text: string, line: number, language: string) => {
      calls.push([text.length, line, language]);
      return { name: 'parseHunk', kind: 'function' as const, line: 30, how: 'lexical' as const };
    };
    const text = 'x\n'.repeat(60);
    expect(captureContext(input({ text, symbolOf })).symbol, 'the lexical hit wins').toEqual({ name: 'parseHunk', kind: 'function', line: 30, how: 'lexical' });
    expect(calls, 'asked with the text, the first selected line and the language').toEqual([[text.length, 40, 'typescript']]);
    expect(captureContext(input({ text, side: 'old', symbolOf })).symbol?.how, 'the old side has no text: the section').toBe('hunk_section');
    expect(captureContext(input({ text, symbolOf: () => undefined })).symbol?.how, 'the rule found nothing: the section').toBe('hunk_section');
    expect(calls, 'not asked for the old side').toHaveLength(1);
    expect(sectionHit(hunk(0, 0, 1, 1, '+a', null), 'new'), 'no section, no hit').toBeUndefined();
  });
});
