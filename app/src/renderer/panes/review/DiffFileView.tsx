import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { ReviewSettings } from '../../../core/review/settings';
import type { ChangesetFile, Hunk, ReviewReport, ThreadRecord } from '../../../core/review/schemas';
import type { ThreadAnchorInput } from '../../../core/review/commands';
import type { ChangesetDetail } from '../../../core/review/types';
import { DiffView } from '../../editor/DiffView';
import type { DecorationSpec, DiffViewHandle, VisibleRanges, ZoneSpec } from '../../editor/types';
import { Button } from '../../ui/Button';
import { Chip } from '../../ui/Chip';
import { EmptyState } from '../../ui/EmptyState';
import { ACTION_ICONS, PANE_ICONS, TONE_ICONS } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { hunkAtLine, hunkGeometry, hunkNearLine, lineLabel, lineTarget, markDecorations, placeLine, placeThreads, zoneInView, type HunkGeometry, type Placement } from './diffModel';
import { FindingZone } from './FindingZone';
import { HunkHeaderZone } from './HunkHeaderZone';
import { NewThreadCard } from './NewThreadCard';
import { createThread, markSeen, threadAction } from './reviewApi';
import { matchReviewKey, type ReviewAction } from './reviewKeymap';
import { fileLabel, fileSeen, findingsOfFile, hunklessNotice, lineCountsText, placeInWork, statusWord } from './reviewModel';
import { StoredHunks } from './StoredHunks';
import { ThreadZone, type ActionResult, type ThreadAction } from './ThreadZone';
import { useFileTexts, type PreviousFile } from './useFileTexts';
import { useVisibleDwell } from './useVisibleDwell';
import type { NavigateAction } from './walkModel';
import { dwellRule } from './visibleDwell';

export interface DiffFileViewProps {
  readonly detail: ChangesetDetail;
  readonly file: ChangesetFile;
  readonly hunks: readonly Hunk[];
  readonly report: ReviewReport | undefined;
  /** The line and file threads of this file. */
  readonly threads: readonly ThreadRecord[];
  /** The changeset takes decisions: seen marks and new threads are possible. */
  readonly interactive: boolean;
  /** Show the earlier changeset on the old side ("Changes since the previous changeset"); no new line thread is anchored then. */
  readonly sincePrevious: boolean;
  /** The same file in the changeset that this one replaced; undefined when the file is new in this one. */
  readonly previous: PreviousFile | undefined;
  readonly sideBySide: boolean;
  readonly collapse: boolean;
  readonly settings: Pick<ReviewSettings, 'dwellMs' | 'lineByLine'>;
  /** The line-by-line walk of rung E: the current hunk has the focus outline. */
  readonly walk: boolean;
  /** The index of the current hunk of this file, or -1. */
  readonly cursor: number;
  /** Changes when the current hunk is to be revealed again. */
  readonly revealNonce: number;
  /** Changes when the diff is to take the keyboard focus. */
  readonly focusNonce: number;
  /** The agent's name for the author line of its replies. */
  readonly agent: string;
  onNavigate(action: NavigateAction): void;
  onToggle(what: 'inline' | 'collapse'): void;
  /** Called after a seen mark or a thread changed, so the changeset view reloads; the view waits for it. */
  onChanged(): void | Promise<void>;
}

/** `editor` is the side of the diff that holds the composer; an old line has its place in the other editor when the diff turns inline. */
type PendingInput = { readonly kind: 'line'; readonly side: 'new' | 'old'; readonly startLine: number; readonly endLine: number; readonly editor: Placement['editor'] } | { readonly kind: 'file' };
/** An open composer of a thread that does not exist yet; it belongs to one file, and `threadId` is the thread once a store has created it. */
type Pending = { readonly key: number; readonly fileIdx: number; readonly threadId?: string } & PendingInput;

const SIDE_BY_SIDE_MIN_WIDTH = 900;
const ZONE_HEIGHT = { header: 30, finding: 110, thread: 170, composer: 150, file: 170 } as const;

const ZONE_SELECTOR = '.agide-zone';
const STORED_HUNK_SELECTOR = '.review-stored-hunk';
const FIELD_SELECTOR = 'button, a, input, textarea, select, [contenteditable="true"]';
/** What takes the keys of a focused Monaco editor: its edit context, or the text areas it falls back to. */
const EDITOR_INPUT_SELECTOR = '.native-edit-context, textarea.inputarea, textarea.ime-text-area';

/** True for a key event that comes from Monaco's own input or from the diff's frame: not from a zone, and not from a control that takes keys itself. */
function comesFromEditor(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(ZONE_SELECTOR) !== null) return false;
  return target.matches(EDITOR_INPUT_SELECTOR) || target.closest(FIELD_SELECTOR) === null;
}

const sideOf = (target: EventTarget | null): 'new' | 'old' => (target instanceof HTMLElement && target.closest('.editor.original') !== null ? 'old' : 'new');

/** The width of an element, 0 until it is measured; the diff's inline breakpoint reads it. */
function useWidth(target: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (target === null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setWidth(target.clientWidth));
    observer.observe(target);
    setWidth(target.clientWidth);
    return () => observer.disconnect();
  }, [target]);
  return width;
}

const thread = (value: ThreadRecord | { readonly deleted: true }): ThreadRecord | undefined => ('deleted' in value ? undefined : value);

/**
 * The diff of one file (0047 section 5.7) on `DiffView`: the whole texts from `review_file_text`, a header zone above each stored
 * hunk, zones for findings and threads, gutter marks for seen and unseen hunks, the composer on a selected range, the keys of
 * `reviewKeymap`, and the dwell on the lines that the editors show. A file without hunks shows its metadata and takes a file
 * mark; when the texts cannot be read the stored hunks show as text. Agent text is plain text everywhere.
 */
export function DiffFileView(props: DiffFileViewProps) {
  const { detail, file, hunks, report, threads, interactive, sincePrevious, previous, sideBySide, collapse, settings, walk, cursor, revealNonce, focusNonce, agent, onNavigate, onToggle } = props;
  const changesetId = detail.changeset.id;
  const latest = useRef(props);
  latest.current = props;

  const showsText = file.kind === 'large' || (hunks.length > 0 && file.kind === 'text');
  const texts = useFileTexts({ changesetId, file, sincePrevious, previous, wanted: showsText });
  const shown = texts.shown;
  const current = shown !== undefined && !texts.loading && texts.error === undefined;

  const [bodyNode, setBodyNode] = useState<HTMLDivElement | null>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const width = useWidth(bodyNode);
  const effectiveSideBySide = sideBySide && !(width > 0 && width < SIDE_BY_SIDE_MIN_WIDTH);

  const handle = useRef<DiffViewHandle | undefined>(undefined);
  const [handleReady, setHandleReady] = useState(false);
  const focusAsked = useRef<{ readonly nonce: number; readonly from: Element | null; readonly done: boolean }>({ nonce: 0, from: null, done: true });
  const [visible, setVisible] = useState<VisibleRanges | undefined>();
  const [composers, setComposers] = useState<readonly Pending[]>([]);
  const [notice, setNotice] = useState<string | undefined>();
  const [focusThread, setFocusThread] = useState<{ readonly id: string; readonly token: number }>({ id: '', token: 0 });
  const nextKey = useRef(1);

  const geometries = useMemo<HunkGeometry[]>(() => hunks.map(hunkGeometry), [hunks]);
  const seenSet = useMemo(() => new Set(detail.seen.hunks), [detail.seen.hunks]);
  const findings = useMemo(() => findingsOfFile(report, file), [report, file]);
  const seenFile = fileSeen(detail, file.idx);
  // A composer goes away with its file and with the editor that holds it; the text it holds is stored as a draft thread then.
  const pending = useMemo(
    () => composers.filter((entry) => entry.fileIdx === file.idx && (entry.kind === 'file' || placeLine(entry.side, entry.endLine, geometries, effectiveSideBySide)?.editor === entry.editor)),
    [composers, file.idx, geometries, effectiveSideBySide],
  );
  useEffect(() => {
    if (pending.length !== composers.length) setComposers(pending);
  }, [pending, composers]);

  useEffect(() => {
    setComposers([]);
    setNotice(undefined);
  }, [file.idx, changesetId, sincePrevious]);

  const changed = useCallback(async (): Promise<void> => void (await latest.current.onChanged()), []);

  const mark = useCallback(
    async (hunk: Hunk, how: 'dwell' | 'marked'): Promise<void> => {
      const result = await markSeen(changesetId, 'hunk', how, file.idx, hunk.idx);
      if (result.ok) await changed();
      else if (how === 'marked') setNotice(result.failure.message);
    },
    [changesetId, file.idx, changed],
  );
  const markFile = async (): Promise<void> => {
    const result = await markSeen(changesetId, 'file', 'marked', file.idx);
    if (result.ok) await changed();
    else setNotice(result.failure.message);
  };

  useVisibleDwell({
    enabled: interactive && current && !sincePrevious,
    targets: useMemo(() => geometries.map((geometry) => ({ key: geometry.hunk.hunkHash, geometry, seen: seenSet.has(geometry.hunk.hunkHash) })), [geometries, seenSet]),
    visible,
    sideBySide: effectiveSideBySide,
    rule: (changedLines) => dwellRule(detail.changeset.rung, settings, changedLines),
    onSeen: (key) => {
      const hunk = hunks.find((candidate) => candidate.hunkHash === key);
      if (hunk !== undefined) void mark(hunk, 'dwell');
    },
  });

  // The current hunk of the keys is brought into the middle of the diff once its file has loaded.
  useEffect(() => {
    const geometry = geometries[cursor];
    if (!current || !handleReady || geometry === undefined) return;
    handle.current?.revealLine('modified', geometry.newRange?.startLine ?? Math.max(1, geometry.headerAfter), 'centre');
  }, [cursor, revealNonce, current, geometries, handleReady]);
  // Monaco loads when the first diff opens, so the focus waits for the editor and is taken once for each request. A request ends
  // without it when the user has put the focus on another element meanwhile; falling to the body does not count.
  useEffect(() => {
    const now = document.activeElement;
    if (focusNonce !== focusAsked.current.nonce) focusAsked.current = { nonce: focusNonce, from: now, done: focusNonce === 0 };
    const { from, done } = focusAsked.current;
    if (done) return;
    if (now === from || now === null || now === document.body) {
      if (current && handleReady) handle.current?.focus();
      else if (!showsText) wrapper.current?.focus();
      else return;
    }
    focusAsked.current = { ...focusAsked.current, done: true };
  }, [focusNonce, current, showsText, handleReady]);
  useEffect(() => {
    if (!showsText || texts.error !== undefined) setHandleReady(false);
  }, [showsText, texts.error]);

  const act = useCallback(
    async (action: ThreadAction): Promise<ActionResult> => {
      const result = await threadAction(action);
      if (!result.ok) return { ok: false, message: result.failure.message };
      await changed();
      return { ok: true, thread: thread(result.value) };
    },
    [changed],
  );
  const create = (anchor: ThreadAnchorInput) => async (body: string) => {
    const result = await createThread(changesetId, anchor, body);
    if (!result.ok) return { ok: false as const, message: result.failure.message };
    await changed();
    return { ok: true as const, thread: result.value };
  };
  const editorShows = useRef(false);
  editorShows.current = current;
  const leave = useCallback(() => {
    if (editorShows.current) handle.current?.focus();
    else wrapper.current?.focus();
  }, []);
  const addPending = (entry: PendingInput): void => setComposers((entries) => [...entries, { ...entry, key: nextKey.current++, fileIdx: file.idx }]);
  const closePending = (key: number): void => setComposers((entries) => entries.filter((entry) => entry.key !== key));

  const comment = (side: 'new' | 'old'): void => {
    setNotice(undefined);
    const selection = handle.current?.selection(side === 'old' ? 'original' : 'modified');
    const fallback = geometries[cursor]?.newRange?.startLine;
    const startLine = selection?.startLine ?? fallback;
    if (startLine === undefined) return setNotice('Put the cursor on a line, or select the lines to comment on.');
    const check = lineTarget({ side, startLine, endLine: selection?.endLine ?? startLine, geometries, file, sincePrevious });
    if (!check.ok) return setNotice(check.reason);
    const place = placeLine(check.side, check.endLine, geometries, effectiveSideBySide);
    if (place === undefined) return;
    addPending({ kind: 'line', side: check.side, startLine: check.startLine, endLine: check.endLine, editor: place.editor });
    // The composer can take the focus only once Monaco shows its zone, which it does in the viewport only: lines out of view come
    // to the middle first.
    const editor = handle.current;
    if (editor && !zoneInView(place, editor.visibleRanges())) editor.revealLine(place.editor, place.afterLine, 'centre');
  };

  const hunkIndexAt = (side: 'new' | 'old'): number => {
    if (cursor >= 0) return cursor;
    const line = handle.current?.selection(side === 'old' ? 'original' : 'modified')?.startLine;
    if (line === undefined) return hunkNearLine(geometries, visible?.modified[0]?.startLine ?? 1);
    const inside = hunkAtLine(geometries, side, line);
    return inside >= 0 ? inside : hunkNearLine(geometries, line);
  };

  /** The hunk that M marks: the current one of the diff, or the one that holds the focus in the stored hunks; none while the diff shows another file. */
  const hunkToMark = (target: EventTarget | null, side: 'new' | 'old'): Hunk | undefined => {
    if (current) return geometries[hunkIndexAt(side)]?.hunk;
    const stored = target instanceof HTMLElement ? target.closest(STORED_HUNK_SELECTOR)?.getAttribute('data-hunk') : undefined;
    return hunks.find((hunk) => String(hunk.idx) === stored);
  };

  const run = (action: ReviewAction, target: EventTarget | null): boolean => {
    const side = sideOf(target);
    switch (action) {
      case 'next-hunk':
      case 'previous-hunk':
      case 'next-file':
      case 'previous-file':
      case 'next-unseen':
        onNavigate(action);
        return true;
      case 'comment':
        if (interactive && current) comment(side);
        return true;
      case 'mark-seen': {
        const hunk = hunkToMark(target, side);
        if (interactive && hunk !== undefined && !seenSet.has(hunk.hunkHash)) void mark(hunk, 'marked');
        return true;
      }
      case 'mark-file-seen':
        if (interactive && hunks.length === 0 && !seenFile.seen) void markFile();
        return true;
      case 'toggle-inline':
        onToggle('inline');
        return true;
      case 'toggle-collapse':
        onToggle('collapse');
        return true;
      case 'open-thread': {
        if (!current) return true;
        const line = handle.current?.selection(side === 'old' ? 'original' : 'modified')?.startLine;
        const there = line === undefined ? undefined : threads.find((entry) => entry.anchor.level === 'line' && entry.anchor.side === side && line >= entry.anchor.startLine && line <= entry.anchor.endLine);
        if (there === undefined) {
          if (interactive) comment(side);
        } else setFocusThread((previousFocus) => ({ id: there.id, token: previousFocus.token + 1 }));
        return true;
      }
      case 'accessible-diff':
        if (current) handle.current?.openAccessibleDiff();
        return true;
      case 'leave-thread':
      case 'previous-difference':
      case 'save-draft':
        return false;
    }
  };

  const onKeyDownCapture = (event: KeyboardEvent<HTMLElement>): void => {
    if (!comesFromEditor(event.target)) return;
    const action = matchReviewKey(event, { inComposer: false });
    if (action === undefined) return;
    if (run(action, event.target)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  // Escape on a button of a thread brings the focus back to the diff; the composer handles its own Escape.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && event.target instanceof HTMLElement && event.target.closest(ZONE_SELECTOR) !== null) {
      event.preventDefault();
      leave();
    }
  };

  const threadZone = (entry: ThreadRecord, showPlace: boolean): ReactNode => (
    <ThreadZone key={entry.id} thread={entry} interactive={interactive} agent={agent} showPlace={showPlace} focusToken={focusThread.id === entry.id ? focusThread.token : 0} onAction={act} onLeave={leave} />
  );
  const composerOf = (entry: Pending): ReactNode => {
    const anchor: ThreadAnchorInput = entry.kind === 'file' ? { level: 'file', file: file.idx } : { level: 'line', file: file.idx, side: entry.side, startLine: entry.startLine, endLine: entry.endLine };
    return (
      <NewThreadCard
        key={entry.key}
        label={entry.kind === 'file' ? 'Comment on the file' : `Comment on ${lineLabel(entry.side, entry.startLine, entry.endLine)}`}
        place={placeInWork(entry.kind === 'file' ? fileLabel(file) : `${lineLabel(entry.side, entry.startLine, entry.endLine)} of ${fileLabel(file)}`, agent)}
        onCreate={create(anchor)}
        onAction={act}
        onStored={(threadId) => setComposers((entries) => entries.map((known) => (known.key === entry.key ? { ...known, threadId } : known)))}
        onClose={() => closePending(entry.key)}
        onLeave={leave}
      />
    );
  };

  const placed = placeThreads(threads, geometries, effectiveSideBySide, sincePrevious);
  const hidden = new Set(pending.map((entry) => entry.threadId));
  const zones = useMemo<ZoneSpec[]>(() => {
    if (!current) return [];
    const out: ZoneSpec[] = [];
    const filePending = pending.filter((entry) => entry.kind === 'file');
    const fileThreads = placed.fileLevel.filter((entry) => !hidden.has(entry.id));
    if (fileThreads.length > 0 || filePending.length > 0) {
      out.push({
        id: 'file-threads',
        afterLine: 0,
        heightHint: ZONE_HEIGHT.file,
        children: (
          <div className="review-zone-stack" data-testid="review-file-threads">
            {fileThreads.map((entry) => threadZone(entry, true))}
            {filePending.map(composerOf)}
          </div>
        ),
      });
    }
    for (const geometry of geometries) {
      const { hunk } = geometry;
      out.push({
        id: `hunk-${String(hunk.idx)}`,
        afterLine: geometry.headerAfter,
        heightHint: ZONE_HEIGHT.header,
        children: <HunkHeaderZone hunk={hunk} seen={seenSet.has(hunk.hunkHash)} findingCount={findings.filter((finding) => finding.hunkHash === hunk.hunkHash).length} interactive={interactive} current={geometries[cursor] === geometry} onMarkSeen={() => void mark(hunk, 'marked')} />,
      });
    }
    for (const finding of findings) {
      if (sincePrevious && finding.side === 'old') continue;
      const place = placeLine(finding.side, finding.line, geometries, effectiveSideBySide);
      if (place === undefined) continue;
      out.push({ id: `finding-${String(finding.idx)}`, afterLine: place.afterLine, side: place.editor, heightHint: ZONE_HEIGHT.finding, children: <FindingZone finding={finding} author="the reviewer agent" /> });
    }
    for (const { thread: entry, placement } of placed.placed) {
      if (hidden.has(entry.id)) continue;
      out.push({ id: `thread-${entry.id}`, afterLine: placement.afterLine, side: placement.editor, heightHint: ZONE_HEIGHT.thread, children: threadZone(entry, false) });
    }
    for (const entry of pending) {
      if (entry.kind !== 'line') continue;
      const place = placeLine(entry.side, entry.endLine, geometries, effectiveSideBySide);
      if (place === undefined) continue;
      out.push({ id: `pending-${String(entry.key)}`, afterLine: place.afterLine, side: place.editor, heightHint: ZONE_HEIGHT.composer, children: composerOf(entry) });
    }
    return out;
  }, [current, geometries, seenSet, findings, threads, pending, interactive, agent, effectiveSideBySide, sincePrevious, cursor, focusThread, file.idx, shown?.key]);

  const marks = useMemo(
    () => markDecorations({ geometries, seen: seenSet, findings, threads, sideBySide: effectiveSideBySide, sincePrevious, focusHash: walk ? geometries[cursor]?.hunk.hunkHash : undefined }),
    [geometries, seenSet, findings, threads, effectiveSideBySide, sincePrevious, walk, cursor],
  );
  const originalMarks: readonly DecorationSpec[] = current ? marks.original : NO_MARKS;
  const modifiedMarks: readonly DecorationSpec[] = current ? marks.modified : NO_MARKS;

  const head = (
    <div className="review-diff-file-head">
      <h3 className="review-file-title" data-testid="review-file-title">
        {fileLabel(file)}
      </h3>
      <Chip label={statusWord(file)} />
      <span className="review-muted">{lineCountsText(file.added, file.removed)}</span>
      {seenFile.seen ? <Chip tone="success" icon={TONE_ICONS.success.icon} label="Seen" /> : <Chip label={seenFile.unseenHunks > 0 ? `${String(seenFile.unseenHunks)} not seen` : 'Not seen'} data-testid="review-file-unseen" />}
      {sincePrevious ? <Chip tone="info" label="Since the previous changeset" data-testid="review-since-chip" /> : null}
      {interactive ? (
        <Button size="sm" icon={ACTION_ICONS.comment.icon} data-testid="review-comment-file" onClick={() => addPending({ kind: 'file' })}>
          Comment on the file
        </Button>
      ) : null}
    </div>
  );

  const fileThreadsOutside = (extra: ReactNode): ReactNode => (
    <div className="review-zone-stack" data-testid="review-file-threads">
      {threads
        .filter((entry) => !hidden.has(entry.id))
        .map((entry) => (
          <ThreadZone key={entry.id} thread={entry} interactive={interactive} agent={agent} showPlace onAction={act} onLeave={leave} />
        ))}
      {extra}
    </div>
  );
  const pendingCards = pending.filter((entry) => entry.kind === 'file').map(composerOf);

  let body: ReactNode;
  if (!showsText) {
    body = (
      <div className="review-section" data-testid="review-hunkless">
        <Notice tone="info">{hunklessNotice(file)}</Notice>
        {interactive && !seenFile.seen ? (
          <div className="review-row">
            <Button icon={ACTION_ICONS['mark-seen'].icon} data-testid="review-mark-file" onClick={() => void markFile()}>
              Mark seen
            </Button>
          </div>
        ) : null}
        {fileThreadsOutside(pendingCards)}
      </div>
    );
  } else if (texts.error !== undefined) {
    body = (
      <div className="review-section" data-testid="review-text-error">
        <Notice tone="warning">
          The whole text of this file is not available ({texts.error}). The stored hunks follow as text; comments on lines need the text.
        </Notice>
        <StoredHunks hunks={hunks} seen={seenSet} findings={findings} interactive={interactive} onMarkSeen={(hunk) => void mark(hunk, 'marked')} />
        {fileThreadsOutside(pendingCards)}
      </div>
    );
  } else if (shown === undefined) {
    body = <EmptyState icon={PANE_ICONS.review.icon} title="Loading the file…" data-testid="review-file-loading" />;
  } else {
    body = (
      <div ref={setBodyNode} className="review-diff-body" data-testid="review-diff-body" data-loading={texts.loading || undefined} aria-busy={texts.loading || undefined}>
        <DiffView
          original={{ uri: shown.originalUri, text: shown.original, language: shown.language }}
          modified={{ uri: shown.modifiedUri, text: shown.modified, language: shown.language }}
          renderSideBySide={sideBySide}
          collapseUnchanged={collapse}
          purpose="reviewing"
          originalDecorations={originalMarks}
          modifiedDecorations={modifiedMarks}
          zones={zones}
          onVisibleRangesChange={setVisible}
          onReady={(ready) => {
            handle.current = ready;
            setHandleReady(true);
          }}
        />
        {texts.loading ? (
          <div className="review-diff-loading" role="status" data-testid="review-file-loading">
            Loading the file…
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={wrapper} tabIndex={-1} className="review-diff-file" data-testid="review-file" data-file={file.idx} onKeyDownCapture={onKeyDownCapture} onKeyDown={onKeyDown}>
      {head}
      {notice === undefined ? null : (
        <Notice tone="info" role="status" data-testid="review-diff-notice">
          {notice}
        </Notice>
      )}
      {body}
    </div>
  );
}

const NO_MARKS: readonly DecorationSpec[] = [];
