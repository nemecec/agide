import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Rung, ThreadRecord } from '../../../core/review/schemas';
import { RUNGS } from '../../../core/review/schemas';
import type { ChangesetDetail } from '../../../core/review/types';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Dialog } from '../../ui/Dialog';
import { Disclosure } from '../../ui/Disclosure';
import { TextArea } from '../../ui/Field';
import { Notice } from '../../ui/Notice';
import { Select } from '../../ui/Select';
import { plainText } from './plainText';
import { basisOf, demote, escalate, previewSendBack, reject, sendBack, type Outcome } from './reviewApi';
import { RUNG_LABELS, countText, findingId, rungIndex, sortReasons, threadPlace, trimmedByPlace } from './reviewModel';
import { lastDraft } from './threadModel';

interface DialogShellProps {
  readonly title: string;
  readonly testId: string;
  readonly confirmLabel: string;
  readonly confirmVariant?: 'primary' | 'danger';
  readonly canConfirm: boolean;
  readonly busy: boolean;
  readonly error: string | undefined;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly children: ReactNode;
}

function Shell({ title, testId, confirmLabel, confirmVariant = 'primary', canConfirm, busy, error, onClose, onConfirm, children }: DialogShellProps) {
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      size={480}
      data-testid={testId}
      onSubmit={(event) => {
        event.preventDefault();
        if (canConfirm && !busy) onConfirm();
      }}
      footer={
        <>
          <Button data-dialog-cancel onClick={onClose}>
            Cancel
          </Button>
          <Button variant={confirmVariant} type="submit" disabled={!canConfirm} loading={busy} data-testid={`${testId}-confirm`}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      {error !== undefined && (
        <Notice tone="danger" data-testid={`${testId}-error`}>
          {error}
        </Notice>
      )}
    </Dialog>
  );
}

/** Closes the dialog that asks for it, and nothing once that dialog is gone: another one may be open in its place. */
function useOwnClose(onClose: () => void): () => void {
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  return () => {
    if (open.current) onClose();
  };
}

/** Runs a command, closes on success and shows the failure otherwise. */
function useSubmit(onDone: () => void): { readonly busy: boolean; readonly error: string | undefined; readonly submit: <T>(call: () => Promise<Outcome<T>>) => Promise<Outcome<T>> } {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const submit = async <T,>(call: () => Promise<Outcome<T>>): Promise<Outcome<T>> => {
    setBusy(true);
    setError(undefined);
    const result = await call();
    setBusy(false);
    if (result.ok) onDone();
    else setError(result.failure.message);
    return result;
  };
  return { busy, error, submit };
}

export interface DialogProps {
  readonly detail: ChangesetDetail;
  readonly onClose: () => void;
  /** Called after the command succeeded, before the dialog closes. */
  readonly onDone: () => void;
}

export function RejectDialog({ detail, onClose, onDone }: DialogProps) {
  const [reason, setReason] = useState('');
  const close = useOwnClose(onClose);
  const { busy, error, submit } = useSubmit(() => {
    onDone();
    close();
  });
  return (
    <Shell
      title="Reject this changeset?"
      testId="review-reject-dialog"
      confirmLabel="Reject"
      confirmVariant="danger"
      canConfirm={reason.trim() !== ''}
      busy={busy}
      error={error}
      onClose={onClose}
      onConfirm={() => void submit(() => reject(basisOf(detail.changeset), reason.trim()))}
    >
      <p>A rejected changeset is never merged. Say why, so the record keeps it.</p>
      <TextArea label="Reason" value={reason} maxLength={1_000} data-autofocus data-testid="review-reject-reason" onChange={(event) => setReason(event.target.value)} />
    </Shell>
  );
}

const PREVIEW_DELAY_MS = 300;

type Preview = { readonly status: 'loading' } | { readonly status: 'ready'; readonly text: string; readonly trimmed: readonly string[]; readonly threads: number } | { readonly status: 'error'; readonly message: string };

/** The message the send-back would deliver and what it cut, asked again a moment after the message, the chosen findings or the draft comments change; nothing is sent. */
function usePreview(detail: ChangesetDetail, message: string, chosen: ReadonlySet<string>, drafts: readonly ThreadRecord[]): Preview {
  const [preview, setPreview] = useState<Preview>({ status: 'loading' });
  const first = useRef(true);
  const ids = [...chosen].sort().join(',');
  const draftTexts = JSON.stringify(drafts.map((entry) => [entry.id, lastDraft(entry)?.body]));
  useEffect(() => {
    setPreview({ status: 'loading' });
    let live = true;
    const timer = setTimeout(
      () => {
        void previewSendBack(basisOf(detail.changeset), message.trim(), ids === '' ? [] : ids.split(',')).then((result) => {
          if (live) setPreview(result.ok ? { status: 'ready', ...result.value } : { status: 'error', message: result.failure.message });
        });
      },
      first.current ? 0 : PREVIEW_DELAY_MS,
    );
    first.current = false;
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [detail.changeset.id, detail.changeset.contentHash, detail.changeset.rung, message, ids, draftTexts]);
  return preview;
}

export function SendBackDialog({ detail, drafts, outdated, onClose, onDone }: DialogProps & { readonly drafts: readonly ThreadRecord[]; readonly outdated: readonly ThreadRecord[] }) {
  const [message, setMessage] = useState('');
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const close = useOwnClose(onClose);
  const { busy, error, submit } = useSubmit(() => {
    onDone();
    close();
  });
  const preview = usePreview(detail, message, chosen, drafts);
  const report = detail.report;
  const toggle = (id: string, on: boolean): void => setChosen((previous) => new Set(on ? [...previous, id] : [...previous].filter((known) => known !== id)));
  return (
    <Shell
      title="Send this work back"
      testId="review-send-back-dialog"
      confirmLabel="Send back"
      canConfirm={preview.status === 'ready'}
      busy={busy}
      error={error}
      onClose={onClose}
      onConfirm={() => void submit(() => sendBack(basisOf(detail.changeset), message.trim(), [...chosen]))}
    >
      <p>The agent receives your message, the comment threads below and the reviewer findings you tick, as one message.</p>
      <TextArea label="Message to the agent" value={message} maxLength={4_000} data-autofocus data-testid="review-send-back-message" onChange={(event) => setMessage(event.target.value)} />
      <div className="review-dialog-list" data-testid="review-send-back-drafts">
        <p className="review-dialog-heading">Comment threads sent with it ({drafts.length})</p>
        {drafts.length === 0 && <p className="review-muted">None.</p>}
        {drafts.map((entry) => (
          <p key={entry.id} className="review-dialog-item">
            <code>{threadPlace(entry)}</code> {plainText(lastDraft(entry)?.body ?? '', { multiline: true })}
          </p>
        ))}
        {outdated.length > 0 && <p className="review-muted">{countText(outdated.length, 'comment', 'comments')} point at code that changed and {outdated.length === 1 ? 'is' : 'are'} not sent.</p>}
      </div>
      {report !== undefined && report.findings.length > 0 && (
        <div className="review-dialog-list" data-testid="review-send-back-findings">
          <p className="review-dialog-heading">Reviewer findings to include</p>
          {report.findings.map((finding) => (
            <div key={finding.idx} className="review-dialog-item">
              <Checkbox checked={chosen.has(findingId(report, finding))} onCheckedChange={(on) => toggle(findingId(report, finding), on)} label={`${finding.severity}: ${plainText(finding.title)}`} data-testid="review-send-back-finding" />
            </div>
          ))}
        </div>
      )}
      <div className="review-dialog-list" data-testid="review-send-back-preview" aria-busy={preview.status === 'loading'}>
        <p className="review-dialog-heading">What is sent</p>
        {preview.status === 'loading' && <p className="review-muted">Preparing the message…</p>}
        {preview.status === 'error' && (
          <Notice tone="danger" data-testid="review-send-back-preview-error">
            {preview.message}
          </Notice>
        )}
        {preview.status === 'ready' && (
          <>
            {preview.trimmed.length > 0 && (
              <Notice tone="warning" role="status" data-testid="review-send-back-trimmed">
                Cut to stay within the limits: {trimmedByPlace(preview.trimmed, drafts).map((cut) => plainText(cut)).join('; ')}
              </Notice>
            )}
            <Disclosure label={`The message the agent receives (${countText(preview.threads, 'thread', 'threads')})`} data-testid="review-send-back-text-toggle">
              <pre className="review-output" tabIndex={0} aria-label="The message the agent receives" data-testid="review-send-back-text">
                {plainText(preview.text, { multiline: true })}
              </pre>
            </Disclosure>
          </>
        )}
      </div>
    </Shell>
  );
}

/** Accept asks again when the user saved files in the worktree after the capture: the merge takes the captured commit, so those edits are not part of it. */
export function AcceptEditsDialog({ paths, busy, onClose, onConfirm }: { readonly paths: readonly string[]; readonly busy: boolean; readonly onClose: () => void; readonly onConfirm: () => void }) {
  return (
    <Shell title="Accept without your edits?" testId="review-accept-edits-dialog" confirmLabel="Accept" canConfirm busy={busy} error={undefined} onClose={onClose} onConfirm={onConfirm}>
      <p>You saved these files in the worktree after this work was captured. They are not part of this changeset. They stay in the worktree, uncommitted, and go when the worktree is removed.</p>
      <ul className="review-list" data-testid="review-accept-edits-files">
        {paths.map((path) => (
          <li key={path}>{plainText(path)}</li>
        ))}
      </ul>
    </Shell>
  );
}

export function EscalateDialog({ detail, onClose, onDone }: DialogProps) {
  const higher = RUNGS.filter((rung) => rungIndex(rung) > rungIndex(detail.changeset.rung));
  const [to, setTo] = useState<Rung>(higher[0] ?? 'E');
  const [reason, setReason] = useState('');
  const close = useOwnClose(onClose);
  const { busy, error, submit } = useSubmit(() => {
    onDone();
    close();
  });
  return (
    <Shell
      title="Raise the rung"
      testId="review-escalate-dialog"
      confirmLabel="Raise the rung"
      canConfirm={higher.length > 0}
      busy={busy}
      error={error}
      onClose={onClose}
      onConfirm={() => void submit(() => escalate(detail.changeset.id, to, reason.trim()))}
    >
      <p>
        The rung is {detail.changeset.rung}. A higher rung asks for more of your attention before this work can be accepted.
      </p>
      {higher.length === 0 ? (
        <Notice tone="info">The rung is already the highest.</Notice>
      ) : (
        <>
          <Select value={to} onValueChange={(value) => setTo(value as Rung)} options={higher.map((rung) => ({ value: rung, label: `${rung}: ${RUNG_LABELS[rung]}` }))} aria-label="New rung" data-testid="review-escalate-rung" />
          <TextArea label="Reason (optional)" value={reason} maxLength={1_000} data-testid="review-escalate-reason" onChange={(event) => setReason(event.target.value)} />
        </>
      )}
    </Shell>
  );
}

export function DemoteDialog({ detail, onClose, onDone }: DialogProps) {
  const lower = RUNGS.filter((rung) => rungIndex(rung) < rungIndex(detail.changeset.rung));
  const [to, setTo] = useState<Rung>(lower[lower.length - 1] ?? 'A');
  const [reason, setReason] = useState('');
  const [token, setToken] = useState<string | undefined>();
  const close = useOwnClose(onClose);
  const { busy, error, submit } = useSubmit(() => undefined);
  const hardBlockers = sortReasons(detail.reasons).filter((reason) => reason.hard && rungIndex(reason.minRung) > rungIndex(to));
  const run = async (): Promise<void> => {
    const result = await submit(() => demote(basisOf(detail.changeset), to, reason.trim(), token));
    if (!result.ok) return;
    if (result.value.committed) {
      onDone();
      close();
    } else setToken(result.value.confirmToken);
  };
  return (
    <Shell
      title="Lower the rung"
      testId="review-demote-dialog"
      confirmLabel={token === undefined ? 'Lower the rung' : 'Lower it below the floor'}
      confirmVariant={token === undefined ? 'primary' : 'danger'}
      canConfirm={reason.trim().length >= 10 && lower.length > 0}
      busy={busy}
      error={error}
      onClose={onClose}
      onConfirm={() => void run()}
    >
      <p>The rung is {detail.changeset.rung}. Say why a lower rung is enough; the reason is kept in the record.</p>
      <Select
        value={to}
        onValueChange={(value) => {
          setTo(value as Rung);
          setToken(undefined);
        }}
        options={lower.map((rung) => ({ value: rung, label: `${rung}: ${RUNG_LABELS[rung]}` }))}
        aria-label="New rung"
        data-testid="review-demote-rung"
      />
      <TextArea label="Reason (at least ten characters)" value={reason} maxLength={1_000} data-testid="review-demote-reason" onChange={(event) => setReason(event.target.value)} />
      {(token !== undefined || hardBlockers.length > 0) && (
        <Notice tone="warning" role="alert" data-testid="review-demote-floor">
          {token === undefined ? 'Hard reasons hold the floor above this rung. Lowering it asks for a second confirmation.' : 'Press the button again to lower the rung below its floor. These reasons set the floor:'}{' '}
          {hardBlockers.map((reason) => reason.id).join(', ')}
        </Notice>
      )}
    </Shell>
  );
}
