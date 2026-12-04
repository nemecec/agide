import { describe, expect, it } from 'vitest';
import { hunkAtLine, hunkGeometry, hunkNearLine, hunkShare, lineLabel, lineTarget, markDecorations, placeLine, placeThreads, findingKind, zoneInView } from './diffModel';
import { fileRecord, hex, hunkRecord, reportRecord, threadRecord } from './reviewFixtures';

// Old lines 10 to 13, new lines 10 to 14: 10 kept, 11 and 12 removed, 11 and 12 added, 13 kept, 14 added.
const MIXED = hunkRecord(0, 0, ' keep\n-gone one\n-gone two\n+new one\n+new two\n tail\n+extra', { oldStart: 10, oldLines: 4, newStart: 10, newLines: 5 });
// A pure removal: git gives the line before the deletion as the new start and no new lines.
const REMOVAL = hunkRecord(0, 1, ' keep\n-only old', { oldStart: 30, oldLines: 2, newStart: 30, newLines: 0 });
const ADDITION = hunkRecord(0, 2, '+first\n+second', { oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });

const visible = (modified: [number, number][], original: [number, number][] = []) => ({
  modified: modified.map(([startLine, endLine]) => ({ startLine, endLine })),
  original: original.map(([startLine, endLine]) => ({ startLine, endLine })),
});

describe('hunkGeometry', () => {
  it('gives the line ranges on both sides, the changed lines and the runs of removed lines', () => {
    const geometry = hunkGeometry(MIXED);
    expect(geometry.newRange, 'added and kept lines of the new side').toEqual({ startLine: 10, endLine: 14 });
    expect(geometry.oldRange, 'kept and removed lines of the old side').toEqual({ startLine: 10, endLine: 13 });
    expect(geometry.changed, 'two removed and three added lines').toBe(5);
    expect(geometry.headerAfter, 'the header sits above the first line of the hunk').toBe(9);
    expect(geometry.removedRuns, 'one run, drawn after the kept line when shown inline').toEqual([{ oldRange: { startLine: 11, endLine: 12 }, afterNew: 10 }]);
    expect([geometry.oldToNew.get(10), geometry.oldToNew.get(11), geometry.oldToNew.get(13)], 'a kept line maps to its own line, removed lines to the line before them').toEqual([10, 10, 13]);
  });

  it('puts the header of a pure removal below the line before the deletion and has no new range', () => {
    const geometry = hunkGeometry(REMOVAL);
    expect([geometry.newRange, geometry.headerAfter], 'no new range, below the given line').toEqual([undefined, 30]);
    expect(geometry.oldRange, 'the old range').toEqual({ startLine: 30, endLine: 31 });
  });

  it('has no old range for a pure addition and puts the header above line one', () => {
    const geometry = hunkGeometry(ADDITION);
    expect([geometry.oldRange, geometry.newRange, geometry.headerAfter], 'only a new range, above the first line').toEqual([undefined, { startLine: 1, endLine: 2 }, 0]);
  });

  it('keeps separate runs of removed lines apart and ignores a note about the end of the file', () => {
    const geometry = hunkGeometry(hunkRecord(0, 0, '-a\n+b\n-c\n\\ No newline at end of file', { oldStart: 1, oldLines: 2, newStart: 1, newLines: 1 }));
    expect(geometry.removedRuns.map((run) => run.oldRange), 'two runs').toEqual([
      { startLine: 1, endLine: 1 },
      { startLine: 2, endLine: 2 },
    ]);
  });
});

describe('hunkShare', () => {
  const geometry = hunkGeometry(MIXED);

  it('counts the new lines in the modified editor and the removed lines in the original editor side by side', () => {
    expect(hunkShare(geometry, visible([[10, 14]], [[11, 12]]), true), 'everything is shown').toBe(1);
    expect(hunkShare(geometry, visible([[10, 14]]), true), 'the removed lines are out of view in the original editor').toBeCloseTo(5 / 7);
    expect(hunkShare(geometry, visible([], [[11, 12]]), true), 'only the removed lines are shown').toBeCloseTo(2 / 7);
    expect(hunkShare(geometry, visible([]), true), 'nothing is shown').toBe(0);
  });

  it('counts a removed run by the line it is drawn after when the diff is inline', () => {
    expect(hunkShare(geometry, visible([[10, 14]]), false), 'the line the run is drawn after is in view').toBe(1);
    expect(hunkShare(geometry, visible([[11, 14]]), false), 'that line is scrolled out, so the run is not in view').toBeCloseTo(4 / 7);
  });

  it('counts a removed run drawn above the first line as out of view', () => {
    const first = hunkGeometry(hunkRecord(0, 0, '-top', { oldStart: 1, oldLines: 1, newStart: 0, newLines: 0 }));
    expect(hunkShare(first, visible([[1, 20]]), false), 'a run after line zero is drawn at line one').toBe(1);
  });

  it('is zero for a hunk with no lines', () => {
    expect(hunkShare(hunkGeometry(hunkRecord(0, 0, '', { oldStart: 1, oldLines: 0, newStart: 1, newLines: 0 })), visible([[1, 5]]), true), 'no lines, no share').toBe(0);
  });
});

describe('placeLine', () => {
  const geometries = [hunkGeometry(MIXED)];

  it('puts a line of the new side under that line in the modified editor', () => {
    expect(placeLine('new', 12, geometries, true), 'new side').toEqual({ editor: 'modified', afterLine: 12 });
    expect(placeLine('new', 12, geometries, false), 'inline too').toEqual({ editor: 'modified', afterLine: 12 });
  });

  it('puts a line of the old side in the original editor side by side, and in the modified editor after the line before the removed block inline', () => {
    expect(placeLine('old', 11, geometries, true), 'side by side').toEqual({ editor: 'original', afterLine: 11 });
    expect(placeLine('old', 12, geometries, false), 'inline, a removed line').toEqual({ editor: 'modified', afterLine: 10 });
    expect(placeLine('old', 10, geometries, false), 'inline, a kept line').toEqual({ editor: 'modified', afterLine: 10 });
    expect(placeLine('old', 99, geometries, false), 'a line no hunk holds has no place').toBeUndefined();
  });
});

describe('zoneInView', () => {
  const shown = visible([[10, 30]], [[50, 70]]);

  it('counts a zone in view when its line is in the viewport of its editor, up to the line before the last', () => {
    expect(zoneInView({ editor: 'modified', afterLine: 10 }, shown), 'after the first line').toBe(true);
    expect(zoneInView({ editor: 'modified', afterLine: 29 }, shown), 'after the line before the last').toBe(true);
    expect(zoneInView({ editor: 'original', afterLine: 60 }, shown), 'in the original editor').toBe(true);
  });

  it('counts a zone out of view after the last line, which may start at the bottom edge, outside the viewport, and in the other editor', () => {
    expect(zoneInView({ editor: 'modified', afterLine: 30 }, shown), 'after the last line').toBe(false);
    expect(zoneInView({ editor: 'modified', afterLine: 9 }, shown), 'above the viewport').toBe(false);
    expect(zoneInView({ editor: 'modified', afterLine: 60 }, shown), 'a line the other editor shows').toBe(false);
  });
});

describe('markDecorations', () => {
  const geometries = [hunkGeometry(MIXED), hunkGeometry(REMOVAL)];
  const base = { geometries, seen: new Set<string>(), findings: [], threads: [], sideBySide: true };

  it('draws a bar for each hunk, seen or not, on the new side, and on the old side for a pure removal', () => {
    const marks = markDecorations({ ...base, seen: new Set([MIXED.hunkHash]) });
    expect(marks.modified, 'the seen hunk on the new side').toEqual([{ id: 'hunk-0', kind: 'hunk-seen', label: 'Hunk seen', startLine: 10, endLine: 14 }]);
    expect(marks.original, 'the removal on the old side').toEqual([{ id: 'hunk-1', kind: 'hunk-unseen', label: 'Hunk not seen', startLine: 30, endLine: 31 }]);
  });

  it('leaves the old side alone inline and for a diff against the previous changeset', () => {
    expect(markDecorations({ ...base, sideBySide: false }).original, 'inline').toEqual([]);
    expect(markDecorations({ ...base, sincePrevious: true }).original, 'since the previous changeset').toEqual([]);
  });

  it('outlines the current hunk of the walk', () => {
    const marks = markDecorations({ ...base, focusHash: MIXED.hunkHash });
    expect(marks.modified.map((spec) => spec.kind), 'the bar and the outline').toEqual(['hunk-unseen', 'walk-focus']);
  });

  it('marks findings by severity on the side they name, with an escaped label', () => {
    const [finding] = reportRecord().findings;
    const nit = { ...finding!, idx: 1, severity: 'nit' as const, side: 'old' as const, line: 11, title: 'a\u202Eb' };
    const marks = markDecorations({ ...base, findings: [finding!, nit] });
    expect(marks.modified.find((spec) => spec.id === 'finding-0'), 'a major finding on the new side').toMatchObject({ kind: 'finding-danger', startLine: 11, endLine: 11 });
    expect(marks.original.find((spec) => spec.id === 'finding-1'), 'a nit on the old side').toMatchObject({ kind: 'finding-info', label: 'nit: a\\u{202E}b' });
    expect(markDecorations({ ...base, sideBySide: false, findings: [nit] }).original, 'no old-side mark inline').toEqual([]);
  });

  it('shades the range of a thread and leaves out outdated, file and old-side threads that have no place', () => {
    const line = threadRecord({ startLine: 11, endLine: 12 });
    const outdated = threadRecord({ id: 'th_00000000000b', anchorState: 'outdated' });
    const file = threadRecord({ id: 'th_00000000000c', level: 'file' });
    const old = threadRecord({ id: 'th_00000000000d', side: 'old', startLine: 11 });
    const marks = markDecorations({ ...base, threads: [line, outdated, file, old] });
    expect(marks.modified.filter((spec) => spec.kind === 'thread'), 'one range on the new side').toEqual([{ id: 'thread-th_000000000001', kind: 'thread', label: 'Comment thread', startLine: 11, endLine: 12 }]);
    expect(marks.original.filter((spec) => spec.kind === 'thread').map((spec) => spec.id), 'the old-side thread on the old side').toEqual(['thread-th_00000000000d']);
    expect(markDecorations({ ...base, sincePrevious: true, threads: [old] }).original, 'not against another changeset').toEqual([]);
  });

  it('colours findings by severity', () => {
    expect(['blocker', 'major', 'minor', 'nit'].map((severity) => findingKind(severity as never)), 'danger for the two highest').toEqual(['finding-danger', 'finding-danger', 'finding-warning', 'finding-info']);
  });
});

describe('hunkAtLine and hunkNearLine', () => {
  const geometries = [hunkGeometry(MIXED), hunkGeometry(REMOVAL)];

  it('finds the hunk that holds a line on a side', () => {
    expect([hunkAtLine(geometries, 'new', 12), hunkAtLine(geometries, 'old', 31), hunkAtLine(geometries, 'new', 99)], 'the first, the second, none').toEqual([0, 1, -1]);
  });

  it('finds the first hunk that begins at or after a line, or the last one', () => {
    expect([hunkNearLine(geometries, 1), hunkNearLine(geometries, 11), hunkNearLine(geometries, 500), hunkNearLine([], 1)], 'the first, the removal below line 30, the last, none').toEqual([0, 1, 1, -1]);
  });
});

describe('lineTarget', () => {
  const geometries = [hunkGeometry(MIXED)];
  const text = fileRecord(0, 'a.ts');
  const check = (patch: Partial<Parameters<typeof lineTarget>[0]>) => lineTarget({ side: 'new', startLine: 10, endLine: 12, geometries, file: text, sincePrevious: false, ...patch });

  it('takes a range on the new side anywhere, also outside the hunks', () => {
    expect(check({}), 'inside').toEqual({ ok: true, side: 'new', startLine: 10, endLine: 12 });
    expect(check({ startLine: 200, endLine: 200 }).ok, 'outside every hunk').toBe(true);
  });

  it('takes an old-side range only when one hunk holds all of it', () => {
    expect(check({ side: 'old', startLine: 10, endLine: 12 }).ok, 'kept and removed lines of one hunk').toBe(true);
    expect(check({ side: 'old', startLine: 12, endLine: 14 }), 'a range that leaves the hunk').toMatchObject({ ok: false });
  });

  it('refuses a range of more than the limit, a large file and the diff since the previous changeset, and says why', () => {
    expect(check({ startLine: 1, endLine: 201 }), 'too long').toMatchObject({ ok: false, reason: 'A comment covers at most 200 lines.' });
    expect(check({ file: fileRecord(0, 'big.sql', { kind: 'large' }) }), 'a large file').toMatchObject({ ok: false, reason: 'A large file takes comments on the file only.' });
    expect(check({ sincePrevious: true }), 'against the previous changeset').toMatchObject({ ok: false });
  });

  it('names a range for a label', () => {
    expect([lineLabel('new', 4, 4), lineLabel('old', 4, 6)], 'one line, old lines').toEqual(['line 4', 'old lines 4 to 6']);
  });
});

describe('placeThreads', () => {
  const geometries = [hunkGeometry(MIXED)];

  it('puts a line thread under the last line of its range and the others above the first line', () => {
    const line = threadRecord({ startLine: 10, endLine: 12 });
    const file = threadRecord({ id: 'th_00000000000b', level: 'file' });
    const outdated = threadRecord({ id: 'th_00000000000c', anchorState: 'outdated' });
    const old = threadRecord({ id: 'th_00000000000d', side: 'old', startLine: 11 });
    const result = placeThreads([line, file, outdated, old], geometries, true, false);
    expect(result.placed.map((entry) => [entry.thread.id, entry.placement]), 'the line thread and the old-side thread side by side').toEqual([
      ['th_000000000001', { editor: 'modified', afterLine: 12 }],
      ['th_00000000000d', { editor: 'original', afterLine: 11 }],
    ]);
    expect(result.fileLevel.map((entry) => entry.id), 'the file and the outdated thread').toEqual(['th_00000000000b', 'th_00000000000c']);
  });

  it('moves old-side threads above the first line when the old side is another changeset or has no place inline', () => {
    const old = threadRecord({ side: 'old', startLine: 11 });
    const lost = threadRecord({ id: 'th_00000000000b', side: 'old', startLine: 99, hunkHash: hex(5) });
    expect(placeThreads([old], geometries, true, true).fileLevel, 'against the previous changeset').toEqual([old]);
    expect(placeThreads([old, lost], geometries, false, false).fileLevel, 'inline: the thread no hunk maps is above the first line').toEqual([lost]);
  });
});
