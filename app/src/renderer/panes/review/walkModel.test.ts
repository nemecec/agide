import { describe, expect, it } from 'vitest';
import { hunkRecord, fileRecord } from './reviewFixtures';
import { fileStepFrom, indexOfStep, nextUnseenStep, sameStep, stepFrom, walkProgress, walkSteps, walkText } from './walkModel';

const files = [fileRecord(0, 'a.ts'), fileRecord(1, 'logo.png'), fileRecord(2, 'c.ts')];
const hunks = [hunkRecord(2, 1, '+x'), hunkRecord(0, 0, '+a'), hunkRecord(0, 1, '+b'), hunkRecord(2, 0, '+c')];
const steps = walkSteps(files, hunks);
const key = (step: { fileIdx: number; hunkIdx: number | null } | undefined) => (step === undefined ? undefined : `${String(step.fileIdx)}:${String(step.hunkIdx)}`);

describe('walkSteps', () => {
  it('walks the hunks of each file in index order, with one step for a file that has none', () => {
    expect(steps.map(key), 'file order, hunk order, a step for the hunkless file').toEqual(['0:0', '0:1', '1:null', '2:0', '2:1']);
    expect(steps[2]!.hash, 'a hunkless file has no hash').toBeNull();
  });

  it('follows the order of the files it is given, so a filtered list gives a shorter walk', () => {
    expect(walkSteps([files[2]!], hunks).map(key), 'one file').toEqual(['2:0', '2:1']);
  });
});

describe('stepping', () => {
  it('moves one step either way and stops at the ends', () => {
    expect(key(stepFrom(steps, { fileIdx: 0, hunkIdx: 1 }, 1)), 'forward into the hunkless file').toBe('1:null');
    expect(key(stepFrom(steps, { fileIdx: 2, hunkIdx: 1 }, 1)), 'nothing after the last').toBeUndefined();
    expect(key(stepFrom(steps, { fileIdx: 0, hunkIdx: 0 }, -1)), 'nothing before the first').toBeUndefined();
    expect(key(stepFrom(steps, { fileIdx: 2, hunkIdx: 0 }, -1)), 'back into the hunkless file').toBe('1:null');
  });

  it('starts at the first step going forward from nowhere, and nowhere going back', () => {
    expect([key(stepFrom(steps, undefined, 1)), key(stepFrom(steps, undefined, -1))], 'forward and back from nothing').toEqual(['0:0', undefined]);
    expect(indexOfStep(steps, { fileIdx: 9, hunkIdx: 0 }), 'a step that is not in the walk').toBe(-1);
  });

  it('moves to the first step of the next or previous file', () => {
    expect(key(fileStepFrom(steps, { fileIdx: 0 }, 1)), 'next file').toBe('1:null');
    expect(key(fileStepFrom(steps, { fileIdx: 2 }, -1)), 'previous file').toBe('1:null');
    expect(key(fileStepFrom(steps, { fileIdx: 2 }, 1)), 'no file after the last').toBeUndefined();
    expect([key(fileStepFrom(steps, undefined, 1)), key(fileStepFrom(steps, undefined, -1))], 'from nowhere: the first file, or none going back').toEqual(['0:0', undefined]);
  });

  it('compares steps by file and hunk only', () => {
    expect([sameStep(steps[0], { fileIdx: 0, hunkIdx: 0 }), sameStep(steps[0], steps[1]), sameStep(undefined, steps[0])], 'same, different, absent').toEqual([true, false, false]);
  });
});

describe('nextUnseenStep', () => {
  const seen = (...done: string[]) => (step: { fileIdx: number; hunkIdx: number | null }) => done.includes(key(step)!);

  it('finds the first unseen step after the current one, then wraps to the start, then gives up', () => {
    expect(key(nextUnseenStep(steps, { fileIdx: 0, hunkIdx: 0 }, seen('0:0', '0:1', '1:null'))), 'after the current').toBe('2:0');
    expect(key(nextUnseenStep(steps, { fileIdx: 2, hunkIdx: 1 }, seen('0:1', '1:null', '2:0', '2:1'))), 'wraps to the first').toBe('0:0');
    expect(nextUnseenStep(steps, { fileIdx: 0, hunkIdx: 0 }, () => true), 'everything is seen').toBeUndefined();
    expect(key(nextUnseenStep(steps, undefined, seen('0:0'))), 'from nowhere').toBe('0:1');
  });
});

describe('progress', () => {
  it('counts the unseen hunks and files without hunks and the place in the walk', () => {
    const progress = walkProgress(steps, { fileIdx: 0, hunkIdx: 1 }, (step) => step.fileIdx === 0);
    expect(progress, 'step two of five, three hunks and the file without hunks are left').toEqual({ position: 2, total: 5, unseenHunks: 2, unseenFiles: 1 });
  });

  it('writes the header line of the walk', () => {
    expect(walkText({ position: 2, total: 5, unseenHunks: 2, unseenFiles: 1 }), 'with both kinds').toBe('Step 2 of 5. Not seen: 2 hunks and 1 file without hunks.');
    expect(walkText({ position: 5, total: 5, unseenHunks: 1, unseenFiles: 0 }), 'one hunk').toBe('Step 5 of 5. Not seen: 1 hunk.');
    expect(walkText({ position: 0, total: 5, unseenHunks: 0, unseenFiles: 3 }), 'no current step').toBe('5 steps in the walk. Not seen: 3 files without hunks.');
    expect(walkText({ position: 5, total: 5, unseenHunks: 0, unseenFiles: 0 }), 'all seen').toBe('Step 5 of 5. Everything is seen.');
  });
});
