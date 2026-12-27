import { useState } from 'react';
import type { ThreadRecord } from '../../../core/review/schemas';
import { Button } from '../../ui/Button';
import { ACTION_ICONS } from '../../ui/icons';
import { placeInWork } from './reviewModel';
import { NewThreadCard, type NewThreadCardProps } from './NewThreadCard';
import { ThreadZone, type ThreadAction, type ActionResult } from './ThreadZone';

export interface ChangesetThreadsProps {
  /** The threads on the changeset as a whole. */
  readonly threads: readonly ThreadRecord[];
  readonly interactive: boolean;
  readonly agent: string;
  onAction(action: ThreadAction): Promise<ActionResult>;
  /** Creates a changeset thread with a first draft message. */
  onCreate: NewThreadCardProps['onCreate'];
}

/** The threads on the whole changeset, shown in the summary section (0047 section 5.7). The threads of a file show with that file. */
export function ChangesetThreads({ threads, interactive, agent, onAction, onCreate }: ChangesetThreadsProps) {
  const [composing, setComposing] = useState(false);
  const [stored, setStored] = useState<string | undefined>();
  const listed = threads.filter((thread) => thread.id !== stored);
  const close = (): void => {
    setComposing(false);
    setStored(undefined);
  };
  return (
    <div className="review-section" data-testid="review-changeset-threads">
      {listed.length === 0 && !composing ? <p className="review-muted">No comments on the changeset as a whole.</p> : null}
      {listed.map((thread) => (
        <ThreadZone key={thread.id} thread={thread} interactive={interactive} agent={agent} showPlace onAction={onAction} />
      ))}
      {composing ? <NewThreadCard label="Comment on the changeset" place={placeInWork('the changeset', agent)} onCreate={onCreate} onAction={onAction} onStored={setStored} onClose={close} /> : null}
      {interactive && !composing ? (
        <div className="review-row">
          <Button size="sm" icon={ACTION_ICONS.comment.icon} data-testid="review-comment-changeset" onClick={() => setComposing(true)}>
            Comment on the changeset
          </Button>
        </div>
      ) : null}
    </div>
  );
}
