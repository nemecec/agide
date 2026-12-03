import type { ChangesetFile, Hunk } from '../../../core/review/schemas';
import { countText } from './reviewModel';

/**
 * The order in which the keys J and K, and the line-by-line mode of rung E, walk a changeset (0047 section 5.7): the stored hunks
 * of each file in order, one step for a file that has none.
 */

/** What a navigation key asks for; the changeset view moves the cursor and the file. */
export type NavigateAction = 'next-hunk' | 'previous-hunk' | 'next-file' | 'previous-file' | 'next-unseen';

export interface Step {
  readonly fileIdx: number;
  /** The index of the hunk in its file; null for a file without hunks. */
  readonly hunkIdx: number | null;
  readonly hash: string | null;
}

export const sameStep = (a: Pick<Step, 'fileIdx' | 'hunkIdx'> | undefined, b: Pick<Step, 'fileIdx' | 'hunkIdx'> | undefined): boolean => a !== undefined && b !== undefined && a.fileIdx === b.fileIdx && a.hunkIdx === b.hunkIdx;

/** The steps for the files in the order given, with the hunks of each file in index order. */
export function walkSteps(files: readonly Pick<ChangesetFile, 'idx'>[], hunks: readonly Hunk[]): Step[] {
  return files.flatMap((file): Step[] => {
    const own = hunks.filter((hunk) => hunk.fileIdx === file.idx).sort((a, b) => a.idx - b.idx);
    return own.length === 0 ? [{ fileIdx: file.idx, hunkIdx: null, hash: null }] : own.map((hunk) => ({ fileIdx: file.idx, hunkIdx: hunk.idx, hash: hunk.hunkHash }));
  });
}

export const indexOfStep = (steps: readonly Step[], current: Pick<Step, 'fileIdx' | 'hunkIdx'> | undefined): number => (current === undefined ? -1 : steps.findIndex((step) => sameStep(step, current)));

/** The step after or before the current one; the first step when nothing is current and the direction is forward; undefined at an end. */
export function stepFrom(steps: readonly Step[], current: Pick<Step, 'fileIdx' | 'hunkIdx'> | undefined, direction: 1 | -1): Step | undefined {
  const at = indexOfStep(steps, current);
  if (at === -1) return direction === 1 ? steps[0] : undefined;
  return steps[at + direction];
}

/** The first step of the next or previous file. */
export function fileStepFrom(steps: readonly Step[], current: Pick<Step, 'fileIdx'> | undefined, direction: 1 | -1): Step | undefined {
  const files = [...new Set(steps.map((step) => step.fileIdx))];
  const at = current === undefined ? -1 : files.indexOf(current.fileIdx);
  const target = at === -1 ? (direction === 1 ? files[0] : undefined) : files[at + direction];
  return target === undefined ? undefined : steps.find((step) => step.fileIdx === target);
}

/** The first unseen step after the current one, then the first unseen step before it; undefined when everything is seen. */
export function nextUnseenStep(steps: readonly Step[], current: Pick<Step, 'fileIdx' | 'hunkIdx'> | undefined, isSeen: (step: Step) => boolean): Step | undefined {
  const at = indexOfStep(steps, current);
  return steps.slice(at + 1).find((step) => !isSeen(step)) ?? steps.slice(0, Math.max(at, 0)).find((step) => !isSeen(step));
}

export interface WalkProgress {
  /** One-based place of the current step, 0 when none is current. */
  readonly position: number;
  readonly total: number;
  readonly unseenHunks: number;
  readonly unseenFiles: number;
}

export function walkProgress(steps: readonly Step[], current: Pick<Step, 'fileIdx' | 'hunkIdx'> | undefined, isSeen: (step: Step) => boolean): WalkProgress {
  const unseen = steps.filter((step) => !isSeen(step));
  return { position: indexOfStep(steps, current) + 1, total: steps.length, unseenHunks: unseen.filter((step) => step.hunkIdx !== null).length, unseenFiles: unseen.filter((step) => step.hunkIdx === null).length };
}

/** The line of the walk's header: the place in the walk and what is still unseen. */
export function walkText(progress: WalkProgress): string {
  const place = progress.position === 0 ? `${countText(progress.total, 'step', 'steps')} in the walk` : `Step ${String(progress.position)} of ${String(progress.total)}`;
  if (progress.unseenHunks === 0 && progress.unseenFiles === 0) return `${place}. Everything is seen.`;
  const parts = [progress.unseenHunks > 0 ? countText(progress.unseenHunks, 'hunk', 'hunks') : '', progress.unseenFiles > 0 ? countText(progress.unseenFiles, 'file without hunks', 'files without hunks') : ''].filter((part) => part !== '');
  return `${place}. Not seen: ${parts.join(' and ')}.`;
}
