import type { ChangesetDetail } from '../../../core/review/types';

export interface FileListProps {
  readonly detail: ChangesetDetail;
  readonly selected: number | undefined;
  /** At rung D the list shows flagged files only until the user turns the filter off. */
  readonly flaggedOnly: boolean;
  /** Files the user saved in the worktree after the capture, by path (`file_user_edits`). */
  readonly editedPaths: readonly string[];
  onSelect(fileIdx: number): void;
  onFlaggedOnly(on: boolean): void;
}

/** The file list of the review pane (0047 section 5.7): status, escaped path, counts, highest rung, unseen hunks, open threads, chips. w-review-ui builds it. */
export function FileList(_props: FileListProps) {
  return null;
}
