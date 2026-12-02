import type { ReviewCommandInput } from '../../../core/review/commands';
import type { ThreadRecord } from '../../../core/review/schemas';

/** One call of `review_thread` without the thread it names; the zone adds `threadId`. */
export type ThreadAction = Exclude<ReviewCommandInput<'review_thread'>, { action: 'create' }>;

export interface ThreadZoneProps {
  readonly thread: ThreadRecord;
  readonly interactive: boolean;
  /** The agent's name for the author line of its replies. */
  readonly agent: string;
  /** Sends an action to `review_thread` and resolves with a failure message, or undefined. */
  onAction(action: ThreadAction): Promise<string | undefined>;
}

/**
 * A thread under the last line of its range (0047 section 5.8): the messages in order with their author lines, the reply chip, the
 * anchor state, the composer, the buttons "Save draft", "Delete", "Resolve", "Reopen" and "Reply", and the snapshot in "What the
 * agent will see". Agent text is plain text with escapes. w-review-ui builds it.
 */
export function ThreadZone(_props: ThreadZoneProps) {
  return null;
}
