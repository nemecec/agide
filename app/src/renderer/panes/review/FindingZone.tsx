import type { StoredFinding } from '../../../core/review/schemas';
import { FindingView } from './FindingView';

export interface FindingZoneProps {
  readonly finding: StoredFinding;
  /** The reviewer's name for the author line. */
  readonly author: string;
}

/** The read-only zone under a line with a finding: title, body and author line, all agent text as plain text. */
export function FindingZone({ finding, author }: FindingZoneProps) {
  return (
    <div className="review-finding-zone" data-testid="review-finding-zone">
      <FindingView finding={finding} author={author} />
    </div>
  );
}
