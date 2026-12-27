import { Button } from '../ui/Button';
import { Fragment, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { sortRows } from '../../core/inbox/views/rowOrder';
import { viewQuery } from '../../core/inbox/views/viewQuery';
import { api } from '../api';
import { LayoutContext } from '../layout/LayoutContext';
import { Chip } from '../ui/Chip';
import { EmptyState } from '../ui/EmptyState';
import { ACTION_ICONS, PANE_ICONS } from '../ui/icons';
import { InboxViewBar } from './inbox/InboxViewBar';
import { hasAnswerDraft } from './inbox/AskCardActions';
import { ItemCard } from './inbox/ItemCard';
import { KindLabel } from './inbox/KindLabel';
import { ageOf, builtinView, emptyTextOf, needsAnswer, visibleViews } from './inbox/format';
import { SessionPeek } from './inbox/SessionPeek';
import { completeOpenRequest, registerInboxPane, requestOpenItem, useInbox, useInboxViews, useOpenRequest, useProjectSummaryVersion } from './inbox/useInbox';
import type { PaneProps } from './paneTypes';
import { plainText } from './review/plainText';
import { useTreeNodes } from './useTreeNodes';
import './inbox/InboxPane.css';
import './inbox/InboxViews.css';

const resolveItem = (itemId: string): void => void api().invoke('inbox_resolve', { itemId, resolution: 'dismissed' });

/** The wish of Enter on a row: the keyboard goes to the actions of this item's card, from the element that had it. */
interface CardFocus {
  readonly itemId: string;
  readonly from: Element | null;
}

/** The views an item that a notification opened is looked for in, after the view that is shown. */
const FALLBACK_VIEWS = ['all', 'done'];

/** The title of the folder a pane is scoped to, as a text node; hidden characters show as escapes unless the user typed it. */
function ScopeName({ folderId }: { readonly folderId: string }) {
  const { nodes } = useTreeNodes();
  const folder = nodes.find((node) => node.id === folderId);
  return (
    <span className="inbox-scope" data-testid="inbox-scope">
      {folder === undefined ? 'Removed folder' : folder.titleSource === 'user' ? folder.title : plainText(folder.title)}
    </span>
  );
}

/**
 * The inbox pane (`agide/inbox`): the views as tabs, the list of the shown view grouped by project, the detail card of
 * the selected item and, beside it, a peek at the linked session. A pane with a `folderId` shows that folder only. All
 * agent text renders as React text nodes only (0021 section 9).
 */
export function InboxPane({ instanceId, config }: PaneProps<{ viewId?: string; folderId?: string }>) {
  const paneFolder = typeof config.folderId === 'string' ? config.folderId : undefined;
  const { views: allViews } = useInboxViews();
  const offered = useMemo(() => visibleViews(allViews, paneFolder), [allViews, paneFolder]);
  const [viewId, setViewId] = useState(config.viewId ?? 'all');
  useEffect(() => setViewId(config.viewId ?? 'all'), [config.viewId]);
  const view = offered.find((candidate) => candidate.id === viewId) ?? offered[0] ?? builtinView('all');
  const query = useMemo(() => viewQuery(view, paneFolder), [view, paneFolder]);
  const { items: fetched, unread, loaded, settled, error, hasMore, loadMore, refresh } = useInbox(query, view.id);
  const groups = useMemo(() => sortRows(fetched, view.sort), [fetched, view.sort]);
  const items = useMemo(() => groups.flatMap((group) => group.rows), [groups]);
  const waiting = items.filter(needsAnswer).length;
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [peekSession, setPeekSession] = useState<string | undefined>(undefined);
  const [focusCard, setFocusCard] = useState<CardFocus | undefined>(undefined);
  const [cardLoading, setCardLoading] = useState(false);
  const summaryVersion = useProjectSummaryVersion();
  const detail = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const held = useRef(items);
  held.current = items;

  const selectedRow = useRef<(typeof items)[number] | undefined>(undefined);
  const found = items.find((item) => item.id === selectedId);
  if (found) selectedRow.current = found;
  const hasDraft = selectedId !== undefined && hasAnswerDraft(selectedId);
  const selected = found ?? (hasDraft && selectedRow.current?.id === selectedId ? selectedRow.current : undefined);
  useEffect(() => {
    if (selectedId !== undefined && !items.some((item) => item.id === selectedId) && loaded && !hasDraft) setSelectedId(undefined);
  }, [items, selectedId, loaded, hasDraft]);
  // Another card replaces the peek; a card that resolves while the peek is open leaves it in place.
  useEffect(() => {
    if (selectedId !== undefined) setPeekSession(undefined);
  }, [selectedId]);

  // Enter on a row moves the keyboard to the actions of its card. A card that loads them (`aria-busy`) keeps the wish open, since its
  // buttons change with the answer. Another selection ends the wish.
  useEffect(() => {
    if (focusCard === undefined) return;
    if (selected?.id === focusCard.itemId) {
      if (detail.current?.querySelector('[data-testid="inbox-actions"][aria-busy="true"]')) return;
      detail.current?.querySelector<HTMLElement>('[data-testid="inbox-actions"] button:not(:disabled)')?.focus();
    }
    setFocusCard(undefined);
  }, [focusCard, selected, cardLoading]);
  // A focus that the user moves ends the wish too, also when it comes back to the row. A row that the list draws anew leaves its focus on
  // the body, and a window in the background keeps it on the row; neither is a move of the user.
  useEffect(() => {
    if (focusCard === undefined) return;
    const { from } = focusCard;
    const end = (): void => setFocusCard((wish) => (wish === focusCard ? undefined : wish));
    const onFocusIn = ({ target }: FocusEvent): void => {
      if (target !== from) end();
    };
    // Whether the row left the document shows only after the change that took its focus.
    const onFocusOut = (): void =>
      queueMicrotask(() => {
        if (from?.isConnected && document.activeElement !== from) end();
      });
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [focusCard]);

  // A notification click or a note link opens an item: the layout host picks the pane, a pane outside a layout follows the event itself.
  const inLayout = useContext(LayoutContext) !== undefined;
  useEffect(
    () =>
      inLayout
        ? undefined
        : api().subscribe((event) => {
            if (event.type === 'ui.inbox_open_item') requestOpenItem(instanceId, event.itemId);
          }),
    [inLayout, instanceId],
  );
  useEffect(() => registerInboxPane(instanceId, { has: (itemId) => held.current.some((item) => item.id === itemId) }), [instanceId]);
  const request = useOpenRequest(instanceId);
  const [wanted, setWanted] = useState<{ readonly itemId: string; readonly tried: readonly string[]; readonly origin: string; readonly moveKeyboard: boolean } | undefined>(undefined);
  useEffect(() => {
    if (request === undefined) return;
    setWanted({ itemId: request.itemId, tried: [view.id], origin: view.id, moveKeyboard: list.current?.contains(document.activeElement) ?? false });
    completeOpenRequest(request);
  }, [request, view.id]);
  useEffect(() => {
    if (wanted === undefined || !loaded || !settled) return;
    if (items.some((item) => item.id === wanted.itemId)) {
      setSelectedId(wanted.itemId);
      if (wanted.moveKeyboard && list.current !== null && (document.activeElement === document.body || list.current.contains(document.activeElement))) {
        for (const row of list.current.querySelectorAll<HTMLElement>('[data-item-id]')) if (row.dataset['itemId'] === wanted.itemId) row.focus();
      }
      setWanted(undefined);
      return;
    }
    if (hasMore) {
      loadMore();
      return;
    }
    const next = FALLBACK_VIEWS.find((id) => !wanted.tried.includes(id) && offered.some((candidate) => candidate.id === id));
    if (next === undefined) {
      setWanted(undefined);
      setViewId(wanted.origin);
      return;
    }
    setWanted({ ...wanted, tried: [...wanted.tried, next] });
    setViewId(next);
  }, [wanted, items, loaded, settled, offered, hasMore, loadMore]);

  const move = (delta: number): void => {
    if (items.length === 0) return;
    const at = items.findIndex((item) => item.id === selectedId);
    const next = items[Math.min(items.length - 1, Math.max(0, at + delta))];
    if (next) {
      setSelectedId(next.id);
      list.current?.querySelectorAll<HTMLButtonElement>('[data-testid="inbox-row"]').forEach((row) => {
        if (row.dataset['itemId'] === next.id) row.focus();
      });
    }
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const { target } = event;
    // A dialog or menu of this pane is rendered elsewhere in the DOM but its events still bubble here; typed text is not a shortcut.
    if (!(target instanceof HTMLElement) || !event.currentTarget.contains(target)) return;
    if (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Enter') {
      const row = target.closest<HTMLElement>('[data-testid="inbox-row"]');
      if (row === null && target instanceof HTMLButtonElement) return;
      const opened = row === null ? selected : items.find((item) => item.id === row.dataset['itemId']);
      if (opened === undefined) return;
      setSelectedId(opened.id);
      setFocusCard({ itemId: opened.id, from: document.activeElement });
    } else if (event.key === 'ArrowDown') move(1);
    else if (event.key === 'ArrowUp') move(-1);
    else if (event.key === 'e' && selected) resolveItem(selected.id);
    else if (event.key === 'u' && selected) void api().invoke('inbox_mark_unread', { itemId: selected.id });
    else if (event.key === 's' && selected) void api().invoke('inbox_snooze', { itemId: selected.id, until: new Date(Date.now() + 3_600_000).toISOString() });
    else return;
    event.preventDefault();
  };
  const empty = emptyTextOf(view);
  const headings = groups.length > 1;

  return (
    <section className="inbox-pane" data-testid="inbox-pane" data-instance={instanceId} aria-label="Inbox" onKeyDown={onKeyDown}>
      <div className="inbox-list-column">
        <header className="inbox-header">
          <h1>
            Inbox
            {paneFolder !== undefined && <ScopeName folderId={paneFolder} />}
          </h1>
          <p className="inbox-counts">
            <span data-testid="inbox-unread" data-count={unread}>
              {unread === 0 ? 'No unread items' : `${unread} unread`}
            </span>
            {waiting > 0 && (
              <Chip tone="warning" icon={ACTION_ICONS['needs-answer'].icon} className="inbox-waiting" data-testid="inbox-waiting" label={`${waiting} need${waiting === 1 ? 's' : ''} an answer`} />
            )}
          </p>
        </header>
        <InboxViewBar views={offered} shown={view} paneFolder={paneFolder} allViews={allViews} onSelect={setViewId} />
        {loaded && items.length === 0 ? (
          <EmptyState
            className="inbox-empty"
            data-testid="inbox-empty"
            icon={PANE_ICONS.inbox.icon}
            title={empty.title}
            help={empty.help}
          />
        ) : (
          <ul className="inbox-list" ref={list} aria-label="Items">
            {groups.map((group) => (
              <Fragment key={group.project}>
                {headings && (
                  <li className="inbox-group-heading" data-testid="inbox-group" role="presentation">
                    {group.project}
                  </li>
                )}
                {group.rows.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="inbox-row"
                      data-testid="inbox-row"
                      data-item-id={item.id}
                      data-state={item.state}
                      data-kind={item.kind}
                      data-urgency={item.urgency}
                      aria-current={item.id === selectedId}
                      tabIndex={item.id === (found?.id ?? items[0]?.id) ? 0 : -1}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <span className="inbox-row-top">
                        <span className="inbox-dot" role="img" aria-label={item.state === 'new' ? 'unread' : 'read'} data-unread={item.state === 'new'} />
                        <KindLabel kind={item.kind} />
                        {needsAnswer(item) && <Chip tone="warning" icon={ACTION_ICONS['needs-answer'].icon} className="inbox-needs-answer" data-testid="inbox-needs-answer" label="Needs answer" />}
                        <span className="inbox-row-where">{[item.projectName, item.sessionName].filter(Boolean).join(' / ')}</span>
                        <span className="inbox-row-age">{ageOf(item.updatedAt)}</span>
                      </span>
                      <span className="inbox-row-message">
                        {item.message}
                        {item.occurrences > 1 && <span className="inbox-muted"> x{item.occurrences}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </Fragment>
            ))}
          </ul>
        )}
        {error && <Button onClick={refresh}>Retry loading items</Button>}
        {hasMore && <div data-testid="inbox-more"><p>More items are available.</p><Button disabled={!settled} onClick={loadMore}>Show more</Button></div>}
      </div>
      <div className="inbox-detail-column" ref={detail}>
        {selected ? (
          <ItemCard key={selected.id} summaryVersion={summaryVersion} item={selected} canPeek={selected.sessionId !== undefined} peeking={peekSession !== undefined} onPeek={() => setPeekSession(selected.sessionId)} onLoading={setCardLoading} />
        ) : loaded && items.length === 0 ? null : (
          <EmptyState icon={PANE_ICONS.inbox.icon} title="Select an item" help="Its message and actions show here." />
        )}
      </div>
      {peekSession !== undefined && <SessionPeek key={peekSession} sessionId={peekSession} onBack={() => setPeekSession(undefined)} />}
    </section>
  );
}
