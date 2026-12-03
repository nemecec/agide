import type { ChangesetDetail } from '../../../core/review/types';
import { Chip } from '../../ui/Chip';
import { Switch } from '../../ui/Switch';
import { REVIEW_ICONS, TONE_ICONS } from '../../ui/icons';
import { countText, fileLabel, fileSeen, highestFileRung, isFlagged, lineCountsText, openThreadCount, RUNG_TONES, statusWord, threadsOfFile } from './reviewModel';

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

/** The files the list shows: every file, or the flagged ones while the filter is on at rung D. */
export const visibleFiles = (detail: ChangesetDetail, flaggedOnly: boolean) => (flaggedOnly && detail.changeset.rung === 'D' ? detail.files.filter((file) => isFlagged(detail, file)) : detail.files);

/**
 * The file list of the review pane (0047 section 5.7): status, escaped path, counts, highest rung, unseen hunks, open threads and the
 * chips "You edited this file" and "Flagged". At rung D a switch limits it to flagged files.
 */
export function FileList({ detail, selected, flaggedOnly, editedPaths, onSelect, onFlaggedOnly }: FileListProps) {
  const files = visibleFiles(detail, flaggedOnly);
  const filtering = detail.changeset.rung === 'D';
  return (
    <nav className="review-file-list" aria-label="Changed files" data-testid="review-files">
      {filtering ? <Switch checked={flaggedOnly} onCheckedChange={onFlaggedOnly} label="Flagged files only" data-testid="review-flagged-only" /> : null}
      {files.length === 0 ? (
        <p className="review-muted" data-testid="review-no-files">
          {detail.files.length === 0 ? 'This changeset changes no file.' : 'No file is flagged.'}
        </p>
      ) : (
        <ul className="review-file-items">
          {files.map((file) => {
            const seen = fileSeen(detail, file.idx);
            const rung = highestFileRung(detail.reasons, file);
            const threads = openThreadCount(threadsOfFile(detail.threads, file.idx));
            const edited = [file.newPath, file.oldPath].some((path) => path !== null && editedPaths.includes(path));
            return (
              <li key={file.idx} data-testid="review-file-row" data-file={file.idx}>
                <button type="button" className="review-file-item" aria-current={selected === file.idx ? 'true' : undefined} data-testid="review-file-open" data-file={file.idx} onClick={() => onSelect(file.idx)}>
                  <span className="review-file-name">{fileLabel(file)}</span>
                  <span className="review-file-facts">
                    <Chip label={statusWord(file)} />
                    <span className="review-muted">{lineCountsText(file.added, file.removed)}</span>
                    {seen.seen ? <Chip tone="success" icon={TONE_ICONS.success.icon} label="Seen" /> : <Chip label={seen.unseenHunks > 0 ? `${String(seen.unseenHunks)} not seen` : 'Not seen'} data-testid="review-file-row-unseen" />}
                    {threads > 0 ? <Chip tone="info" label={countText(threads, 'comment', 'comments')} data-testid="review-file-threads" /> : null}
                    {rung === undefined ? null : <Chip tone={RUNG_TONES[rung]} label={`Rung ${rung}`} />}
                    {isFlagged(detail, file) ? <Chip tone="warning" label="Flagged" data-testid="review-file-flagged" /> : null}
                    {edited ? <Chip tone="info" icon={REVIEW_ICONS.edited.icon} label="You edited this file" data-testid="review-file-edited" /> : null}
                    {file.oddName ? <Chip tone="warning" label="Unusual characters in the name" /> : null}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}
