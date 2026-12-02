import type { ThreadRecord } from '../../../core/review/schemas';
import type { ThreadAction } from './ThreadZone';

export interface ChangesetThreadsProps {
  /** The threads of the changeset level and the file level of files without hunks. */
  readonly threads: readonly ThreadRecord[];
  readonly interactive: boolean;
  readonly agent: string;
  onAction(action: ThreadAction): Promise<string | undefined>;
  /** Creates a changeset thread with a first draft message. */
  onCreate(body: string): Promise<string | undefined>;
}

/** The threads on the whole changeset, shown in the summary section (0047 section 5.7). w-review-ui builds it. */
export function ChangesetThreads(_props: ChangesetThreadsProps) {
  return null;
}
