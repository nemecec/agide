import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_EDITOR_SETTINGS } from '../../../core/editor/settings';
import type { UserEdit } from '../../../core/files/types';
import { DEFAULT_REVIEW_SETTINGS, type ReviewSettings } from '../../../core/review/settings';
import type { ChangesetDetail } from '../../../core/review/types';
import { Banner } from '../../ui/Banner';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { EmptyState } from '../../ui/EmptyState';
import { ACTION_ICONS, PANE_ICONS, TONE_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { openFilePane } from '../files/openFilePane';
import { ActionBar } from './ActionBar';
import { ChangesetThreads } from './ChangesetThreads';
import { CheckBlock, ClaimBlock, DraftsPanel, ReasonsTable, ReportBlock } from './ChangesetSections';
import { DiffFileView } from './DiffFileView';
import { DiffToolbar } from './DiffToolbar';
import { FileList, visibleFiles } from './FileList';
import { createThread, failureOf, getChangeset, getEditorSettings, getUserEdits, listChangesets, markSeen, markSummarySeen, run, threadAction } from './reviewApi';
import { CHECK_CHIPS, RUNG_LABELS, RUNG_TONES, STATE_CHIPS, VERDICT_WORDS, changesetLevelThreads, countText, filePath, fileSeen, isFlagged, lineCountsText, splitDraftThreads, threadsOfFile, unseenTotal } from './reviewModel';
import { plainText } from './plainText';
import { neverSent } from './threadModel';
import type { ActionResult, ThreadAction } from './ThreadZone';
import { ComposedChangeset } from './openComposers';
import { useDwell } from './useDwell';
import { useReviewQuery, type Query } from './useReviewQuery';
import { fileStepFrom, nextUnseenStep, stepFrom, walkProgress, walkSteps, walkText, type NavigateAction, type Step } from './walkModel';

export interface ChangesetViewProps {
  readonly changesetId: string;
  readonly onBack?: () => void;
  readonly onOpenChangeset: (changesetId: string) => void;
  readonly dwellMs?: number;
}

/**
 * One changeset (0040 section 13, 0047 section 5.7): the rung with every reason, its source and evidence, the check result, the
 * reviewer's report with its author, the working agent's claim marked as not verified, the comments on the whole changeset, the
 * file list beside the diff of the selected file, the batch of draft comments and the decisions. The summary counts as seen after
 * the dwell time in view, or by "Mark read"; the mark binds to the content, rung and reasons, so a change lets it lapse and starts the dwell time again.
 */
export function ChangesetView({ changesetId, onBack, onOpenChangeset, dwellMs }: ChangesetViewProps) {
  const query = useReviewQuery(changesetId, () => getChangeset(changesetId), { keep: true });
  if (query.status === 'loading') return <EmptyState icon={PANE_ICONS.review.icon} title="Loading the changeset…" data-testid="review-changeset-loading" />;
  if (query.status === 'error') {
    return (
      <div className="review-section review-pad" data-testid="review-changeset-error">
        <Notice tone="danger">{query.message}</Notice>
        <div className="review-row">
          {onBack !== undefined && <Button onClick={onBack}>Back to the list</Button>}
          <Button variant="primary" onClick={query.reload}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  return (
    <ComposedChangeset.Provider value={query.value.changeset.id}>
      <Body detail={query.value} unread={query.failure} reload={query.reload} onBack={onBack} onOpenChangeset={onOpenChangeset} dwellMs={dwellMs} />
    </ComposedChangeset.Provider>
  );
}

interface BodyProps {
  readonly detail: ChangesetDetail;
  /** Why the last reload of the changeset failed; `detail` is what was read before it. */
  readonly unread: string | undefined;
  readonly reload: () => Promise<void>;
  readonly onBack: (() => void) | undefined;
  readonly onOpenChangeset: (changesetId: string) => void;
  readonly dwellMs: number | undefined;
}

interface Cursor {
  readonly fileIdx: number;
  readonly hunkIdx: number | null;
}

/** The reading settings from the profile; the defaults stand in until they arrive or when they cannot be read. */
function useReviewSettings(): { readonly sideBySide: boolean; readonly collapse: boolean; readonly settings: Pick<ReviewSettings, 'dwellMs' | 'lineByLine'> } {
  const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof getEditorSettings>> | undefined>();
  useEffect(() => {
    let live = true;
    void getEditorSettings().then((result) => live && setLoaded(result));
    return () => {
      live = false;
    };
  }, []);
  const value = loaded?.ok === true ? loaded.value : undefined;
  return {
    sideBySide: value?.editor.reviewSideBySide ?? DEFAULT_EDITOR_SETTINGS.reviewSideBySide,
    collapse: value?.editor.reviewCollapseUnchanged ?? DEFAULT_EDITOR_SETTINGS.reviewCollapseUnchanged,
    settings: value?.review ?? { dwellMs: DEFAULT_REVIEW_SETTINGS.dwellMs, lineByLine: DEFAULT_REVIEW_SETTINGS.lineByLine },
  };
}

/** The files the user saved in the agent's worktree, empty until they are read, and a function that reads them again; a failed read keeps what is known. */
function useUserEdits(swarmId: string, agent: string, stamp: string): { readonly edits: readonly UserEdit[]; readonly readEdits: () => Promise<readonly UserEdit[]> } {
  const [edits, setEdits] = useState<readonly UserEdit[]>([]);
  useEffect(() => {
    let live = true;
    void getUserEdits(swarmId, agent).then((result) => live && result.ok && setEdits(result.value));
    return () => {
      live = false;
    };
  }, [swarmId, agent, stamp]);
  const readEdits = async (): Promise<readonly UserEdit[]> => {
    const result = await getUserEdits(swarmId, agent);
    if (!result.ok) return edits;
    setEdits(result.value);
    return result.value;
  };
  return { edits, readEdits };
}

/** Why the last read of a part of the view failed, or undefined when it is up to date. */
const failureOfQuery = (query: Query<unknown>): string | undefined => (query.status === 'error' ? query.message : query.status === 'ready' ? query.failure : undefined);

function Body({ detail, unread, reload, onBack, onOpenChangeset, dwellMs }: BodyProps) {
  const { changeset } = detail;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const interactive = changeset.state !== 'superseded' && changeset.state !== 'rejected' && changeset.mergedCommit === null;
  const summary = useRef<HTMLDivElement>(null);
  const [failure, setFailure] = useState<string | undefined>();
  const defaults = useReviewSettings();
  const [sideBySideChoice, setSideBySide] = useState<boolean | undefined>();
  const [collapseChoice, setCollapse] = useState<boolean | undefined>();
  const [walk, setWalk] = useState(false);
  const [sincePrevious, setSincePrevious] = useState(false);
  const [flaggedOnly, setFlaggedOnly] = useState(changeset.rung === 'D' && detail.files.some((file) => isFlagged(detail, file)));
  const [selected, setSelected] = useState<number | undefined>();
  const [cursor, setCursor] = useState<Cursor | undefined>();
  const [revealNonce, setRevealNonce] = useState(0);
  const [focusNonce, setFocusNonce] = useState(0);
  const workbench = useRef<HTMLDivElement>(null);

  useEffect(() => setWalk(changeset.rung === 'E'), [changeset.rung]);

  const allHunks = useReviewQuery(`${changeset.id}/hunks`, () => run<ChangesetDetail>('review_get', { changesetId: changeset.id, hunks: true }), { keep: true });
  const hunks = useMemo(() => (allHunks.status === 'ready' ? (allHunks.value.hunks ?? []) : []), [allHunks]);
  const previousId = changeset.supersedes;
  const previousDetail = useReviewQuery(sincePrevious && previousId !== null ? previousId : null, () => getChangeset(previousId ?? ''), { keep: true });
  const stale = unread ?? failureOfQuery(allHunks) ?? (sincePrevious ? failureOfQuery(previousDetail) : undefined);
  const { edits, readEdits } = useUserEdits(changeset.swarmId, changeset.agent, changeset.updatedAt);

  const reloadAll = useCallback(async (): Promise<void> => {
    await Promise.all([reload(), allHunks.reload()]);
  }, [reload, allHunks]);
  const readAgain = (): void => void Promise.all([reloadAll(), ...(sincePrevious ? [previousDetail.reload()] : [])]);

  const markSummary = async (how: 'dwell' | 'marked'): Promise<void> => {
    const result = await markSummarySeen(changeset.id, detail.seen.summaryHash, how);
    if (how === 'marked') setFailure(failureOf(result));
    void reload();
  };
  useDwell(summary, { enabled: interactive && !detail.seen.summary, ratio: 0.5, content: detail.seen.summaryHash, ...(dwellMs === undefined ? {} : { ms: dwellMs }), onSeen: () => void markSummary('dwell') });

  const sideBySide = sideBySideChoice ?? defaults.sideBySide;
  const collapse = walk ? true : (collapseChoice ?? defaults.collapse);
  const files = visibleFiles(detail, flaggedOnly);
  const fileIdx = selected !== undefined && files.some((file) => file.idx === selected) ? selected : files[0]?.idx;
  const file = fileIdx === undefined ? undefined : detail.files.find((candidate) => candidate.idx === fileIdx);
  const steps = useMemo(() => walkSteps(files, hunks), [files, hunks]);
  const fileHunks = useMemo(() => hunks.filter((hunk) => hunk.fileIdx === fileIdx), [hunks, fileIdx]);
  const fileThreads = useMemo(() => (fileIdx === undefined ? [] : threadsOfFile(detail.threads, fileIdx)), [detail.threads, fileIdx]);
  const seenSet = useMemo(() => new Set(detail.seen.hunks), [detail.seen.hunks]);
  const stepSeen = (step: Step): boolean => (step.hash === null ? fileSeen(detail, step.fileIdx).seen : seenSet.has(step.hash));

  const goTo = (target: Step | undefined): void => {
    if (target === undefined) return;
    setCursor({ fileIdx: target.fileIdx, hunkIdx: target.hunkIdx });
    setSelected(target.fileIdx);
    setRevealNonce((nonce) => nonce + 1);
  };
  const navigate = (action: NavigateAction): void => {
    const here = cursor ?? (fileIdx === undefined ? undefined : { fileIdx, hunkIdx: null });
    const started = cursor !== undefined;
    if (action === 'next-hunk') goTo(started ? stepFrom(steps, cursor, 1) : (steps.find((step) => step.fileIdx === fileIdx) ?? steps[0]));
    else if (action === 'previous-hunk') goTo(stepFrom(steps, cursor, -1));
    else if (action === 'next-file') goTo(fileStepFrom(steps, here, 1));
    else if (action === 'previous-file') goTo(fileStepFrom(steps, here, -1));
    else goTo(nextUnseenStep(steps, cursor, stepSeen));
  };

  const worktreeOpener = async (): Promise<void> => {
    if (file === undefined) return;
    const failed = await openFilePane({ kind: 'worktree', swarmId: changeset.swarmId, agent: changeset.agent }, filePath(file));
    if (failed !== undefined) setFailure(failed);
  };
  const markFileSeen = async (): Promise<void> => {
    if (file === undefined) return;
    const result = await markSeen(changeset.id, 'file', 'marked', file.idx);
    if (result.ok) void reload();
    else setFailure(result.failure.message);
  };

  const previousFile = useMemo(() => {
    if (!sincePrevious || previousDetail.status !== 'ready' || file === undefined) return undefined;
    const match = previousDetail.value.files.find((candidate) => candidate.newPath === file.newPath && candidate.newPath !== null);
    return match === undefined ? undefined : { changesetId: previousDetail.value.changeset.id, fileIdx: match.idx };
  }, [sincePrevious, previousDetail, file]);
  const sinceReady = sincePrevious && previousDetail.status === 'ready';

  const act = async (action: ThreadAction): Promise<ActionResult> => {
    const result = await threadAction(action);
    if (!result.ok) return { ok: false, message: result.failure.message };
    await reloadAll();
    return { ok: true, thread: 'deleted' in result.value ? undefined : result.value };
  };
  const createChangesetThread = async (body: string) => {
    const result = await createThread(changeset.id, { level: 'changeset' }, body);
    if (!result.ok) return { ok: false as const, message: result.failure.message };
    await reloadAll();
    return { ok: true as const, thread: result.value };
  };
  const deleteDraft = (entry: ChangesetDetail['threads'][number]): void => {
    const draft = entry.messages.at(-1);
    const action: ThreadAction = neverSent(entry) || draft === undefined ? { action: 'delete', threadId: entry.id } : { action: 'delete_message', threadId: entry.id, messageId: draft.id };
    void act(action).then((result) => !result.ok && setFailure(result.message));
  };

  const drafts = splitDraftThreads(detail.threads);
  const stateChip = STATE_CHIPS[changeset.state];
  const checkpoint = detail.checks.filter((check) => check.target === 'checkpoint').at(-1);
  const unseen = unseenTotal(detail);
  const unmergedOf = (saved: readonly UserEdit[]): string[] => (interactive && changeset.state !== 'accepted' ? [...new Set(saved.filter((edit) => edit.createdAt > changeset.createdAt).map((edit) => edit.path))] : []);
  const unmerged = unmergedOf(edits);
  const newest = async (): Promise<void> => {
    const listed = await listChangesets(changeset.swarmId);
    if (!live.current) return;
    if (!listed.ok) return setFailure(listed.failure.message);
    const latest = listed.value.filter((item) => item.agent === changeset.agent).sort((a, b) => b.seq - a.seq)[0];
    if (latest === undefined || latest.id === changeset.id) setFailure('No newer changeset was found.');
    else onOpenChangeset(latest.id);
  };
  const openFile = (idx: number): void => {
    setSelected(idx);
    setCursor(undefined);
    setFocusNonce((nonce) => nonce + 1);
    workbench.current?.scrollIntoView({ block: 'start' });
  };

  const progress = walkProgress(steps, cursor, stepSeen);
  const editedPaths = edits.map((edit) => edit.path);

  return (
    <div className="review-pad review-stack" data-testid="review-changeset" data-changeset={changeset.id} data-state={changeset.state} data-rung={changeset.rung}>
      <header className="review-header">
        {onBack !== undefined && (
          <Button size="sm" icon={ACTION_ICONS.back.icon} data-testid="review-back" onClick={onBack}>
            Back to the list
          </Button>
        )}
        <h2 className="review-title" data-testid="review-title">
          {changeset.agent}
          <span className="review-muted"> changeset {changeset.seq}</span>
        </h2>
        <div className="review-chips">
          <Chip tone={stateChip.tone} label={stateChip.label} data-testid="review-state" />
          <Chip tone={RUNG_TONES[changeset.rung]} label={`Rung ${changeset.rung}: ${RUNG_LABELS[changeset.rung]}`} data-testid="review-rung" />
          {checkpoint !== undefined && <Chip tone={CHECK_CHIPS[checkpoint.outcome].tone} label={CHECK_CHIPS[checkpoint.outcome].label} />}
          {detail.report !== undefined && <Chip label={VERDICT_WORDS[detail.report.verdict]} />}
          {changeset.mergedCommit !== null && <Chip tone="success" icon={ACTION_ICONS.merge.icon} label="Merged" data-testid="review-merged" />}
          <span className="review-muted">{countText(changeset.fileCount, 'file', 'files')}, {lineCountsText(changeset.added, changeset.removed)}</span>
          {changeset.attempt > 0 && <span className="review-muted">sent back {countText(changeset.attempt, 'time', 'times')} before</span>}
        </div>
      </header>

      {changeset.state === 'superseded' && (
        <Banner
          tone="warning"
          message="The agent changed its work, so a newer changeset replaced this one. Nothing you decide here applies to it."
          actions={
            <Button size="sm" variant="primary" data-testid="review-open-newest" onClick={() => void newest()}>
              Open the newest
            </Button>
          }
          data-testid="review-superseded"
        />
      )}
      {changeset.state === 'rejected' && <Banner tone="info" message="This changeset was rejected and is never merged." data-testid="review-rejected" />}
      {changeset.state === 'sent_back' && <Banner tone="info" message="This work was sent back. The agent's next capture replaces it." data-testid="review-sent-back" />}
      {unmerged.length > 0 && (
        <Banner tone="info" icon={ACTION_ICONS.rename.icon} message={<UnmergedMessage paths={unmerged} />} data-testid="review-user-edits" />
      )}
      {stale !== undefined && (
        <Banner
          tone="warning"
          message={`This view may be out of date, because a part of the changeset could not be read: ${stale}`}
          actions={
            <Button size="sm" data-testid="review-read-again" onClick={readAgain}>
              Try again
            </Button>
          }
          data-testid="review-stale"
        />
      )}
      {failure !== undefined && (
        <Notice tone="danger" data-testid="review-error">
          {failure}
        </Notice>
      )}

      <ActionBar detail={detail} drafts={drafts.live} outdated={drafts.outdated} unmerged={unmerged} readUnmerged={async () => unmergedOf(await readEdits())} onDecided={() => void reload()} />

      <div ref={summary} className="review-block" data-testid="review-summary" data-seen={detail.seen.summary ? 'true' : 'false'}>
        <Heading title="Why this rung">
          {detail.seen.summary ? (
            <Chip tone="success" icon={TONE_ICONS.success.icon} label="Summary read" data-testid="review-summary-seen" />
          ) : (
            interactive && (
              <Button size="sm" icon={ACTION_ICONS['mark-seen'].icon} data-testid="review-mark-summary" onClick={() => void markSummary('marked')}>
                Mark read
              </Button>
            )
          )}
        </Heading>
        <ReasonsTable reasons={detail.reasons} />
        <Heading title="Project check" />
        <CheckBlock checks={detail.checks} failures={detail.failures} base={{ swarmId: changeset.swarmId, repository: changeset.repoPath, commitId: changeset.baseCommit, policyHash: changeset.policyHash }} />
        <Heading title="Reviewer" />
        <ReportBlock report={detail.report} runs={detail.runs} onOpenFile={openFile} />
        <Heading title="What the agent says it did" />
        <ClaimBlock claim={changeset.claim} />
        <Heading title="Comments on the changeset" />
        <ChangesetThreads threads={changesetLevelThreads(detail.threads)} interactive={interactive} agent={changeset.agent} onAction={act} onCreate={createChangesetThread} />
      </div>

      <div ref={workbench} className="review-block" data-testid="review-workbench">
        <Heading title="Files">{unseen > 0 && <span className="review-muted" data-testid="review-unseen-total">{countText(unseen, 'hunk', 'hunks')} not seen</span>}</Heading>
        {detail.files.length === 0 ? (
          <p className="review-muted" data-testid="review-no-files">
            This changeset changes no file.
          </p>
        ) : (
          <div className="review-workbench">
            <FileList detail={detail} selected={fileIdx} flaggedOnly={flaggedOnly} editedPaths={editedPaths} onSelect={openFile} onFlaggedOnly={setFlaggedOnly} />
            <div className="review-diff-column">
              <DiffToolbar
                sideBySide={sideBySide}
                collapse={collapse}
                walkAvailable={changeset.rung === 'E'}
                walk={walk}
                sincePrevious={sincePrevious && previousDetail.status !== 'loading'}
                hasPrevious={previousId !== null}
                canMarkFile={interactive && file !== undefined && !fileSeen(detail, file.idx).seen && hunks.every((hunk) => hunk.fileIdx !== file.idx)}
                canOpenInWorktree={file !== undefined}
                onNavigate={navigate}
                onSideBySide={setSideBySide}
                onCollapse={setCollapse}
                onWalk={setWalk}
                onSincePrevious={setSincePrevious}
                onMarkFile={() => void markFileSeen()}
                onOpenInWorktree={() => void worktreeOpener()}
              />
              {walk && changeset.rung === 'E' && (
                <p className="review-walk" role="status" data-testid="review-walk">
                  {walkText(progress)}
                </p>
              )}
              {file === undefined ? (
                <EmptyState icon={PANE_ICONS.review.icon} title="No file to show" help="Turn the filter off to see every file." />
              ) : (
                <DiffFileView
                  detail={detail}
                  file={file}
                  hunks={fileHunks}
                  report={detail.report}
                  threads={fileThreads}
                  interactive={interactive}
                  sincePrevious={sinceReady}
                  previous={previousFile}
                  sideBySide={sideBySide}
                  collapse={collapse}
                  settings={defaults.settings}
                  walk={walk && changeset.rung === 'E'}
                  cursor={cursor?.fileIdx === file.idx ? (cursor.hunkIdx ?? -1) : -1}
                  revealNonce={revealNonce}
                  focusNonce={focusNonce}
                  agent={changeset.agent}
                  onNavigate={navigate}
                  onToggle={(what) => (what === 'inline' ? setSideBySide(!sideBySide) : setCollapse(!collapse))}
                  onChanged={reloadAll}
                />
              )}
            </div>
          </div>
        )}
      </div>

      <div className="review-block">
        <Heading title="Draft comments" />
        <DraftsPanel live={drafts.live} outdated={drafts.outdated} interactive={interactive} onDelete={deleteDraft} />
      </div>
    </div>
  );
}

function UnmergedMessage({ paths }: { readonly paths: readonly string[] }): ReactNode {
  return (
    <>
      Your edits after this capture are not in this changeset: <code>{paths.map((path) => plainText(path)).join(', ')}</code>
    </>
  );
}

function Heading({ title, children }: { readonly title: string; readonly children?: ReactNode }) {
  return (
    <div className="review-heading">
      <h3>{title}</h3>
      {children}
    </div>
  );
}
