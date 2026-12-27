import { automaticStatusOf } from '../../../core/janitor/automaticStatus';
import { JanitorStatus } from './JanitorStatus';
import { useEffect, useRef, useState } from 'react';
import { accessDismissTitle, EXPIRED_HINT, isAccessRequestOrigin } from '../../../core/access/accessCard';
import { HOOK_APPROVAL_ORIGIN, isHeld } from '../../../core/hooks/approvals/heldItem';
import { TERMINAL_DIALOG_ORIGIN } from '../../../core/inbox/InboxNotifier';
import type { ItemContextInfo, ItemRow } from '../../../core/inbox/viewTypes';
import { SETUP_ORIGIN } from '../../../core/setup/reminders';
import { SWARM_APPROVAL_ORIGIN } from '../../../core/swarm/types';
import { plainText } from '../review/plainText';
import { appLineOf, isLaunch } from './appLine';
import { CardFacts } from './CardFacts';
import { AccessRequestActions } from './AccessRequestActions';
import { ProposalCardActions } from './ProposalCardActions';
import { useProposal } from './useProposal';
import { AskCardActions } from './AskCardActions';
import { HookApprovalActions } from './HookApprovalActions';
import { ItemCardExtras } from './ItemCardExtras';
import { ProjectSummaryEditor } from './ProjectSummaryEditor';
import { ReviewCardActions } from './ReviewCardActions';
import { SwarmApprovalActions } from './SwarmApprovalActions';
import { TerminalDialogReminder } from './TerminalDialogReminder';
import { api } from '../../api';
import { openSurface } from '../openSurface';
import { Button } from '../../ui/Button';
import { Disclosure } from '../../ui/Disclosure';
import { Hint } from '../../ui/Hint';
import { Menu } from '../../ui/Menu';
import type { MenuEntry } from '../../ui/menuModel';
import { Notice } from '../../ui/Notice';
import { ageOf, isStructuredText, needsAnswer, payloadText, tomorrowMorning } from './format';
import { usePaneVisible } from '../PaneVisibility';
import { ApprovalDetails } from '../browser/ApprovalDetails';
import { BrowserApprovalActions } from './BrowserApprovalActions';
import { browserApprovalDetails } from './format';
import { KindLabel } from './KindLabel';

const SEEN_AFTER_MS = 1000;
const COLLAPSED_CHARS = 240;

/** Runs an inbox command from a button; the pane refreshes through the inbox events. */
const act = (id: string, input: Record<string, unknown>): void => void api().invoke(id, input);

/**
 * The detail card of one item: kind, message and where it comes from, the long description that expands in place,
 * the raw payload of an approval, and the actions. Every string from an agent renders as a text node.
 */
export function ItemCard({ item, canPeek, peeking, onPeek, onLoading, summaryVersion = 0 }: { item: ItemRow; canPeek: boolean; peeking: boolean; onPeek: () => void; onLoading?: (loading: boolean) => void; summaryVersion?: number }) {
  const visible = usePaneVisible();
  const readOccurrence = useRef<string | undefined>(undefined);
  const proposalCard = useProposal(item);
  const proposal = proposalCard.proposalId;
  // The actions of a proposal come with its record or with the reason why it cannot be read.
  const loading = proposal !== undefined && proposalCard.record === undefined && proposalCard.failure === undefined;
  useEffect(() => onLoading?.(loading), [loading, onLoading]);
  const [context, setContext] = useState<ItemContextInfo>({});
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let live = true;
    void api()
      .invoke<ItemContextInfo>('inbox_context', { itemId: item.id })
      .then((result) => live && result.ok && setContext(result.value));
    return () => {
      live = false;
    };
  }, [item.id, item.updatedAt, summaryVersion]);

  useEffect(() => setExpanded(false), [item.id]);

  useEffect(() => {
    const occurrence = `${item.id}:${item.occurrences}`;
    if (item.state === 'seen') readOccurrence.current = occurrence;
    if (!visible || item.state !== 'new' || readOccurrence.current === occurrence) return;
    const timer = setTimeout(() => act('inbox_mark_seen', { itemId: item.id }), SEEN_AFTER_MS);
    return () => clearTimeout(timer);
  }, [item.id, item.state, item.updatedAt, item.occurrences, visible]);

  const status = automaticStatusOf(item);
  const details = proposal === undefined && item.details !== undefined ? plainText(item.details, { multiline: true }) : undefined;
  const structured = details !== undefined && isStructuredText(details);
  const long = details !== undefined && (details.length > COLLAPSED_CHARS || details.split('\n').length > 4);
  const raw = proposal === undefined && item.kind === 'approval' ? payloadText(item.payload) : undefined;
  const snooze = (until: Date) => act('inbox_snooze', { itemId: item.id, until: until.toISOString() });
  const snoozes: MenuEntry[] = [
    { label: '10 minutes', run: () => snooze(new Date(Date.now() + 10 * 60_000)) },
    { label: '1 hour', run: () => snooze(new Date(Date.now() + 60 * 60_000)) },
    { label: 'Tomorrow 09:00', run: () => snooze(tomorrowMorning()) },
  ];
  const url = item.linkAnchor && 'url' in item.linkAnchor ? item.linkAnchor.url : undefined;
  const browserApprovalId = item.origin === 'browser:approval' ? (item.payload as { approvalId?: unknown } | undefined)?.approvalId : undefined;
  const browserDetails = item.origin === 'browser:approval' ? browserApprovalDetails(item.payload) : undefined;
  const openSession = (): void => { if (item.linkNodeId !== undefined) void openSurface(item.linkNodeId); };
  // The card sits in the inbox pane, which can share a tab group with the surface host: the leaf is shown, not only focused.
  const openLeaf = openSession;
  const swarmApproval = item.origin === SWARM_APPROVAL_ORIGIN;
  const accessRequest = isAccessRequestOrigin(item.origin);
  // A request the session holds open is answered on the card; its terminal stays the second way.
  const heldApproval = item.origin === HOOK_APPROVAL_ORIGIN && isHeld(item.payload);
  const line = appLineOf(item);
  const launch = isLaunch(item);
  const terminalDialog = item.origin === TERMINAL_DIALOG_ORIGIN;
  const where = [context.project?.name, context.session?.name].filter(Boolean).join(' / ');

  return (
    <article className="inbox-card" data-testid="inbox-card" data-item-id={item.id} data-state={item.state}>
      <header className="inbox-card-head">
        <p className="inbox-card-kind">
          <KindLabel kind={item.kind} />
          {item.textAuthor === 'agent' && <span className="inbox-muted"> text written by the agent</span>}
          {item.occurrences > 1 && <span className="inbox-muted"> repeated {item.occurrences} times</span>}
          {item.folderRemoved && <span className="inbox-muted"> its folder was removed</span>}
        </p>
        <h2 data-testid="inbox-message">{proposal === undefined ? plainText(item.message) : plainText(proposalCard.record?.preview.line ?? 'Proposal')}</h2>
        <p className="inbox-card-meta">
          {where !== '' && <span>{plainText(where)}</span>}
          <time dateTime={item.updatedAt}>{ageOf(item.updatedAt)}</time>
        </p>
      </header>

      {proposal === undefined && !launch && <dl className="inbox-card-context" data-testid="inbox-card-context">
        <dt>Folder</dt>
        <dd>
          <strong data-testid="inbox-project-name">{plainText(context.project?.name ?? 'No project')}</strong>
          {context.project?.summary !== undefined && <p data-testid="inbox-project-summary">{plainText(context.project.summary)}</p>}
          {context.project !== undefined && <ProjectSummaryEditor project={context.project} />}
        </dd>
        <dt>Session</dt>
        <dd>
          <strong data-testid="inbox-session-name">{plainText(context.session?.name ?? 'No session')}</strong>
        </dd>
      </dl>}

      <div className="inbox-card-body">
        {line !== undefined && <CardFacts line={line} />}
        {browserDetails !== undefined && <ApprovalDetails value={browserDetails} />}
        {details !== undefined && (
          <>
            <pre className={`${structured ? 'inbox-raw ' : ''}${expanded || !long ? 'inbox-details' : 'inbox-details collapsed'}`} data-testid="inbox-details" data-expanded={expanded}>
              {details}
            </pre>
            {long && (
              <Button variant="quiet" size="sm" className="inbox-expand" data-testid="inbox-expand" onClick={() => setExpanded(!expanded)}>
                {expanded ? 'Show less' : 'Show more'}
              </Button>
            )}
          </>
        )}
        {raw !== undefined && (
          <Disclosure label={launch ? 'Details, text written by the agent' : 'Details'} className="inbox-raw-block" defaultOpen={details === undefined && !launch}>
            <pre className="inbox-raw" data-testid="inbox-raw">
              {plainText(raw, { multiline: true })}
            </pre>
          </Disclosure>
        )}
        {proposal === undefined && needsAnswer(item) && typeof browserApprovalId !== 'string' && item.origin !== SWARM_APPROVAL_ORIGIN && !accessRequest && !heldApproval && (
          <Notice tone="warning" role="status" data-testid="inbox-answer-note">
            {launch ? 'This card cannot answer the request, and an answer in the terminal starts nothing. Deny the dialog there and ask the assistant again.' : 'The session is waiting for your answer. Allow or deny it in the session; this card cannot answer for it.'}
          </Notice>
        )}
        {url !== undefined && (
          <p className="inbox-link-line">
            <span className="inbox-label">Link</span> <code data-testid="inbox-url">{plainText(url)}</code>
          </p>
        )}
        {item.resolution !== undefined && <Hint>Done: {plainText(item.resolution)}</Hint>}
        {accessRequest && item.resolution === 'expired' && <Hint data-testid="inbox-access-expired">{EXPIRED_HINT}</Hint>}
        {item.snoozedUntil !== undefined && <Hint>Snoozed until {new Date(item.snoozedUntil).toLocaleString()}</Hint>}
      </div>

      {status !== undefined && <JanitorStatus status={status} />}
      <footer className="inbox-actions" data-testid="inbox-actions" aria-busy={loading || undefined}>
        <AskCardActions item={item} />
        {item.state === 'done' ? (
          <>
            <ProposalCardActions proposal={proposalCard} />
            <Button onClick={() => act('inbox_reopen', { itemId: item.id })}>Reopen</Button>
          </>
        ) : (
          <>
            {typeof browserApprovalId === 'string' && <BrowserApprovalActions key={`browser:${browserApprovalId}`} id={browserApprovalId} />}
            <SwarmApprovalActions key={item.id} item={item} />
            <ReviewCardActions item={item} />
            <HookApprovalActions item={item} />
            <TerminalDialogReminder item={item} />
            <AccessRequestActions item={item} />
            <ProposalCardActions proposal={proposalCard} />
            {proposal === undefined && needsAnswer(item) && !launch && item.linkNodeId !== undefined && typeof browserApprovalId !== 'string' && item.origin !== SWARM_APPROVAL_ORIGIN && !accessRequest && (
              <Button {...(heldApproval ? {} : { variant: 'primary' as const })} onClick={openSession} data-testid="inbox-answer-in-session">
                Open session to answer
              </Button>
            )}
            {item.kind === 'failure' && item.linkNodeId !== undefined && (
              <Button variant="primary" onClick={openSession} data-testid="inbox-open-session">
                Open session
              </Button>
            )}
            {item.kind === 'reminder' && item.linkNodeId !== undefined && (
              <Button variant="primary" onClick={openLeaf} data-testid="inbox-open-reminder">
                Open
              </Button>
            )}
            {!terminalDialog && (
              <Button
                onClick={() => act('inbox_resolve', { itemId: item.id, resolution: 'dismissed' })}
                data-testid="inbox-done"
                title={
                  proposal !== undefined
                    ? proposalCard.record?.state === 'pending' ? 'Rejects this proposal and closes the card' : 'Closes this card'
                    : item.kind !== 'approval'
                    ? undefined
                    : accessRequest
                      ? accessDismissTitle(item.payload)
                      : launch ? "Hides this item. The launch does not start; its dialog stays open in the assistant's terminal."
                      : swarmApproval
                        ? 'Hides this item. The call is denied automatically when the request expires.'
                        : 'Hides this item. The request stays open in its session.'
                }
              >
                {proposal !== undefined ? (proposalCard.record?.state === 'pending' ? 'Dismiss and reject' : 'Dismiss') : item.kind === 'approval' ? (accessRequest ? 'Dismiss and deny' : 'Dismiss without answering') : item.origin === SETUP_ORIGIN ? 'Dismiss' : 'Done'}
              </Button>
            )}
            <Menu align="start" entries={snoozes} trigger={<Button chevron>Snooze</Button>} />
            {item.state === 'new' ? (
              <Button variant="quiet" onClick={() => act('inbox_mark_seen', { itemId: item.id })} data-testid="inbox-mark-seen">
                Mark as read
              </Button>
            ) : item.state === 'seen' ? (
              <Button variant="quiet" onClick={() => act('inbox_mark_unread', { itemId: item.id })} data-testid="inbox-mark-unread">
                Mark as unread
              </Button>
            ) : null}
          </>
        )}
        <ItemCardExtras item={item} />
        {canPeek && !swarmApproval && (
          <Button variant="quiet" onClick={onPeek} aria-pressed={peeking} data-testid="inbox-peek-open">
            Peek at session
          </Button>
        )}
      </footer>
    </article>
  );
}
