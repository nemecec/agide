import type { Hunk } from '../../../core/review/schemas';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { ACTION_ICONS, TONE_ICONS } from '../../ui/icons';
import { plainText } from './plainText';
import { countText } from './reviewModel';

export interface HunkHeaderZoneProps {
  readonly hunk: Hunk;
  readonly seen: boolean;
  readonly findingCount: number;
  readonly interactive: boolean;
  /** The hunk is the current one of the keys or the line-by-line walk. */
  readonly current?: boolean;
  onMarkSeen(): void;
}

/** The zone above a stored hunk: the `@@` range, the section text (escaped), the seen chip, "Mark seen" and the count of findings. */
export function HunkHeaderZone({ hunk, seen, findingCount, interactive, current = false, onMarkSeen }: HunkHeaderZoneProps) {
  const range = `@@ -${String(hunk.oldStart)},${String(hunk.oldLines)} +${String(hunk.newStart)},${String(hunk.newLines)} @@`;
  return (
    <div className="review-hunk-header" data-testid="review-hunk-header" data-hunk={hunk.idx} data-seen={seen ? 'true' : 'false'} data-current={current || undefined} role="group" aria-label={`Hunk ${String(hunk.idx + 1)}, ${seen ? 'seen' : 'not seen'}`}>
      <code className="review-hunk-range">{range}</code>
      {hunk.section === null || hunk.section === '' ? null : <span className="review-hunk-section">{plainText(hunk.section)}</span>}
      {findingCount > 0 ? <span className="review-muted">{countText(findingCount, 'finding', 'findings')}</span> : null}
      <span className="review-hunk-seen">
        {seen ? <Chip tone="success" icon={TONE_ICONS.success.icon} label="Seen" data-testid="review-hunk-seen" /> : <Chip label="Not seen" data-testid="review-hunk-unseen" />}
        {interactive && !seen ? (
          <Button size="sm" icon={ACTION_ICONS['mark-seen'].icon} data-testid="review-mark-hunk" onClick={onMarkSeen}>
            Mark seen
          </Button>
        ) : null}
      </span>
    </div>
  );
}
