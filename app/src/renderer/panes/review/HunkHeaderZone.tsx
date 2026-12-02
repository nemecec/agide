import type { Hunk } from '../../../core/review/schemas';

export interface HunkHeaderZoneProps {
  readonly hunk: Hunk;
  readonly seen: boolean;
  readonly findingCount: number;
  readonly interactive: boolean;
  onMarkSeen(): void;
}

/** The 24 px zone above a stored hunk: the `@@` range, the section text (escaped), the seen chip and "Mark seen". w-review-ui builds it. */
export function HunkHeaderZone(_props: HunkHeaderZoneProps) {
  return null;
}
