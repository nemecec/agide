import { useState } from 'react';
import type { ChangesetDetail } from '../../../core/review/types';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { ACTION_ICONS, TONE_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { Toolbar, ToolbarItem } from '../../ui/Toolbar';
import { AcceptEditsDialog, DemoteDialog, EscalateDialog, RejectDialog, SendBackDialog } from './ReviewDialogs';
import { storeOpenComposers } from './openComposers';
import { accept, basisOf } from './reviewApi';
import type { ThreadRecord } from '../../../core/review/schemas';
import { acceptBlock, actionState, holdsUnreadable } from './reviewModel';

type Open = 'reject' | 'send-back' | 'escalate' | 'demote' | 'accept-edits' | null;

export interface ActionBarProps {
  readonly detail: ChangesetDetail;
  /** Threads with a draft message that the send-back carries, and those it leaves out. */
  readonly drafts: readonly ThreadRecord[];
  readonly outdated: readonly ThreadRecord[];
  /** Files the user saved in the worktree after the capture; they are not in the changeset, and Accept says so. */
  readonly unmerged: readonly string[];
  /** Reads those files again when Accept is pressed: a save in an editor pane sends no event to the review. */
  readonly readUnmerged: () => Promise<readonly string[]>;
  /** Called after a decision went through, so the view reloads. */
  readonly onDecided: () => void;
}

/** What stops the user from accepting, in words, for the line under the buttons. */
function hint(detail: ChangesetDetail): string | undefined {
  const { changeset } = detail;
  if (changeset.state === 'superseded') return 'A newer changeset replaced this one, so no decision on it applies.';
  if (changeset.state === 'rejected') return 'This changeset was rejected.';
  if (changeset.mergedCommit !== null) return 'This changeset is merged.';
  if (holdsUnreadable(detail)) return 'Part of what Agide stored for this changeset cannot be read, so it cannot be accepted or sent back. Reject it, or write to the agent: its next changeset replaces this one.';
  if (changeset.state === 'in_review') return 'The reviewer is still working. You can accept or decide now without waiting.';
  if (changeset.rung === 'D') return acceptBlock(detail) ?? 'At rung D every flagged hunk must be seen before you accept.';
  if (changeset.rung === 'E') return acceptBlock(detail) ?? 'At rung E every hunk and every file must be seen before you accept.';
  return undefined;
}

/**
 * Accept, send back, reject and the two rung changes of one changeset (0040 section 11.3). Accept sends the
 * content hash and rung that the view shows, so content that changed in the meantime is refused and the view says
 * so. Rung B and above without a reviewer report needs the "without the reviewer" tick.
 */
export function ActionBar({ detail, drafts, outdated, unmerged, readUnmerged, onDecided }: ActionBarProps) {
  const [open, setOpen] = useState<Open>(null);
  const [withoutReviewer, setWithoutReviewer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [storing, setStoring] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const allowed = actionState(detail);
  const note = hint(detail);
  const close = (): void => setOpen(null);

  const doAccept = async (): Promise<void> => {
    setOpen(null);
    setBusy(true);
    setError(undefined);
    const result = await accept(basisOf(detail.changeset), { withoutReviewer: allowed.needsWithoutReviewer && withoutReviewer });
    setBusy(false);
    if (result.ok) onDecided();
    else setError(result.failure.message);
  };
  const askAccept = async (): Promise<void> => {
    setBusy(true);
    const paths = await readUnmerged();
    setBusy(false);
    if (paths.length > 0) setOpen('accept-edits');
    else await doAccept();
  };
  /** The send-back carries the stored comments, so the open composers store what they hold before the dialog lists them. */
  const askSendBack = async (): Promise<void> => {
    setStoring(true);
    setError(undefined);
    const refusal = await storeOpenComposers(detail.changeset.id);
    setStoring(false);
    if (refusal === undefined) setOpen((current) => current ?? 'send-back');
    else setError(`Nothing is sent back, because a comment could not be stored. Its text stays in the comment box. Reason: ${refusal}`);
  };
  const dialog = { detail, onClose: close, onDone: onDecided };

  return (
    <div className="review-actions" data-testid="review-actions">
      <Toolbar aria-label="Decisions" className="review-toolbar">
        <ToolbarItem asChild>
          <Button variant="primary" icon={TONE_ICONS.success.icon} loading={busy} disabled={storing || !allowed.accept || (allowed.needsWithoutReviewer && !withoutReviewer)} data-testid="review-accept" onClick={() => void askAccept()}>
            Accept
          </Button>
        </ToolbarItem>
        <ToolbarItem asChild>
          <Button loading={storing} disabled={!allowed.sendBack} data-testid="review-send-back" onClick={() => void askSendBack()}>
            Send back…
          </Button>
        </ToolbarItem>
        <ToolbarItem asChild>
          <Button variant="danger" disabled={!allowed.reject} data-testid="review-reject" onClick={() => setOpen('reject')}>
            Reject…
          </Button>
        </ToolbarItem>
        <ToolbarItem asChild>
          <Button icon={ACTION_ICONS.escalate.icon} disabled={!allowed.escalate} data-testid="review-escalate" onClick={() => setOpen('escalate')}>
            Raise the rung…
          </Button>
        </ToolbarItem>
        <ToolbarItem asChild>
          <Button variant="quiet" disabled={!allowed.demote} data-testid="review-demote" onClick={() => setOpen('demote')}>
            Lower the rung…
          </Button>
        </ToolbarItem>
      </Toolbar>
      {allowed.accept && allowed.needsWithoutReviewer && (
        <Checkbox checked={withoutReviewer} onCheckedChange={setWithoutReviewer} label="Accept without the reviewer" description="No reviewer report is stored for this changeset. The decision records that you went without it." data-testid="review-without-reviewer" />
      )}
      {note !== undefined && (
        <p className="review-muted" data-testid="review-action-hint">
          {note}
        </p>
      )}
      {error !== undefined && (
        <Notice tone="danger" data-testid="review-action-error">
          {error}
        </Notice>
      )}
      {open === 'accept-edits' && <AcceptEditsDialog paths={unmerged} busy={busy} onClose={close} onConfirm={() => void doAccept()} />}
      {open === 'reject' && <RejectDialog {...dialog} />}
      {open === 'send-back' && <SendBackDialog {...dialog} drafts={drafts} outdated={outdated} />}
      {open === 'escalate' && <EscalateDialog {...dialog} />}
      {open === 'demote' && <DemoteDialog {...dialog} />}
    </div>
  );
}
