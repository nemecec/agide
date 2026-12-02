import type { ChangesetFile, Hunk, ReviewReport, ThreadRecord } from '../../../core/review/schemas';
import type { ChangesetDetail } from '../../../core/review/types';

export interface DiffFileViewProps {
  readonly detail: ChangesetDetail;
  readonly file: ChangesetFile;
  readonly hunks: readonly Hunk[];
  readonly report: ReviewReport | undefined;
  readonly threads: readonly ThreadRecord[];
  /** The changeset takes decisions: seen marks and new threads are possible. */
  readonly interactive: boolean;
  /** Show the earlier changeset on the old side ("Changes since the previous changeset"); no new line thread is anchored then. */
  readonly sincePrevious: boolean;
  /** Called after a seen mark or a thread changed, so the changeset view reloads its counts. */
  onChanged(): void;
}

/**
 * The diff of one file (0047 section 5.7) on `DiffView`: the full texts from `review_file_text`, hunk header, finding and thread
 * zones, decorations for seen and unseen hunks, the keymap and the dwell. Replaces `FileView` and `HunkView`; w-review-ui builds it.
 */
export function DiffFileView(_props: DiffFileViewProps) {
  return null;
}
