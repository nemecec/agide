import { describe, expect, it } from 'vitest';
import { checkRange } from './anchorRange';
import { added, hunk } from './threadTestKit';

const HUNKS = [hunk(0, 0, 10, 10, ' ctx a\n-gone\n+came\n ctx b'), hunk(0, 1, 40, 50, ' ctx c\n+more')];

describe('checkRange', () => {
  it('anchors the old side on removed and context lines of one hunk, with that hunk\'s hash', () => {
    expect(checkRange(HUNKS, 'old', 11, 11), 'the removed line').toEqual({ ok: true, hunkHash: HUNKS[0]!.hunkHash });
    expect(checkRange(HUNKS, 'old', 10, 12), 'context, removed and context').toEqual({ ok: true, hunkHash: HUNKS[0]!.hunkHash });
    expect(checkRange(HUNKS, 'old', 40, 40), 'a context line of the second hunk').toEqual({ ok: true, hunkHash: HUNKS[1]!.hunkHash });
  });

  it('refuses an old-side range that is outside every hunk or leaves the hunk that holds its start', () => {
    expect(checkRange(HUNKS, 'old', 30, 30), 'outside').toMatchObject({ ok: false });
    expect(checkRange(HUNKS, 'old', 12, 40), 'from the first hunk into the second').toMatchObject({ ok: false });
    expect(checkRange(HUNKS, 'old', 13, 14), 'past the end of the hunk').toMatchObject({ ok: false });
  });

  it('anchors a new-side range in a hunk with its hash and outside every hunk with none, when the text of the file is known', () => {
    expect(checkRange(HUNKS, 'new', 11, 11, 100), 'the added line').toEqual({ ok: true, hunkHash: HUNKS[0]!.hunkHash });
    expect(checkRange(HUNKS, 'new', 20, 25, 100), 'outside the hunks').toEqual({ ok: true, hunkHash: null });
    expect(checkRange(HUNKS, 'new', 12, 20, 100), 'from a hunk to the lines after it: the hunk of the first line').toEqual({ ok: true, hunkHash: HUNKS[0]!.hunkHash });
    expect(checkRange(HUNKS, 'new', 90, 101, 100), 'after the last line').toMatchObject({ ok: false });
  });

  it('refuses a new-side range that is not wholly in the diff when the text of the file is not known', () => {
    expect(checkRange(HUNKS, 'new', 11, 12), 'inside the hunk').toEqual({ ok: true, hunkHash: HUNKS[0]!.hunkHash });
    expect(checkRange(HUNKS, 'new', 20, 20), 'outside').toMatchObject({ ok: false });
    expect(checkRange(HUNKS, 'new', 12, 14), 'partly outside').toMatchObject({ ok: false });
  });

  it('allows two hundred lines and refuses two hundred and one, and a range that ends before it starts', () => {
    const wide = [hunk(0, 0, 1, 1, added(300))];
    expect(checkRange(wide, 'new', 1, 200), 'two hundred lines').toEqual({ ok: true, hunkHash: wide[0]!.hunkHash });
    expect(checkRange(wide, 'new', 1, 201), 'two hundred and one').toMatchObject({ ok: false });
    expect(checkRange(wide, 'new', 5, 4), 'backwards').toMatchObject({ ok: false });
  });
});
