import { useState } from 'react';
import type { BaseFixDraft, BaseStatusResult, BaseVerdictResult } from '../../../core/review/base/types';
import { currentDialog, openDialog } from '../../dialogs/dialogStore';
import { Button } from '../../ui/Button';
import { Notice } from '../../ui/Notice';
import { plainText } from '../review/plainText';
import { failureOf, getChangeset, listChangesets, run, type Outcome } from '../review/reviewApi';
import { isOpenEntry, pairOf, readBaseAlertPayload } from '../review/testResultsModel';
import { useReviewQuery } from '../review/useReviewQuery';

const OPEN_STATES = ['queued', 'running', 'confirming'];

/**
 * The actions of the alert for a base commit whose check fails (0045 sections 3.5 and 4.8): "Run base again" queues a new job for the pair,
 * "Fix with an agent" opens the start dialog with the draft of a one-agent swarm that makes the check pass, and "Open log" shows the end of
 * the output of the run that decided the base. All three read the pair from the payload of the alert; the live job state comes from
 * `review_base_status`, so the rerun is off while a job of the pair is open. An alert without a swarm, a commit or a policy hash offers
 * nothing. `redBase` is false for the alert about a base without tests, which offers the rerun only: it has no failing run to read or fix.
 */
export function BaseAlertActions({ payload, redBase }: { readonly payload: unknown; readonly redBase: boolean }) {
  const view = readBaseAlertPayload(payload);
  if (view === undefined) return null;
  return <Actions swarmId={view.swarmId} commitId={view.baseCommit} policyHash={view.policyHash} postedState={view.state} fix={redBase && view.canFix} log={redBase} />;
}

interface ActionsProps {
  readonly swarmId: string;
  readonly commitId: string;
  readonly policyHash: string;
  readonly postedState: string | undefined;
  readonly fix: boolean;
  readonly log: boolean;
}

type LogState =
  | { readonly status: 'closed' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly text: string; readonly cut: boolean }
  | { readonly status: 'empty'; readonly why: string }
  | { readonly status: 'error'; readonly message: string };

const fail = <T,>(outcome: Outcome<T>, fallback: string): string => failureOf(outcome) ?? fallback;

/** The repository of the swarm, read from its first changeset: an alert is posted for a base that a changeset of the swarm stands on. */
async function repositoryOf(swarmId: string): Promise<Outcome<string>> {
  const list = await listChangesets(swarmId);
  if (!list.ok) return list;
  const first = list.value[0];
  if (first === undefined) return { ok: false, failure: { message: 'The swarm has no changeset that names its repository.', code: 'not_found' } };
  const detail = await getChangeset(first.id);
  return detail.ok ? { ok: true, value: detail.value.changeset.repoPath } : detail;
}

async function readLog(swarmId: string, commitId: string, policyHash: string): Promise<LogState> {
  const repository = await repositoryOf(swarmId);
  if (!repository.ok) return { status: 'error', message: fail(repository, 'The repository of the swarm could not be read.') };
  const verdicts = await run<BaseVerdictResult>('review_base_verdict', { repository: repository.value, base: commitId });
  if (!verdicts.ok) return { status: 'error', message: fail(verdicts, 'The stored check result could not be read.') };
  const entry = Array.isArray(verdicts.value) ? verdicts.value.find((candidate) => candidate.policyHash === policyHash) : undefined;
  if (entry === undefined) return { status: 'empty', why: 'No run of this base has a stored output.' };
  if (entry.state !== 'red') {
    const verb = entry.state === 'green' ? 'passed' : entry.state === 'not_run' ? 'did not run' : 'has no result';
    const reason = entry.check?.notRunReason ?? null;
    return { status: 'empty', why: `The newest job of this base ${verb}${reason === null || reason === '' ? '' : `: ${plainText(reason)}`}. The output of the red run is not available here.` };
  }
  if (entry.check === undefined) return { status: 'empty', why: 'No run of this base has a stored output.' };
  const tail = entry.check.outputTail;
  if (tail === null || tail === '') return { status: 'empty', why: 'The run left no output.' };
  return { status: 'ready', text: plainText(tail, { multiline: true }), cut: entry.check.truncated };
}

function Actions({ swarmId, commitId, policyHash, postedState, fix, log }: ActionsProps) {
  const status = useReviewQuery(`base-alert/${swarmId}`, () => run<BaseStatusResult>('review_base_status', { swarmId }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [logState, setLogState] = useState<LogState>({ status: 'closed' });
  const entry = status.status === 'ready' ? pairOf(status.value?.pairs, commitId, policyHash) : undefined;
  const open = entry === undefined ? postedState !== undefined && OPEN_STATES.includes(postedState) : isOpenEntry(entry);
  const pair = { swarmId, commitId, policyHash };

  const rerun = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    const failed = failureOf(await run('review_base_rerun', pair));
    setError(failed);
    if (failed === undefined) await status.reload();
    setBusy(false);
  };
  const draft = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    const before = currentDialog();
    const result = await run<BaseFixDraft>('review_base_fix_draft', pair);
    if (!result.ok) setError(result.failure.message);
    else if (result.value?.definition === undefined) setError('The app returned no draft for the fix.');
    else if (currentDialog() !== before) setError('Another dialog is open. Close it and press "Fix with an agent" again.');
    else openDialog({ kind: 'new-swarm', parentFolderId: null, draft: result.value.definition });
    setBusy(false);
  };
  const toggleLog = async (): Promise<void> => {
    if (logState.status !== 'closed') {
      setLogState({ status: 'closed' });
      return;
    }
    setLogState({ status: 'loading' });
    setLogState(await readLog(swarmId, commitId, policyHash));
  };

  return (
    <div className="review-card" data-testid="review-base-actions" data-base-commit={commitId}>
      <div className="review-card-buttons">
        <Button size="sm" disabled={busy || open} data-testid="review-base-rerun" onClick={() => void rerun()}>
          Run base again
        </Button>
        {fix && (
          <Button size="sm" disabled={busy} data-testid="review-base-fix" onClick={() => void draft()}>
            Fix with an agent
          </Button>
        )}
        {log && (
          <Button size="sm" disabled={logState.status === 'loading'} aria-expanded={logState.status !== 'closed'} data-testid="review-base-log-toggle" onClick={() => void toggleLog()}>
            {logState.status === 'closed' ? 'Open log' : 'Close log'}
          </Button>
        )}
      </div>
      {open && (
        <p className="review-muted" data-testid="review-base-running">
          The base check is queued or running.
        </p>
      )}
      {error !== undefined && (
        <Notice tone="danger" data-testid="review-base-error">
          {error}
        </Notice>
      )}
      <LogView state={logState} />
    </div>
  );
}

function LogView({ state }: { readonly state: LogState }) {
  switch (state.status) {
    case 'closed':
      return null;
    case 'loading':
      return (
        <p className="review-muted" data-testid="review-base-log-loading">
          Reading the output of the base check…
        </p>
      );
    case 'error':
      return (
        <Notice tone="danger" data-testid="review-base-log-error">
          {state.message}
        </Notice>
      );
    case 'empty':
      return (
        <p className="review-muted" data-testid="review-base-log-empty">
          {state.why}
        </p>
      );
    case 'ready':
      return (
        <>
          <pre className="review-output" tabIndex={0} aria-label="End of the output of the base check" data-testid="review-base-log">
            {state.text}
          </pre>
          <p className="review-muted">
            The end of the output of the run that decided the base{state.cut ? ', cut short' : ''}. The project's code produced it, so it is untrusted.
          </p>
        </>
      );
  }
}
