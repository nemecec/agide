import type { StoredFinding } from '../../../core/review/schemas';

export interface FindingZoneProps {
  readonly finding: StoredFinding;
  /** The reviewer's name for the author line. */
  readonly author: string;
}

/** The read-only zone under a line with a finding: title, body and author line, all agent text as plain text. w-review-ui builds it. */
export function FindingZone(_props: FindingZoneProps) {
  return null;
}
